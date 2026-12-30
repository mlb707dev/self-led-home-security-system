# Roadmap

## Done ✅

- Always-on setup for an older laptop: power, heat and battery protection
- Scrypted installed without Homebrew or sudo, supervised by launchd
- Cloud camera integration through Scrypted plugins (including sign-in with 2FA); Rebroadcast streams for every camera
- Event logger, with live motion events verified
- Dashboard v1: camera cards, motion/doorbell timeline, filters and search, auto-refresh
- Live snapshot tiles with tap-through to live view (via a dedicated Scrypted user)
- Customize: reorder and hide cameras, tile size, show/hide recent activity (saved on the home computer for every device)
- Dashboard lock (paired devices only) and a Devices section: online status, battery, model, last event, and a warning when a camera has gone quiet
- Private offsite bucket (Cloudflare R2 or similar S3-compatible storage) with lifecycle rules (move to Infrequent Access at 30 days, delete at 365 days)

- Weekly scorecard in System health: this week against last week for alert speed, recording start, missed motion, battery use, live view problems and uptime, with one short push each Monday

## In progress ⏳

**Order of work:** 1 (run without login), then 5 (gap backstop), then 2 (detection) and 4 (package logic). The side-by-side period (9) should end with one clean week on the scorecard before the cloud plan renews. Every change is judged by whether the weekly scorecard numbers moved.


1. **Run without login.** Move Scrypted, the recorder and the logger to LaunchDaemons so everything returns after a power loss.
2. **Detection.** Motion zones for each camera. Person, package, vehicle and animal detection on event frames.
3. **Recorder ✅.** On each motion or doorbell event the dashboard opens the camera's stream, records it with the Mac's hardware encoder until motion ends plus the camera's "after" time, makes a thumbnail, labels it and copies it to the archive drive. Cloud and battery cameras need a few seconds to wake, so the first seconds of an event can be missed (about 3 seconds for a cloud battery camera, measured; clip times are stamped from the first real frame). Recordings run up to 10 minutes while a person is in view and continue in a new one if they stay (plain motion stops at 5). A wired camera can **Keep stream on** (Camera settings): the camera hub's prebuffer then holds the last seconds of video, so its recordings start the "Before the event" time (default 5 s) before the motion. Battery cameras can't stream all day; for them the first seconds come only from the maker's own cloud clip.
4. **Package logic.** Compare before-and-after doorbell snapshots to tell "package arrived" from "package picked up".
5. **Gap backstop.** Compare against the camera maker's event history and fill in anything the live feed missed (for example a camera whose alerts are snoozed).
6. **Alert rules ✅.** Zones and sensitivity per camera; alert types, cameras, quiet hours and pause per phone. People and animals alert from the live picture within seconds, vehicles once the clip confirms they moved. Local reports are screened, so crime, suspicious activity and danger come through while lost-pet and routine posts do not. Each alert opens its recording, and the alert history keeps 30 days. Still to do: time-based rules such as "person on the porch after 10 pm".
7. **Dashboard.** A phone-first web app served from the home computer: live tiles, an event timeline with thumbnails, playback and search. You reach it from your phone over Tailscale (or a similar private network), can install it to the home screen, and get push alerts.
8. **Backup ✅.** Every clip is encrypted and sent offsite first (Cloudflare R2 or similar), then copied to a USB drive; 100 GB cap that makes its own room (oldest and least important first, only what the drive holds), one copy per visit, and smaller copies after a day.
9. **Side-by-side period.** Run alongside the existing cloud plan for a few weeks, then switch. While both record, the timeline shows the maker's copy of each event and hides this computer's duplicate; once the plan ends, this computer's clips show on their own.

## Later

- A fully local path with RTSP/ONVIF cameras (Reolink, Amcrest, Ubiquiti or similar) and a local recorder like Frigate, which keeps working without the maker's cloud or an internet connection.
