// In-app live view: asks Scrypted for the camera's stream and repackages it as HLS
// (plays natively on iPhone/Safari) in a private temp folder. The stream starts when
// someone opens it and stops 25 seconds after the last viewer leaves, so battery
// cameras are only awake while watched. No Scrypted login is needed on the phone.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const IDLE = 25e3, MAX = 10 * 60e3;
const sessions = new Map();   // id -> { dir, proc, last, started }
const starting = new Map();

function stop(id) {
  const s = sessions.get(id); if (!s) return;
  sessions.delete(id);
  try { s.proc.kill('SIGTERM'); } catch {}
  setTimeout(() => fs.rmSync(s.dir, { recursive: true, force: true }), 2000);
}
setInterval(() => {
  for (const [id, s] of sessions) if (Date.now() - s.last > IDLE || Date.now() - s.started > MAX) stop(id);
}, 5e3);

async function start(connect, id) {
  const c = await connect();
  const dev = c.systemManager.getDeviceById(id);
  if (!dev || !(dev.interfaces || []).includes('VideoCamera')) throw new Error('not a camera');
  const mo = await dev.getVideoStream({ video: { codec: 'h264' } });
  const input = await c.mediaManager.convertMediaObjectToJSON(mo, 'x-scrypted/x-ffmpeg-input');
  const ffmpeg = await c.mediaManager.getFFmpegPath();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-live-'));
  const args = ['-hide_banner', '-loglevel', 'error', ...(input.inputArguments || []),
    '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb', '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '8', '-hls_flags', 'delete_segments+omit_endlist+independent_segments',
    '-hls_segment_filename', path.join(dir, 's%05d.ts'), path.join(dir, 'index.m3u8')];
  const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  proc.stderr.on('data', d => { err = (err + d).slice(-400); });
  const s = { dir, proc, last: Date.now(), started: Date.now(), err: () => err };
  proc.on('exit', () => { if (sessions.get(id) === s) { sessions.delete(id); fs.rmSync(dir, { recursive: true, force: true }); } });
  sessions.set(id, s);
  return s;
}

// Returns a file path to serve, or throws.
async function file(connect, id, name) {
  let s = sessions.get(id);
  if (!s) {
    if (name !== 'index.m3u8') throw new Error('not live');
    if (!starting.has(id)) starting.set(id, start(connect, id).finally(() => starting.delete(id)));
    s = await starting.get(id);
  }
  s.last = Date.now();
  const f = path.join(s.dir, name);
  if (name === 'index.m3u8') {
    // wait for the first segments (cloud and battery cameras can take a few seconds to wake)
    for (let i = 0; i < 60 && !fs.existsSync(f); i++) {
      if (!sessions.has(id)) throw new Error('stream ended: ' + s.err());
      await new Promise(r => setTimeout(r, 500));
    }
  }
  if (!fs.existsSync(f)) throw new Error('not ready');
  return f;
}

// Low-latency path: fragmented MP4 straight from ffmpeg to the page as it arrives
// (~200 ms fragments). The page plays it with Media Source Extensions; well under a
// second behind the camera once the camera is awake.
// Waking a cloud camera takes several seconds, almost all of it on the maker's side, so a
// stream can be started a little early ("warm": a finger on the camera's tile, an alert for
// that camera) and lingers briefly after the viewer leaves. A viewer who arrives while it is
// warm gets the picture at once: the stream header, then everything since the last keyframe.
const LINGER = 20e3;
const pool = new Map();   // id -> { proc, init, gop, viewers:Set, until, started }

// Splits ffmpeg's output into MP4 boxes; remembers the header (ftyp+moov) and the fragments
// since the last keyframe, so a late viewer can start cleanly.
function boxReader(s) {
  let buf = Buffer.alloc(0), pending = [];
  return chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 8) {
      const size = buf.readUInt32BE(0); if (size < 8 || buf.length < size) break;
      const type = buf.toString('latin1', 4, 8), box = buf.subarray(0, size); buf = buf.subarray(size);
      if (type === 'ftyp' || type === 'moov') { s.init = Buffer.concat([s.init || Buffer.alloc(0), box]); s.emit(box); continue; }
      pending.push(box);
      if (type === 'mdat') { const frag = Buffer.concat(pending); pending = []; if (keyFragment(frag)) s.gop = [frag]; else s.gop.push(frag); if (s.gop.length > 80) s.gop = s.gop.slice(-80); s.emit(frag); }
    }
  };
}
// True when the fragment's video track starts on a keyframe (sample_is_non_sync_sample clear).
function keyFragment(frag) {
  const moof = frag.readUInt32BE(0);
  for (let p = 8; p + 8 <= moof;) {
    const size = frag.readUInt32BE(p), type = frag.toString('latin1', p + 4, p + 8);
    if (type === 'traf') {
      let track = 0, def = null, first = null;
      for (let q = p + 8; q + 8 <= p + size;) {
        const bs = frag.readUInt32BE(q), bt = frag.toString('latin1', q + 4, q + 8), fl = frag.readUInt32BE(q + 8) & 0xffffff;
        if (bt === 'tfhd') { track = frag.readUInt32BE(q + 12); let o = q + 16; if (fl & 1) o += 8; if (fl & 2) o += 4; if (fl & 8) o += 4; if (fl & 0x10) o += 4; if (fl & 0x20) def = frag.readUInt32BE(o); }
        if (bt === 'trun') { let o = q + 16; if (fl & 1) o += 4; if (fl & 4) first = frag.readUInt32BE(o); else if (fl & 0x400) { o += (fl & 4 ? 4 : 0) + (fl & 0x100 ? 4 : 0) + (fl & 0x200 ? 4 : 0); first = frag.readUInt32BE(o); } }
        if (bs < 8) break; q += bs;
      }
      if (track === 1) { const f = first != null ? first : def; return f != null && !(f & 0x10000); }
    }
    if (size < 8) break; p += size;
  }
  return false;
}

const noSound = new Map();   // camera id -> until when to skip audio
const silent = id => Date.now() < (noSound.get(id) || 0);
async function open(connect, id) {
  const c = await connect();
  const dev = c.systemManager.getDeviceById(id);
  if (!dev || !(dev.interfaces || []).includes('VideoCamera')) throw new Error('not a camera');
  const mo = await dev.getVideoStream({ video: { codec: 'h264' } });
  const input = await c.mediaManager.convertMediaObjectToJSON(mo, 'x-scrypted/x-ffmpeg-input');
  const ffmpeg = await c.mediaManager.getFFmpegPath();
  // Frames damaged on the camera's Wi-Fi link (missing pieces show as green blocks) are
  // dropped rather than shown: the picture holds the last good frame for a moment instead.
  const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+nobuffer+discardcorrupt', '-flags', 'low_delay',
    // one decoder thread: the decoder can only spot and drop damaged frames when it isn't frame-threaded
    '-threads', '1', '-ec', 'guess_mvs+deblock+favor_inter', '-discard_damaged_percentage', '2', ...(input.inputArguments || []),
    // Re-encode with the Mac's hardware encoder: cameras on lossy links send damaged frames that
    // phone hardware decoders refuse. Full camera resolution up to 1080p, and enough bits that the
    // grain of a night (infrared) picture doesn't turn to blotches (720p at 2 Mbit/s did).
    '-map', '0:v:0', ...(silent(id) ? [] : ['-map', '0:a:0?']),
    // A stream that joins between whole pictures, or whose first whole picture was damaged on the
    // link, decodes to flat grey for seconds (4.5 s on a doorbell at night) and the phone showed it
    // as the live picture. In the first 240 frames only, near-blank pictures (detail under 0.35;
    // grey ~0.17, a night picture 0.85) are dropped: the phone keeps the still until a real picture
    // arrives. Limited to the start so a genuinely blank scene can never freeze the stream.
    '-vf', "entropy=enable='lt(n,240)',metadata=mode=select:key=lavfi.entropy.normalized_entropy.normal.Y:value=0.35:function=greater:enable='lt(n,240)',scale='min(1920,iw)':-2", '-c:v', process.env.HOMECAM_LIVE_ENCODER || 'h264_videotoolbox', '-realtime', '1', '-b:v', process.env.HOMECAM_LIVE_BITRATE || '4500k', '-maxrate', '6000k', '-bufsize', '6000k',
    '-g', '40', '-bf', '0', '-profile:v', 'main',
    ...(silent(id) ? ['-an'] : ['-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '48000']),
    '-f', 'mp4', '-movflags', 'empty_moov+default_base_moof+frag_keyframe', '-frag_duration', '200000', '-flush_packets', '1', 'pipe:1'];
  const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const s = { id, name: dev.name, proc, ffmpeg, init: null, gop: [], viewers: new Set(), until: Date.now() + LINGER, started: Date.now(), err: '', tape: null };
  proc.stderr.on('data', d => { s.err = (s.err + d).slice(-300); });
  // viewers receive whole boxes only (the header, then complete fragments), never a partial one
  s.emit = b => { for (const v of s.viewers) v.write(b); if (s.tape) s.tape.ws.write(b); };
  const read = boxReader(s);
  proc.stdout.on('data', read);
  proc.stdout.on('error', () => {});
  proc.on('exit', () => {
    // The camera announced a sound track but sent none: picture only for this camera for a while,
    // so the reconnect (and the next open) goes straight through.
    if (!s.init && /stream 0:[1-9].*(after EOF|codec parameters)|codec parameters for stream 0:[1-9]/i.test(s.err)) noSound.set(id, Date.now() + 30 * 60e3);
    // Ended by itself (not by this app) while someone was watching: a dropped stream, or one that
    // never showed a picture. Counted on the weekly scorecard.
    if (pool.get(id) === s && s.viewers.size && onIssue) try { onIssue(s.init ? 'drop' : 'nostart', s.name); } catch {}
    if (pool.get(id) === s) pool.delete(id); for (const v of s.viewers) v.end(); s.viewers.clear(); endTape(s);
  });
  return s;
}
const opening = new Map();
function get(connect, id) {
  const s = pool.get(id); if (s && s.proc.exitCode === null) return Promise.resolve(s);
  if (!opening.has(id)) opening.set(id, open(connect, id).then(s => { pool.set(id, s); return s; }).finally(() => opening.delete(id)));
  return opening.get(id);
}
// Start (or keep) a camera's stream for a while with no one watching yet.
async function warm(connect, id, ms) {
  const s = await get(connect, id);
  s.until = Math.max(s.until, Date.now() + (ms || LINGER));
  return true;
}
setInterval(() => {
  for (const [id, s] of pool) {
    // a viewer whose connection died without a 'close' would hold the camera awake: drop it
    for (const v of s.viewers) if (v.res && (v.res.destroyed || (v.res.socket && v.res.socket.destroyed))) { v.res.emit('close'); s.viewers.delete(v); }
    if ((!s.viewers.size && Date.now() > s.until) || Date.now() - s.started > MAX) { pool.delete(id); endTape(s); try { s.proc.kill('SIGTERM'); } catch {} }
    else if (s.tape && !s.viewers.size && Date.now() - s.tape.left > 5e3) endTape(s);   // everyone left: the recording ends here
  }
}, 2e3);

async function pipe(connect, id, res, onEnd) {
  // A battery camera takes seconds to wake. If the phone gives up during that wait, its 'close' has
  // already fired by the time the stream exists: count it as gone, or nobody would ever remove the
  // viewer and the camera would stream (and be recorded) until MAX, 10 minutes.
  let closed = false; const early = () => { closed = true; }; res.once('close', early);
  const s = await get(connect, id);
  res.removeListener('close', early);
  if (closed || res.destroyed || (res.socket && res.socket.destroyed)) { if (onEnd) onEnd(''); return; }   // ends after LINGER (or its warm time) like any unwatched stream
  res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  if (res.socket) res.socket.setNoDelay(true);
  // Already running: the header, then the fragments since the last keyframe; the page jumps to the live edge.
  if (s.init) { res.write(s.init); for (const f of s.gop) res.write(f); }
  startTape(s);
  const v = { res, write: b => res.write(b), end: () => { try { res.end(); } catch {} } };
  s.viewers.add(v);
  let gone = false;
  const leave = () => { if (gone) return; gone = true; s.viewers.delete(v); s.until = Date.now() + LINGER; if (s.tape && !s.viewers.size) s.tape.left = Date.now(); if (onEnd) onEnd(s.err); };
  res.on('close', leave);
  // A viewer that hangs up through a proxy may only half-close the connection: treat that as gone too.
  if (res.socket) res.socket.once('end', leave);
}

// Every live view is also recorded, from the moment someone starts watching until the last viewer
// leaves (the same picture they saw), and handed to onTape (server.js files it as a "Live view"
// recording in Activity). A stream kept warm with no one watching is never recorded.
let onTape = null;
const TAPES = path.join(os.tmpdir(), 'hc-live-tapes');
function startTape(s) {
  if (!onTape || s.tape) return;
  try { fs.mkdirSync(TAPES, { recursive: true }); } catch {}
  const file = path.join(TAPES, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
  s.tape = { file, ws: fs.createWriteStream(file, { mode: 0o600 }), start: Date.now(), left: 0 };
  s.tape.ws.on('error', () => {});
  if (s.init) { s.tape.ws.write(s.init); for (const f of s.gop) s.tape.ws.write(f); }   // from the last full picture
}
function endTape(s) {
  const t = s.tape; if (!t) return; s.tape = null;
  const end = Date.now();
  t.ws.end(() => {
    let size = 0; try { size = fs.statSync(t.file).size; } catch {}
    if (size < 50e3 || end - t.start < 2e3) return fs.rmSync(t.file, { force: true });   // opened and closed straight away
    const thumb = t.file.replace(/\.mp4$/, '.jpg');
    // The tape is fragmented MP4 (pieces with no index, as live view needs). Replay needs an ordinary
    // MP4 with its index up front: without it the iPhone reads the whole file before showing
    // anything (a 10-minute view stayed black). A plain copy of the streams, no re-encode.
    const whole = t.file.replace(/\.mp4$/, '.whole.mp4');
    const r = spawn(s.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', t.file, '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-y', whole], { stdio: 'ignore' });
    const rk = setTimeout(() => r.kill('SIGKILL'), 120e3);
    const remuxed = ok => { clearTimeout(rk);
      try { if (ok && fs.statSync(whole).size > size * 0.9) fs.renameSync(whole, t.file); else fs.rmSync(whole, { force: true }); } catch { fs.rmSync(whole, { force: true }); }
      thumbnail(); };
    r.on('exit', code => remuxed(code === 0)); r.on('error', () => remuxed(false));
    const thumbnail = () => {
    const p = spawn(s.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', t.file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', '-y', thumb], { stdio: 'ignore' });
    const done = () => { try { onTape({ camera: s.name, start: t.start, end }, t.file, fs.existsSync(thumb) ? thumb : null); } catch { fs.rmSync(t.file, { force: true }); } };
    const k = setTimeout(() => p.kill('SIGKILL'), 15e3); p.on('exit', () => { clearTimeout(k); done(); }); p.on('error', () => { clearTimeout(k); done(); });
    };
  });
}
const setTapeHandler = f => { onTape = f; };
let onIssue = null; const setIssueHandler = f => { onIssue = f; };

// A still picture from a running stream: decoded from the last keyframe, so it is whole and current.
function frame(id) {
  const s = pool.get(id);
  if (!s || !s.init || !s.gop.length) return Promise.resolve(null);
  return new Promise(resolve => {
    const p = spawn(s.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'mp4', '-i', 'pipe:0', '-frames:v', '1', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const out = []; p.stdout.on('data', d => out.push(d));
    const t = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.on('exit', () => { clearTimeout(t); const b = Buffer.concat(out); resolve(b.length > 2000 ? b : null); });
    p.stdin.on('error', () => {});
    p.stdin.end(Buffer.concat([s.init, ...s.gop]));
  });
}
// Cameras whose video is flowing right now (or stopped in the last few seconds).
const lastRun = new Map();
setInterval(() => { for (const id of [...pool.keys(), ...sessions.keys()]) lastRun.set(id, Date.now()); }, 1000);
const streaming = id => pool.has(id) || sessions.has(id) || Date.now() - (lastRun.get(id) || 0) < 10e3;

module.exports = { file, pipe, warm, stop, streaming, frame, setTapeHandler, setIssueHandler, active: () => [...sessions.keys()], warmed: () => [...pool.keys()],
  streams: () => [...pool.values()].map(s => ({ id: s.id, name: s.name, age: Date.now() - s.started, viewers: s.viewers.size }))
    .concat([...sessions.entries()].map(([id, s]) => ({ id, name: id, age: Date.now() - s.started, viewers: Date.now() - s.last < 25e3 ? 1 : 0, hls: true }))) };
