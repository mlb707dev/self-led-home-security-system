# 4. Backups: local drive and offsite

Two layers:

| Layer | What | How long |
|---|---|---|
| Local USB drive (any size; 2 TB is plenty) | every clip, with its thumbnail and labels, plus a nightly copy of settings | years; oldest days roll off when the drive is nearly full |
| Cloudflare R2, or similar S3-compatible storage (Backblaze B2, Amazon S3, Wasabi) | every clip, sent first; people and doorbell presses kept longer | 14 days for everything, 90 days for people and doorbell presses |

Without a drive, only the newest clips are kept on the Mac's internal disk (the last 7 days, at most
10 GB). With the drive plugged in, the internal disk keeps just the last 2 days (at most 2 GB) for
quick playback; older clips play straight from the drive. A clip leaves the internal disk only once
its copy on the drive is complete and the cloud backup has it.

## Local drive setup (✅ built in)

1. Plug the drive into the camera Mac. In Disk Utility, erase it as **APFS** (this deletes what is on it) and give it a simple name, e.g. `Camera Backup`.
2. On the camera Mac, create the archive folder and its marker file, then tell the dashboard where it is:
   ```bash
   mkdir -p "/Volumes/Camera Backup/homecam"
   touch "/Volumes/Camera Backup/homecam/.homecam-archive" "/Volumes/Camera Backup/.metadata_never_index"
   echo '{"path":"/Volumes/Camera Backup/homecam"}' > ~/homecam/archive.json
   ```
3. Within 5 minutes clips start copying. **Customize** shows "💾 Recording drive" with the clip count and free space.

What lands on the drive:

- `clips/YYYY/MM/DD/<camera> HH-MM-SS <id>.mp4` (and `.jpg` thumbnail): every downloaded recording, readable on any Mac.
- `index.log`: one line per clip with camera, time and labels (person, vehicle, animal).
- `settings/<date>/`: a nightly copy of cameras, camera settings, local-alert setup, branding and the clip list. The last 14 nights are kept. Passwords, sign-in keys and the camera service's database are **never** copied to the drive.

Safety: if the drive is unplugged, nothing is written (the marker file is missing), so the internal disk never fills up by accident. Clips that have left the Mac's short cache play straight from the drive. When less than 8% of the drive is free, the oldest days are deleted first (a last resort; the rules below keep it from happening).

**What is kept, and for how long** (nightly between 2 and 6 AM, shown under ☰ → Recordings and backups):

- **Events** (a person, vehicle or animal, or a doorbell press) are kept as long as the drive allows.
- **Nothing happened** (plain motion, live views) is removed after 30 days, and only when three
  checks all find nothing: (1) no labels and not a doorbell press; (2) no alert and no event on any
  camera within 2 minutes; (3) a last look at one picture every second, with a lower bar than normal
  labelling. Anything found keeps the recording for good and adds its new labels to `index.log`.
  A check that can't run keeps the recording too.
- **Space:** the drive is never filled past 80%. Above that, nothing-happened recordings older than
  a week go first (same checks), then the oldest events, until it is back under 75%. This only
  happens when recordings are at least half of what is on the drive, so other files never cost
  you events.
- Every removal is written to `removed.log` on the drive (which recording, when, why).
- Change the 30 days with `HOMECAM_ARCHIVE_PLAIN_DAYS` in the dashboard's launchd job.

## Why Cloudflare R2 (or similar)

There is no charge for downloads, the first 10 GB per month is free, and storage beyond that costs $0.015/GB-month. An Infrequent Access class makes older clips cheaper. Backblaze B2, Amazon S3 and Wasabi work too: any storage that speaks the S3 protocol.

## Bucket setup (Cloudflare shown; other providers have the same steps)

1. R2 → Create bucket:
   - Name: something like `camera-backup`.
   - Location hint: nearest region.
   - Default storage class: Standard.
2. Settings:
   - Keep **public access disabled**.
   - Keep **no public r2.dev URL**.
3. Lifecycle rules:
   - `keep-12-months`, limited to the prefix `keep/`: transition to **Infrequent Access after 30 days**, **delete after 365 days**. Limit it to `keep/` so it never touches starred recordings (`star/`).
   - Keep the default rule that aborts unfinished multipart uploads after 7 days.
4. API token: R2 → Manage API tokens → **Object Read & Write, scoped to this one bucket only**. Paste it into the app's **Recordings and backups** screen (below). Never put it in a repo or a chat.

## Upload (✅ built in)

Offsite comes **first**: every clip is sent the moment it lands on the camera computer, before labelling and before the archive drive. If the computer is stolen or burns, the clips are already out.

- `recent/<id>.hce`: every clip, removed after **14 days**.
- `keep/<id>.hce`: people and doorbell presses, removed after **90 days**. Once labels arrive, the storage service copies the clip over from `recent/` itself (nothing is sent again) and the `recent/` copy is removed, so no clip is stored twice.
- `star/<id>.hce`: recordings someone starred (⭐ in the player), kept until they are unstarred, however old.
- `thumb/<id>.hce`: each backed-up clip's picture for the Activity list, removed with its last clip copy.
- `settings/latest.hcs` (plus a dated copy kept 30 days): the app's settings, people and their sign-in links, phones' notification subscriptions, Around you, alert and outage history, and the list of recordings. Sent hourly when something changed (or **Back up settings now**). Never the camera hub's own login, since a new hub has its own.
- **Encrypted on the computer** (AES-256-GCM) before upload, so the provider only stores ciphertext. The key lives on the camera computer. Without it, nobody can open the backups.
- **Paced, so it never fills your internet upload.** Clips go out at about 2 Mbit/s (`cloudUploadKbps` in [tuning](06-tuning.md)), and at a quarter of that while someone is watching live or playing a recording. Sending at full speed right after motion made live view and playback stall on the phone, and Wi-Fi cameras that also send to their maker's cloud (Ring, for one) dropped their own picture to low resolution. Set it to roughly a third of your measured upload speed.
- **Big recordings go up in 16 MB pieces**, each retried on its own (4 tries), so one dropped connection doesn't restart a 200 MB upload; an unfinished upload is cleared off the service.
- **One copy per visit.** When the camera maker's recording covers a visit from start to end, this computer's own copy of it leaves the backup: the maker's is smaller, starts earlier, and has none of the smears a weak Wi-Fi link leaves. Visits with a person or a doorbell press keep both.
- **Smaller after a day.** Clips go out at full size first. A day later, any copy over about 2 Mbit/s is replaced with a smaller one (same picture size, H.264, about 1.5 Mbit/s), only after it is checked to be the same length and look the same. This runs one clip at a time, and stops the moment a camera records or someone is watching. The drive keeps the original.
- **100 GB ceiling that makes its own room.** Over 90% full, the oldest everyday clips go first, then vehicles, then people, down to 85%, so new recordings always go out and the bill cannot grow. Starred copies are never removed. You are told only if it reaches people under 40 days old or anything else under 4 days.
- **The drive is checked first.** With a drive set up, nothing leaves the backup early unless the drive holds the same recording at the same size. Without a drive, clips keep the longer limits (30 days, people 12 months), and people are never removed to make room.
- Works with any S3-compatible storage (R2, Backblaze B2, S3). No extra software to install.

Setup: create the bucket and its **Object Read & Write** key as above, then in the app open **☰ → Recordings and backups** and paste the endpoint (for R2: `https://<account id>.r2.cloudflarestorage.com`), bucket name, access key ID and secret. The app sends a test file before saving, and the key is stored only on the camera computer.

## Recovery kit (do this once)

In the app: **☰ → Recordings and backups → Recovery kit**. The kit is one line (starting `HCKIT1-`) holding the bucket details and the key, everything a new computer needs. Save it in a password manager, for example the iPhone Passwords app or 1Password (or similar): tap **Copy**, add a new entry named "Home security recovery kit" and paste it as the password, then tap **I saved it**. The screen keeps reminding you until you do.

Anyone with the kit can open the recordings, so keep it only in the password manager.

## Restore

**A new or wiped home computer:** set it up with the earlier guides (camera hub, then this app) and sign in as admin. Then go to **☰ → Recordings and backups → Restore from backup** and fill in the kit from your password manager (the field accepts autofill). The app:

1. checks the kit against the bucket,
2. reads the newest settings backup,
3. sets the current files aside in `~/homecam/before-restore-<time>/`, and
4. restarts.

After the restart, you get back:

- cameras' settings,
- people and their personal links,
- phones' alerts (no re-subscribing),
- Around you, and
- history.

Activity lists the recordings again, and each one comes back from the cloud the first time it's played (it starts playing while it downloads).

**On any computer, without the app** (Node installed):

```
node scripts/cloud-restore.js <kit> --all <folder>
```

This downloads every recording as `<camera> <date time>.mp4`, and puts the settings backup in `<folder>/settings/`.

**Single files:** download `.hce` files from the provider's web console, then run `node scripts/cloud-restore.js <recovery key> <file.hce>`.

## Expected cost

Measure your own home: clip sizes vary a lot. Several cameras facing a busy street can make 7 to 8 GB a day at full size. One copy per visit and smaller copies bring that to about 3 GB, and the ceiling holds it under 100 GB, which is less than $2 a month at the storage price above (after the free 10 GB).

## When an upload fails

A slow or dropped upload is retried by itself (1, 2, 4, then every 5 minutes) while newer clips
keep going, and long recordings get as much time as their size needs. Storage services sometimes
refuse one file for a while with their own "internal error" (500); that clears by itself and is
not alerted. The "Offsite backup is failing" alert only comes when the backup has really stopped:
every upload failing for 30 minutes, several clips failing with nothing sent for 30 minutes, or
one clip still refused after 6 hours. A clip whose copy is no longer needed (it was removed from
the computer, or its permanent copy went up so its 30-day copy is not sent) leaves the retry list at
once, so it can never hold the alert open. Then check the computer's internet connection and the
bucket's access key. Every clip stays on the computer and the drive meanwhile; the clips
being retried and their error are in `/health/detail` (`cloud.failing`) and the app's log.
