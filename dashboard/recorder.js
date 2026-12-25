// Our own recorder: when a camera reports motion or a doorbell press, this computer opens the
// camera's stream and records it until the motion ends plus the camera's "after" time (see
// camsettings.js). Finished clips go through the same path as the maker's clips: thumbnail,
// on-device labels, timeline and the archive drive. Nothing depends on the maker's cloud plan.
//  - Cloud and battery cameras take a few seconds to wake, so the first seconds of an event can
//    be missed; cameras that stream all the time don't have that gap.
//  - A wired camera can keep its stream on ("Keep stream on" in Camera settings): the camera hub
//    then holds the last seconds of video, and each recording starts the camera's "before" seconds
//    before the motion. Costs a steady stream from the camera all day. Not for battery cameras.
//  - Each camera can be switched off in Camera settings ("Record on this computer"), e.g. to
//    spare a battery camera. HOMECAM_RECORD=0 turns the recorder off entirely.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const WORK = path.join(DIR, 'recording');
// Length: until motion ends plus the "after" time. Plain motion stops at 5 minutes (wind, rain,
// a passing shadow shouldn't run a battery camera down). While a person is in view it keeps going
// up to 10 minutes, and if they are still there a new recording starts straight away.
const MAX = (+process.env.HOMECAM_RECORD_MAX_MIN || 10) * 60e3;            // longest single recording, while a person is in view
const PLAIN_MAX = Math.min(MAX, (+process.env.HOMECAM_RECORD_PLAIN_MIN || 5) * 60e3);   // longest with no person seen in the last 2 minutes
const PERSON_HOLD = 30e3;          // a person seen this recently counts as motion still going on
// Ring-style cameras report motion as a fixed 30 s on/off pulse whatever is happening, while the
// maker's own clip runs 90 s or more: a recording here runs at least this long from the motion, or
// a person who walks up late in the maker's clip is in no recording here at all. Battery cameras
// too: the maker's own recording has them awake for that long anyway. Linked recordings already
// run as long as the camera that started them.
const MIN_REC = (+process.env.HOMECAM_RECORD_MIN_S || 95) * 1000;
// Wired cameras match the maker's own clip (about 126 s on a doorbell): at 95 s, people who walked up
// in its last half minute were in no recording here (twice in two days). Battery cameras keep 95 s.
const MIN_REC_WIRED = Math.max(MIN_REC, (+process.env.HOMECAM_RECORD_MIN_WIRED_S || 130) * 1000);
const minRec = rec => rec.battery ? MIN_REC : MIN_REC_WIRED;
const MIN_BYTES = 60e3;            // anything smaller never got real video
const DOORBELL_AFTER = 30;         // seconds kept after a doorbell press, at least

let connectFn = null, camsettings = null, onClip = null, hooks = {}, attachedTo = null;
const FRAME_SECS = MAX / 1000;        // look at a picture every second for the whole recording (a person can walk up well after the first motion)
let lastError = null, made = 0, lastClip = null;
const recErrors = [];   // { t, name, what } for the last day (selfcheck.js)
function recError(name, what) { const now = Date.now(); recErrors.push({ t: now, name, what }); while (recErrors.length && now - recErrors[0].t > 864e5) recErrors.shift(); }
const WARM_FILE = path.join(DIR, 'warm-cameras.json');   // cameras whose hub prebuffer this app switched on
let warmOn = {}; try { warmOn = JSON.parse(fs.readFileSync(WARM_FILE, 'utf8')); } catch {}
const active = new Map();          // camera id -> recording
const byName = new Map();          // camera name -> device (for linked cameras)
const listeners = [];

fs.mkdirSync(WORK, { recursive: true, mode: 0o700 });
// Leftovers from a crash or restart are incomplete: remove them.
for (const n of fs.readdirSync(WORK)) fs.rmSync(path.join(WORK, n), { force: true });

const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 60e3 }, e => e ? rej(e) : res()));

function wants(name) {
  try { return camsettings.get(name).record !== false; } catch { return true; }
}
// Cameras that stop detecting motion while a stream is open (cloud cameras such as Ring): a stream
// kept on all day would blind them, so "Keep stream on" never applies to them.
const NO_WARM = /^@scrypted\/ring$/;
function noWarm(c, id) { try { return NO_WARM.test(c.systemManager.getSystemState()[id].pluginId?.value || ''); } catch { return false; } }
function isBattery(c, id) { try { return typeof c.systemManager.getSystemState()[id].batteryLevel?.value === 'number'; } catch { return false; } }
// Seconds of video from before the event, for a camera whose stream is kept on; 0 otherwise.
function preSecs(c, dev) {
  let s = {}; try { s = camsettings.get(dev.name); } catch {}
  return s.warm && s.record !== false && !isBattery(c, dev.id) && !noWarm(c, dev.id) && warmOn[dev.name] ? Math.max(0, +s.before || 0) : 0;
}
// Turns the camera hub's prebuffer on for cameras set to "Keep stream on", and off again only for
// cameras this app switched on (a prebuffer the owner set up in the hub by hand is left alone).
async function syncWarm(c) {
  const sm = c.systemManager;
  for (const id of Object.keys(sm.getSystemState())) {
    const dev = sm.getDeviceById(id);
    if (!dev || !(dev.interfaces || []).includes('VideoCamera') || !(dev.interfaces || []).includes('Settings')) continue;
    let s = {}; try { s = camsettings.get(dev.name); } catch {}
    const want = !!(s.warm && s.record !== false && !isBattery(c, id) && !noWarm(c, id));
    if (!want && !warmOn[dev.name]) continue;
    try {
      const st = (await dev.getSettings()).find(x => x.key === 'prebuffer:enabledStreams'); if (!st) continue;
      const on = Array.isArray(st.value) && st.value.length > 0;
      if (want && !on && (st.choices || []).length) { await dev.putSetting('prebuffer:enabledStreams', [st.choices[0]]); warmOn[dev.name] = Date.now(); }
      else if (want && on && !warmOn[dev.name]) warmOn[dev.name] = Date.now();
      else if (!want && warmOn[dev.name]) { if (on) await dev.putSetting('prebuffer:enabledStreams', []); delete warmOn[dev.name]; }
      else continue;
      fs.writeFileSync(WARM_FILE, JSON.stringify(warmOn), { mode: 0o600 });
    } catch (e) { lastError = `${dev.name}: keep stream on: ${String(e.message || e).slice(0, 120)}`; }
  }
}
function afterSecs(name, doorbell) {
  let a = 30; try { a = camsettings.get(name).after; } catch {}
  return Math.max(a, doorbell ? DOORBELL_AFTER : 0);
}

// Linked cameras ("also record" in Camera settings) start with the camera that saw the event and
// keep recording as long as it does. A linked recording never starts further links.
// Battery cameras are woken for a link only when it matters: a doorbell press, or a person seen
// by the camera that started it (checked every second below). Waking them for every plain motion
// on a busy wired camera (cars passing) ran them down: one battery camera was woken about 100
// times a week while seeing motion of its own 5 times.
const battery = new Set();   // ids of battery cameras (filled in attach())
// Linked cameras record on every motion at the first camera, passing cars included (the owner's rule).
// Battery ones: only while at LINK_FLOOR % or more (below it, only for a person, a vehicle that stops or
// the doorbell, so the camera isn't run flat), and SHORT_LINK long unless one of those turns up.
const LINK_FLOOR = +(process.env.HOMECAM_LINK_MIN_BATTERY || 30), SHORT_LINK = (+process.env.HOMECAM_LINK_SHORT_S || 45) * 1000;
function charged(id) { try { return attachedTo.systemManager.getSystemState()[id].batteryLevel.value >= LINK_FLOOR; } catch { return false; } }
const plainOnly = src => src && !src.batteryLinked && src.kind !== 'ding';
// Starts them and returns the names asked to record.
function startLinked(name, kind, onlyBattery) {
  const asked = [];
  let also = []; try { also = camsettings.get(name).also || []; } catch {}
  for (const n of also) {
    const d = byName.get(n); if (!d || n === name) continue;
    const bat = battery.has(d.id);
    if (onlyBattery ? bat : (!bat || kind === 'ding' || charged(d.id))) { if (wants(n)) asked.push(n); begin(d, 'linked', name); }
  }
  return asked;
}

async function begin(dev, kind, source, prev) {
  const id = dev.id, name = dev.name;
  const asked = kind !== 'linked' ? startLinked(name, kind) : [];
  const cur = active.get(id);
  if (cur) { if (asked.length) cur.asked = [...new Set([...(cur.asked || []), ...asked])]; cur.until = Math.max(cur.until, Date.now() + afterSecs(name, kind === 'ding') * 1000); if (kind === 'ding') cur.kind = 'ding'; return; }
  if (!wants(name)) return;
  const rec = { id, name, kind, source: kind === 'linked' ? source : null, trigger: Date.now(), until: Date.now() + afterSecs(name, kind === 'ding') * 1000, asked, motion: kind === 'motion', proc: null, firstData: 0, battery: battery.has(dev.id), dmg: 0 };
  if (prev) { rec.motion = prev.motion; rec.lastPerson = prev.lastPerson; rec.anyPerson = prev.anyPerson; rec.continued = true; rec.tries = (prev.tries || 0) + (prev.firstData && Date.now() - prev.firstData > MAX - 15e3 ? 0 : 1); if (prev.batteryLinked) { rec.batteryLinked = true; rec.linkedAt = prev.linkedAt; rec.linkedWhy = prev.linkedWhy; } }
  active.set(id, rec);
  try {
    const c = await connectFn();
    rec.pre = preSecs(c, dev) * 1000;   // a warm camera hands over the seconds before the event too
    const mo = await dev.getVideoStream(rec.pre ? { video: { codec: 'h264' }, prebuffer: rec.pre } : { video: { codec: 'h264' } });
    const input = await c.mediaManager.convertMediaObjectToJSON(mo, 'x-scrypted/x-ffmpeg-input');
    const ffmpeg = await c.mediaManager.getFFmpegPath();
    rec.ffmpeg = ffmpeg;
    rec.file = path.join(WORK, `${rec.trigger}-${Math.random().toString(36).slice(2, 8)}.mp4`);
    // Same clean-up as live view: damaged frames from a weak Wi-Fi link are dropped, and the
    // picture is re-encoded with the Mac's hardware encoder so every phone can play it.
    const args = ['-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-stats_period', '0.5', '-fflags', '+discardcorrupt', '-threads', '1',
      '-ec', 'guess_mvs+deblock+favor_inter', '-discard_damaged_percentage', '2', ...(input.inputArguments || []),
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', process.env.HOMECAM_LIVE_ENCODER || 'h264_videotoolbox', '-b:v', process.env.HOMECAM_RECORD_BITRATE || '3000k',
      '-g', '50', '-bf', '0', '-profile:v', 'main',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '48000',
      '-movflags', '+faststart', '-t', String(MAX / 1000), '-y', rec.file,
      // second output: one small picture a second, overwritten, for fast alerts (see watchFrames)
      '-map', '0:v:0', '-vf', 'fps=1,scale=640:-2', '-q:v', '5', '-update', '1', '-t', String(FRAME_SECS), '-y', rec.file.replace(/\.mp4$/, '-live.jpg')];
    const proc = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    clockFirstFrame(rec, proc);
    rec.proc = proc;
    // damaged pictures from the camera's link (the decoder reports them): counted for the log
    let err = ''; proc.stderr.on('data', d => { err = (err + d).slice(-300); const m = String(d).match(/error while decoding|concealing \d+/g); if (m) rec.dmg += m.length; });
    const watch = setInterval(() => { try { if (!rec.firstData && fs.statSync(rec.file).size > 0) rec.firstData = Date.now(); } catch {} }, 250);
    watchFrames(rec);
    proc.on('exit', () => { clearInterval(watch); fs.rmSync(rec.file.replace(/\.mp4$/, '-live.jpg'), { force: true }); rec.err = err;
      finish(rec).catch(e => { lastError = String(e.message || e); });
      // still someone there at the 10-minute mark: carry on in a new recording
      const ranOut = rec.firstData && Date.now() - rec.firstData > MAX - 15e3;
      if (!rec.stopping && !rec.source && ranOut && rec.lastPerson && Date.now() - rec.lastPerson < 2 * 60e3) {
        setTimeout(() => { if (active.has(id)) return; begin(dev, 'motion', null, rec).catch(() => {}); }, 0);
      } else if (!rec.stopping && !ranOut && (rec.tries || 0) < (rec.firstData ? 3 : 5)) {
        // The stream dropped before the recording was due to end (a battery camera on weak Wi-Fi
        // streamed 19 s and the recording came to nothing): open it again while it is still wanted.
        const wanted = rec.source ? [...active.values()].some(r => r.name === rec.source && !r.stopping) : (rec.motion || Date.now() < rec.until || Date.now() < rec.trigger + minRec(rec));
        recError(name, 'stream ended early');
        console.log(new Date().toISOString(), 'stream ended early', name, `after ${rec.firstData ? ((Date.now() - rec.firstData) / 1000).toFixed(0) + 's of video' : 'no video'}`, wanted ? `(retry ${(rec.tries || 0) + 1})` : '(no longer needed)', (err || '').trim().slice(-120));
        // The camera sent no video at all: wake its linked battery cameras now, so the scene is
        // covered from there while this one is tried again (a doorbell sent nothing on three tries
        // and the first 44 s of the motion were in no recording here). Up to 5 tries for no video.
        if (wanted && !rec.firstData && !rec.source && !rec.batteryLinked && rec.kind !== 'ding') { rec.batteryLinked = true; rec.linkedAt = Date.now(); rec.linkedWhy = 'no video'; startLinked(rec.name, rec.kind, true); }
        if (wanted) setTimeout(() => { if (active.has(id)) return; begin(dev, rec.kind, rec.source, rec).catch(() => {}); }, 1000);
      }
    });
  } catch (e) {
    active.delete(id); lastError = `${name}: ${String(e.message || e).slice(0, 160)}`;
    recError(name, 'could not start');
    console.log(new Date().toISOString(), 'recording could not start', name, kind, String(e.message || e).slice(0, 160));
  }
}

// Stop recordings whose time is up (motion over and the "after" time passed).
setInterval(() => {
  for (const rec of active.values()) {
    if (!rec.proc || rec.stopping) continue;
    if (!rec.source && !rec.batteryLinked && rec.kind !== 'ding') {
      // a person, or a vehicle that pulled up and stayed (trackParked): now wake linked battery cameras. Also when this camera's live check can't keep up
      // (over 0.7 s a picture) or keeps failing: then nothing here can say no one is there.
      // Decoder errors (rec.dmg) are only logged, never a reason to wake: "3 or more" was true of nearly
      // every recording from a weak-Wi-Fi camera, woke the battery cameras for each passing car and
      // tripled the time a picture check took. Pick a level from the logged counts first.
      const L = rec.looks, blind = rec.firstData && Date.now() - rec.firstData > 8e3 && (!L || L.n < 3 ? Date.now() - rec.firstData > 15e3 : (L.ms / L.n > 700 && active.size < 2) || L.fail * 2 >= L.n);   // slow with other cameras recording is this computer being busy: waking two more made it slower still (100 ms a picture alone, 600-2500 with three or four)
      const person = Math.max(rec.lastPerson || 0, rec.anyPerson || 0) >= rec.trigger, stopped = (rec.vehicleStay || 0) >= rec.trigger;
      if (person || stopped || (blind && hooks.onFrame)) { rec.batteryLinked = true; rec.linkedAt = Date.now(); rec.linkedWhy = person ? '' : stopped ? 'vehicle stopped' : 'checks slow'; startLinked(rec.name, rec.kind, true); }
    }
    const src = rec.source && [...active.values()].find(r => r.name === rec.source && !r.stopping);
    if (src && !(rec.battery && plainOnly(src) && rec.firstData && Date.now() - rec.firstData > SHORT_LINK)) continue;   // linked: wait for the camera that saw it
    if (!rec.firstData && Date.now() - rec.trigger > 60e3) { rec.stopping = true; try { rec.proc.kill('SIGKILL'); } catch {} continue; }   // camera never woke
    const seenAt = Math.max(rec.lastPerson || 0, rec.anyPerson || 0);   // any person the detector sees holds the recording open
    const person = seenAt && Date.now() - seenAt < PERSON_HOLD;
    const plainCap = rec.firstData && Date.now() - rec.firstData > PLAIN_MAX && !(rec.lastPerson && Date.now() - rec.lastPerson < 2 * 60e3);
    if (person && !plainCap) { rec.until = Math.max(rec.until, Date.now() + afterSecs(rec.name) * 1000); continue; }
    // the "after" time counts from real video too: the camera's wake-up doesn't eat into it
    const minEnd = rec.firstData ? Math.max(rec.firstData + afterSecs(rec.name, rec.kind === 'ding') * 1000,
      !rec.source ? rec.trigger + minRec(rec) : 0) : Infinity;
    if (src || plainCap || (!rec.motion && Date.now() > rec.until && Date.now() > minEnd)) { rec.stopping = true; try { rec.stopAt = Date.now(); rec.proc.stdin.write('q'); } catch {} setTimeout(() => { try { rec.proc.kill('SIGKILL'); } catch {} }, 10e3); }
  }
}, 1000);

// A vehicle that pulls up and stays (parks, drops someone off) wakes linked battery cameras like a
// person does; one just passing, or one parked there the whole time, does not. Fed each picture's
// vehicle boxes ([x, y, w, h], fractions of the picture) in order; returns the tracks, each with
// parked: true once it was seen moving (first and latest place overlap under half) and then held
// still for STAY_MS. A stop at a stop sign that long counts too. Merely coming into view is not
// enough: at night the detector loses and finds a parked car again, and counting that as an
// arrival woke a battery camera on nearly every recording.
const STAY_MS = (+process.env.HOMECAM_VEHICLE_STAY_S || 5) * 1000;
const iou = (a, b) => {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1), u = a[2] * a[3] + b[2] * b[3] - i;
  return u > 0 ? i / u : 0;
};
function trackParked(tracks, boxes, now, frameNo) {
  tracks = (tracks || []).filter(t => now - t.hist[t.hist.length - 1].t < 3000);   // lost for 3 s: gone
  const used = new Set();
  for (const b of boxes) {
    let best = null, bi = 0.3;
    for (const t of tracks) { if (used.has(t)) continue; const v = iou(t.hist[t.hist.length - 1].b, b); if (v > bi) { bi = v; best = t; } }
    if (best) { used.add(best); best.hist.push({ t: now, b }); best.hist = best.hist.filter(h => now - h.t < STAY_MS + 15e3); }
    else { const t = { first: frameNo, b0: b, hist: [{ t: now, b }] }; tracks.push(t); used.add(t); }
  }
  for (const t of tracks) {
    if (t.parked) continue;
    const cur = t.hist[t.hist.length - 1].b, since = t.hist.filter(h => now - h.t <= STAY_MS);
    const back = t.hist.filter(h => h.t <= now - STAY_MS).pop();   // where it was STAY_MS ago
    const still = !!back && iou(back.b, cur) > 0.7 && since.every(h => iou(h.b, cur) > 0.7);
    const moved = iou(t.b0, cur) < 0.5;
    if (still && moved) t.parked = now;
  }
  return tracks;
}

// Hands each new picture to hooks.onFrame (one at a time) for the first FRAME_SECS of video.
function watchFrames(rec) {
  if (!hooks.onFrame) return;
  const f = rec.file.replace(/\.mp4$/, '-live.jpg');
  let last = 0, busy = false, looked = 0;
  const t = setInterval(async () => {
    if (!active.has(rec.id) || (rec.firstData && Date.now() - rec.firstData > (FRAME_SECS + 2) * 1000)) return clearInterval(t);
    if (busy) return;
    let m = 0; try { m = fs.statSync(f).mtimeMs; } catch { return; }
    if (m === last) return;
    // three or more cameras at once: linked ones are looked at every 3 s, leaving room for the one that saw the motion
    if (rec.source && active.size >= 3 && Date.now() - looked < 2800) return;
    looked = Date.now(); last = m; busy = true;
    try { const jpg = fs.readFileSync(f); if (jpg.length > 1000) await hooks.onFrame(rec.name, jpg, rec); } catch {}
    busy = false;
  }, 500);
}

// When the first frame really arrived: the wall clock minus how far into the video ffmpeg is.
// The file itself only grows once ffmpeg has the sound and picture settled, 1-3 seconds after the
// first frame, and its length can't be trusted either (some cameras' video clocks run a few
// percent fast over a long recording). The middle reading of the first ~8 seconds is used.
const middle = a => { const b = [...a].sort((x, y) => x - y); return Math.round(b[b.length >> 1]); };
function clockFirstFrame(rec, proc) {
  const seen = rec.clockReadings = []; let tail = '', t0 = 0;
  proc.stdout.on('data', d => {
    if (rec.firstFrame) return;
    const lines = (tail + d).split('\n'); tail = lines.pop();
    for (const l of lines) {
      const us = l.startsWith('out_time_us=') ? +l.slice(12) : 0; if (!(us > 0)) continue;
      const now = Date.now(); if (!t0) t0 = now;
      if (now - t0 > 1000) seen.push(now - us / 1000);
      if (now - t0 > 8000 && seen.length) { rec.firstFrame = middle(seen); break; }
    }
  });
  proc.stdout.on('error', () => {});
}

async function finish(rec) {
  active.delete(rec.id);
  let size = 0; try { size = fs.statSync(rec.file).size; } catch {}
  if (size < MIN_BYTES) { fs.rmSync(rec.file, { force: true }); if (rec.err) lastError = `${rec.name}: ${rec.err.trim().slice(0, 160)}`; recError(rec.name, 'came to nothing'); console.log(new Date().toISOString(), 'recording empty', rec.name, rec.kind, `${size} bytes`, rec.firstData ? '' : '(camera sent no video)'); return; }
  // The clip starts at its first real frame (see clockFirstFrame). A camera already streaming
  // can hand over a few seconds from before the event: never more than 5, or for a warm camera
  // its "before" time plus up to 10 s back to the hub's last full picture (keyframe).
  const end = rec.stopAt || Date.now();
  if (!rec.firstFrame && (rec.clockReadings || []).length) rec.firstFrame = middle(rec.clockReadings);   // a short recording
  const start = rec.firstFrame ? Math.min(rec.firstData || Infinity, Math.max(rec.trigger - (rec.pre ? rec.pre + 10e3 : 5e3), rec.firstFrame)) : (rec.firstData || rec.trigger);
  const lk = rec.looks ? `checked ${rec.looks.n} pictures (${Math.round(rec.looks.ms / Math.max(1, rec.looks.n))} ms each${rec.looks.fail ? ', ' + rec.looks.fail + ' failed' : ''}), person ${rec.looks.best ? rec.looks.best.toFixed(2) : 'none'}${rec.linkedAt ? `, linked at +${((rec.linkedAt - rec.trigger) / 1000).toFixed(0)}s${rec.linkedWhy ? ' (' + rec.linkedWhy + ')' : ''}` : ''}${rec.dmg ? `, ${rec.dmg} decoder errors` : ''}` : '';
  console.log(new Date().toISOString(), 'recorded', rec.name, rec.kind, `video from +${((start - rec.trigger) / 1000).toFixed(1)}s`, rec.source ? 'linked' : lk);
  const clipId = String(start) + String(Math.floor(Math.random() * 900) + 100);   // numeric, like the maker's clip ids
  const thumb = rec.file.replace(/\.mp4$/, '.jpg');
  try { await run(rec.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(1.5, (rec.trigger - start) / 1000 + 1.5)), '-i', rec.file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', '-y', thumb]); } catch {}
  const dur = Math.max(1000, end - start);
  onClip(clipId, { camera: rec.name, start, dur, kind: rec.kind === 'ding' ? 'ding' : rec.kind === 'linked' ? 'on_demand_link' : 'motion', labels: {}, at: Date.now(), own: true,
    // for the self-checks: what woke linked battery cameras, and how fast the live check was
    asked: rec.asked && rec.asked.length ? rec.asked : undefined,   // linked cameras told to record (scorecard.js linksMissed)
    woke: rec.batteryLinked && !rec.source ? (rec.linkedWhy || 'person') : rec.kind === 'ding' && !rec.source ? 'doorbell' : undefined,
    looks: rec.looks ? { n: rec.looks.n, ms: Math.round(rec.looks.ms / Math.max(1, rec.looks.n)), fail: rec.looks.fail } : undefined }, rec.file, fs.existsSync(thumb) ? thumb : null);
  made++; lastClip = Date.now(); lastError = null;
}

// Listen to every camera's motion and doorbell events. Re-attached when the Scrypted connection changes.
async function attach() {
  let c; try { c = await connectFn(); } catch (e) { lastError = String(e.message || e); return; }
  if (c === attachedTo) return;
  for (const l of listeners.splice(0)) { try { l.removeListener(); } catch {} }
  attachedTo = c;
  const sm = c.systemManager;
  for (const id of Object.keys(sm.getSystemState())) {
    const dev = sm.getDeviceById(id);
    if (!dev || !(dev.interfaces || []).includes('VideoCamera')) continue;
    byName.set(dev.name, dev);
    if (isBattery(c, id)) battery.add(id); else battery.delete(id);
    if ((dev.interfaces || []).includes('MotionSensor')) listeners.push(sm.listenDevice(id, 'MotionSensor', (src, details, data) => {
      const rec = active.get(id);
      if (data) { if (!rec && hooks.onMotion) { try { hooks.onMotion(dev.name); } catch {} } if (rec) rec.motion = true; begin(dev, 'motion'); }
      else if (rec) { rec.motion = false; rec.until = Math.max(rec.until, Date.now() + afterSecs(dev.name) * 1000); }
    }));
    if ((dev.interfaces || []).includes('BinarySensor')) listeners.push(sm.listenDevice(id, 'BinarySensor', (src, details, data) => { if (!data) return; if (hooks.onDing) hooks.onDing(dev.name); begin(dev, 'ding'); }));
  }
}

function start(connect, settings, clipHandler, eventHooks) {
  if (process.env.HOMECAM_RECORD === '0') return;
  connectFn = connect; camsettings = settings; onClip = clipHandler; hooks = eventHooks || {};
  const tick = async () => { await attach(); try { await syncWarm(await connectFn()); } catch {} };
  tick(); setInterval(tick, 60e3);
}

function status() {
  return { on: !!connectFn, recording: [...active.values()].map(r => r.name), warm: Object.keys(warmOn), made, lastClip, lastError, errors: recErrors.slice(-200) };
}

// Record one camera now, as if it saw motion that ended right away (tests, and a future "record now" button).
async function trigger(name, kind) {
  const c = await connectFn(), sm = c.systemManager;
  const dev = Object.keys(sm.getSystemState()).map(i => sm.getDeviceById(i)).find(d => d && d.name === name && (d.interfaces || []).includes('VideoCamera'));
  if (!dev) throw new Error('no camera named ' + name);
  await begin(dev, kind || 'manual');
  const rec = active.get(dev.id); if (rec) rec.motion = false;
}

// The same rule over a finished recording's saved positions (r.dets, pictures evenly spread): did a
// vehicle pull up and stay?
function parkedIn(r) {
  const F = (r && r.dets) || []; let tr = [];
  for (let i = 0; i < F.length; i++) {
    tr = trackParked(tr, (F[i] || []).filter(x => x[0] === 'v' && x[1] >= 0.5 && x[4] * x[5] >= 0.004).map(x => x.slice(2)), r.start + i * (r.dur || 0) / F.length, i);
    if (tr.some(t => t.parked)) return true;
  }
  return false;
}

module.exports = { start, status, trigger, trackParked, parkedIn, recording: () => [...active.keys()] };
