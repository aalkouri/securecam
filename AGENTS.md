# SecureCam — notes for AI coding assistants

More than one AI assistant works on this repo. Read this file first, and keep it
up to date when you change architecture, conventions, or open decisions.

## What it is

A self-hosted web app for viewing the owner's IP cameras. Node.js + Express
server; plain HTML/CSS/JS frontend (no framework, no build step). `ffmpeg`
converts each camera's RTSP feed into HLS (fMP4 segments) and the browser plays
it with hls.js (served from `node_modules`, no CDN).

Hardware: 2× **Reolink RLC-810A** (4K, wired PoE, no Wi-Fi). Main stream is
**H.265** 3840×2160; sub stream is **H.264** 640×360. RTSP paths are
`/h264Preview_01_main` and `/h264Preview_01_sub` on port 554 (the path says
h264 even when the stream is H.265). RTSP must be enabled in the Reolink app.

## Layout

| File | Role |
| --- | --- |
| `server/index.js` | Express app: security headers, sessions, routes, boot |
| `server/auth.js` | scrypt hashes, sign-in throttling, `requireAuth` (sets `req.user`), `requireAdmin` |
| `server/users.js` | Accounts and one-time email links, in their own SQLite file `data/accounts.db` |
| `server/accounts.js` | Signed-out routes: setup, sign-in, sign-up, email confirmation, password reset, Google |
| `server/config.js` | Optional settings and secrets from env or `data/config.json` |
| `server/mail.js` | Email through Resend's HTTP API |
| `server/guard.js` | What an ordinary account may point a camera at (no private/local addresses) |
| `server/store.js` | JSON-file persistence in `data/` (gitignored) |
| `server/cameras.js` | Camera types (`reolink`, `generic`), validation, stream URLs, browser-safe view |
| `server/streams.js` | ffprobe/ffmpeg process manager |
| `server/bambu.js` | Bambu Lab printer: camera address, checks, read-only print status (MQTT). No imports from the server, the relay runs it too |
| `server/printers.js` | Print status for the page, Test connection, the conversation with a relay |
| `scripts/bambu-relay.mjs` | Relay the owner runs on a home computer so the hosted site can see the printer over Tailscale |
| `server/reolink.js` | Client for the Reolink camera HTTP API (SD card, zoom, snapshot, schedule) |
| `server/card.js` | `/api/cameras/:id/card...` routes and the `data/card-cache/` clip cache |
| `server/stills.js` | Small still picture per camera for the dashboard's side boxes, kept in `data/stills/` |
| `server/archives.js`, `server/offsite.js` | Nightly alert-clip ZIPs; verified move to cloud storage with rclone |
| `server/database.js` | SQLite (`node:sqlite`) objects, sightings, alerts, detection settings |
| `server/detector.js` | ONNX detection (YOLOv8n) + 512-d vehicle re-ID (YOLO26n-ReID) |
| `server/detection.js` | Periodic frame capture, detection loop, alert creation |
| `public/plan3d.js`, `public/plan-rules.js` | The 3D building layout (three.js) and its geometry rules |
| `server/frames.js` | Pictures and video cut from the live grid stream on disk |
| `server/parked.js`, `server/visitors.js` | Which parked vehicle is this; is this really a person or animal |
| `public/nav.js` | The shared top bar (account menu, badges, health dot) and `ui` helpers: one time format, alert text without IDs, confidence in words, toasts |
| `public/settings.html`/`settings.js`, `help.html` | Settings (status, storage with SD card erase, retention & privacy, security) and Help |
| `public/` | `index.html` + `app.js` (dashboard), `detections.html` + `detections.js`, `login.html`/`setup.html`/`signup.html`/`forgot.html`/`reset.html` + `login.js` + `auth.css`, `style.css` |

## Public home page

Signed-out visitors to `/` get `public/home.html` (+ `home.css`, `home.js`), a
marketing page with the owner's logo; signed-in visitors get the dashboard at
the same address. `/login`, `/signup`, `/forgot` and `/reset` are short
addresses for the `.html` pages. Files a signed-out visitor needs must be
listed in `PAGES` / `PUBLIC_ASSETS` in `server/accounts.js`; everything else in
`public/` is behind sign-in. The logo files (`logo-mark*.png`, `favicon.png`,
`logo-full.jpg`) are cut from the owner's artwork. **Only claim on the home
page what the app really does** (no invented customer counts or reviews).

## Accounts (multi-user)

Anyone can create an account (the owner's decision), and **every account only
sees what it owns**. This is the rule to keep in mind for every new route and
query:

- The first account is the **admin** (`role: 'admin'`). An install from before
  accounts had one admin in `settings.json`; it is moved into `accounts.db` at
  first boot and keeps its username sign-in. Cameras and objects from before
  belong to it. Only the admin changes server-wide settings (`requireAdmin`).
- `requireAuth` puts the account on `req.user` (`id`, `role`, `name`).
- The admin's "Viewing account" bar is on every signed-in page. It comes from
  `public/account-bar.js`: a new page loads that script and calls
  `accountBar.show(me)` with the reply of `/api/me`.
- Cameras carry `ownerId`. In routes use `ownCameras(req)` / `findCamera(id, req)`,
  never `getCameras()` directly. `/streams/<cameraId>_<variant>/` checks the
  owner too.
- `objects.owner_id` scopes detection data; sightings and alerts belong to
  their object's owner. Every database read used by a route takes an owner id
  (`listObjects`, `listSightings`, `listAlerts`, `getObject`, `getAlert`,
  `ackAlerts`, `counts`, `ownsSnapshot`), buildings and rooms have
  `buildings.owner_id` (`listBuildings`, `createBuilding`, `createRoom`,
  `resolveCameraPlacement` all take the owner), and re-identification only matches
  within one owner (`findMatch(ownerId, ...)`). **Any new table or query that a
  route exposes must be scoped the same way**, or one user sees another's home.
- Sign-up by email needs the address confirmed through a mailed link; Google
  accounts are already confirmed. Without email configured (home install),
  sign-up signs in directly and there is no password reset.
- Sign-up, reset and duplicate-address replies never reveal whether an address
  has an account. Only token hashes are stored; reset links carry the token
  after `#`.
- Google sign-in is the plain OAuth code flow in `accounts.js` (no library).
  A Google address that matches an existing account links to it; if that
  account was never confirmed, its password is dropped first. A verified
  Google address with no account creates one when signups are enabled, and
  the new account goes through the normal Building → Room onboarding.
- The session cookie is `SameSite=Lax` (not Strict) so it survives the return
  from Google and links opened from email.
- **Alert archives are not per-account yet.** The daily archive bundles every
  account's alert clips into one file, so the archive routes are admin-only
  and other accounts get an empty list. Splitting archives by owner is open.
- Secrets (Google client secret, Resend key) live in `data/config.json` or env
  vars. **Never in the repo: it is public.** See the comment in `config.js`
  for the file's shape. `MAIL_LOG=1` prints emails to the log for testing.
- On the droplet `restrictCameraHosts` is on: non-admin accounts cannot use
  `clip://` or addresses on the server's own network (ffmpeg would fetch them
  from inside), and `maxCamerasPerUser` caps how much one account can run.

## How streaming works

Each camera has up to three stream variants, each its own ffmpeg process and
folder `data/streams/<cameraId>_<variant>/`:

- `grid` — always on; the lowest-bandwidth stream shown in the grid (the
  Reolink sub stream where available, otherwise the main stream).
- `hd` — on demand when the full view opens; main stream passed through as-is
  (H.264 or H.265).
- `hd-avc` — on demand for browsers that can't decode H.265; main stream
  converted to H.264, capped at 1920 wide.

**Audio:** the `hd` and `hd-avc` variants carry the camera's sound, re-encoded
to AAC (the track is optional, so cameras without a microphone still work). The
`grid` variant is always silent. The full view has a sound on/off button; if
the browser blocks playback with sound, it falls back to muted.

The browser reports H.265 support (`MediaSource.isTypeSupported`) to
`POST /api/cameras/:id/hd`. Every fetch under `/streams/<key>/` marks that
stream as watched, and HD variants idle for 30s are stopped. Codecs are found
with ffprobe and cached per URL. `test://demo` is a synthetic camera (H.264
grid, H.265 HD) for testing without hardware. The camera form deliberately
does not offer the `test://` feeds (the owner's decision); type the address.

`clip://<filename>` plays a recorded video from `data/clips/` on a loop as if
it were a live camera (grid: shrunk to 640 wide; HD: the file passed through).
Only plain filenames are accepted, so a camera URL can never reach other files
on disk. Clips are not committed: `data/` is gitignored, and clips taken from
elsewhere (e.g. YouTube samples) are not ours to redistribute.

## Dashboard: one main feed, small pictures beside it

Only the selected camera plays video (`selectCamera` in `public/app.js`). The
others are small still pictures to its right (`renderSideCams`; a row below it
on a phone), and clicking one makes it the main feed. The owner asked for this,
and for a clear gap between this area and the building layout.

- No text above the main feed (the owner removed the "Showing …" line), only
  a small gap under the top bar.
- Adding a camera is the dashed **Add camera** box (`#add-btn`), always last in
  the side column (`renderSideCams` inserts pictures before it). There is no
  add button in the top bar.
- **Saved clips** (the nightly alert-clip archives, once called Archives) opens
  from the Alerts panel, the Recordings panel and Settings → Retention &
  privacy. Other pages link to `/#saved-clips`; `/#alerts` and `/#recordings`
  likewise open those on the dashboard (`handleHash` in `app.js`).

- `GET /api/cameras/:id/still` answers `{url, at, source}` and the page asks
  every 15s. The picture is the newest frame of the grid stream, decoded from
  the HLS segment already on disk, so it costs the camera nothing.
- Without a live stream, a frame of the newest SD card clip is used
  (`source: 'card'`): only from the camera's small copy, in the background, and
  tried at most every 5 minutes. `at` is then the camera's own clock, no zone.
- The last picture survives restarts and outages. `forgetStill` drops it when a
  camera is edited or removed, since the address may be another camera's.

## Top bar, labels and honest states (customer UX, Phase 1)

From a customer walkthrough (Dec 2026). Phase 2, a redesign, is not done.

- **One top bar on every signed-in page:** `Live | Alerts | Recordings |
  People & vehicles`, the building list and an account menu
  (avatar, Settings / Security / Help / Sign out). Its markup is written out in
  each page's HTML (index, detections, zones, settings, help) with
  `aria-current` on the page's item, so nothing moves after loading; `nav.js`
  only fills in names, badges and the health dot. A new item goes into every
  page's copy. Pages that manage the building list themselves have
  `<body data-own-building>`.
- **Never say "Live" over a black picture.** `liveState()` in `app.js` is the
  one source for the main feed and the full view: `Connecting… 12s` (spinner)
  until frames really play, `Live • ~2s delay` (hls.js latency), `Offline since
  8:41 AM` with **Retry now** (`POST /api/cameras/:id/restart`; `since` comes
  from `streams.status`), or `Camera off`.
- **One time format** (`ui.time` / `ui.when`: "8:41 AM", "Today, 8:41 AM").
  Alerts never show internal IDs (`ui.alertText`: "A car at Driveway").
  Confidence is in words (`ui.match`, `ui.sure`), not percentages.
- Renames: Card → **Recordings**, Detection → **People & vehicles**, Objects to
  name → **Needs review**, Flicker guard → **Ignore repeats for**, Modify Zone →
  **Detection area**, Acknowledge all → **Mark all as read**, Archives →
  **Saved clips**. The × on an object card is **Ignore**, with an Undo toast.
- The Alerts panel (`#alerts-panel`) has ✕, Escape, an unread count, filters
  (People / Vehicles / Unread), search, and lists people first.
- Detection settings (bottom of People & vehicles, `#settings`) keep Save
  disabled until the saved values are loaded, then say "Saved ✓". New
  detections show a "New detections — Refresh" pill instead of redrawing cards
  under someone typing a name.
- **No destructive action beside playback:** erasing an SD card is only in
  Settings → Storage, behind typing ERASE.
- Edit camera hides the camera's address behind "Show" and has a show/hide
  password toggle. Advanced options is a `<details>`, so its chevron is always
  right.

## SD card access (Reolink HTTP API)

The full view has a **Recordings** button (and the top bar a Recordings item)
for Reolink cameras that have a **recordings access port** (`apiPort`, under
Advanced options). Blank means off, so the password is never sent to a port
nobody chose. The panel opens on today, groups clips by hour (newest first) and
shows pictures of who that camera saw in each hour (`/api/sightings` with
`cameraId`, `since`, `until`); clicking one plays the recording from then.

- `apiSecure` (default on) means HTTPS. The camera's certificate is self-signed
  and is not verified. Plain HTTP puts the admin password on the wire in clear
  text, so it is only for a camera on the same home network. **Don't forward
  the camera's port 80 to the internet**; forward 443 or use a VPN.
- The token is part of the request URL: never log a URL or pass on the camera's
  reply. Only `ReolinkError` texts written by us reach the browser, and never
  with status 401 (the page would treat that as signed out).
- One sign-in is shared per camera, and a refused password is not retried for a
  minute, because cameras limit sessions and lock out.
- Clip times are the camera's own clock, without a time zone. The Recordings
  panel requests its UTC offset via GetTime, falling back to browser local time.
- **View full clip** on alerts and their previews opens Recordings for the
  alert camera at the latest sighting. Only play an interval covering that
  second, including when choosing a smaller copy. A new alert can precede the
  card index, so check every 15 seconds until the alert is three minutes old.
- A clip is copied to `data/card-cache/` (6 hours, 2 GB at most), then re-tagged
  for H.265 browsers or converted to 1080p H.264. Downloads are the original.
- Playing opens the small 640x360 copy the camera keeps of each recording
  (`findSmallCopy`), because a full clip takes about as long to copy as it
  lasts. "Load full quality" in the player fetches the full one.
- The schedule editor only changes motion/AI tables. `TIMING` (24/7) is never
  switched on: the owner's card is not endurance-rated.
- Two-way talk is not built. Different hours per weekday cannot be set.
- `npm test` runs against `test/fake-reolink.mjs`. Reading the card (sign-in,
  storage, zoom position, schedule, clip list, download) was confirmed on a real
  camera in Dec 2026. Moving the zoom, changing the schedule and formatting
  have not been tried on one.
- The server reaches the camera only through a router port forward to the
  camera's HTTPS port (443), separate from the RTSP one.

## Alert clip retention

Clips are zipped per day, stay browsable for 30 days, then leave the server.
With `archiveRemote` set (e.g. `gdrive:SecureCam`, needs rclone configured for
the service's user) each ZIP and a JSON manifest go to `<remote>/YYYY/MM/`, and
the local ZIP is deleted only after the remote MD5 matches; a failure is logged
and retried the next night. Without it, ZIPs are deleted at 30 days.
**Before setting it on the public server:** ZIPs mix all accounts' clips, and
`privacy.html` promises deletion after 30 days. Both need settling first.

## Object detection

Every enabled camera is sampled for one frame at a configurable interval
(default 4s). Frames are decoded locally with ONNX Runtime: YOLOv8n finds
people, bicycles, cars, motorcycles, buses, trucks, cats and dogs; crops of
those objects are embedded by YOLO26n-ReID (or fingerprinted when that model
can't load). Results go into SQLite at `data/securecam.db`:

- `objects` — one row per recognised object, with a stable `identifier` like
  `CAR-0001` and an owner-editable name.
- `sightings` — camera, time, confidence, bounding box and a JPEG snapshot in
  `data/snapshots/`.
- `alerts` — `"<name> showed up in camera <camera>"`, throttled per object and
  camera.

Repeated sightings from the same camera within 30s are collapsed; alerts have
a 60s cooldown. Both intervals are stored in the `settings` DB table.

Frames come from the HLS segments already on disk (`newestFrame`), not from a new
connection to the camera: that took 4-7s each, so with four cameras every one was
checked only once in 23s and people walked past unseen. The picture is fitted to
the model's square with grey bars. Don't stretch it: that found people in less
than half as many frames.

**Parking requires three nearby detections in separate scans** (`server/parked.js`).
Until then each match needs visual support. The tentative position expires
after 30 seconds (or 1.25 scan intervals if longer). After that only normal
re-identification can link visits. A vehicle passing through the same stretch
of road an hour later was being mistaken for one that stood there all along.
`objects.vehicle_place` remembers the camera, box and parking decision across
restarts. For older rows, check the timing and position of the first three
pictures on that camera. The total sighting count alone cannot prove parking.

**Confirmed parked vehicles are recognised by place**. The
owner was shown one parked car as dozens of objects. Measured on real night
footage, two pictures of one parked car score 0.54 on the re-ID model (median),
two different cars 0.35, so looks cannot decide. A vehicle where one is parked is
that vehicle. It becomes a new one only when at least 5 pictures over 60s, after
the place was out of view for 2 minutes, look like nothing seen there before.
Looks are compared with `outline()` in `detector.js` (edges, no colour or
brightness): it keeps 73% of true pairs at 1% false ones, the re-ID model 31%.
Very unsure detections (0.15-0.35, `weak`) are never recorded, but show that a
parked vehicle is still there.

**A parked visit has no timeout.** To recognise a departure, compare a 12x8
grid of colour averages in the vehicle box against the same area of later
frames (`server/parking-view.js`). Five or more unobstructed, changed and
stable views spanning at least 45 seconds establish a vacancy. Darkness,
missed scans and outages alone cannot. The reference grid and departure
time stay server-side in `objects.vehicle_place` across restarts. The 72-hour
expiry starts only after a departure. A quick exit and return or one entirely
off camera may therefore be missed. After a confirmed vacancy use the normal
vehicle identity search (above 0.80), never just an outline, paint or location.
Start the parking count again even on a successful return. Contradictory
paint across the centre of a clear vehicle crop vetoes a match. A colour
change alone during continuous parking cannot establish a new visit.
Nearby movement within 30 seconds can also match by distinctive paint layout
and brightness pattern when size and shape agree and the two are never seen
side by side. Neutral vehicles do not use this extra comparison.
Moving the camera or zooming resets all places. A parked car seen in the last 3 minutes
close by (overlap 0.3 with a similar look, or 0.45 without: a pole may cut
across it) that is not in the picture has just moved: an SUV pulling forward
into its space was filed as two cars. Known limit: the same car parked somewhere
else later usually becomes a new object.

**A vehicle only gets a record of its own from a picture at least 0.5 sure** and
24x16 pixels or larger (`NEW_VEHICLE_CONFIDENCE` in `detection.js`). On the
owner's cameras every false "car" (a recycling bin, blurs, a row of bins as a
bus) was 0.46 or less, the real ones 0.48 and up; 791 car records were made in
24 hours before this. Less sure pictures still count for a known vehicle.

**Recent sightings shows one picture per visit.** `sightings.visit_start`
marks a confirmed return (1) or continuation (0). For older or uncertain
pictures (NULL) the list groups sightings on the same camera within 10
minutes, or 30 minutes for nearly identical vehicle boxes (overlap 0.8).
Those display rules do not trigger alerts.
Recordings searches keep the 10-minute window. An object's own history
(`objectId`) still has every picture.

**Faces come from the camera's 4K still, not the small picture.** The point of
detection, in the owner's words: name people, and be alerted when a named person
comes. On the 640x360 grid picture a person at the gate is about 20x40 pixels and
their face 3-4, so no face was ever recognised. When the grid picture shows a
person, `findFaces` in `detection.js` asks a Reolink camera with a card access
port for its 4K still (`Snap`, about 0.7s) about once a second while they stay
(at most 40 stills or 4 faces a visit). The person is found again in the still
(the small picture is seconds behind), and `facesInStill` in `detector.js` looks
for a face there. Both feeds require at least 28 pixels per side, a face
detection score of at least 0.70, and a face in the upper part of the body
detected in that same frame. A stale body location or an object carried
at waist level must never supply an identity. Each face is assigned once
per frame. Live identification requires a direct cosine match of at least
0.60 to a stored face. Keep the reference fixed so successive weak matches
cannot gradually switch one person's record to someone else. On
the owner's footage a woman walking away showed no face and a man reading his
phone showed one in 2 of 23 seconds, so faces depend on people facing the camera.
Bins and blurs filed as vehicles before the 0.5 rule are left out of the list
unless named (`LISTED`). Two accounts watching one camera share its stills.
Cameras without card access only get faces the grid picture happens to show.

**People without a visible face alert, but are not listed** (`faceless`).
Requiring a face hid a person walking up to the owner's gate. They all go into
one record per account, "Person, face not visible", which alerts on every visit
(not after three sightings, not folded together). It never appears in Detected
objects or Recent sightings (`LISTED` in `database.js`): those are for naming,
and the owner does not want anyone there who cannot be told apart. They, and
cats and dogs, only count once seen to move (`server/visitors.js`), because things
that never move are scenery: sunlight on a door frame was recorded as three cats.

**Alert clips** are cut from the grid stream's ten-minute buffer, so they are low
resolution but do show the seconds before the alert. A full-quality stream would
only start afterwards, and converting 4K overloads a small server.

**Nothing is shown until an object has been seen more than twice.** The owner
asked for this explicitly after seeing a first-sighting popup. `MIN_SIGHTINGS`
in `server/database.js` is 3 and gates the objects/sightings/alerts API queries
*and* alert creation. Records are still written from the first sighting so
re-identification has a history — only the UI and alerts stay quiet. The
top bar's **People & vehicles** item (badge counts only unnamed people, cats
and dogs in **Needs review**; vehicles stay in their own tab) links to
`/detections.html`, where the owner names objects and browses sightings. Embeddings are only stored
server-side — API responses never include them. Model files are downloaded once
from the pinned Ultralytics release into `data/models/` and verified by SHA-256.

**Saving a name** checks all active, listed, unnamed records of that owner's
same detection kind. `renameObject` merges direct scores >= 0.60 and active
namesakes ignoring case. The oldest existing namesake keeps its ID and spelling.
The API returns that object and `mergedIds`. After commit, remap the detection
loop's presence and parking state and reload the lists, filters and counts.
Private `object_examples` retain merged views for live detection. Only manually
confirmed examples can act as additional references during a name save.
The live detection thresholds are independent. `alerts.merged_from` keeps
pre-merge alerts and clips out of rolling consolidation until normal expiry.

**Correcting faces** in the shared Details dialog moves one sighting and its
linked alert to a separate person in Needs review. Both records remain listed
with even one sighting. New alerts still use the normal threshold. Keep
`sightings.face_embedding` private. For older sightings recover the face from
the saved crop. Apply `face_exclusions` to live matches, merged examples and
automatic name merges. Explicitly reusing the same name can rejoin records.
Notes are editable here (240 characters, with history), independently of
naming. Only show vehicle description fields on vehicles.

## Building layout (3D, three.js)

The section is titled just **Layout**.

The building layout is a three.js scene (the owner asked for it to look 3D and
"really good", and it must stay smooth on a phone).

- `public/plan-rules.js` is the geometry and the no-overlap rule, with no DOM
  and no three.js, so `test/plan-rules.test.mjs` can test it.
  `public/plan3d.js` is the scene (an ES module). `public/app.js` stays a
  classic script: it owns the data, the dialogs and the saves, hands them over
  as `window.planHost`, and calls `window.planView.refresh()` when anything
  may have changed.
- three.js is served from `node_modules/three/build` at `/vendor/three` (no
  CDN). **Import only `/vendor/three/three.module.js`:** the CSP allows no
  import map, so the `examples/jsm` add-ons (OrbitControls etc.) cannot load.
  The orbit, pan, pinch and zoom code in `plan3d.js` is our own.
- Positions are "plan units": the lawn is 160x100, a building's layout is % of
  the lawn, a room's is % of the building's inside, a camera's marker is % of
  its room (of the lawn when outside), rotation in 45° steps, 0 = north.
  The saved data and the API are the same as before the 3D version.
- **Room and building names are painted on the ground** (canvas textures on
  flat planes, `layoutNames()`), in the top-left corner *as seen on screen*:
  they turn with the view in quarter turns and are re-laid out when it passes
  45°. A room's name is on its floor; the building's name is outside, on the
  grass or parking lot, in the lot's top-left corner, and parking bays keep
  off it. In Edit mode, clicking a painted name renames it (the floor around
  a room's name counts too, for fingers); dragging the building's name turns
  the view instead of moving the building. The HTML name buttons still exist
  for the keyboard and only show when focused.
- Other names and buttons are ordinary HTML over the canvas
  (`#plan3d-labels`), moved each drawn frame with `el.style.transform`.
  `placeTags()` keeps them off each other, off the cameras, off the painted
  names and off the board's own buttons, inside the board, and draws a line
  from a camera's name to its camera when the name had to move away. A room's
  "+ camera" (and ✕) sit in its bottom-left corner on screen.
- **The board's buttons are inside it:** top left the toolbar
  (`#plan3d-bar`: building list, Edit/Done, "+ Room", "+ Outside camera"),
  right a column (2D/3D, zoom, reset, and the round ground toggle).
- **Ground toggle:** each building's outdoor area is grass or a parking lot
  (`buildings.ground`, `PUT /api/buildings/:id/ground`, owner-checked like
  every building route). It works while the layout is locked. It only
  changes the outdoor area, never the rooms (the owner's rule), and a parking
  lot covers the whole slab: no grass or trees are left.
- **The parking lot should look real but stay cheap** (the owner tests on
  phones). `layoutParking()` lays out a ring of nose-in bays against the
  pavement round the building (parallel bays where a strip is too shallow),
  a one-way lane with arrows, a second row along the outer kerb where there
  is room, corner islands with lamp posts, an entrance in the front kerb,
  two accessible bays by the front and parked cars in about a third of the
  bays (the same ones every visit; none next to a camera). Every kind of
  thing is one `InstancedMesh` and the pictures are small canvases made in
  code: keep it that way, no downloaded models or textures.
- The building's outer walls are taller than room walls (`H_OUT`) with a
  coping on top; room walls stay low so the rooms can be seen into.
- **Phone budget, keep it:** Lambert materials, low-poly shapes, instanced
  trees, small canvas textures made in code, pixel ratio capped, one shadow map
  redrawn only when the layout changes, and a frame is drawn only when
  something changed (`invalidate()`), never in a loop. `public/grass-texture.jpg`
  (9.8 MB) and `camera-marker.png` are from the old flat plan and unused.
- Controls: drag turns the view, right-drag or Shift-drag slides it, the
  buttons or Ctrl+wheel zoom (a plain wheel scrolls the page). Touch: one
  finger turns, two pinch and slide. Locked, the canvas is `touch-action:
  pan-y` so a finger can still scroll the page past it; while editing it is
  `none` so a drag moves things.
- A board under 520px wide gets `.compact` (smaller names) and, with more than
  three cameras, `.crowded`: only the camera being shown keeps its name, the
  others are a status dot. An upright board is viewed along the lawn's long
  side and from higher up so the model fills it.
- Without WebGL the board shows a message (`#plan3d-fallback`); there is no
  flat fallback.

### Lock and phone top bar

- The layout **always opens locked**: `planEditing` in `public/app.js` starts
  false on every page load. Locked, it is a picture: clicking a camera (to
  view it), "+ camera", "+ Outside camera", the ground toggle, an empty
  building's "+ Add a room" and the building's corner resize handle work.
  The **Edit** button in the board's toolbar (`setPlanEditing`) shows the
  resize handles, the cameras' rotate circles, the room ✕ and "+ Room",
  and enables dragging and renaming. Every handler in `plan3d.js` that changes
  the layout starts with `if (!editing) return;` and the controls are hidden
  by `.floorplan-board:not(.editing)` rules. A new layout control needs both.
  The building corner handle is deliberately outside that rule: the owner
  expects to be able to resize the building without first pressing Edit.
- **Nothing in the top bar may be wider than the screen.** A phone browser
  zooms the whole page out to fit its widest element and keeps that zoom after
  rotation (the bar was 1034px wide on a 440px iPhone, so everything below it
  looked shrunk). The bar wraps at any width, and at 700px or less it becomes
  a grid (`header.topbar` rules in `style.css`): brand and account, the links
  (scrolling sideways), the building, the admin's account chooser. A new
  top-bar control outside `.nav-main` needs a `grid-area` there.

### No overlaps, adding buildings

- **Nothing on the plan may overlap** (the owner's rule). For the things with
  a place in the model (rooms, cameras, an outside camera and the building),
  `planProblems(model)` in `plan-rules.js` lists every overlap and
  `changeFits(before, after)` allows a change only if it creates no new one
  and makes no existing one worse. Every drag, resize, button and arrow-key
  handler goes through `tryChange()` in `plan3d.js`. An overlap that already
  exists never traps the user: moving apart is allowed. Names and buttons are
  kept apart on screen by `placeTags()` instead.
- A camera is always drawn inside its room (`cameraPoint` clamps it), so a
  room that shrinks slides its wall cameras in with it.
- **Never write `el.setAttribute('style', ...)` or build HTML with
  `style="..."`.** The CSP (`style-src 'self'`) silently ignores it. Use
  `el.style.setProperty(...)` / `el.style.x = ...`, which the CSP allows.
- Only an accepted position is kept in the drag state, so a refused one can
  never be saved on pointer-up. Saves are optimistic: `app.js` changes its own
  data first, and reloads everything if the server refuses.
- New rooms go to the first free spot (`freeRoomSlot` in `server/database.js`),
  never on top of an existing room, and may now touch the building's back
  wall (`ROOM_LIMITS.minY` is 0). New cameras start on a wall of their room
  facing in (`defaultMarker`); outside ones face away from the building.
- In Edit mode a camera can be dragged anywhere in its room and turned 45°
  with ↻. **Dragged within `SNAP` of a wall it goes onto the wall** and looks
  away from it (`snapToWall` in `plan-rules.js`): a room's walls from inside,
  the building's outer walls from outside for an outside camera, corners
  included. A camera on a wall (`wallSide`) is drawn on an arm and plate
  instead of a pole. The owner removed the old "step along the walls" button.
  Keys on a focused camera: Enter shows it, arrow keys move it (leaving a
  wall takes one bigger step), R turns. Arrow keys on a room name, a resize
  handle or the building name move or resize it the way it looks on screen.
- A building with no rooms shows "**+ Add a room** to this building"; the
  button opens the room dialog even while locked (`openRoomDialog(true)`).
- The Building list ends with **"+ Add New..."** (`PLAN_ADD_BUILDING`): it
  asks for a name, creates the building and switches to it (empty, centred on
  the grass by the server's default layout). It works while the layout is
  locked, like "+ camera".
- The camera dialog's Room list always ends with **Outside** (`OUTSIDE_ROOM`
  = `__outside__`), after the real rooms and before "+ Create new room…".
  Choosing it sends `outside: true`, the chosen building and no room, so the
  camera lives in that building's outdoor area. Editing an outside camera
  preselects Outside, and there is no room field to fill in.

## Bambu Lab printer camera (type `bambu`)

Added Dec 2026 from the owner's request: Camera type lists **Bambu** and asks
only for what a printer needs (IP, LAN access code, serial number, relay).
User `bblp`, port 322 and path `/streaming/live/1` are fixed. The camera is
`rtsps://` (H.264 1080p, no sound); print status is MQTT over TLS on 8883,
topic `device/<serial>/report`.

- **The access code is a password that also opens the printer's control and
  file interfaces.** Never log it, never send it to a browser (`publicCamera`
  sends `hasCode` only), never put it in a URL a browser sees. Never suggest
  forwarding a port to the printer anywhere in the UI or help: `friendly()` in
  `streams.js` has its own printer texts for that reason.
- **It lives in exactly one place** (the owner was asked to approve this; see
  Open decisions). Without a relay, in the camera's record in
  `data/cameras.json`, like a Reolink password. With a relay, `handCodeToRelay`
  in `index.js` sends it to the relay and deletes it before saving; the relay
  keeps it in its own `data/bambu-relay.json`. Deleting the camera, or moving
  it off a relay, tells the relay to forget it (`relayForget`).
- **Read-only.** The only message ever published is "pushall" (send your
  state). Do not add pause, stop, G-code or temperature commands.
  `test/bambu.test.mjs` asserts the list of commands sent.
- **Addresses:** a printer or relay may only be at a private or Tailscale
  address (`addressKind` in `bambu.js`); a public one is refused with "Use the
  printer's LAN IP; do not port-forward." Every other camera type keeps the
  opposite rule in `guard.js`. With `restrictCameraHosts` on, only the admin
  may add a printer (`/api/me` sends `canAddPrinter`; the option is hidden
  otherwise), since the server then connects into its own private network.
- **ffmpeg needs `-tls_verify 0` for the printer** (`trustArgs` in
  `streams.js`): its certificate is signed by Bambu's own authority, and
  ffmpeg 9 verifies by default and ends with a bare "I/O error". Only printer
  streams get this; other `rtsps://` cameras are still verified.
- **Relay** (`scripts/bambu-relay.mjs`, `npm run bambu-relay`): plain HTTP on
  the computer's Tailscale address, port 8322. `GET /stream.ts` (ffmpeg copies
  the camera to MPEG-TS; 401 when the printer refused the code, 404 when no
  printer is set up, 503 when it cannot be reached, which is how the server
  tells them apart), `GET /status.json`, `POST /test`, `PUT`/`DELETE /printer`.
  It refuses to listen on, or answer, a public address. go2rtc is not used.
- One stream only (`hdUrl` is null), a 30-second buffer instead of ten
  minutes, and **no detection, alerts or archive** for this type
  (`detection.js` skips it; the full view hides Detection area).
- Print status is lazy: `printStatus` opens the connection the first time the
  page asks and closes it two minutes after the last ask. A refused code is
  retried only every 5 minutes so the printer is not hammered.
- The dashboard line is `printText` in `app.js`; `/api/cameras` carries
  `print: { link, gcode_state, mc_percent, mc_remaining_time, layer_num,
  total_layer_num, subtask_name, print_error, ... }` (`summarize` picks these;
  nothing else the printer reports is passed on).
- **Not tried on a real printer yet.** Everything was verified against
  `test/fake-bambu.mjs` (TLS RTSP with ffmpeg's test pattern, TLS MQTT). What
  a real P2S does on a wrong serial number, and whether its camera allows two
  connections at once, are guesses.

## Rules that must hold

- **Never send camera passwords to the browser.** `publicCamera()` is the only
  shape the API returns. A blank Reolink password on edit keeps the stored one,
  and `****` in a generic URL keeps the stored password.
- **A stream URL is stored exactly as typed.** It goes to ffmpeg as one
  argument, so a password may contain punctuation (`!`, `@`, `%`, `*`, …).
  `checkStreamUrl` only rejects control characters and text the URL parser
  cannot read; `maskUrl`/`unmask` in `cameras.js` work on the raw text so
  masking never re-encodes or exposes the password.
- **CSP is strict:** no inline `<script>`, no inline `style=""` attributes, no
  CDNs. Put styles in `style.css` and scripts in `.js` files.
- **Spawn ffmpeg with an argument array, never a shell string.** URLs come
  from the user.
- Redact credentials from any ffmpeg/ffprobe error before storing or returning
  it (`redact()` in streams.js).
- `data/` holds secrets, snapshots, clips and models. Never commit it.
- The password minimum is **7 characters** (the owner's decision). It's
  `MIN_PASSWORD` in `server/accounts.js` and is shown in the sign-up, reset and
  setup pages; keep them in step.
- Detection writes to SQLite with the built-in `node:sqlite`; don't add a native
  SQLite dependency. Spawn ffmpeg from detection with an argument array too.
- Never expose object embeddings or raw camera URLs through the detection API.

## Gotchas already learned (Windows)

- ffmpeg writes `init.mp4` relative to its **working directory**, not next to
  the playlist, so it's spawned with `cwd` set to the stream folder. A stray
  `init.mp4` in the repo root means an old server process is still running.
- A folder can't be deleted until the ffmpeg process inside it has fully
  exited. `fs.rmSync` there threw EPERM and crashed the server; cleanup is now
  async with retries and never throws (`removeDir`, `exited`). Keep it that way.
- Windows ffmpeg has no fontconfig, so `drawtext` needs an explicit `fontfile`.
- RTSP `-timeout` is in microseconds.

## Running and testing

```powershell
npm start
```

That serves http://localhost:8080 using `./data`. To test **without touching
the owner's real data or a server they're running**, use a scratch data folder
and another port:

```powershell
$env:SECURECAM_DATA = "$env:TEMP\securecam-test"; $env:PORT = "8099"; $env:HOST = "127.0.0.1"; node server/index.js
```

The `securecam-test` entry in `.claude/launch.json` does the same on port 8097
(data in `%TEMP%\securecam-3d`), with `MAIL_LOG=1` so the first-run setup's
confirmation link is printed in the log instead of being refused.

**Always start and restart the real server with `npm run restart`.** Do not
kill only the process listening on the port: its `node --watch` parent survives
and respawns a copy on every code change. Such a copy used to linger without
the port while running its own ffmpeg into `data/streams/`, locking the
folders (EBUSY) and double-writing streams. The server now exits if it cannot
bind its port, and the restart script clears stale `--watch` copies.

`npm run restart` (scripts/restart.ps1) stops whatever serves the port, with
its ffmpeg processes, and starts `node --watch server/index.js` in the
background, logging to `data/server.log` and `data/server-error.log`.

**LAN access:** the server listens on `127.0.0.1` unless `HOST` is set. The
owner chose to open it to the home network: a gitignored `.env` in the project
root holds `HOST=0.0.0.0`, loaded by `npm start`, `npm run dev` and
`npm run restart` through node's `--env-file-if-exists=.env`. Test servers
should set `HOST=127.0.0.1` explicitly (real env vars win over `.env`).

Sessions are in memory, so restarting the server signs everyone out. Don't kill
node or ffmpeg processes you didn't start.

## Production (DigitalOcean droplet)

The owner hosts a copy at **https://securecam.alkouri.com** on the
`games-server` droplet (138.197.207.219, 1 vCPU / 2 GB, shared with two games;
SSH alias `games-server`, user `deploy`). Everything lives in
`/home/deploy/securecam/`: `app/` (code), `data/` (its own login, cameras,
database) and `node/` (Node 24; the system Node 18 belongs to the games and is
too old for `node:sqlite`). Caddy terminates HTTPS and proxies to
`127.0.0.1:8082`; the systemd unit `securecam` sets `TRUST_PROXY=1`.

- **Pushing to `main` deploys to production.** The repo is public at
  github.com/aalkouri/securecam (the owner's choice). A cron job on the droplet
  runs `~/securecam-pull.sh --cron` every minute (copy of record:
  `scripts/droplet-pull.sh`): it downloads the new commit, syntax-checks it,
  runs `npm ci` in a fresh folder, swaps it in, restarts the service and rolls
  back if the login page doesn't answer. Log: `~/securecam-deploy/deploy.log`.
- **Always push finished work to `main`** (the owner's decision, Dec 2026: they
  are the only user and do not want to test locally). Do your own checks on a
  scratch server, push, confirm the deploy, and never ask the owner to try
  something on a local server. Never commit anything private: the repo is public.
- Changing `scripts/droplet-pull.sh` does not update the droplet's copy; copy
  it to `~/securecam-pull.sh` by hand.
- `scripts/droplet-setup.sh` is the one-time root part (ffmpeg, service,
  sudoers entry, Caddy site). `deploy` can only `systemctl restart securecam`.
- The droplet cannot reach cameras on the owner's home network. Until a link
  exists (VPN such as Tailscale/WireGuard), it only runs the `test://demo`
  camera. Don't put heavy sources there: one shared vCPU.
- The service is capped (`MemoryMax=1G`, low CPU weight) so the games win.

## Working alongside another assistant

- Run `git status` and `git diff` before editing; someone else may have
  uncommitted work in the same files.
- Commit small and often with clear messages, so the other assistant can follow
  in `git log`.
- Record decisions and open questions below rather than only in chat.

## Open decisions / known issues

- **Where the site runs:** `securecam.alkouri.com` resolved to 104.237.11.225
  on Dec 22, 2026, not the droplet address in "Production" above. A network
  handoff from Dec 20 (not in this repo) describes a VPS that is on Tailscale.
  That section needs correcting by someone who knows the current setup.
- **Printer, waiting on the owner:** approve where the access code is kept
  (see the Bambu section); set up Tailscale on the home computer and run the
  relay; then try a real print. A token-protected snapshot and status address
  for the owner's other assistant ("Muse") to check prints is not built.

- No recording, scheduled clips, or HTTPS yet. For remote access use a
  VPN (Tailscale/WireGuard) or an HTTPS reverse proxy; don't expose the port
  directly.
- Re-ID uses generic vehicle embeddings, not licence-plate recognition. The
  vehicle similarity threshold is 0.80 cosine. The face threshold is 0.60.
  A 1-minute flicker guard and a 5-minute alert cooldown are tunable from the
  Detections page. Sightings stop accumulating while an object remains in view
  once it has crossed the threshold. The alert wording was designed around
  named cars.
- People are only told apart by their face. Identity comes from `w600k_mbf.onnx` (ArcFace), so a person in
  different clothes is still the same record. The face detector is
  `yolov10n-face.onnx`; both are pinned by SHA-256 in `server/detector.js`.
- Detection runs on CPU. `onnxruntime-node` install scripts are approved via
  npm's `install-scripts` command; keep that in mind on a fresh machine.
