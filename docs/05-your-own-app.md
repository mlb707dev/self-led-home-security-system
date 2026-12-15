# 5. Make it your own app

The dashboard is a web app, so every phone in the house can run it full-screen from its home
screen, with your own name and logo. No app store needed. Each step here is optional.

## Add it to the home screen

Always open the dashboard's **secure address** first (with Tailscale or a similar private network, e.g. `https://<computer>.<tailnet>.ts.net`),
then pair the phone once if asked.

- **iPhone / iPad (Safari):** tap **Share** → **Add to Home Screen** → **Add**.
- **Android (Chrome):** tap **⋮** → **Install app** (or **Add to Home screen**).
- **Mac (Safari 17+):** **File** → **Add to Dock**. **Chrome / Edge:** the install icon in the address bar.

It then opens full-screen, without the browser's address bar, and remembers the pairing.

**Seeing an address bar at the top?** The icon was saved from a different address than the one
the app now uses (for example an IP address that now forwards to the secure address), or the page
was opened in the browser instead of from the icon. Delete the icon, open the secure address in
the browser, and add it to the home screen again.

## Your own name and logo

Branding lives only on the home computer, so your name and logo never end up in a public repo.
Create a folder `~/homecam/brand/` on the camera computer with:

| File | What it is |
|---|---|
| `brand.json` | `{"name": "Smith Home", "short_name": "Home"}`: full name, and the label under the icon (keep it under ~12 characters) |
| `apple-touch-icon.png` | 180 × 180, used by iPhone and iPad |
| `icon-192.png` | 192 × 192, used by Android and browsers |
| `icon-512.png` | 512 × 512, used for install screens and splash |

Optional extras in `brand.json`:

- `"accent": "#2fbf71"`: the color of buttons and highlights (`#RRGGBB`).
- `"maker_app": "the Acme app"`: the camera maker's app name, shown in "use … as a backup" messages.
- `"neighborhood_url": "https://…"`: adds a Neighborhood card linking to your area's community safety
  page or your camera maker's neighborhood feed. Left out, the card is hidden.

Any file you leave out falls back to the generic name and icons in `dashboard/icons/`.

### Making the icons

1. Start from `dashboard/icons/icon.svg`. It's plain text: open it in any editor or a design tool
   (Figma, Inkscape, Affinity, Illustrator) and change the colors or add a letter or symbol.
   Use a square, full-bleed design without transparency or rounded corners: the phone rounds the corners itself.
2. Export a 1024 × 1024 PNG, then make the three sizes. On a Mac, with no extra software:

   ```bash
   cd ~/homecam/brand
   sips -z 512 512 logo-1024.png --out icon-512.png
   sips -z 192 192 logo-1024.png --out icon-192.png
   sips -z 180 180 logo-1024.png --out apple-touch-icon.png
   ```

3. Restart the dashboard: `launchctl kickstart -k gui/$(id -u)/app.homecam.dashboard`.
4. Phones cache icons: delete the home screen icon and add it again to see the new one.

## Set up "Around you" (your neighborhood feed)

"Around you" is one feed of what's happening nearby, newest first, from every source. Each post
is tagged with where it came from and opens the original so you can read more or join in there.
The home computer fetches everything, so phones never contact these sites.

1. In the app, open **Around you** and tap **⚙ Set up** (admins only).
2. Tap **📍 Use this phone's location**. It is rounded to about 1 km and kept only on the home
   computer. This fills in your town, which the other sources use.
3. Choose the sources:
   - **⚠️ Weather and emergency alerts** from the US National Weather Service, warnings only
     (severe or extreme); everyday advisories are left out.
   - **🚓 Police and city alerts** posted to [Nixle](https://local.nixle.com) by agencies in your
     town. Many US police departments post road closures, evacuations and safety notices there.
     Some towns rarely post, so the sources below fill in.
   - **🚔 CHP incidents nearby** (California): collisions, hit-and-runs, fires, pursuits and police
     activity within about 4 km, from the California Highway Patrol's public incident feed. Debris,
     breakdowns and assists are left out. Only danger (fire, shots, pursuit, wrong-way driver,
     hit-and-run) buzzes phones; collisions show quietly.
   - **🔥 Wildfires** (California): CAL FIRE active fires within 40 km; phones buzz within 15 km.
   - **🌐 Earthquakes**: USGS, magnitude 3 or more within 60 km; phones buzz at 4.5 or more within
     40 km.
   - **📰 Local safety news** (off unless you switch it on). A story shows only when it names a
     street inside your drawn area (or one of your **Only very local** words); town-wide stories
     are left out, so most days there are none. Only safety stories count: crime, crashes, fires,
     missing people, floods and other danger.
   - **Local feeds**: add any RSS feed (city news, school district, local paper).
4. Under **Only very local**, add your neighborhood, nearby streets, parks or schools. Without a
   drawn area, news and police posts show only when they name your town or one of these words.
   With a drawn area, news must name a street inside it or one of these words, and far-off
   wildfires and small quakes stay out. Police and city posts of your town and the towns the area
   reaches into still show, but buzz only when they name a street inside the area. These words are kept only on the home computer.
5. Under **Neighborhood apps**, add buttons for the apps you already use (for example Nextdoor,
   Ring Neighbors or Citizen) or your police department's public crime map. Each button opens
   the installed app, already signed in, or the website if the app isn't there.
   From the iPhone home-screen app, these buttons and every "Open this post" link open in **Safari**
   itself, not the app's own browser sheet: that sheet doesn't share Safari's sign-ins and forgets
   them, so sites asked you to sign in every time. Sign in once in Safari and it stays.
   Prefer the app's normal web address when the app opens from it (many do, for example
   Nextdoor's `https://nextdoor.com/...`). Use an app address such as `name://` only if you have
   checked it on your phone: one the phone doesn't recognize shows an "invalid address" message.
6. Optional: bring **Nextdoor and Ring Neighbors** posts into the feed through their emails
   (neither offers a public feed). Under **Nextdoor and Ring Neighbors**:
   - Make a separate mailbox for this (for example a new Gmail or a similar provider) and create an
     *app password* for it. A separate mailbox means the home computer never holds the password to
     anyone's personal email.
   - In Nextdoor's email settings keep urgent alerts on and turn on crime and safety posts. In the
     Ring Neighbors settings (Neighbors → ⚙ → Email notification settings) choose Weekly: it emails only a
     weekly summary; single Neighbors posts stay in its app.
   - In your own email, forward mail from `nextdoor.com` and `ring.com` to the new mailbox.
   - Optional, in the new mailbox: filters that give each sender its own label (for example
     "Nextdoor feed" and "Ring Neighbors feed") and skip the inbox. On Gmail the app reads All Mail,
     so labelled mail is still found; other providers are read from the inbox.
   - Enter the mailbox and app password and tap **Save and check**.
   The home computer checks that mailbox every 2 minutes, read-only (nothing is marked read, moved
   or deleted), fetches only those senders' emails from the last 14 days, and shows each one tagged
   with its app. Crime and danger posts buzz phones like any other local safety post; weekly
   round-ups never do. Tapping such an alert opens that post at the top of Around you with an
   **Open this post in …** button: the email's own link to the post, which opens it in the app
   (or on its website). The mailbox and password stay only on the home computer
   (`~/homecam/around-mail.json`); **Stop reading** removes them.
7. Optional, on a Mac: **Ring Neighbors posts as they happen.** Ring has no public feed and emails
   Neighbors only as a weekly summary, so the home computer reads the Neighbors website through
   Safari instead:
   - Make a separate free Ring account for this (any email; no camera needed). On a phone, install
     the **Neighbors by Ring** app, sign in with that account and set your home address (the area can
     only be set in the app). You can delete the app afterwards; the area stays on the account.
   - On the home computer, sign in to that account on the Neighbors website in Safari and leave the
     tab open. In Safari → Settings → Advanced tick **Show features for web developers**, then in
     Settings → **Developer** tick **Allow JavaScript from Apple Events** (on older Safari it is in
     the Develop menu). macOS asks once whether the app may control Safari: allow it. With that
     setting on, programs on the computer can act inside Safari's tabs, so keep that Safari for this
     account only.
   - Save the website's address, the account's area number and the feed request's query id in
     `~/homecam/ring-neighbors.json` as `{ "site": "https://…/", "areaId": "…", "hash": "…" }`
     (all three are in the website's own feed request; ask whoever set the system up).
   Every 2 minutes the app asks that Safari tab for the newest posts, using Safari's own sign-in (the
   app never holds the Ring password). Posts show tagged **Ring** with their category and distance;
   those the neighbor filed under Safety or Crime stay in the feed, and the ones that name a crime
   or danger buzz phones. With a neighborhood shape drawn, only posts pinned inside it buzz, except
   gunfire and violent crime (shooting, stabbing, armed robbery, carjacking, assault, or a post the
   neighbor filed as gunshots/explosions), which buzz up to 5 miles from home and say "outside your
   area"; the rest of Ring's wider area still shows in the feed. If reading fails for 30 minutes (signed out, Safari closed, Ring changed
   its site), admins get one notice. This is unofficial and may need fixing if Ring changes its site.
7. Optional: forward local police or city alert texts from your phone (the steps are on the
   setup screen).

**Your own neighborhood area (optional).** By default "nearby" means a circle of about 4 km
around home. To draw your own, open the menu → Settings → **🗺️ Neighborhood area** (or Around you → setup → **✏️ Draw area**):
- A map of your neighborhood opens with the current area on it. Drag the dots to move the edges,
  **＋ Add a dot** puts a new dot in the middle of the longest side, **－ Remove selected dot**
  deletes the one you tapped (3 to 30 dots, each within 15 km of home). Zoom with the map's
  zoom buttons and drag the map to look around.
- Or start from a circle: pick its size (0.1 to 5 miles) and adjust from there.
- **Save area** keeps the shape; **Use a 4 km circle instead** goes back to the default.

Nearby incidents then have to fall inside the area. The map pictures come from OpenStreetMap
(© OpenStreetMap contributors) through the home computer, which asks only for your
neighborhood's tiles and keeps them 30 days, so your phone never contacts the map service. The
shape is kept only on the home computer (`~/homecam/around.json`, `"area"`).

**Police posts from a neighboring town.** When the area reaches into another town, that town's
police and city alerts (Nixle or similar) are read too, and a post is kept only when it names a
street inside your area ("…on Oak St" when Oak St is inside it). Once per area, the home computer
looks up which towns and street names fall inside it from OpenStreetMap (a public Overpass
server, with two backups; it can take a minute or two) and keeps the answer in
`~/homecam/around-places.json`. Switch it off with `"nearby": false` in `around.json`.

The feed refreshes every minute while it is open. Weather is checked every minute and the other
sources about every 5 minutes.

**Smart alerts.** Break-ins, theft, suspicious activity and other danger, police and city alerts
marked urgent, and severe weather send a phone alert at any hour. Lost-pet and everyday posts stay
in the feed without a buzz.

**Tags and times.** Every post shows where it came from (police, news, Nextdoor…), a topic tag
(Crime, Traffic, Fire, Missing, Hazard, Flood & weather, Pets or Community) and the exact day and
time it was posted, with how long ago.

**Key, All or None.** Each phone picks its own level under ☰ → Notifications → Local safety:
**Key** buzzes only for crime, danger and urgent alerts (the default), **All** buzzes for every new
post in the last 6 hours, **None** turns neighborhood alerts off on that phone. Everything still
shows in the feed and in Alert history.

**Snooze just the neighborhood.** At the top of Around you, on any neighborhood alert, or under
Notifications, choose 1 hour, until 7 AM, 1 day or 1 week. Only neighborhood alerts pause on that
phone. Doorbell, people and motion alerts keep coming.

**Crime only from neighbors and news.** Nextdoor, Ring Neighbors and news posts show only when
they are about crime or suspicious activity: break-ins, mail and package theft, someone checking
car doors or looking into cars, prowlers, vandalism, hit-and-runs, arrests. Lost pets and everyday
posts are left out. Police, city and CHP posts all show (missing people and collisions too),
except pet and everyday ones. Severe weather, nearby wildfire and strong quake warnings
still show.

**Latest** shows the past week from every source (severe weather while the warning is active).

**All history.** Every post the home computer has seen is kept for a year, alerts on or off. Open
Around you → **All history** to search everything, or filter it to safety posts, posts that alerted
phones, police and city, news, weather, texts or feeds. It is stored in
`~/homecam/around-history.json` on the home computer. Posts from a source you have switched off (for example news) stay in the
file but no longer show.

To set this up by hand, the same settings live in `~/homecam/around.json` on the home computer
(`lat`, `lon`, `place`, `state`, the source switches, `feeds` and `links`, where each link has a
`name`, a `url` and an optional `app` address such as `name://`).

## Star a recording

Open a recording → **☆ Star**. Starred recordings show ⭐ on their card and are listed together
under the **⭐ Starred** filter (on the home screen and on each camera's page). The star is shared
by everyone in the household, and anyone can add or remove one.

A starred recording is kept until it is unstarred: it stays in the Activity list past the usual
30 days, the recording drive's nightly tidy skips it, and the cloud backup keeps a copy under
`star/` that no age rule removes (see [backup](04-backup-r2.md)). Unstarring returns it to the
normal rules, and its `star/` copy is deleted within the hour.

## Share a recording

Open a recording → **⤴ Share**:

- **A link anyone can watch** (admins): pick how long it works (1, 3 or 7 days), then **Send link**
  (Messages, Mail, anything on your phone) or **Copy link**. It opens just that video in any
  browser with no sign-in. It needs cloud backup set up (R2 or B2, S3, Wasabi or similar): the
  video is copied there, unencrypted so a browser can play it, and the link is signed for that one
  file. The copy is deleted when the link expires, or right away with **Stop sharing** (listed at
  the bottom of the same screen).
- **Send the video file**: attaches the video itself through your phone's share sheet.

## Camera how-to (Wi-Fi, battery, signal)

Some tasks change the camera itself and only the camera maker's app can do them: changing the
Wi-Fi network (it needs the camera's setup button pressed), checking signal strength, firmware,
adding or renaming a camera, and the maker's own motion settings. The camera hub (Scrypted or
similar) passes on video, motion, battery, siren and online status only. Menu → Settings →
**📖 Camera how-to** lists the steps for each, with a button that opens the camera app (other
makers' apps have similar menus). After a Wi-Fi change or a new camera, nothing needs doing
here: the camera shows up again by itself within a few minutes.

## Optional: a native app

Most families won't need one: the home screen app already runs full-screen, live view and
two-way audio included. A native wrapper can add things the web can't, and it costs more effort:

| You'd gain | It takes |
|---|---|
| Reliable doorbell and motion push notifications, including on the lock screen | Push setup (APNs) and a small notification service on the home computer |
| A Home Screen widget, Siri shortcuts, faster launch | A paid Apple Developer membership for TestFlight or the App Store |
| Sharing clips through the system share sheet with less friction | Rebuilding and re-signing; TestFlight builds expire after 90 days |

A thin wrapper (a `WKWebView` app, or a tool such as Capacitor) that loads your secure address is
the simplest route. Keep the same pairing and Tailscale sign-in: the wrapper should only ever load
your own dashboard address.
