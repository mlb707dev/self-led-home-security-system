// Local test bench for "a tapped alert opens its recording". Serves the real dashboard page and
// service worker with made-up cameras, events and alerts (no camera hub, no personal data), so the
// tap paths can be replayed in a browser: node scripts/tap-harness.js [port], then open
// http://localhost:<port>/?scenario=<name>. The page reports where it ended up to /result, which
// /results returns. Scenarios set up the phone side (the worker's note, a pending server tap, an
// unseen alert, which must only be offered as a bar on the dashboard) the way an iPhone leaves them.
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', 'dashboard');
const PORT = +process.argv[2] || 8099;
const now = Date.now(), min = 60e3;
// One wired camera with a finished recording 15 minutes ago, one still recording, one battery camera.
const ev = (camera, clip, ago, dur, labels) => ({ camera, type: 'motion', start: now - ago * min, end: dur ? now - ago * min + dur * 1000 : null, labels: labels || {}, clip, thumb: false });
const EVENTS = [
  ev('Porch', '7000000000000000001', 15, 96, { person: 0.83 }),
  ev('Porch', '7000000000000000002', 40, 60, { vehicle: 0.8 }),
  ev('Garden', '7000000000000000003', 9, 70, { person: 0.9 }),
  { camera: 'Drive', type: 'motion', start: now - 0.5 * min, end: null, labels: {}, clip: null },
];
const ALERTS = [
  { id: 'a1f0a1f0a1', at: now - 14.5 * min, kind: 'person', title: '👤 Person at Porch', body: 'Now · tap to watch live', camera: 'Porch', clip: '1796000000000001', url: '/#/cam/Porch', sent: 2, to: ['Tester'] },   // own-copy clip id the list doesn't show (the maker's copy is listed)
  { id: 'b2b0b2b0b2', at: now - 9 * min, kind: 'person', title: '👤 Person at Garden', body: 'Now', camera: 'Garden', clip: '7000000000000000003', url: '/#/cam/Garden', sent: 1, to: ['Tester'] },
  { id: 'd4d0d4d0d4', at: now - 60 * min, kind: 'system', title: '🩺 Weekly health: 1 thing got worse', body: 'Garden battery using 6% a day, was 3%.', camera: null, link: 'health', url: '/', sent: 1, to: ['Tester'] },   // the weekly summary: opens System health
  { id: 'c3c0c3c0c3', at: now - 0.4 * min, kind: 'motion', title: '🏃 Motion at Drive', body: 'Tap to see', camera: 'Drive', clip: null, url: '/#/cam/Drive', sent: 1, to: ['Tester'] },
  { id: 'e5e0e5e0e5', at: now - 30 * min, kind: 'system', title: '🔋 Garden battery draining fast: 8% in a day', body: 'Now 70%.', camera: 'Garden', clip: null, url: '/', sent: 1, to: ['Tester'], info: { state: 'low', battery: 70 } },   // must open Garden's page without live
  { id: 'f6f0f6f0f6', at: now - 180 * min, kind: 'person', title: '👤 Person at Drive', body: 'Now', camera: 'Drive', clip: null, url: '/#/cam/Drive', sent: 1, to: ['Tester'] },   // old, no recording near it: no live
];
const DEVICES = [
  { id: '1', name: 'Porch', online: true, battery: null, model: 'Test cam' },
  { id: '2', name: 'Garden', online: true, battery: 80, model: 'Test cam' },
  { id: '3', name: 'Drive', online: true, battery: null, model: 'Test cam' },
];
let tapped = null, results = [], opened = {};
function FAKE_WEEKS() {
  const clips = {}, alerts = [], H = 36e5, D = 864e5; let i = 0;
  for (let d = 0; d < 14; d++) for (const cam of ['Porch', 'Garden']) for (let k = 0; k < 6; k++) {
    const t = now - d * D - k * 3 * H, late = d < 7 ? 1.5 : 1; clips['m' + i] = { camera: cam, start: t, dur: 40e3 };
    if (!(cam === 'Garden' && d < 7 && k === 0)) clips['o' + i] = { camera: cam, start: t + late * 1e3 * (cam === 'Garden' ? 2 : 1), dur: 40e3, own: true };
    alerts.push({ id: 'x' + i, at: t + (d < 7 ? 2600 : 2200), camera: cam, kind: 'person' }); i++;
  }
  const battery = { Garden: Array.from({ length: 14 * 24 }, (_, h) => [now - (14 * 24 - h) * H, 100 - Math.floor(h / 24) * (h >= 7 * 24 ? 6 : 3)]) };
  return { clips, alerts, battery, live: [{ at: now - H, camera: 'Porch', ms: 9500 }], streams: [], outages: [], open: [], now };
}
const scen = {};   // scenario -> server side setup
// The link a notification carries: plain, or (fast=1) with kind, time and camera as the home computer now sends.
const linkFor = (id, fast) => { const a = ALERTS.find(x => x.id === id); return '/#/alert/' + id + (fast && a && a.camera ? `/${a.kind}/${a.at}/${encodeURIComponent(a.camera)}` : ''); };
let slowUntil = 0, unseenId = null;
scen.slow = () => { slowUntil = Date.now() + 14e3; };                     // the home computer does not answer /api/alerts for 14 s
scen.dead = () => { slowUntil = Date.now() + 10 * 60e3; };                // ... nor for 10 min: must say so, never show the dashboard
scen.justnow = () => { unseenId = 'e5e0e5e0e5'; ALERTS.find(a => a.id === unseenId).at = Date.now() - 15e3; };   // iPhone lost the tap 15 s after the alert: must open
scen.serverTap = () => { tapped = { url: '/#/alert/a1f0a1f0a1', at: Date.now() }; };
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
// Watches the page: every hash change, view and open player, reported every 300 ms for 12 s.
const PROBE = `<script>(function(){
  const q = new URLSearchParams(location.search), sc = q.get('scenario') || 'none', log = [], t0 = Date.now();
  Object.defineProperty(navigator, 'standalone', { get: () => true });
  const rec = (k, v) => log.push([Date.now() - t0, k, v]);
  addEventListener('hashchange', e => rec('hash', location.hash));
  addEventListener('error', e => rec('error', String(e.message)));
  addEventListener('unhandledrejection', e => rec('reject', String(e.reason && e.reason.message || e.reason)));
  const rs = history.replaceState.bind(history); history.replaceState = (a, b, u) => { rec('replace', String(u)); return rs(a, b, u); };
  const txt = sel => { const e = document.querySelector(sel); return e ? e.textContent.trim().slice(0, 80) : null; };
  const done = () => fetch('/result', { method: 'POST', body: JSON.stringify({ sc, log, end: { hash: location.hash, camPage: txt('.camhead h3'), player: txt('#vtitle'), card: txt('#alertcard'), section: txt('h2.sec'), liveBtn: txt('#golive'), bar: txt('#inalert.show'), cover: txt('#opening'), live: typeof S !== 'undefined' ? !!S.liveOn : null } }) });
  setTimeout(done, +(q.get('wait') || 12000));
})();</script>`;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  if (p === '/' || p === '/index.html') {
    const sc = u.searchParams.get('scenario'); if (scen[sc]) scen[sc]();
    let h = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    h = h.replace('<script>', PROBE + '<script>');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(h);
  }
  // The worker's note, as a tap leaves it, then the app starts.
  if (p === '/setnote') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<script>caches.open('hc-open').then(c => c.put('/pending-open', new Response(JSON.stringify({ url: location.origin + ${JSON.stringify(linkFor(u.searchParams.get('id') || 'a1f0a1f0a1', u.searchParams.get('fast')))}, at: Date.now() })))).then(() => location.replace('/?scenario=' + (new URLSearchParams(location.search).get('then') || 'note') + '&wait=' + (new URLSearchParams(location.search).get('wait') || 12000)));</script>`); }
  if (p === '/sw.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(ROOT, 'sw.js'))); }
  if (p.startsWith('/icon') || p === '/apple-touch-icon.png') { const f = path.join(ROOT, 'icons', path.basename(p)); if (fs.existsSync(f)) { res.writeHead(200); return res.end(fs.readFileSync(f)); } }
  // HARNESS_EVENTS=<file>: a saved /api/events answer, to see a real list exactly as a phone draws it
  if (p === '/api/events' && process.env.HARNESS_EVENTS) return json(res, 200, { ...JSON.parse(fs.readFileSync(process.env.HARNESS_EVENTS, 'utf8')), now: Date.now() });
  if (p === '/api/events') return json(res, 200, { now: Date.now(), cameras: [], events: EVENTS, total: EVENTS.length, links: {}, starred: [] });
  if (p === '/api/devices') return json(res, 200, { linked: true, v: 'test', devices: DEVICES });
  if (p === '/api/me') return json(res, 200, { name: 'Tester', role: 'admin' });
  if (p === '/api/prefs') return json(res, 200, { columns: 2, hidden: [], order: [], showActivity: true });
  if (p === '/api/alerts' && Date.now() < slowUntil) return;   // never answered, like a phone still reconnecting
  if (p === '/api/alerts') { const id = u.searchParams.get('id'); return json(res, 200, { now: Date.now(), alerts: id ? ALERTS.filter(a => a.id === id) : ALERTS }); }
  if (p === '/api/alerts/unseen') { const a = unseenId ? ALERTS.find(x => x.id === unseenId) : ALERTS.find(x => !opened[x.id]); return json(res, 200, { alert: a || null, age: a ? Date.now() - a.at : null }); }
  if (p === '/api/alerts/opened') { let b = ''; req.on('data', c => b += c); return req.on('end', () => { try { opened[JSON.parse(b).id] = 1; } catch {} json(res, 200, { ok: true }); }); }
  if (p === '/api/tapped') { if (req.method === 'POST') return json(res, 200, { ok: true }); const t = tapped; tapped = null; return json(res, 200, t || {}); }
  if (p === '/result') { let b = ''; req.on('data', c => b += c); return req.on('end', () => { try { results.push(JSON.parse(b)); } catch {} json(res, 200, { ok: true }); }); }
  if (p === '/results') return json(res, 200, results);
  if (p === '/reset') { results = []; opened = {}; tapped = null; slowUntil = 0; unseenId = null; return json(res, 200, { ok: true }); }
  if (p === '/api/around') return json(res, 200, { items: [], feeds: [], located: true, links: [] });
  // System health with the real weekly scorecard over made-up numbers (two weeks of Porch/Garden)
  if (p === '/api/outages') return json(res, 200, { now: Date.now(), outages: [{ title: '🌐 Internet is down at home', start: now - 30 * 36e5, end: now - 29.5 * 36e5, key: 'net' }] });
  if (p === '/api/scorecard') return json(res, 200, require(path.join(ROOT, 'scorecard.js')).build(FAKE_WEEKS()));
  if (p.startsWith('/api/')) return json(res, 200, {});
  res.writeHead(404); res.end();
}).listen(PORT, () => console.log('tap harness on http://localhost:' + PORT));
