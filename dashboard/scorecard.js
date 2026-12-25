// Weekly scorecard: this week against last week, for the System health screen and one weekly push.
// Pure numbers from files the app already keeps; server.js passes them in (no camera or network work here).
//  - alerts: seconds from the start of the motion (the maker's own clip) to the phone alert
//  - delay: seconds after the maker's clip started that recording here began, per camera
//  - missed: the maker recorded motion and this computer has no recording of it, per camera
//  - drain: battery points used per day (drops only; charging is not subtracted), per camera
//  - streams: live views that dropped or never showed a picture, and live views slower than 8 s
//  - outages: problems the watchdog noticed; uptime counts the app, the camera hub and the computer
//  - people: every person the maker's own recording caught must be in a recording here, on that
//    camera and on the cameras linked to it ("Also record"); peopleMissed() lists the ones that are not
const CAM_KINDS = ['doorbell', 'person', 'animal', 'vehicle', 'motion'];
const SYSTEM_DOWN = ['offline', 'dash', 'hub'];   // nothing watched or recorded while one of these was open
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p90 = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };
const r1 = v => v == null ? null : Math.round(v * 10) / 10;

// overlapping intervals merged, then summed, clipped to [a, b)
function covered(list, a, b) {
  const iv = list.map(([s, e]) => [Math.max(a, s), Math.min(b, e)]).filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0]);
  let total = 0, cs = null, ce = null;
  for (const [s, e] of iv) { if (cs == null || s > ce) { if (cs != null) total += ce - cs; cs = s; ce = e; } else ce = Math.max(ce, e); }
  return cs == null ? total : total + ce - cs;
}

// People the maker's recording caught that this computer has no recording of. The labeler keeps
// per-picture detections for every clip (r.dets, pictures evenly spread over the clip). A person
// counts as caught if any picture with them falls inside a recording here of that camera (3 s
// either side), and for each linked camera, if one of its recordings here overlaps 10 s before to
// 30 s after (a battery camera takes several seconds to wake). The first 5 s are not judged: the
// maker's clip can start before this computer hears of the motion.
// d: { clips, also(name) -> linked camera names, recordOff(name) }
function peopleMissed(d, a, b) {
  const all = Object.entries(d.clips || {}), out = [];
  const own = all.map(([, r]) => r).filter(r => r && r.own && !r.liveView && r.start > a - 20 * 60e3 && r.start < b + 20 * 60e3);
  const off = n => !!(d.recordOff && d.recordOff(n));
  let seen = 0;
  for (const [id, r] of all) {
    if (!r || r.own || r.live || /on_demand/.test(r.kind || '') || r.start < a || r.start >= b || off(r.camera)) continue;
    if (!(r.labels || {}).person || !Array.isArray(r.dets) || !r.dets.length) continue;
    const n = r.dets.length, dur = r.dur || 30e3;
    const min = (d.min && d.min(r.camera)) || 0.5;
    const times = r.dets.map((f, i) => (f || []).some(x => x[0] === 'p' && x[1] >= min) ? r.start + i * dur / n : null).filter(t => t != null && t >= r.start + 5e3);
    if (!times.length) continue;
    seen++;
    const cams = [r.camera, ...((d.also && d.also(r.camera)) || []).filter(c => c !== r.camera && !off(c))];
    for (const cam of cams) {
      const mine = own.filter(o => o.camera === cam);
      const ok = cam === r.camera
        ? times.some(t => mine.some(o => t >= o.start - 3e3 && t <= o.start + (o.dur || 0) + 3e3))
        : times.some(t => mine.some(o => o.start < t + 30e3 && o.start + (o.dur || 0) > t - 10e3));
      if (!ok) out.push({ clip: id, camera: r.camera, missing: cam, linked: cam !== r.camera, at: Math.round(times[0]) });
    }
  }
  return { seen, missed: out };
}

// Linked cameras against what really happened: every visit this computer recorded whose video (its own
// or the maker's) shows a person, or a vehicle that pulled up and stayed, must also have a recording on
// each linked camera, and so must every linked camera the recorder asked to record (r.asked). Judged from the finished videos, so it finds what the live check overlooked.
// d: { clips, also(name), recordOff(name), person(clip), parked(clip) } -> { camera: { of, missed: [{ at, missing: [], why }] } }
function linksMissed(d, a, b) {
  const all = Object.values(d.clips || {}).filter(r => r && !r.live && !r.liveView && r.start > a - 20 * 60e3 && r.start < b + 20 * 60e3), out = {};
  const off = n => !!(d.recordOff && d.recordOff(n)), end = r => r.start + (r.dur || 0);
  const own = all.filter(r => r.own), maker = all.filter(r => !r.own && !/on_demand/.test(r.kind || ''));
  for (const r of own) {
    if (r.kind === 'on_demand_link' || r.start < a || r.start >= b) continue;
    const also = ((d.also && d.also(r.camera)) || []).filter(n => n !== r.camera && !off(n)); if (!also.length) continue;
    const seen = [r, ...maker.filter(m => m.camera === r.camera && m.start < end(r) && end(m) > r.start)];
    const why = seen.some(c => d.person(c)) ? 'person' : seen.some(c => d.parked(c)) ? 'vehicle stopped' : null, told = r.asked || []; if (!why && !told.length) continue;
    const c = out[r.camera] = out[r.camera] || { of: 0, missed: [] }; c.of++;
    const missing = also.filter(n => (why || told.includes(n)) && !own.some(o => o.camera === n && o.start < end(r) + 30e3 && end(o) > r.start - 10e3));
    if (missing.length) c.missed.push({ at: r.start, missing, why: why || 'motion' });
  }
  return out;
}

function week(d, a, b) {
  const clips = Object.values(d.clips || {}).filter(r => r && r.start >= a - 10 * 60e3 && r.start < b + 10 * 60e3 && !r.live && !r.liveView && !/on_demand/.test(r.kind || ''));
  const recorded = n => !(d.recordOff && d.recordOff(n));
  const maker = clips.filter(r => !r.own && r.start >= a && r.start < b && recorded(r.camera)), own = clips.filter(r => r.own);
  const C = {}, cam = n => C[n] = C[n] || { name: n, ring: 0, caught: 0, behind: [], alert: [], drain: null, level: null, drops: 0, nostart: 0, slow: 0, lives: 0, down: 0, downMs: 0 };
  for (const r of maker) {
    const c = cam(r.camera);
    const o = own.filter(x => x.camera === r.camera && x.start < r.start + (r.dur || 0) + 5e3 && x.start + (x.dur || 0) > r.start - 5e3).sort((p, q) => p.start - q.start)[0];
    // a missed one with nothing in it (wind, light, rain; labelled here) is not a gap and not counted
    // (a fault here is still alerted daily by the watchdog's unrec| check, empty or not)
    if (!o && r.labeled && !Object.keys(r.labels || {}).length) continue;
    c.ring++;
    if (o) { c.caught++; const lag = (o.start - r.start) / 1e3; if (lag > -60 && lag < 300) c.behind.push(Math.max(0, lag)); }
  }
  const allMaker = clips.filter(r => !r.own);
  let alertsFrom = Infinity;
  for (const x of d.alerts || []) {
    if (x.at < alertsFrom) alertsFrom = x.at;
    if (!x.camera || x.at < a || x.at >= b || !CAM_KINDS.includes(x.kind)) continue;
    let best = null; for (const r of allMaker) if (r.camera === x.camera && r.start <= x.at + 30e3 && r.start >= x.at - 5 * 60e3 && (!best || Math.abs(x.at - r.start) < Math.abs(x.at - best.start))) best = r;
    if (best) cam(x.camera).alert.push(Math.max(0, (x.at - best.start) / 1e3));
  }
  // battery: points dropped between hourly readings, per day of readings in the window
  for (const [n, L] of Object.entries(d.battery || {})) {
    const s = (L || []).filter(x => x[0] >= a && x[0] < b).sort((p, q) => p[0] - q[0]);
    if (s.length < 2) continue;
    let used = 0; for (let i = 1; i < s.length; i++) if (s[i][1] < s[i - 1][1]) used += s[i - 1][1] - s[i][1];
    const days = (s[s.length - 1][0] - s[0][0]) / 864e5; if (days < 0.5) continue;
    const c = cam(n); c.drain = used / days; c.level = s[s.length - 1][1];
  }
  for (const l of d.live || []) if (l.at >= a && l.at < b && l.camera) { const c = cam(l.camera); c.lives++; if (l.ms > 8000) c.slow++; }
  for (const s of d.streams || []) if (s.at >= a && s.at < b && s.camera) { const c = cam(s.camera); if (s.kind === 'drop') c.drops++; else if (s.kind === 'nostart') c.nostart++; }
  // outages
  const outs = (d.outages || []).map(o => ({ ...o, end: o.end || d.now })).filter(o => o.start < b && o.end > a);
  const sys = outs.filter(o => SYSTEM_DOWN.includes(String(o.key).split('|')[0]));
  const sysMs = covered(sys.map(o => [o.start, o.end]), a, b), netMs = covered(outs.filter(o => o.key === 'net').map(o => [o.start, o.end]), a, b);
  for (const o of outs) if (/^off\|/.test(o.key)) { const c = cam(o.key.slice(4)); c.down++; c.downMs += Math.min(b, o.end) - Math.max(a, o.start); }
  const pm = peopleMissed(d, a, b);
  for (const m of pm.missed) { const c = cam(m.missing); c.pMiss = (c.pMiss || 0) + 1; }
  const span = Math.max(1, Math.min(b, d.now) - a);
  const cams = Object.values(C).filter(c => recorded(c.name)).sort((p, q) => p.name.localeCompare(q.name)).map(c => ({
    name: c.name, ring: c.ring, caught: c.caught, missed: c.ring - c.caught, pct: c.ring ? Math.round(c.caught / c.ring * 100) : null,
    delay: r1(median(c.behind)), alert: r1(median(c.alert)), alerts: c.alert.length,
    drain: r1(c.drain), level: c.level, pMiss: c.pMiss || 0, drops: c.drops, nostart: c.nostart, slow: c.slow, lives: c.lives, down: c.down, downMs: c.downMs }));
  const allAlerts = Object.values(C).flatMap(c => c.alert), allBehind = Object.values(C).flatMap(c => c.behind);
  const ring = cams.reduce((n, c) => n + c.ring, 0), caught = cams.reduce((n, c) => n + c.caught, 0);
  return {
    from: a, to: b, cameras: cams,
    alert: r1(median(allAlerts)), alert90: r1(p90(allAlerts)), alerts: allAlerts.length,
    // the alert list keeps about 600 alerts: a busy week can push the start of last week out of it
    alertsPartial: alertsFrom > a + 6 * 36e5,
    delay: r1(median(allBehind)), ring, caught, missed: ring - caught, pct: ring ? Math.round(caught / ring * 100) : null,
    drops: cams.reduce((n, c) => n + c.drops + c.nostart, 0), slow: cams.reduce((n, c) => n + c.slow, 0), lives: cams.reduce((n, c) => n + c.lives, 0),
    people: pm.seen, peopleMissed: pm.missed.length, peopleList: pm.missed.slice(0, 20),
    outages: outs.length, sysMs, netMs, uptime: Math.round((1 - sysMs / span) * 10000) / 100,
  };
}

// d: { clips, alerts, live, battery, outages, streams, recordOff(name), now, open (outages open right now) }
function build(d) {
  const now = d.now || Date.now(), D = 7 * 864e5;
  const cur = week({ ...d, now }, now - D, now), prev = week({ ...d, now }, now - 2 * D, now - D);
  return { now, cur, prev, base: prev.ring > 0 || prev.lives > 0 || prev.alerts > 0, flags: flags(cur, prev, d.open || []) };
}

// Only what got worse or needs the owner, in plain words.
function flags(cur, prev, open) {
  const f = [], P = {}; prev.cameras.forEach(c => P[c.name] = c);
  // last week has no numbers yet (a new install): nothing can have "got worse", only what needs the owner
  const base = prev.ring > 0 || prev.lives > 0 || prev.alerts > 0;
  const s = v => v < 10 ? v.toFixed(1) + ' s' : Math.round(v) + ' s';
  const worse = (n, o, abs, rel) => base && n != null && o != null && n - o >= abs && n >= o * (1 + rel);
  // still open now (the watchdog's own missed-recordings notice is covered by the weekly line below)
  for (const o of open) if (!/^miss\|/.test(o.key)) f.push({ need: true, text: `${o.title.replace(/^\S+\s/, '')} (still open)` });
  // a person the camera app caught that is not in a recording here always needs a look
  if (cur.peopleMissed) {
    const by = {}; for (const m of cur.peopleList) { const k = m.linked ? `${m.missing} (linked from ${m.camera})` : m.missing; by[k] = (by[k] || 0) + 1; }
    f.push({ need: true, text: `${cur.peopleMissed} time${cur.peopleMissed > 1 ? 's' : ''} a person the camera app caught is missing from recordings here: ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ')}` });
  }
  if (!cur.alertsPartial && !prev.alertsPartial && worse(cur.alert, prev.alert, 1, 0.25)) f.push({ text: `Alerts slower: ${s(cur.alert)} typical, was ${s(prev.alert)}` });
  for (const c of cur.cameras) {
    const p = P[c.name] || {};
    if (worse(c.delay, p.delay, 1, 0.3)) f.push({ text: `${c.name} starts recording later: ${s(c.delay)}, was ${s(p.delay)}` });
    // under 90% of the maker's motion recorded here needs a look whatever last week was
    if (c.ring >= 5 && c.pct < 90 && c.missed >= 3) f.push({ need: true, text: `${c.name} recorded ${c.pct}% of motion (${c.missed} of ${c.ring} missed${base && p.ring ? `, last week ${p.missed} of ${p.ring}` : ''})` });
    else if (base && p.ring && c.missed >= 2 && c.missed / Math.max(1, c.ring) > p.missed / p.ring * 1.5) f.push({ text: `${c.name} missed ${c.missed} of ${c.ring} recordings, was ${p.missed} of ${p.ring}` });
    if (worse(c.drain, p.drain, 2, 0.25)) f.push({ text: `${c.name} battery using ${Math.round(c.drain)}% a day, was ${Math.round(p.drain)}%` });
    if (c.level != null && c.level <= 25 && !open.some(o => o.key === 'batt|' + c.name)) f.push({ need: true, text: `${c.name} battery at ${c.level}%: charge it soon` });
    const iss = c.drops + c.nostart, was = (p.drops || 0) + (p.nostart || 0);
    if (iss >= 2 && (base ? iss > was : iss >= 5)) f.push({ text: `${c.name} live view dropped or failed ${iss} times${base ? ', was ' + was : ''}` });
    if (c.slow >= 3 && (base ? c.slow > (p.slow || 0) * 1.5 : c.slow >= 5)) f.push({ text: `${c.name} live view slow to start ${c.slow} times${base ? ', was ' + (p.slow || 0) : ''}` });
    if (c.downMs > 30 * 60e3 && (base ? c.downMs > (p.downMs || 0) * 1.5 : c.downMs > 6 * 36e5)) f.push({ text: `${c.name} was down ${dur(c.downMs)} in all${base ? ', was ' + dur(p.downMs || 0) : ''}` });
  }
  if (cur.sysMs > 5 * 60e3 && (!base || cur.sysMs > prev.sysMs * 1.5)) f.push({ text: `App or home computer down ${dur(cur.sysMs)} in all${base ? ', was ' + dur(prev.sysMs) : ''}` });
  if (cur.netMs > 10 * 60e3 && (!base || cur.netMs > prev.netMs * 1.5)) f.push({ text: `Internet down ${dur(cur.netMs)} in all${base ? ', was ' + dur(prev.netMs) : ''}` });
  return f;
}
const dur = ms => { const m = Math.round(ms / 60e3); return !ms ? 'none' : m < 1 ? 'under a minute' : m < 60 ? m + ' min' : m < 1440 ? Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + m % 60 + ' min' : '') : Math.round(m / 144) / 10 + ' days'; };

// The weekly push: short, the worse things first.
function summary(card) {
  const c = card.cur, F = card.flags, s = v => v == null ? '–' : v < 10 ? v.toFixed(1) + ' s' : Math.round(v) + ' s';
  const need = F.filter(x => x.need), worse = F.filter(x => !x.need);
  const title = need.length ? '🩺 Weekly health: needs you' : worse.length ? `🩺 Weekly health: ${worse.length} thing${worse.length > 1 ? 's' : ''} ${card.base ? 'got worse' : 'to look at'}` : '🩺 Weekly health: all steady';
  const head = [...need, ...worse].slice(0, 3).map(x => x.text);
  const more = F.length > 3 ? ` (+${F.length - 3} more)` : '';
  const steady = `Alerts ${s(c.alert)}, ${c.pct == null ? 'no' : c.pct + '%'} of motion recorded, up ${c.uptime}% of the week.`;
  return { title, body: head.length ? head.join('. ') + more + '.' : steady };
}

module.exports = { build, summary, week, covered, peopleMissed, linksMissed };
