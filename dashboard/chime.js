// The doorbell inside the house: when someone presses a doorbell, this computer plays a ding-dong
// through its own speaker (macOS `afplay`). The sound is made here, so there is no file to ship.
// Off until an admin turns it on (Notifications screen). Settings in ~/homecam/chime.json:
//   { on, volume (10-100, % of the speaker's full volume), times (1-3 ding-dongs), fixed }
// The speaker is raised (and unmuted) for the chime only and put back afterwards. fixed: true = the owner
// keeps the speaker on, so its volume is left alone and the chime itself is played louder or softer.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const FILE = path.join(DIR, 'chime.json'), WAV = path.join(DIR, 'chime.wav');
const PLAYER = process.env.HOMECAM_CHIME_PLAYER || '/usr/bin/afplay', OSA = process.env.HOMECAM_CHIME_OSASCRIPT || '/usr/bin/osascript';
const DEFAULT = { on: false, volume: 80, times: 2, fixed: false };

const clean = s => ({ on: !!(s && s.on), volume: Math.round(Math.min(100, Math.max(10, +(s && s.volume) || DEFAULT.volume))), times: Math.round(Math.min(3, Math.max(1, +(s && s.times) || DEFAULT.times))), fixed: !!(s && s.fixed) });
function get() { try { return clean(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { return { ...DEFAULT }; } }
function set(s) {
  const v = clean({ ...get(), ...s });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(v), { mode: 0o600 }); fs.renameSync(FILE + '.tmp', FILE);
  return v;
}

// Two struck bells (E5, then C5), each a few overtones fading out, 16-bit mono at 22 kHz.
function wav(times) {
  const rate = 22050, one = 2.4, n = Math.round(rate * one * times), pcm = Buffer.alloc(n * 2);
  const parts = [[1, 1, 1.6], [2, 0.45, 2.6], [3, 0.22, 4], [4.2, 0.12, 6]];   // overtone, loudness, how fast it fades
  const bell = (t, f) => t < 0 ? 0 : Math.min(1, t / 0.004) * parts.reduce((a, [k, g, d]) => a + g * Math.sin(2 * Math.PI * f * k * t) * Math.exp(-d * t), 0);
  for (let i = 0; i < n; i++) {
    const t = i / rate % one, end = Math.min(1, (one - t) / 0.05);
    const v = (bell(t, 659.26) * (t > 0.65 ? Math.exp(-6 * (t - 0.65)) : 1) + bell(t - 0.65, 523.25)) * end * 0.5;
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32000), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const run = (cmd, args, ms) => new Promise((ok, no) => execFile(cmd, args, { timeout: ms, killSignal: 'SIGKILL' }, (e, out) => e ? no(e) : ok(String(out))));
// macOS can hold a sound program started by this app for good (a security check on what started it, seen as
// a player that never plays), yet lets the same player through as a job of its own. So: one short launchd job per
// chime, which stops a stuck player, writes how it went, and removes itself.
const JOB = process.env.HOMECAM_CHIME_JOB ? process.env.HOMECAM_CHIME_JOB === '1' : process.platform === 'darwin' && !process.env.HOMECAM_CHIME_PLAYER;
const SCRIPT = '"$1" -v "$2" "$3" & p=$!; (sleep "$4"; kill -9 $p) 2>/dev/null & k=$!; wait $p; e=$?; kill $k 2>/dev/null; echo "exit $e" > "$5"; /bin/launchctl remove "$6"';
let jobs = 0;
async function sound(gain, ms) {
  if (!JOB) return run(PLAYER, ['-v', String(gain), WAV], ms);
  const label = `homecam.chime.${process.pid}.${++jobs}`, out = path.join(DIR, `chime-${process.pid}-${jobs}.out`);
  try {
    await run('/bin/launchctl', ['submit', '-l', label, '--', '/bin/bash', '-c', SCRIPT, 'chime', PLAYER, String(gain), WAV, String(Math.ceil(ms / 1000)), out, label], 4000);
    for (const end = Date.now() + ms + 2000; Date.now() < end;) {
      await new Promise(ok => setTimeout(ok, 150));
      let e = null; try { e = /^exit (\d+)/.exec(fs.readFileSync(out, 'utf8')); } catch {}
      if (e && e[1] === '0') return;
      if (e) throw new Error('player ended with ' + e[1]);
    }
    run('/bin/launchctl', ['remove', label], 4000).catch(() => {});
    throw new Error('player never finished');
  } finally { fs.rm(out, { force: true }, () => {}); }
}
let last = null, ringing = null, pressAt = 0;   // last: { at, ok, error, test }
const TOOL = process.env.HOMECAM_CHIME_VOLUME_TOOL || path.join(DIR, 'speaker-volume');   // scripts/speaker-volume.c, if built
// The speaker's volume and mute, { v, muted }; with w given, sets them first. AppleScript hung for good on a
// computer up for 22 days (its speaker was at 0 and muted, so the chime would have been silent), hence TOOL.
let stuckAt = 0;   // the volume could not be reached: don't hold up a real press for it again for 6 h
async function speaker(w) {
  if (Date.now() - stuckAt < 216e5) throw new Error('not reachable from this app');
  try { return await speakerNow(w); } catch (e) { if (e.killed) stuckAt = Date.now(); throw e; }
}
async function speakerNow(w) {
  let m;
  if (fs.existsSync(TOOL)) m = /^(\d+) ([01])/.exec(await run(TOOL, w ? [String(w.v), w.muted ? '1' : '0'] : [], 2500));
  else {
    if (w) await run(OSA, ['-e', `set volume output volume ${w.v}`, '-e', `set volume ${w.muted ? 'with' : 'without'} output muted`], 2500);
    m = /(\d+)\D+(true|false)/.exec(await run(OSA, ['-e', 'set v to (get volume settings)', '-e', '(output volume of v as text) & " " & (output muted of v as text)'], 2500));
  }
  if (!m) throw new Error('speaker volume unreadable');
  return { v: +m[1], muted: m[2] === '1' || m[2] === 'true' };
}
async function play(s) {
  fs.writeFileSync(WAV, wav(s.times));
  // Can't set the volume: play all the same (it may be loud enough), but say so, since it may be silent.
  let before = null, trouble = null;
  if (!s.fixed) try { before = await speaker(); const now = await speaker({ v: s.volume, muted: false }); if (now.muted || Math.abs(now.v - s.volume) > 10) trouble = `speaker stayed at ${now.v}%${now.muted ? ', muted' : ''}`; }
  catch (e) { trouble = 'could not set the speaker volume: ' + String(e.message || e).slice(0, 80); }
  try {
    for (let n = 1; ; n++) {   // the player sometimes never starts: give up on it soon and start another
      try { await sound(s.fixed ? s.volume / 100 : 1, s.times * 2400 + 3000); break; } catch (e) { if (n >= 3) throw e; console.log(new Date().toISOString(), 'chime: player stuck, trying again'); }
    }
  } finally { if (before) await speaker(before).catch(() => {}); }
  if (trouble) throw new Error(trouble);
}
// Ring it. The same press can be reported twice (the camera's event and the log check): 10 s apart at least.
async function ring(opt) {
  const test = !!(opt && opt.test), s = get(), now = Date.now();
  if (!test && (!s.on || now - pressAt < 10e3)) return false;
  if (!test) pressAt = now;
  if (ringing) return ringing;
  ringing = play(s).then(() => { last = { at: now, ok: true, test }; return true; }, e => { last = { at: now, ok: false, test, error: String(e.message || e).slice(0, 160) }; return false; })
    .then(ok => { ringing = null; console.log(new Date().toISOString(), test ? 'chime test' : 'chime', ok ? 'played' : 'FAILED ' + last.error); return ok; });
  return ringing;
}

// Find out early whether the volume can be reached, so the first press after a restart isn't the one that waits.
setTimeout(() => { const s = get(); if (s.on && !s.fixed && !ringing) speaker().catch(() => {}); }, 20e3).unref();

module.exports = { get, set, ring, wav, status: () => { const s = get(); return { ...s, last, blind: !s.fixed && Date.now() - stuckAt < 216e5 }; } };
