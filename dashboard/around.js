// "Around you": local alerts and news in the app, from open sources only.
//  - Weather and emergency alerts from the US National Weather Service (api.weather.gov).
//  - Local safety news, optional and off by default, kept only when a story names a street inside
//    the household's drawn area (or one of its own local words).
//  - Official police, fire and city alerts for the home's town from the public Nixle alert wire
//    (local.nixle.com), which many US police departments post to.
//  - Any RSS/Atom feeds the household adds (city, police department, school district, local paper).
//  - Alert texts forwarded from a phone (for example local police/city text alerts), sent in by an
//    iPhone Shortcut automation to /api/around/inbox. Kept 14 days in ~/homecam/around-inbox.json.
//  - Links to the neighborhood apps the household uses. A link can name the app's own address
//    (e.g. name://) so the button opens the installed app, already signed in, falling back to the
//    website.
//  - Nextdoor and Ring Neighbors posts from their emails, read from a mailbox (see around-mail.js).
// The home's location lives only in ~/homecam/around.json on the home computer, rounded to about 1 km.
// Fetched by the home computer, so phones never contact these sites. The feed is rebuilt every
// minute; each source is asked no more often than its own interval (weather 1 min, others 5 min).
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam');
const FILE = path.join(DIR, 'around.json');
const INBOX = path.join(DIR, 'around-inbox.json');
const mail = require('./around-mail');   // Nextdoor / Ring Neighbors emails (see around-mail.js)
const ringNb = require('./ring-neighbors');   // Ring Neighbors posts, read through Safari (see ring-neighbors.js)
const HIST = path.join(DIR, 'around-history.json');
const PLACES = path.join(DIR, 'around-places.json');   // towns and street names inside the area, from OpenStreetMap   // every post ever seen, kept a year
const UA = 'self-led-home-security-dashboard (personal home use)';
const TTL = 60e3;
const SRC_TTL = { weather: 60e3, news: 5 * 60e3, nixle: 5 * 60e3, feed: 5 * 60e3, chp: 60e3, quakes: 5 * 60e3, fires: 10 * 60e3 };
const srcCache = new Map();   // source key -> { at, items }: a source that fails keeps its last good posts
async function source(key, ttl, fn) {
  const c = srcCache.get(key);
  if (c && Date.now() - c.at < ttl) return c.items;
  try { const items = await fn(); srcCache.set(key, { at: Date.now(), items }); return items; }
  catch (e) { if (c) return c.items; throw e; }
}
let cache = { at: 0, data: null }, pending = null, gen = 0;   // gen: bumped on every change, so an older fetch never overwrites it

function readCfg() {
  const D = { weather: true, news: false, nixle: true, chp: true, quakes: true, fires: true, neighbors: true, nearby: true, feeds: [], links: [] };
  try { return { ...D, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch { return D; }
}
const okUrl = u => { try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; } };
// An app link such as name:// (never a web, script or file address).
const okApp = u => typeof u === 'string' && /^[a-z][a-z0-9+.-]{1,30}:\/\/[\w\-./?=&%]*$/i.test(u) && !/^(https?|javascript|data|file|blob|about):/i.test(u) ? u : null;
const round2 = v => Math.round(+v * 100) / 100;
// Only very local posts: news must name a street inside the drawn area or a local word (checked
// where it is fetched); police/city posts must name the town or one of the household's
// own local words (a neighborhood, a street, a park), kept only in around.json on this computer.
// Weather alerts are for the home's own spot, and the household's own feeds and texts are kept as they are.
const STATES = { AL:'Alabama', AK:'Alaska', AZ:'Arizona', AR:'Arkansas', CA:'California', CO:'Colorado', CT:'Connecticut', DE:'Delaware', FL:'Florida', GA:'Georgia', HI:'Hawaii', ID:'Idaho', IL:'Illinois', IN:'Indiana', IA:'Iowa', KS:'Kansas', KY:'Kentucky', LA:'Louisiana', ME:'Maine', MD:'Maryland', MA:'Massachusetts', MI:'Michigan', MN:'Minnesota', MS:'Mississippi', MO:'Missouri', MT:'Montana', NE:'Nebraska', NV:'Nevada', NH:'New Hampshire', NJ:'New Jersey', NM:'New Mexico', NY:'New York', NC:'North Carolina', ND:'North Dakota', OH:'Ohio', OK:'Oklahoma', OR:'Oregon', PA:'Pennsylvania', RI:'Rhode Island', SC:'South Carolina', SD:'South Dakota', TN:'Tennessee', TX:'Texas', UT:'Utah', VT:'Vermont', VA:'Virginia', WA:'Washington', WV:'West Virginia', WI:'Wisconsin', WY:'Wyoming', DC:'District of Columbia' };
// What a post is about, shown as its topic tag. News keeps only the safety topics (not Community).
const TOPICS = [
  ['Missing', /\b(missing (child|person|teen|girl|boy|woman|man|senior|juvenile|adult)|at-risk missing|amber alert|silver alert|located safe)\b/i],
  ['Fire', /\b(fire|fires|wildfire|blaze|arson|burned|burning|smoke)\b/i],
  ['Traffic', /\b(crash\w*|collision|wrong[- ]way|motorcyclist|pedestrian|road clos\w*|lane clos\w*|sig ?alert|rollover|overturned)\b/i],
  ['Hazard', /\b(gas leak|spill|hazmat|boil[- ]water|evacuat\w*|shelter[- ]in[- ]place|lockdown|explosion|downed (power )?lines?)\b/i],
  ['Crime', null],   // the safety words (see SAFETY), pets aside
  ['Flood & weather', /\b(flood\w*|king tides?|sandbag\w*|storms?|high winds?|heat wave|extreme heat|freeze|tornado|power outages?|outages?|atmospheric river|weather)\b/i],
];
// News and Nextdoor / Ring posts show only when they are about crime or suspicious activity (no
// lost pets or everyday posts). Police, city and CHP posts all stay (missing people, collisions…)
// except pet and everyday ones. Severe weather, wildfire and quake warnings, texts and the
// household's own feeds stay.
const crimeOnly = i => ['news', 'neighbors'].includes(i.kind) ? (i.topic || topicOf(i)) === 'Crime'
  : i.kind === 'official' && i.tag !== 'Fire' && i.tag !== 'Quake' ? !['Pets', 'Community'].includes(topicOf(i)) : true;
function topicOf(i) {
  if (i.kind === 'alert') return 'Flood & weather';
  const t = `${i.title || ''} ${i.detail || ''}`;
  // in news, "fraud" alone is mostly politics (election claims), not a danger nearby
  const crimeText = i.kind === 'news' ? t.replace(/\bfraud\w*/gi, '') : t;
  for (const [name, re] of TOPICS) if (re ? re.test(t) : (!PET.test(t) || VIOLENT.test(t)) && SAFETY.test(crimeText)) return name;
  return PET.test(t) ? 'Pets' : 'Community';
}
const townWord = place => String(place || '').replace(/\s+(city|town|village|township|borough)$/i, '').trim();
function localTerms(cfg) {
  const t = [townWord(cfg.place), ...(Array.isArray(cfg.localTerms) ? cfg.localTerms : [])].map(x => String(x || '').trim()).filter(x => x.length > 2);
  return [...new Set(t.map(x => x.toLowerCase()))];
}
const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// With a drawn area, local means inside it: a post must be placed inside the area (CHP), name a
// street inside it or one of the household's own local words (near), or be danger that reaches the
// home itself (a close wildfire, a strong quake; severe weather is for the home's own spot).
// Town-wide posts are left out, except police and city posts of the town and the towns the area
// reaches into: those show (named town) but stay quiet unless they name a street inside the area.
// The household's own feeds, texts and neighborhood-app posts stay.
const isPolice = i => i.kind === 'official' && i.km == null && i.source !== 'CHP' && i.tag !== 'Fire' && i.tag !== 'Quake';
function isLocal(i, terms, strict) {
  if (['alert', 'text', 'neighbors', 'feed'].includes(i.kind) || i.near) return true;
  if (strict && !isPolice(i)) return i.source === 'CHP' || ((i.tag === 'Fire' || i.tag === 'Quake') && !i.quiet);
  if (i.km != null) return true;   // already chosen by distance
  if (!['news', 'official'].includes(i.kind) || !terms.length) return true;
  const t = `${i.title} ${i.detail || ''} ${i.kind === 'official' ? i.source || '' : ''}`;
  return terms.some(w => new RegExp('(^|[^\\p{L}])' + esc(w) + '($|[^\\p{L}])', 'iu').test(t));
}

async function get(url, accept) {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: accept || '*/*' }, signal: AbortSignal.timeout(12000), redirect: 'follow' });
  if (!r.ok) throw new Error(new URL(url).hostname + ' ' + r.status);
  const len = +r.headers.get('content-length') || 0;
  if (len > 3e6) throw new Error('feed too large');
  return r;
}

async function setConfig(input) {
  const cur = readCfg();
  const cfg = {
    weather: input.weather !== false,
    news: input.news === true,   // off unless asked for: news sites are rarely about your street
    nixle: input.nixle !== false,
    chp: input.chp !== false,
    quakes: input.quakes !== false,
    fires: input.fires !== false,
    neighbors: input.neighbors !== false,
    nearby: input.nearby !== false,
    feeds: (Array.isArray(input.feeds) ? input.feeds : cur.feeds).slice(0, 10)
      .map(f => ({ name: String(f && f.name || '').replace(/[^\p{L}\p{N} .,'&()-]/gu, '').trim().slice(0, 40), url: okUrl(f && f.url) }))
      .filter(f => f.url).map(f => ({ ...f, name: f.name || new URL(f.url).hostname })),
    links: (Array.isArray(input.links) ? input.links : cur.links || []).slice(0, 6)
      .map(f => ({ name: String(f && f.name || '').replace(/[^\p{L}\p{N} .,'&()-]/gu, '').trim().slice(0, 30), url: okUrl(f && f.url),
        // the app's own link (opens the installed app, already signed in); kept from before when not resent
        app: okApp(f && f.app) || ((cur.links || []).find(x => x.url === okUrl(f && f.url)) || {}).app || undefined }))
      .filter(f => f.url && f.name),
    lat: cur.lat, lon: cur.lon, place: cur.place, state: cur.state,
    area: input.clearArea ? undefined : validArea(input.area, cur.lat, cur.lon) || cur.area,
    localTerms: (Array.isArray(input.localTerms) ? input.localTerms : cur.localTerms || []).slice(0, 20)
      .map(x => String(x || '').replace(/[^\p{L}\p{N} .'&-]/gu, '').trim().slice(0, 40)).filter(x => x.length > 2),
  };
  if (input.lat != null && input.lon != null) {
    const lat = round2(input.lat), lon = round2(input.lon);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new Error('bad location');
    cfg.lat = lat; cfg.lon = lon; cfg.place = null; cfg.state = null;
    try {   // town name for the news search (US only; elsewhere news needs a feed added by hand)
      const p = await (await get(`https://api.weather.gov/points/${lat},${lon}`, 'application/geo+json')).json();
      const rl = p.properties && p.properties.relativeLocation && p.properties.relativeLocation.properties;
      if (rl) { cfg.place = String(rl.city || '').slice(0, 60); cfg.state = String(rl.state || '').slice(0, 20); }
    } catch {}
  }
  if (input.clearLocation) { delete cfg.lat; delete cfg.lon; delete cfg.place; delete cfg.state; }
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(cfg, null, 1), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
  cache = { at: 0, data: null }; srcCache.clear(); gen++;
  return publicCfg(cfg);
}
const publicCfg = c => ({ located: c.lat != null, place: c.place || null, state: c.state || null, weather: c.weather, news: c.news, nixle: c.nixle !== false, chp: c.chp !== false, quakes: c.quakes !== false, fires: c.fires !== false, area: !!validArea(c.area, c.lat, c.lon), nearby: c.nearby !== false, nearbyTowns: (readPlaces(c) || {}).towns || [], neighbors: c.neighbors !== false, localTerms: c.localTerms || [], town: townWord(c.place) || null, feeds: c.feeds, links: (c.links || []).map(l => ({ ...l, app: okApp(l.app) || undefined })), texts: readInbox().length });

// ---- forwarded alert texts ----
function readInbox() { try { return JSON.parse(fs.readFileSync(INBOX, 'utf8')); } catch { return []; } }
function addText(text, from, by) {
  text = String(text || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, 1500);
  if (!text) throw new Error('empty message');
  from = String(from || '').replace(/[^\p{L}\p{N} +()-]/gu, '').trim().slice(0, 30);
  const cutoff = Date.now() - 14 * 864e5;
  const list = readInbox().filter(m => m.time > cutoff);
  if (list.some(m => m.text === text && Date.now() - m.time < 6 * 3600e3)) return { duplicate: true };   // same text from two phones
  list.unshift({ text, from, time: Date.now(), by: String(by || '').slice(0, 40) });
  fs.writeFileSync(INBOX + '.tmp', JSON.stringify(list.slice(0, 100)), { mode: 0o600 });
  fs.renameSync(INBOX + '.tmp', INBOX);
  cache = { at: 0, data: null }; gen++;
  return { saved: true };
}
function textItems() {
  return readInbox().map(m => {
    const url = (m.text.match(/https?:\/\/[^\s<>"')]+/) || [])[0];
    const lines = m.text.split(/\n+/);
    return { kind: 'text', title: lines[0].slice(0, 200), detail: lines.slice(1).join(' ').slice(0, 300) || (lines[0].length > 200 ? lines[0].slice(200, 500) : ''),
      link: okUrl(url) || null, source: m.from ? 'Text from ' + m.from : 'Text alert', time: m.time };
  });
}

// Minimal RSS / Atom reader: titles, links, dates. No HTML from feeds is ever shown.
const strip = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/\s+/g, ' ').trim();
function parseFeed(xml, source, kind) {
  const out = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks.slice(0, 40)) {
    const tag = t => { const m = new RegExp(`<${t}[^>]*>([\\s\\S]*?)<\\/${t}>`, 'i').exec(b); return m ? m[1] : ''; };
    let link = strip(tag('link'));
    if (!link) { const m = /<link[^>]*href="([^"]+)"/i.exec(b); link = m ? m[1].replace(/&amp;/g, '&') : ''; }
    const t = Date.parse(strip(tag('pubDate') || tag('published') || tag('updated') || tag('dc:date')));
    let title = strip(tag('title')); const src = strip(tag('source'));
    if (src && title.endsWith(' - ' + src)) title = title.slice(0, -(src.length + 3));
    if (/\bobituar(y|ies)\b|\bobits?\b|celebration of life/i.test(title)) continue;   // not safety news
    if (title && okUrl(link)) out.push({ kind, title: title.slice(0, 200), link: okUrl(link), source: src || source, time: isNaN(t) ? null : t });
  }
  return out;
}

// Public Nixle alert wire for a town: each post has the agency, a relative time ("3 hours ago",
// "5 months, 2 weeks ago"), its headline and a nixle.us link with the full alert.
const UNIT = { minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 };
function parseNixle(html) {
  const out = [];
  for (const b of (html.match(/<li id="pub_\d+"[^>]*>[\s\S]*?<\/li>/g) || []).slice(0, 30)) {
    const agency = strip((/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(b) || [])[1]);
    const when = strip((/<p class="time">([\s\S]*?)<\/p>/.exec(b) || [])[1]);
    const body = (/<p>([\s\S]*?)<\/p>/.exec(b) || [])[1] || '';
    const link = okUrl(((/href="(https:\/\/nixle\.us\/[\w]+)"/.exec(body) || /href="(https:\/\/nixle\.us\/[\w]+)"/.exec(b)) || [])[1]);
    const title = strip(body.replace(/<a[^>]*>More[\s\S]*?<\/a>/i, ''));
    const level = strip((/class="priority (\w+)"/.exec(b) || [])[1]);
    let ago = 0; for (const m of when.matchAll(/(\d+)\s+(minute|hour|day|week|month|year)s?/g)) ago += +m[1] * UNIT[m[2]];
    if (!title || !link || !ago && !/just now|second/i.test(when)) continue;
    out.push({ kind: 'official', title: title.slice(0, 200), link, source: agency || 'Local agency', level, time: Date.now() - ago });
  }
  return out;
}

// Distance in km between two points (close enough for a few dozen km).
function dist(a, b, c, d) { const r = Math.PI / 180, x = (d - b) * r * Math.cos((a + c) / 2 * r), y = (c - a) * r; return Math.hypot(x, y) * 6371; }
const CHP_KM = 4, QUAKE_KM = 60, FIRE_KM = 40;
// The household's own neighborhood shape (optional, around.json "area": [[lat, lon], ...], e.g. the
// same area drawn in their neighborhood app). When set, nearby incidents must fall inside it
// instead of within CHP_KM of home. Kept only on the home computer.
function inside(poly, lat, lon) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ay, ax] = poly[i], [by, bx] = poly[j];
    if ((ay > lat) !== (by > lat) && lon < (bx - ax) * (lat - ay) / (by - ay) + ax) hit = !hit;
  }
  return hit;
}
// 3 to 30 points, each within 15 km of home (a typo can't turn the whole region into "nearby").
function validArea(a, lat, lon) {
  if (!Array.isArray(a) || a.length < 3 || a.length > 30 || lat == null) return null;
  const pts = a.map(p => Array.isArray(p) ? [Math.round(+p[0] * 1e4) / 1e4, Math.round(+p[1] * 1e4) / 1e4] : null);
  return pts.every(p => p && isFinite(p[0]) && isFinite(p[1]) && dist(lat, lon, p[0], p[1]) <= 15) ? pts : null;
}
// CHP's statewide incident feed (media.chp.ca.gov/sa_xml/sa.xml): every open call with a
// position. Kept: collisions, hit-and-runs, fires, wrong-way drivers, pursuits, shots and police
// activity within a few km of the home's area. Debris, breakdowns and assists are left out.
const CHP_KEEP = /collision|hit and run|hit & run|fire|wrong way|pursuit|shot|shooting|police|sig ?alert|pedestrian|\bped\b|dui|reckless|road closure|hard closure|felony|evacuat/i;
const CHP_BUZZ = /hit and run|hit & run|fire|wrong way|pursuit|shot|shooting|felony|evacuat/i;
function laTime(s) {   // "Dec  7 2026  7:31PM", California time
  const m = /([A-Za-z]{3})\s+(\d+)\s+(\d{4})\s+(\d+):(\d+)\s*([AP]M)/.exec(s || ''); if (!m) return null;
  const mon = 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3; let h = +m[4] % 12 + (m[6] === 'PM' ? 12 : 0);
  const guess = Date.UTC(+m[3], mon, +m[2], h, +m[5]);
  const off = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'shortOffset' }).formatToParts(new Date(guess)).find(p => p.type === 'timeZoneName').value;
  const o = /GMT([+-]\d+)/.exec(off); return guess - (o ? +o[1] : -8) * 36e5;
}
function parseChp(xml, lat, lon, maxKm, area) {
  const g = (x, t) => ((new RegExp('<' + t + '>"?([^<"]*)"?</' + t + '>')).exec(x) || [])[1] || '';
  const out = [], seen = new Set();
  for (const m of xml.matchAll(/<Log ID\s*=\s*"([^"]+)">([\s\S]*?)<\/Log>/g)) {
    const x = m[2], ll = g(x, 'LATLON').split(':');
    if (ll.length !== 2 || !+ll[0]) continue;
    const km = dist(lat, lon, ll[0] / 1e6, -ll[1] / 1e6);
    if ((area ? !inside(area, ll[0] / 1e6, -ll[1] / 1e6) : km > maxKm) || seen.has(m[1])) continue;
    const type = g(x, 'LogType').replace(/^\d+[A-Z]?-/, '').replace(/\bTrfc\b/g, 'Traffic').replace(/\bInj\b/g, 'Injury').replace(/\bUnkn\b/g, 'Unknown').trim();
    if (!CHP_KEEP.test(type)) continue;
    seen.add(m[1]);
    const where = [g(x, 'Location'), g(x, 'LocationDesc')].filter(Boolean).join(' ').slice(0, 100);
    out.push({ kind: 'official', tag: 'Police', title: `${type}${where ? ' · ' + where : ''}`.slice(0, 200), detail: `${area ? 'In your neighborhood area · ' : ''}${km < 1 ? 'under 1' : 'about ' + Math.round(km)} km from home · reported to CHP`.replace(/^u/, 'U').replace(/^a/, 'A'),
      source: 'CHP', link: 'https://cad.chp.ca.gov/', time: laTime(g(x, 'LogTime')), km: Math.round(km * 10) / 10, level: 'advisory', quiet: !CHP_BUZZ.test(type) });
  }
  return out;
}

async function build() {
  const cfg = readCfg(), items = [], errors = [];
  const jobs = [];
  if (cfg.lat != null && cfg.weather) jobs.push(source('weather', SRC_TTL.weather, async () => {
    const j = await (await get(`https://api.weather.gov/alerts/active?point=${cfg.lat},${cfg.lon}`, 'application/geo+json')).json();
    const out = [];
    for (const f of (j.features || []).slice(0, 20)) {
      const p = f.properties || {};
      if (!/^(severe|extreme)$/i.test(p.severity || '')) continue;   // warnings only; everyday advisories are noise
      out.push({ kind: 'alert', title: String(p.headline || p.event || 'Weather alert').slice(0, 200), detail: (d => d.length > 140 ? d.slice(0, 140).replace(/[;,]?\s*\S*$/, '') + '…' : d)(String(p.areaDesc || '')),
        severity: p.severity || '', link: okUrl(p['@id'] || f.id) || 'https://alerts.weather.gov/', source: 'National Weather Service',
        time: Date.parse(p.sent || p.effective) || null, until: Date.parse(p.ends || p.expires) || null });
    }
    return out;
  }).then(x => items.push(...x)).catch(e => errors.push('alerts: ' + e.message)));
  if (cfg.place && cfg.news) jobs.push(source('news', SRC_TTL.news, async () => {
    // safety stories from the last two weeks about the town, and the other towns the drawn area
    // covers; only stories naming one of them (or a local word) are kept, and only safety topics
    const towns = [...new Set([cfg.place, ...(((readPlaces(cfg) || {}).towns) || [])].filter(Boolean))].slice(0, 4);
    const state = STATES[String(cfg.state || '').toUpperCase()] || cfg.state || '';
    const q = `(${towns.map(t => '"' + t + '"').join(' OR ')}) ${state} (police OR crime OR shooting OR stabbing OR robbery OR burglary OR theft OR arrested OR suspect OR crash OR collision OR fire OR missing OR flood OR evacuation OR killed) when:14d`;
    const xml = await (await get('https://news.google.com/rss/search?hl=en-US&gl=US&ceid=US:en&q=' + encodeURIComponent(q), 'application/rss+xml')).text();
    // only stories naming a street inside the drawn area (or one of the household's own local
    // words, never just the town): a town-wide story is not about this neighborhood
    const where = nearMatcher(cfg), out = [];
    for (const i of parseFeed(xml, 'Local news', 'news').slice(0, 40)) {
      const w = where(`${i.title} ${i.detail || ''}`);
      if (w) out.push({ ...i, detail: `Names ${w}, inside your area`, near: true });
    }
    return out;
  }).then(x => items.push(...x)).catch(e => errors.push('news: ' + e.message)));
  if (cfg.place && cfg.state && cfg.nixle !== false && /^[A-Za-z]{2}$/.test(cfg.state)) jobs.push(source('nixle', SRC_TTL.nixle, async () => {
    const slug = cfg.place.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const html = await (await get(`https://local.nixle.com/city/${cfg.state.toLowerCase()}/${slug}/`, 'text/html')).text();
    return parseNixle(html.slice(0, 3e6));
  }).then(x => items.push(...x)).catch(e => errors.push('police and city alerts: ' + e.message)));
  const here = cfg.lat != null;
  // police posts from neighboring towns the area reaches into: all shown; only those naming a street
  // inside the area can buzz (the rest are quiet, so they reach only phones set to All)
  if (cfg.nearby !== false && cfg.nixle !== false && cfg.state && validArea(cfg.area, cfg.lat, cfg.lon)) jobs.push(source('nearby', SRC_TTL.nixle, async () => {
    const p = places(cfg); if (!p) return [];
    const re = streetPattern(p.streets), out = [];
    if (!re) return out;
    for (const town of p.towns.filter(t => townWord(t).toLowerCase() !== townWord(cfg.place).toLowerCase()).slice(0, 3)) {
      const slug = town.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      let html = ''; try { html = await (await get(`https://local.nixle.com/city/${cfg.state.toLowerCase()}/${slug}/`, 'text/html')).text(); } catch { continue; }
      for (const i of parseNixle(html.slice(0, 3e6))) { const m = `${i.title} ${i.detail || ''}`.match(re);
        out.push(m ? { ...i, detail: `${town} · names ${m[0]}, inside your area`, near: true } : { ...i, quiet: true }); }
    }
    return out;
  }).then(x => items.push(...x)).catch(e => errors.push('neighboring towns: ' + e.message)));
  if (here && cfg.chp !== false && /^ca$/i.test(cfg.state || '')) jobs.push(source('chp', SRC_TTL.chp, async () => {
    const xml = await (await get('https://media.chp.ca.gov/sa_xml/sa.xml', 'application/xml, text/xml')).text();
    return parseChp(xml.slice(0, 5e6), cfg.lat, cfg.lon, CHP_KM, validArea(cfg.area, cfg.lat, cfg.lon));
  }).then(x => items.push(...x)).catch(e => errors.push('CHP incidents: ' + e.message)));
  if (here && cfg.quakes !== false) jobs.push(source('quakes', SRC_TTL.quakes, async () => {
    const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    const j = await (await get(`https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${cfg.lat}&longitude=${cfg.lon}&maxradiuskm=${QUAKE_KM}&minmagnitude=3&starttime=${since}`, 'application/geo+json')).json();
    return (j.features || []).slice(0, 20).map(f => { const p = f.properties || {}, c = (f.geometry || {}).coordinates || [];
      const km = c.length ? Math.round(dist(cfg.lat, cfg.lon, c[1], c[0])) : null;
      return { kind: 'official', tag: 'Quake', title: `Earthquake M${(+p.mag).toFixed(1)}${p.place ? ' · ' + String(p.place).slice(0, 100) : ''}`, detail: km != null ? `About ${km} km from your area` : '',
        source: 'USGS', link: okUrl(p.url) || 'https://earthquake.usgs.gov/', time: p.time || null, km, level: p.mag >= 4.5 && km < 40 ? 'alert' : 'advisory', quiet: !(p.mag >= 4.5 && km < 40) }; });
  }).then(x => items.push(...x)).catch(e => errors.push('earthquakes: ' + e.message)));
  if (here && cfg.fires !== false && /^ca$/i.test(cfg.state || '')) jobs.push(source('fires', SRC_TTL.fires, async () => {
    const list = await (await get('https://www.fire.ca.gov/umbraco/api/IncidentApi/List?inactive=false', 'application/json')).json();
    const out = [];
    for (const f of Array.isArray(list) ? list : []) {
      if (!isFinite(f.Latitude) || !isFinite(f.Longitude)) continue;
      const km = Math.round(dist(cfg.lat, cfg.lon, +f.Latitude, +f.Longitude));
      if (km > FIRE_KM) continue;
      out.push({ kind: 'official', tag: 'Fire', title: `Wildfire: ${String(f.Name || 'Fire').slice(0, 80)}${f.AcresBurned ? ` · ${f.AcresBurned} acres` : ''}${f.PercentContained != null ? ` · ${f.PercentContained}% contained` : ''}`,
        detail: `About ${km} km from your area${f.Location ? ' · ' + String(f.Location).slice(0, 80) : ''}`, source: 'CAL FIRE', link: okUrl(f.Url) || 'https://www.fire.ca.gov/incidents',
        time: Date.parse(f.Updated || f.Started) || null, km, level: km <= 15 ? 'alert' : 'advisory', quiet: km > 15 });
    }
    return out;
  }).then(x => items.push(...x)).catch(e => errors.push('wildfires: ' + e.message)));
  for (const f of cfg.feeds) jobs.push(source('feed|' + f.url, SRC_TTL.feed, async () => {
    const xml = await (await get(f.url, 'application/rss+xml, application/atom+xml, application/xml, text/xml')).text();
    return parseFeed(xml.slice(0, 3e6), f.name, 'feed').slice(0, 15);
  }).then(x => items.push(...x)).catch(e => errors.push(f.name + ': ' + e.message)));
  await Promise.all(jobs);
  items.push(...textItems());
  if (cfg.neighbors !== false) items.push(...mail.items());
  // Ring Neighbors posts carry their map pin: distance from home, and with a drawn area, posts
  // outside it still show but never buzz phones
  if (cfg.neighbors !== false) for (const i of ringNb.items()) {
    if (i.lat != null && cfg.lat != null) {
      i.detail = `${i.detail ? i.detail + ' · ' : ''}${(dist(cfg.lat, cfg.lon, i.lat, i.lon) / 1.609).toFixed(1)} mi away`;
      const a = validArea(cfg.area, cfg.lat, cfg.lon);
      // gunfire and violent crime still buzz up to SERIOUS_MI outside the drawn area
      i.serious = serious(i) || undefined;
      if (a && !inside(a, i.lat, i.lon)) { if (i.serious && dist(cfg.lat, cfg.lon, i.lat, i.lon) <= SERIOUS_MI * 1.609) i.detail += ' · outside your area'; else i.quiet = true; }
    }
    delete i.lat; delete i.lon; items.push(i);
  }
  // police posts count as inside the area when they name a street in it; with an area drawn, the
  // others still show but never buzz phones set to Key
  const where = nearMatcher(cfg), strict = !!validArea(cfg.area, cfg.lat, cfg.lon);
  for (const i of items) if (isPolice(i) && !i.near) {
    const w = where(`${i.title} ${i.detail || ''}`); if (w) { i.near = true; i.detail = `${i.detail ? i.detail + ' · ' : ''}names ${w}, inside your area`; } else if (strict) i.quiet = true; }
  // Newest first, like a social feed, and only very local. Latest is the past week for every
  // source (weather warnings while active); older posts are in All history for a year.
  const weekAgo = Date.now() - 7 * 864e5;
  const seen = new Set(), terms = [...new Set([...localTerms(cfg), ...(((readPlaces(cfg) || {}).towns) || []).map(t => townWord(t).toLowerCase())])];
  for (const i of items) i.topic = i.topic || topicOf(i);
  const list = items.filter(i => isLocal(i, terms, strict) && crimeOnly(i) && (i.kind === 'alert' || !i.time || i.time > weekAgo) && !seen.has(i.title.toLowerCase()) && seen.add(i.title.toLowerCase()))
    .sort((a, b) => (b.time || 0) - (a.time || 0))
    .slice(0, 80);
  try { remember(list); } catch (e) { errors.push('history: ' + e.message); }
  // Latest also keeps the past week's posts that have since dropped off their source (a CHP call
  // closes within the hour), so the feed reads like a timeline, not only what is open right now.
  const cur = new Set(list.map(i => i.title.toLowerCase()));
  const past = history().filter(h => h.kind !== 'alert' && h.kind !== 'text' && (h.time || h.seen) > weekAgo && !cur.has(h.title.toLowerCase()))
    .map(h => ({ ...h, topic: h.topic || topicOf(h), past: true })).filter(crimeOnly);
  const all = list.concat(past).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 80);
  return { ...publicCfg(cfg), items: all, errors, updated: Date.now() };
}

async function feed(force) {
  if (!force && cache.data && Date.now() - cache.at < TTL) return cache.data;
  if (pending && pending.gen === gen) return pending;
  const g = gen;
  const p = build().then(d => { if (g === gen) cache = { at: Date.now(), data: d }; return d; }).finally(() => { if (pending === p) pending = null; });
  p.gen = g; pending = p;
  return p;
}

// ---- history: every post the feed has shown, kept a year, whether or not anyone was alerted ----
let hist = null;
const hkey = i => (i.kind + '|' + i.title).toLowerCase();
function readHist() { if (!hist) { try { hist = JSON.parse(fs.readFileSync(HIST, 'utf8')); } catch { hist = []; } } return hist; }
function saveHist() { fs.writeFileSync(HIST + '.tmp', JSON.stringify(hist), { mode: 0o600 }); fs.renameSync(HIST + '.tmp', HIST); }
// Add new posts (with why it would alert, if it would). Returns how many were new.
function remember(items) {
  const h = readHist(), have = new Set(h.map(hkey)), now = Date.now();
  let added = 0;
  for (const i of items) {
    if (have.has(hkey(i))) continue;
    have.add(hkey(i));
    const why = alertWhy(i);
    h.push({ kind: i.kind, title: i.title, detail: i.detail || undefined, source: i.source || undefined, link: i.link || undefined,
      level: i.level || undefined, tag: i.tag || undefined, topic: i.topic || undefined, km: i.km != null ? i.km : undefined, near: i.near || undefined, quiet: i.quiet || undefined, time: i.time || now, seen: now, safety: why || undefined });
    added++;
  }
  if (!added) return 0;
  const cutoff = now - 365 * 864e5;
  hist = h.filter(x => x.seen > cutoff).sort((a, b) => b.time - a.time).slice(0, 8000);
  saveHist();
  return added;
}
function markAlerted(i) { const h = readHist(), k = hkey(i), x = h.find(y => hkey(y) === k); if (x && !x.alerted) { x.alerted = Date.now(); saveHist(); } }
// Same rules as the feed: only very local, and nothing from a source that is now switched off
// (posts saved while news was on stay in the file, but stop showing once news is off).
const history = () => { const c = readCfg(), terms = [...new Set([...localTerms(c), ...(((readPlaces(c) || {}).towns) || []).map(t => townWord(t).toLowerCase())])], off = { news: !c.news, alert: c.weather === false, official: c.nixle === false, neighbors: c.neighbors === false };
  const strict = !!validArea(c.area, c.lat, c.lon);
  return readHist().filter(i => !off[i.kind] && !(i.kind === 'news' && !i.near) && isLocal(i, terms, strict) && crimeOnly(i)).map(i => ({ ...i, topic: i.source === "Ring Neighbors" && i.topic ? i.topic : topicOf(i) })); };   // town-wide news saved earlier stays hidden

// Which local posts are worth a phone alert: crime, suspicious activity and danger, any hour.
// Pet posts (lost / found / missing animals) never alert, unless an animal attacked someone.
const SAFETY = /\b(burglar\w*|robber\w*|robbed|break[- ]?ins?|broke in(to)?|breaking in(to)?|forced entry|attempted entry|pried|tried (to )?(open\w*|get in)|tried opening|checking (car|door|handle)s?|checking (for )?unlock\w*|unlocked cars?|car doors?|peeking|peeping( tom)?|peered|look(ing|ed) (in|into) (cars?|windows?|vehicles?)|(go|goes|going|went|gone) through (our |my |the |their |people'?s |a )?(cars?|mail|mailbox\w*|vehicles?|packages?)|rummag\w*|pounding on|banging on|hit by (a )?(car|truck|vehicle|driver)|drove off|fled|catalytic|suspicious|prowl\w*|trespass\w*|casing|lurking|stalk\w*|porch pirates?|package (theft|thie\w+|stolen)|mail (theft|thie\w+|stolen)|mailbox\w* (broken|pried|opened|stolen)|stole|stolen|thefts?|thie(f|ves)|steal\w*|car break\w*|smash(ed)? and grab|vandal\w*|graffiti|assault\w*|attack\w*|shooting|shots? fired|gunfire|gunshots?|guns?|armed|weapons?|knife|stabb\w*|carjack\w*|kidnap\w*|abduct\w*|home invasion|intruders?|arrest\w*|wanted|police (activity|chase|pursuit)|pursuit|scam\w*|fraud\w*|arson|hit[- ]and[- ]run|dui|drunk driv\w*|reckless|fire|wildfire|evacuat\w*|shelter in place|lockdown|gas leak|explosion|amber alert|missing (child|person|teen|girl|boy|woman|man)|danger\w*|emergency|called 911|call(ed)? 911|call(ed)? (the )?police|police (were|was) called)\b/i;
const PET = /\b(lost|found|missing|have you seen)\b[^.!?]{0,40}\b(dogs?|cats?|pupp(y|ies)|kittens?|pets?|parrot|bird|tortoise|rabbit|bunny)\b|\b(dogs?|cats?|pupp(y|ies)|kittens?|pets?)\b[^.!?]{0,40}\b(lost|found|missing|loose|ran away|escaped|reunited)\b/i;
const VIOLENT = /\b(attack\w*|bit|bitten|maul\w*)\b/i;
// Why a post would buzz phones, or null: severe weather, an urgent police/city alert, or a report
// of crime or danger. Posts marked quiet (road collisions, small quakes, far fires) never buzz.
function alertWhy(i) {
  if (i.quiet) return null;
  return i.kind === 'alert' ? 'weather' : i.kind === 'official' && i.level === 'alert' ? 'official' : safety(i) || i.serious || null;
}
// Violent crime and gunfire: words in the post, or Ring's own gunshots/explosions category
const SERIOUS = /\b(gun\w*|shots?( were)? fired|shooting|shooter|shot (at|up|dead)|stabb\w*|knife|armed|carjack\w*|home invasion|kidnap\w*|murder\w*|homicide|assault\w*)\b/i;
const SERIOUS_MI = 5;
function serious(i) {
  const m = `${i.title || ''}`.match(SERIOUS);
  return m ? m[0].toLowerCase() : (i.ringSub || []).includes('gunshotsexplosions') ? 'gunshots' : null;
}
function safety(i) {
  const t = `${i.title || ''} ${i.detail || ''}`;
  if (PET.test(t) && !VIOLENT.test(t)) return null;
  const m = t.match(SAFETY);
  return m ? m[0].toLowerCase() : null;
}

// ---- the area's towns and streets (OpenStreetMap, asked once per shape by the home computer) ----
// Police posts from a neighboring town that the area reaches into are kept only when they name a
// street inside the area: "Police: shots fired on Oak St" when Oak St is inside it.
function readPlaces(c) {
  try { const p = JSON.parse(fs.readFileSync(PLACES, 'utf8')); return p.key === JSON.stringify(validArea(c.area, c.lat, c.lon)) ? p : null; } catch { return null; }
}
let placesBusy = null, placesFailAt = 0;
// public OpenStreetMap query servers, tried in turn (the main one is often at capacity)
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
async function overpass(q) {
  let last;
  for (const u of OVERPASS) {
    try {
      const r = await fetch(u, { method: 'POST', body: 'data=' + encodeURIComponent(q),
        headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error('map lookup ' + r.status);
      const j = await r.json(); if (Array.isArray(j.elements)) return j.elements;
      throw new Error('map lookup gave no answer');
    } catch (e) { last = e; }
  }
  throw last;
}
// Never makes the feed wait: answers from the saved file, otherwise starts the lookup in the
// background (two small requests; the free map service can take a minute) and answers null.
function places(c) {
  const area = validArea(c.area, c.lat, c.lon); if (!area) return null;
  const have = readPlaces(c); if (have) return have;
  if (placesBusy || Date.now() - placesFailAt < 30 * 60e3) return null;
  placesBusy = (async () => {
    const poly = area.map(p => p[0] + ' ' + p[1]).join(' ');
    const t = await overpass(`[out:json][timeout:90];(${[...area, [c.lat, c.lon]].map(p => `is_in(${p[0]},${p[1]});`).join('')});area._["boundary"="administrative"]["admin_level"="8"];out tags;`);
    const w = await overpass(`[out:json][timeout:90];way["highway"]["name"](poly:"${poly}");out tags;`);
    const towns = [...new Set(t.map(e => String((e.tags || {}).name || '')).filter(Boolean))].slice(0, 5);
    const streets = [...new Set(w.map(e => String((e.tags || {}).name || '')).filter(n => n.length > 3))].slice(0, 800);
    const p = { key: JSON.stringify(area), towns, streets, at: Date.now() };
    fs.writeFileSync(PLACES + '.tmp', JSON.stringify(p), { mode: 0o600 }); fs.renameSync(PLACES + '.tmp', PLACES);
    srcCache.delete("nearby"); gen++; feed(true).catch(() => {});
  })().catch(e => { placesFailAt = Date.now(); console.error(new Date().toISOString(), 'area map lookup:', e.message); })
    .finally(() => { placesBusy = null; });
  return null;
}
// One pattern for every street in the area, matching the ways posts write them ("Oak Street",
// "Oak St", "E Tabor Ave", "East Tabor Avenue"). A name with no street word needs two words.
const SUFFIX = { street: 'st', avenue: 'ave', boulevard: 'blvd', road: 'rd', drive: 'dr', lane: 'ln', court: 'ct', way: 'way', place: 'pl', circle: 'cir',
  parkway: 'pkwy', highway: 'hwy', terrace: 'ter', trail: 'trl', loop: 'loop', square: 'sq' };
const DIRS = { north: 'n', south: 's', east: 'e', west: 'w' };
// Finds where a post is, by name: a street inside the drawn area, or one of the household's own
// local words (never just the town). Returns the name found, or null.
function nearMatcher(cfg) {
  const pl = validArea(cfg.area, cfg.lat, cfg.lon) ? places(cfg) : null, re = pl ? streetPattern(pl.streets) : null;
  const own = (Array.isArray(cfg.localTerms) ? cfg.localTerms : []).map(x => String(x || '').trim()).filter(x => x.length > 2);
  const ownRe = own.length ? new RegExp('(^|[^\\p{L}])(' + own.map(esc).join('|') + ')($|[^\\p{L}])', 'iu') : null;
  return t => { const m = (re && t.match(re)) || null, o = !m && ownRe && t.match(ownRe); return m ? m[0].trim() : o ? o[2].trim() : null; };
}
function streetPattern(streets) {
  const alts = new Set();
  for (const n of streets) {
    let w = n.trim().split(/\s+/); if (DIRS[w[0].toLowerCase()] || /^[nsew]\.?$/i.test(w[0])) w = w.slice(1);
    const last = w[w.length - 1].toLowerCase().replace(/\.$/, ''), full = Object.keys(SUFFIX).find(k => k === last || SUFFIX[k] === last);
    const base = (full ? w.slice(0, -1) : w).join(' ');
    if (!base || (!full && w.length < 2) || base.length < 3) continue;
    alts.add(esc(base).replace(/ /g, '\\s+') + (full ? '\\s+(' + full + '|' + SUFFIX[full] + ')\\.?' : ''));
  }
  return alts.size ? new RegExp('\\b(' + [...alts].join('|') + ')\\b', 'i') : null;
}
// The home spot (rounded) and the neighborhood shape, for the area editor (admins only).
const areaInfo = () => { const c = readCfg(); return { lat: c.lat != null ? c.lat : null, lon: c.lon != null ? c.lon : null, area: validArea(c.area, c.lat, c.lon) }; };
module.exports = { topicOf, inside, validArea, areaInfo, dist, streetPattern, feed, setConfig, addText, config: () => publicCfg(readCfg()), parseFeed, parseNixle, parseChp, safety, alertWhy, history, markAlerted };
