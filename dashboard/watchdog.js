#!/usr/bin/env node
// Watchdog: runs every minute (launchd), separate from the dashboard, so it keeps working when
// the dashboard itself is down. It repairs what it can and tells the owner's phones what it can't.
//  - dashboard not answering three checks in a row -> restarted (again every 10 min while down)
//  - camera hub (Scrypted) not answering three checks in a row -> restarted (again every 10 min)
//  - every camera offline for 10 min, or no camera event for 12 h -> the camera hub is restarted
//  - on the 1st of each month: a health recap by email (recap.js)
//  - a camera offline, a battery running low, the archive drive unplugged, the offsite backup
//    failing, no events from any camera for half a day, the disk nearly full -> a notification,
//    and another when it is back to normal
// Urgent problems are sent at any hour; routine ones (a low battery) wait for the daytime.
// Outside check: an optional heartbeat address in ~/homecam/watchdog.json ("heartbeatUrl", set from
// the app under Recordings and backups) is called each minute while the app answers. An outside
// service (Healthchecks.io or similar) alerts the owner when the calls stop: power or internet out
// at home, or this computer down. Camera problems don't stop it; the app reports those itself.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');

const HOME = os.homedir(), DIR = path.join(HOME, 'homecam');
const STATE = path.join(DIR, 'watchdog-state.json'), CONF = path.join(DIR, 'watchdog.json');
const LOG = path.join(DIR, 'watchdog.log');
const PORT = +(process.env.HOMECAM_DASH_PORT || 8090);
const uid = process.getuid();
const log = m => fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
const conf = (() => { try { return JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch { return {}; } })();
let st = {}; try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
st.fails = st.fails || {}; st.open = st.open || {};

function get(url, insecure) {
  return new Promise(resolve => {
    const mod = url.startsWith('https') ? https : http;
    const r = mod.get(url, { timeout: 8000, rejectUnauthorized: !insecure }, res => {
      let b = ''; res.on('data', d => { if (b.length < 2e5) b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('timeout', () => r.destroy()); r.on('error', () => resolve(null));
  });
}
const kick = label => { const r = spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`]); log(`restarted ${label} (exit ${r.status})`); };

// Sent through the app when it is up, so the alert is kept in Alert history and a camera alert
// opens that camera; straight to the phones when the app itself is the problem.
function viaApp(payload) {
  return new Promise(resolve => {
    const data = JSON.stringify(payload);
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/health/notify', method: 'POST', timeout: 15000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null); } catch { resolve(null); } });
    });
    r.on('timeout', () => r.destroy()); r.on('error', () => resolve(null)); r.end(data);
  });
}
async function notify(title, body, urgent, camera, info) {
  const hour = new Date().getHours();
  if (!urgent && (hour < 8 || hour >= 21)) return false;   // routine news waits for the daytime
  const r = await viaApp({ title, body, urgent, camera, info });
  if (r) { log(`notified "${title}" (${r.sent} sent)`); return true; }
  try {
    const push = require(path.join(DIR, 'dashboard', 'push.js'));
    const r = await push.send('system', { title, body, url: '/', tag: 'system', urgency: urgent ? 'high' : 'normal' }, st.contact);
    log(`notified "${title}" (${r.sent} sent)`);
    return true;
  } catch (e) { log('notify failed ' + e.message); return false; }
}
// Every problem is kept in ~/homecam/outages.json (a year), whether or not a phone was told (routine
// ones wait for the daytime): when it was noticed, when it cleared, what it was. The app's System
// health screen shows it, and the back-to-normal alert says how long it lasted.
const OUTAGES = path.join(DIR, 'outages.json');
function outage(key, on, title, body) {
  let L = []; try { L = JSON.parse(fs.readFileSync(OUTAGES, 'utf8')); } catch {}
  const open = L.find(o => o.key === key && !o.end);
  if (on === !!open) return open || null;
  if (on) L.unshift({ key, title, detail: String(body || '').slice(0, 160), start: Date.now(), end: null });
  else open.end = Date.now();
  L = L.filter(o => !o.end || Date.now() - o.end < 365 * 864e5).slice(0, 3000);
  try { fs.writeFileSync(OUTAGES + '.tmp', JSON.stringify(L), { mode: 0o600 }); fs.renameSync(OUTAGES + '.tmp', OUTAGES); } catch {}
  return open || null;
}
const lasted = ms => { const m = Math.round(ms / 60e3); return m < 1 ? 'under a minute' : m < 60 ? m + ' min' : m < 1440 ? Math.floor(m / 60) + ' h ' + (m % 60 ? m % 60 + ' min' : '') : Math.round(m / 144) / 10 + ' days'; };
const at = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// Auto-repair: a problem with a known fix that has lasted 30 minutes gets that fix, only while no
// camera is recording (a restart cuts a recording short and misses motion until it is back) and at
// most once every 6 hours per fix, so it can never loop. The alert then says what was done.
const FIXES = [
  [/^memory$/, 'app.homecam.dashboard', 'the app was restarted'],          // growing memory: a leak
  [/^slow\|/, 'app.homecam.dashboard', 'the app was restarted'],           // picture checks stuck slow
  [/^cloud$/, 'app.homecam.dashboard', 'the app was restarted'],           // backup stopped (a restart cleared a stuck upload before)
  [/^recfail\|/, 'app.scrypted.server', 'the camera hub was restarted', 5],   // recordings ending with nothing, after every retry
  [/^live\|/, 'app.scrypted.server', 'the camera hub was restarted'],      // live views dropping or not starting
];
async function autoRepair(h, now) {
  const recording = !!(h.recorder && (h.recorder.recording || []).length);
  st.fixAt = st.fixAt || {}; st.fixed = st.fixed || {};
  for (const [key, since] of Object.entries(st.onSince || {})) {
    const f = FIXES.find(([re]) => re.test(key)); if (!f) continue;
    if (now - since < (f[3] || 30) * 60e3 || recording || now - (st.fixAt[f[1]] || 0) < 6 * 36e5) continue;
    st.fixAt[f[1]] = now; st.fixed[key] = { at: now, what: f[2] };
    log(`auto-repair ${key}: ${f[2]}`); kick(f[1]);
    return;   // one fix a run: the next run sees its effect
  }
}
// A problem is reported when it starts, again once a day while open, and (urgent ones only) when it clears.
// info / okInfo: details for the card the alert opens (since when, why, battery, last recording).
// Busy moments the app deals with itself (slow checks, many wake-ups, many alerts, an alert with nobody
// found) are kept on System health and reach a phone only if still going after 3 hours: on a day with
// people about, 11 of them were sent in 3 hours, each about something already over.
const QUIET = /^(slow|wakes|storm|empty|held|links)\|/, QUIET_MS = 3 * 36e5;
// The camera app leaving motion out needs the owner once, not a new alert each time it recurs.
const WEEKLY = /^untold\|/;
async function problem(key, on, title, body, urgent, okTitle, okBody, info, okInfo) {
  on = !!on;   // an unset value is neither on nor off to outage() and stopped the whole run
  const camera = key.includes('|') ? key.split('|')[1] : null;
  // since when it has been on (even while a routine alert waits for daytime), for autoRepair()
  st.onSince = st.onSince || {}; if (on) st.onSince[key] = st.onSince[key] || Date.now(); else delete st.onSince[key];
  if (on && st.fixed && st.fixed[key]) body += ` Repaired automatically at ${at(st.fixed[key].at)} (${st.fixed[key].what}); still being watched.`;
  if (!on && st.fixed) delete st.fixed[key];
  const was = st.open[key], rec = outage(key, on, title, body);
  if (on && !was && QUIET.test(key) && Date.now() - st.onSince[key] < QUIET_MS) return;
  st.told = st.told || {};
  if (on && !was && WEEKLY.test(key) && Date.now() - (st.told[key] || 0) < 7 * 864e5) return;
  if (on && !was) { if (await notify(title, body, urgent, camera, info)) { st.open[key] = Date.now(); if (WEEKLY.test(key)) st.told[key] = Date.now(); } }
  // Still not fixed a day later: say so again, once a day, with how long it has lasted (routine ones in
  // the daytime, through notify()). One alert at the start and then silence let a camera go 11 days
  // recorded here 7% of the time after a single notice.
  else if (on && was) {
    st.nudged = st.nudged || {};
    if (Date.now() - (st.nudged[key] || was) > 24 * 36e5 && await notify(`${title} (still, ${lasted(Date.now() - was)})`, body, urgent, camera, info)) st.nudged[key] = Date.now();
  }
  else if (!on && was) { delete st.open[key]; if (st.nudged) delete st.nudged[key];
    // The all-clear goes to phones only after something that was really down (urgent). A routine
    // notice closing (coverage, battery drain, backup hiccup, self-check) is only recorded in
    // outages.json for System health: "recordings are complete again, down 4 h" after two misses
    // aged out of the day read as an outage that never happened, and was one more alert to clear.
    if (!urgent) return;
    const since = rec ? rec.start : was, how = ` Down ${lasted(Date.now() - since)} (${at(since)} to ${at(Date.now())}).`;
    await notify(okTitle || '✅ Back to normal', (okBody || title.replace(/^\S+\s/, '') + ' is resolved.') + how, urgent, camera, typeof okInfo === 'function' ? okInfo(was) : okInfo); }
}

(async () => {
  // The home computer itself was off (power cut, shut down, crashed): nothing here ran to notice, so
  // the gap since the last watchdog run is recorded as an outage now, and the phones are told.
  {
    const now = Date.now(), last = st.lastRun || 0;
    if (last && now - last > 5 * 60e3) {
      let L = []; try { L = JSON.parse(fs.readFileSync(OUTAGES, 'utf8')); } catch {}
      L.unshift({ key: 'offline', title: '🖥️ Home computer was off', detail: 'Nothing was watched or recorded here during this time (power cut, shut down or restart).', start: last, end: now });
      try { fs.writeFileSync(OUTAGES + '.tmp', JSON.stringify(L.slice(0, 3000)), { mode: 0o600 }); fs.renameSync(OUTAGES + '.tmp', OUTAGES); } catch {}
      log(`home computer was off for ${lasted(now - last)}`);
      st.offNotice = { since: last, until: now };   // told once the app answers (below)
    }
    st.lastRun = now;
  }
  // 1. the dashboard
  // every 5 minutes the check also asks wired cameras for a picture (see /health/detail)
  const probe = Date.now() - (st.probeAt || 0) > 5 * 60e3;
  const dash = await get(`http://127.0.0.1:${PORT}/health/detail${probe ? '?probe=1' : ''}`);
  if (probe && dash) st.probeAt = Date.now();
  st.fails.dash = dash && dash.status === 200 ? 0 : (st.fails.dash || 0) + 1;
  if (st.fails.dash === 3 || (st.fails.dash > 3 && st.fails.dash % 10 === 3)) kick('app.homecam.dashboard');   // again every 10 min while it stays down
  await problem('dash', st.fails.dash >= 3, '🛠️ Home security app is not responding', 'It was restarted automatically. Cameras keep recording through the camera hub.', true);

  if (st.offNotice && st.fails.dash === 0) {
    const o = st.offNotice; delete st.offNotice;
    await notify('🖥️ Home computer is back on', `It was off ${lasted(o.until - o.since)} (${at(o.since)} to ${at(o.until)}). Nothing was recorded here meanwhile.`, true);
  }

  // Home power. On a laptop a power cut shows up as running on its battery. Phones only hear about
  // it if the modem and router still have power (a battery backup for them), so that is worth having.
  const ps = process.platform === 'darwin' ? (spawnSync('pmset', ['-g', 'ps'], { encoding: 'utf8', timeout: 5000 }).stdout || '') : '';
  if (/InternalBattery/.test(ps)) {
    const tnow = Date.now(), onBatt = /'Battery Power'/.test(ps), pct = +((/(\d+)%/.exec(ps) || [])[1] || 0);
    st.battSince = onBatt ? st.battSince || tnow : 0;
    const mins = Math.round((tnow - (st.battSince || tnow)) / 60e3);
    await problem('power', onBatt && tnow - st.battSince >= 60e3, '🔌 Power is out at home',
      `The home computer switched to its own battery${mins ? ' ' + mins + ' min ago' : ''} and is at ${pct}%. Wired cameras are off until power returns; battery cameras keep working if the internet is up.`,
      true, '🔌 Power is back at home', 'The home computer is plugged in again. Wired cameras come back on their own within a few minutes.');
    await problem('powerlow', onBatt && pct <= 15, `🪫 Home computer battery at ${pct}%`,
      'It will shut down soon. It starts again by itself when power returns, and recording resumes.', true, '🔋 Home computer battery OK', 'It is charging again.');
  }

  // 2. the camera hub
  const hub = await get('https://127.0.0.1:10443/', true);
  st.fails.hub = hub ? 0 : (st.fails.hub || 0) + 1;
  if (st.fails.hub === 3 || (st.fails.hub > 3 && st.fails.hub % 10 === 3)) kick('app.scrypted.server');   // again every 10 min while it stays down
  await problem('hub', st.fails.hub >= 3, '🛠️ Camera hub is not responding', 'It was restarted automatically. Alerts and recordings pause until it is back.', true);

  // 3. everything the dashboard can see
  let h = null; try { h = dash && JSON.parse(dash.body); } catch {}
  if (h) {
    if (h.contact) st.contact = h.contact;
    const now = Date.now();
    for (const d of h.cameras || []) {
      st.offSince = st.offSince || {};
      if (d.online === false) st.offSince[d.name] = st.offSince[d.name] || now; else delete st.offSince[d.name];
      // Down: offline for 5 minutes, a dead battery (the camera service can still call a flat
      // camera "online"), or a wired camera that has not answered for 10 minutes and has recorded
      // nothing since (its still pictures can fail while it records fine). The alert says
      // since when, why, and when it last recorded, and opens a card on that camera's page.
      const at = t => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      const flat = d.battery != null && d.battery <= 1;
      const cause = flat ? 'battery' : d.online === false && now - st.offSince[d.name] > 5 * 60e3 ? 'offline'
        : d.battery == null && d.failingSince && now - d.failingSince > 10 * 60e3 && !(d.last > d.failingSince) ? 'not answering' : null;   // a recording since then: only its still pictures fail, it is working
      const since = cause === 'offline' ? st.offSince[d.name] : cause === 'not answering' ? d.failingSince : now;
      const lastRec = d.last ? ` Last recording ${at(d.last)}.` : '';
      const why = cause === 'battery' ? `Battery is flat (${d.battery}%), so it is not recording. Charge it or swap the battery.${lastRec}`
        : cause === 'offline' ? `Unreachable since ${at(since)}: usually lost power or Wi-Fi.${lastRec}`
        : cause === 'not answering' ? `Not answering since ${at(since)}. Check its power and Wi-Fi.${lastRec}` : null;
      await problem('off|' + d.name, !!why, `📷 ${d.name} is down`, why, true, `📷 ${d.name} is back up`, 'It is answering again and recording as usual.',
        { state: 'down', since, cause, battery: d.battery, last: d.last },
        was => ({ state: 'up', since: now, downFor: now - was, battery: d.battery, last: d.last }));
      if (d.battery != null) await problem('batt|' + d.name, d.battery <= 20, `🔋 ${d.name} battery at ${d.battery}%`, d.battery <= 5 ? 'It will stop recording soon. Charge it today.' : 'Charge it in the next few days.', false, `🔋 ${d.name} charged`, `Battery at ${d.battery}%.`,
        { state: 'low', battery: d.battery, last: d.last }, { state: 'charged', battery: d.battery });
    }
    // A battery camera draining fast (6+ points in a day, cleared under 4): one alert that says what
    // woke it, so the cause is known the same day instead of from a flat battery.
    for (const b of h.drain || []) {
      // Only when the battery isn't keeping up: its daily high falling (2+ points) or the level under
      // half. A solar camera's night dip, back to its high by afternoon, is normal use.
      const falling = b.peak != null && b.peakBefore != null && b.peak < b.peakBefore - 2, low = b.level <= 50;
      const key = 'drain|' + b.name, on = (falling || low) && (st.open[key] ? b.used >= 4 : b.used >= 6);
      const perDay = falling ? b.peakBefore - b.peak : 0, days = perDay && b.level > 20 ? Math.max(1, Math.round((b.level - 20) / perDay)) : null;
      const top = b.makerLinked >= 20 ? `Most of it is the camera app's own Linked Devices: ${b.makerLinked} recordings started by another camera. Turn that off in the camera app: open the camera that triggers it (often the doorbell) → Device Settings → Linked Devices.`
        : b.liveMin >= 10 ? `Live view kept it streaming ${b.liveMin} min.` : b.ownMin >= 30 ? `Recordings here kept it awake ${b.ownMin} min.` : 'Cold weather and short days on solar charging can also do this.';
      await problem(key, on, `🔋 ${b.name} battery draining fast: ${b.used}% in a day`,
        `Now ${b.level}%${days ? `, low (20%) in about ${days} day${days === 1 ? '' : 's'} at this rate` : ''}. Woken by: camera app linked ${b.makerLinked}, its motion ${b.makerMotion}, recordings here ${b.own} (${b.ownMin} min), live view ${b.live} (${b.liveMin} min). ${top}`,
        false, `🔋 ${b.name} battery use is back to normal`, `${b.used}% in the last day.`);
    }
    // A live picture of a battery camera left open with nobody watching (the page should always
    // close it; this catches anything that slips through): reported, and closed by the app's sweep.
    const streams = [...(h.streams || []), ...Object.keys(st.open).filter(k => /^stream\|/.test(k) && !(h.streams || []).some(s => 'stream|' + s.name === k)).map(k => ({ name: k.slice(7), age: 0, viewers: 0, gone: true }))];
    for (const s of streams) {
      const cam = (h.cameras || []).find(c => c.name === s.name);
      const key = 'stream|' + s.name, orphan = !s.gone && cam && cam.battery != null && !s.viewers && s.age > 3 * 60e3;
      await problem(key, orphan, `📺 ${s.name} kept streaming with nobody watching`, `Open ${Math.round(s.age / 60e3)} min. That costs battery; it is closed automatically within a few minutes at most.`, false, `📺 ${s.name} stream closed`, 'Nothing is streaming from it now.');
    }
    // A person the camera maker's own recording caught that is not in a recording here, on that
    // camera or a camera linked to it: told at once, one alert per incident, any time of day.
    st.people = (st.people || []).filter(k => Number(k.split('|')[2]) > now - 2 * 864e5);
    const fresh = (h.people || []).filter(m => !st.people.includes(`${m.clip}|${m.missing}|${m.at}`));
    // Only a person this phone never heard about is worth an alert: when that visit was already alerted
    // (m.told), or only a linked camera missed it, it is logged. One visit once sent three alerts.
    const quietOnes = fresh.filter(m => m.told || m.linked);
    for (const m of quietOnes) { st.people.push(`${m.clip}|${m.missing}|${m.at}`); outage('people|' + m.camera, true, `Person at ${m.camera} not recorded here`, `${at(m.at)}: ${m.missing}${m.linked ? ' (linked)' : ''}`); outage('people|' + m.camera, false); }
    fresh.splice(0, fresh.length, ...fresh.filter(m => !quietOnes.includes(m)));
    if (fresh.length) {
      const first = fresh[0], when = at(first.at);
      const names = [...new Set(fresh.map(m => m.linked ? `${m.missing} (linked)` : m.missing))].join(', ');
      if (await notify(`🎥 Person at ${first.camera} not recorded here`, `The camera app caught a person at ${when}, but there is no recording of it here on ${names}. The camera app still has its own copy. This has been logged for a fix.`, true, first.camera)) {
        for (const m of fresh) st.people.push(`${m.clip}|${m.missing}|${m.at}`);
        outage('people|' + first.camera, true, `Person at ${first.camera} not recorded here`, `${when}: ${names}`); outage('people|' + first.camera, false);
      }
    }
    // The app's own behaviour (selfcheck.js in the app): one alert when a check starts failing, one
    // when it clears, like everything above. Not urgent: never wakes anyone at night.
    for (const f of h.self || []) await problem(f.key, f.on, f.title, f.body, false, f.okTitle, f.okBody);
    // Motion the camera recorded that this computer has no recording of, by cause (server.js
    // missedRecordings()). A fault here (the hub heard the motion, nothing was recorded) alerts on a
    // single miss. Motion the maker never reported to the hub alerts once coverage falls under 99%,
    // with the fix in the maker's app (repeated daily while open, like every problem: see problem()).
    for (const k of Object.keys(st.open)) if (k.startsWith('miss|')) { outage(k, false); delete st.open[k]; }   // older single check
    for (const m of h.missed || []) {
      const t = (m.unrecorded || []).map(x => new Date(x).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }));
      await problem('unrec|' + m.name, t.length > 0, `🎥 ${m.name}: ${t.length} motion${t.length === 1 ? '' : 's'} not recorded here`,
        `At ${t.slice(0, 6).join(', ')} the camera reported motion but this computer made no recording of it. That is a fault here, not a camera setting; it is logged for a fix. The camera app's own copy is kept here.`,
        false, `🎥 ${m.name} recordings are complete again`, 'Every motion the camera reported in the last day was recorded here.');
      // Only motions with something in them (person, vehicle, animal in the camera app's own clip,
      // labelled here) count: two battery cameras left out only empty 15 s blips (wind, light) and
      // sent this daily for days while every person was reported and recorded.
      const of = m.of - (m.empty || 0) - (m.pending || 0);
      const key = 'untold|' + m.name, pct = of > 0 ? Math.round((of - m.untold) / of * 100) : 100, on = m.untold > 0 && (of - m.untold) / of < 0.99;
      const title = `🎥 ${m.name}: camera app left out ${m.untold} motion${m.untold === 1 ? '' : 's'} with something in it today`;
      const body = `The camera recorded ${m.untold} motion${m.untold === 1 ? '' : 's'} it never told this computer about, so nothing could record them here (its own copies are still saved here). Fix in the camera app: ${m.name} → Motion Alerts on, and under Smart Alerts turn alerts on for Other Motion as well as People. To keep your phone quiet, turn off the camera app's notifications in the phone's own settings; this computer still hears them.`;
      await problem(key, on, title, body, false, `🎥 ${m.name} is reporting every motion again`, `The camera app reported ${pct}% of motion in the last day.`);
    }
    if (h.drive && h.drive.configured) {
      st.driveOff = h.drive.connected ? 0 : st.driveOff || now;
      await problem('drive', !!st.driveOff && now - st.driveOff > 10 * 60e3, '💾 Recording drive is unplugged', 'Clips are kept on the computer and in the cloud until it is back.', true);
    }
    if (h.cloud && h.cloud.configured) {
      // Failing means the backup has stopped: nothing sent for 30 minutes while there are errors, or
      // one clip still refused after 6 hours of retries every 5 minutes. One clip the storage service
      // refuses for a while ("internal error") while every other clip goes up is not worth a phone
      // alert: it went off for one such clip that then went up on its own.
      const stuck = !!h.cloud.lastError && ((h.cloud.stuckSince && now - h.cloud.stuckSince > 6 * 36e5) || (!h.cloud.stuckSince && st.cloudErr && now - st.cloudErr > 30 * 60e3) || ((h.cloud.retrying || 0) >= 2 && h.cloud.lastUpload && now - h.cloud.lastUpload > 30 * 60e3 && st.cloudErr && now - st.cloudErr > 30 * 60e3));
      st.cloudErr = h.cloud.lastError ? st.cloudErr || now : 0;
      await problem('cloud', stuck, '☁️ Offsite backup is failing', `${String(h.cloud.lastError || '').slice(0, 140)}. Retried automatically (big recordings in 16 MB pieces, each tried again on its own); every recording stays on this computer and the drive meanwhile. You'll hear when it is sending again.`, false);
    }
    await autoRepair(h, now);
    // Self-repair of the camera link: the hub answers but every camera reads offline for 10 minutes
    // (at most once an hour), or no camera event for 12 hours (at most every 6 hours): restart the hub.
    const cams = h.cameras || [], allOff = cams.length > 0 && cams.every(d => d.online === false);
    st.allOffSince = allOff ? st.allOffSince || now : 0;
    if (allOff && now - st.allOffSince > 10 * 60e3 && now - (st.hubFixAt || 0) > 60 * 60e3) { st.hubFixAt = now; log('every camera offline 10 min: restarting the camera hub'); kick('app.scrypted.server'); }
    if (h.lastEvent && now - h.lastEvent > 12 * 36e5 && now - (st.quietFixAt || 0) > 6 * 36e5) { st.quietFixAt = now; log('no camera events for 12 h: restarting the camera hub'); kick('app.scrypted.server'); }
    await problem('quiet', h.lastEvent && now - h.lastEvent > 12 * 36e5, '🛠️ No camera events for 12 hours', 'The link to the cameras may be down. Open the app to check the cameras are live.', true);
    await problem('disk', h.diskFreeGB != null && h.diskFreeGB < 5, `💽 Computer disk nearly full (${h.diskFreeGB} GB free)`, 'Old clips are trimmed automatically; if this persists, check the archive drive.', true);
  }

  // Internet at home (e.g. a satellite link dropping): two well-known addresses, both must fail, two
  // minutes running. Phones can't be told while it is down, so the outage is recorded as it starts and
  // the alert goes out when the link is back, saying how long it was down.
  {
    const ok = r => r && r.status > 0 && r.status < 500;
    const up = ok(await get('https://www.gstatic.com/generate_204')) || ok(await get('https://1.1.1.1/cdn-cgi/trace'));
    const now = Date.now();
    st.fails.net = up ? 0 : (st.fails.net || 0) + 1;
    if (st.fails.net === 2) { st.netDown = now - 2 * 60e3; outage('net', true, '🌐 Internet is down at home', 'The home computer cannot reach the internet. Recording continues; alerts and the app from outside wait until it is back.'); log('internet down'); }
    if (up && st.netDown) {
      const since = st.netDown; st.netDown = 0; outage('net', false);
      log(`internet back after ${lasted(now - since)}`);
      await notify('🌐 Internet is back at home', `It was down ${lasted(now - since)} (${at(since)} to ${at(now)}). Recordings made meanwhile are on the home computer.`, true);
    }
  }

  // 5. monthly health recap by email (recap.js), once, on the 1st after 9 am
  try {
    const d = new Date(), recap = require('./recap.js'), m = recap.lastMonth(d);
    if (d.getDate() === 1 && d.getHours() >= 9 && st.recapFor !== m.key && (!st.recapTry || Date.now() - st.recapTry > 60 * 60e3)) {
      st.recapTry = Date.now();
      await recap.send(m.from, m.to, m.label); st.recapFor = m.key; log(`monthly recap sent for ${m.label}`);
    }
  } catch (e) { log('recap not sent: ' + e.message); }

  // 6. weekly health summary (scorecard.js through the app), Mondays after 9 am, once
  try {
    const d = new Date(), key = d.toDateString();
    if (h && d.getDay() === 1 && d.getHours() >= 9 && st.weeklyFor !== key && (!st.weeklyTry || Date.now() - st.weeklyTry > 60 * 60e3)) {
      st.weeklyTry = Date.now();
      const data = '{}', r = await new Promise(ok => {
        const q = http.request({ host: '127.0.0.1', port: PORT, path: '/health/weekly', method: 'POST', timeout: 30000, headers: { 'content-type': 'application/json', 'content-length': 2 } }, res => { res.resume(); ok(res.statusCode); });
        q.on('error', () => ok(0)); q.on('timeout', () => { q.destroy(); ok(0); }); q.end(data);
      });
      if (r === 200) { st.weeklyFor = key; log('weekly health summary sent'); } else log('weekly health summary not sent: ' + r);
    }
  } catch (e) { log('weekly summary error ' + e.message); }

  // 4. outside heartbeat: while the app answers
  if (conf.heartbeatUrl && /^https:\/\//.test(conf.heartbeatUrl) && h) {
    const r = await get(conf.heartbeatUrl);
    st.beat = { at: Date.now(), ok: !!(r && r.status >= 200 && r.status < 300) };
    if (st.beat.ok) st.beatOk = st.beat.at;
  }

  fs.writeFileSync(STATE, JSON.stringify(st));
})().catch(e => log('error ' + (e.stack || e)));
