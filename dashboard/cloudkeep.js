// What stays in the offsite backup, for how long, and what goes first when space runs short. Only
// decisions here (cloud.js does the sending and removing), so every rule can be tested without a
// storage account. The rules exist because the backup filled up: every visit was kept twice, at full
// size, and people and vehicles could never be removed, so new recordings would have stopped going out.
//  - tiers: people (a person or a doorbell press), vehicle, plain (everything else)
//  - age: people PEOPLE_DAYS, the rest REST_DAYS, and only once the external drive has been checked to
//    hold the same recording. A recording the drive does not hold keeps the longer limits below.
//  - one copy per visit: this computer's own recording leaves the backup when the camera maker's
//    recording of the same visit covers all of it (that one is smaller, starts earlier, and has no
//    pictures damaged on the Wi-Fi link). Never when either one shows a person or a doorbell press.
//  - short of space: oldest plain first, then vehicles, then people; starred never.
const DAY = 864e5;
const NO_DRIVE_REST = 30, NO_DRIVE_PEOPLE = 365;   // recordings the drive does not hold
const FRESH_REST = 3, FRESH_PEOPLE = 30;           // days protected until nothing older is left

function tierOf(r) {
  if (!r) return null;
  const l = r.labels || {};
  return r.kind === 'ding' || 'person' in l ? 'people' : 'vehicle' in l ? 'vehicle' : 'plain';
}
const RANK = { plain: 0, vehicle: 1, people: 2 };
const clipOf = k => { const m = /^(recent|keep)\/(.+)\.hce$/.exec(k); return m && m[2]; };
// An entry whose record is gone (older than the recordings list, or a restored computer) goes by what was
// noted while it was here, else by its folder; a keep/ copy of unknown content is treated as a person.
const tier = e => e.tier || (e.cls === 'keep' ? 'people' : 'plain');
const startOf = e => e.start || e.at;

// Notes each copy's tier and length on its ledger entry while the recordings list still has it.
// Returns true when something changed.
function note(ledger, store) {
  let ch = false;
  for (const [k, e] of Object.entries(ledger)) {
    const id = clipOf(k), r = id && store[id]; if (!r) continue;
    let t = tierOf(r); if (e.standsFor && RANK[e.standsFor] > RANK[t]) t = e.standsFor;
    if (e.tier !== t || e.dur !== (r.dur || 0)) { e.tier = t; e.dur = r.dur || 0; ch = true; }
  }
  return ch;
}

// Copies past their age. onDrive(id, bytes) must confirm the drive's copy, size included.
function expired(ledger, now, o) {
  const out = [];
  for (const [k, e] of Object.entries(ledger)) {
    const id = clipOf(k); if (!id) continue;
    const p = tier(e) === 'people', age = (now - startOf(e)) / DAY;
    if (age > Math.max(p ? NO_DRIVE_PEOPLE : NO_DRIVE_REST, p ? o.peopleDays : o.restDays)) out.push(k);
    else if (age > (p ? o.peopleDays : o.restDays) && o.onDrive(id, e.src || e.size - 32)) out.push(k);
  }
  return out;
}

// Our own recordings that the maker's recording(s) of the same visit cover from start to end (3 s of
// gaps allowed): [{ key, id, twin }]. Judged once both have labels and are an hour old.
function covered(ledger, store, now, o) {
  const by = {};
  for (const [k, e] of Object.entries(ledger)) {
    const id = clipOf(k), r = id && store[id];
    if (!r || r.own || r.live || !r.dur) continue;
    (by[r.camera] = by[r.camera] || []).push({ k, id, r, a: r.start, b: r.start + r.dur });
  }
  for (const c in by) by[c].sort((x, y) => x.a - y.a);
  const out = [];
  for (const [k, e] of Object.entries(ledger)) {
    const id = clipOf(k), r = id && store[id];
    if (!r || !r.own || r.live || r.liveView || !r.labeled || !r.dur || tierOf(r) === 'people' || now - r.start - r.dur < 36e5) continue;
    const a = r.start, b = r.start + r.dur, iv = (by[r.camera] || []).filter(x => x.b > a && x.a < b);
    if (!iv.length || iv.some(x => !x.r.labeled || tierOf(x.r) === 'people')) continue;
    let at = a, gap = 0;
    for (const x of iv) { if (x.a > at) gap += x.a - at; at = Math.max(at, x.b); }
    if (at < b) gap += b - at;
    if (gap > 3000 || !o.onDrive(id, e.src || e.size - 32)) continue;
    const best = iv.reduce((m, x) => Math.min(x.b, b) - Math.max(x.a, a) > Math.min(m.b, b) - Math.max(m.a, a) ? x : m);
    out.push({ key: k, id, twin: best.id, with: iv.map(x => x.k), tier: tierOf(r) });
  }
  return out;
}

// What to remove, in order, to free `need` bytes. With a drive set up, only recordings it is
// confirmed to hold. Without one, plain and vehicle recordings only (the backup may be the only copy).
function toTrim(ledger, now, need, o) {
  const all = Object.entries(ledger).filter(([k]) => clipOf(k)).map(([k, e]) => ({ k, id: clipOf(k), e, t: tier(e), age: (now - startOf(e)) / DAY })).sort((a, b) => b.age - a.age);
  const steps = [x => x.t === 'plain' && x.age > FRESH_REST, x => x.t === 'vehicle' && x.age > FRESH_REST, x => x.t === 'people' && x.age > FRESH_PEOPLE,
    x => x.t === 'plain', x => x.t === 'vehicle', x => x.t === 'people'];
  const out = [], seen = new Set(); let freed = 0;
  for (const s of steps) for (const x of all) {
    if (freed >= need) return out;
    if (seen.has(x.k) || !s(x)) continue; seen.add(x.k);
    if (o.driveSetUp ? !o.onDrive(x.id, x.e.src || x.e.size - 32) : x.t === 'people') continue;
    out.push({ key: x.k, tier: x.t, start: startOf(x.e) }); freed += x.e.size;
  }
  return out;
}

// The next copy worth replacing with a smaller one: over a day old, more than `kbps` a second, held by
// the drive at full size, and not about to leave anyway. People first (kept longest), newest first.
function toShrink(ledger, now, o) {
  const c = Object.entries(ledger).map(([k, e]) => ({ k, id: clipOf(k), e, t: tier(e) }))
    .filter(x => x.id && !x.e.small && x.e.tier && x.e.dur >= 2000 && x.e.size * 8 / x.e.dur > o.kbps && now - startOf(x.e) > DAY
      && (now - startOf(x.e)) / DAY < (x.t === 'people' ? o.peopleDays : o.restDays) - 3)
    .sort((a, b) => RANK[b.t] - RANK[a.t] || startOf(b.e) - startOf(a.e));
  for (const x of c) if (o.onDrive(x.id, x.e.size - 32)) return x;
  return null;
}
module.exports = { tierOf, tier, note, expired, covered, toTrim, toShrink, clipOf, FRESH_REST, FRESH_PEOPLE };
