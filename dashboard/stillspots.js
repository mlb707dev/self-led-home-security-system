// "People" that never move. Some cameras see a person-shaped thing that is not one: the dark edge of a
// parked car against the lens border at sunrise was reported as a person (0.6) in the same place for
// 45 minutes, and each new recording sent another person alert. A person box that stays in the same
// place for STILL_MS (3 minutes, almost exactly the same box all along) is remembered as a still spot
// for that camera; person detections that match one closely are ignored for alerts, recording and
// labels for a week after the spot was last seen still. A real person moves, so they are
// alerted on as they arrive, and a different box (someone standing there later) is not ignored.
// Kept in ~/homecam/still-spots.json ({ camera: [{ b: [x, y, w, h], first, at }] }).
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(process.env.HOMECAM_DIR || path.join(os.homedir(), 'homecam'), 'still-spots.json');
const STILL_MS = (+process.env.HOMECAM_STILL_PERSON_MIN || 3) * 60e3;
const KEEP = 7 * 864e5;
let spots = {}, seenMtime = 0, checkedAt = 0;
// Read again when the file changes (spots added or removed by hand take effect without a restart).
function load() {
  if (Date.now() - checkedAt < 60e3) return; checkedAt = Date.now();
  let m = 0; try { m = fs.statSync(FILE).mtimeMs; } catch { return; }
  if (m === seenMtime) return; seenMtime = m;
  try { spots = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch {}
}
load();

const iou = (a, b) => {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1), u = a[2] * a[3] + b[2] * b[3] - i;
  return u > 0 ? i / u : 0;
};
function save() { try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(spots)); fs.renameSync(FILE + '.tmp', FILE); seenMtime = fs.statSync(FILE).mtimeMs; } catch {} }

// True when this person box is one of the camera's still spots.
function isStill(camera, b, now = Date.now()) {
  load();
  return (spots[camera] || []).some(s => now - s.at < KEEP && iou(s.b, b) > 0.75);
}

// The camera's still spots in force now, as boxes (what labels depend on; see server.js labelRules()).
function active(camera, now = Date.now()) { load(); return (spots[camera] || []).filter(s => now - s.at < KEEP).map(s => s.b); }

// Fed each live picture's person boxes during a recording (rec keeps the per-recording tracks).
// A box seen again and again (gaps up to 20 s) within 0.8 overlap of where it was first seen, for
// STILL_MS, becomes a still spot; while it stays there, the spot is kept fresh.
function watch(rec, camera, boxes, now = Date.now()) {
  load();
  rec.stillTracks = (rec.stillTracks || []).filter(t => now - t.last < 20e3);
  for (const b of boxes) {
    let t = rec.stillTracks.find(t => iou(t.b0, b) > 0.8);
    if (!t) { rec.stillTracks.push({ b0: b, first: now, last: now }); continue; }
    t.last = now;
    if (now - t.first < STILL_MS) continue;
    const L = spots[camera] = (spots[camera] || []).filter(s => now - s.at < KEEP);
    const s = L.find(s => iou(s.b, t.b0) > 0.75);
    if (s) { if (now - s.at > 60e3) { s.at = now; save(); } }
    else { L.push({ b: t.b0, first: now, at: now }); save(); console.log(new Date(now).toISOString(), 'still person spot learned', camera, t.b0.map(v => v.toFixed(2)).join(',')); }
  }
}

// A camera's filter options with still spots left out of people.
function wrap(camera, opt) {
  return { ...opt, keep: d => !(d.c === 'person' && isStill(camera, d.b)) && opt.keep(d) };
}

const list = () => spots;
module.exports = { watch, isStill, active, wrap, list };
