// Self-checks: the app watching its own behaviour, not just whether things are up. Each check is a
// flag the watchdog turns into one alert when it starts and one when it clears (watchdog.js
// problem()). Found the hard way: a parked car read as a person sent six alerts in 45 minutes, a
// new rule woke a battery camera 11 times in two hours, a slow detector missed a person. Pure:
// everything comes in through d, so it can be tested with made-up data.
//
// d = {
//   now,
//   alerts:    [{ kind, camera, at, held, sent }]            alert history, newest first or any order
//   clips:     [{ camera, start, dur, own, kind, live, labeled, labels, woke, looks }]
//   labelsOf:  clip -> labels under the camera's current settings (zones, still spots)
//   battery:   [camera names that run on batteries]
//   recErrors: [{ t, name, what }]                          recorder: stream ended early, empty, could not start
//   pairFails: [times]                                       wrong pairing or invite links
//   rssMB:     dashboard memory
//   live:      [{ at, camera, ms }]                         phones' time from opening live view to a moving picture
//   streamIssues: [{ at, kind, camera }]                    live views that dropped or never showed a picture
// }
const CAM_ALERTS = ['person', 'animal', 'vehicle', 'motion'];
const MIN = 60e3, HOUR = 36e5;

function selfcheck(d) {
  const now = d.now || Date.now(), out = [];
  const flag = (key, on, title, body, okTitle, okBody) => out.push({ key, on: !!on, title, body, okTitle, okBody });
  const clips = d.clips || [], alerts = (d.alerts || []).filter(a => a && !a.held && a.camera);
  const labels = c => (d.labelsOf ? d.labelsOf(c) : c.labels) || {};
  const time = t => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const cams = [...new Set([...clips.map(c => c.camera), ...alerts.map(a => a.camera), ...(d.battery || [])].filter(Boolean))];

  for (const cam of cams) {
    // 1. Alert storm: 4+ camera alerts from one camera in 30 minutes (clears under 2).
    const recent = alerts.filter(a => a.camera === cam && CAM_ALERTS.includes(a.kind) && now - a.at < 30 * MIN);
    flag('storm|' + cam, recent.length >= 4, `📣 ${cam} sent ${recent.length} alerts in 30 minutes`,
      `Something keeps setting it off (${[...new Set(recent.map(a => a.kind))].join(', ')}). If nobody is there, the detector may be fooled by something in view; it is being watched here and logged.`,
      `📣 ${cam} alerts are back to normal`, 'Fewer than 2 in the last 30 minutes.');

    // 2. Person alerts with nobody in the recording: neither the recording here nor the camera
    // maker's own clip shows a person (checked once the recording has been looked at, 15 min on).
    const empty = alerts.filter(a => a.camera === cam && a.kind === 'person' && now - a.at < 24 * HOUR && now - a.at > 15 * MIN).filter(a => {
      // a late alert (from the maker's clip, minutes on) refers to a clip that ended before it: look
      // back 6 minutes. Any person the detector saw from 0.4 up counts: three "empty" alerts were real
      // people the full check scored 0.42 or missed (crouched behind a car, far on the sidewalk).
      const near = clips.filter(c => c.camera === cam && !c.live && c.start <= a.at + 2 * MIN && c.start + (c.dur || 0) >= a.at - 6 * MIN);
      const ours = near.filter(c => c.own && c.labeled);
      if (!ours.length) return false;   // nothing looked at yet: no verdict
      const weak = c => (c.dets || []).some(f => (f || []).some(x => x[0] === 'p' && x[1] >= 0.4));
      return !near.some(c => labels(c).person || weak(c));
    });
    flag('empty|' + cam, empty.length >= 2, `👻 ${empty.length} person alerts at ${cam} with nobody in the recording`,
      `At ${empty.slice(0, 6).map(a => time(a.at)).join(', ')}: neither the recording here nor the camera app's own shows a person. Something in view is fooling the detector; a "person" that never moves is learned and ignored after 3 minutes.`,
      `👻 ${cam} person alerts match the recordings again`, 'Every person alert in the last day had a person in its recording.');

    // 3. Recordings held open with nobody in them: 3+ recordings here of 9.5 minutes or more in two
    // hours with no person (something kept them going: a battery camera stays awake all that time).
    const held = clips.filter(c => c.camera === cam && c.own && c.labeled && !c.live && now - c.start < 2 * HOUR && (c.dur || 0) >= 570e3 && !labels(c).person);
    flag('held|' + cam, held.length >= 3, `⏱️ ${cam} kept recording with nobody there`,
      `${held.length} recordings of nearly 10 minutes in two hours, none with a person in them (from ${held.map(c => time(c.start)).slice(0, 5).join(', ')}).`,
      `⏱️ ${cam} recordings are normal length again`, 'No long empty recordings in the last two hours.');

    // 4. Slow live checks: 3+ recordings in an hour where each picture took over 0.7 s (a person
    // can be missed; linked cameras are then woken anyway).
    const slow = clips.filter(c => c.camera === cam && c.own && c.looks && now - c.start < HOUR && c.looks.n >= 5 && c.looks.ms > 700);
    flag('slow|' + cam, slow.length >= 3, `🐢 ${cam} picture checks are slow`,
      `${slow.length} recordings in the last hour took as long as ${Math.max(...slow.map(c => c.looks.ms), 0)} ms a picture (normally about 100-300). The computer may be overloaded; the app is restarted automatically if it lasts 30 minutes.`,
      `🐢 ${cam} picture checks are back to speed`, 'Normal speed in the last hour.');

    // 5. Recordings failing: 3+ in an hour that ended early, came to nothing or could not start.
    // Only failures nothing recovered: a try the recorder retried successfully (a recording of this
    // camera with video starting up to 2 min later, or one already running) is not a failure. Three
    // empty tries before a fourth worked alerted "recordings are failing" while it was being fixed.
    const recovered = e => clips.some(c => c.camera === cam && c.own && !c.liveView && (c.dur || 0) > 5e3 && c.start <= e.t + 2 * MIN && c.start + (c.dur || 0) >= e.t - 5 * MIN);
    const fails = (d.recErrors || []).filter(e => e.name === cam && now - e.t < HOUR && !recovered(e));
    flag('recfail|' + cam, fails.length >= 3, `🎞️ ${cam} recordings are failing`,
      `${fails.length} in the last hour that ended with no recording: ${[...new Set(fails.map(e => e.what))].join(', ')}. Each was retried up to 5 times and its linked cameras woken; the camera hub is restarted automatically after 5 minutes.`,
      `🎞️ ${cam} is recording normally again`, 'No failed recordings in the last hour.');

    // 6. Battery camera woken often by its links (6+ in two hours) while its battery is low: every motion
    // wakes linked cameras on purpose while they have charge.
    if ((d.battery || []).includes(cam) && (((d.levels || {})[cam] ?? 0) < 40)) {
      const woke = clips.filter(c => c.camera === cam && c.own && c.kind === 'on_demand_link' && now - c.start < 2 * HOUR);
      const why = {};
      for (const w of woke) {
        const src = clips.find(c => c.own && c.woke && c.camera !== cam && Math.abs(c.start - w.start) < 3 * MIN && c.start <= w.start);
        const k = src ? src.camera + ': ' + src.woke : 'unknown'; why[k] = (why[k] || 0) + 1;
      }
      flag('wakes|' + cam, woke.length >= 6, `🔋 ${cam} woken ${woke.length} times in two hours`,
        `By linked recordings (${Object.entries(why).map(([k, n]) => `${k} ${n}`).join(', ')}). Each wake costs battery.`,
        `🔋 ${cam} wake-ups are back to normal`, 'Fewer than 6 in the last two hours.');
    } else flag('wakes|' + cam, false, '', '', `🔋 ${cam} wake-ups are back to normal`, 'Its battery has charge for them.');

    // 10. Live view unreliable: 2+ live views in a day that dropped by themselves, never showed a
    // picture, or took over 8 s (15 s for a battery camera, which has to wake) to show one, timed on
    // the phone. A single one is repaired on the spot (the page reconnects by itself, a grey start
    // is skipped); a second means something is wrong with the camera's link or this computer.
    const slowAt = (d.battery || []).includes(cam) ? 15e3 : 8e3;
    const bad = [
      ...(d.streamIssues || []).filter(x => x.camera === cam && now - x.at < 24 * HOUR).map(x => ({ at: x.at, what: x.kind === 'drop' ? 'dropped' : 'no picture' })),
      ...(d.live || []).filter(x => x.camera === cam && now - x.at < 24 * HOUR && x.ms > slowAt).map(x => ({ at: x.at, what: `${Math.round(x.ms / 1000)} s to show` })),
    ].sort((a, b) => a.at - b.at);
    flag('live|' + cam, bad.length >= 2, `📺 ${cam} live view is unreliable`,
      `${bad.length} live views in the last day: ${bad.slice(-6).map(x => `${time(x.at)} ${x.what}`).join(', ')}. Each one reconnected by itself; usually weak Wi-Fi at the camera. The camera hub is restarted automatically if it lasts 30 minutes.`,
      `📺 ${cam} live view is reliable again`, 'No dropped or slow live views in the last day.');
  }

  // 11. Tapped alerts that did not open as they should (server.js tapTrouble() reads the tap log).
  const tt = d.taps || [];
  flag('taps', tt.length >= 1, `👆 ${tt.length === 1 ? 'A tapped alert' : tt.length + ' tapped alerts'} did not open properly`,
    `${tt.slice(-5).map(x => `${time(x.at)} ${x.what}`).join(', ')}. The recordings themselves are safe in Activity.`,
    '👆 Tapped alerts open properly again', 'None went wrong in the last day.');

  // 12. The app freezing (server.js counts them): 5+ of over 2 s in an hour slows alerts, taps and checks.
  const fz = (d.freezes || []).filter(f => now - f.at < HOUR);
  flag('freeze', fz.length >= 5, `🥶 The app froze ${fz.length} times in the last hour`,
    `Longest ${fz.length ? Math.round(Math.max(...fz.map(f => f.ms)) / 1000) : 0} s. While frozen it answers nobody: alerts open slowly and picture checks lag. It is logged for a fix.`,
    '🥶 The app has stopped freezing', 'Fewer than 5 in the last hour.');

  // 13. Linked cameras that stayed off while someone was there or a vehicle pulled up (scorecard.js linksMissed()).
  for (const cam of Object.keys(d.links || {})) {
    const { of, missed } = d.links[cam];
    flag('links|' + cam, missed.length >= 1, `🔗 Linked cameras missed ${missed.length} of ${of} visits at ${cam} today`,
      `${missed.slice(-5).map(m => `${time(m.at)} ${m.missing.join(' and ')} (${m.why})`).join(', ')}. ${cam} itself recorded each of them.`,
      `🔗 Linked cameras are catching every visit at ${cam}`, 'None missed in the last day.');
  }

  // 14. The doorbell sound inside the house could not be played (chime.js).
  const ch = d.chime || {};
  const chFail = ch.last && !ch.last.ok;
  flag('chime', ch.on && (chFail || ch.blind), chFail ? '🔔 The doorbell did not sound inside the house' : '🔔 The doorbell may not be heard inside the house',
    `${chFail ? `The home computer could not play it at ${time(ch.last.at)}.` : 'The home computer’s speaker volume can’t be checked, so it may be turned down.'} Phones still get the doorbell alert.`,
    '🔔 The doorbell sounds inside again', 'It played.');

  // 7. Security: repeated wrong pairing or invite links (5+ in a day).
  const pf = (d.pairFails || []).filter(t => now - t < 24 * HOUR);
  flag('pairing', pf.length >= 5, `🔐 ${pf.length} wrong pairing attempts today`,
    `Someone opened this app's pairing or invite page with a wrong or used link ${pf.length} times in the last day (latest ${pf.length ? time(Math.max(...pf)) : ''}). Attempts are slowed after 5 a minute. If this was not you or your household, make a new pairing key.`,
    '🔐 Pairing attempts have stopped', 'None in the last day.');

  // 8. Offsite backup making room: normal while it only drops old copies. Worth saying when it reaches
  // people under 40 days old or anything else under 4 days: this home records more than fits.
  const t = d.cloud && d.cloud.trimmed, nw = (t && t.newest) || {};
  const rest = Math.max(nw.plain || 0, nw.vehicle || 0), days = x => Math.max(1, Math.round((now - x) / (24 * HOUR)));
  const tight = !!t && now - t.at < 24 * HOUR && (now - (nw.people || 0) < 40 * 24 * HOUR || now - rest < 4 * 24 * HOUR);
  flag('cloudcap', tight, '☁️ Online backup is holding fewer days than planned',
    `${t && t.onDrive ? 'Nothing is lost: every recording it let go is on your drive. ' : ''}Busy days filled the online copy, so it now goes back about ${tight ? (now - (nw.people || 0) < 40 * 24 * HOUR ? days(nw.people) + ' days for people' : days(rest) + ' days for vehicles and everyday clips') : ''}. New recordings are still being sent, and the cost has not changed.`,
    '☁️ Online backup is back to its normal length', 'Nothing recent was let go in the last day.');

  // 9. Efficiency: the app itself using a lot of memory (leaks show up as steady growth).
  flag('memory', d.rssMB > 1500, `🧠 Home security app is using ${d.rssMB} MB of memory`,
    'Much more than usual (a few hundred MB). It keeps working; it is restarted automatically after 30 minutes, once no camera is recording.',
    '🧠 App memory is back to normal', `${d.rssMB} MB now.`);
  return out;
}

module.exports = { selfcheck };
