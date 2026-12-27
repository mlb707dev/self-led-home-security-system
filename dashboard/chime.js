// The doorbell inside the house: when someone presses a doorbell, this computer plays a ding-dong
// through its own speaker (macOS `afplay`). The sound is made here, so there is no file to ship.
// Off until an admin turns it on (Notifications screen). Settings in ~/homecam/chime.json:
//   { on, volume (10-100, % of the speaker's full volume), times (1-3 ding-dongs) }
// The speaker is raised (and unmuted) for the chime only and put back afterwards.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const FILE = path.join(DIR, 'chime.json'), WAV = path.join(DIR, 'chime.wav');
const PLAYER = process.env.HOMECAM_CHIME_PLAYER || '/usr/bin/afplay', OSA = process.env.HOMECAM_CHIME_OSASCRIPT || '/usr/bin/osascript';
const DEFAULT = { on: false, volume: 80, times: 2 };

const clean = s => ({ on: !!(s && s.on), volume: Math.round(Math.min(100, Math.max(10, +(s && s.volume) || DEFAULT.volume))), times: Math.round(Math.min(3, Math.max(1, +(s && s.times) || DEFAULT.times))) });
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
let last = null, ringing = null, pressAt = 0;   // last: { at, ok, error, test }
async function play(s) {
  fs.writeFileSync(WAV, wav(s.times));
  // The volume step must never cost the chime: if it can't be read or set, play at the volume as it is.
  let before = null;
  try {
    const m = /(\d+)\D+(true|false)/.exec(await run(OSA, ['-e', 'set v to (get volume settings)', '-e', '(output volume of v as text) & " " & (output muted of v as text)'], 1500));
    if (m) { before = { v: +m[1], muted: m[2] === 'true' }; await run(OSA, ['-e', `set volume output volume ${s.volume}`, '-e', 'set volume without output muted'], 1500); }
  } catch {}
  try { await run(PLAYER, [WAV], 15e3); }
  finally { if (before) run(OSA, ['-e', `set volume output volume ${before.v}`, '-e', `set volume ${before.muted ? 'with' : 'without'} output muted`], 3000).catch(() => {}); }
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

module.exports = { get, set, ring, wav, status: () => ({ ...get(), last }) };
