import { Router } from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { dirs } from "../lib/paths.js";
import { JobQueue } from "../lib/jobQueue.js";
import { runRenderJob } from "../lib/renderPipeline.js";
import { parseReplayHeader } from "../lib/osrParser.js";
import { cancelUndispatched } from "../lib/remoteWorker.js";

export const renderRouter = Router();

const MAX_FILES_PER_SUBMIT = 100;

const upload = multer({
  dest: dirs.uploads,
  limits: {
    fileSize: 50 * 1024 * 1024, // .osr files are tiny; 50MB is generous headroom
    files: MAX_FILES_PER_SUBMIT,
  },
});

const queue = new JobQueue({
  concurrency: Number(process.env.RENDER_CONCURRENCY || 1),
  run: runRenderJob,
});

// multer hands back originalname decoded as latin1; browsers send UTF-8.
// osu! replay filenames routinely contain non-ASCII (player/song names).
function decodeOriginalName(name) {
  const decoded = Buffer.from(name, "latin1").toString("utf8");
  return path.basename(decoded.includes("\uFFFD") ? name : decoded);
}

const isFinal = (status) => status === "done" || status === "error" || status === "cancelled";

function jobSummary(job) {
  return { ...job.toJSON(), position: queue.queuePosition(job.id) };
}

// One request can carry any number of .osr files (field: replay, repeated)
// -- each becomes its own job, all with the same settings, queued in the
// order they were sent. A scoreUrl submit still makes a single job.
renderRouter.post("/", upload.array("replay", MAX_FILES_PER_SUBMIT), (req, res) => {
  const { scoreUrl, settings } = req.body;
  const files = req.files || [];
  if (!files.length && !scoreUrl) {
    return res.status(400).send("Provide either replay file(s) (field: replay) or a scoreUrl.");
  }

  const jobs = [];
  const errors = [];

  files.forEach((file, i) => {
    const name = decodeOriginalName(file.originalname);
    let meta;
    try {
      // Parse up front so a bad file is rejected now (instead of failing
      // later in the queue), and so the queue can show who/what it is
      // before the job starts.
      meta = parseReplayHeader(fs.readFileSync(file.path));
    } catch (err) {
      fs.rmSync(file.path, { force: true });
      errors.push({ name, error: `Couldn't parse replay: ${err.message}` });
      return;
    }
    if (meta.modeByte !== 0) {
      fs.rmSync(file.path, { force: true });
      errors.push({ name, error: `${meta.mode} replay -- only osu!standard can be rendered` });
      return;
    }
    const replayPath = path.join(dirs.uploads, `${Date.now()}_${i}_${name}`);
    fs.renameSync(file.path, replayPath);
    const job = queue.create({
      replayPath,
      rawSettings: settings,
      name,
      meta: {
        playerName: meta.playerName,
        mode: meta.mode,
        modsString: meta.modsString,
        beatmapHash: meta.beatmapHash,
      },
    });
    job.log(`Job ${job.id} queued (${name}).`);
    jobs.push({ jobId: job.id, name });
  });

  if (scoreUrl) {
    const job = queue.create({ scoreUrl, rawSettings: settings, name: scoreUrl });
    job.log(`Job ${job.id} queued.`);
    jobs.push({ jobId: job.id, name: scoreUrl });
  }

  if (!jobs.length) {
    return res.status(400).json({ jobs, errors, error: "None of the uploaded files could be queued." });
  }
  // `jobId` kept for older clients that only ever submitted one replay.
  res.json({ jobId: jobs[0].jobId, jobs, errors });
});

renderRouter.get("/", (req, res) => {
  res.json(queue.list().map(jobSummary));
});

// Cancel a job that hasn't started rendering. Queued jobs are always
// cancellable; a running job only while it's still waiting for a remote
// worker to pick it up (once danser is running there's nothing to stop it).
renderRouter.delete("/:id", (req, res) => {
  const job = queue.get(req.params.id);
  if (!job) return res.status(404).send("Unknown job");
  if (isFinal(job.status)) return res.status(409).send(`Job already ${job.status}`);
  const ok = queue.cancel(job.id, { abortRunning: (j) => cancelUndispatched(j.id) });
  if (!ok) return res.status(409).send("Job is already rendering and can't be cancelled.");
  if (job.data.replayPath) fs.rm(job.data.replayPath, { force: true }, () => {});
  res.json(jobSummary(job));
});

renderRouter.get("/:id", (req, res) => {
  const job = queue.get(req.params.id);
  if (!job) return res.status(404).send("Unknown job");
  res.json(jobSummary(job));
});

renderRouter.get("/:id/events", (req, res) => {
  const job = queue.get(req.params.id);
  if (!job) return res.status(404).send("Unknown job");

  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // replay history so a client connecting mid-job isn't lost
  for (const entry of job.logs) send("log", entry);
  send("stage", { stage: job.stage, progress: job.progress, eta: job.eta, speed: job.speed });
  if (job.shareUrl) send("share", job.shareUrl);
  send("status", job.status);

  // Nothing more will ever come from a job that has already finished --
  // close the stream immediately so a client tailing a finished job
  // doesn't hang onto an idle connection forever.
  if (isFinal(job.status)) {
    return res.end();
  }

  const onLog = (entry) => send("log", entry);
  const onStage = (s) => send("stage", s);
  const onShare = (url) => send("share", url);
  const onStatus = (s) => {
    send("status", s);
    if (isFinal(s)) {
      cleanup();
      res.end();
    }
  };
  job.on("log", onLog);
  job.on("stage", onStage);
  job.on("share", onShare);
  job.on("status", onStatus);

  const cleanup = () => {
    job.off("log", onLog);
    job.off("stage", onStage);
    job.off("share", onShare);
    job.off("status", onStatus);
  };
  req.on("close", cleanup);
});

renderRouter.get("/:id/download", (req, res) => {
  const job = queue.get(req.params.id);
  if (!job) return res.status(404).send("Unknown job");
  if (job.status !== "done" || !job.outputPath) return res.status(409).send("Job not finished yet");
  res.download(job.outputPath);
});
