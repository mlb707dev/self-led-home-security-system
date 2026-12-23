// Lock-screen notifications (standard Web Push, RFC 8030/8291/8292) with Node's own crypto: no
// outside packages. Works on iPhone/iPad (iOS 16.4+, app added to the home screen), Android and
// desktop browsers. Messages are encrypted for each device before they leave the home computer.
//  - VAPID signing key: ~/homecam/push-vapid.json (created once, owner-only)
//  - subscriptions and each device's choices: ~/homecam/push-subs.json
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const KEYFILE = path.join(DIR, 'push-vapid.json');
const SUBS = path.join(DIR, 'push-subs.json');
const KINDS = ['doorbell', 'person', 'vehicle', 'animal', 'motion', 'around', 'system'];
const DEFAULT_PREFS = { doorbell: true, person: true, vehicle: false, animal: false, motion: false, around: true, system: true };
// Only real push services: a subscription can never make this computer call anywhere else.
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

const b64u = b => Buffer.from(b).toString('base64url');
const writeSecret = (f, data) => { fs.writeFileSync(f + '.tmp', JSON.stringify(data, null, 1), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };

let vapid = null;
function keys() {
  if (vapid) return vapid;
  let jwk;
  try { jwk = JSON.parse(fs.readFileSync(KEYFILE, 'utf8')); }
  catch {
    jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
    writeSecret(KEYFILE, jwk);
  }
  const priv = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  vapid = { priv, pub, pubB64: b64u(pub) };
  return vapid;
}

function readSubs() { try { return JSON.parse(fs.readFileSync(SUBS, 'utf8')); } catch { return []; } }
// Each phone's own rules: kinds of alert, which cameras, quiet hours (only some kinds get through)
// and a pause. Times are the home computer's local time.
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function cleanPrefs(p) {
  p = p || {};
  const out = {};
  for (const k of KINDS) out[k] = typeof p[k] === 'boolean' ? p[k] : DEFAULT_PREFS[k];
  // neighborhood alerts: 'key' (crime, danger, severe weather: the default) or 'all' (every new post);
  // none is around: false
  out.aroundLevel = p.aroundLevel === 'all' ? 'all' : 'key';
  out.cams = {};
  for (const [n, v] of Object.entries(p.cams && typeof p.cams === 'object' ? p.cams : {}).slice(0, 40)) if (v === false) out.cams[String(n).slice(0, 60)] = false;
  const q = p.quiet && typeof p.quiet === 'object' ? p.quiet : {};
  out.quiet = { on: q.on === true, from: HHMM.test(q.from) ? q.from : '22:00', to: HHMM.test(q.to) ? q.to : '07:00',
    allow: (Array.isArray(q.allow) ? q.allow : ['doorbell', 'person', 'around']).filter(k => KINDS.includes(k)) };
  out.pauseUntil = typeof p.pauseUntil === 'number' && p.pauseUntil > Date.now() ? Math.min(p.pauseUntil, Date.now() + 7 * 864e5) : 0;
  // Snoozes: one kind of alert (e.g. only neighborhood, keep motion) or one camera, until a time.
  // Up to 30 days; expired ones drop out. (aroundPauseUntil is the older name for snooze.around.)
  const until = v => typeof v === 'number' && v > Date.now() ? Math.min(v, Date.now() + 30 * 864e5) : 0;
  out.snooze = {};
  for (const k of KINDS) { const v = until((p.snooze || {})[k]) || (k === 'around' ? until(p.aroundPauseUntil) : 0); if (v) out.snooze[k] = v; }
  out.camSnooze = {};
  for (const [n, v] of Object.entries(p.camSnooze && typeof p.camSnooze === 'object' ? p.camSnooze : {}).slice(0, 40)) if (until(v)) out.camSnooze[String(n).slice(0, 60)] = until(v);
  return out;
}
const mins = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
function inQuiet(q, now) {
  if (!q || !q.on) return false;
  const d = new Date(now), t = d.getHours() * 60 + d.getMinutes(), a = mins(q.from), b = mins(q.to);
  return a <= b ? t >= a && t < b : t >= a || t < b;     // e.g. 22:00 → 07:00 wraps past midnight
}
// Does this phone want this alert right now? (tests and "send a test" ignore the rules)
function wants(prefs, kind, camera, now) {
  if (kind === 'aroundAll') { if (!prefs || prefs.aroundLevel !== 'all') return false; kind = 'around'; }   // a post that isn't key
  if (!prefs || !prefs[kind]) return false;
  if (kind !== 'around' && camera && prefs.cams && prefs.cams[camera] === false) return false;
  if (prefs.pauseUntil && prefs.pauseUntil > now) return false;
  if (prefs.snooze && prefs.snooze[kind] > now) return false;
  if (kind !== 'around' && kind !== 'system' && camera && prefs.camSnooze && prefs.camSnooze[camera] > now) return false;
  // system health: the watchdog itself holds routine news until the daytime, so quiet hours don't apply
  if (kind !== 'system' && inQuiet(prefs.quiet, now) && !prefs.quiet.allow.includes(kind)) return false;
  return true;
}
function validSub(s) {
  try {
    const u = new URL(s.endpoint);
    if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname)) return null;
    const p256dh = Buffer.from(s.keys.p256dh, 'base64url'), auth = Buffer.from(s.keys.auth, 'base64url');
    if (p256dh.length !== 65 || auth.length < 16) return null;
    return { endpoint: u.href, p256dh: b64u(p256dh), auth: b64u(auth) };
  } catch { return null; }
}
function subscribe(sub, prefs, who, ua) {
  const s = validSub(sub || {}); if (!s) throw new Error('not a supported push subscription');
  const list = readSubs().filter(x => x.endpoint !== s.endpoint);
  list.unshift({ ...s, prefs: cleanPrefs(prefs), who: String(who || '').slice(0, 40), device: /iPhone|iPad/.test(ua || '') ? 'iPhone' : /Android/.test(ua || '') ? 'Android' : 'Browser', created: Date.now() });
  writeSecret(SUBS, list.slice(0, 40));
  return { ok: true, prefs: list[0].prefs };
}
function update(endpoint, prefs) {
  const list = readSubs(), s = list.find(x => x.endpoint === endpoint); if (!s) return null;
  s.prefs = cleanPrefs({ ...cleanPrefs(s.prefs), ...prefs }); writeSecret(SUBS, list); return s.prefs;
}
function remove(endpoint) { writeSecret(SUBS, readSubs().filter(x => x.endpoint !== endpoint)); }
function find(endpoint) { const s = readSubs().find(x => x.endpoint === endpoint); return s ? { prefs: cleanPrefs(s.prefs) } : null; }

// RFC 8291 "aes128gcm" encryption of one message for one device.
function encrypt(sub, payload) {
  const uaPub = Buffer.from(sub.p256dh, 'base64url'), authSecret = Buffer.from(sub.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), shared = ecdh.computeSecret(uaPub);
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub, Buffer.from([1])]));
  const salt = crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = asPub.length;
  return Buffer.concat([head, asPub, body]);
}
// RFC 8292 VAPID header. `sub` is this dashboard's own address (or a placeholder).
function vapidHeader(endpoint, contact) {
  const k = keys(), aud = new URL(endpoint).origin;
  const unsigned = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact || 'mailto:push@example.com' }));
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: k.priv, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${k.pubB64}`;
}

// Topic (a newer alert replaces an undelivered older one with the same topic): always 32
// URL-safe base64 characters, made from the tag. Apple refused some shorter, odd-length topics
// (BadWebPushTopic) and the alert was lost, so a refused topic is also retried without one.
// The alert itself travels with the notification (`a`), so a tap opens it without asking the home
// computer. Left out when it would come near the push services' 4 KB limit.
const payload = msg => {
  // msg.navigate (full address): the form newer iPhones open by themselves, with no worker code to lose the tap
  const base = { ...(msg.navigate ? { web_push: 8030, notification: { title: msg.title, body: msg.body || '', navigate: msg.navigate } } : {}), title: msg.title, body: msg.body, url: msg.url, tag: msg.tag }, full = JSON.stringify({ ...base, a: msg.a });
  return Buffer.byteLength(full) < 3000 ? full : JSON.stringify(base);
};
const topicOf = tag => crypto.createHash('sha256').update(String(tag)).digest('base64url').slice(0, 32);
async function sendOne(sub, msg, contact, noTopic) {
  const r = await fetch(sub.endpoint, {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(msg.ttl || 3600),
      urgency: msg.urgency || 'high', ...(msg.tag && !noTopic ? { topic: topicOf(msg.tag) } : {}),
      authorization: vapidHeader(sub.endpoint, contact) },
    body: encrypt(sub, payload(msg)),
  });
  if (r.status === 400 && !noTopic && msg.tag) { const t = await r.text().catch(() => ''); if (/Topic/i.test(t)) return sendOne(sub, msg, contact, true); throw new Error('push service 400 ' + t.slice(0, 120)); }
  if (r.status === 404 || r.status === 410) return 'gone';
  if (!r.ok) throw new Error('push service ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 120));
  return 'ok';
}

// Send to every device that wants this kind of message. Devices the push service says are gone are forgotten.
async function send(kind, msg, contact, onlyEndpoint, camera) {
  const now = Date.now();
  const list = readSubs().filter(s => typeof onlyEndpoint === 'function' ? onlyEndpoint(s) : onlyEndpoint ? s.endpoint === onlyEndpoint : wants(cleanPrefs(s.prefs), kind, camera, now));
  const gone = [], errors = [], to = new Set();   // to: who it reached, so a tap the phone loses can still be opened
  await Promise.all(list.map(s => sendOne(s, msg, contact).then(r => { if (r === 'gone') gone.push(s.endpoint); else if (s.who) to.add(s.who); }).catch(e => errors.push(e.message))));
  if (gone.length) writeSecret(SUBS, readSubs().filter(s => !gone.includes(s.endpoint)));
  return { sent: list.length - gone.length - errors.length, gone: gone.length, errors, to: [...to] };
}

// Whether any phone would take this kind of alert now (so posts nobody wants don't fill Alert history).
const anyWants = kind => readSubs().some(s => wants(cleanPrefs(s.prefs), kind, null, Date.now()));
module.exports = { anyWants, wants, cleanPrefs, publicKey: () => keys().pubB64, subscribe, update, remove, find, send, count: () => readSubs().length, KINDS, DEFAULT_PREFS, encrypt, vapidHeader };
