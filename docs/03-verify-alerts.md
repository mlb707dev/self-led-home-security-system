# 3. Verify alerts

Prove that every event your camera app shows also reaches this system before you cancel any subscription.

`scripts/event-watch.sh` runs as the `app.homecam.eventwatch` agent. It follows Scrypted's log and writes each motion or doorbell line, with a timestamp, to `~/homecam/events.log`:

```
2026-01-01 18:02:55 i Driveway motionDetected: true
2026-01-01 18:03:25 i Driveway motionDetected: false
```

The example is illustrative, but the format is real. A motion event appears as `true`, followed by `false` about 30 seconds later.

## Walk test

1. Walk past each camera and press the doorbell. Note the times.
2. Check that each event lands within a few seconds:

   ```bash
   tail -50 ~/homecam/events.log
   ```

3. Over a full day, compare the log with your camera app's event history. Fix any event that's missing from the log before you rely on the system.

Offline cameras and cameras with low batteries report nothing; that's expected.

## Keep checking it: Speed and coverage

The app keeps this comparison going for you. Admins open ☰ → **Speed and coverage** to see,
per camera, for today, the last 7 days or the last 30:

| Column | What it means | Aim for |
|---|---|---|
| **Caught** | Of the motion clips your camera maker recorded, how many this computer also recorded | 95% or more |
| **Behind** | Typical seconds after the maker's clip started that recording here began | A few seconds |
| **Alert** | Typical seconds from the start of the motion to the phone alert | Under 15 seconds for people and the doorbell |
| **Live** | Typical seconds from opening live view to a moving picture on a phone | Under 3 seconds |

Finished days are kept in `~/homecam/perf-history.json`, so you can see whether a change made
things better. The aim is 99% or better (green); 95-98% shows yellow, lower red. Under the table,
**Why recordings were missed** splits every miss into two causes, using the camera hub's own
event log:

- **Never reported**: the maker recorded motion but never told the hub, so nothing here could
  start. Battery cameras only report motion that their motion alerts allow: alerts off, snoozed,
  scheduled off, or Smart Alerts (or similar) set to people only. The fix is in the maker's app:
  motion alerts on, and alerts for other motion as well as people. To keep your phone quiet, turn
  off the maker app's notifications in the phone's own settings; the hub still hears them. The
  maker's own copies of these clips are still downloaded and kept here. Once the maker's copy has
  been checked here, a missed motion with nothing in it (no person, vehicle or animal: wind, light,
  rain) is listed apart and not counted in the percentage, and only misses with something in them
  raise the watchdog's notice. A person the maker caught and this computer did not record always
  has its own alert.
- **Reported but not recorded**: the hub heard the motion and there is still no recording here.
  That is a fault in this app.

The watchdog sends an alert for each: a fault here on a single miss ("motion not recorded
here", with the times), and never-reported motion once a camera falls under 99% for the day,
with the fix. Like every watchdog alert, it is repeated once a day while the problem lasts
(marked "still", with how long), so nothing can sit open for weeks after a single notice.

## What a tapped alert opens

Every camera alert names its camera in the title ("🔔🔔 DOORBELL: someone is at Porch", "🏃 Motion at Driveway"), so the lock screen shows where it happened. On iPhone, Settings → Notifications → Show Previews → **Always** shows it even while the phone is locked.

- **Doorbell, person, vehicle, animal or motion**: the recording of that exact event plays from
  its start, however long ago the alert came, over that camera's page (closing it leaves a card
  to watch it again). Live view only while that recording is still being made: the camera shows
  live meanwhile and the recording opens by itself as soon as it is ready. An older alert with no
  recording opens the camera page without going live. The same happens from Alert history.
- **Camera down, back up, low battery or draining**: that camera's page (never live, so a battery
  alert doesn't wake the camera), with a card saying since when,
  why (battery flat, unreachable, not answering), its battery, its last recording, and how it is
  right now. A camera counts as down after 5 minutes unreachable, or a wired camera after 10 minutes
  of not answering with no recording since (its still pictures can fail while it records fine).
- **Neighborhood**: that post at the top of Around you.
- **Power out / back / home computer battery low**: the system status card.

Linked cameras (Camera settings → also record) each get their own card in Recent activity at the same time; the linked one says which camera's motion started it. Searches and filters show a match's linked recordings with it.

This works whether the app was closed or already open in the background. While a tapped alert is being looked up, the
screen says "Opening alert…" until it is open; if your phone is slow to reconnect it says so, and offers
**Try again** if it can't reach the home computer. It never drops you on the dashboard by itself. Opening the app
from its icon lands on the dashboard, unless an alert reached this phone within the last minute: iPhone
sometimes loses which notification was tapped, so that alert opens. If you have an alert from the past 12 hours (camera or
neighborhood) that you have not opened yet, a small bar at the top says so: tap **View** to open it, or × to dismiss. It is offered
once per alert on each phone, and opening an alert (from a tap or from Alert history) marks it opened.
Once an alert has opened, the app checks a few seconds later that it is still showing it, and opens it again if something took it away before you touched the screen.

If an alert arrives while the app is already on screen, the app shows its own alert bar at the top
(iPhone ignores a tap on the system banner in that case). Tap **View** to open the event, or × to
dismiss; it slides away by itself after 20 seconds.

## Outside check: when the whole home computer goes offline

The watchdog runs on the home computer, so it can't report its own outage (power or internet out,
or the computer down). An outside service can:

1. Make a free account at [Healthchecks.io](https://healthchecks.io) (or a similar "heartbeat" /
   cron monitor such as Better Stack or Cronitor).
2. Add a check with **period 1 minute** and **grace 5 minutes**, and turn on how it should reach
   you (email, or its app integrations such as ntfy, Pushover or Telegram, for a push on the phone).
3. Copy its **ping address** (`https://hc-ping.com/…`) into ☰ → Recordings and backups →
   **Outside check** → Save. The app calls it once to check it works.

From then on the watchdog calls that address every minute while the app answers. When the calls
stop for 5 minutes the service alerts you, and again when they come back. Camera problems don't
stop the calls: those the app reports itself. The address is stored only on the home computer
(`~/homecam/watchdog.json`).

## Snooze from the alert itself

Every alert has **🔕 Snooze**: on its card when it opens, in Alert history, and next to each kind
of alert and each camera under ☰ → Notifications. Choose what to quiet, that kind of alert (for
example only neighborhood alerts, keeping motion) or everything from that camera, and for how
long: 1 hour, until 7 AM, 1 day or 1 week. Only that phone goes quiet; everything is still
recorded and listed in the app: an alert no phone got (snoozed, paused or switched off) stays in
Alert history marked 🔕 *Not sent*. **Send a test alert** in Around you setup goes through the
same path, so a snoozed phone shows it there without a sound. A snoozed item shows **Resume** in Notifications until it ends.

Neighborhood alerts have a level per phone under ☰ → Notifications → Local safety: **Key**
(crime, danger and urgent alerts only), **All** (every new post) or **None**.

## System health history

Every problem the home computer notices (a camera down or low, the recording drive unplugged,
backup stuck, power out, the app or camera hub not answering) is kept for a year, from when it
was noticed to when it cleared. Only something that was really down (a camera, the app, the camera
hub, power, internet, the drive or the disk) sends a "back up" / "Back to normal" alert, with how long
it lasted; routine notices (coverage, battery drain, backup hiccups, self-checks) close quietly and
are only listed here. Menu →
Settings → **🩺 System health** shows anything wrong right now, then the past 7 days, 30 days or
year: each problem with its times and length, and a total per kind.

### Weekly scorecard

The same screen compares the past 7 days with the 7 before, for all cameras and per camera:

- **Alert speed**: typical seconds from the start of motion (the camera maker's own clip) to the phone alert.
- **Recording starts**: typical seconds after the maker's clip began that recording started here.
- **Missed**: motion the maker recorded that has no recording here.
- **People missed**: a person in the maker's own recording who is in no recording here, on that
  camera or on a camera linked to it. This is checked every minute against the last day, and each
  one is also sent straight away as an alert ("Person at … not recorded here"), so a gap is known
  the same day. It needs the maker's own recordings to compare against; once you stop paying for
  them, this check has nothing to compare and stays at zero.
- **Battery/day**: points used per day from the hourly battery log (charging is not subtracted).
- **Live issues**: live views that dropped, never showed a picture, or took over 8 seconds.
- **Outages and uptime**: problems noticed, time the app or home computer was down, internet down.

Above the tables, only what got worse (↘︎) or needs you (⚠️) is listed, such as a camera recording
under 90% of the motion, a battery at 25% or less, or a problem still open. In the first week there
is nothing to compare, so only the things that need you are listed. Every Monday after 9 am one
short push sums it up ("all steady", "2 things got worse" or "needs you"); tapping it opens System
health. Each week's numbers are kept a year.

### Battery watch

Battery cameras are checked every minute. If one uses 6% or more in a day and isn't keeping up
(its daily high is falling, or it is under half), your phone gets one alert, with when it will be
low at that rate. A solar-charged camera that dips at night and is back to its high by afternoon is
normal use and does not alert. The alert ("battery draining fast") that lists what woke it: the camera app's own linked recordings,
its own motion, recordings made here and live views, and names the main cause. The most common is
the camera app's **Linked Devices**, where another camera (often the doorbell) wakes this one on
every motion; turn it off in that camera's Device Settings. A live picture of a battery camera
left open with nobody watching is also reported, and closed automatically.

### What fixes itself

The watchdog runs every minute on its own (separate from the app) and repairs what it can:

- The app or the camera hub not answering for 3 minutes: restarted, and again every 10 minutes while it stays down.
- Every camera offline for 10 minutes while the hub answers: the hub is restarted (at most once an hour).
- No camera event for 12 hours: the hub is restarted (at most every 6 hours), and you are told.
- Internet at home dropping (for example a satellite link): kept in System health from when it went down, and when it is back your phone gets "🌐 Internet is back" with how long it was down (phones can't be reached while it is down; for that, use the Outside check above).
- The home computer itself off (power cut, shut down, crash): when it starts again the watchdog records the whole gap as an outage and your phone gets "🖥️ Home computer is back on" with how long it was off. So the monthly recap is complete without the outside service's own report.
- A backup upload that fails is retried on its own (big recordings in 16 MB pieces); the backup trims its oldest everyday clips before it fills; the recording drive and disk are trimmed automatically.

Person alerts come from the live picture check within seconds. A person already in view when the
recording starts (the camera's stream reaches this computer a few seconds after the motion, and its
first pictures are poor) is alerted on a weaker sighting seen twice, 1.5 seconds apart, in the first
15 seconds.

When a problem with a known fix lasts 30 minutes, the watchdog applies it itself: it restarts the
app for growing memory, slow picture checks or a stopped backup, and restarts the camera hub for
failing recordings or unreliable live view. It only does this while no camera is recording, at most
once every 6 hours per fix, and the alert then says what was done.

The watchdog also watches how the app itself behaves (`self` in the health report): one alert when
something starts, repeated once a day while it lasts; it clears quietly (System health shows when).
Busy moments it handles itself (📣 👻 🐢, a camera woken often, a long empty recording) are listed on System
health and reach your phone only if they last over 3 hours. A person the recording here missed is alerted
only if no alert for that visit had already reached your phone:

- 📣 4 or more alerts from one camera in 30 minutes.
- 👆 A tapped alert that took over 8 seconds, could not reach the home computer, or did not stay open.
- 🔗 Linked cameras that stayed off while a person was at the first camera or a vehicle pulled up.
- 🔔 The doorbell sound inside the house could not be played.
- 🥶 The app freezing for over 2 seconds, 5 or more times in an hour.
- 👻 2 or more person alerts in a day where neither the recording here nor the camera app's own shows a person (any detection of a person, even a weak one, counts as one).
- ⏱️ 3 or more nearly 10-minute recordings in two hours with nobody in them.
- 🐢 Picture checks slower than 0.7 s in 3 or more recordings in an hour.
- 🎞️ 3 or more recordings in an hour that ended with nothing recorded after every retry (a camera that sends no video is tried up to 5 times, and its linked cameras are woken meanwhile; a try that is recovered is not counted). The camera hub is restarted automatically after 5 minutes.
- 🔋 A battery camera woken 6 or more times in two hours by linked recordings, with what woke it.
- 🔐 5 or more wrong pairing or invite links in a day.
- ☁️ The backup removing clips under a week old to stay under its ceiling.
- 🧠 The app using over 1.5 GB of memory.
- 📺 2 or more live views from one camera in a day that dropped, never showed a picture, or took over 8 seconds (15 for a battery camera) to show one.

### Monthly recap by email

On the 1st of each month after 9 am the home computer emails a recap of the month: uptime, every
problem by kind, the longest ones, and how each camera, battery, the drive and the backup look right
now. It is sent through the neighborhood mailbox (the one set up for Nextdoor and Ring Neighbors
emails, using its app password). Put the address to send it to in `~/homecam/recap.json`:

```json
{ "to": "you@example.com" }
```

To send one now as a test: `node ~/homecam/dashboard/recap.js --now` (last 30 days).

## Watching a recording

Every live view is recorded too, from when you open it until you close it, and shows in Recent
activity as a 📺 **Live view** card for that camera. It never sends an alert.
If the camera's stream starts between whole pictures, or its first whole picture arrives damaged
over Wi-Fi, the first seconds decode to flat grey; those blank pictures are skipped (only in the
first few seconds), so the still picture and "Connecting…" stay up until the real picture arrives. When live view closes, the recording is repackaged in a couple of seconds into an ordinary video file, so it replays straight away.


Tap the picture to pause or play. The buttons on the picture are ⏸/▶, the speed button (it shows
the speed playing now: **1×**, or **2×** in blue; tap to switch, and it stays until tapped again,
also on the next recording) and ⛶ full view / **Small** back to the small view. The bar along the
bottom shows the time so far and the length; drag it to move through the recording. These stay on
screen in full view. The phone's own video controls are switched off, so nothing else pauses or
restarts the recording, and a long press never opens the phone's Copy / Look Up menu.

**Linked cameras.** In Camera settings → a camera → **Also record**, pick the cameras that should
record whenever this one sees something (a doorbell and the driveway, two sides of a yard). Links
work both ways. A recording then opens with a tab per linked camera, and when one ends, the linked
camera's recording of the same moment plays next by itself. Other cameras that happened to see
something in the same minute stay separate events.
Linked cameras start waking the moment the first camera reports motion, all at once. A cloud or
battery camera woken on demand sends its first picture about 3 seconds later (the maker's own
linked recordings show the same gap); only a camera that streams all the time can do better.
Each recording's start time is its first real frame, and the dashboard log has a `recorded ...
video from +N.Ns` line per recording showing how long that camera took.
Holding the picture switches to 2× and it stays at 2× after you let go (the speed button shows 2×); at 2×, a single tap on the picture goes back to normal speed, a double tap on the left or right side skips 10 seconds
back or forward, and a double tap in the middle zooms in there (again to zoom back out).
An update installed while you watch waits until you close the recording.

## Zooming in on a camera

Pinch the picture to zoom in (up to 5×) and drag with one finger to look around while zoomed. On
a camera's page or in the middle of a recording, a double tap zooms in, and another double tap zooms back out. A **N× · reset**
button appears while zoomed; tap it to go back to the whole picture. Each camera keeps its zoom
while the app stays open, so the snapshot refreshing or live view starting doesn't undo it. In a
recording, pinch on the middle of the picture; the video's own scrub bar hides while zoomed.

Only the picture zooms. Pinching the rest of the app is switched off, because a whole-page zoom on
a phone can leave the app stuck zoomed in. If an older version ever got stuck that way, close the
app fully and open it again.

This is a digital zoom of what the camera sends. Aiming the camera or changing its own field of
view is done on the camera itself or in the maker's app.

## Ring the doorbell inside the house

Menu → **Notifications** → **Doorbell inside the house** (admins). The home computer plays a ding-dong through
its own speaker when a doorbell is pressed. It is off until you turn it on.

1. Turn on **Ring inside** and choose how loud.
2. Tap **Play it now** and listen from the rooms where you usually are.
3. If it's too quiet there, move the computer, plug a speaker into it, or pair a Bluetooth speaker with it and
   make that its sound output (System Settings → Sound).

The chime raises and unmutes the speaker for those seconds, then puts it back. If the test says it could not be
played, build the small volume tool on the home computer (needs Apple's command line tools):
`clang -O2 -framework CoreAudio -o ~/homecam/speaker-volume scripts/speaker-volume.c`

On some computers macOS won't let the app change the volume at all. Then turn the computer's own volume up and
leave it up, and add `"fixed": true` to `~/homecam/chime.json`: the app stops touching the volume and plays the
chime itself softer or louder. It can't notice if someone turns that speaker down later, so check with
**Play it now** now and then.

### Or ring the chime already on your wall

Many wired doorbells can ring the house chime they are wired to, which needs nothing from the home computer. This is
set in the camera maker's app, not here. For Ring (other makers are similar): ☰ → **Devices** → your doorbell →
**Device Settings** → **In-home Chime Settings** → **Chime Type**: Mechanical (a real "ding-dong") or Digital
(electronic or a melody) → turn the chime toggle on → **Save**. Wait a few minutes, then press the doorbell. If it stays
silent, the doorbell may be wired past the chime (a power kit in bypass mode); that is a wiring change, with the
breaker off. Some wired models can't ring a house chime at all: check the maker's list. With this working, leave
**Ring inside** off. The maker's own plug-in chime works alongside either.

With the app open, a press fills the top of the screen for a minute and plays the same sound (touch the screen
once first; the phone's silent switch still applies). On the lock screen a web app can't choose its own sound,
so an iPhone plays its normal notification tone there.
