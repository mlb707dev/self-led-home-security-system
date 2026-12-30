<p align="center">
  <img src="dashboard/icons/icon-512.png" alt="Self-Led Home Security System logo" width="140">
</p>

<h1 align="center">Self-Led Home Security System</h1>

**Turn a spare laptop into a free, private home security system and drop the cloud camera subscription.**

## What you gain

When the subscription lapses you lose nothing that matters, and you gain a system that is faster, sharper and yours.

| | Typical cloud plan | This project |
|---|---|---|
| **Alerts** | Every motion, or nothing, so many people end up snoozing them | People and doorbell presses only, shaped by zones, sensitivity, quiet hours and each phone's own preferences |
| **Speed** | Smart alerts usually wait for the cloud to analyse the clip | People are flagged from the live picture within seconds |
| **Every alert** | Opens the app | Motion and people open the recording of that exact event, even hours later; a camera down opens what happened, since when and why; 30-day alert history |
| **Scorecard** | Not offered | Per camera: share of the maker's motion caught here, seconds to alert, seconds to live |
| **Search** | Scroll and filter | Plain-language search, on the device: *"people last 24 hrs"*, *"cars in driveway today"*; star any recording to keep it for good and filter by ⭐ Starred |
| **Neighborhood** | One app's feed at a time | One newest-first feed from weather, police and city alerts, Nextdoor and Ring Neighbors posts (from their emails), local news and your own feeds, each post tagged by source and linking to the original; break-ins, theft and danger alert at any hour, lost-pet and everyday posts stay quiet; snooze it alone and search a year of history |
| **Related cameras** | Set in the maker's app | Any camera can bring others into the recording; the player plays the linked cameras one after another as one incident |
| **History** | Weeks to months, in someone else's cloud | Years on your own drive, plus an encrypted offsite copy |
| **Privacy** | Clips analysed in the maker's cloud | Detection at home; backups encrypted before they leave |
| **Cost** | A yearly fee, per home or per camera | **$0** |

Many camera plans charge a yearly fee, often more per camera or per home than people expect, just to record clips and run "smart" alerts. This project does the same job at home, on hardware you already own, with open-source software:

- 📺 **Live view, motion alerts and doorbell alerts**, through [Scrypted](https://github.com/koush/scrypted), an open-source camera hub (similar tools: Home Assistant, Frigate)
- 🧠 **Smart detection on the device**: person, package, vehicle and animal (OpenVINO on Intel, CoreML on Apple Silicon, or a similar local detector)
- 🔔 **Alerts with judgment**: people and doorbell presses within seconds, shaped by each camera's zones and sensitivity and by each phone's own preferences, quiet hours and pause. Every alert opens the recording behind it, and a 30-day alert history keeps the record
- 🏘️ **Neighborhood awareness**: one newest-first feed of weather warnings, police and city alerts (Nixle), Nextdoor and Ring Neighbors posts (from their emails), local news and any feeds you add, refreshed every minute, with each post linking back to its source. Break-ins, theft, suspicious activity and other danger come through at any hour; lost-pet notices and everyday posts stay in the feed, unannounced
- 🎬 **Motion-triggered recording** with ffmpeg, so there's no paid NVR add-on
- 💾 **Years of local history** on any USB drive
- ☁️ **Encrypted offsite backup** of every clip, sent first, to Cloudflare R2 or any similar S3-compatible storage (Backblaze B2, Amazon S3, Wasabi), for a few dollars a year
- 🔒 **No port forwarding, no cloud AI, no subscription**

> **Status:** beta, in daily use ✅ · recording, detection, alerts, dashboard and backup all running. Next up, in order: run without login, a gap backstop from the camera maker's event history, then detection and package logic ([roadmap](docs/roadmap.md)). A weekly scorecard in System health measures each change.

## What you need

- **Any spare laptop or desktop** that runs Node 22: Mac, Linux or Windows. These guides use macOS.
  *Built and tested on an older dual-core laptop with 8 GB of memory, wiped clean and dedicated to this one job. If that runs it comfortably, almost anything newer will.*
- **Cameras Scrypted can work with**: popular brands such as Ring, Arlo, Eufy, Google Nest, Wyze, Reolink, Blink and Amcrest, plus any ONVIF/RTSP or HomeKit camera. Support differs by brand and model, so check yours first (see [Check your cameras](#check-your-cameras)).
- **Optional:** a USB drive (2 TB is plenty) for years of clips, and a free Cloudflare account (or another S3-compatible storage provider) for offsite backup.

## Why run it at home instead of in the cloud?

Video is heavy, constant and private. Serverless and web-hosting platforms are built for short requests, not for streaming cameras around the clock, and their storage is priced for web assets. A machine at home writing to a local disk costs nothing per month. Only the events that matter go offsite.

## Cost

| | Typical cloud plan | This project |
|---|---|---|
| Subscription | yearly fee, per home or per camera | **$0** |
| Software | included | **$0** (open source) |
| Computer | — | a spare one you already own |
| Local storage | — | 2 TB SSD, one-time ~$100–150 (optional) |
| Offsite backup | included | **$0–16/yr** (10 GB free, hard cap at 100 GB, makes its own room) |
| Power | — | a laptop at idle draws a few watts |

## Architecture

```
 Cameras ──▶ Scrypted (camera plugins) on the home computer
                │
                ├─ motion / doorbell ─▶ ffmpeg recorder ─▶ clip on the computer (last 2 days with a drive, 7 without)
                │                                              │
                ├─ OpenVINO / CoreML labels                    ├─▶ 1. encrypted upload ─▶ S3 storage
                │   (person · vehicle · animal)                │      (Cloudflare R2, Backblaze B2 or similar;
                │                                              │       people 90 days, the rest 14)
                ▼                                              └─▶ 2. USB drive (years)
           events log + dashboard
```

Remote viewing from your phone goes through [Tailscale](https://tailscale.com) or a similar private network (ZeroTier, a WireGuard VPN), so no ports are opened on your router.

**A note on cloud cameras:** some brands don't offer a local stream, so live video and events still pass through the maker's cloud even when this project shows them. For a fully offline setup, pair it with local RTSP cameras and Frigate; see the [roadmap](docs/roadmap.md).

## Check your cameras

Every brand and model behaves differently, and plugins change over time. Before you rely on this, run your own checks for each camera you own:

- **Plugin support**: is there a maintained Scrypted plugin for the brand, and does it list your model?
- **Live view**: does it open reliably, and how long does a sleeping camera take to wake?
- **Two-way audio**: can you talk through the camera speaker from the dashboard?
- **Sirens and lights**: are they exposed as switches you can control?
- **Clip history**: does the maker keep recordings only on a paid plan? Does the plugin let you download them?
- **Battery vs wired**: battery cameras sleep and report fewer events; avoid keeping their streams open.
- **Local vs cloud**: does video stay on your network, or travel through the maker's servers?
- **Alerts**: walk past each camera and compare against the maker's own app for a day ([verify alerts](docs/03-verify-alerts.md)).

## Quick start (macOS)

```bash
git clone https://github.com/mlb707dev/self-led-home-security-system.git && cd self-led-home-security-system
sudo bash scripts/admin-setup.sh     # always-on power profile, quiet system, firewall
bash scripts/install-scrypted.sh     # private Node 22 + Scrypted, no Homebrew needed
bash scripts/install-agents.sh       # start Scrypted + event logger in the background
```

Your dashboard is at `http://<computer-name>.local:8090`; it stays locked until you pair a device (see [security](docs/security.md)). Open `https://<computer-name>.local:10443` from another device on your network and follow [the Scrypted guide](docs/02-scrypted-cameras.md).

## Guides

1. [Prepare the computer](docs/01-prepare-mac.md): wipe, strip down, keep it cool, protect the battery
2. [Install Scrypted and connect cameras](docs/02-scrypted-cameras.md)
3. [Verify alerts](docs/03-verify-alerts.md): prove every event arrives before you cancel anything
4. [Backups: USB drive and offsite (Cloudflare R2 or similar)](docs/04-backup-r2.md)
5. [Make it your own app](docs/05-your-own-app.md): home screen, your own name and logo, optional native app
6. [Tuning](docs/06-tuning.md): quieter alerts, longer or shorter keeping, your own look, neighborhood setup start to finish
6. [Security checklist](docs/security.md)
7. [Roadmap](docs/roadmap.md)

## Repo layout

```
scripts/admin-setup.sh       one-time sudo setup: power, Spotlight, updates, firewall (+ optional cleanup)
scripts/install-scrypted.sh  checksum-verified Node 22 + Scrypted under ~/homecam
scripts/install-agents.sh    installs the launchd agents for the current user
scripts/event-watch.sh       timestamps every motion/doorbell event into events.log
dashboard/                   phone-first camera app: tiles, live view, event timeline (dependency-free Node server + one page) on :8090
launchd/*.plist              agent templates (__HOME__ is filled in on install)
```

## License

MIT. See [LICENSE](LICENSE). Product names are trademarks of their owners. This project is not affiliated with any of them.
