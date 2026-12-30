// Offsite backup to an S3-compatible bucket (Cloudflare R2, Backblaze B2, AWS S3...), first in line:
// every clip is sent the moment it lands on this computer, before labelling and before the
// archive drive, so a stolen or burnt computer never takes unsent clips with it.
//  - recent/<id>.hce : every clip, removed after RECENT_DAYS once the external drive holds it
//  - keep/<id>.hce   : person / doorbell clips, removed after KEEP_DAYS once the drive holds them
//    (which copies go, and in what order when space is short: cloudkeep.js)
//  - star/<id>.hce   : starred recordings (stars.js), never removed by age, deleted once unstarred
//  - thumb/<id>.hce  : each backed-up clip's picture, removed with its last clip copy
//  - settings/latest.hcs and settings/<date>.hcs : this app's settings and history (the list in
//    SETTINGS_FILES, never the hub login), sent hourly when they changed; dated copies kept 30 days
// Recovery kit: one line holding the bucket details and the key (kit()), saved in a password
// manager. On a new computer, restore(kit) brings back the settings and the list of recordings;
// clips then come back from the cloud when played (clipStream()). See docs/04-backup-r2.md.
// Clips are encrypted here (AES-256-GCM) before they leave; the bucket only ever holds
// ciphertext. The key is ~/homecam/cloud-key: save a copy somewhere safe (the app shows it to
// admins once asked), or the backups can't be opened. scripts/cloud-restore.js decrypts.
// Settings: ~/homecam/cloud.json = { endpoint, bucket, accessKeyId, secretAccessKey, region? }
// (owner-only file, entered from the app's Cloud backup screen; never in this repository).
const crypto = require('crypto');
const stars = require('./stars');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const CONF = path.join(DIR, 'cloud.json');
const KEYFILE = path.join(DIR, 'cloud-key');
const LEDGER = path.join(DIR, 'cloud-ledger.json');
const keeping = require('./cloudkeep');
const RECENT_DAYS = +(process.env.HOMECAM_CLOUD_RECENT_DAYS || 14);
const KEEP_DAYS = +(process.env.HOMECAM_CLOUD_KEEP_DAYS || 90);
const CAP_GB = +(process.env.HOMECAM_CLOUD_CAP_GB || 100);
const SETTINGS_DAYS = 30;
// What a new computer needs to carry on as before: settings, people and their sign-in links,
// phones' notification subscriptions, recordings list and history. Not the hub's login
// (.dashboard-cred: a new hub has its own), not the cloud files (the kit has those), not caches.
const SETTINGS_FILES = ['cameras.json', 'chime.json', 'camera-settings.json', 'dashboard-prefs.json', 'dashboard-users.json', '.dashboard-key',
  '.tailscale-api', 'push-vapid.json', 'push-subs.json', 'clips.json', 'events.log', 'alert-history.json', 'outages.json',
  'around.json', 'around-history.json', 'around-places.json', 'around-mail.json', 'around-mail-items.json', 'ring-neighbors.json', 'ring-neighbors-items.json', 'starred.json', 'battery-history.json', 'archive.json',
  'watchdog.json', 'recap.json', 'tuning.json', 'warm-cameras.json', 'live-times.json', 'perf-history.json', 'cloud-left.json', 'brand'];
const PENDING = path.join(DIR, 'restore-pending');
const STATE = path.join(DIR, 'cloud-state.json');   // { settingsHash, settingsAt, kitSavedAt }
let state = {}; try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
const saveState = () => writeSecret(STATE, state);

const writeSecret = (f, data) => { fs.writeFileSync(f + '.tmp', typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
let override = null;   // { conf, key } from a recovery kit (scripts/cloud-restore.js), nothing written
function conf() { if (override) return override.conf; try { const c = JSON.parse(fs.readFileSync(CONF, 'utf8')); return c.endpoint && c.bucket && c.accessKeyId && c.secretAccessKey ? c : null; } catch { return null; } }
function key() {
  if (override) return override.key;
  try { const k = Buffer.from(fs.readFileSync(KEYFILE, 'utf8').trim(), 'base64'); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32); writeSecret(KEYFILE, k.toString('base64') + '\n'); return k;
}

// ---- ledger: what is in the bucket, so the cap and the clean-up work without listing it ----
let ledger = {};
try { ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch {}
const saveLedger = () => writeSecret(LEDGER, ledger);
// Copies taken out of the backup on purpose: { clip id: { at, twin? } }, so they are not sent again and
// a recording whose visit is held as the camera maker's copy (twin) still plays from the backup.
const LEFT = path.join(DIR, 'cloud-left.json');
let left = {}; const readLeft = () => { try { left = JSON.parse(fs.readFileSync(LEFT, 'utf8')) || {}; } catch {} }; readLeft();
const saveLeft = () => writeSecret(LEFT, left);
const usedBytes = () => Object.values(ledger).reduce((a, e) => a + e.size, 0);

// ---- S3 signature v4 ----
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
// Big recordings (150 MB+) are hashed and encrypted a few MB at a time, giving the rest of the app a
// turn in between: done in one go it froze the whole server for seconds (missed health checks).
const CHUNK = 4 << 20, yieldNow = () => new Promise(r => setImmediate(r));
async function shaBig(b) { const h = crypto.createHash('sha256'); for (let i = 0; i < b.length; i += CHUNK) { h.update(b.subarray(i, i + CHUNK)); await yieldNow(); } return h.digest('hex'); }
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
async function s3(method, objKey, body, ms, query, pace, extra) {
  const c = conf(); if (!c) throw new Error('cloud backup not set up');
  const region = c.region || 'auto';
  const u = new URL(c.endpoint.replace(/\/+$/, '') + '/' + encodeURIComponent(c.bucket) + '/' + objKey.split('/').map(encodeURIComponent).join('/'));
  const now = new Date(), amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, ''), day = amzDate.slice(0, 8);
  const qs = Object.keys(query || {}).sort().map(k => enc(k) + '=' + enc(query[k])).join('&');
  if (qs) u.search = qs;
  const payload = body && body.length > CHUNK ? await shaBig(body) : sha(body || '');
  const headers = { host: u.host, 'x-amz-content-sha256': payload, 'x-amz-date': amzDate, ...(extra || {}) };
  const signed = Object.keys(headers).sort();
  const canon = [method, u.pathname, qs, ...signed.map(h => `${h}:${headers[h]}`), '', signed.join(';'), payload].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canon)].join('\n');
  const kSig = hmac(hmac(hmac(hmac('AWS4' + c.secretAccessKey, day), region), 's3'), 'aws4_request');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${hmac(kSig, sts).toString('hex')}`;
  delete headers.host;
  const r = pace && method === 'PUT' && body && body.length > 512 << 10 ? await pacedPut(u, headers, body)
    : await fetch(u, { method, headers, body: body || undefined, signal: AbortSignal.timeout(Math.round(ms || 120e3)) });
  if (!r.ok && !(method === 'DELETE' && r.status === 404)) throw new Error(`${method} ${r.status} ${(await r.text().catch(() => '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  return r;
}

// Backup uploads are paced so they never fill the home's upload: at full speed a burst of new
// recordings starved the phone's live view and playback, and the doorbell dropped itself to
// 640x360 at 6 frames a second while sending to its own cloud. While someone is watching (live
// view or a recording, `watching()`), backup slows to a quarter of that, never stops.
const UP_KBPS = () => Math.max(300, +(process.env.HOMECAM_CLOUD_UPLOAD_KBPS || 2000));
let watchingUntil = 0;
function watching() { watchingUntil = Date.now() + 30e3; }
function pacedPut(u, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method: 'PUT', headers: { ...headers, 'content-length': body.length } }, res => {
      const parts = []; res.on('data', d => parts.push(d));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: { get: n => res.headers[String(n).toLowerCase()] || null }, text: async () => Buffer.concat(parts).toString() }));
      res.on('error', reject);
    });
    req.setTimeout(90e3, () => req.destroy(new Error('upload stalled')));   // no progress, not total time: a paced clip takes minutes
    req.on('error', reject);
    const SLICE = 64 << 10; let off = 0;
    const next = () => {
      if (req.destroyed) return;
      if (off >= body.length) return req.end();
      const part = body.subarray(off, off + SLICE); off += part.length;
      const rate = UP_KBPS() * 125 * (Date.now() < watchingUntil ? 0.25 : 1);   // bytes a second
      const go = () => setTimeout(next, part.length / rate * 1000);
      if (req.write(part)) go(); else req.once('drain', go);
    };
    next();
  });
}

// A link anyone can open, for one object, until it expires (S3 query-string signature, at most
// 7 days). The bucket stays private: only this signed address reaches this one file.
function presign(objKey, secs) {
  const c = conf(); if (!c) throw new Error('cloud backup not set up');
  const region = c.region || 'auto';
  const u = new URL(c.endpoint.replace(/\/+$/, '') + '/' + encodeURIComponent(c.bucket) + '/' + objKey.split('/').map(encodeURIComponent).join('/'));
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''), day = amzDate.slice(0, 8), scope = `${day}/${region}/s3/aws4_request`;
  const q = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${c.accessKeyId}/${scope}`, 'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.max(60, Math.min(604800, Math.floor(secs)))), 'X-Amz-SignedHeaders': 'host',
    'response-content-type': 'video/mp4', 'response-content-disposition': 'inline' };
  const qs = Object.keys(q).sort().map(k => enc(k) + '=' + enc(q[k])).join('&');
  const canon = ['GET', u.pathname, qs, 'host:' + u.host, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canon)].join('\n');
  const kSig = hmac(hmac(hmac(hmac('AWS4' + c.secretAccessKey, day), region), 's3'), 'aws4_request');
  return `${u.origin}${u.pathname}?${qs}&X-Amz-Signature=${hmac(kSig, sts).toString('hex')}`;
}
// Shared recordings: a plain (viewable) copy under share/ with a random 128-bit name, removed
// when the link expires or when sharing is stopped. Only clips someone chose to share.
async function share(id, file, days, meta) {
  if (!conf()) throw new Error('Set up cloud backup first: shared links are served from it.');
  const size = fs.statSync(file).size;
  if ((usedBytes() + size) / 1e9 > CAP_GB) throw new Error('Cloud backup is full.');
  const objKey = 'share/' + crypto.randomBytes(16).toString('hex') + '.mp4', exp = Date.now() + days * 864e5;
  await s3('PUT', objKey, await fs.promises.readFile(file), 600e3);
  ledger[objKey] = { size, at: Date.now(), cls: 'share', exp, clip: String(id), camera: meta.camera || null, start: meta.start || null, by: meta.by || null };
  saveLedger();
  return { key: objKey, exp, url: presign(objKey, (exp - Date.now()) / 1e3) };
}
function shares() {
  return Object.entries(ledger).filter(([, e]) => e.cls === 'share' && e.exp > Date.now())
    .map(([key, e]) => ({ key, clip: e.clip, camera: e.camera, start: e.start, exp: e.exp, at: e.at, url: presign(key, (e.exp - Date.now()) / 1e3) }))
    .sort((a, b) => b.at - a.at);
}
async function unshare(objKey) {
  const e = ledger[objKey]; if (!e || e.cls !== 'share') return false;
  await s3('DELETE', objKey); delete ledger[objKey]; saveLedger(); return true;
}

// File format: "HCE1" + 12-byte IV + ciphertext + 16-byte GCM tag. The clip id is bound in as
// associated data, so a file can't be swapped for another clip's.
async function encrypt(buf, id) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  c.setAAD(Buffer.from(String(id)));
  const out = [Buffer.from('HCE1'), iv];
  for (let i = 0; i < buf.length; i += CHUNK) { out.push(c.update(buf.subarray(i, i + CHUNK))); await yieldNow(); }
  out.push(c.final(), c.getAuthTag());
  return Buffer.concat(out);
}

// ---- queue ----
let deps = null, busy = false, lastError = null, lastUpload = null, sent = 0, capWarned = false, onCap = null;
const important = r => keeping.tierOf(r) === 'people';
// The external drive holds this recording, whole: same size as the one that was sent.
const onDrive = (id, bytes) => { try { const f = deps && deps.drivePath && deps.drivePath(id); return !!f && fs.statSync(f).size === bytes; } catch { return false; } };
const rules = () => ({ restDays: RECENT_DAYS, peopleDays: KEEP_DAYS, onDrive, driveSetUp: !!(deps && deps.driveSetUp && deps.driveSetUp()) });
// Takes one copy out of the backup. If the service refuses, it stays on the list and is tried again.
async function leave(k, extra) {
  await s3('DELETE', k); const id = keeping.clipOf(k); delete ledger[k];
  if (id && !clipKey(id)) left[id] = { at: Date.now(), ...(extra || {}) };
}

// Big files go up in 16 MB parts (S3 multipart), each paced and retried on its own (4 tries): one
// long upload of a 200 MB recording took 15 minutes and the storage service dropped it ("internal
// connectivity issue") again and again, holding the backup up for hours. A failed upload is
// abandoned on the service so its parts don't take up space.
const PART = 16 << 20, MULTI_OVER = 48 << 20;
async function bigPut(objKey, body) {
  const x = await (await s3('POST', objKey, null, 60e3, { uploads: '' })).text();
  const uploadId = unxml((/<UploadId>([^<]+)<\/UploadId>/.exec(x) || [])[1] || '');
  if (!uploadId) throw new Error('multipart upload did not start');
  const tags = [];
  try {
    for (let n = 1, off = 0; off < body.length; n++, off += PART) {
      const part = body.subarray(off, off + PART);
      for (let tryNo = 1; ; tryNo++) {
        try { const r = await s3('PUT', objKey, part, Math.max(120e3, part.length / 150), { partNumber: String(n), uploadId }, true); tags.push(`<Part><PartNumber>${n}</PartNumber><ETag>${r.headers.get('etag')}</ETag></Part>`); break; }
        catch (e) { if (tryNo >= 4) throw e; await new Promise(r => setTimeout(r, tryNo * 15e3)); }
      }
    }
    await s3('POST', objKey, Buffer.from(`<CompleteMultipartUpload>${tags.join('')}</CompleteMultipartUpload>`), 120e3, { uploadId });
  } catch (e) { await s3('DELETE', objKey, null, 60e3, { uploadId }).catch(() => {}); throw e; }
}
// A copy made by the storage service itself (nothing re-sent from home): same encrypted bytes,
// since a clip is encrypted with its id, whatever folder it is in.
async function copyObj(from, to) {
  const c = conf();
  await s3('PUT', to, null, 120e3, null, false, { 'x-amz-copy-source': '/' + encodeURIComponent(c.bucket) + '/' + from.split('/').map(encodeURIComponent).join('/') });
}

async function put(id, r, cls) {
  const objKey = `${cls}/${id}.hce`;
  if (ledger[objKey]) return;
  // A clip that turned out to matter is already up as a 30-day copy: the service copies it to the
  // long-term folder and the 30-day copy goes (each clip was stored twice: 21 GB of 87).
  const rk = `recent/${id}.hce`;
  if (cls !== 'recent' && ledger[rk]) {
    await copyObj(rk, objKey);
    ledger[objKey] = { ...ledger[rk], at: Date.now(), cls };
    if (cls === 'keep') { await s3('DELETE', rk).catch(() => {}); delete ledger[rk]; }
    saveLedger(); sent++; lastUpload = Date.now(); return;
  }
  const file = deps.cachedPath(id); if (!fs.existsSync(file)) return;
  const body = await encrypt(await fs.promises.readFile(file), id);
  if ((usedBytes() + body.length) / 1e9 > CAP_GB) await trim();
  if ((usedBytes() + body.length) / 1e9 > CAP_GB) {
    if (!capWarned) { capWarned = true; if (onCap) onCap(); }
    throw new Error(`cloud backup is at its ${CAP_GB} GB ceiling: new clips are not being sent`);
  }
  // Long recordings run past 150 MB: allow time for the size (at least ~1.2 Mbit/s), not a flat 2 minutes.
  if (body.length > MULTI_OVER) await bigPut(objKey, body);
  else await s3('PUT', objKey, body, Math.round(Math.min(30 * 60e3, Math.max(120e3, body.length / 150))), null, true);
  ledger[objKey] = { size: body.length, at: Date.now(), camera: r.camera, start: r.start, cls };
  saveLedger(); sent++; lastUpload = Date.now();
}

// Removes what has outlived its age (recordings: cloudkeep.js).
async function expire() {
  const now = Date.now();
  const old = keeping.expired(ledger, now, rules());
  for (const k of old) { await leave(k); if (old.length < 50 || !(old.indexOf(k) % 50)) { saveLedger(); saveLeft(); } }
  if (old.length) { saveLedger(); saveLeft(); console.log(new Date().toISOString(), 'cloud: removed', old.length, 'copies past their age (the drive keeps them)'); }
  for (const id of Object.keys(left)) if (now - left[id].at > 400 * 864e5) delete left[id];
  for (const [k, e] of Object.entries(ledger)) {
    if (e.cls === 'share') { if (now < e.exp) continue; }
    else if (e.cls === 'thumb') { const id = k.slice(6, -4); if (ledger['recent/' + id + '.hce'] || ledger['keep/' + id + '.hce'] || ledger['star/' + id + '.hce'] || now - e.at < 864e5) continue; }
    else if (e.cls === 'settings') { if (k === 'settings/latest.hcs' || now - e.at < SETTINGS_DAYS * 864e5) continue; }
    else if (e.cls === 'star') { if (stars.has(k.slice(5, -4))) continue; }   // starred: kept until unstarred
    else continue;
    await s3('DELETE', k); delete ledger[k]; saveLedger();
  }
  if (usedBytes() / 1e9 < CAP_GB * 0.95) capWarned = false;
}

// 30-day copies of clips that also have a long-term copy (stored twice before copies were moved
// instead): removed, at most 300 a pass.
async function dedupe() {
  let n = 0;
  for (const k of Object.keys(ledger)) {
    if (n >= 300) break;
    if (!k.startsWith('recent/') || !ledger['keep/' + k.slice(7)]) continue;
    await s3('DELETE', k).catch(() => {}); delete ledger[k]; n++;
  }
  if (n) { saveLedger(); console.log(new Date().toISOString(), 'cloud: removed', n, 'duplicate 30-day copies'); }
}
// One copy per visit: our own recording goes when the camera maker's covers all of it.
async function oneEach() {
  const c = keeping.covered(ledger, deps.clips(), Date.now(), rules()); let n = 0, gb = 0;
  for (const x of c) {
    if (!x.with.every(k => ledger[k])) continue;
    const size = ledger[x.key].size; await leave(x.key, { twin: x.twin }); n++; gb += size / 1e9;
    for (const k of x.with) if (x.tier === 'vehicle') ledger[k].standsFor = 'vehicle';
    if (n % 50 === 0) { saveLedger(); saveLeft(); }
  }
  if (n) { saveLedger(); saveLeft(); console.log(new Date().toISOString(), 'cloud: removed', n, 'second copies of a visit,', gb.toFixed(1), 'GB'); }
}
// Near the ceiling (over 90%), room is made down to 85%, oldest and least important first
// (cloudkeep.js), so new recordings are always sent. Kept in status (trimmed) for the self-checks,
// which speak up only when it reaches recordings the backup should still have.
let trimmed = null;
async function trim() {
  const over = usedBytes() - CAP_GB * 0.85e9;
  if (usedBytes() / 1e9 < CAP_GB * 0.9) return;
  const go = keeping.toTrim(ledger, Date.now(), over, rules()), t = { n: 0, at: Date.now(), newest: {}, onDrive: rules().driveSetUp };
  for (const x of go) {
    if (!ledger[x.key]) continue;
    await leave(x.key); t.n++; t.newest[x.tier] = Math.max(t.newest[x.tier] || 0, x.start);
    if (t.n % 50 === 0) { saveLedger(); saveLeft(); }
  }
  if (t.n) { saveLedger(); saveLeft(); trimmed = t; capWarned = false; console.log(new Date().toISOString(), 'cloud: removed', t.n, 'oldest copies to stay under', CAP_GB, 'GB'); }
}

// ---- smaller copies ----
// A day after a recording went out at full size, its copy is replaced with a smaller one (same picture
// size, SMALL_KBPS; the drive keeps the original). H.264, so it plays everywhere. One at a time, low
// priority, and only while nothing is recording or being watched. The new file must be the same length
// and look the same (a picture comparison over 4 seconds from its middle), or the full one stays.
const SMALL_KBPS = +(process.env.HOMECAM_CLOUD_SMALL_KBPS || 1500);
let shrinking = null, shrunk = { n: 0, savedGB: 0, kept: 0 };
const quiet = () => Date.now() >= watchingUntil && deps.idle();
const run = (cmd, args, ms) => new Promise(res => {
  const p = require('child_process').spawn('nice', ['-n', '15', cmd, '-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', d => { err = (err + d).slice(-20000); });
  // a recording or a viewer always comes first: stop, and try this one again later
  const t = setTimeout(() => p.kill('SIGKILL'), ms), w = setInterval(() => { if (!quiet()) p.kill('SIGKILL'); }, 1000);
  const end = r => { clearTimeout(t); clearInterval(w); res(r); };
  p.on('error', e => end({ code: -1, err: e.message })); p.on('close', code => end({ code, err}));
});
const seconds = t => { const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(t); return m ? m[1] * 3600 + m[2] * 60 + +m[3] : 0; };
async function makeSmall(src, out) {
  const ff = await deps.ffmpeg(), secs = seconds((await run(ff, ['-i', src], 30e3)).err);
  if (!secs) return 'length unknown';
  const r = await run(ff, ['-loglevel', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a?', '-c:v', process.env.HOMECAM_LIVE_ENCODER || 'h264_videotoolbox',
    '-b:v', SMALL_KBPS + 'k', '-g', '100', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out], Math.max(120e3, secs * 3000));
  if (r.code !== 0) return 'encoder: ' + r.err.trim().slice(-120);
  const got = seconds((await run(ff, ['-i', out], 30e3)).err);
  if (Math.abs(got - secs) > Math.max(1, secs * 0.01)) return `length ${got}s, not ${secs}s`;
  if (fs.statSync(out).size > fs.statSync(src).size * 0.85) return 'no smaller';
  const at = String(Math.max(0, secs / 2 - 2));
  const q = await run(ff, ['-ss', at, '-t', '4', '-i', out, '-ss', at, '-t', '4', '-i', src, '-lavfi', '[0:v]settb=AVTB,setpts=PTS-STARTPTS[a];[1:v]settb=AVTB,setpts=PTS-STARTPTS[b];[a][b]ssim', '-an', '-f', 'null', '-'], 120e3);
  const like = +((/All:([\d.]+)/.exec(q.err) || [])[1] || 0);
  return like >= 0.95 ? null : 'picture match ' + like;
}
async function shrink() {
  if (shrinking || !deps || !deps.ffmpeg || !deps.idle || override || !conf()) return;
  if (busy || !quiet() || os.loadavg()[0] > os.cpus().length) return;
  const x = keeping.toShrink(ledger, Date.now(), { ...rules(), kbps: SMALL_KBPS * 1.35 }); if (!x) return;
  shrinking = x.id; const out = path.join(DIR, 'cloud-small.mp4');
  try {
    const src = deps.drivePath(x.id), why = await makeSmall(src, out), e = ledger[x.k];
    if (!e) return;
    if (why && !quiet()) return;   // gave way
    if (why) { e.small = -1; shrunk.kept++; saveLedger(); if (why !== 'no smaller') console.log(new Date().toISOString(), 'cloud: full-size copy kept', x.k, why); return; }
    const body = await encrypt(await fs.promises.readFile(out), x.id);
    if (body.length > MULTI_OVER) await bigPut(x.k, body); else await s3('PUT', x.k, body, Math.round(Math.min(30 * 60e3, Math.max(120e3, body.length / 150))), null, true);
    if (ledger[x.k] !== e) { if (!ledger[x.k]) await s3('DELETE', x.k); return; }   // removed meanwhile
    shrunk.n++; shrunk.savedGB += (e.size - body.length) / 1e9; e.src = e.size - 32; e.size = body.length; e.small = Date.now(); saveLedger();
  } catch (err) { console.log(new Date().toISOString(), 'cloud: smaller copy failed', x.k, String(err.message || err).slice(0, 140)); await new Promise(r => setTimeout(r, 60e3)); }
  finally { fs.rmSync(out, { force: true }); shrinking = null; }
}

let lastExpire = 0, stuckSince = null;
const fails = {};   // objKey -> { n, first, next, err }: clips waiting to be tried again
async function pump() {
  if (busy || !deps || override || !conf()) return;
  busy = true;
  try {
    const store = deps.clips();
    // newest first: the clip that matters most is usually the latest
    const ids = Object.keys(store).sort((a, b) => store[b].start - store[a].start);
    const since = Date.now() - RECENT_DAYS * 864e5;
    if (keeping.note(ledger, store)) saveLedger();
    // One clip that fails (a dropped connection, a slow moment, the service's own "internal error")
    // no longer holds up the rest: it is retried later (1, 2, 4, then every 5 minutes) while the others
    // carry on. 30 minutes apart once left one clip unsent for an hour after the service had recovered.
    const tried = new Set();   // every copy this pass still wants
    const one = async (id, r, cls) => {
      const k = `${cls}/${id}.hce`, f = fails[k]; tried.add(k);
      if (f && Date.now() < f.next) return;
      try { await put(id, r, cls); delete fails[k]; }
      catch (e) {
        if (/ceiling|not set up/.test(e.message)) throw e;
        const n = f ? f.n + 1 : 1;
        fails[k] = { n, first: f ? f.first : Date.now(), next: Date.now() + Math.min(5, 2 ** (n - 1)) * 60e3, err: String(e.message || e).slice(0, 160) };
        if (n === 1 || n % 5 === 0) console.log(new Date().toISOString(), 'cloud: send failed', k, `(try ${n})`, String(e.message || e).slice(0, 160));
      }
    };
    for (const id of ids) { const r = store[id]; if (r.start > since && !r.live && !left[id] && !ledger['keep/' + id + '.hce']) await one(id, r, 'recent'); }
    for (const id of ids) { const r = store[id]; if (r.labeled && important(r) && !left[id] && r.start > Date.now() - KEEP_DAYS * 864e5) await one(id, r, 'keep'); }
    // starred: their own folder, so no age rule (the app's or a bucket lifecycle rule) ever removes them
    for (const id of ids) { const r = store[id]; if (!r.live && stars.has(id)) await one(id, r, 'star'); }
    let thumbs = 0;   // at most 40 a pass, so a first backfill never holds up the next clip
    if (deps.thumbPath) for (const id of ids) {   // each backed-up clip's picture, so a restored list has its pictures
      if (thumbs >= 40) break;
      if (ledger['thumb/' + id + '.hce'] || !(ledger['recent/' + id + '.hce'] || ledger['keep/' + id + '.hce'] || ledger['star/' + id + '.hce'])) continue;
      const f = deps.thumbPath(id); if (!fs.existsSync(f)) continue;
      try { const body = await encrypt(await fs.promises.readFile(f), 'thumb:' + id); await s3('PUT', 'thumb/' + id + '.hce', body);
        ledger['thumb/' + id + '.hce'] = { size: body.length, at: Date.now(), cls: 'thumb' }; saveLedger(); thumbs++; } catch { break; }
    }
    if (Date.now() - (state.settingsTry || 0) > 36e5) { state.settingsTry = Date.now(); await backupSettings().catch(e => { state.settingsError = String(e.message || e).slice(0, 160); saveState(); }); }
    // A copy no longer wanted leaves the retry list: the clip is gone from this computer, or its
    // 30-day copy became unnecessary because a permanent (keep) copy went up. Left in, one such entry
    // showed "Offsite backup is failing" for 1.5 days while every recording was safely sent.
    for (const k of Object.keys(fails)) if (!tried.has(k)) delete fails[k];
    if (Date.now() - lastExpire > 36e5) { keeping.note(ledger, store); await expire(); await oneEach(); lastExpire = Date.now(); }
    await dedupe();
    await trim();
    const worst = Object.values(fails).sort((a, b) => a.first - b.first)[0];
    lastError = worst ? worst.err : null; stuckSince = worst ? worst.first : null;
  } catch (e) { lastError = String(e.message || e).slice(0, 200); stuckSince = stuckSince || Date.now(); }
  finally { busy = false; }
}
// Called the moment a clip lands (and again once labelled).
let kickTimer = null;
function kick() { clearTimeout(kickTimer); kickTimer = setTimeout(pump, 500); }

function start(d, capAlert) { deps = d; onCap = capAlert; setTimeout(pump, 10e3); setInterval(pump, 60e3); setInterval(shrink, +(process.env.HOMECAM_CLOUD_SMALL_EVERY_MS || 10e3)); }

// Settings from the app (admins). Values are checked by sending a small test object.
async function configure(c) {
  const clean = {
    endpoint: String(c.endpoint || '').trim(), bucket: String(c.bucket || '').trim(),
    accessKeyId: String(c.accessKeyId || '').trim(), secretAccessKey: String(c.secretAccessKey || '').trim(),
    region: String(c.region || 'auto').trim() || 'auto',
  };
  let u; try { u = new URL(clean.endpoint); } catch { throw new Error('the endpoint should be a web address starting with https://'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname))) throw new Error('the endpoint must start with https://');
  clean.endpoint = u.origin;
  if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(clean.bucket)) throw new Error('that bucket name does not look right');
  if (!clean.accessKeyId || !clean.secretAccessKey) throw new Error('both parts of the access key are needed');
  const prev = (() => { try { return fs.readFileSync(CONF, 'utf8'); } catch { return null; } })();
  writeSecret(CONF, clean);
  try { await s3('PUT', 'check/hello.txt', Buffer.from('ok ' + new Date().toISOString())); await s3('DELETE', 'check/hello.txt'); }
  catch (e) { if (prev) writeSecret(CONF, prev); else fs.rmSync(CONF, { force: true }); throw new Error('the bucket did not accept a test file: ' + e.message); }
  key(); kick();
  return status();
}

function status() {
  // read from the retry list as it is now, not as the last finished pass left it (a pass sending big
  // recordings takes many minutes, and a cleared error used to stay on show, and alert, meanwhile)
  if (busy) { const worst = Object.values(fails).sort((a, b) => a.first - b.first)[0]; if (!worst) { lastError = null; stuckSince = null; } }
  const c = conf();
  return { configured: !!c, bucket: c ? c.bucket : null, host: c ? new URL(c.endpoint).host.replace(/^[^.]+\./, '…') : null,
    objects: Object.keys(ledger).length, usedGB: +(usedBytes() / 1e9).toFixed(2), capGB: CAP_GB, sent,
    lastUpload: lastUpload || Object.values(ledger).reduce((m, e) => Math.max(m, e.at || 0), 0) || null, lastError, stuckSince, trimmed, shrunk: { ...shrunk, savedGB: +shrunk.savedGB.toFixed(2) }, keepDays: { people: KEEP_DAYS, rest: RECENT_DAYS }, retrying: Object.keys(fails).length, failing: Object.entries(fails).slice(0, 10).map(([k, f]) => ({ k, n: f.n, first: f.first, err: f.err })), busy,
    settingsAt: state.settingsAt || null, settingsError: state.settingsError || null, kitSavedAt: state.kitSavedAt || null, restoredAt: state.restoredAt || null };
}
const recoveryKey = () => key().toString('base64');

// True when the cloud already holds every copy of this clip that pump() would ever send (always
// true when no cloud backup is set up). The internal disk may only drop a clip once this holds,
// because uploads read from it.
function backedUp(id, r) {
  if (!conf()) return true;
  if (!r || r.live) return true;
  if (left[id] && !(stars.has(id) && !ledger['star/' + id + '.hce'])) return true;   // taken out on purpose, the drive holds it
  if (r.start > Date.now() - RECENT_DAYS * 864e5 && !ledger['recent/' + id + '.hce'] && !ledger['keep/' + id + '.hce'] && !ledger['star/' + id + '.hce']) return false;
  if (!r.labeled) return false;   // labelling may still mark it important, which adds a long-term copy
  if (important(r) && r.start > Date.now() - KEEP_DAYS * 864e5 && !ledger['keep/' + id + '.hce']) return false;
  if (stars.has(id) && !ledger['star/' + id + '.hce']) return false;
  return true;
}

// ---- reading back ----
const unxml = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
// Every object in the bucket (ListObjectsV2, 1000 at a time).
async function list(prefix) {
  const out = []; let token = null;
  do {
    const q = { 'list-type': '2', 'max-keys': '1000' }; if (prefix) q.prefix = prefix; if (token) q['continuation-token'] = token;
    const xml = await (await s3('GET', '', null, 60e3, q)).text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const g = n => { const x = new RegExp(`<${n}>([\\s\\S]*?)</${n}>`).exec(m[1]); return x ? unxml(x[1]) : ''; };
      out.push({ key: g('Key'), size: +g('Size'), at: Date.parse(g('LastModified')) || Date.now() });
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unxml((/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml) || [])[1] || '') : null;
  } while (token);
  return out;
}
const get = async (objKey, ms) => Buffer.from(await (await s3('GET', objKey, null, ms || 600e3)).arrayBuffer());
async function decrypt(buf, aad) {
  if (buf.subarray(0, 4).toString() !== 'HCE1') throw new Error('not a backup file');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(4, 16));
  d.setAAD(Buffer.from(String(aad))); d.setAuthTag(buf.subarray(buf.length - 16));
  const body = buf.subarray(16, buf.length - 16), out = [];
  for (let i = 0; i < body.length; i += CHUNK) { out.push(d.update(body.subarray(i, i + CHUNK))); await yieldNow(); }
  try { out.push(d.final()); } catch { throw new Error('wrong recovery key, or the file is damaged'); }
  return Buffer.concat(out);
}
const clipKey = id => ledger['star/' + id + '.hce'] ? 'star/' + id + '.hce' : ledger['keep/' + id + '.hce'] ? 'keep/' + id + '.hce' : ledger['recent/' + id + '.hce'] ? 'recent/' + id + '.hce' : null;
const twinOf = id => !clipKey(id) && left[id] && left[id].twin && clipKey(left[id].twin) ? left[id].twin : id;
const hasClip = id => !!(conf() && clipKey(twinOf(id)));
// A clip from the cloud as it arrives, so playback starts before the whole file is here:
// { size, chunks } where chunks yields the opened video; the last step checks the GCM tag and
// throws if the file was altered (the caller then throws away what it wrote).
async function clipStream(id) {
  id = twinOf(id);
  const k = clipKey(id); if (!k || !conf()) return null;
  const r = await s3('GET', k, null, 30 * 60e3);
  const total = +r.headers.get('content-length') || 0; if (total < 33) throw new Error('backup file too small');
  async function* chunks() {
    let head = Buffer.alloc(0), d = null, tail = Buffer.alloc(0);
    for await (const c of r.body) {
      let b = Buffer.from(c);
      if (!d) { head = Buffer.concat([head, b]); if (head.length < 16) continue;
        if (head.subarray(0, 4).toString() !== 'HCE1') throw new Error('not a backup file');
        d = crypto.createDecipheriv('aes-256-gcm', key(), head.subarray(4, 16)); d.setAAD(Buffer.from(String(id))); b = head.subarray(16); }
      tail = Buffer.concat([tail, b]);
      if (tail.length > 16) { const out = d.update(tail.subarray(0, tail.length - 16)); tail = tail.subarray(tail.length - 16); if (out.length) yield out; }
    }
    if (!d || tail.length !== 16) throw new Error('backup file cut short');
    d.setAuthTag(tail);
    try { const last = d.final(); if (last.length) yield last; } catch { throw new Error('backup file failed its check'); }
  }
  return { size: total - 32, chunks: chunks() };
}
// A clip's picture, written to `file` when the cloud has it. Misses are remembered for 10 minutes.
const thumbMiss = new Map();
async function fetchThumb(id, file) {
  const k = 'thumb/' + id + '.hce';
  if (!conf() || !ledger[k] || thumbMiss.get(id) > Date.now()) return false;
  try { const b = await decrypt(await get(k, 60e3), 'thumb:' + id); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + '.tmp', b); fs.renameSync(file + '.tmp', file); return true; }
  catch { thumbMiss.set(id, Date.now() + 10 * 60e3); return false; }
}

// ---- settings ----
function gather() {
  const files = {};
  const add = (rel, abs) => { try { const st = fs.statSync(abs);
    if (st.isDirectory()) { for (const n of fs.readdirSync(abs)) add(rel + '/' + n, path.join(abs, n)); }
    else if (st.isFile() && st.size < 50e6) files[rel] = fs.readFileSync(abs).toString('base64'); } catch {} };
  for (const n of SETTINGS_FILES) add(n, path.join(DIR, n));
  return files;
}
async function backupSettings(force) {
  if (!conf()) return null;
  const files = gather(), hash = sha(JSON.stringify(files));
  if (!force && hash === state.settingsHash && Date.now() - (state.settingsAt || 0) < 7 * 864e5) return null;
  const zip = await new Promise((ok, no) => require('zlib').gzip(Buffer.from(JSON.stringify({ v: 1, at: Date.now(), files })), (e, b) => e ? no(e) : ok(b)));
  const body = await encrypt(zip, 'settings'), d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  for (const k of ['settings/latest.hcs', `settings/${day}.hcs`]) { await s3('PUT', k, body, 300e3, null, true); ledger[k] = { size: body.length, at: Date.now(), cls: 'settings' }; }
  saveLedger();
  Object.assign(state, { settingsHash: hash, settingsAt: Date.now(), settingsError: null }); saveState();
  return { files: Object.keys(files).length, bytes: body.length };
}

// ---- recovery kit ----
// One line for a password manager: the bucket details and the key, base64url JSON after a prefix.
const KIT = 'HCKIT1-';
function kit() {
  const c = conf(); if (!c) throw new Error('cloud backup is not set up');
  return KIT + Buffer.from(JSON.stringify({ e: c.endpoint, b: c.bucket, a: c.accessKeyId, s: c.secretAccessKey, r: c.region || 'auto', k: key().toString('base64') })).toString('base64url');
}
function parseKit(text) {
  const t = String(text || '').replace(/\s+/g, '');
  if (!t.startsWith(KIT)) throw new Error('that is not a recovery kit (it starts with ' + KIT + ')');
  let j; try { j = JSON.parse(Buffer.from(t.slice(KIT.length), 'base64url').toString()); } catch { throw new Error('the recovery kit is cut short or mistyped'); }
  const k = Buffer.from(String(j.k || ''), 'base64');
  if (!j.e || !j.b || !j.a || !j.s || k.length !== 32) throw new Error('the recovery kit is incomplete');
  return { conf: { endpoint: j.e, bucket: j.b, accessKeyId: j.a, secretAccessKey: j.s, region: j.r || 'auto' }, key: k };
}
const markKitSaved = () => { state.kitSavedAt = Date.now(); saveState(); };
// For scripts/cloud-restore.js: work from a kit without touching this computer's files.
const useKit = text => { override = parseKit(text); };

// Restore on a new (or wiped) computer: checks the kit against the bucket, reads the newest
// settings, rebuilds the list of what is in the bucket, and leaves it all in restore-pending/.
// The server then restarts; applyPending(), first thing at start, moves the files into place
// (the files being replaced go to before-restore-<time>/), before anything else reads them.
async function restore(text) {
  const kitv = parseKit(text);
  const mine = conf(), myKey = (() => { try { return Buffer.from(fs.readFileSync(KEYFILE, 'utf8').trim(), 'base64'); } catch { return null; } })();
  if (mine && myKey && !myKey.equals(kitv.key) && Object.keys(ledger).length)
    throw new Error('this computer already backs up with a different key: restoring here would orphan those backups');
  override = kitv;
  try {
    const bundle = await get('settings/latest.hcs', 300e3).catch(e => { throw new Error(/404/.test(e.message) ? 'no settings backup in this bucket yet' : 'could not reach the bucket: ' + e.message); });
    const zip = await decrypt(bundle, 'settings');
    const data = JSON.parse(await new Promise((ok, no) => require('zlib').gunzip(zip, (e, b) => e ? no(e) : ok(b.toString()))));
    const objs = await list('');
    let clips = {}; try { clips = JSON.parse(Buffer.from(data.files['clips.json'] || '', 'base64').toString() || '{}'); } catch {}
    const led = {};
    for (const o of objs) {
      const cls = o.key.split('/')[0];
      if (!['recent', 'keep', 'star', 'thumb', 'settings', 'share'].includes(cls)) continue;
      const e = { size: o.size, at: o.at, cls };
      if (cls === 'share') e.exp = o.at + 7 * 864e5;
      if (cls === 'recent' || cls === 'keep' || cls === 'star') { const r = clips[o.key.slice(cls.length + 1, -4)]; if (r) { e.camera = r.camera; e.start = r.start; } else if (/^\d{16}$/.test(o.key.slice(cls.length + 1, -4))) e.start = +o.key.slice(cls.length + 1, -7); }
      led[o.key] = e;
    }
    fs.rmSync(PENDING, { recursive: true, force: true }); fs.mkdirSync(PENDING, { recursive: true, mode: 0o700 });
    const allowed = rel => SETTINGS_FILES.some(n => rel === n || rel.startsWith(n + '/')) && !rel.split('/').some(p => p === '..' || p === '');
    let n = 0;
    for (const [rel, b64] of Object.entries(data.files || {})) {
      if (!allowed(rel)) continue;
      const dst = path.join(PENDING, 'files', rel); fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, Buffer.from(b64, 'base64'), { mode: 0o600 }); n++;
    }
    writeSecret(path.join(PENDING, 'cloud.json'), kitv.conf);
    writeSecret(path.join(PENDING, 'cloud-key'), kitv.key.toString('base64') + '\n');
    writeSecret(path.join(PENDING, 'cloud-ledger.json'), led);
    const count = c => Object.keys(led).filter(k => k.startsWith(c + '/')).length;
    return { files: n, backedUpAt: data.at, recent: count('recent'), keep: count('keep'), thumbs: count('thumb') };
  } finally { override = null; }
}
let applied = false;
function applyPending() {
  if (applied || !fs.existsSync(path.join(PENDING, 'cloud-key'))) return false;
  applied = true;
  const keep = path.join(DIR, 'before-restore-' + new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
  const place = (src, rel) => {
    const dst = path.join(DIR, rel);
    if (fs.existsSync(dst)) { fs.mkdirSync(path.dirname(path.join(keep, rel)), { recursive: true }); fs.renameSync(dst, path.join(keep, rel)); }
    fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.renameSync(src, dst);
  };
  const walk = (abs, rel) => { for (const n of fs.readdirSync(abs)) { const a = path.join(abs, n), r = rel ? rel + '/' + n : n; fs.statSync(a).isDirectory() ? walk(a, r) : place(a, r); } };
  if (fs.existsSync(path.join(PENDING, 'files'))) walk(path.join(PENDING, 'files'), '');
  for (const n of ['cloud.json', 'cloud-ledger.json', 'cloud-key']) place(path.join(PENDING, n), n);
  fs.rmSync(PENDING, { recursive: true, force: true });
  try { ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch {}
  readLeft();
  Object.assign(state, { restoredAt: Date.now(), kitSavedAt: state.kitSavedAt || Date.now(), settingsHash: null }); saveState();
  console.log(new Date().toISOString(), 'restored from cloud backup; replaced files kept in', path.basename(keep));
  return true;
}

module.exports = { start, kick, watching, status, configure, recoveryKey, encrypt, s3, backedUp, share, shares, unshare,
  list, get, decrypt, clipStream, hasClip, fetchThumb, backupSettings, kit, parseKit, markKitSaved, useKit, restore, applyPending, SETTINGS_FILES };
