// Self-Led Home Security System dashboard: tiny dependency-free server.
// Reads ~/homecam/events.log (written by event-watch.sh) and serves a camera-app-style
// event timeline. Locked: every page and API needs a paired-device cookie (see /pair).
// Put Tailscale in front for phone access away from home; never port-forward this.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const stars = require('./stars');
const path = require('path');
const os = require('os');
// A restore from the cloud backup leaves its files in ~/homecam/restore-pending/: put them in place
// before any part of the app reads its settings (see cloud.js).
try { require('./cloud').applyPending(); } catch (e) { console.error('restore failed to apply:', e.message); }

const HOME = os.homedir();
// Tuning without editing the background job: ~/homecam/tuning.json, read once at start (restart the
// dashboard after a change). Only these settings, each within a safe range; see docs/06-tuning.md.
const TUNING = {
  keepNothingHappenedDays: ['HOMECAM_ARCHIVE_PLAIN_DAYS', 3, 3650], cloudKeepAllDays: ['HOMECAM_CLOUD_RECENT_DAYS', 1, 365],
  cloudKeepImportantDays: ['HOMECAM_CLOUD_KEEP_DAYS', 7, 3650], cloudCapGB: ['HOMECAM_CLOUD_CAP_GB', 1, 10000],
  computerCacheDays: ['HOMECAM_CACHE_DAYS', 1, 90], computerCacheGB: ['HOMECAM_CACHE_GB', 1, 500],
  computerCacheDaysWithDrive: ['HOMECAM_DRIVE_CACHE_DAYS', 1, 30], computerCacheGBWithDrive: ['HOMECAM_DRIVE_CACHE_GB', 1, 100],
  plainMotionMaxMinutes: ['HOMECAM_RECORD_PLAIN_MIN', 1, 10], personMaxMinutes: ['HOMECAM_RECORD_MAX_MIN', 1, 30],
  recordingKbps: ['HOMECAM_RECORD_BITRATE', 500, 8000], cloudUploadKbps: ['HOMECAM_CLOUD_UPLOAD_KBPS', 300, 100000],
};
try {
  const t = JSON.parse(fs.readFileSync(path.join(HOME, 'homecam', 'tuning.json'), 'utf8'));
  for (const [k, [env, lo, hi]] of Object.entries(TUNING)) {
    const v = +t[k]; if (t[k] == null || !Number.isFinite(v) || process.env[env]) continue;
    const n = Math.min(hi, Math.max(lo, v));
    process.env[env] = env === 'HOMECAM_RECORD_BITRATE' ? Math.round(n) + 'k' : String(n);
  }
} catch {}
const LOG = process.env.HOMECAM_EVENTS || path.join(HOME, 'homecam', 'events.log');
const PORT = +(process.env.HOMECAM_DASH_PORT || 8090);
const SCRYPTED_PORT = +(process.env.SCRYPTED_PORT || 10443);
const PAGE = path.join(__dirname, 'index.html');
const pageCache = {};
const zlib = require('zlib');
const KEY_FILE = process.env.HOMECAM_DASH_KEY || path.join(HOME, 'homecam', '.dashboard-key');
const BIND = process.env.HOMECAM_DASH_BIND || '0.0.0.0';

// Branding: optional private override in ~/homecam/brand (brand.json + icon PNGs),
// otherwise the generic name and the icons shipped in ./icons.
const BRAND_DIR = process.env.HOMECAM_BRAND || path.join(HOME, 'homecam', 'brand');
function brand() {
  let b = {};
  try { b = JSON.parse(fs.readFileSync(path.join(BRAND_DIR, 'brand.json'), 'utf8')); } catch {}
  const url = typeof b.neighborhood_url === 'string' && /^https:\/\/[^\s'"<>\\]+$/.test(b.neighborhood_url) ? b.neighborhood_url : '';
  const app = typeof b.maker_app === 'string' ? b.maker_app.replace(/[^\p{L}\p{N} .&-]/gu, '').slice(0, 40) : '';
  const accent = typeof b.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.accent) ? b.accent : '';   // buttons and highlights
  return { name: b.name || 'Self-Led Home Security System', short: b.short_name || b.name || 'Home Security', makerApp: app || "your camera maker's app", neighborhood: url, accent };
}
function iconPath(file) {
  const own = path.join(BRAND_DIR, file);
  return fs.existsSync(own) ? own : path.join(__dirname, 'icons', file);
}
const ICONS = new Set(['apple-touch-icon.png', 'icon-192.png', 'icon-512.png']);

// Access key: created once, readable only by this user. Delete the file and restart
// the dashboard to sign every paired device out.
function loadKey() {
  try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (k.length >= 32) return k; } catch {}
  const k = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(KEY_FILE, k + '\n', { mode: 0o600 });
  return k;
}
const KEY = loadKey();
const SESSION = crypto.createHmac('sha256', KEY).update('paired-device-v1').digest('hex');
const COOKIE = 'hs';
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');

// People: the access-key holder is the owner (admin). Admins invite others with a one-time
// link (24 h); each person gets their own device cookie, stored here only as a hash, so
// removing a person signs that device out at once. Roles: admin (everything) or viewer
// (cameras, history, sirens; no layout or people changes).
const USERS_FILE = process.env.HOMECAM_DASH_USERS || path.join(HOME, 'homecam', 'dashboard-users.json');
const OWNER = { id: 'owner', name: 'Owner', role: 'admin' };
function readUsers() {
  try { const u = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); return { people: u.people || [], invites: (u.invites || []).filter(i => i.expires > Date.now()) }; }
  catch { return { people: [], invites: [] }; }
}
function writeUsers(u) { fs.writeFileSync(USERS_FILE, JSON.stringify(u, null, 1), { mode: 0o600 }); }
const seen = new Map();   // id -> last time lastSeen was written
function paired(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, v] = part.trim().split('=');
    if (k !== COOKIE || !v) continue;
    if (same(v, SESSION)) return OWNER;
    if (v.startsWith('u.')) {
      const h = sha(v), u = readUsers(), p = u.people.find(x => same(x.sess, h));
      if (!p) return null;
      if (Date.now() - (seen.get(p.id) || 0) > 600000) { seen.set(p.id, Date.now()); p.lastSeen = Date.now(); writeUsers(u); }
      return { id: p.id, name: p.name, role: p.role };
    }
  }
  return null;
}
// Tailscale sign-in: anyone reaching the dashboard over Tailscale is identified by the
// account they signed in to Tailscale with (Google, Apple, Microsoft...). The tailnet owner is
// the owner here; other people get in only if an admin added their email.
const { execFile } = require('child_process');
const TS = process.env.HOMECAM_TAILSCALE || '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const whoCache = new Map();   // ip -> { at, login }
const tsRun = args => new Promise(r => execFile(TS, args, { timeout: 4000, env: { ...process.env, TAILSCALE_BE_CLI: '1' } }, (e, out) => r(e ? null : out)));
let ownerLogin = null, selfNode = null, selfIP = null, selfDNS = null;
async function tsSelf() {
  const out = await tsRun(['status', '--json']);
  try { const j = JSON.parse(out); selfNode = j.Self.ID; selfIP = (j.Self.TailscaleIPs || [])[0] || null; selfDNS = (j.CertDomains || [])[0] || null; ownerLogin = (j.User[j.Self.UserID] || {}).LoginName?.toLowerCase() || null; } catch {}
}
tsSelf(); setInterval(tsSelf, 3600e3);
async function tsLogin(req) {
  let ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const local = ip === '127.0.0.1' || ip === '::1';
  // `tailscale serve` adds the visitor's own login (absent for shared-in devices: whois below).
  if (local && req.headers['tailscale-user-login']) return String(req.headers['tailscale-user-login']).toLowerCase();
  // Behind `tailscale serve` (HTTPS) the request arrives from this computer; Tailscale passes the
  // visitor's tailnet address in X-Forwarded-For. Only trusted when the connection is local.
  if (local && req.headers['x-forwarded-for']) ip = String(req.headers['x-forwarded-for']).split(',').pop().trim();
  if (!/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return null;
  const hit = whoCache.get(ip);
  if (hit && Date.now() - hit.at < 300e3) return hit.login;
  let out = await tsRun(['whois', '--json', ip]);
  if (!out || out[0] !== '{') { await new Promise(r => setTimeout(r, 400)); out = await tsRun(['whois', '--json', ip]); }
  let login = null;
  try { login = JSON.parse(out).UserProfile.LoginName.toLowerCase(); } catch (e) { console.log(new Date().toISOString(), 'whois failed for', ip, out ? 'bad output: ' + String(out).slice(0, 300).replace(/\s+/g, ' ') : 'no output'); }
  // a failed lookup is not remembered: the next request tries again instead of staying locked out
  if (login) whoCache.set(ip, { at: Date.now(), login });
  return login;
}
async function identify(req) {
  const c = paired(req);
  if (c) return c;
  const login = await tsLogin(req);
  if (!login) return null;
  if (login === ownerLogin) return { ...OWNER, email: login };
  const u = readUsers(), p = u.people.find(x => x.email === login);
  if (!p) return null;
  if (Date.now() - (seen.get(p.id) || 0) > 600000) { seen.set(p.id, Date.now()); p.lastSeen = Date.now(); if (!p.device) p.device = /iPhone/.test(req.headers['user-agent'] || '') ? 'iPhone' : 'Device'; writeUsers(u); }
  return { id: p.id, name: p.name, role: p.role, email: p.email };
}
const TS_TOKEN_FILE = path.join(HOME, 'homecam', '.tailscale-api');
// Invites to this computer on the private network. Tailscale emails the invite, and its link is
// also handed back so an admin can text it (emails get missed). Each person has one live invite:
// sending again, or removing the person, cancels their older ones.
async function tsApi(method, p, body) {
  let token; try { token = fs.readFileSync(TS_TOKEN_FILE, 'utf8').trim(); } catch { throw new Error('no-token'); }
  if (!selfNode) await tsSelf();
  const r = await fetch('https://api.tailscale.com/api/v2' + p.replace(':device', encodeURIComponent(selfNode)), {
    method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error('tailscale said ' + r.status);
  return r.status === 204 ? null : r.json().catch(() => null);
}
let tsInvCache = { at: 0, list: [] };
async function tsInvites(fresh) {
  if (!fresh && Date.now() - tsInvCache.at < 30e3) return tsInvCache.list;
  try { const l = await tsApi('GET', '/device/:device/device-invites'); tsInvCache = { at: Date.now(), list: Array.isArray(l) ? l : [] }; } catch {}
  return tsInvCache.list;
}
async function tsRevoke(email) {
  for (const i of await tsInvites(true)) if (!i.accepted && String(i.email || '').toLowerCase() === email) { try { await tsApi('DELETE', '/device-invites/' + encodeURIComponent(i.id)); } catch {} }
  tsInvCache.at = 0;
}
async function tsInvite(email) {
  try {
    await tsRevoke(email);
    const l = await tsApi('POST', '/device/:device/device-invites', [{ email, multiUse: false, allowExitNode: false }]);
    tsInvCache.at = 0;
    const inv = Array.isArray(l) ? l[0] : l;
    return { sent: true, url: inv && /^https:\/\/login\.tailscale\.com\//.test(inv.inviteUrl || '') ? inv.inviteUrl : null };
  } catch (e) { return { sent: false, why: String(e.message || e) }; }
}
const selfAddress = () => selfDNS ? `https://${selfDNS}` : selfIP ? `http://${selfIP}:${PORT}` : null;
const cleanEmail = e => { e = String(e || '').trim().toLowerCase(); return /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(e) ? e : null; };

const cleanName = n => String(n || '').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 40);
const TAPPED = new Map();   // person -> the notification they just tapped ({ url, at })
const TAP_LOG = path.join(HOME, 'homecam', 'tap-diag.log');
// one line per step, newest 300 kept; only on this computer
function tapLog(me, ev, j) {
  const x = {}; for (const k of ['url', 'hash', 'how', 'standalone', 'visible', 'clients', 'view', 'route', 'v', 'got', 'id', 'ok', 'player', 'vready', 'verr', 'vt', 'live', 'hidden', 'try', 'ms']) if (j && j[k] != null) x[k] = String(j[k]).slice(0, 80);
  try {
    let lines = []; try { lines = fs.readFileSync(TAP_LOG, 'utf8').split('\n').filter(Boolean).slice(-299); } catch {}
    lines.push(`${new Date().toISOString()} ${(me && me.name) || '?'} ${ev} ${JSON.stringify(x)}`);
    fs.writeFileSync(TAP_LOG, lines.join('\n') + '\n', { mode: 0o600 });
  } catch {}
}
// The app busy with one thing answers nobody: a check due every second that comes over 2 s late is a
// freeze (logged, and reported by the self-checks). They went unnoticed for weeks while alerts opened
// slowly and picture checks lagged.
let freezes = [], beat = Date.now();
setInterval(() => {
  const now = Date.now(), late = now - beat - 1000; beat = now;
  if (late > 2000 && late < 60e3) { freezes = freezes.filter(f => now - f.at < 864e5).concat({ at: now, ms: late }).slice(-500); console.log(new Date(now).toISOString(), `app froze ${(late / 1000).toFixed(1)}s`); }
}, 1000);
// Tapped alerts that went wrong in the last day, for the self-checks: the app found no trace of the
// tap, took over 8 s to know what to open, or lost the alert's screen twice.
function tapTrouble() {
  let L = []; try { L = fs.readFileSync(TAP_LOG, 'utf8').split('\n'); } catch {}
  const out = [];
  for (const l of L) {
    const m = /^(\S+Z) .*? (lookup|reopen|lookup-failed) (\{.*\})$/.exec(l); if (!m) continue;
    const at = Date.parse(m[1]); if (!(Date.now() - at < 864e5)) continue;
    let j = {}; try { j = JSON.parse(m[3]); } catch {}
    if (m[2] === 'lookup' && +j.ms > 8000) out.push({ at, what: `took ${Math.round(j.ms / 1000)} s` });
    else if (m[2] === 'lookup-failed') out.push({ at, what: 'could not reach the home computer' });
    else if (m[2] === 'reopen' && +j.try >= 2) out.push({ at, what: 'did not stay open' });
  }
  return out;
}
function body(req, max, cb) {
  let b = '';
  req.on('data', c => { b += c; if (b.length > max) req.destroy(); });
  req.on('end', () => { let j; try { j = JSON.parse(b); } catch { j = null; } cb(j); });
}
let failures = [];   // timestamps of failed pairing attempts (global brute-force brake)
let pairFails = [];  // the same, kept a day for the self-checks (selfcheck.js)
const pairFail = now => { failures.push(now); pairFails = pairFails.filter(t => now - t < 864e5).concat(now).slice(-500); };
const LOCKED_PAGE = `<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Locked</title><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/manifest.webmanifest"><body style="margin:0;display:grid;place-items:center;height:100vh;background:#0f1115;color:#e9ecf1;font:16px -apple-system,sans-serif;text-align:center">
<div><div style="font-size:44px">🔒</div><h2>This dashboard is locked</h2><p style="color:#9aa3b2;max-width:320px">Open your private pairing link on this device once to unlock it.</p></div>`;
const SECURITY_HEADERS = {
  'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
};

let live = null;
try { live = require('./snapshots'); } catch { /* @scrypted/client not installed: timeline only */ }
const camsettings = require('./camsettings');
const around = require('./around');
const aroundMail = require('./around-mail');   // Nextdoor / Ring Neighbors emails into Around you
if (process.env.HOMECAM_AROUND_MAIL !== '0') aroundMail.start(() => around.feed(true).catch(() => {}));   // new posts show (and can alert) at once
const ringNeighbors = require('./ring-neighbors');   // Ring Neighbors posts through Safari on this computer
let ringProblem = null;   // set once push is ready: one notice when reading has failed for 30 minutes
if (process.env.HOMECAM_RING_NEIGHBORS !== '0') ringNeighbors.start(() => around.feed(true).catch(() => {}), msg => ringProblem && ringProblem(msg));
const push = require('./push');
// One notice per outage: a restart (each update) forgot it had already told the phones, so the same
// problem buzzed again 30 minutes after every restart. Quiet while an earlier notice stands and
// reading has not worked since; a fresh outage after a good read is announced again.
ringProblem = msg => { const prev = ALERTS.find(x => x.kind === 'system' && x.title === 'Ring Neighbors posts paused');
  if (prev && Date.now() - prev.at < 2 * 864e5 && !((ringNeighbors.status().lastOk || 0) > prev.at)) return;
  const n = newAlert('system', { title: 'Ring Neighbors posts paused', body: 'The home computer cannot read Ring Neighbors: ' + msg + '. Open Safari on the home computer and sign in to Ring again (Ring may ask to verify the account).', tag: 'system-ring-neighbors', urgency: 'normal' }); logAlert(n.a); push.send('system', n.msg, pushContact()).then(r => settleAlert(n.a, r.sent, r.to)).catch(() => {}); };
let labeler = null, livestream = null, talk = null;
if (live) { try { livestream = require('./livestream'); talk = require('./talk'); } catch {} }
if (live && live.setBusy) live.setBusy(id => (livestream && livestream.streaming(id)) || recorder.recording().includes(id), id => livestream ? livestream.frame(id) : null);
if (live && process.env.HOMECAM_LABELS !== '0') { try { labeler = require('./labeler'); if (process.env.HOMECAM_LABELS !== 'readonly') labeler.start(live.connect); } catch (e) { console.log('labeler off:', e.message); } }
const archive = require('./archive');
const recorder = require('./recorder');
const stillspots = require('./stillspots');
const { selfcheck } = require('./selfcheck');
const chime = require('./chime');
const cloud = require('./cloud');
// This computer's own recordings (motion / doorbell → clip), unless HOMECAM_RECORD=0.
// Live views are recorded too (livestream.js) and kept as "Live view" recordings in Activity.
if (livestream && labeler && process.env.HOMECAM_LABELS !== 'readonly') livestream.setTapeHandler((m, file, thumb) => {
  const id = String(m.start) + String(Math.floor(Math.random() * 900) + 100);
  labeler.addOwn(id, { camera: m.camera, start: m.start, dur: Math.max(1000, m.end - m.start), kind: 'live_view', liveView: true, labels: {}, at: Date.now(), own: true }, file, thumb);
  console.log(new Date().toISOString(), 'recorded', m.camera, 'live view', Math.round((m.end - m.start) / 1000) + 's');
});
// Fast alerts come from the recorder: a doorbell press the instant it happens, and people or
// animals from the live picture while the clip is still recording (see fastLook below).
if (labeler && process.env.HOMECAM_LABELS !== 'readonly') recorder.start(live.connect, camsettings, labeler.addOwn, {
  // rings inside the house too (chime.js); the person who rang gets no second alert on top of this one
  onDing: name => (chime.ring(), FAST.set('person|' + name, Date.now()), warmCamera(name, 60e3, true), notify('doorbell', { title: `🔔🔔 DOORBELL: someone is at ${name}`, body: 'Tap to see who it is', url: camUrl(name), tag: 'door-' + name }, 'door|' + name, 20e3, name)),
  onFrame: (name, jpg, rec) => fastLook(name, jpg, rec),
  // Motion alerts go out the moment the camera reports it (the log check below is the backstop),
  // and the camera's live picture starts warming so a tap on the alert opens straight away.
  onMotion: name => { if (camsettings.get(name).show.motion === false || !push.count()) return;
    warmCamera(name, 60e3, true); notify('motion', { title: `🏃 Motion at ${name}`, body: 'Tap to see', url: camUrl(name), tag: 'motion-' + name }, 'motion|' + name, 5 * 60e3, name); },
});
// Copy downloaded clips to the external drive (if plugged in and set up) every 5 minutes.
if (labeler) { const sweep = () => archive.sweep(labeler.clips(), labeler.cachedPath, labeler.thumbPath)
  .then(() => archive.tidy({ store: labeler.clips(), alerts: ALERTS, recheck: labeler.deepCheck })).catch(() => {}); setTimeout(sweep, 60e3); setInterval(sweep, 5 * 60e3); }

// Motion the camera maker recorded in the last day that this computer did not record too. Each miss
// is put down to one of two causes, from the camera hub's own event log (events.log, written apart
// from this app, so it survives restarts here):
//  - untold: the hub never heard of that motion (the maker sends motion to the hub only as its
//    motion alerts allow: alerts off, snoozed, or Smart Alerts set to people only). Fixed in the
//    maker's app, by the owner.
//  - unrecorded: the hub did hear of it and this computer still has no recording: a fault here.
// Only clips that ended over 12 minutes ago are judged (a recording here can run 10 minutes before
// it is filed). Live-view recordings don't count, nor cameras set not to record here.
const hubHeard = (evs, cam, r) => evs.some(e => e.camera === cam && e.start >= r.start - 20e3 && e.start <= r.start + Math.max(r.dur || 0, 30e3));
function missedRecordings() {
  if (!labeler) return [];
  const since = Date.now() - 864e5, settled = Date.now() - 12 * 60e3, all = Object.values(labeler.clips()).filter(r => r.start > since);
  const evs = parse().events.filter(e => e.start > since - 60e3);
  const by = {};
  for (const r of all) {
    // the maker's live views are not events; our own recordings of any kind (linked ones too) cover one
    if (r.live || (!r.own && /on_demand/.test(r.kind || ''))) continue;
    if (!r.own && r.start + (r.dur || 0) > settled) continue;
    const c = by[r.camera] = by[r.camera] || { name: r.camera, of: 0, missed: 0, untold: 0, empty: 0, pending: 0, unrecorded: [], own: [] };
    if (r.own) c.own.push(r); else c.of++;
  }
  for (const r of all) {
    const c = by[r.camera];
    if (!c || r.own || r.live || /on_demand/.test(r.kind || '') || r.start + (r.dur || 0) > settled) continue;
    if (!c.own.some(o => o.start < r.start + (r.dur || 0) + 5e3 && o.start + (o.dur || 0) > r.start - 5e3)) {
      c.missed++;
      if (hubHeard(evs, r.camera, r)) c.unrecorded.push(r.start);
      else if (!r.labeled) c.pending++;   // not looked at yet: judged once its labels are in
      else if (Object.keys(r.labels || {}).length) c.untold++;   // a person, vehicle or animal the camera never reported
      else c.empty++;   // nothing in it (wind, light, rain): not a gap
    }
  }
  return Object.values(by).filter(c => { try { return camsettings.get(c.name).record !== false; } catch { return true; } })
    .map(({ name, of, missed, untold, empty, pending, unrecorded }) => ({ name, of, missed, untold, empty, pending, unrecorded: unrecorded.sort((a, b) => a - b) }));
}

// ---- scorecard: how much of the camera maker's motion this computer catches, and how fast ----
// For each motion the camera maker recorded (its own cloud clip), per camera and per day:
//  - caught: this computer has its own recording overlapping it
//  - behind: how many seconds after the maker's clip started this computer started recording
//  - alert: how many seconds after the maker's clip started the phone alert went out
//  - live: how long live view took to show a moving picture on a phone (reported by the phone)
// Finished days are also kept in perf-history.json, so the trend outlives the clip list.
const PERF_LIVE = path.join(HOME, 'homecam', 'live-times.json'), PERF_HIST = path.join(HOME, 'homecam', 'perf-history.json');
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
function perfLive(j) {
  const ms = Math.round(+j.ms), camera = String(j.camera || '').slice(0, 60);
  if (!camera || !(ms > 0 && ms < 120e3)) return;
  const list = readJ(PERF_LIVE, []);
  list.push({ at: Date.now(), camera, ms, via: ['alert', 'tap', 'warm'].includes(j.via) ? j.via : 'tap', how: j.how === 'hls' ? 'hls' : 'direct' });
  fs.writeFileSync(PERF_LIVE, JSON.stringify(list.slice(-2000)), { mode: 0o600 });
}
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p90 = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };
const dayOf = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function perf(days) {
  const d0 = new Date(); d0.setHours(0, 0, 0, 0); const since = d0.getTime() - (days - 1) * 864e5;
  const clips = labeler ? Object.values(labeler.clips()).filter(r => r.start >= since && !r.live && !/on_demand/.test(r.kind || '')) : [];
  const B = {}, cell = (cam, day) => { const c = (B[cam] = B[cam] || {}); return c[day] = c[day] || { ring: 0, caught: 0, untold: 0, empty: 0, behind: [], alert: [], live: [] }; };
  const own = clips.filter(r => r.own), maker = clips.filter(r => !r.own), evs = parse().events.filter(e => e.start > since - 60e3);
  for (const r of maker) {
    const c = cell(r.camera, dayOf(r.start));
    const o = own.filter(x => x.camera === r.camera && x.start < r.start + (r.dur || 0) + 5e3 && x.start + (x.dur || 0) > r.start - 5e3).sort((a, b) => a.start - b.start)[0];
    // A motion the camera never reported with nothing in it (wind, light, rain) is not a gap: counted
    // apart (empty), outside the percentage. One with a person, vehicle or animal is a miss.
    if (!o && !hubHeard(evs, r.camera, r) && r.labeled && !Object.keys(r.labels || {}).length) { c.empty++; continue; }
    c.ring++;
    if (o) { c.caught++; const lag = (o.start - r.start) / 1e3; if (lag > -60 && lag < 300) c.behind.push(Math.max(0, lag)); }
    else if (!hubHeard(evs, r.camera, r)) c.untold++;   // the maker never told the hub (its alert settings)
  }
  for (const a of ALERTS) {
    if (!a.camera || a.at < since || !['doorbell', 'person', 'animal', 'vehicle', 'motion'].includes(a.kind)) continue;
    let best = null; for (const r of maker) if (r.camera === a.camera && r.start <= a.at + 30e3 && r.start >= a.at - 5 * 60e3 && (!best || Math.abs(a.at - r.start) < Math.abs(a.at - best.start))) best = r;
    if (best) cell(a.camera, dayOf(best.start)).alert.push(Math.max(0, (a.at - best.start) / 1e3));
  }
  for (const l of readJ(PERF_LIVE, [])) if (l.at >= since) cell(l.camera, dayOf(l.at)).live.push(l.ms / 1e3);
  const sum = cells => { const all = k => cells.flatMap(c => c[k]); const ring = cells.reduce((n, c) => n + c.ring, 0), caught = cells.reduce((n, c) => n + c.caught, 0), untold = cells.reduce((n, c) => n + (c.untold || 0), 0), empty = cells.reduce((n, c) => n + (c.empty || 0), 0);
    return { ring, caught, untold, empty, pct: ring ? Math.round(caught / ring * 100) : null, behind: median(all('behind')), alert: median(all('alert')), alert90: p90(all('alert')), live: median(all('live')), live90: p90(all('live')), lives: all('live').length, alerts: all('alert').length }; };
  const cams = Object.keys(B).filter(n => { try { return camsettings.get(n).record !== false; } catch { return true; } }).sort();
  const dayList = Array.from({ length: days }, (_, i) => dayOf(since + i * 864e5 + 36e5));
  const out = { days: dayList, cameras: cams.map(n => ({ name: n, total: sum(Object.values(B[n])), byDay: dayList.map(d => B[n][d] ? sum([B[n][d]]) : null) })),
    all: sum(cams.flatMap(n => Object.values(B[n]))), allByDay: dayList.map(d => { const cs = cams.map(n => B[n][d]).filter(Boolean); return cs.length ? sum(cs) : null; }) };
  // keep finished days for the long-term trend
  try { const h = readJ(PERF_HIST, {}); let ch = false; const today = dayOf(Date.now());
    dayList.forEach((d, i) => { if (d !== today && out.allByDay[i] && JSON.stringify(h[d]) !== JSON.stringify(out.allByDay[i])) { h[d] = out.allByDay[i]; ch = true; } });
    if (ch) fs.writeFileSync(PERF_HIST, JSON.stringify(h), { mode: 0o600 }); out.history = h; } catch {}
  return out;
}

// Weekly scorecard (scorecard.js): this week against last week, on the System health screen
// (/api/scorecard, admins) and in one weekly push (watchdog -> /health/weekly). Live views that
// dropped or never showed a picture are noted by livestream.js in stream-issues.json (newest 2000).
const scorecard = require('./scorecard.js');
const STREAM_ISSUES = path.join(HOME, 'homecam', 'stream-issues.json'), SCORE_HIST = path.join(HOME, 'homecam', 'scorecard-history.json');
if (livestream) livestream.setIssueHandler((kind, camera) => {
  const L = readJ(STREAM_ISSUES, []); L.push({ at: Date.now(), kind, camera: String(camera || '').slice(0, 60) });
  try { fs.writeFileSync(STREAM_ISSUES, JSON.stringify(L.slice(-2000)), { mode: 0o600 }); } catch {}
  console.log(new Date().toISOString(), 'live view', kind, camera);
});
function weekCard() {
  const outs = readJ(path.join(HOME, 'homecam', 'outages.json'), []);
  return scorecard.build({ clips: labeler ? labeler.clips() : {}, alerts: ALERTS, live: readJ(PERF_LIVE, []), battery: readJ(BATTERY_FILE, {}),
    outages: outs, open: outs.filter(o => !o.end), streams: readJ(STREAM_ISSUES, []), now: Date.now(),
    ...peopleOpts() });
}
// what peopleMissed() needs about each camera: its linked cameras, recording off, its person bar
function peopleOpts() {
  const g = n => { try { return camsettings.get(n); } catch { return null; } };
  return { also: n => (g(n) || {}).also || [], recordOff: n => (g(n) || {}).record === false,
    min: n => { const c = g(n); return c ? camsettings.options(c).min : 0.5; } };
}

// Merge the live alert log with labelled camera clips: alerts get labels and a thumbnail,
// and clips with no alert (snoozed camera, missed push, linked recording) still appear.
// Matching every event to every recording takes a while with thousands of recordings, and phones
// ask every 10 s while a tapped alert waits on it too: one answer is shared for 2 s.
let mergedMemo = null;
function merged() {
  if (mergedMemo && Date.now() - mergedMemo.at < 2000) return mergedMemo.v;
  const v = mergedNow(); mergedMemo = { at: Date.now(), v }; return v;
}
function mergedNow() {
  const { events, cameras } = parse();
  const clips = labeler ? Object.entries(labeler.clips()) : [];
  const used = new Set();
  // Recordings by camera and 90 s slot, so an event is compared only with those near its time. Comparing
  // every event with every recording (5,000 x 5,700) froze the whole app for 6 s, several times a minute,
  // and got slower with each recording kept. n keeps the stored order: the earliest listed still wins.
  const SLOT = 90e3, slots = new Map(), lives = new Map();
  clips.forEach(([id, r], n) => {
    if (r.live) { if (!lives.has(r.camera)) lives.set(r.camera, []); lives.get(r.camera).push([id, r]); return; }
    const k = r.camera + '|' + Math.floor(r.start / SLOT); if (!slots.has(k)) slots.set(k, []); slots.get(k).push([id, r, n]);
  });
  const nearest = (camera, t, ok) => {
    const s = Math.floor(t / SLOT); let best = null;
    for (let i = s - 1; i <= s + 1; i++) for (const x of slots.get(camera + '|' + i) || []) if (Math.abs(x[1].start - t) < 90e3 && (!best || x[2] < best[2]) && ok(x)) best = x;
    return best;
  };
  const out = events.map(e => {
    // the camera's own clip first; otherwise a live-view recording that was running at that moment
    // (the maker's copy is preferred while its plan still records; this computer's copy otherwise)
    const near = own => nearest(e.camera, e.start, ([id, r]) => !r.liveView && !!r.own === own && !used.has(id));
    const hit = near(false) || near(true)
      || (lives.get(e.camera) || []).find(([, r]) => e.start >= r.start - 5e3 && e.start <= r.start + r.dur + 5e3);
    if (!hit) return e;
    used.add(hit[0]);
    const [id, r] = hit;
    const at = r.live ? Math.max(0, Math.round((e.start - r.start) / 1000) - 3) : 0;   // where in the recording this moment starts
    return { ...e, labels: r.labels, clip: id, thumb: !!r.thumb, at, duringLive: !!r.live, end: e.end || r.start + r.dur };
  });
  for (const [id, r] of clips) {
    if (used.has(id) || r.live) continue;
    // our recording of a moment the maker also saved: show it once
    if (r.own && !r.liveView && nearest(r.camera, r.start, ([, o]) => !o.own)) continue;
    out.push({ camera: r.camera, type: r.liveView ? 'live' : r.kind === 'ding' ? 'doorbell' : r.kind === 'on_demand_link' ? 'linked' : 'motion',
      start: r.start, end: r.start + r.dur, labels: r.labels, clip: id, thumb: !!r.thumb, src: 'clip' });
  }
  out.sort((a, b) => b.start - a.start);
  return { events: applySettings(out), cameras };
}

// Linked cameras both ways (Camera settings → "Also record"): which cameras' recordings belong
// with a recording from this one. The app plays them together as one incident.
function linkMap() {
  const all = camsettings.all(), out = {};
  for (const [n, cs] of Object.entries(all)) for (const o of cs.also || []) {
    if (o === n) continue;
    (out[n] = out[n] || []).includes(o) || out[n].push(o);
    (out[o] = out[o] || []).includes(n) || out[o].push(n);
  }
  return out;
}

// Each camera's zones, sensitivity and "show" choices, applied every time so changes reach
// past events too (for clips whose detection positions were saved).
// A recording's labels under its camera's settings are worked out once and kept until its detections,
// those settings or the camera's still spots change: redoing every recording's on every pass took
// seconds, during which the app answered nobody.
const labelMemo = new WeakMap();   // clip record -> { dets, key, v }
function labelRules(camera) {
  const cs = camsettings.get(camera), now = Date.now();
  return { cs, opt: stillspots.wrap(camera, camsettings.options(cs)), key: JSON.stringify([cs.sensitivity, cs.zones, stillspots.active(camera, now)]) };
}
function relabelKept(r, o) {
  if (!r || !Array.isArray(r.dets)) return null;
  const m = labelMemo.get(r);
  if (m && m.dets === r.dets && m.n === r.dets.length && m.key === o.key) return m.v;
  const v = labeler.relabel(r, o.opt); labelMemo.set(r, { dets: r.dets, n: r.dets.length, key: o.key, v }); return v;
}
function applySettings(events) {
  const store = labeler ? labeler.clips() : {};
  const opts = new Map();
  const now = Date.now();
  return events.filter(e => {
    let o = opts.get(e.camera);
    if (!o) { o = labelRules(e.camera); opts.set(e.camera, o); }
    const r = e.clip && store[e.clip];
    const again = r ? relabelKept(r, o) : null;
    let labels = again || e.labels || {};
    labels = Object.fromEntries(Object.entries(labels).filter(([k]) => o.cs.show[k] !== false));
    e.labels = labels;
    if (e.type === 'doorbell' || o.cs.show.motion || Object.keys(labels).length) return true;
    // "plain motion" is hidden only once we know nothing was detected
    const settled = r ? !!r.labeled : now - e.start > 15 * 60e3;
    return !settled;
  });
}

// "2026-01-01 18:02:55 i Driveway motionDetected: true"
const LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \S+ (.+?) (motionDetected|binaryState): (\S+)/;

function parse() {
  let text = '';
  try { text = fs.readFileSync(LOG, 'utf8'); } catch { return { events: [], cameras: {} }; }
  const open = {};          // camera -> index of open motion event
  const events = [];
  const cameras = {};
  for (const raw of text.split('\n')) {
    const m = LINE.exec(raw);
    if (!m) continue;
    const [, ts, cam, kind, val] = m;
    const t = new Date(ts.replace(' ', 'T')).getTime();
    const c = cameras[cam] || (cameras[cam] = { name: cam, lastEvent: null, motion: false, doorbell: false });
    if (kind === 'binaryState') {
      c.doorbell = true;
      if (val === 'true') { events.push({ camera: cam, type: 'doorbell', start: t, end: t }); c.lastEvent = t; }
      continue;
    }
    if (val === 'true') {
      open[cam] = events.push({ camera: cam, type: 'motion', start: t, end: null }) - 1;
      c.motion = true; c.lastEvent = t;
    } else {
      if (open[cam] !== undefined) { events[open[cam]].end = t; delete open[cam]; }
      c.motion = false;
    }
  }
  return { events: events.reverse(), cameras };
}

// Every camera Scrypted has set up, even ones with no events yet. Read from Scrypted's
// own log and remembered in cameras.json so the list survives log rotation.
const SCRYPTED_LOG = process.env.HOMECAM_SCRYPTED_LOG || path.join(HOME, 'homecam', 'scrypted.log');
const KNOWN_FILE = path.join(HOME, 'homecam', 'cameras.json');
// Only what the hub added since the last look (its newest 2 MB at most): the log is never trimmed, and
// reading all 84 MB each time the app opened froze it for 3 s, usually with someone at the door.
let hubLogAt = 0;
function hubLogNews() {
  const size = fs.statSync(SCRYPTED_LOG).size; if (size < hubLogAt) hubLogAt = 0;
  const from = Math.max(hubLogAt, size - 2e6), b = Buffer.alloc(size - from); if (!b.length) return '';
  const fd = fs.openSync(SCRYPTED_LOG, 'r'); try { fs.readSync(fd, b, 0, b.length, from); } finally { fs.closeSync(fd); }
  const end = b.lastIndexOf(10) + 1; hubLogAt = from + end;   // an unfinished last line is read next time
  return b.toString('utf8', 0, end);
}
function knownNames(extra) {
  let known = [];
  try { known = JSON.parse(fs.readFileSync(KNOWN_FILE, 'utf8')); } catch {}
  const set = new Set(known);
  try {
    const re = /Rebroadcast Plugin auto enabling mixin for (.+)$/gm;
    const text = hubLogNews();
    for (let m; (m = re.exec(text));) set.add(m[1].trim());
  } catch {}
  for (const n of extra || []) set.add(n);
  const list = [...set].sort();
  if (list.length !== known.length) { try { fs.writeFileSync(KNOWN_FILE, JSON.stringify(list)); } catch {} }
  return list;
}

// Dashboard layout (camera order, hidden cameras, tile size) shared by every paired device.
const PREFS_FILE = path.join(HOME, 'homecam', 'dashboard-prefs.json');
const DEFAULT_PREFS = { order: [], hidden: [], columns: 2, showActivity: true };
function readPrefs() {
  try { return { ...DEFAULT_PREFS, ...JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')) }; } catch { return { ...DEFAULT_PREFS }; }
}
function cleanPrefs(p) {
  const names = v => Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.length <= 100).slice(0, 100) : [];
  return {
    order: names(p.order),
    hidden: names(p.hidden),
    columns: [1, 2, 3].includes(p.columns) ? p.columns : 2,
    showActivity: p.showActivity !== false,
  };
}

// Larger answers go compressed (the activity list is about a tenth of the size): the home
// internet's upload is the slow part of every screen.
function json(res, code, body) {
  const s = JSON.stringify(body);
  const h = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (s.length > 2048 && /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '')) {
    res.writeHead(code, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding' });
    return res.end(zlib.gzipSync(s, { level: 4 }));
  }
  res.writeHead(code, h);
  res.end(s);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (url.pathname === '/health') return json(res, 200, { ok: true });
  const icon = url.pathname.slice(1);
  if (ICONS.has(icon)) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
    return fs.createReadStream(iconPath(icon)).pipe(res);
  }
  if (url.pathname === '/sw.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' });
    return fs.createReadStream(path.join(__dirname, 'sw.js')).pipe(res);
  }
  if (url.pathname === '/manifest.webmanifest') {
    const b = brand();
    res.writeHead(200, { 'content-type': 'application/manifest+json' });
    return res.end(JSON.stringify({ name: b.name, short_name: b.short, start_url: '/', display: 'standalone',
      background_color: '#0f1115', theme_color: '#0f1115',
      icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }] }));
  }
  if (url.pathname === '/join') {
    const now = Date.now();
    failures = failures.filter(t => now - t < 60000);
    if (failures.length >= 5) { res.writeHead(429); return res.end('Too many attempts. Wait a minute.'); }
    const u = readUsers(), h = sha(url.searchParams.get('c') || ''), inv = u.invites.find(i => same(i.hash, h));
    if (!inv) {
      pairFail(now);
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(LOCKED_PAGE.replace('Open your private pairing link on this device once to unlock it.', 'This invite link has expired or was already used. Ask for a new one.'));
    }
    const token = 'u.' + crypto.randomBytes(32).toString('hex');
    u.invites = u.invites.filter(i => i !== inv);
    u.people.push({ id: crypto.randomBytes(6).toString('hex'), name: inv.name, role: inv.role, sess: sha(token), created: now, lastSeen: now,
      device: (req.headers['user-agent'] || '').includes('iPhone') ? 'iPhone' : (req.headers['user-agent'] || '').includes('Android') ? 'Android' : (req.headers['user-agent'] || '').includes('Mac') ? 'Mac' : 'Device' });
    writeUsers(u);
    console.log(new Date().toISOString(), 'joined:', inv.name, inv.role);
    res.writeHead(303, { location: '/', 'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` });
    return res.end();
  }
  // Health report for the watchdog on this same computer only (never over the network: requests
  // through the private-network proxy carry forwarding headers and are refused).
  // Local-only routes for the watchdog: answered only on the home computer itself, never
  // through the secure address or from the network.
  const localOnly = () => ['127.0.0.1', '::1'].includes((req.socket.remoteAddress || '').replace(/^::ffff:/, ''))
    && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'];
  // The watchdog's own alerts go through here so they land in Alert history and open the right
  // screen (a camera alert opens that camera).
  if (url.pathname === '/health/notify' && req.method === 'POST') {
    if (!localOnly()) { res.writeHead(404); return res.end(); }
    return body(req, 4000, async j => {
      if (!j || !j.title) return json(res, 400, { error: 'title needed' });
      const camera = j.camera ? String(j.camera).slice(0, 60) : null;
      // what happened, for the card the alert opens: since when, why, battery, last recording
      const i = j.info && typeof j.info === 'object' ? j.info : null;
      const info = i ? { state: ['down', 'up', 'low', 'charged'].includes(i.state) ? i.state : undefined, since: +i.since || undefined, cause: String(i.cause || '').slice(0, 40) || undefined,
        battery: Number.isFinite(+i.battery) && i.battery !== null ? +i.battery : undefined, last: +i.last || undefined, downFor: +i.downFor || undefined } : undefined;
      const n = newAlert('system', { title: String(j.title).slice(0, 120), body: String(j.body || '').slice(0, 300), tag: 'system' + (camera ? '-' + camera : ''), urgency: j.urgent ? 'high' : 'normal' }, camera, { info });
      logAlert(n.a);
      try {
        const r = await push.send('system', n.msg, pushContact(), undefined, camera);
        settleAlert(n.a, r.sent, r.to);
        json(res, 200, { sent: r.sent });
      } catch (e) { json(res, 500, { error: String(e.message || e).slice(0, 120) }); }
    });
  }
  // The weekly health push (the watchdog, once a week): one summary of the scorecard, only what got
  // worse or needs the owner; a tap opens System health. Each week's numbers are kept a year.
  if (url.pathname === '/health/weekly' && req.method === 'POST') {
    if (!localOnly()) { res.writeHead(404); return res.end(); }
    try {
      const card = weekCard(), m = scorecard.summary(card);
      const h = readJ(SCORE_HIST, []); h.push({ at: card.now, cur: card.cur, flags: card.flags });
      fs.writeFileSync(SCORE_HIST, JSON.stringify(h.filter(x => card.now - x.at < 366 * 864e5)), { mode: 0o600 });
      const n = newAlert('system', { title: m.title, body: m.body, tag: 'system-weekly', urgency: 'normal' }, null, { link: 'health' });
      logAlert(n.a);
      const r = await push.send('system', n.msg, pushContact());
      settleAlert(n.a, r.sent, r.to);
      return json(res, 200, { sent: r.sent, title: m.title, body: m.body });
    } catch (e) { return json(res, 500, { error: String(e.message || e).slice(0, 120) }); }
  }
  if (url.pathname === '/health/detail') {
    if (!localOnly()) { res.writeHead(404); return res.end(); }
    // ?probe=1 (the watchdog, every few minutes): wired cameras are asked for a picture, so one
    // that has stopped answering is noticed even when nobody has the app open. Battery cameras
    // are not woken for this; they are judged by their battery and online state.
    let cameras = []; try {
      const devs = live ? await live.devices() : [];
      if (url.searchParams.get('probe') === '1') await Promise.race([Promise.all(devs.filter(d => d.battery == null).map(d => live.snapshot(d.id).catch(() => null))), new Promise(r => setTimeout(r, 5000))]);
      cameras = (url.searchParams.get('probe') === '1' ? await live.devices() : devs).map(d => ({ name: d.name, online: d.online, battery: d.battery, failingSince: d.failingSince }));
    } catch {}
    { const lastBy = {}; for (const e of merged().events) if (!lastBy[e.camera] || e.start > lastBy[e.camera]) lastBy[e.camera] = e.start;
      for (const c of cameras) c.last = lastBy[c.name] || null; }
    // the app's own behaviour (selfcheck.js): alert storms, empty person alerts, long empty recordings,
    // slow checks, failing recordings, battery cameras woken too often, pairing attempts, memory
    let self = []; try {
      const optBy = new Map(), labelsOf = c => {
        if (!optBy.has(c.camera)) { let o = null; try { o = labelRules(c.camera); } catch {} optBy.set(c.camera, o); }
        const o = optBy.get(c.camera); return (o && relabelKept(c, o)) || c.labels || {};
      };
      self = selfcheck({ now: Date.now(), links: labeler ? scorecard.linksMissed({ clips: labeler.clips(), ...peopleOpts(), person: c => !!labelsOf(c).person, parked: recorder.parkedIn }, Date.now() - 864e5, Date.now() - 15 * 60e3) : {}, freezes, chime: chime.status(), taps: tapTrouble(), alerts: ALERTS.filter(a => Date.now() - a.at < 864e5), clips: labeler ? Object.values(labeler.clips()).filter(c => Date.now() - c.start < 864e5) : [],
        labelsOf, battery: cameras.filter(c => c.battery != null).map(c => c.name), levels: Object.fromEntries(cameras.map(c => [c.name, c.battery])), recErrors: recorder.status().errors || [], pairFails, live: readJ(PERF_LIVE, []).filter(x => Date.now() - x.at < 864e5), streamIssues: readJ(STREAM_ISSUES, []).filter(x => Date.now() - x.at < 864e5), cloud: cloud && cloud.status ? cloud.status() : null, rssMB: Math.round(process.memoryUsage().rss / 1e6) });
    } catch (e) { console.log(new Date().toISOString(), 'selfcheck failed', String(e.message || e).slice(0, 120)); }
    let diskFreeGB = null; try { const s = fs.statfsSync(HOME); diskFreeGB = +(s.bavail * s.bsize / 1e9).toFixed(1); } catch {}
    const evs = merged().events;
    return json(res, 200, { ok: true, contact: pushContact() || null, cameras, drain: drain24(), people: labeler ? scorecard.peopleMissed({ clips: labeler.clips(), ...peopleOpts() }, Date.now() - 864e5, Date.now() - 10 * 60e3).missed.map(m => ({ ...m, told: ALERTS.some(a => a.sent && a.camera === m.camera && (a.kind === 'person' || a.kind === 'doorbell') && (a.clip === m.clip || Math.abs(a.at - m.at) < 15 * 60e3)) })) : [], streams: livestream && livestream.streams ? livestream.streams() : [], drive: archive.status(), cloud: cloud.status(),
      self, recorder: recorder.status(), ringNeighbors: ringNeighbors.status(), missed: missedRecordings(), lastEvent: evs.length ? Math.max(...evs.map(e => e.start)) : null, diskFreeGB });
  }
  if (url.pathname === '/pair') {
    const now = Date.now();
    failures = failures.filter(t => now - t < 60000);
    if (failures.length >= 5) { res.writeHead(429); return res.end('Too many attempts. Wait a minute.'); }
    if (!same(url.searchParams.get('k') || '', KEY)) {
      pairFail(now);
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' }); return res.end(LOCKED_PAGE);
    }
    res.writeHead(303, { location: '/', 'set-cookie': `${COOKIE}=${SESSION}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` });
    return res.end();
  }
  const me = await identify(req);
  if (!me) {
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/snap/')) return json(res, 401, { error: 'locked' });
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(LOCKED_PAGE);
  }
  const admin = me.role === 'admin';
  if (url.pathname === '/api/me') {
    // admins also see which version is running (written by the auto-deploy job)
    if (admin) {
      let version = null;
      try { const d = JSON.parse(fs.readFileSync(path.join(HOME, 'homecam', 'autodeploy.json'), 'utf8'));
        version = { sha: (d.deployed || '').slice(0, 7), at: d.deployedAt || null, checked: d.checked || null, problem: d.lastError || null }; } catch {}
      return json(res, 200, { ...me, ...(version ? { version } : {}), drive: archive.status(), recorder: recorder.status(), cloud: cloud.status(), outside: outsideStatus() });
    }
    return json(res, 200, me);
  }
  if (url.pathname.startsWith('/api/users')) {
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (url.pathname === '/api/users' && req.method === 'GET') {
      const u = readUsers();
      let tokenSet = false; try { tokenSet = fs.statSync(TS_TOKEN_FILE).size > 10; } catch {}
      // where each emailed person is: invite waiting, invite accepted (app not opened yet), or in
      const inv = tokenSet ? await tsInvites() : [];
      const state = e => { const l = inv.filter(i => String(i.email || '').toLowerCase() === e); return !l.length ? null : l.some(i => i.accepted) ? 'accepted' : 'pending'; };
      return json(res, 200, { people: u.people.map(({ sess, ...p }) => ({ ...p, invite: p.email ? state(p.email) : null })), invites: u.invites.map(({ hash, ...i }) => i), owner: ownerLogin, inviteEmails: tokenSet, address: selfAddress() });
    }
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    return body(req, 1000, async j => {
      if (!j) return json(res, 400, { error: 'bad json' });
      const u = readUsers();
      if (url.pathname === '/api/users/email') {
        const email = cleanEmail(j.email), role = j.role === 'admin' ? 'admin' : 'viewer';
        if (!email) return json(res, 400, { error: 'That email does not look right.' });
        if (email === ownerLogin || u.people.some(x => x.email === email)) return json(res, 400, { error: 'That person already has access.' });
        const name = cleanName(j.name) || email.split('@')[0];
        u.people.push({ id: crypto.randomBytes(6).toString('hex'), email, name, role, created: Date.now(), lastSeen: null, by: me.name });
        writeUsers(u);
        const inv = await tsInvite(email);
        console.log(new Date().toISOString(), 'added', email, role, 'by', me.name, inv.sent ? 'tailscale invite sent' : 'no invite: ' + inv.why);
        return json(res, 200, { ok: true, invite: inv, address: selfAddress(), name });
      }
      if (url.pathname === '/api/users/resend') {
        const p = u.people.find(x => x.id === j.id && x.email);
        if (!p) return json(res, 400, { error: 'not found' });
        return json(res, 200, { invite: await tsInvite(p.email), address: selfAddress() });
      }
      if (url.pathname === '/api/users/invite') {
        const name = cleanName(j.name), role = j.role === 'admin' ? 'admin' : 'viewer';
        if (!name) return json(res, 400, { error: 'name needed' });
        if (u.invites.length >= 10) return json(res, 400, { error: 'too many open invites' });
        const code = crypto.randomBytes(24).toString('base64url');
        u.invites.push({ hash: sha(code), name, role, expires: Date.now() + 864e5, by: me.name });
        writeUsers(u);
        console.log(new Date().toISOString(), 'invite created for', name, role, 'by', me.name);
        return json(res, 200, { path: '/join?c=' + code, name, role });
      }
      const p = u.people.find(x => x.id === j.id);
      if (url.pathname === '/api/users/remove') {
        if (p && p.email) await tsRevoke(p.email);   // an unused invite stops working too
        if (p) u.people = u.people.filter(x => x !== p); else u.invites = u.invites.filter(i => !(i.name === j.name && i.expires === j.expires));
        writeUsers(u);
        console.log(new Date().toISOString(), 'removed', p ? p.name : 'invite', 'by', me.name);
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/users/role' && p) {
        p.role = j.role === 'admin' ? 'admin' : 'viewer'; writeUsers(u);
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: 'bad request' });
    });
  }
  const th = /^\/thumb\/(\d{5,30})\.jpg$/.exec(url.pathname);
  if (th && labeler) {
    const f = labeler.thumbPath(th[1]);
    if (!fs.existsSync(f) && !(await cloud.fetchThumb(th[1], f))) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=604800' });
    return fs.createReadStream(f).pipe(res);
  }
  const cl = /^\/clip\/(\d{5,30})$/.exec(url.pathname);
  if (cl && labeler) {
    cloud.watching();   // the phone gets the upload first; backup slows meanwhile
    // Served from the local cache with byte ranges (iPhone needs them); a clip that is
    // still downloading streams as its bytes arrive.
    try {
      const st = await labeler.stream(cl[1]);
      if (!st) { res.writeHead(404); return res.end('clip not found'); }
      const size = st.size, m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      let start = 0, end = size - 1;
      if (m) { start = m[1] ? +m[1] : size - +m[2]; end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1; }
      if (m && !m[2] && st.file.endsWith('.part')) end = Math.min(end, start + 2 * 1024 * 1024 - 1);   // still downloading: hand out what is arriving
      if (start >= size || start < 0) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
      if (!(await st.ready(end))) { res.writeHead(504); return res.end('clip still loading'); }
      res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
        ...(m ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}), 'cache-control': 'private, max-age=3600' });
      return fs.createReadStream(st.file, { start, end }).pipe(res);
    } catch (e) { res.writeHead(502); return res.end('clip unavailable'); }
  }
  const lw = /^\/api\/live\/warm\/([\w-]{1,40})$/.exec(url.pathname);
  if (lw && req.method === 'POST') return json(res, 200, { warming: await warmCamera(lw[1], 15e3) });
  const lf = /^\/live\/([\w-]{1,40})\/stream\.mp4$/.exec(url.pathname);
  if (lf && livestream) {
    cloud.watching(); const wt = setInterval(() => cloud.watching(), 10e3); res.on('close', () => clearInterval(wt));
    try { return await livestream.pipe(live.connect, lf[1], res, err => { if (err) console.log(new Date().toISOString(), 'live-direct', lf[1], err.slice(0, 200)); }); }
    catch (e) { console.log(new Date().toISOString(), 'live-direct', lf[1], String(e.message || e).slice(0, 200)); res.writeHead(503); return res.end('live unavailable'); }
  }
  const lv = /^\/live\/([\w-]{1,40})\/(index\.m3u8|s\d{5}\.ts)$/.exec(url.pathname);
  if (lv && livestream) {
    cloud.watching();
    try {
      const f = await livestream.file(live.connect, lv[1], lv[2]);
      res.writeHead(200, { 'content-type': lv[2].endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t', 'cache-control': 'no-store' });
      return fs.createReadStream(f).pipe(res);
    } catch (e) { console.log(new Date().toISOString(), 'live', lv[1], String(e.message || e).slice(0, 200)); res.writeHead(503); return res.end('live unavailable'); }
  }
  if (url.pathname.startsWith('/api/talk/') && req.method === 'POST' && talk) {
    if (url.pathname === '/api/talk/chunk') {
      const parts = []; let n = 0;
      req.on('data', c => { n += c.length; if (n > 65536) req.destroy(); else parts.push(c); });
      return req.on('end', () => json(res, talk.chunk(url.searchParams.get('t') || '', Buffer.concat(parts)) ? 200 : 410, {}));
    }
    return body(req, 300, async j => {
      if (!j) return json(res, 400, { error: 'bad json' });
      if (url.pathname === '/api/talk/start') {
        try {
          const id = String(j.id || '');
          if (!/^[\w-]{1,40}$/.test(id)) throw new Error('bad camera');
          // Some cloud cameras (Ring, for one) take talk audio only during a live call: make sure live view is up first.
          if (livestream) await livestream.file(live.connect, id, 'index.m3u8');
          let token, err;
          for (let i = 0; i < 4 && !token; i++) {
            try { token = await talk.start(live.connect, id); } catch (e) { err = e; if (!/call/i.test(String(e.message))) break; await new Promise(r => setTimeout(r, 1500)); }
          }
          if (!token) throw err; console.log(new Date().toISOString(), 'talk on', j.id, 'by', me.name); return json(res, 200, { token }); }
        catch (e) { console.log(new Date().toISOString(), 'talk failed', j.id, String(e.message || e).slice(0, 160)); return json(res, 502, { error: String(e.message || e).slice(0, 160) }); }
      }
      if (url.pathname === '/api/talk/stop') { await talk.stop(String(j.token || '')); console.log(new Date().toISOString(), 'talk off by', me.name); return json(res, 200, { ok: true }); }
      return json(res, 400, { error: 'bad request' });
    });
  }
  if (url.pathname === '/api/labeler') return json(res, 200, labeler ? { ...labeler.status(), archive: archive.status(), recorder: recorder.status() } : { off: true, archive: archive.status() });
  // System health history (admins): every problem the watchdog noticed and when it cleared.
  if (url.pathname === '/api/outages') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    let L = []; try { L = JSON.parse(fs.readFileSync(path.join(HOME, 'homecam', 'outages.json'), 'utf8')); } catch {}
    return json(res, 200, { now: Date.now(), outages: L.map(o => ({ title: o.title, detail: o.detail, start: o.start, end: o.end, key: String(o.key || '').split('|')[0] })) });
  }
  // Shared recordings (admins only): a link anyone can open for one recording, served from the
  // private cloud bucket by a signed address that expires (1-7 days). This computer stays closed.
  if (url.pathname === '/api/shares' && req.method === 'GET') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    try { return json(res, 200, { shares: cloud.shares() }); } catch (e) { return json(res, 200, { shares: [], error: String(e.message || e) }); }
  }
  if (url.pathname === '/api/share' && req.method === 'POST') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    return body(req, 500, async j => {
      try {
        if (j && j.stop) { const ok = await cloud.unshare(String(j.stop)); if (ok) console.log(new Date().toISOString(), 'share stopped by', me.name || me.email || 'admin'); return json(res, 200, { stopped: ok }); }
        const id = String((j && j.clip) || ''), days = [1, 3, 7].includes(+(j && j.days)) ? +j.days : 1;
        if (!/^\d{5,30}$/.test(id) || !labeler) return json(res, 400, { error: 'bad recording' });
        let st = await labeler.stream(id);
        for (let i = 0; i < 60 && st && /\.part$/.test(st.file); i++) { await new Promise(r => setTimeout(r, 1000)); st = await labeler.stream(id); }
        if (!st || /\.part$/.test(st.file)) return json(res, 409, { error: 'This recording is still being saved. Try again in a minute.' });
        const ev = (merged().events || []).find(e => e.clip === id) || {};
        const r = await cloud.share(id, st.file, days, { camera: ev.camera, start: ev.start, by: me.name || me.email || 'admin' });
        console.log(new Date().toISOString(), 'recording shared for', days, 'day(s) by', me.name || me.email || 'admin', ev.camera || '', id);
        return json(res, 200, r);
      } catch (e) { return json(res, 502, { error: String(e.message || e).slice(0, 160) }); }
    });
  }
  // A tapped notification, handed over through this computer as well (see sw.js): the worker reports
  // the tap and the page asks for it when it starts or comes to the front. Kept 2 minutes, per person.
  if (url.pathname === '/api/tapped') {
    const who = String(me.id || me.email || 'me');
    if (req.method === 'POST') return body(req, 600, j => {
      const u = String((j && j.url) || '');
      if (/^\/#\/(alert\/[a-f0-9]{6,20}(\/(doorbell|person|vehicle|animal|motion)\/\d{12,14}\/[^/]{1,120})?|around|alerts)$/.test(u)) TAPPED.set(who, { url: u, at: Date.now() });
      tapLog(me, 'worker-click', { url: u, clients: j && j.clients }); json(res, 200, { ok: true });
    });
    const t = TAPPED.get(who); TAPPED.delete(who);
    return json(res, 200, t && Date.now() - t.at < 120e3 ? { url: t.url } : {});
  }
  // What a phone did with a tapped notification, for finding out why one opened the wrong screen.
  if (url.pathname === '/api/tapdiag' && req.method === 'POST') return body(req, 1000, j => { if (j && typeof j.ev === 'string') tapLog(me, j.ev.slice(0, 20), j); json(res, 200, { ok: true }); });
  // Speed and coverage: phones report how long live view took to start; admins see the scorecard.
  if (url.pathname === '/api/perf/live' && req.method === 'POST') {
    return body(req, 1000, j => { try { perfLive(j); } catch {} json(res, 200, { ok: true }); });
  }
  if (url.pathname === '/api/scorecard') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    try { return json(res, 200, weekCard()); } catch (e) { return json(res, 500, { error: String(e.message || e).slice(0, 120) }); }
  }
  if (url.pathname === '/api/perf') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    return json(res, 200, perf(Math.min(30, Math.max(1, +(url.searchParams.get('days') || 7)))));
  }
  // Alerts each person got and opened. On iPhone a notification tapped while the app is closed can
  // start the app with no word of which one (seen 39 min and 9 h after it arrived), so the page asks
  // for this person's newest alert they have not opened yet (12 h) and opens that.
  if (url.pathname === '/api/alerts/opened' && req.method === 'POST') {
    return body(req, 200, j => {
      const a = ALERTS.find(x => x.id === String((j && j.id) || '')), who = me.name || '';
      if (a && who) { a.opened = { ...(a.opened || {}), [who]: Date.now() }; saveAlerts(); }
      return json(res, 200, { ok: !!a });
    });
  }
  if (url.pathname === '/api/alerts/unseen') {
    const who = me.name || '', now = Date.now();
    const lastOpened = Math.max(0, ...ALERTS.filter(x => x.opened && x.opened[who]).map(x => x.at));
    // Any alert that reached this phone (camera or neighborhood), except test alerts.
    const a = who && ALERTS.find(x => !x.held && x.kind !== 'test' && !/^(✅ )?test/i.test(x.title || '') && (x.to || []).includes(who) && !(x.opened && x.opened[who])
      && now - x.at < 12 * 3600e3 && x.at > lastOpened);
    return json(res, 200, { alert: a || null, age: a ? now - a.at : null });
  }
  if (url.pathname === '/api/alerts') {
    const { events } = merged(), one = url.searchParams.get('id');
    const list = (one ? ALERTS.filter(a => a.id === one) : ALERTS).map(a => {
      const clip = alertClip(a, events), ev = clip && events.find(e => e.clip === clip);
      return { ...a, clip, thumb: !!(ev && ev.thumb), labels: ev ? ev.labels : null };
    });
    return json(res, 200, { now: Date.now(), alerts: list });
  }
  if (url.pathname === '/api/events') {
    const { events, cameras } = merged();
    const limit = Math.min(+(url.searchParams.get('limit') || 500), 5000);
    return json(res, 200, {
      now: Date.now(),
      scrypted: `https://${req.headers.host ? req.headers.host.split(':')[0] : 'localhost'}:${SCRYPTED_PORT}/`,
      cameras: Object.values(cameras).sort((a, b) => a.name.localeCompare(b.name)),
      events: events.slice(0, limit),
      total: events.length,
      links: linkMap(),
      starred: stars.list(),
    });
  }
  // Star a recording (anyone signed in): starred recordings are kept from every automatic clean-up.
  if (url.pathname === '/api/star' && req.method === 'POST') {
    return body(req, 300, j => {
      const id = String((j && j.clip) || '');
      if (!/^\d{5,30}$/.test(id)) return json(res, 400, { error: 'bad recording' });
      try { const on = stars.set(id, !!j.on, me.name || me.email || null); if (on && cloud.kick) cloud.kick(); return json(res, 200, { clip: id, starred: on, list: stars.list() }); }
      catch (e) { return json(res, 500, { error: 'could not save' }); }
    });
  }
  if (url.pathname === '/api/clientlog' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4000) req.destroy(); });
    return req.on('end', () => {
      console.log(new Date().toISOString(), 'client error:', body.replace(/[^\x20-\x7e]/g, ' ').slice(0, 1500), '|', (req.headers['user-agent'] || '').slice(0, 160));
      json(res, 200, { ok: true });
    });
  }
  if (url.pathname === '/api/prefs') {
    if (req.method === 'GET') return json(res, 200, readPrefs());
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    return req.on('end', () => {
      try {
        const prefs = cleanPrefs(JSON.parse(body));
        fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 1));
        json(res, 200, prefs);
      } catch { json(res, 400, { error: 'bad json' }); }
    });
  }
  // The neighborhood area editor: the home spot and the saved shape (admins only).
  if (url.pathname === '/api/around/area' && req.method === 'GET') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    return json(res, 200, around.areaInfo());
  }
  // Street map pictures for the area editor, fetched and kept by the home computer so phones never
  // contact the map service. Only tiles near home are served (this is not a general map proxy).
  const tm = /^\/api\/tile\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})$/.exec(url.pathname);
  if (tm && req.method === 'GET') {
    const [z, x, y] = tm.slice(1).map(Number), n = 2 ** z, A = around.areaInfo();
    if (z < 11 || z > 17 || x >= n || y >= n || A.lat == null) return json(res, 404, { error: 'not found' });
    const lon = (x + 0.5) / n * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / n))) * 180 / Math.PI;
    if (around.dist(A.lat, A.lon, lat, lon) > 25) return json(res, 404, { error: 'outside your area' });
    const f = path.join(HOME, 'homecam', 'tiles', String(z), String(x), y + '.png');
    const send = b => { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=604800' }); res.end(b); };
    try { const st = fs.statSync(f); if (Date.now() - st.mtimeMs < 30 * 864e5) return send(fs.readFileSync(f)); } catch {}
    return fetch(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, { headers: { 'user-agent': 'self-led-home-security-dashboard (personal home use; area editor)' }, signal: AbortSignal.timeout(10000) })
      .then(async r => { if (!r.ok) throw new Error(String(r.status)); const b = Buffer.from(await r.arrayBuffer());
        fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, b); send(b); })
      .catch(() => { try { send(fs.readFileSync(f)); } catch { json(res, 502, { error: 'map unavailable' }); } });
  }
  if (url.pathname === '/api/around/history' && req.method === 'GET') {
    return json(res, 200, { items: around.history() });
  }
  if (url.pathname === '/api/around' && req.method === 'GET') {
    return around.feed(url.searchParams.get('fresh') === '1' && admin)
      .then(d => json(res, 200, d)).catch(e => json(res, 200, { ...around.config(), items: [], errors: [String(e.message || e)] }));
  }
  // Alert texts forwarded by a phone shortcut (any signed-in person; the phone is known by its Tailscale sign-in).
  if (url.pathname === '/api/around/inbox' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 8000) req.destroy(); });
    return req.on('end', () => {
      let j = {};
      try { j = (req.headers['content-type'] || '').includes('json') ? JSON.parse(body) : { text: body }; } catch { j = { text: body }; }
      try { const r = around.addText(j.text || j.message || j.body, j.from || j.sender, me.name);
        if (r.saved && j.test === true) notify('around', { title: '✅ Test neighborhood alert', body: 'Neighborhood alerts reach this phone. Snoozed phones keep it in Alert history without a sound.', url: '/#/around', tag: 'text' }, 'test-around', 0, null);
        else if (r.saved && around.safety({ title: String(j.text || j.message || j.body || '') })) notify('around', { title: '💬 ' + (j.from ? 'Alert text from ' + String(j.from).slice(0, 20) : 'Alert text'), body: String(j.text || j.message || j.body || '').slice(0, 180), url: '/#/around', tag: 'text' }, 'text', 0, null, { link: (String(j.text || j.message || j.body || '').match(/https?:\/\/[^\s<>"')]+/) || [])[0] || null }); console.log(new Date().toISOString(), 'alert text received via', me.name); json(res, 200, r); }
      catch (e) { json(res, 400, { error: String(e.message || e) }); }
    });
  }
  if (url.pathname.startsWith('/api/push/')) {
    if (url.pathname === '/api/push/key') return json(res, 200, { publicKey: push.publicKey(), kinds: push.KINDS, defaults: push.DEFAULT_PREFS });
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 6000) req.destroy(); });
    return req.on('end', async () => {
      let j; try { j = JSON.parse(body); } catch { return json(res, 400, { error: 'bad json' }); }
      const ep = j.sub ? j.sub.endpoint : j.endpoint;
      try {
        if (url.pathname === '/api/push/subscribe') { const r = push.subscribe(j.sub, j.prefs, me.name, req.headers['user-agent']); console.log(new Date().toISOString(), 'notifications on for', me.name); return json(res, 200, r); }
        if (url.pathname === '/api/push/status') return json(res, 200, push.find(String(ep || '')) || { prefs: null });
        if (url.pathname === '/api/push/prefs') { const p = push.update(String(ep || ''), j.prefs || {}); return p ? json(res, 200, { prefs: p }) : json(res, 404, { error: 'not subscribed' }); }
        if (url.pathname === '/api/push/unsubscribe') { push.remove(String(ep || '')); console.log(new Date().toISOString(), 'notifications off for', me.name); return json(res, 200, { ok: true }); }
        // Test of alerts the phone opens by itself: the newest camera alert with a recording, sent again
        // to the asking person's own phones only, so where the tap lands can be read in the tap log.
        if (url.pathname === '/api/push/test' && j.native && admin) {
          const a = ALERTS.find(x => x.clip && x.sent && ['person', 'doorbell', 'vehicle', 'animal'].includes(x.kind)), base = selfAddress();
          if (!a || !/^https:/.test(base || '')) return json(res, 409, { error: 'no recent alert to test with' });
          const u = `/#/alert/${a.id}/${a.kind}/${a.clipAt || a.at}/${encodeURIComponent(a.camera)}`, { url: _u, ...carry } = a;
          const r = await push.send('test', { title: '✅ Test: ' + a.title, body: 'Tap me: this should open its recording', url: u, navigate: base + u, tag: 'test-native', a: carry }, pushContact(), s => s.who === me.name);
          console.log(new Date().toISOString(), 'native test alert', r.sent, 'sent', r.errors[0] || '');
          return json(res, r.sent ? 200 : 502, { sent: r.sent, id: a.id, camera: a.camera });
        }
        if (url.pathname === '/api/push/test') { const r = await push.send('test', { title: '✅ Notifications work', body: 'This phone will get the alerts you chose. Tap to see your alert history.', url: '/#/alerts', tag: 'test' }, pushContact(), String(ep || '')); logAlert({ ...newAlert('test', { title: '✅ Test notification', body: 'Sent from Notifications settings' }).a, url: '/#/alerts', ...(r.sent ? { sent: r.sent } : { held: true }) }); return json(res, r.sent ? 200 : 502, r); }
      } catch (e) { return json(res, 400, { error: String(e.message || e).slice(0, 120) }); }
      json(res, 404, { error: 'not found' });
    });
  }
  // The doorbell sound inside the house (chime.js), admins only: settings, and a test that plays it now.
  if (url.pathname === '/api/chime' || url.pathname === '/api/chime/test') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (req.method === 'GET' && url.pathname === '/api/chime') return json(res, 200, chime.status());
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    if (url.pathname === '/api/chime/test') return chime.ring({ test: true }).then(ok => json(res, ok ? 200 : 502, chime.status()));
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1000) req.destroy(); });
    return req.on('end', () => { try { chime.set(JSON.parse(body)); json(res, 200, chime.status()); } catch (e) { json(res, 400, { error: String(e.message || e).slice(0, 120) }); } });
  }
  // The mailbox that Nextdoor / Ring Neighbors emails arrive in (admins only; the password is never sent back).
  if (url.pathname === '/api/around/mail') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (req.method === 'GET') return json(res, 200, aroundMail.status());
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4000) req.destroy(); });
    return req.on('end', async () => {
      try { const j = JSON.parse(body);
        if (!j.check) { aroundMail.setConfig(j); console.log(new Date().toISOString(), 'neighborhood mailbox', j.off ? 'removed' : 'saved', 'by', me.name); }
        await aroundMail.check(true); await around.feed(true).catch(() => {});
        json(res, 200, aroundMail.status()); }
      catch (e) { json(res, 400, { error: String(e.message || e).slice(0, 120) }); }
    });
  }
  if (url.pathname === '/api/around/config') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    return req.on('end', async () => {
      try { const saved = await around.setConfig(JSON.parse(body)); console.log(new Date().toISOString(), 'around-you settings saved by', me.name); json(res, 200, saved); }
      catch (e) { json(res, 400, { error: String(e.message || e).slice(0, 100) }); }
    });
  }
  // Outside check (watchdog heartbeat address): only the address's host is ever shown back.
  if (url.pathname === '/api/outside') {
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (req.method !== 'POST') return json(res, 200, outsideStatus());
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    return body(req, 2000, async j => { j = j || {};
      const F = path.join(HOME, 'homecam', 'watchdog.json');
      let c = {}; try { c = JSON.parse(fs.readFileSync(F, 'utf8')); } catch {}
      if (j.off === true) delete c.heartbeatUrl;
      else {
        let u; try { u = new URL(String(j.url || '').trim()); } catch {}
        if (!u || u.protocol !== 'https:' || u.href.length > 300) return json(res, 400, { error: 'Paste the full https:// address the service gave you.' });
        const r = await fetch(u.href, { signal: AbortSignal.timeout(10000) }).catch(e => ({ ok: false, status: String(e.message || e).slice(0, 60) }));
        if (!r.ok) return json(res, 400, { error: 'That address did not answer (' + r.status + '). Check it and try again.' });
        c.heartbeatUrl = u.href;
      }
      fs.writeFileSync(F + '.tmp', JSON.stringify(c, null, 1), { mode: 0o600 }); fs.renameSync(F + '.tmp', F);
      console.log(new Date().toISOString(), 'outside check', j.off === true ? 'removed' : 'set', 'by', me.name);
      json(res, 200, outsideStatus());
    });
  }
  if (url.pathname.startsWith('/api/cloud')) {
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (url.pathname === '/api/cloud' && req.method === 'GET') return json(res, 200, cloud.status());
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 5000) req.destroy(); });
    return req.on('end', async () => {
      let j; try { j = JSON.parse(body); } catch { return json(res, 400, { error: 'bad json' }); }
      if (url.pathname === '/api/cloud/config') {
        try { const st = await cloud.configure(j); console.log(new Date().toISOString(), 'cloud backup set up by', me.name); return json(res, 200, st); }
        catch (e) { return json(res, 400, { error: String(e.message || e).slice(0, 200) }); }
      }
      // The key that opens the backups: shown to an admin who asks, to save in a password manager.
      if (url.pathname === '/api/cloud/key' && j.confirm === true) { console.log(new Date().toISOString(), 'cloud recovery key shown to', me.name); return json(res, 200, { key: cloud.recoveryKey() }); }
      // The recovery kit (bucket details + key in one line) for the password manager, and the
      // admin's word that it is saved there.
      if (url.pathname === '/api/cloud/kit' && j.confirm === true) {
        try { const k = cloud.kit(); console.log(new Date().toISOString(), 'cloud recovery kit shown to', me.name); return json(res, 200, { kit: k }); }
        catch (e) { return json(res, 400, { error: String(e.message || e) }); }
      }
      if (url.pathname === '/api/cloud/kit-saved') { cloud.markKitSaved(); return json(res, 200, cloud.status()); }
      if (url.pathname === '/api/cloud/settings-now') {
        try { const r = await cloud.backupSettings(true); return json(res, 200, { ...cloud.status(), sent: r }); }
        catch (e) { return json(res, 400, { error: String(e.message || e).slice(0, 200) }); }
      }
      // Restore from a recovery kit, then restart so every part of the app starts from it.
      if (url.pathname === '/api/cloud/restore') {
        try {
          const r = await cloud.restore(j.kit);
          console.log(new Date().toISOString(), 'restore from cloud backup started by', me.name);
          json(res, 200, { ok: true, ...r });
          setTimeout(() => process.exit(0), 1500);
          return;
        } catch (e) { return json(res, 400, { error: String(e.message || e).slice(0, 200) }); }
      }
      json(res, 404, { error: 'not found' });
    });
  }
  if (url.pathname === '/api/camsettings') {
    if (req.method === 'GET') {
      const names = knownNames(Object.keys(parse().cameras));
      return json(res, 200, { cameras: camsettings.all(names), levels: Object.keys(camsettings.LEVELS), before: camsettings.BEFORE, after: camsettings.AFTER });
    }
    if (!admin) return json(res, 403, { error: 'admins only' });
    if (req.method !== 'POST' || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    return req.on('end', () => {
      try {
        const j = JSON.parse(body);
        const names = knownNames(Object.keys(parse().cameras));
        if (typeof j.camera !== 'string' || !names.includes(j.camera)) return json(res, 400, { error: 'unknown camera' });
        if (j.settings && Array.isArray(j.settings.also)) j.settings.also = j.settings.also.filter(n => n !== j.camera && names.includes(n));
        const saved = camsettings.set(j.camera, j.settings);
        // "Apply to all cameras": everything except zones and linked cameras (those are per camera)
        if (j.all === true) for (const n of names) if (n !== j.camera) camsettings.set(n, { ...camsettings.clean(j.settings), zones: camsettings.get(n).zones, also: camsettings.get(n).also });
        console.log(new Date().toISOString(), 'camera settings saved for', j.all === true ? 'all cameras (from ' + j.camera + ')' : j.camera, 'by', me.name);
        json(res, 200, saved);
      } catch { json(res, 400, { error: 'bad json' }); }
    });
  }
  if (url.pathname === '/api/devices') {
    const { events, cameras } = parse();
    const dayAgo = Date.now() - 864e5;
    const fromLog = name => {
      const c = cameras[name] || {};
      return { lastEvent: c.lastEvent || null, motion: !!c.motion,
               last24h: events.filter(e => e.camera === name && e.start >= dayAgo).length };
    };
    // v = the installed version, so a page left open notices an update and reloads itself
    let v = null;
    try { v = (JSON.parse(fs.readFileSync(path.join(HOME, 'homecam', 'autodeploy.json'), 'utf8')).deployed || '').slice(0, 7) || null; } catch {}
    const finish = (list, linked, error) => json(res, 200, { linked, error, v, devices: list });
    const all = knownNames(Object.keys(cameras));
    if (!live) return finish(all.map(n => ({ name: n, ...fromLog(n) })), false, 'not linked');
    return live.devices()
      .then(list => {
        const names = new Set(list.map(d => d.name));
        const extra = all.filter(n => !names.has(n)).map(n => ({ name: n }));
        finish([...list, ...extra].map(d => ({ ...d, ...fromLog(d.name) })).sort((a, b) => a.name.localeCompare(b.name)), true, null);
      })
      .catch(e => finish(all.map(n => ({ name: n, ...fromLog(n) })), false, String(e.message || e)));
  }
  if (url.pathname === '/api/sirens' && req.method === 'GET') {
    if (!live) return json(res, 200, { sirens: [] });
    return live.sirens().then(list => json(res, 200, { sirens: list })).catch(() => json(res, 200, { sirens: [] }));
  }
  if (url.pathname === '/api/siren' && req.method === 'POST') {
    if (!live || !(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 400, { error: 'bad request' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 500) req.destroy(); });
    return req.on('end', async () => {
      let id, on;
      try { ({ id, on } = JSON.parse(body)); } catch { return json(res, 400, { error: 'bad json' }); }
      if (typeof on !== 'boolean' || typeof id !== 'string') return json(res, 400, { error: 'bad request' });
      try {
        const list = await live.sirens();
        const targets = id === 'all' ? list.map(s => s.id) : [id];
        const results = await Promise.allSettled(targets.map(t => live.setSiren(t, on)));
        const ok = results.filter(r => r.status === 'fulfilled').length;
        console.log(new Date().toISOString(), 'siren', on ? 'ON' : 'off', 'by', me.name, id === 'all' ? 'all' : (list.find(s => s.id === id) || {}).name || id,
          `${ok}/${targets.length}`, '|', (req.headers['user-agent'] || '').slice(0, 80));
        json(res, ok ? 200 : 502, { ok, total: targets.length });
      } catch (e) { json(res, 502, { error: String(e.message || e) }); }
    });
  }
  if (url.pathname === '/api/live') {
    if (!live) return json(res, 200, { enabled: false, cameras: [], error: 'snapshots not installed' });
    return live.cameras()
      .then(cams => json(res, 200, { enabled: true, cameras: cams }))
      .catch(e => json(res, 200, { enabled: false, cameras: [], error: String(e.message || e) }));
  }
  const snap = /^\/snap\/([\w-]+)\.jpg$/.exec(url.pathname);
  if (snap && live) {
    return live.snapshot(snap[1], url.searchParams.get('fresh') === '1')
      .then(buf => { res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); res.end(buf); })
      .catch(() => { res.writeHead(503); res.end(); });
  }
  if ((url.pathname === '/' || url.pathname === '/index.html') && selfDNS && /^100\.\d+\.\d+\.\d+(:\d+)?$/.test(req.headers.host || '')) {
    res.writeHead(302, { location: `https://${selfDNS}/` }); return res.end();
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    // Built once per update (and brand change), sent compressed; an unchanged page is answered
    // with "not modified", so opening the app costs one quick round trip.
    const b = brand(), stamp = (() => { try { return fs.statSync(PAGE).mtimeMs; } catch { return 0; } })() + '|' + JSON.stringify(b);
    if (pageCache.stamp !== stamp) {
      const html = fs.readFileSync(PAGE, 'utf8').replace(/Self-Led Home Security System/g, b.name).replace('content="Home"', `content="${b.short}"`)
        .replace("'__MAKER_APP__'", () => JSON.stringify(b.makerApp)).replace("'__NEIGHBORHOOD_URL__'", () => JSON.stringify(b.neighborhood))
        .replace('--blue:#3d8bfd', '--blue:' + (b.accent || '#3d8bfd'));
      Object.assign(pageCache, { stamp, html, gz: zlib.gzipSync(html), etag: '"' + crypto.createHash('sha1').update(html).digest('hex').slice(0, 16) + '"' });
    }
    const h = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', etag: pageCache.etag, vary: 'accept-encoding' };
    if (req.headers['if-none-match'] === pageCache.etag) { res.writeHead(304, h); return res.end(); }
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.writeHead(200, { ...h, 'content-encoding': 'gzip' }); return res.end(pageCache.gz); }
    res.writeHead(200, h);
    return res.end(pageCache.html);
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, BIND, () => console.log(`dashboard on ${BIND}:${PORT}, reading ${LOG}`));

// ---- notifications: decide what is worth a buzz ----
// Only events that happen after the dashboard starts; each camera has a short cool-down per kind,
// and each camera's own settings (zones, sensitivity, "show") apply before anything is sent.
const pushContact = () => (selfDNS ? 'https://' + selfDNS : undefined);
// Offsite backup: sends each clip as soon as it lands (see cloud.js); warns once if the ceiling is reached.
if (labeler && process.env.HOMECAM_LABELS !== 'readonly') cloud.start({ clips: labeler.clips, cachedPath: labeler.cachedPath, thumbPath: labeler.thumbPath,
  drivePath: archive.find, driveSetUp: () => archive.status().configured,
  ffmpeg: async () => (await live.connect()).mediaManager.getFFmpegPath(), idle: () => !recorder.recording().length && !(livestream && livestream.streams && livestream.streams().length) },
  () => notify('around', { title: '☁️ Cloud backup is full', body: 'New clips are not being sent offsite. Open Customize to check.', url: '/#/customize', tag: 'cloudfull' }, 'cloudfull', 864e5));
const NOTE = { started: Date.now(), seen: new Set(), cool: new Map(), aroundReady: false };
// Alert history: every alert that reached at least one phone, kept 30 days (last 300). A tap on a
// notification opens /#/alert/<id>, which the app resolves to the exact clip once it exists, the
// live camera while it is still happening, or the post / screen the alert was about.
const ALERTS_FILE = path.join(HOME, 'homecam', 'alert-history.json');
let ALERTS = [];
try { ALERTS = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')).filter(a => a && a.id); } catch {}
// Saved whole and in one step (temp file, then rename): two quick saves used to overlap and leave
// a garbled file, which lost the alert history on the next restart.
function outsideStatus() {
  let c = {}, s = {}; try { c = JSON.parse(fs.readFileSync(path.join(HOME, 'homecam', 'watchdog.json'), 'utf8')); } catch {}
  try { s = JSON.parse(fs.readFileSync(path.join(HOME, 'homecam', 'watchdog-state.json'), 'utf8')); } catch {}
  let host = null; try { host = c.heartbeatUrl ? new URL(c.heartbeatUrl).host : null; } catch {}
  return { set: !!host, host, last: s.beat || null, lastOk: s.beatOk || null };
}
function saveAlerts() {
  try { fs.writeFileSync(ALERTS_FILE + '.tmp', JSON.stringify(ALERTS), { mode: 0o600 }); fs.renameSync(ALERTS_FILE + '.tmp', ALERTS_FILE); }
  catch (e) { console.log(new Date().toISOString(), 'alert history not saved:', e.message); }
}
function logAlert(a) {
  ALERTS.unshift(a); ALERTS = ALERTS.filter(x => Date.now() - x.at < 30 * 864e5).slice(0, 600);
  saveAlerts();
}
// An alert no phone got (snoozed, paused, quiet hours or switched off everywhere) stays in the
// history marked held: a snooze silences the phone, it doesn't hide what happened.
function settleAlert(a, sent, to) {
  if (sent) { a.sent = sent; delete a.held; if (to && to.length) a.to = to; } else a.held = true;
  saveAlerts();
}
function newAlert(kind, msg, camera, extra) {
  const a = { id: crypto.randomBytes(5).toString('hex'), at: Date.now(), kind, title: msg.title, body: msg.body, camera: camera || null,
    clip: (extra && extra.clip) || null, clipAt: (extra && extra.clipAt) || undefined, link: (extra && extra.link) || null, url: msg.url || '/', info: (extra && extra.info) || undefined };
  // A camera alert's link also carries what the page needs to open it at once (kind, time, camera),
  // so a tap goes straight to the camera instead of waiting on a lookup here first.
  const fast = a.camera && ['doorbell', 'person', 'vehicle', 'animal', 'motion'].includes(kind) ? `/${kind}/${a.clipAt || a.at}/${encodeURIComponent(a.camera)}` : '';   // a late alert names its recording's time: with the alert's own, "8 min ago" opened live
  const { url, ...carry } = a;
  return { a, msg: { ...msg, url: '/#/alert/' + a.id + fast, a: carry } };
}
// The clip an alert was about: its own, or this camera's clip nearest the alert time.
function alertClip(a, events) {
  if (a.clip) return a.clip;
  if (!a.camera) return null;
  let best = null, gap = Infinity;
  for (const e of events) {
    if (e.camera !== a.camera || !e.clip || e.start > a.at + 120e3 || e.start < a.at - 6 * 60e3) continue;
    const g = Math.abs(e.start - a.at); if (g < gap) { gap = g; best = e.clip; }
  }
  return best;
}
function notify(kind, msg, coolKey, coolMs, camera, extra) {
  if (Date.now() - (NOTE.cool.get(coolKey) || 0) < coolMs) return;
  NOTE.cool.set(coolKey, Date.now());
  const n = newAlert(kind, msg, camera, extra);
  logAlert(n.a);   // in Alert history before any phone can be tapped, so the tap always finds it
  push.send((extra && extra.sendKind) || kind, n.msg, pushContact(), undefined, camera)
    .then(r => { settleAlert(n.a, r.sent, r.to); if (r.sent || r.errors.length || r.gone) console.log(new Date().toISOString(), 'push', kind, `${r.sent} sent`, r.gone ? r.gone + ' gone' : '', r.errors[0] || ''); })
    .catch(e => console.log(new Date().toISOString(), 'push failed', String(e.message || e).slice(0, 120)));
}
// Start waking a camera before the viewer arrives (see livestream.js). Battery cameras that
// are low are left asleep: a few seconds' wait is better than a flat camera.
// Battery levels once an hour, a year, in ~/homecam/battery-history.json ({ camera: [[time, %], ...] }):
// tells this app's wake-ups apart from short winter days on solar charging.
const BATTERY_FILE = path.join(HOME, 'homecam', 'battery-history.json');
async function sampleBatteries() {
  if (!live) return;
  const devs = await live.devices().catch(() => []); if (!devs.length) return;
  let h = {}; try { h = JSON.parse(fs.readFileSync(BATTERY_FILE, 'utf8')); } catch {}
  const now = Date.now();
  for (const d of devs) {
    if (typeof d.battery !== 'number') continue;
    h[d.name] = [...(h[d.name] || []).filter(x => now - x[0] < 365 * 864e5), [now, d.battery]];
  }
  try { fs.writeFileSync(BATTERY_FILE + '.tmp', JSON.stringify(h)); fs.renameSync(BATTERY_FILE + '.tmp', BATTERY_FILE); } catch {}
}
setTimeout(sampleBatteries, 5 * 60e3); setInterval(sampleBatteries, 36e5);
// Battery used in the last 24 h per battery camera (points dropped between hourly readings; charging
// not subtracted) and what woke it: the maker's own linked recordings and motion, this app's
// recordings and live views. The watchdog alerts when a camera drains fast and says why.
function drain24() {
  const now = Date.now(), h = readJ(BATTERY_FILE, {}), out = [];
  const clips = labeler ? Object.values(labeler.clips()).filter(r => now - r.start < 864e5) : [];
  for (const [name, L] of Object.entries(h)) {
    const s = (L || []).filter(x => now - x[0] < 864e5 + 30 * 60e3).sort((a, b) => a[0] - b[0]);
    if (s.length < 12) continue;
    let used = 0; for (let i = 1; i < s.length; i++) if (s[i][1] < s[i - 1][1]) used += s[i - 1][1] - s[i][1];
    // Daily highs: a solar camera dips at night and is back to its high by afternoon, which "used"
    // alone counted as drain (100 -> 92 -> 100 alerted). Drain matters when the high is falling.
    const hi = (a, b) => { const v = (L || []).filter(x => now - x[0] >= a && now - x[0] < b).map(x => x[1]); return v.length ? Math.max(...v) : null; };
    const peak = hi(0, 864e5), peakBefore = hi(864e5, 2 * 864e5);
    const mine = clips.filter(r => r.camera === name), mins = a => Math.round(a.reduce((n, r) => n + (r.dur || 0), 0) / 60e3);
    const own = mine.filter(r => r.own && !r.liveView), lv = mine.filter(r => r.liveView);
    out.push({ name, used, level: s[s.length - 1][1], peak, peakBefore, makerLinked: mine.filter(r => !r.own && r.kind === 'on_demand_link').length,
      makerMotion: mine.filter(r => !r.own && !/on_demand/.test(r.kind || '')).length, own: own.length, ownMin: mins(own), live: lv.length, liveMin: mins(lv) });
  }
  return out;
}
// fromAlert: warming ahead of an alert's tap. Never for battery cameras: the recording already has
// the camera streaming, and holding it open another minute only costs battery.
async function warmCamera(by, ms, fromAlert) {
  if (!livestream || !live) return false;
  const d = (await live.devices().catch(() => [])).find(x => x.id === by || x.name === by);
  if (!d || d.online === false || (d.battery != null && (fromAlert || d.battery < 30))) return false;
  livestream.warm(live.connect, d.id, ms).catch(e => console.log(new Date().toISOString(), 'live-warm', d.name, String(e.message || e).slice(0, 120)));
  return true;
}
// Live-picture check: a person or animal seen in the camera's watched area (its zones and
// sensitivity) alerts within seconds. Strong in one picture, or seen in two. Vehicles wait for
// the full clip, because one picture can't tell a parked car from a moving one.
const FAST = new Map();      // kind|camera -> last fast alert
async function fastLook(name, jpg, rec) {
  if (!labeler) return;
  const cs = camsettings.get(name), opt = camsettings.options(cs);
  const t0 = Date.now();
  const raw = await labeler.detectFrame(jpg).catch(() => null);
  const L = rec.looks = rec.looks || { n: 0, ms: 0, fail: 0, best: 0 };
  L.n++; L.ms += Date.now() - t0;
  if (!raw) { L.fail++; return; }
  // a "person" that never moves (stillspots.js) is not one: left out of everything below
  stillspots.watch(rec, name, raw.filter(d => d.c === 'person').map(d => d.b));
  const dets = raw.filter(d => !(d.c === 'person' && stillspots.isStill(name, d.b)));
  const anyPerson = Math.max(0, ...dets.filter(d => d.c === 'person').map(d => d.s));
  L.best = Math.max(L.best, anyPerson);
  // linked battery cameras wake on any person the detector sees (it reports from 0.4 up), with no
  // size or zone filter: the stricter alert bar below let a person walking past the door miss them
  if (anyPerson) rec.anyPerson = Date.now();
  // a vehicle that pulls up and stays wakes linked battery cameras too (recorder.trackParked);
  // tiny far-off ones (under 0.4% of the picture) are left out
  rec.vtracks = recorder.trackParked(rec.vtracks, dets.filter(d => d.c === 'vehicle' && d.s >= 0.5 && d.b[2] * d.b[3] >= 0.004).map(d => d.b), Date.now(), L.n);
  if (!rec.vehicleStay && rec.vtracks.some(t => t.parked)) rec.vehicleStay = Date.now();
  // the recorder keeps going (and starts a new recording) while a person is in view
  if (dets.some(d => d.c === 'person' && d.s >= opt.min && opt.keep(d))) rec.lastPerson = Date.now();
  if (!push.count()) return;
  rec.hits = rec.hits || {};
  for (const kind of ['person', 'animal']) {
    if (cs.show[kind] === false || (rec.alerted || {})[kind]) continue;
    if (rec.source && linkQuiet(name, kind)) continue;
    if (kind === 'person' && rec.kind === 'ding') continue;   // the doorbell alert already said so
    let best = Math.max(0, ...dets.filter(d => d.c === kind && d.s >= opt.min && opt.keep(d)).map(d => d.s)), early = false;
    // First 15 s after the motion: the stream here starts 0-7 s late (no prebuffer on cameras that
    // stop detecting while streaming) and its first pictures are poor, so a person already at the
    // door scored 0.41-0.45 and was only alerted minutes later from the maker's clip (6 of 43 person
    // alerts in a week). There, a person from 0.4 up seen twice at least 1.5 s apart (in the zones)
    // alerts too. Replayed on a week of recordings: 15 people otherwise not alerted, no false ones.
    if (!best && kind === 'person' && opt.min > 0.4 && Date.now() - rec.trigger < 15e3) {
      const weak = Math.max(0, ...dets.filter(d => d.c === 'person' && d.s >= 0.4 && opt.keep(d)).map(d => d.s));
      if (!weak) continue;
      if (!rec.weakAt) { rec.weakAt = Date.now(); continue; }
      if (Date.now() - rec.weakAt < 1500) continue;
      best = weak; early = true;
    }
    if (!best) continue;
    rec.hits[kind] = (rec.hits[kind] || 0) + 1;
    if (!early && best < opt.strong && rec.hits[kind] < 2) continue;
    if (early) console.log(new Date().toISOString(), 'person alert', name, `early sighting ${best.toFixed(2)} at +${Math.round((Date.now() - rec.trigger) / 1000)}s`);
    (rec.alerted = rec.alerted || {})[kind] = true;
    FAST.set(kind + '|' + name, Date.now());
    if (kind === 'person') warmCamera(name, 60e3, true);   // a tap on the alert lands on a picture already moving
    notify(kind, { title: `${NAMES[kind][0]} ${NAMES[kind][1]} at ${name}`, body: 'Now · tap to watch live', url: camUrl(name), tag: kind + '-' + name }, kind + '|' + name, 2 * 60e3, name);
  }
}
// A linked recording shows in the history without an alert of its own (owner's choice), except for a person
// when no camera that starts this one alerted about a person in the last 10 min: that may be someone else,
// and nothing else would say so (its own motion events stay silent while its stream is open).
function linkQuiet(camera, kind) {
  if (kind !== 'person') return true;
  const by = Object.entries(camsettings.all()).filter(([, c]) => (c.also || []).includes(camera)).map(([n]) => n);
  return ALERTS.some(a => (a.kind === 'person' || a.kind === 'doorbell') && by.includes(a.camera) && Date.now() - a.at < 10 * 60e3);
}
const seenOnce = k => { if (NOTE.seen.has(k)) return false; NOTE.seen.add(k); if (NOTE.seen.size > 3000) NOTE.seen = new Set([...NOTE.seen].slice(-1500)); return true; };
const camUrl = c => '/#/cam/' + encodeURIComponent(c);
// fast: doorbell presses and plain motion, straight from the alert log
setInterval(() => {
  for (const e of parse().events) if (e.type === 'doorbell' && e.start >= NOTE.started - 2e3 && Date.now() - e.start < 30e3 && seenOnce('c|' + e.camera + '|' + e.start)) chime.ring();   // backstop
  if (!push.count()) return;
  for (const e of parse().events) {
    if (e.start < NOTE.started - 2e3 || Date.now() - e.start > 120e3) continue;
    if (e.type === 'doorbell' && seenOnce('d|' + e.camera + '|' + e.start))
      notify('doorbell', { title: `🔔🔔 DOORBELL: someone is at ${e.camera}`, body: 'Tap to see who it is', url: camUrl(e.camera), tag: 'door-' + e.camera }, 'door|' + e.camera, 20e3, e.camera);
    if (e.type === 'motion' && camsettings.get(e.camera).show.motion && seenOnce('m|' + e.camera + '|' + e.start))
      notify('motion', { title: `🏃 Motion at ${e.camera}`, body: 'Tap to see', url: camUrl(e.camera), tag: 'motion-' + e.camera }, 'motion|' + e.camera, 5 * 60e3, e.camera);
  }
}, 3000);
// slower: people / vehicles / animals once a clip has been checked on this computer
const NAMES = { person: ['👤', 'Person'], vehicle: ['🚗', 'Vehicle'], animal: ['🐾', 'Animal'] };
setInterval(() => {
  if (!push.count() || !labeler) return;
  for (const e of merged().events) {
    if (e.start < NOTE.started - 60e3 || Date.now() - e.start > 20 * 60e3 || e.type === 'live') continue;   // someone was watching: no alert from a live view
    for (const k of Object.keys(e.labels || {})) {
      if (!NAMES[k] || !seenOnce(k + '|' + e.camera + '|' + e.start)) continue;
      if (e.type === 'linked' && linkQuiet(e.camera, k)) continue;
      if (Date.now() - (FAST.get(k + '|' + e.camera) || 0) < 10 * 60e3) continue;   // already alerted from the live picture
      const mins = Math.round((Date.now() - e.start) / 60e3);
      notify(k, { title: `${NAMES[k][0]} ${NAMES[k][1]} at ${e.camera}`, body: mins >= 1 ? `${mins} min ago · tap to see the clip` : 'Just now · tap to see the clip', url: camUrl(e.camera), tag: k }, k + '|' + e.camera, 2 * 60e3, e.camera, { clip: e.clip, clipAt: e.start });
    }
  }
}, 15000);
// Local alerts: weather warnings, plus any local post about crime, suspicious activity or danger
// (see around.safety). Pet posts and everyday news stay in the Around screen without a buzz.
// Runs every minute, which also keeps the feed fresh so phones open it instantly.
setInterval(async () => {
  try {
    const d = await around.feed();
    if (!push.count()) { NOTE.aroundReady = true; return; }
    for (const i of d.items) {
      if (i.kind === 'text' || i.past) continue;   // texts alert the moment they arrive (see /api/around/inbox); past posts already had their turn
      if (i.time && Date.now() - i.time > 6 * 36e5) continue;
      // key posts (crime, danger, severe weather) go to phones on Key or All; every other new post
      // only to phones set to All, and only if one is (so nobody's Alert history fills with them)
      const hit = around.alertWhy(i), all = !hit && push.anyWants('aroundAll');
      if (!hit && !all) continue;
      if (!seenOnce('a|' + i.title) || !NOTE.aroundReady) continue;
      const icon = i.kind === 'alert' ? '⚠️ ' : hit ? '🚨 ' : '🏘️ ';
      notify('around', { title: icon + i.title.slice(0, 80), body: [i.topic, i.detail || i.source].filter(Boolean).join(' · ').slice(0, 160), url: '/#/around', tag: 'alert' }, 'alert|' + i.title, 0, null,
        { link: i.link || null, sendKind: hit ? 'around' : 'aroundAll', info: { title: i.title.slice(0, 200), detail: (i.detail || '').slice(0, 400), tag: i.tag || null, source: i.source || null } });   // a tap opens this post, with one tap into its app
      if (hit) try { around.markAlerted(i); } catch {}
    }
    NOTE.aroundReady = true;   // posts already there at start-up are not re-sent
  } catch {}
}, 60e3);
