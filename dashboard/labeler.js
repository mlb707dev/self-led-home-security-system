// Clips and labels, built for speed:
//  1. Fetch: as soon as a camera clip exists, it is downloaded to ~/homecam/clipcache so
//     the dashboard plays it from this computer. Cameras with fresh motion are checked
//     every 20 s; all cameras every 5 min.
//  2. Label: separately, frames from each cached clip go through the local object detector
//     (Scrypted's OpenVINO or CoreML plugin) for person / vehicle / animal tags. Vehicles that
//     stay put for the whole clip (parked cars) are ignored. Everything stays on this computer.
// A clip someone taps before it is cached streams while it downloads (see stream()).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const stars = require('./stars');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const STORE = path.join(DIR, 'clips.json');
const THUMBS = path.join(DIR, 'thumbs');
const CACHE = path.join(DIR, 'clipcache');
const EVENTS = path.join(DIR, 'events.log');
const KEEP_DAYS = +(process.env.HOMECAM_LABEL_DAYS || 30);
const CACHE_CLIPS = +(process.env.HOMECAM_CACHE_CLIPS || 150);
const CACHE_DAYS = +(process.env.HOMECAM_CACHE_DAYS || 7);
const CACHE_GB = +(process.env.HOMECAM_CACHE_GB || 10);
// With the archive drive plugged in, every clip also lives there (and plays from there), so the
// internal disk keeps much less: the last 2 days, at most 2 GB, never fewer than the newest 40.
const DRIVE_CACHE = { days: +(process.env.HOMECAM_DRIVE_CACHE_DAYS || 2), gb: +(process.env.HOMECAM_DRIVE_CACHE_GB || 2), clips: 40 };
const FRAMES = 12;

let store = {};
try { store = JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch {}
for (const d of [THUMBS, CACHE]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
let lastError = null, lastRun = null, connectFn = null;
const hot = new Map();          // camera name -> until (ms): recent motion, poll fast
const downloads = new Map();    // clip id -> { file, size, written, done, failed, promise }
const labelQueue = [];

function save() { fs.writeFileSync(STORE + '.tmp', JSON.stringify(store)); fs.renameSync(STORE + '.tmp', STORE); }
const cached = id => path.join(CACHE, id + '.mp4');
const iou = (a, b) => {
  const [ax, ay, aw, ah] = a, [bx, by, bw, bh] = b;
  const x = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx)), y = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const i = x * y; return i / (aw * ah + bw * bh - i || 1);
};
const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 120e3, maxBuffer: 1 << 20 }, e => e ? rej(e) : res()));

async function camByName(c, name) {
  const sm = c.systemManager;
  return Object.keys(sm.getSystemState()).map(id => sm.getDeviceById(id))
    .find(d => d && d.name === name && (d.interfaces || []).includes('VideoClips'));
}

// ---- download (progressive, so playback can start right away) ----
function download(id) {
  if (downloads.has(id)) return downloads.get(id);
  if (fs.existsSync(cached(id))) return null;
  const r = store[id]; if (!r) return null;
  const st = { file: cached(id) + '.part', size: 0, written: 0, done: false, failed: false };
  st.promise = (async () => {
    try {
      // From the camera's own cloud first; a clip it no longer has (too old, this computer's own
      // recordings, or a computer restored from backup) comes back from the cloud backup.
      const fromCamera = async () => {
        const c = await connectFn();
        const cam = await camByName(c, r.camera);
        if (!cam) throw new Error('camera gone');
        const mo = await cam.getVideoClip(id);
        const buf = await c.mediaManager.convertMediaObjectToBuffer(mo, mo.mimeType || 'video/mp4');
        if (buf.slice(0, 8).toString().startsWith('http')) {
          const res = await fetch(buf.toString().trim());
          if (!res.ok) throw new Error('clip download ' + res.status);
          return { size: +res.headers.get('content-length') || 0, chunks: res.body };
        }
        return { size: buf.length, chunks: [buf] };
      };
      let src;
      if (r.own && cloud && cloud.hasClip(id)) src = await cloud.clipStream(id);
      else try { src = await fromCamera(); } catch (e) { if (!(cloud && cloud.hasClip(id))) throw e; src = await cloud.clipStream(id); }
      const fd = fs.openSync(st.file, 'w', 0o600);
      try {
        st.size = src.size;
        for await (const chunk of src.chunks) { fs.writeSync(fd, chunk); st.written += chunk.length; }
      } finally { fs.closeSync(fd); }
      st.size = st.written;
      fs.renameSync(st.file, cached(id)); st.file = cached(id); st.done = true;
      toCloud(); trimCache();
      if (!store[id].labeled && !labelQueue.includes(id)) labelQueue.push(id);
    } catch (e) { st.failed = true; lastError = String(e.message || e); fs.rmSync(st.file, { force: true }); }
    finally { setTimeout(() => downloads.delete(id), 60e3); }
  })();
  downloads.set(id, st);
  return st;
}
// The internal disk keeps the last CACHE_DAYS of clips (at most CACHE_GB), and never fewer than
// the newest CACHE_CLIPS. Age is the clip's own time, not when it was downloaded. Older clips
// live on the archive drive and in the cloud backup.
// With the drive plugged in, a clip leaves the internal disk only once its copy on the drive is
// complete (same size) and the cloud backup has every copy it will send (uploads read from here).
function trimCache() {
  const drive = !!(archive && archive.ready && archive.ready());
  const lim = drive ? DRIVE_CACHE : { days: CACHE_DAYS, gb: CACHE_GB, clips: CACHE_CLIPS };
  const files = fs.readdirSync(CACHE).filter(n => n.endsWith('.mp4')).map(n => {
    const st = fs.statSync(path.join(CACHE, n)), id = n.slice(0, -4);
    return { n, id, size: st.size, t: (store[id] && store[id].start) || st.mtimeMs };
  }).sort((x, y) => y.t - x.t);
  const cutoff = Date.now() - lim.days * 864e5;
  const safe = f => { if (!drive) return true;
    const copy = archive.find(f.id); let same = false; try { same = !!copy && fs.statSync(copy).size === f.size; } catch {}
    return same && (!cloud || !cloud.backedUp || cloud.backedUp(f.id, store[f.id])); };
  let total = 0;
  files.forEach((f, i) => {
    total += f.size;
    if (i >= lim.clips && (f.t < cutoff || total > lim.gb * 1e9) && safe(f)) { fs.rmSync(path.join(CACHE, f.n), { force: true }); total -= f.size; }
  });
}

// What the server needs to answer a (range) request for clip `id`.
// Returns { file, size, ready(end) } where ready resolves when bytes up to `end` exist.
let archive = null; try { archive = require('./archive'); } catch {}
let cloud = null; try { cloud = require('./cloud'); } catch {}
const toCloud = () => { if (cloud) cloud.kick(); };   // offsite copy goes first, as soon as a clip lands
async function stream(id) {
  const old = !fs.existsSync(cached(id)) && archive && archive.find(id);
  if (old) { const size = fs.statSync(old).size; return { file: old, size, ready: async () => true }; }
  if (fs.existsSync(cached(id))) { const size = fs.statSync(cached(id)).size; return { file: cached(id), size, ready: async () => true }; }
  const st = download(id) || downloads.get(id);
  if (!st) return null;
  for (let i = 0; i < 100 && !st.size && !st.done && !st.failed; i++) await new Promise(r => setTimeout(r, 100));
  if (st.failed || (!st.size && !st.done)) return null;
  return {
    get file() { return st.done ? cached(id) : st.file; }, size: st.size,
    ready: async end => { for (let i = 0; i < 300; i++) { if (st.written > end || st.done) return true; if (st.failed) return false; await new Promise(r => setTimeout(r, 100)); } return false; },
  };
}

// ---- labelling ----
async function findDetector(c) {
  const sm = c.systemManager;
  return Object.keys(sm.getSystemState()).map(id => sm.getDeviceById(id))
    .find(d => d && (d.interfaces || []).includes('ObjectDetection') && /Object Detection$/.test(d.name)) || null;
}
// Width and height of a JPEG, from its start-of-frame marker.
function jpegSize(buf) {
  for (let i = 2; i + 9 < buf.length;) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
    i += 2 + len;
  }
  return null;
}
// Detections with boxes as fractions of the picture ([x, y, w, h], 0..1), so per-camera zones
// can be applied later. Near-duplicate boxes of the same kind are merged.
// Live checks during a recording come first: sorting the maker's clips at the same time slowed
// them about tenfold (1.1 s a picture), a person was missed and linked cameras never woke.
// Background labelling waits while a live check ran in the last 2 s (at most 11 minutes).
let liveAt = 0;
async function yieldToLive() {
  const t0 = Date.now();
  while (Date.now() - liveAt < 2000 && Date.now() - t0 < 11 * 60e3) await new Promise(r => setTimeout(r, 250));
}
async function detect(c, det, jpg) {
  const r = await det.detectObjects(await c.mediaManager.createMediaObject(jpg, 'image/jpeg'));
  const [W, H] = (r.inputDimensions && r.inputDimensions[0] ? r.inputDimensions : jpegSize(jpg)) || [640, 360];
  const all = (r.detections || []).filter(d => d.score >= 0.4 && ['person', 'vehicle', 'animal'].includes(d.className))
    .map(d => { const [x, y, w, h] = d.boundingBox || [0, 0, W, H];
      return { c: d.className, s: +d.score.toFixed(2), b: [x / W, y / H, w / W, h / H].map(v => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000) }; })
    .sort((a, b) => b.s - a.s);
  const out = [];
  for (const d of all) if (!out.some(o => o.c === d.c && iou(o.b, d.b) > 0.6)) out.push(d);
  return out;
}
// Turn per-frame detections into labels. opt comes from the camera's settings (camsettings.options).
function summarize(perFrame, opt) {
  opt = opt || { min: 0.5, strong: 0.75, vmin: 0.6, keep: () => true };
  perFrame = perFrame.map(f => f.filter(d => d.s >= opt.min && opt.keep(d)));
  const labels = {}, n = perFrame.length;
  for (const cls of ['person', 'animal']) {
    const hits = perFrame.map(f => Math.max(0, ...f.filter(d => d.c === cls).map(d => d.s)));
    if (hits.filter(s => s >= opt.min).length >= 2 || Math.max(0, ...hits) >= opt.strong) labels[cls] = Math.max(...hits);
  }
  const boxes = perFrame.map(f => f.filter(d => d.c === 'vehicle'));
  let moving = 0;
  boxes.forEach(fb => fb.forEach(v => {
    const present = boxes.filter(other => other.some(o => iou(o.b, v.b) > 0.6)).length;
    if (n >= 4 && present < n * 0.8 && v.s >= opt.vmin) moving = Math.max(moving, v.s);
  }));
  if (moving) labels.vehicle = moving;
  return labels;
}
async function labelOne(c, det, id) {
  const r = store[id]; if (!r || r.labeled) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-'));
  try {
    const secs = Math.max(4, (r.dur || 30000) / 1000);
    // one look every 2 seconds (between 12 and 150 looks; a 10-minute recording gets one every 4 s): someone on screen for a few seconds isn't missed
    const n = Math.max(FRAMES, Math.min(150, Math.ceil(secs / 2)));
    const ffmpeg = await c.mediaManager.getFFmpegPath();
    await yieldToLive();
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', cached(id),
      '-vf', `fps=${(n / secs).toFixed(3)},scale=640:-2`, '-frames:v', String(n), '-q:v', '5', path.join(tmp, 'f%03d.jpg')]);
    const per = [];
    for (const f of fs.readdirSync(tmp).filter(f => f.endsWith('.jpg')).sort()) { await yieldToLive(); per.push(await detect(c, det, fs.readFileSync(path.join(tmp, f)))); }
    r.dets = per.map(f => f.map(d => [d.c[0], d.s, ...d.b]));   // compact: [kind letter, score, x, y, w, h]
    r.labels = summarize(per); r.frames = per.length; delete r.error;
  } catch (e) { r.error = String(e.message || e).slice(0, 120); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  r.labeled = Date.now(); save(); toCloud();
}

// ---- discovery ----
let logSize = 0;
function readHot() {
  try {
    const size = fs.statSync(EVENTS).size;
    if (size > logSize && logSize) {
      const fd = fs.openSync(EVENTS, 'r'), b = Buffer.alloc(Math.min(size - logSize, 65536));
      fs.readSync(fd, b, 0, b.length, size - b.length); fs.closeSync(fd);
      for (const m of b.toString().matchAll(/\d\d:\d\d:\d\d \w (.+?) (?:motionDetected|binaryState)/g)) hot.set(m[1].trim(), Date.now() + 6 * 60e3);
    }
    logSize = size;
  } catch {}
}
async function discover(all) {
  const c = await connectFn();
  const sm = c.systemManager;
  const cams = Object.keys(sm.getSystemState()).map(id => sm.getDeviceById(id)).filter(d => d && (d.interfaces || []).includes('VideoClips'));
  const firstRun = !Object.keys(store).length;
  const since = Date.now() - (firstRun ? 3 * 864e5 : all ? 12 * 36e5 : 30 * 60e3);
  const fresh = [];
  for (const cam of cams) {
    if (!all && !((hot.get(cam.name) || 0) > Date.now())) continue;
    let clips = [];
    try { clips = await cam.getVideoClips({ startTime: since, endTime: Date.now() }); } catch { continue; }
    for (const clip of clips) {
      if (store[clip.id] || clip.startTime + (clip.duration || 0) > Date.now() - 5e3) continue;
      const rec = { camera: cam.name, start: clip.startTime, dur: clip.duration || 0, kind: clip.description || 'motion', labels: {}, at: Date.now() };
      // Live-view recordings are kept and labelled too: while someone watches live, some cloud cameras save
      // motion and doorbell moments inside the live-view recording instead of a separate clip.
      if (rec.kind === 'on_demand') rec.live = true;
      try {
        if (clip.thumbnailId) {
          const jpg = await c.mediaManager.convertMediaObjectToBuffer(await cam.getVideoClipThumbnail(clip.thumbnailId), 'image/jpeg');
          fs.writeFileSync(path.join(THUMBS, clip.id + '.jpg'), jpg, { mode: 0o600 }); rec.thumb = true;
        }
      } catch {}
      store[clip.id] = rec; fresh.push(clip.id);
    }
  }
  if (fresh.length) save();
  // newest first: download right away (a few at a time), label after
  fresh.sort((a, b) => store[b].start - store[a].start);
  const recent = fresh.filter(id => store[id].start > Date.now() - 12 * 36e5);
  for (const id of recent) { const st = download(id); if (st) await st.promise; }
  for (const id of fresh.filter(id => !recent.includes(id))) if (!labelQueue.includes(id)) labelQueue.push(id);
  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  for (const [id, r] of Object.entries(store)) if (r.start < cutoff && !stars.has(id)) { delete store[id]; fs.rmSync(path.join(THUMBS, id + '.jpg'), { force: true }); }
  lastRun = Date.now();
}

async function labelLoop() {
  for (;;) {
    const id = labelQueue.shift();
    if (!id) { await new Promise(r => setTimeout(r, 3000)); continue; }
    try {
      const c = await connectFn(), det = await findDetector(c);
      if (!det) { lastError = 'no object detector installed'; await new Promise(r => setTimeout(r, 60e3)); labelQueue.unshift(id); continue; }
      if (!fs.existsSync(cached(id))) { const st = download(id); if (st) await st.promise; }
      if (fs.existsSync(cached(id))) await labelOne(c, det, id);
      else { store[id].labeled = Date.now(); store[id].error = 'clip unavailable'; save(); }
    } catch (e) { lastError = String(e.message || e); }
  }
}

function start(connect) {
  connectFn = connect;
  try { logSize = fs.statSync(EVENTS).size; } catch {}
  // live-view recordings from the last day that were skipped before: forget them so they are picked up again
  for (const [id, r] of Object.entries(store)) if (r.live && !r.frames && !r.error && r.start > Date.now() - 864e5) delete store[id];
  // the last day's longer clips were checked with only 12 looks: check them again more closely
  for (const r of Object.values(store)) if (r.frames === 12 && r.dur > 24e3 && r.start > Date.now() - 864e5) { delete r.labeled; delete r.frames; }
  // clips from the last two days labelled before positions were saved: check again so camera zones apply to them
  for (const [id, r] of Object.entries(store)) if (r.labeled && !r.dets && !r.error && r.start > Date.now() - 2 * 864e5 && fs.existsSync(cached(id))) { delete r.labeled; delete r.frames; }
  for (const [id, r] of Object.entries(store)) { if (!r.labeled && (r.frames || r.error)) r.labeled = r.at || Date.now(); if (!r.labeled) labelQueue.push(id); }
  let busy = false, lastAll = 0;
  setInterval(async () => {
    readHot();
    const all = Date.now() - lastAll > 5 * 60e3;
    const anyHot = [...hot.values()].some(t => t > Date.now());
    if (busy || (!all && !anyHot)) return;
    busy = true;
    try { await discover(all); if (all) lastAll = Date.now(); lastError = null; } catch (e) { lastError = String(e.message || e); }
    busy = false;
  }, 20e3);
  setTimeout(() => { lastAll = 0; }, 1000);
  labelLoop();
}

// A clip recorded by this computer (recorder.js): file and thumbnail are moved in, then labelled.
function addOwn(id, rec, file, thumb) {
  const move = (from, to) => { try { fs.renameSync(from, to); } catch { fs.copyFileSync(from, to); fs.rmSync(from, { force: true }); } };   // another disk: copy
  move(file, cached(id));
  if (thumb) { try { move(thumb, path.join(THUMBS, id + '.jpg')); rec.thumb = true; } catch {} }
  store[id] = rec; save(); toCloud(); trimCache();
  if (!labelQueue.includes(id)) labelQueue.unshift(id);
}

// Last look before a recording with nothing found is deleted from the archive drive: one picture
// every second (up to 600), and a lower bar than normal labelling (any person, animal or moving
// vehicle at 35% in two pictures, or 60% in one). Returns the labels found ({} = nothing), or
// null when the check couldn't run (then the recording is kept).
async function deepCheck(file, durMs) {
  const c = await connectFn(), det = await findDetector(c); if (!det) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-deep-'));
  try {
    const secs = Math.max(4, Math.min(600, (durMs || 60e3) / 1000));
    const ffmpeg = await c.mediaManager.getFFmpegPath();
    await new Promise((res, rej) => execFile(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-threads', '2', '-i', file, '-vf', 'fps=1,scale=640:-2', '-frames:v', String(Math.ceil(secs)), '-q:v', '5', path.join(tmp, 'f%04d.jpg')], { timeout: 900e3 }, e => e ? rej(e) : res()));   // a long clip off the drive can take minutes
    const frames = fs.readdirSync(tmp).filter(f => f.endsWith('.jpg')).sort();
    if (!frames.length) return null;
    const per = [];
    for (const f of frames) { await yieldToLive(); per.push(await detect(c, det, fs.readFileSync(path.join(tmp, f)))); }
    return summarize(per, { min: 0.35, strong: 0.6, vmin: 0.5, keep: () => true });
  } catch { return null; }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const KIND = { p: 'person', v: 'vehicle', a: 'animal' };
// Labels for a clip under a camera's current settings (null when the clip has no saved positions).
function relabel(r, opt) {
  if (!r || !Array.isArray(r.dets)) return null;
  return summarize(r.dets.map(f => f.map(([k, s, x, y, w, h]) => ({ c: KIND[k], s, b: [x, y, w, h] }))), opt);
}

// Trim also on a timer (not only when a clip lands), so a freshly plugged-in drive frees the disk.
setTimeout(() => { try { trimCache(); } catch {} }, 2 * 60e3); setInterval(() => { try { trimCache(); } catch {} }, 30 * 60e3);

module.exports = {
  start, stream, relabel, deepCheck,
  // detections in one picture (for fast alerts while a recording is still running)
  detectFrame: async jpg => { liveAt = Date.now(); const c = await connectFn(), det = await findDetector(c); try { return det ? await detect(c, det, jpg) : null; } finally { liveAt = Date.now(); } }, clips: () => store, cachedPath: cached, addOwn, thumbPath: id => path.join(THUMBS, id + '.jpg'),
  status: () => ({ lastRun, lastError, clips: Object.keys(store).length, labelQueue: labelQueue.length, cached: fs.readdirSync(CACHE).length, hot: [...hot.entries()].filter(([, t]) => t > Date.now()).map(([n]) => n) }),
};
