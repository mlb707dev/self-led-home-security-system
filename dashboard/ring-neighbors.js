// Ring Neighbors posts, read through Safari on this computer.
//
// Ring has no public feed and sends Neighbors posts by email only as a weekly summary, so the
// neighborhood's own posts are read the way its website reads them: Safari on this computer stays
// signed in to a Ring account (a separate one, made only for this, with the home's area set in
// the Neighbors app), and every 2 minutes this asks that Safari tab for the newest posts. The app
// never sees or stores the Ring password or the browser's sign-in; Safari makes the request with
// its own session. Needs Safari's "Allow JavaScript from Apple Events" (Settings → Developer).
//
// Settings only in ~/homecam/ring-neighbors.json: { "site": "<the Neighbors website, https://…/>",
// "areaId": "<the account's area id>", "hash": "<the website's stored feed query>" } (all three are
// in the website's own feed request).
// Posts in ~/homecam/ring-neighbors-items.json (30 days). Unofficial: if Ring changes its site,
// reading stops and status() says why; the owner gets one notice after 30 minutes of failures.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const CFG = path.join(DIR, 'ring-neighbors.json');
const ITEMS = path.join(DIR, 'ring-neighbors-items.json');
const JSFILE = path.join(DIR, '.ring-neighbors-query.js');
const EVERY = 2 * 60e3, KEEP = 30 * 864e5;

let lastCheck = 0, lastOk = 0, lastError = null, failingSince = 0, warned = false, busy = false, onNew = null, onProblem = null;

const readCfg = () => { try { return JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch { return null; } };
const readItems = () => { try { return JSON.parse(fs.readFileSync(ITEMS, 'utf8')); } catch { return []; } };
function writeItems(list) { const tmp = ITEMS + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 }); fs.renameSync(tmp, ITEMS); }

// Finds the Neighbors tab (opening one if Safari has none), then runs the query inside it.
// A synchronous request, so Safari hands back the answer in the same call.
const SCRIPT = `on run argv
set js to read POSIX file (item 1 of argv) as «class utf8»
set site to item 2 of argv
tell application "Safari"
  set t to missing value
  repeat with w in windows
    repeat with x in tabs of w
      if (URL of x as text) starts with site then set t to x
    end repeat
  end repeat
  if t is missing value then
    make new document with properties {URL:site}
    return "OPENED"
  end if
  return do JavaScript js in t
end tell
end run`;

function queryJs(areaId, hash) {
  const body = JSON.stringify({ operationName: 'getFeedByAlertAreaIdAndInput', variables: { alert_area_id: String(areaId), input: {}, first: 30 },
    extensions: { persistedQuery: { version: 1, sha256Hash: String(hash) } } });
  return `(function(){try{var x=new XMLHttpRequest();x.open('POST','/query',false);x.setRequestHeader('content-type','application/json');x.send(${JSON.stringify(body)});return x.status+'\\n'+x.responseText}catch(e){return 'ERR\\n'+e}})()`;
}

const runSafari = (js, site) => new Promise((resolve, reject) => {
  fs.writeFileSync(JSFILE, js, { mode: 0o600 });
  execFile('osascript', ['-e', SCRIPT, JSFILE, site], { timeout: 45e3, maxBuffer: 8 << 20 }, (e, out, err) => {
    if (e) { const why = String(err || '').replace(/\s+/g, ' ').trim() || (e.killed ? 'Safari did not answer in time' : 'osascript exit ' + e.code);
      return reject(new Error(/-1743|not allowed to send apple events|not authori[sz]ed/i.test(why) ? 'macOS has not allowed the app to control Safari (Privacy & Security → Automation)' : why.slice(-200))); }
    resolve(String(out));
  });
});

// One post from the website's feed, in the shape Around you uses.
function toItem(node, site) {
  const d = node && node.details; if (!d || !node.id) return null;
  const text = String(d.title || d.description || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const pin = (d.location && d.location.pin) || {};
  return { id: String(node.id), text: text.slice(0, 600), category: String(d.category || ''), sub: (d.subcategories || []).filter(s => /^[a-z_]+$/.test(s)).slice(0, 3),
    time: Date.parse(d.date_info && d.date_info.created_at) || null, link: site && String((d.share || {}).url || '').startsWith(site) ? d.share.url : site || null,
    lat: Number.isFinite(+pin.latitude) ? +pin.latitude : null, lon: Number.isFinite(+pin.longitude) ? +pin.longitude : null,
    resolved: !!(node.resolution_info && node.resolution_info.is_resolved), comments: (node.activity || {}).comment_count || 0 };
}
function parse(out, site) {
  const nl = out.indexOf('\n'), code = out.slice(0, nl).trim(), body = out.slice(nl + 1);
  if (code === 'ERR') throw new Error('Safari could not ask Ring: ' + body.slice(0, 120));
  if (code === '401' || code === '403') throw new Error('Safari is signed out of Ring');
  if (code !== '200') throw new Error('Ring answered ' + code);
  const j = JSON.parse(body);
  if (j.errors && j.errors.length) throw new Error('Ring: ' + String(j.errors[0].message || 'error').slice(0, 120));
  const edges = (((j.data || {}).alertAreaById || {}).feed || {}).edges;
  if (!Array.isArray(edges)) throw new Error('Ring changed its feed');
  return edges.map(e => toItem(e && e.node, site)).filter(Boolean);
}

async function check(force) {
  const cfg = readCfg();
  if (!cfg || !cfg.areaId || !cfg.hash || !/^https:\/\/[\w.-]+\/$/.test(cfg.site || '') || busy || (!force && Date.now() - lastCheck < EVERY - 5e3)) return;
  busy = true; lastCheck = Date.now();
  try {
    const out = await runSafari(queryJs(cfg.areaId, cfg.hash), cfg.site);
    if (out.trim() === 'OPENED') throw new Error('opened the Neighbors page in Safari; reading on the next pass');
    const got = parse(out, cfg.site);
    const old = readItems(), known = new Set(old.map(i => i.id));
    const fresh = got.filter(i => !known.has(i.id));
    const byId = new Map(old.map(i => [i.id, i])); for (const i of got) byId.set(i.id, { ...byId.get(i.id), ...i });
    writeItems([...byId.values()].filter(i => (i.time || 0) > Date.now() - KEEP).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 400));
    if (lastError || failingSince) console.log(new Date().toISOString(), 'ring neighbors reading again');
    lastOk = Date.now(); lastError = null; failingSince = 0; warned = false;
    if (fresh.length && onNew) onNew(fresh.length);
  } catch (e) {
    const msg = String(e.message || e).slice(0, 200);
    if (msg !== lastError) console.log(new Date().toISOString(), 'ring neighbors:', msg);
    lastError = msg; failingSince = failingSince || Date.now();
    if (!warned && Date.now() - failingSince > 30 * 60e3 && onProblem) { warned = true; onProblem(msg); }
  } finally { busy = false; try { fs.rmSync(JSFILE, { force: true }); } catch {} }
}

const CAT = { safety: 'Safety', crime: 'Crime', lostpets: 'Lost & found pets', unexpected: 'Unexpected activity', community: 'Community', fire: 'Fire' };
function items() {
  return readItems().filter(i => (i.time || 0) > Date.now() - 7 * 864e5).map(i => ({
    kind: 'neighbors', tag: 'Ring', source: 'Ring Neighbors', title: i.text.length > 160 ? i.text.slice(0, 157).trim() + '…' : i.text,
    detail: [CAT[i.category] || i.category, i.resolved ? 'resolved' : '', i.comments ? `${i.comments} comment${i.comments > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · '),
    link: i.link, time: i.time, lat: i.lat, lon: i.lon, ringCategory: i.category, ringSub: Array.isArray(i.sub) ? i.sub : [],
    // the neighbor filed it under Safety or Crime: it belongs in the safety feed even without a crime word
    topic: ['safety', 'crime'].includes(i.category) ? 'Crime' : i.category === 'lostpets' ? 'Pets' : undefined,
    quiet: i.resolved || undefined }));
}

const status = () => ({ configured: !!((readCfg() || {}).areaId && (readCfg() || {}).site), lastCheck: lastCheck || null, lastOk: lastOk || null, lastError, failingSince: failingSince || null, found: readItems().length });

function start(cb, problem) { onNew = cb || null; onProblem = problem || null; setTimeout(() => check(true), 25e3); setInterval(() => check(), EVERY); }

module.exports = { start, check, status, items, parse, toItem };
