// User-supplied beatmaps: an .osz/.zip, a bare .osu, or a whole song folder
// dropped next to the replay(s). Needed whenever the exact version of a map a
// replay was played on isn't available online -- most often an unranked map
// that was updated after the play (osu! happily lets you play an outdated
// local copy), or a map that was never submitted at all.
//
// Each upload is unpacked into a temp dir and indexed by the MD5 of every
// .osu inside it. A replay whose beatmap hash is in the index gets that
// folder installed as songs/local-<hash>/. danser finds beatmaps by MD5
// anywhere under its Songs dir, and a remote worker just fetches whatever
// folder name the coordinator hands it (see routes/internal.js), so no other
// part of the pipeline needs to know the map came from an upload.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { nanoid } from "nanoid";
import unzipper from "unzipper";
import { dirs } from "./paths.js";
import { ensureBeatmapsetDownloaded } from "./beatmapMirror.js";

const md5 = (buf) => crypto.createHash("md5").update(buf).digest("hex");
const isOsu = (name) => name.toLowerCase().endsWith(".osu");

export const LOCAL_PREFIX = "local-";
export const isLocalSetId = (id) => String(id).startsWith(LOCAL_PREFIX);

function readOsuHeader(text, key) {
  const m = text.match(new RegExp(`^${key}\\s*:\\s*(.*?)\\s*$`, "m"));
  return m ? m[1] : null;
}

/** Artist/title/difficulty and asset references from an .osu file. */
export function osuInfo(buf) {
  const text = buf.toString("utf8");
  const setId = Number(readOsuHeader(text, "BeatmapSetID"));
  const beatmapId = Number(readOsuHeader(text, "BeatmapID"));
  return {
    artist: readOsuHeader(text, "Artist") || "Unknown artist",
    title: readOsuHeader(text, "Title") || "Unknown title",
    version: readOsuHeader(text, "Version") || "?",
    audioFilename: readOsuHeader(text, "AudioFilename"),
    beatmapsetId: setId > 0 ? setId : null,
    beatmapId: beatmapId > 0 ? beatmapId : null,
  };
}

// Reject anything that would escape the target dir (zip-slip, "../", abs paths).
function safeJoin(root, rel) {
  const parts = rel.split(/[\\/]+/).filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) return null;
  const full = path.join(root, ...parts);
  return full.startsWith(root + path.sep) ? full : null;
}

// A zip of a song folder often wraps everything in one top-level directory;
// the .osu files are what matter, so descend until we find them.
function findOsuDir(dir) {
  for (let depth = 0; depth < 4; depth++) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && isOsu(e.name))) return dir;
    const subdirs = entries.filter((e) => e.isDirectory());
    if (subdirs.length !== 1) return null;
    dir = path.join(dir, subdirs[0].name);
  }
  return null;
}

function indexOsuFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile() || !isOsu(e.name)) continue;
    const buf = fs.readFileSync(path.join(dir, e.name));
    out.push({ hash: md5(buf), file: e.name, info: osuInfo(buf) });
  }
  return out;
}

/**
 * Unpack uploaded beatmap files into temp dirs and index them by .osu MD5.
 *
 * `files` are multer file objects. A file whose `relPath` contains a "/" is
 * one file of a dropped folder: "<group>/<path inside the folder>" -- all
 * files sharing a group are reassembled into one folder.
 *
 * Returns { index: Map<hash, entry>, uploads: [{ name, dir, hashes }], errors },
 * where entry = { dir, info, uploadName }. Call cleanup() on the
 * returned object once matched maps have been installed.
 */
export async function ingestBeatmapUploads(files) {
  const root = path.join(dirs.uploads, "beatmaps");
  fs.mkdirSync(root, { recursive: true });
  const uploads = [];
  const errors = [];
  const tempDirs = [];

  const folders = new Map(); // group -> { name, files: [{ file, rel }] }
  const singles = [];
  for (const f of files) {
    const slash = f.relPath.indexOf("/");
    if (slash === -1) {
      singles.push(f);
      continue;
    }
    const group = f.relPath.slice(0, slash);
    const rel = f.relPath.slice(slash + 1);
    if (!folders.has(group)) folders.set(group, { name: rel.split("/")[0] || group, files: [] });
    folders.get(group).files.push({ file: f, rel });
  }

  const newDir = () => {
    const d = path.join(root, nanoid(10));
    fs.mkdirSync(d, { recursive: true });
    tempDirs.push(d);
    return d;
  };

  for (const f of singles) {
    const name = f.relPath;
    const lower = name.toLowerCase();
    try {
      const dir = newDir();
      if (lower.endsWith(".osz") || lower.endsWith(".zip")) {
        const zip = await unzipper.Open.file(f.path);
        for (const entry of zip.files) {
          if (entry.type !== "File") continue;
          const target = safeJoin(dir, entry.path);
          if (!target) continue;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, await entry.buffer());
        }
        uploads.push({ name, dir });
      } else if (isOsu(lower)) {
        fs.copyFileSync(f.path, path.join(dir, path.basename(name)));
        uploads.push({ name, dir });
      } else {
        errors.push({ name, error: "not a beatmap (.osz, .zip, .osu or a song folder)" });
      }
    } catch (err) {
      errors.push({ name, error: `couldn't read beatmap: ${err.message}` });
    } finally {
      fs.rmSync(f.path, { force: true });
    }
  }

  for (const { name, files: parts } of folders.values()) {
    const dir = newDir();
    for (const { file, rel } of parts) {
      const target = safeJoin(dir, rel);
      if (target) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(file.path, target);
      } else {
        fs.rmSync(file.path, { force: true });
      }
    }
    uploads.push({ name: `${name}/`, dir });
  }

  const index = new Map();
  for (const up of uploads) {
    const osuDir = findOsuDir(up.dir);
    up.hashes = [];
    if (!osuDir) {
      errors.push({ name: up.name, error: "no .osu files found inside" });
      continue;
    }
    for (const { hash, info } of indexOsuFiles(osuDir)) {
      up.hashes.push(hash);
      if (!index.has(hash)) index.set(hash, { dir: osuDir, info, uploadName: up.name });
    }
  }

  return {
    index,
    uploads,
    errors,
    cleanup: () => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })),
  };
}

/**
 * Copy an indexed upload into songs/local-<hash>/ (replacing any earlier
 * copy) and return the folder name to use as the job's beatmapsetId.
 */
export function installLocalBeatmap(entry, hash) {
  const setId = `${LOCAL_PREFIX}${hash}`;
  const dest = path.join(dirs.songs, setId);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(entry.dir, dest, { recursive: true });
  return setId;
}

/** The .osu in songs/<setId> whose MD5 is `hash`, or null. */
function findOsuByHash(dir, hash) {
  for (const { hash: h, file, info } of indexOsuFiles(dir)) {
    if (h === hash) return { file, info };
  }
  return null;
}

/**
 * Called by the render pipeline for a job using an uploaded map. Returns
 * beatmap metadata for logs/labels. When the upload didn't include the
 * audio (e.g. only a bare .osu was uploaded), it isn't there yet: fetch the map's *current* set from the
 * mirrors (via the BeatmapSetID in the .osu) and borrow every non-.osu file
 * from it. Audio rarely changes between versions of a map; if this version's
 * audio file isn't in the online set, fail with a clear message rather than
 * letting danser die on it.
 */
export async function prepareLocalBeatmap(setId, hash, { log = () => {} } = {}) {
  const dir = path.join(dirs.songs, String(setId));
  const found = fs.existsSync(dir) ? findOsuByHash(dir, hash) : null;
  if (!found) throw new Error(`Uploaded beatmap folder ${setId} is missing the difficulty with hash ${hash}.`);
  const { info } = found;

  const audioPresent = () => info.audioFilename && fs.existsSync(path.join(dir, info.audioFilename));
  if (!audioPresent()) {
    if (!info.beatmapsetId) {
      throw new Error(
        "The uploaded beatmap has no audio with it and no BeatmapSetID to fetch it from -- " +
          "upload the whole song folder or an .osz instead.",
      );
    }
    log(`Uploaded beatmap has no audio with it -- borrowing assets from beatmapset ${info.beatmapsetId}.`);
    const onlineDir = await ensureBeatmapsetDownloaded(info.beatmapsetId, dirs.songs, { log });
    for (const e of fs.readdirSync(onlineDir, { withFileTypes: true })) {
      if (isOsu(e.name)) continue;
      const target = path.join(dir, e.name);
      if (!fs.existsSync(target)) fs.cpSync(path.join(onlineDir, e.name), target, { recursive: true });
    }
  }
  if (info.audioFilename && !audioPresent()) {
    throw new Error(
      `The uploaded beatmap's audio file "${info.audioFilename}" isn't available -- ` +
        "upload the whole song folder or an .osz instead of just the .osu.",
    );
  }
  return info;
}
