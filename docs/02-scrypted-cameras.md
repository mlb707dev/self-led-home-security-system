# 2. Install Scrypted and connect cameras

## Install (no Homebrew, no sudo)

```bash
bash scripts/install-scrypted.sh   # private Node 22 in ~/homecam/node, Scrypted in ~/.scrypted
bash scripts/install-agents.sh     # starts Scrypted + the event logger via launchd
```

What the install script does:
- **Downloads Node 22 from nodejs.org** and verifies it against the official `SHASUMS256.txt` before unpacking. It also prints the code-signing team ID; official Node builds are signed by `HX7739G8FX`.
- **Keeps Node private** under `~/homecam/node`, so nothing system-wide changes.
- **Runs `npx scrypted@latest install-server`.**

The launchd agent runs `npx scrypted serve` with these settings:
- `KeepAlive` restarts it after a crash.
- Background priority (`Nice 5`).
- `NODE_OPTIONS=--dns-result-order=ipv4first`, which avoids slow IPv6 lookups on some home routers.

## First sign-in

From another device on your network, open `https://<computer-name>.local:10443`. Accept the self-signed certificate, then create the admin account.

> **macOS 15+ tip:** on the device you're browsing *from*, each browser needs System Settings → Privacy & Security → **Local Network** turned on. Without it, Chrome shows `ERR_ADDRESS_UNREACHABLE` even though Safari works.

## Connect cameras

Go to **Plugins**, search for your camera brand and install the matching plugin. Scrypted has plugins for many popular brands, for example Ring, Arlo, Eufy, Google Nest, Wyze, Reolink, Blink and Amcrest, plus generic ONVIF, RTSP and HomeKit support. Plugins are community-maintained and change over time, so check the plugin page for your exact model.

General tips for cloud-account brands:
1. Sign in with your camera account inside the plugin, then enter the 2FA code the maker sends you.
2. Some plugins keep showing an old "Login failed" or 2FA banner after a successful login. Check the plugin log, not the banner.
3. The maker may email you a "new sign-in" alert, sometimes naming a phone app. That is usually the plugin. Check that the IP in the email matches your home's public IP, and leave the plugin listed under the account's authorized devices.
4. Your cameras appear as Scrypted devices.

Wired RTSP/ONVIF cameras give you a fully local stream with no account at all.

### Run your own checks per brand and model

Do not assume a feature works because the brand is listed. For each camera, test and note:

| Check | What to look for |
|---|---|
| Plugin support | A maintained plugin that names your model |
| Live view | Opens reliably; how long a sleeping camera takes to wake |
| Two-way audio | Your voice plays on the camera speaker |
| Sirens / lights | Exposed as switches you can turn on and off |
| Clip history | Whether recordings need the maker's paid plan, and whether the plugin can fetch them |
| Battery vs wired | Battery cameras sleep, report fewer events and should not be streamed all day |
| Local vs cloud | Whether video stays on your network or passes through the maker's servers |
| Alerts | Every motion and doorbell event the maker's app shows also reaches Scrypted |

## Rebroadcast

The **Rebroadcast** plugin turns each camera into a local RTSP stream that the recorder reads.

- For battery or cloud cameras, **turn prebuffer off**. Prebuffering holds a stream open around the clock, which drains batteries and pulls constant video through the maker's cloud.
- For wired RTSP cameras, prebuffer is fine and gives you a few seconds of video from before each event.

## Smart detection (free, on the device)

- **OpenVINO** on Intel, or **CoreML** on Apple Silicon, does the object detection (any similar Scrypted detection plugin works too).
- **Video Analysis** adds motion zones and runs detection.

On modest hardware, run detection only on event frames, never continuously. A dual-core laptop can handle event-only detection for a house full of cameras.

## Event labels on the dashboard

With an object-detection plugin installed (OpenVINO on Intel, CoreML on Apple Silicon), the dashboard's labeler checks each new camera clip: it samples about a dozen frames, tags the event **person**, **vehicle** or **animal**, and keeps a small thumbnail. Vehicles that stay in the same spot for the whole clip (parked cars) are ignored. Labels power the People / Vehicles / Animals filters and searches like "deliveries recently". Clips from cameras that fire together are grouped into one incident, and tapping an event plays its recording in the app. Everything runs on the camera computer. For cloud cameras, the maker's clip history usually needs their paid plan. The dashboard's own recorder doesn't: on each motion or doorbell event it records the camera's live stream itself, so clips, labels and playback keep working without the plan. A recording runs until motion ends plus the camera's "after" time, and at least as long as the maker's own clip (about 2 minutes on wired cameras; 95 seconds on battery cameras, to spare the battery). If the camera's picture arrives damaged, its linked cameras are woken at once. With nothing but motion it stops at 5 minutes (wind or rain shouldn't run a battery camera down); while a person is in view it keeps going up to 10 minutes, and if they're still there a new recording starts right away. Each camera has a **Record on this computer** switch in Camera settings (turn it off to spare a battery camera). A battery camera brought in by another camera's **Also record** is woken only for a doorbell press or once a person is seen, not for plain motion. Wired cameras also have **Keep stream on**: the app turns on the camera's prebuffer in Scrypted's Rebroadcast plugin (Prebuffered Streams), and each recording then starts the camera's "Before the event" seconds before the motion instead of a few seconds after it. It keeps a steady stream from the camera all day, about the data of leaving live view open (for a cloud camera, roughly 0.5–2 Mbit/s each way, depending on the camera). Turning the switch off turns the prebuffer off again.

## Skipped on purpose

- **Scrypted NVR** is a paid add-on. This project brings its own ffmpeg recorder.
- **Cloud AI captions** cost money per event and add only a text description. Detection stays local and free.

## Live tiles on the dashboard

The dashboard shows a snapshot tile per camera (refreshed once a minute, so battery cameras aren't woken more often) and opens Scrypted's live view when you tap a tile. It needs its own Scrypted user:

1. Create a random password on the camera computer, readable only by you, and copy it:
   ```bash
   umask 077; LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24 > ~/homecam/.dashboard-cred; pbcopy < ~/homecam/.dashboard-cred
   ```
2. In Scrypted → Settings → Users, add a user named `dashboard` and paste that password.
3. Restart the dashboard: `launchctl kickstart -k gui/$(id -u)/app.homecam.dashboard`.
