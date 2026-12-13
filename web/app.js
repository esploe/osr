const state = {
  config: null,
  // Files dropped but not yet submitted. Replays:
  //   { kind: "replay", key, file, name, meta, error, reading }
  // Beatmaps (.osz/.zip/.osu, or a whole song folder):
  //   { kind: "beatmap", key, name, files: [{ file, rel }], size, error }
  staged: [],
  // Live queue panel on the Render tab.
  queue: {
    jobs: [], // last GET /api/render
    mine: [], // job ids submitted from this browser (persisted, loaded in wireQueuePanel)
    watchedId: null, // job shown in the detail view below the list
    pinned: false, // user clicked a row -> stop auto-following the running job
    es: null,
    timer: null,
  },
  scoreUrlMode: false,
  skins: [],
  jobsDetail: { es: null, jobId: null },
};

const $ = (sel) => document.querySelector(sel);

async function init() {
  const res = await fetch("/api/config");
  state.config = await res.json();
  $("#versionBadge").textContent = `v ${state.config.version}`;
  buildSettingsForm();
  refreshShowIfFromDOM();
  await loadSkins();
  await loadProfilesList();
  wireTabs();
  wireMainTabs();
  wireReplayInput();
  wireSkinUpload();
  wireRenderButton();
  wireShareButtons();
  wireProfileButtons();
  wireJobsTab();
  wireQueuePanel();
  wireMissAnalyzer();
  wireMissPlayer();
  wireMissZoom();
}

// ---- Miss playfield zoom / pan ----
// Applies a transform to #missZoomGroup. Coordinates are in the SVG's
// own viewBox units. The frame is the 512x384 playfield plus a small
// margin so circles render close to true in-game scale (a wide margin
// would zoom the whole field out and make CS look smaller than it is).
// Wheel zooms toward the pointer; drag pans; buttons zoom to centre.
const missZoom = { scale: 1, tx: 0, ty: 0 };
const MISS_VB = { x: -40, y: -30, w: 592, h: 444 };

function applyMissZoom() {
  const g = document.getElementById("missZoomGroup");
  if (g) g.setAttribute("transform", `translate(${missZoom.tx} ${missZoom.ty}) scale(${missZoom.scale})`);
}

function resetMissZoom() {
  missZoom.scale = 1; missZoom.tx = 0; missZoom.ty = 0;
  applyMissZoom();
}

// Convert a client-space (pixel) point on the SVG element into the SVG's
// viewBox coordinate space, accounting for preserveAspectRatio letterboxing.
function svgPointFromClient(svg, clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  // The SVG uses xMidYMid meet -> uniform scale, centred. Work out the
  // rendered content box inside the element.
  const scale = Math.min(rect.width / MISS_VB.w, rect.height / MISS_VB.h);
  const renderW = MISS_VB.w * scale;
  const renderH = MISS_VB.h * scale;
  const offX = (rect.width - renderW) / 2;
  const offY = (rect.height - renderH) / 2;
  const vx = MISS_VB.x + (clientX - rect.left - offX) / scale;
  const vy = MISS_VB.y + (clientY - rect.top - offY) / scale;
  return { x: vx, y: vy };
}

function zoomAt(vx, vy, factor) {
  const newScale = Math.min(8, Math.max(1, missZoom.scale * factor));
  const f = newScale / missZoom.scale;
  // Keep the point (vx,vy) fixed under the transform:
  //   screen = translate + scale*point  ->  solve new translate.
  missZoom.tx = vx - (vx - missZoom.tx) * f;
  missZoom.ty = vy - (vy - missZoom.ty) * f;
  missZoom.scale = newScale;
  if (newScale === 1) { missZoom.tx = 0; missZoom.ty = 0; } // snap back to framed
  applyMissZoom();
}

function wireMissZoom() {
  const svg = $("#missPlayfield");

  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    const { x, y } = svgPointFromClient(svg, e.clientX, e.clientY);
    zoomAt(x, y, e.deltaY < 0 ? 1.15 : 1 / 1.15);
  }, { passive: false });

  let dragging = false, lastX = 0, lastY = 0;
  svg.addEventListener("pointerdown", (e) => {
    if (missZoom.scale <= 1) return; // nothing to pan when framed
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const rect = svg.getBoundingClientRect();
    const scale = Math.min(rect.width / MISS_VB.w, rect.height / MISS_VB.h);
    // Convert pixel delta to viewBox units.
    missZoom.tx += (e.clientX - lastX) / scale;
    missZoom.ty += (e.clientY - lastY) / scale;
    lastX = e.clientX; lastY = e.clientY;
    applyMissZoom();
  });
  const endDrag = (e) => { dragging = false; try { svg.releasePointerCapture(e.pointerId); } catch {} };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);

  const centre = { x: MISS_VB.x + MISS_VB.w / 2, y: MISS_VB.y + MISS_VB.h / 2 };
  $("#missZoomIn").addEventListener("click", () => zoomAt(centre.x, centre.y, 1.4));
  $("#missZoomOut").addEventListener("click", () => zoomAt(centre.x, centre.y, 1 / 1.4));
  $("#missZoomReset").addEventListener("click", resetMissZoom);
}

function wireMainTabs() {
  document.querySelectorAll(".main-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.mainTab;
      document.querySelectorAll(".main-tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".main-tab-content").forEach((el) => {
        el.classList.toggle("hidden", el.dataset.mainTabContent !== tab);
      });
      if (tab === "jobs") loadJobsList();
      if (tab !== "jobs") closeJobsDetail();
    });
  });
}

function wireTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const tab = btn.dataset.tab;
      state.scoreUrlMode = tab === "url";
      document.querySelectorAll(".tab-content").forEach((el) => {
        el.classList.toggle("hidden", el.dataset.tabContent !== tab);
      });
      updateRenderButtonState();
    });
  });
}

function wireReplayInput() {
  const dz = $("#dropzone");
  const input = $("#replayFile");
  const folderInput = $("#beatmapFolderInput");
  dz.addEventListener("click", () => input.click());
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", async (e) => {
    e.preventDefault();
    dz.classList.remove("drag");
    stageDropped(await collectDropped(e.dataTransfer));
  });
  input.addEventListener("change", () => {
    stageDropped({ files: [...input.files], folders: [] });
    input.value = ""; // allow re-picking the same file after removing it
  });
  folderInput.addEventListener("change", () => {
    // webkitRelativePath is "<folder>/<path inside>" for every picked file.
    const files = [...folderInput.files];
    if (files.length) {
      const name = files[0].webkitRelativePath.split("/")[0];
      stageDropped({
        files: [],
        folders: [{ name, files: files.map((f) => ({ file: f, rel: f.webkitRelativePath.split("/").slice(1).join("/") })) }],
      });
    }
    folderInput.value = "";
  });

  $("#stagedList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-unstage]");
    if (!btn) return;
    state.staged = state.staged.filter((r) => r.key !== btn.dataset.unstage);
    renderStaged();
  });
  $("#clearStagedBtn").addEventListener("click", () => {
    state.staged = [];
    renderStaged();
  });

  $("#scoreUrl").addEventListener("input", updateRenderButtonState);
}

// Song folders carry video backgrounds that can be hundreds of MB; danser
// doesn't need them to render (and the public domain's proxy caps uploads at
// 100MB), so they're left out of folder uploads.
const VIDEO_EXT = /\.(mp4|avi|flv|mkv|webm|wmv|m4v|mov|mpg|mpeg)$/i;

// Dropped items can be directories (a song folder dragged out of osu!'s
// Songs dir). dataTransfer.files lists those as empty entries, so walk the
// FileSystemEntry tree instead. Must grab every entry synchronously -- the
// DataTransfer is emptied once the drop handler yields.
async function collectDropped(dt) {
  const entries = [...(dt.items || [])].map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return { files: [...dt.files], folders: [] };
  const files = [];
  const folders = [];
  for (const entry of entries) {
    if (entry.isFile) files.push(await entryFile(entry));
    else if (entry.isDirectory) folders.push({ name: entry.name, files: await walkDir(entry, "") });
  }
  return { files, folders };
}

const entryFile = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

async function walkDir(dirEntry, prefix) {
  const out = [];
  const reader = dirEntry.createReader();
  // readEntries returns results in batches (100 in Chromium) until empty.
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    for (const e of batch) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isFile) out.push({ file: await entryFile(e), rel });
      else if (e.isDirectory) out.push(...(await walkDir(e, rel)));
    }
  }
  return out;
}

function stageDropped({ files, folders }) {
  for (const file of files) {
    const key = `${file.name}|${file.size}|${file.lastModified}`;
    if (state.staged.some((r) => r.key === key)) continue; // same file dropped twice
    if (/\.osr$/i.test(file.name)) {
      const entry = { kind: "replay", key, file, name: file.name, meta: null, error: null, reading: true };
      state.staged.push(entry);
      inspectStaged(entry);
    } else if (/\.(osz|osu|zip)$/i.test(file.name)) {
      state.staged.push({ kind: "beatmap", key, name: file.name, files: [{ file, rel: null }], size: file.size, error: null });
    } else {
      state.staged.push({ kind: "replay", key, file, name: file.name, meta: null, reading: false, error: "not a replay or beatmap" });
    }
  }
  for (const folder of folders) {
    const kept = folder.files.filter((f) => !VIDEO_EXT.test(f.rel));
    const key = `dir|${folder.name}|${folder.files.length}`;
    if (state.staged.some((r) => r.key === key)) continue;
    // A dropped folder full of replays (not a song folder) is staged as replays.
    if (!kept.some((f) => /\.osu$/i.test(f.rel))) {
      const replays = kept.filter((f) => /\.osr$/i.test(f.rel)).map((f) => f.file);
      if (replays.length) {
        stageDropped({ files: replays, folders: [] });
        continue;
      }
    }
    state.staged.push({
      kind: "beatmap",
      key,
      name: `${folder.name}/`,
      files: kept,
      size: kept.reduce((n, f) => n + f.file.size, 0),
      skipped: folder.files.length - kept.length,
      error: kept.some((f) => /\.osu$/i.test(f.rel)) ? null : "no .osu files in this folder",
    });
  }
  renderStaged();
}

async function inspectStaged(entry) {
  try {
    const buf = await entry.file.arrayBuffer();
    // Ask the server to parse the header so we share one parser implementation.
    const res = await fetch("/api/replay/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: buf,
    });
    if (!res.ok) throw new Error(await res.text());
    entry.meta = await res.json();
    if (entry.meta.modeByte !== undefined && entry.meta.modeByte !== 0) {
      entry.error = `${entry.meta.mode} -- only osu!standard can be rendered`;
    }
  } catch (err) {
    entry.error = err.message;
  }
  entry.reading = false;
  renderStaged();
}

function formatSize(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function renderStaged() {
  const list = $("#stagedList");
  const n = state.staged.length;
  $("#stagedHeader").classList.toggle("hidden", n === 0);
  const replays = state.staged.filter((r) => r.kind === "replay");
  const maps = state.staged.filter((r) => r.kind === "beatmap" && !r.error);
  const ok = replays.filter(isStagedReady).length;
  const parts = [ok === replays.length ? `${ok} replay${ok === 1 ? "" : "s"}` : `${ok} of ${replays.length} replays ready`];
  if (maps.length) parts.push(`${maps.length} beatmap${maps.length === 1 ? "" : "s"}`);
  $("#stagedCount").textContent = parts.join(" + ");
  list.innerHTML = state.staged.map((r) => {
    let detail;
    if (r.kind === "beatmap") {
      const count = r.files.length > 1 ? `${r.files.length} files · ` : "";
      const skipped = r.skipped ? ` · ${r.skipped} video file${r.skipped === 1 ? "" : "s"} left out` : "";
      detail = r.error
        ? `<span class="err">${escapeHtml(r.error)}</span>`
        : `<span class="tag">beatmap</span> ${count}${formatSize(r.size)}${skipped} · used if it matches a replay`;
    } else if (r.reading) detail = "reading header...";
    else if (r.error) detail = `<span class="err">${escapeHtml(r.error)}</span>`;
    else detail = `<b>${escapeHtml(r.meta.playerName)}</b> · ${escapeHtml(r.meta.modsString)}`;
    return `
      <li class="staged-item${r.error ? " bad" : ""}${r.kind === "beatmap" ? " map" : ""}">
        <div class="staged-text">
          <div class="staged-name" title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</div>
          <div class="staged-meta">${detail}</div>
        </div>
        <button class="staged-remove" type="button" title="Remove" data-unstage="${escapeHtml(r.key)}">&times;</button>
      </li>`;
  }).join("");
  updateRenderButtonState();
}

function showSubmitNotices(items) {
  const el = $("#submitNotices");
  el.innerHTML = items.map(({ name, text, level }) =>
    `<li class="${level}"><b>${escapeHtml(name)}</b>: ${escapeHtml(text)}</li>`).join("");
  el.classList.toggle("hidden", items.length === 0);
}

const isStagedReady = (r) => r.kind === "replay" && !r.reading && !r.error;

async function loadSkins() {
  const res = await fetch("/api/skins");
  state.skins = await res.json();
  const sel = $("#skinSelect");
  sel.innerHTML = state.skins.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join("");
}

function wireSkinUpload() {
  const input = $("#skinFile");
  const status = $("#skinUploadStatus");
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    status.textContent = "Uploading skin...";
    const fd = new FormData();
    fd.append("skin", file);
    try {
      const res = await fetch("/api/skins", { method: "POST", body: fd });
      if (!res.ok) throw new Error(await res.text());
      const skin = await res.json();
      status.textContent = `Added "${skin.name}"`;
      await loadSkins();
      $("#skinSelect").value = skin.id;
    } catch (err) {
      status.textContent = `Upload failed: ${err.message}`;
    }
  });
}

function buildSettingsForm() {
  const root = $("#settingsGroups");
  root.innerHTML = "";
  state.config.groups.forEach((group, gi) => {
    const groupEl = document.createElement("div");
    groupEl.className = "opt-group";

    // Collapsible header. First group open by default, the rest collapsed
    // so the panel isn't a wall of controls -- expand what you need.
    const header = document.createElement("button");
    header.type = "button";
    header.className = "opt-group-header";
    header.innerHTML = `<span class="opt-group-caret">▾</span><span>${escapeHtml(group.label)}</span>`;
    const body = document.createElement("div");
    body.className = "opt-group-body";
    header.addEventListener("click", () => groupEl.classList.toggle("collapsed"));
    if (gi !== 0) groupEl.classList.add("collapsed");

    groupEl.appendChild(header);
    groupEl.appendChild(body);

    for (const field of group.fields) {
      if (field.key === "skinName") continue; // rendered separately in the input panel
      const row = document.createElement("div");
      row.className = "opt-row";
      row.dataset.fieldKey = field.key;
      const label = document.createElement("label");
      label.className = "opt-label";
      label.textContent = field.label;
      label.title = field.help || "";
      row.appendChild(label);

      const control = document.createElement("div");
      control.className = "opt-control";
      control.appendChild(buildControl(field));
      row.appendChild(control);
      body.appendChild(row);

      if (field.showIf) applyShowIf(row, field.showIf);
    }
    root.appendChild(groupEl);
  });
}

function buildControl(field) {
  const id = `f_${field.key}`;
  if (field.type === "bool") {
    const el = document.createElement("input");
    el.type = "checkbox";
    el.id = id;
    el.checked = Boolean(field.default);
    el.addEventListener("change", () => notifyShowIfWatchers(field.key, el.checked));
    return el;
  }
  if (field.type === "select") {
    const el = document.createElement("select");
    el.id = id;
    for (const opt of field.options) {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.value === field.default) o.selected = true;
      el.appendChild(o);
    }
    el.addEventListener("change", () => notifyShowIfWatchers(field.key, el.value));
    return el;
  }
  if (field.type === "range" || field.type === "number") {
    const wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.alignItems = "center";
    wrap.style.gap = "8px";
    const el = document.createElement("input");
    el.type = field.type === "range" ? "range" : "number";
    el.id = id;
    el.min = field.min;
    el.max = field.max;
    el.step = field.step ?? 1;
    el.value = field.default;
    wrap.appendChild(el);
    if (field.type === "range") {
      const val = document.createElement("span");
      val.className = "range-value";
      val.textContent = field.default;
      el.addEventListener("input", () => (val.textContent = el.value));
      wrap.appendChild(val);
    }
    return wrap;
  }
  const el = document.createElement("input");
  el.type = "text";
  el.id = id;
  el.value = field.default ?? "";
  return el;
}

const showIfWatchers = [];
function applyShowIf(row, showIf) {
  const [depKey, expected] = Object.entries(showIf)[0];
  const allowed = Array.isArray(expected) ? expected : [expected];
  const evaluate = (val) => { row.style.display = allowed.includes(val) ? "" : "none"; };
  showIfWatchers.push({ depKey, evaluate });
}
function notifyShowIfWatchers(key, val) {
  for (const w of showIfWatchers) if (w.depKey === key) w.evaluate(val);
}
function refreshShowIfFromDOM() {
  for (const group of state.config.groups) {
    for (const field of group.fields) {
      if (field.type !== "bool" && field.type !== "select") continue;
      const el = document.getElementById(`f_${field.key}`);
      if (!el) continue;
      notifyShowIfWatchers(field.key, field.type === "bool" ? el.checked : el.value);
    }
  }
}

function collectSettingsValues() {
  const values = {};
  for (const group of state.config.groups) {
    for (const field of group.fields) {
      if (field.key === "skinName") continue;
      const el = document.getElementById(`f_${field.key}`);
      if (!el) continue;
      if (field.type === "bool") values[field.key] = el.checked;
      else values[field.key] = el.value;
    }
  }
  values.skinName = $("#skinSelect").value;
  return values;
}

// Reverse of collectSettingsValues -- pushes a saved profile's values back
// into the live form controls.
function applySettingsToForm(settings) {
  for (const group of state.config.groups) {
    for (const field of group.fields) {
      if (!(field.key in settings)) continue;
      const value = settings[field.key];
      if (field.key === "skinName") {
        if ([...$("#skinSelect").options].some((o) => o.value === value)) $("#skinSelect").value = value;
        continue;
      }
      const el = document.getElementById(`f_${field.key}`);
      if (!el) continue;
      if (field.type === "bool") el.checked = Boolean(value);
      else el.value = value;
      if (field.type === "range") {
        const valueLabel = el.parentElement?.querySelector(".range-value");
        if (valueLabel) valueLabel.textContent = el.value;
      }
    }
  }
  refreshShowIfFromDOM();
}

async function loadProfilesList() {
  const res = await fetch("/api/profiles");
  const names = await res.json();
  const sel = $("#profileSelect");
  sel.innerHTML =
    `<option value="">-- load a saved profile --</option>` +
    names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
}

function wireProfileButtons() {
  const status = $("#profileStatus");

  $("#saveProfileBtn").addEventListener("click", async () => {
    const name = $("#profileNameInput").value.trim();
    if (!name) {
      status.textContent = "Enter a name first.";
      return;
    }
    status.textContent = "Saving...";
    try {
      const res = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, settings: collectSettingsValues() }),
      });
      if (!res.ok) throw new Error(await res.text());
      status.textContent = `Saved "${name}".`;
      $("#profileNameInput").value = "";
      await loadProfilesList();
      $("#profileSelect").value = name;
    } catch (err) {
      status.textContent = `Save failed: ${err.message}`;
    }
  });

  $("#loadProfileBtn").addEventListener("click", async () => {
    const name = $("#profileSelect").value;
    if (!name) {
      status.textContent = "Pick a profile to load first.";
      return;
    }
    status.textContent = "Loading...";
    try {
      const res = await fetch(`/api/profiles/${encodeURIComponent(name)}`);
      if (!res.ok) throw new Error(await res.text());
      applySettingsToForm(await res.json());
      status.textContent = `Loaded "${name}".`;
    } catch (err) {
      status.textContent = `Load failed: ${err.message}`;
    }
  });

  $("#deleteProfileBtn").addEventListener("click", async () => {
    const name = $("#profileSelect").value;
    if (!name) {
      status.textContent = "Pick a profile to delete first.";
      return;
    }
    if (!confirm(`Delete profile "${name}"?`)) return;
    try {
      const res = await fetch(`/api/profiles/${encodeURIComponent(name)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await res.text());
      status.textContent = `Deleted "${name}".`;
      await loadProfilesList();
    } catch (err) {
      status.textContent = `Delete failed: ${err.message}`;
    }
  });
}

function updateRenderButtonState() {
  const btn = $("#renderBtn");
  if (btn.dataset.busy) return;
  if (state.scoreUrlMode) {
    btn.disabled = !$("#scoreUrl").value.trim();
    btn.textContent = "Render video";
  } else {
    const n = state.staged.filter(isStagedReady).length;
    const reading = state.staged.some((r) => r.reading);
    btn.disabled = n === 0 || reading;
    btn.textContent = reading ? "Reading replays..." : n > 1 ? `Queue ${n} renders` : "Render video";
  }
}

function wireRenderButton() {
  $("#renderBtn").addEventListener("click", startRender);
}

async function startRender() {
  const btn = $("#renderBtn");
  btn.disabled = true;
  btn.dataset.busy = "1";
  btn.textContent = "Submitting...";

  const fd = new FormData();
  fd.append("settings", JSON.stringify(collectSettingsValues()));
  let submitted = [];
  let maps = [];
  if (state.scoreUrlMode) {
    fd.append("scoreUrl", $("#scoreUrl").value.trim());
  } else {
    submitted = state.staged.filter(isStagedReady);
    for (const r of submitted) fd.append("replay", r.file, r.name);
    // A folder's files are sent as "<n>/<path inside the folder>" so the
    // server can put the folder back together (n keeps two folders apart).
    maps = state.staged.filter((r) => r.kind === "beatmap" && !r.error);
    maps.forEach((m, n) => {
      for (const { file, rel } of m.files) fd.append("beatmap", file, rel === null ? m.name : `${n}/${rel}`);
    });
  }
  showSubmitNotices([]);

  try {
    const res = await fetch("/api/render", { method: "POST", body: fd });
    const body = res.headers.get("content-type")?.includes("json") ? await res.json() : { error: await res.text() };
    const jobs = body.jobs || (body.jobId ? [{ jobId: body.jobId }] : []);
    for (const { jobId } of jobs) rememberMyJob(jobId);

    // Drop what the server accepted; keep replays it rejected, with the reason.
    // Beatmaps are one-shot: the server keeps the ones that matched a replay,
    // and the notices below say which didn't.
    const rejected = new Map((body.errors || []).map((e) => [e.name, e.error]));
    state.staged = state.staged.filter((r) => (!submitted.includes(r) || rejected.has(r.name)) && !maps.includes(r));
    for (const r of state.staged) if (rejected.has(r.name)) r.error = rejected.get(r.name);
    const mapNames = new Set(maps.map((m) => m.name));
    showSubmitNotices([
      ...(body.errors || []).filter((e) => mapNames.has(e.name)).map((e) => ({ name: e.name, text: e.error, level: "err" })),
      ...(body.warnings || []).map((w) => ({ name: w.name, text: w.warning, level: "warn" })),
      ...jobs.filter((j) => j.uploadedBeatmap).map((j) => ({ name: j.name, text: "using your uploaded beatmap", level: "ok" })),
    ]);
    if (state.scoreUrlMode && jobs.length) $("#scoreUrl").value = "";
    if (!jobs.length) throw new Error(body.error || `HTTP ${res.status}`);

    // Follow the first new job only if nothing's being watched already.
    const current = state.queue.jobs.find((j) => j.id === state.queue.watchedId);
    if (!state.queue.watchedId || !current || isFinalStatus(current.status)) {
      watchJob(jobs[0].jobId, false);
    }
    await refreshQueue();
  } catch (err) {
    alert(`Failed to queue render: ${err.message}`);
  } finally {
    delete btn.dataset.busy;
    renderStaged();
  }
}

// ---- Queue panel (Render tab) ----
// Shows every queued/running job on the server plus the finished ones this
// browser submitted. Polls while anything is active; the detail view below
// the list follows the currently-rendering job unless the user picked one.

const MY_JOBS_KEY = "osr.myJobs";
const MY_JOBS_MAX = 100;
const QUEUE_POLL_MS = 2000;
const isFinalStatus = (s) => s === "done" || s === "error" || s === "cancelled";

function loadMyJobs() {
  try {
    return JSON.parse(localStorage.getItem(MY_JOBS_KEY) || "[]");
  } catch {
    return [];
  }
}

function saveMyJobs() {
  localStorage.setItem(MY_JOBS_KEY, JSON.stringify(state.queue.mine.slice(-MY_JOBS_MAX)));
}

function rememberMyJob(id) {
  if (!state.queue.mine.includes(id)) state.queue.mine.push(id);
  saveMyJobs();
}

function wireQueuePanel() {
  state.queue.mine = loadMyJobs();
  $("#queueList").addEventListener("click", async (e) => {
    const cancel = e.target.closest("[data-cancel]");
    if (cancel) {
      e.stopPropagation();
      cancel.disabled = true;
      const res = await fetch(`/api/render/${cancel.dataset.cancel}`, { method: "DELETE" });
      if (!res.ok) alert(await res.text());
      refreshQueue();
      return;
    }
    if (e.target.closest("a")) return; // download/share links
    const row = e.target.closest(".queue-row");
    if (row) watchJob(row.dataset.jobId, true);
  });
  $("#clearFinishedBtn").addEventListener("click", () => {
    const finished = new Set(state.queue.jobs.filter((j) => isFinalStatus(j.status)).map((j) => j.id));
    state.queue.mine = state.queue.mine.filter((id) => !finished.has(id));
    saveMyJobs();
    if (finished.has(state.queue.watchedId)) unwatchJob();
    renderQueue();
  });
  refreshQueue();
}

async function refreshQueue() {
  clearTimeout(state.queue.timer);
  try {
    const res = await fetch("/api/render");
    if (res.ok) {
      state.queue.jobs = await res.json();
      // Forget ids the server no longer knows about (e.g. coordinator restarted).
      const known = new Set(state.queue.jobs.map((j) => j.id));
      const before = state.queue.mine.length;
      state.queue.mine = state.queue.mine.filter((id) => known.has(id));
      if (state.queue.mine.length !== before) saveMyJobs();
    }
  } catch {
    /* transient -- try again next tick */
  }
  renderQueue();
  autoFollow();
  if (state.queue.jobs.some((j) => !isFinalStatus(j.status))) {
    state.queue.timer = setTimeout(refreshQueue, QUEUE_POLL_MS);
  }
}

function visibleQueueJobs() {
  const mine = new Set(state.queue.mine);
  const jobs = state.queue.jobs.filter((j) => !isFinalStatus(j.status) || mine.has(j.id));
  const rank = (j) => (j.status === "running" ? 0 : j.status === "queued" ? 1 : 2);
  return jobs.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    if (a.status === "queued") return (a.position ?? 0) - (b.position ?? 0);
    if (a.status === "running") return a.createdAt - b.createdAt;
    return b.createdAt - a.createdAt; // finished: newest first
  });
}

function renderQueue() {
  const jobs = visibleQueueJobs();
  $("#queueEmpty").classList.toggle("hidden", jobs.length > 0);
  $("#clearFinishedBtn").classList.toggle("hidden", !jobs.some((j) => isFinalStatus(j.status)));
  $("#queueList").innerHTML = jobs.map(renderQueueRowHtml).join("");
}

function jobTitle(job) {
  const meta = job.meta || {};
  return meta.beatmap || job.name || job.id;
}

function renderQueueRowHtml(job) {
  const meta = job.meta || {};
  const sub = [meta.playerName, meta.modsString].filter(Boolean).map(escapeHtml).join(" · ");
  let right = `<span class="job-row-status ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>`;
  let line2 = "";
  const waitingForWorker = job.status === "running" && /^waiting for a render worker/.test(job.stage || "");

  if (job.status === "queued") {
    right = `<span class="queue-pos">#${(job.position ?? 0) + 1} in line</span>`;
  } else if (job.status === "running") {
    const eta = job.eta ? ` · ~${escapeHtml(job.eta)} left${job.speed ? ` · ${escapeHtml(job.speed)}x` : ""}` : "";
    line2 = `
      <div class="queue-stage">${escapeHtml(job.stage || "")}${eta}</div>
      <div class="progress-bar small"><div class="progress-fill" style="width:${Number(job.progress) || 0}%"></div></div>`;
  } else if (job.status === "done") {
    const links = [`<a href="/api/render/${escapeHtml(job.id)}/download" download>Download</a>`];
    if (job.shareUrl) links.push(`<a href="${escapeHtml(job.shareUrl)}" target="_blank" rel="noopener">Share link</a>`);
    line2 = `<div class="queue-links">${links.join("")}</div>`;
  } else if (job.status === "error" && job.error) {
    line2 = `<div class="queue-stage err" title="${escapeHtml(job.error)}">${escapeHtml(job.error)}</div>`;
  }

  const cancellable = job.status === "queued" || waitingForWorker;
  const cancelBtn = cancellable
    ? `<button class="queue-cancel" type="button" title="Cancel" data-cancel="${escapeHtml(job.id)}">&times;</button>`
    : "";
  const selected = job.id === state.queue.watchedId ? " selected" : "";
  return `
    <div class="queue-row ${escapeHtml(job.status)}${selected}" data-job-id="${escapeHtml(job.id)}">
      <div class="queue-row-top">
        <span class="queue-title" title="${escapeHtml(jobTitle(job))}">${escapeHtml(jobTitle(job))}</span>
        ${right}${cancelBtn}
      </div>
      ${sub ? `<div class="queue-sub">${sub}</div>` : ""}
      ${line2}
    </div>`;
}

// Unless the user picked a job, keep the detail view on whatever is rendering.
function autoFollow() {
  const q = state.queue;
  const watched = q.jobs.find((j) => j.id === q.watchedId);
  if (q.pinned && watched) return;
  if (watched && !isFinalStatus(watched.status)) return;
  const next = visibleQueueJobs().find((j) => j.status === "running");
  if (next && next.id !== q.watchedId) watchJob(next.id, false);
}

function unwatchJob() {
  if (state.queue.es) state.queue.es.close();
  state.queue.es = null;
  state.queue.watchedId = null;
  state.queue.pinned = false;
  $("#jobActive").classList.add("hidden");
}

function watchJob(jobId, pinned) {
  if (state.queue.es) state.queue.es.close();
  state.queue.watchedId = jobId;
  state.queue.pinned = pinned;
  document.querySelectorAll("#queueList .queue-row").forEach((r) => {
    r.classList.toggle("selected", r.dataset.jobId === jobId);
  });

  const job = state.queue.jobs.find((j) => j.id === jobId);
  $("#jobActive").classList.remove("hidden");
  $("#jobTitle").textContent = job ? jobTitle(job) : `Job ${jobId}`;
  $("#jobResult").classList.add("hidden");
  $("#shareRow").classList.add("hidden");
  $("#resultVideo").removeAttribute("src");
  resetLog($("#jobLog"));
  $("#progressFill").style.width = "0%";
  $("#jobStage").textContent = "connecting...";
  updateEta(null);

  const es = new EventSource(`/api/render/${jobId}/events`);
  state.queue.es = es;
  const mine = () => state.queue.es === es; // ignore events from a stream we've since replaced
  es.addEventListener("log", (e) => mine() && appendLog(JSON.parse(e.data).line));
  es.addEventListener("stage", (e) => {
    if (!mine()) return;
    const { stage, progress, eta, speed } = JSON.parse(e.data);
    $("#jobStage").textContent = stage;
    if (typeof progress === "number") $("#progressFill").style.width = `${progress}%`;
    updateEta(eta, speed);
  });
  es.addEventListener("share", (e) => mine() && showShareLink(JSON.parse(e.data)));
  es.addEventListener("status", (e) => {
    if (!mine()) return;
    const status = JSON.parse(e.data);
    if (status === "queued") $("#jobStage").textContent = "queued";
    if (!isFinalStatus(status)) return;
    es.close();
    updateEta(null);
    $("#jobStage").textContent = status;
    if (status === "done") {
      $("#progressFill").style.width = "100%";
      $("#resultVideo").src = `/api/render/${jobId}/download`;
      $("#downloadLink").href = `/api/render/${jobId}/download`;
      $("#jobResult").classList.remove("hidden");
    }
    refreshQueue();
  });
  es.onerror = () => { /* connection will retry automatically until closed above */ };
}

function updateEta(eta, speed) {
  const el = $("#jobEta");
  if (eta) {
    el.textContent = speed ? `~${eta} left · ${speed}x` : `~${eta} left`;
    el.classList.remove("hidden");
  } else {
    el.textContent = "";
    el.classList.add("hidden");
  }
}

// Log rendering used to freeze the tab: every SSE line did
// `el.textContent += line` followed by `scrollTop = scrollHeight`, which
// forces a synchronous reflow *per line*, on an element that grew without
// bound. danser (-preciseprogress) emits a lot of lines during a render, and
// the /events SSE replays the whole history at once on connect -- so both a
// long render and simply opening an existing job would lock up the page.
//
// Instead: keep a capped in-memory ring per log element and flush it to the
// DOM at most once per animation frame (one textContent write + one reflow),
// no matter how many lines arrived in between. This collapses the bulk replay
// into a single write and bounds the live log.
const LOG_MAX_LINES = 2000;
const _logSinks = new WeakMap();

function _logSink(el) {
  let sink = _logSinks.get(el);
  if (!sink) {
    sink = { lines: [], pending: false };
    _logSinks.set(el, sink);
  }
  return sink;
}

function pushLog(el, line) {
  const sink = _logSink(el);
  sink.lines.push(line);
  if (sink.lines.length > LOG_MAX_LINES) {
    sink.lines.splice(0, sink.lines.length - LOG_MAX_LINES);
  }
  if (!sink.pending) {
    sink.pending = true;
    requestAnimationFrame(() => {
      sink.pending = false;
      el.textContent = sink.lines.join("\n") + "\n";
      el.scrollTop = el.scrollHeight;
    });
  }
}

function resetLog(el) {
  const sink = _logSink(el);
  sink.lines = [];
  sink.pending = false;
  el.textContent = "";
}

function appendLog(line) {
  pushLog($("#jobLog"), line);
}

function showShareLink(url) {
  $("#shareLink").value = url;
  $("#openShareLink").href = url;
  $("#shareRow").classList.remove("hidden");
}

function wireShareButtons() {
  $("#copyShareBtn").addEventListener("click", async () => {
    const btn = $("#copyShareBtn");
    try {
      await navigator.clipboard.writeText($("#shareLink").value);
      btn.textContent = "Copied!";
    } catch {
      $("#shareLink").select();
      btn.textContent = "Select + Ctrl-C";
    }
    setTimeout(() => (btn.textContent = "Copy"), 1500);
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---- Jobs tab: render history + live log/progress for any job ----

function wireJobsTab() {
  $("#jobsRefreshBtn").addEventListener("click", loadJobsList);
}

async function loadJobsList() {
  const hint = $("#jobsListHint");
  const list = $("#jobsList");
  hint.textContent = "Loading...";
  try {
    const res = await fetch("/api/render");
    if (!res.ok) throw new Error(await res.text());
    const jobs = await res.json();
    if (!jobs.length) {
      hint.textContent = "No jobs yet.";
      list.innerHTML = "";
      return;
    }
    hint.textContent = `${jobs.length} job${jobs.length === 1 ? "" : "s"}, newest first.`;
    list.innerHTML = jobs.map(renderJobRowHtml).join("");
    list.querySelectorAll(".job-row").forEach((row) => {
      row.addEventListener("click", () => selectJob(row.dataset.jobId));
    });
    // Preserve selection highlight if the previously-viewed job is still in the list.
    if (state.jobsDetail.jobId) {
      const row = list.querySelector(`.job-row[data-job-id="${state.jobsDetail.jobId}"]`);
      if (row) row.classList.add("selected");
    }
  } catch (err) {
    hint.textContent = `Failed to load jobs: ${err.message}`;
  }
}

function renderJobRowHtml(job) {
  const meta = job.meta || {};
  const player = meta.playerName ? escapeHtml(meta.playerName) : `<span class="job-row-id">${escapeHtml(job.id)}</span>`;
  const metaLine = meta.playerName
    ? `${escapeHtml(meta.mode || "")} · ${escapeHtml(meta.modsString || "")} · ${escapeHtml(job.id)}`
    : "(replay metadata pending)";
  const when = new Date(job.createdAt).toLocaleString();
  return `
    <div class="job-row" data-job-id="${escapeHtml(job.id)}">
      <div class="job-row-top">
        <span class="job-row-player">${player}</span>
        <span class="job-row-status ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
      </div>
      <div class="job-row-meta">${metaLine}</div>
      <div class="job-row-meta">${escapeHtml(job.stage || "")} · ${when}</div>
    </div>
  `;
}

function selectJob(jobId) {
  closeJobsDetail();
  document.querySelectorAll("#jobsList .job-row").forEach((r) => {
    r.classList.toggle("selected", r.dataset.jobId === jobId);
  });
  state.jobsDetail.jobId = jobId;

  $("#jobsDetailEmpty").classList.add("hidden");
  $("#jobsDetail").classList.remove("hidden");
  $("#jobsDetailTitle").textContent = `Job ${jobId}`;
  $("#jobsDetailStage").textContent = "connecting...";
  $("#jobsDetailProgressFill").style.width = "0%";
  resetLog($("#jobsDetailLog"));
  $("#jobsDetailResult").classList.add("hidden");
  $("#jobsDetailShareRow").classList.add("hidden");
  $("#jobsDetailEta").classList.add("hidden");

  const es = new EventSource(`/api/render/${jobId}/events`);
  state.jobsDetail.es = es;

  es.addEventListener("log", (e) => {
    pushLog($("#jobsDetailLog"), JSON.parse(e.data).line);
  });
  es.addEventListener("stage", (e) => {
    const { stage, progress, eta, speed } = JSON.parse(e.data);
    $("#jobsDetailStage").textContent = stage;
    if (typeof progress === "number") $("#jobsDetailProgressFill").style.width = `${progress}%`;
    const etaEl = $("#jobsDetailEta");
    if (eta) {
      etaEl.textContent = speed ? `~${eta} left · ${speed}x` : `~${eta} left`;
      etaEl.classList.remove("hidden");
    } else {
      etaEl.classList.add("hidden");
    }
  });
  es.addEventListener("share", (e) => {
    const url = JSON.parse(e.data);
    $("#jobsDetailShareLink").value = url;
    $("#jobsDetailOpenShare").href = url;
    $("#jobsDetailShareRow").classList.remove("hidden");
  });
  es.addEventListener("status", (e) => {
    const status = JSON.parse(e.data);
    if (status === "done") {
      $("#jobsDetailProgressFill").style.width = "100%";
      $("#jobsDetailStage").textContent = "done";
      $("#jobsDetailVideo").src = `/api/render/${jobId}/download`;
      $("#jobsDetailDownload").href = `/api/render/${jobId}/download`;
      $("#jobsDetailResult").classList.remove("hidden");
      closeJobsDetail();
    } else if (status === "error" || status === "cancelled") {
      $("#jobsDetailStage").textContent = status;
      closeJobsDetail();
    }
  });
  es.onerror = () => { /* let it retry until we close */ };
}

function closeJobsDetail() {
  if (state.jobsDetail.es) {
    state.jobsDetail.es.close();
    state.jobsDetail.es = null;
  }
}

// ---- Miss analyzer ----

function wireMissAnalyzer() {
  // Source tabs (Upload .osr / Score URL).
  document.querySelectorAll(".miss-src-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const src = btn.dataset.missSrc;
      document.querySelectorAll(".miss-src-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".miss-src-content").forEach((el) => {
        el.classList.toggle("hidden", el.dataset.missSrcContent !== src);
      });
    });
  });

  const dz = $("#missDropzone");
  const input = $("#missReplayFile");
  dz.addEventListener("click", () => input.click());
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("drag");
    if (e.dataTransfer.files[0]) handleMissReplayFile(e.dataTransfer.files[0]);
  });
  input.addEventListener("change", () => {
    if (input.files[0]) handleMissReplayFile(input.files[0]);
  });

  const urlBtn = $("#missAnalyzeUrlBtn");
  urlBtn.addEventListener("click", handleMissScoreUrl);
  $("#missScoreUrl").addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleMissScoreUrl();
  });
}

// Shared result/error handling for both analysis entry points. `doFetch`
// returns the fetch Response promise; everything else (status text,
// error parsing, rendering) is identical.
async function runMissAnalysis(doFetch) {
  const info = $("#missReplayInfo");
  const status = $("#missStatus");
  info.classList.remove("hidden");
  info.textContent = "Analyzing...";
  status.textContent = "Parsing replay + resolving beatmap (this can take a few seconds on a cold cache)...";
  for (const id of ["#missSimPanel", "#missListPanel", "#missPlayPanel"]) {
    $(id).classList.add("hidden");
  }

  try {
    const res = await doFetch();
    const text = await res.text();
    if (!res.ok) {
      // Error body is JSON ({error}) for known-shape failures, plain text
      // for 500s. Prefer the JSON message; fall back to the raw text.
      let msg = text;
      try {
        const j = JSON.parse(text);
        if (j && j.error) msg = j.error;
      } catch { /* not JSON -- use the raw text as-is */ }
      throw new Error(msg);
    }
    renderMissResults(JSON.parse(text));
    status.textContent = "";
  } catch (err) {
    info.textContent = `Couldn't analyze replay: ${err.message}`;
    status.textContent = "";
  }
}

async function handleMissReplayFile(file) {
  const buf = await file.arrayBuffer();
  await runMissAnalysis(() =>
    fetch("/api/miss-analyzer/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: buf,
    })
  );
}

async function handleMissScoreUrl() {
  const url = $("#missScoreUrl").value.trim();
  if (!url) {
    $("#missStatus").textContent = "Paste a score URL first.";
    return;
  }
  await runMissAnalysis(() =>
    fetch("/api/miss-analyzer/analyze-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scoreUrl: url }),
    })
  );
}

// osu!standard accuracy + letter grade from a judgement breakdown.
function computeAccGrade(n300, n100, n50, n0) {
  const total = n300 + n100 + n50 + n0;
  if (total === 0) return { acc: 100, grade: "SS" };
  const acc = ((300 * n300 + 100 * n100 + 50 * n50) / (300 * total)) * 100;
  const r300 = n300 / total;
  const r50 = n50 / total;
  let grade;
  if (n100 === 0 && n50 === 0 && n0 === 0) grade = "SS";
  else if (r300 > 0.9 && r50 < 0.01 && n0 === 0) grade = "S";
  else if ((r300 > 0.8 && n0 === 0) || r300 > 0.9) grade = "A";
  else if ((r300 > 0.7 && n0 === 0) || r300 > 0.8) grade = "B";
  else if (r300 > 0.6) grade = "C";
  else grade = "D";
  return { acc, grade };
}

// "What if you hadn't missed" -- turns every header miss into a 300 and
// shows the accuracy/grade/pp the otherwise-identical play would have hit.
function renderSimulation(header, detectedMisses, pp) {
  const c = header.counts;
  const cur = computeAccGrade(c.count300, c.count100, c.count50, c.countMiss);
  const sim = computeAccGrade(c.count300 + c.countMiss, c.count100, c.count50, 0);
  const accDelta = sim.acc - cur.acc;

  const col = (label, g, accStr, ppVal, sub) => `
    <div class="sim-col">
      <div class="sim-col-label">${label}</div>
      <div class="sim-grade grade-${g.grade}">${g.grade}</div>
      <div class="sim-acc">${accStr}</div>
      ${ppVal != null ? `<div class="sim-pp">${ppVal.toFixed(0)}<span>pp</span></div>` : ""}
      <div class="sim-sub">${sub}</div>
    </div>`;

  const ppDelta = pp && pp.current != null && pp.fc != null ? pp.fc - pp.current : null;
  const starsChip = pp && pp.stars != null ? `<span class="sim-stars">★ ${pp.stars.toFixed(2)}</span>` : "";

  $("#missSimBody").innerHTML =
    `<div class="sim-cols">` +
      col("This play", cur, `${cur.acc.toFixed(2)}%`, pp?.current, `${header.maxCombo}× combo`) +
      `<div class="sim-arrow">→</div>` +
      col("No misses", sim, `${sim.acc.toFixed(2)}%`, pp?.fc,
        [accDelta >= 0.005 ? `+${accDelta.toFixed(2)}%` : "same acc", ppDelta != null && ppDelta >= 0.5 ? `+${ppDelta.toFixed(0)}pp` : ""].filter(Boolean).join(" · ")) +
    `</div>` +
    `<div class="sim-breakdown">` +
      `<span class="j j300">${c.count300}</span>` +
      `<span class="j j100">${c.count100}</span>` +
      `<span class="j j50">${c.count50}</span>` +
      `<span class="j jmiss">${c.countMiss} miss</span>` +
      starsChip +
    `</div>` +
    `<p class="hint">Recovers all <b>${c.countMiss}</b> of the header's misses as 300s — an upper bound on the accuracy${pp ? " and pp" : ""} this play could have reached. That count includes slider-end and spinner misses, so it can exceed the <b>${detectedMisses}</b> the playfield analyzer marks.${pp ? "" : " (pp calc unavailable for this map.)"}</p>`;

  $("#missSimPanel").classList.remove("hidden");
}

function renderMissResults(data) {
  const { header, beatmap, misses, stats, warning } = data;
  $("#missReplayInfo").innerHTML =
    `<b>${escapeHtml(header.playerName)}</b> &middot; ${escapeHtml(beatmap.artist)} - ${escapeHtml(beatmap.title)} [${escapeHtml(beatmap.version)}]<br>` +
    `mods ${escapeHtml(header.modsString)} &middot; combo ${header.maxCombo}${header.perfectCombo ? " (FC)" : ""} &middot; ` +
    `header reports <b>${header.counts.countMiss}</b> miss${header.counts.countMiss === 1 ? "" : "es"}`;

  renderSimulation(header, misses.length, data.pp);

  const detected = misses.length;
  const reported = header.counts.countMiss;
  $("#missListCount").textContent = `${detected} miss${detected === 1 ? "" : "es"}`;
  const summary = `Detected <b>${detected}</b> on hit-circles/slider-heads.`;
  const delta = detected === reported ? "matches replay header." : `(header says ${reported} -- differences are usually slider-body drops or spinner losses that this analyzer intentionally skips.)`;
  $("#missSummaryText").innerHTML = summary;
  $("#missSummaryStats").innerHTML =
    `${delta}<br>` +
    `Effective OD ${stats.effectiveOD.toFixed(2)} (50-window &plusmn;${stats.hitWindow50Ms.toFixed(1)}ms), ` +
    `effective CS ${stats.effectiveCS.toFixed(2)} (radius ${stats.circleRadiusOsuPx.toFixed(1)}px). ` +
    `Judged ${stats.judgedObjects} objects, skipped ${stats.spinnersSkipped} spinner${stats.spinnersSkipped === 1 ? "" : "s"}.` +
    (warning ? `<br><span style="color:var(--err)">${escapeHtml(warning)}</span>` : "");

  const list = $("#missList");
  if (!detected) {
    list.innerHTML = `<li class="miss-list-empty">No missed hit-circles or slider-heads detected. Nice.</li>`;
  } else {
    list.innerHTML = misses.map((m, i) => {
      const cat = m.diagnosis?.category || "unknown";
      const catLabel = {
        no_tap: "no tap",
        aim_miss: "aim off",
        early_tap: "early",
        late_tap: "late",
        both_off: "both off",
        unknown: "?",
      }[cat] || cat;
      return `
        <li class="miss-list-item" data-miss-index="${i}" data-category="${cat}">
          <div class="miss-item-top">
            <span class="miss-item-time">${formatMs(m.objectTime)}</span>
            <span class="miss-item-cat cat-${cat}">${escapeHtml(catLabel)}</span>
          </div>
          <div class="miss-item-detail">${escapeHtml(m.diagnosis?.text || "no diagnosis")}</div>
        </li>
      `;
    }).join("");
    list.querySelectorAll(".miss-list-item").forEach((li) => {
      li.addEventListener("click", () => selectMiss(misses, Number(li.dataset.missIndex), stats));
    });
    selectMiss(misses, 0, stats);
  }

  $("#missListPanel").classList.remove("hidden");
  $("#missPlayPanel").classList.remove("hidden");
}

// Miss-playback state -- one player instance shared across all misses so
// switching between them cancels the previous rAF loop cleanly.
const missPlayer = {
  miss: null,
  stats: null,
  cursor: [], // [[t,x,y],...] already sorted by t (server emits in order)
  objects: [], // context objects sorted by hit-time
  tMin: 0,
  tMax: 0,
  playStart: 0,
  currentT: 0,
  playing: false,
  speed: 0.5,
  lastRafWall: 0,
  rafId: 0,
};

function selectMiss(misses, index, stats) {
  document.querySelectorAll("#missList .miss-list-item").forEach((li, i) => {
    li.classList.toggle("selected", i === index);
  });
  const m = misses[index];
  if (!m) return;
  $("#missSelectedLabel").textContent = `#${m.objectIndex} @ ${formatMs(m.objectTime)}`;

  // Diagnosis line -- the one-glance "why did this miss happen".
  const diagEl = $("#missDiagnosis");
  if (m.diagnosis) {
    diagEl.dataset.category = m.diagnosis.category;
    diagEl.textContent = m.diagnosis.text;
    diagEl.classList.remove("hidden");
  } else {
    diagEl.classList.add("hidden");
  }

  const ctx = m.context || { objects: [], cursor: [], windowStart: m.objectTime - 1500, windowEnd: m.objectTime + 500 };
  const tMin = ctx.windowStart ?? m.objectTime - 3000;
  const tMax = ctx.windowEnd ?? m.objectTime + 1500;
  // Where Play/Restart begin -- just the approach into the miss, not 3s
  // of empty lead-in. Scrub can still reach the full tMin..tMax range.
  const preempt = stats.preemptMs || 1200;
  const playStart = Math.max(tMin, m.objectTime - preempt - 300);

  // Stop any in-flight playback from the previously-selected miss.
  if (missPlayer.playing) {
    missPlayer.playing = false;
    cancelAnimationFrame(missPlayer.rafId);
  }

  Object.assign(missPlayer, {
    miss: m,
    stats,
    cursor: ctx.cursor.slice().sort((a, b) => a[0] - b[0]),
    objects: ctx.objects.slice().sort((a, b) => a.t - b.t),
    tMin,
    tMax,
    playStart,
    // Land ON the miss moment, paused. This is the "money frame": the
    // note, the cursor's approach into it, and the tap(s) are all right
    // there to read without pressing anything.
    currentT: m.objectTime,
    lastRafWall: 0,
  });
  $("#missPlayBtn").textContent = "▶ Play";

  renderTimingStrip();
  resetMissZoom();

  const scrub = $("#missScrub");
  scrub.min = tMin;
  scrub.max = tMax;
  scrub.step = 5;
  scrub.value = m.objectTime;

  renderMissPlayback();
}

function togglePlay() {
  missPlayer.playing = !missPlayer.playing;
  $("#missPlayBtn").textContent = missPlayer.playing ? "⏸ Pause" : "▶ Play";
  if (missPlayer.playing) {
    missPlayer.lastRafWall = performance.now();
    missPlayer.rafId = requestAnimationFrame(tickPlayback);
  } else {
    cancelAnimationFrame(missPlayer.rafId);
  }
}

function tickPlayback(now) {
  if (!missPlayer.playing) return;
  const dtWall = now - missPlayer.lastRafWall;
  missPlayer.lastRafWall = now;
  // Advance replay time by real-time * speed. Clamp to window end and
  // auto-pause when we reach it so the user isn't stuck watching a
  // frozen frame that they thought was still playing.
  missPlayer.currentT = Math.min(missPlayer.tMax, missPlayer.currentT + dtWall * missPlayer.speed);
  $("#missScrub").value = missPlayer.currentT;
  renderMissPlayback();
  if (missPlayer.currentT >= missPlayer.tMax) {
    missPlayer.playing = false;
    $("#missPlayBtn").textContent = "▶ Play";
    return;
  }
  missPlayer.rafId = requestAnimationFrame(tickPlayback);
}

// Single windowed renderer. Everything is drawn relative to the current
// playhead with a moderate fade window -- like a sane approach rate, not
// the AR0 "everything on screen forever" clutter and not the old
// too-fast 200ms flash. A paused frame shows the ~1s around the playhead:
// the notes in play, the cursor's recent path, and the taps that happened
// nearby -- enough to read the miss, little enough to stay legible.
const TRAIL_MS = 650;       // how far back the cursor trail reaches
const OBJ_FADE_OUT_MS = 450; // how long an object lingers after its hit window
const TAP_FADE_MS = 900;     // how long a tap marker stays visible after it happens

function renderMissPlayback() {
  const { miss: m, stats, cursor, objects, currentT } = missPlayer;
  if (!m) return;
  const r = stats.circleRadiusOsuPx;
  const preempt = stats.preemptMs || 1200;
  const hw50 = stats.hitWindow50Ms || 150;

  const parts = [];
  parts.push(`<rect x="-40" y="-30" width="592" height="444" fill="#0e0c14" />`);
  parts.push(`<rect x="0" y="0" width="512" height="384" fill="none" stroke="var(--border)" stroke-width="1" opacity="0.45" />`);

  // Objects within the visible window (approach -> shortly after hit).
  for (const o of objects) {
    const showFrom = o.t - preempt;
    const objEnd = (o.k === "s" ? (o.et ?? o.t) : o.t) + hw50;
    const showUntil = objEnd + OBJ_FADE_OUT_MS;
    if (currentT < showFrom || currentT > showUntil) continue;

    const isMissed = o.i === m.objectIndex;
    const fadeIn = Math.min(1, (currentT - showFrom) / 250);
    const fadeOut = currentT > objEnd ? Math.max(0, 1 - (currentT - objEnd) / OBJ_FADE_OUT_MS) : 1;
    const op = fadeIn * fadeOut;
    const missedAndPast = isMissed && currentT > o.t + hw50;
    const stroke = missedAndPast ? "#ff4646" : isMissed ? "var(--accent)" : "#9b93bd";

    if (o.k === "s" && o.cp && o.cp.length >= 2) {
      const body = "M " + o.cp.map(([x, y]) => `${x} ${y}`).join(" L ");
      parts.push(`<path d="${body}" fill="none" stroke="${stroke}" stroke-width="${r * 1.9}" stroke-linecap="round" stroke-linejoin="round" opacity="${op * 0.25}" />`);
      parts.push(`<path d="${body}" fill="none" stroke="${stroke}" stroke-width="1.2" opacity="${op * 0.85}" />`);
      const end = o.cp[o.cp.length - 1];
      parts.push(`<circle cx="${end[0]}" cy="${end[1]}" r="${r * 0.6}" fill="none" stroke="${stroke}" stroke-width="1.2" opacity="${op * 0.75}" />`);
    }
    parts.push(`<circle cx="${o.x}" cy="${o.y}" r="${r}" fill="${isMissed ? "rgba(255,102,171,0.12)" : "rgba(200,196,224,0.04)"}" stroke="${stroke}" stroke-width="2" opacity="${op}" />`);

    // Approach ring (4r -> r) while the note is still approaching.
    if (currentT < o.t) {
      // Approach ring shrinks onto the note. Capped at ~2.6x (vs the
      // game's ~4x) so edge-of-playfield rings mostly stay inside the
      // now-tight frame instead of forcing a wide zoomed-out margin.
      const appR = r + 1.6 * r * ((o.t - currentT) / preempt);
      parts.push(`<circle cx="${o.x}" cy="${o.y}" r="${appR}" fill="none" stroke="${stroke}" stroke-width="1.3" opacity="${op * 0.7}" />`);
    }
    if (missedAndPast) {
      parts.push(`<text x="${o.x}" y="${o.y + 4}" text-anchor="middle" font-size="12" font-weight="700" font-family="Consolas, monospace" fill="#ff4646" opacity="${op}">MISS</text>`);
    }
  }

  // Cursor trail: last TRAIL_MS, opacity decaying with age. Held-key
  // segments draw thicker/whiter so tapping is visible in the motion.
  const trailFrom = currentT - TRAIL_MS;
  let prevPt = null;
  for (const f of cursor) {
    if (f[0] < trailFrom) { prevPt = f; continue; }
    if (f[0] > currentT) break;
    if (prevPt) {
      const age = (currentT - f[0]) / TRAIL_MS; // 0 = now, 1 = oldest
      const op = 0.15 + 0.7 * (1 - age);
      const held = (prevPt[3] & 0b1111) !== 0;
      parts.push(
        `<line x1="${prevPt[1]}" y1="${prevPt[2]}" x2="${f[1]}" y2="${f[2]}" ` +
          `stroke="${held ? "#ffffff" : "#66d9ff"}" stroke-width="${held ? 2.4 : 1.4}" ` +
          `opacity="${held ? Math.min(1, op + 0.2) : op}" stroke-linecap="round" />`
      );
    }
    prevPt = f;
  }

  // Tap markers within TAP_FADE_MS of the playhead -- diamonds at the
  // exact tap position, fading as they age so they linger long enough to
  // read but don't pile up into permanent clutter. Green = aim on the
  // note, red (+ leader line) = off.
  for (const tap of (m.taps || [])) {
    const age = currentT - tap.t;
    if (age < 0 || age > TAP_FADE_MS) continue;
    const op = 0.25 + 0.75 * (1 - age / TAP_FADE_MS);
    const color = tap.inRadius ? "#6ee7a0" : "#ff4d6d";
    const d = 7;
    parts.push(
      `<path d="M ${tap.x} ${tap.y - d} L ${tap.x + d} ${tap.y} L ${tap.x} ${tap.y + d} L ${tap.x - d} ${tap.y} Z" ` +
        `fill="${color}" fill-opacity="${op * 0.3}" stroke="${color}" stroke-width="1.8" opacity="${op}" />`
    );
    if (!tap.inRadius) {
      parts.push(`<line x1="${tap.x}" y1="${tap.y}" x2="${m.objectX}" y2="${m.objectY}" stroke="${color}" stroke-width="0.9" stroke-dasharray="3 3" opacity="${op * 0.55}" />`);
    }
    parts.push(`<text x="${tap.x}" y="${tap.y - d - 3}" text-anchor="middle" font-size="9" font-family="Consolas, monospace" fill="${color}" opacity="${op}">${tap.dOffset >= 0 ? "+" : ""}${tap.dOffset}ms</text>`);
  }

  // Live cursor dot at the playhead.
  const cursorAt = cursorPositionAt(cursor, currentT);
  const keysNow = cursorKeysAt(cursor, currentT);
  if (cursorAt) {
    const held = (keysNow & 0b1111) !== 0;
    const dotR = held ? 6 : 5;
    parts.push(`<circle cx="${cursorAt.x}" cy="${cursorAt.y}" r="${dotR}" fill="${held ? "#ffffff" : "#66d9ff"}" stroke="#0e0c14" stroke-width="1.5" />`);
    if (held) parts.push(`<circle cx="${cursorAt.x}" cy="${cursorAt.y}" r="${dotR + 4}" fill="none" stroke="#ffffff" stroke-width="1.4" opacity="0.85" />`);
  }

  document.getElementById("missBaseGroup").innerHTML = parts.join("");
  document.getElementById("missOverlayGroup").innerHTML = "";
  $("#missPlayTime").textContent = `t = ${formatOffsetMs(currentT - m.objectTime)} (${formatMs(currentT)})`;
  updateTimingStripPlayhead();
}

// Timing strip below the scrub bar: colored hit-window bands + tap
// tick marks + playhead. This is what turns "did they tap or not" and
// "was the tap early / late / aimed off" into a single glance.
function renderTimingStrip() {
  const { miss: m, stats } = missPlayer;
  const svg = $("#missTimingStrip");
  if (!m || !stats) { svg.innerHTML = ""; return; }
  const hw50 = stats.hitWindow50Ms;
  // Fixed time span so the visual scale is comparable across misses:
  // ±300ms around the object's own hit time.
  const span = 300;
  const w = 1000, h = 44;
  const objectPx = w / 2;
  const pxPerMs = (w / 2) / span;

  const parts = [];
  parts.push(`<rect x="0" y="0" width="${w}" height="${h}" fill="#161320" rx="6" />`);

  // Hit-window bands from the OD-derived numbers. Widths are the
  // canonical std values relative to the 50 window:
  //   hw300 = 80 - 6*OD   (≈ 0.4x hw50)
  //   hw100 = 140 - 8*OD  (≈ 0.7x hw50)
  //   hw50  = 200 - 10*OD
  const OD = stats.effectiveOD;
  const hw300 = Math.max(0, 80 - 6 * OD);
  const hw100 = Math.max(0, 140 - 8 * OD);
  const band = (winMs, color, opacity) => {
    const x = objectPx - winMs * pxPerMs;
    const bw = winMs * 2 * pxPerMs;
    parts.push(`<rect x="${x}" y="6" width="${bw}" height="${h - 12}" fill="${color}" opacity="${opacity}" rx="3" />`);
  };
  band(hw50, "#ff8a3d", 0.20);   // 50 = orange
  band(hw100, "#ffd23d", 0.28);  // 100 = yellow
  band(hw300, "#6ee7a0", 0.32);  // 300 = green

  // Center line = the object's ideal hit time.
  parts.push(`<line x1="${objectPx}" y1="4" x2="${objectPx}" y2="${h - 4}" stroke="var(--accent)" stroke-width="1.4" />`);

  // Every tap in the ±TAP_LOOKAROUND (≥ ±span here) as a tick,
  // colored by whether the aim was on the note.
  for (const tap of (m.taps || [])) {
    if (Math.abs(tap.dOffset) > span) continue;
    const x = objectPx + tap.dOffset * pxPerMs;
    const color = tap.inRadius ? "#6ee7a0" : "#ff4d6d";
    parts.push(`<line x1="${x}" y1="4" x2="${x}" y2="${h - 4}" stroke="${color}" stroke-width="2" opacity="0.95" />`);
    parts.push(`<circle cx="${x}" cy="${h - 4}" r="2.2" fill="${color}" />`);
  }

  // Placeholder for the playhead (updated separately without a full re-render).
  parts.push(`<line id="missTimingPlayhead" x1="-99" y1="0" x2="-99" y2="${h}" stroke="#ffffff" stroke-width="1.2" opacity="0.85" />`);

  // Legend anchor points (labels are tiny, hint text under the strip
  // spells them out for anyone who can't read the color).
  parts.push(`<text x="6" y="${h - 6}" font-size="9" fill="var(--text-dim)" font-family="Consolas, monospace">-${span}ms</text>`);
  parts.push(`<text x="${w - 6}" y="${h - 6}" font-size="9" fill="var(--text-dim)" font-family="Consolas, monospace" text-anchor="end">+${span}ms</text>`);

  svg.innerHTML = parts.join("");
}

function updateTimingStripPlayhead() {
  const { miss: m, currentT } = missPlayer;
  const ph = document.getElementById("missTimingPlayhead");
  if (!ph || !m) return;
  const span = 300;
  const w = 1000;
  const x = (w / 2) + (currentT - m.objectTime) * ((w / 2) / span);
  if (x < 0 || x > w) { ph.setAttribute("x1", -99); ph.setAttribute("x2", -99); return; }
  ph.setAttribute("x1", x);
  ph.setAttribute("x2", x);
}

function cursorKeysAt(cursor, t) {
  if (!cursor.length) return 0;
  // Walk to the latest frame at or before t.
  let lo = 0, hi = cursor.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cursor[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return cursor[lo][3] || 0;
}

function cursorPositionAt(cursor, t) {
  if (!cursor.length) return null;
  if (t <= cursor[0][0]) return { x: cursor[0][1], y: cursor[0][2] };
  if (t >= cursor[cursor.length - 1][0]) {
    const last = cursor[cursor.length - 1];
    return { x: last[1], y: last[2] };
  }
  // Binary search for the first frame with time > t.
  let lo = 0, hi = cursor.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cursor[mid][0] <= t) lo = mid + 1;
    else hi = mid;
  }
  const [t1, x1, y1] = cursor[lo - 1];
  const [t2, x2, y2] = cursor[lo];
  const a = t2 === t1 ? 0 : (t - t1) / (t2 - t1);
  return { x: x1 + (x2 - x1) * a, y: y1 + (y2 - y1) * a };
}

function formatOffsetMs(ms) {
  const sign = ms >= 0 ? "+" : "−";
  return `${sign}${Math.abs(ms / 1000).toFixed(2)}s`;
}

function wireMissPlayer() {
  $("#missPlayBtn").addEventListener("click", () => {
    if (!missPlayer.miss) return;
    // Starting a fresh play from a resting/ended position rewinds to the
    // approach start so you watch the run-in, not zero seconds from wherever.
    if (!missPlayer.playing && missPlayer.currentT >= missPlayer.tMax - 1) {
      missPlayer.currentT = missPlayer.playStart;
      $("#missScrub").value = missPlayer.playStart;
      renderMissPlayback();
    }
    togglePlay();
  });
  $("#missRestartBtn").addEventListener("click", () => {
    if (!missPlayer.miss) return;
    missPlayer.currentT = missPlayer.playStart;
    $("#missScrub").value = missPlayer.playStart;
    renderMissPlayback();
    if (!missPlayer.playing) togglePlay();
  });
  $("#missSpeed").addEventListener("change", (e) => {
    missPlayer.speed = Number(e.target.value) || 0.5;
  });
  $("#missScrub").addEventListener("input", (e) => {
    if (!missPlayer.miss) return;
    // Pause during manual scrub so playback doesn't fight the user's drag.
    if (missPlayer.playing) togglePlay();
    missPlayer.currentT = Number(e.target.value);
    renderMissPlayback();
  });
}

function formatMs(ms) {
  const total = Math.round(ms);
  const mm = Math.floor(total / 60000);
  const ss = Math.floor((total % 60000) / 1000).toString().padStart(2, "0");
  const rest = (total % 1000).toString().padStart(3, "0");
  return `${mm}:${ss}.${rest}`;
}

init();
