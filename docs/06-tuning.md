# 6. Tuning: make it fit your home

Everything works out of the box. This page is for when you want it quieter, longer, smaller or
more local. Most of it is in the app; a few storage settings live in one small file on the home
computer.

## Where each setting lives

| What | Where |
|---|---|
| Zones, sensitivity, what shows in the timeline, recording length, linked cameras, **Keep stream on** | ☰ → **Camera settings** → a camera (admins) |
| Which alerts, which cameras, quiet hours, pause, snooze | ☰ → **Notifications** (each phone its own) |
| Neighborhood sources, your area, local words, app buttons, Nextdoor / Ring Neighbors emails | **Around you** → **⚙ Set up** (admins) |
| Drive and cloud status, outside check | ☰ → **Recordings and backups** (admins) |
| How long things are kept, recording quality and length caps | `~/homecam/tuning.json` on the home computer (below) |
| Name, icon, accent color | `~/homecam/brand/` on the home computer (below) |

## Common fixes

**Too many alerts**
- Draw zones over the ground you care about and an *ignore* zone over the street or a neighbor's
  yard (Camera settings → Zones). People count where they touch the ground.
- Sensitivity **Low** skips small, far-away detections.
- In Notifications, turn off **Motion** and keep **People** and **Doorbell**. Plain motion still
  records; it just doesn't buzz.
- Quiet hours: pick the kinds still allowed through at night (for example doorbell only).
- Already built in: a "person" that does not move at all for 3 minutes (a car's edge, a coat on a
  chair, a statue in low sun) is learned as a still spot for that camera and ignored there for a week,
  so it stops alerting and holding recordings open. The first alert from a new spot still comes
  through. Someone who walks up is alerted on as they arrive, and a person in a different shape at
  that spot is not ignored.

**Missing people at night or far away**
- Sensitivity **High**, and check the zones aren't cutting off the path to the door.
- Turn on the camera's own night light or infrared in the maker's app if it has one.

**Recordings start late**
- Battery and cloud cameras need 2-4 seconds to wake. A wired camera can switch on
  **Keep stream on**: recordings then start the "Before the event" time (5 s by default) before the
  motion. It costs a steady stream all day (about 0.5-2 Mbit/s per camera), so turn it on where
  your internet plan allows.
- Not offered for cloud cameras such as Ring: they stop detecting motion while a stream is open,
  so a stream kept on all day means no motion events at all. For those, recordings start when the
  camera's own motion alert arrives.

**A battery camera drains fast**
- A battery camera in another camera's **Also record** records on every motion at that camera: about 45
  seconds for plain motion or a passing car (`HOMECAM_LINK_SHORT_S`), and the whole visit for a doorbell press,
  any person, or a vehicle that pulls up and stays still for 5 seconds (one parked there the whole time does
  not count). Below 30% battery (`HOMECAM_LINK_MIN_BATTERY`) it skips plain motion and passing cars until it
  has charged. A busy street means many recordings a day, so a camera without a solar panel needs charging
  more often; set the level to 101 to never wake for plain motion. If the picture checks fall behind or fail, the
  linked cameras are woken anyway, since nothing can rule a person out; if a linked camera's stream drops
  early, it is reopened (up to 3 times) while the first camera is still recording. Alerts never hold a battery camera's live
  picture open ahead of the tap.
- Check the camera maker's own app for a linked-cameras setting (Ring: the camera's **Linked
  Devices**). It wakes the linked cameras on every motion at the first camera, cars included, and
  this app cannot see or limit it. In the hub's event history those recordings show as
  `on_demand_link`. If you use this app's **Also record**, turn the maker's version off for battery
  cameras: one busy doorbell woke two battery cameras 80 to 160 times a day this way.
- Battery levels are logged hourly in `~/homecam/battery-history.json` (a year): compare the daily
  drop before and after a change, and against short winter days on solar charging.
- Turn off **Record on this computer** for it, or remove it from other cameras' **Also record**.
- Shorter **After the event** (5 or 10 s).
- Plain motion recordings stop at 5 minutes by themselves; only a person in view keeps one going.

**The computer's disk fills up**
- Plug in the archive drive: with it the computer keeps only the last 2 days.
- Lower `computerCacheDays` / `computerCacheGB` in `tuning.json`.

**Neighborhood posts from too far away, or missing**
- Draw your own area (below). Nearby incidents must fall inside it.
- Add your neighborhood name, streets, parks or schools under **Only very local**: news and police
  posts then show only when they name your town or one of these words.

## The tuning file

Create `~/homecam/tuning.json` on the home computer with only the lines you want to change, then
restart the dashboard (`launchctl kickstart -k gui/$(id -u)/app.homecam.dashboard`, or restart the
computer). Values outside the allowed range are moved to the nearest end of it.

```json
{
  "keepNothingHappenedDays": 30,
  "personMaxMinutes": 10
}
```

| Setting | Default | Range | What it does |
|---|---|---|---|
| `keepNothingHappenedDays` | 30 | 3-3650 | Days the archive drive keeps recordings where nothing was found (after the three checks in the [backup guide](04-backup-r2.md)). Events are kept as long as the drive allows. |
| `cloudKeepAllDays` | 14 | 1-365 | Days every clip stays in the offsite backup, once the drive holds it (30 if it does not). |
| `cloudKeepImportantDays` | 90 | 7-3650 | Days people and doorbell presses stay offsite, once the drive holds them (365 if it does not). |
| `cloudCapGB` | 100 | 1-10000 | Offsite size limit; oldest everyday clips go first, people last. Keeps the bill predictable. |
| `computerCacheDays` / `computerCacheGB` | 7 / 10 | 1-90 / 1-500 | Clips kept on the computer itself when no drive is plugged in. |
| `computerCacheDaysWithDrive` / `computerCacheGBWithDrive` | 2 / 2 | 1-30 / 1-100 | The same while the drive is plugged in. |
| `plainMotionMaxMinutes` | 5 | 1-10 | Longest recording when no person is in view. |
| `personMaxMinutes` | 10 | 1-30 | Longest recording while a person is in view; a new one starts if they stay. |
| `recordingKbps` | 3000 | 500-8000 | Recording quality. 3000 suits 1080p; lower saves space and upload. |
| `cloudUploadKbps` | 2000 | 300-100000 | Pace of the offsite backup, in kbit/s (a quarter of it while someone is watching). About a third of your upload speed leaves room for live view and the cameras. |

## Your own look

Put your name and icon in `~/homecam/brand/` (see [Make it your own app](05-your-own-app.md#your-own-name-and-logo)):

```json
{ "name": "Maple House", "short_name": "Maple", "accent": "#2fbf71" }
```

- `name`: shown at the top and in the app switcher. `short_name`: the label under the home-screen
  icon (under ~12 characters).
- `accent`: the color of buttons and highlights, as `#RRGGBB`. Pick one that reads well on dark gray.
- Icons: `apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png`. Start from
  `dashboard/icons/icon.svg` and keep it simple: one symbol or letter on a solid color, no text.

The page picks up changes on its next load; phones keep the old home-screen icon until you remove
it and add it again.

## Neighborhood setup, start to finish

1. **Around you → ⚙ Set up → 📍 Use this phone's location.** Rounded to about 1 km, kept on the
   home computer. This fills in your town.
2. **Your neighborhood area → ✏️ Draw area** (also in the menu under Settings → 🗺️ Neighborhood area). A map opens with a circle around home. Drag the dots
   to your streets, add dots with **＋ Add a dot** for curves, **Save area**. Tip: match the area
   you use in your neighborhood app, so both agree on what's "nearby".
3. **Sources:** keep weather and police/city alerts on; turn on CHP incidents (California), fires
   and earthquakes as you like. Once an area is drawn, the feed and its history keep only what
   happened inside it: news that names a street inside the area, CHP incidents placed inside it,
   and a wildfire or strong quake close enough to reach home. Police and city posts of your town
   and the towns your area reaches into all show, but buzz Key phones only when they name a street
   inside the area.
4. **Only very local:** add your neighborhood's name and a few streets or landmarks.
5. **Neighborhood apps:** add buttons for the apps you use, with their normal web address
   (`https://…`), so the button opens the app's own page rather than its home screen.
6. **Nextdoor and Ring Neighbors posts** (optional): a separate mailbox gets their emails and the
   home computer reads it ([steps](05-your-own-app.md#set-up-around-you-your-neighborhood-feed)).
   Nextdoor can email crime and safety posts as they happen; Ring only sends a weekly round-up by
   email. For Ring Neighbors posts as they happen, a Mac can read the Neighbors website through
   Safari instead ([steps](05-your-own-app.md#set-up-around-you-your-neighborhood-feed)).
7. **Send a test alert** at the bottom of setup. It appears in the feed and in Alert history, and
   buzzes every phone with neighborhood alerts on.

By default only reports of crime, suspicious activity or danger inside your area buzz phones;
everything else stays in the feed, quietly. Each phone can change that under ☰ → Notifications →
Local safety: **Key** (that default), **All** (every new post) or **None**. Nextdoor, Ring Neighbors
and news show only crime and suspicious activity; police and CHP posts all show, except pet and
everyday ones.
