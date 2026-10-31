# SoundCloud Player for HP TouchPad (webOS)

A repair and revival of `com.cmcs.playersoundcloud` 4.3.3, a continuous SoundCloud group player
that shipped for webOS 3.0.5. Every network call in the shipped app is dead.

## What broke

Three independent failures, none of them code rot on the app's side:

1. **Plain http is gone.** Every SoundCloud host now 301s `http://` to `https://`.
2. **`client_id`-as-query-param auth is gone.** The app's hardcoded key
   (`bc73a3deaf438619d689a1100a066ce1`) is dead; the API is OAuth 2.1 and wants
   `Authorization: OAuth <token>`.
3. **Groups were deleted.** The app's entire browsing model is the Groups API, which SoundCloud
   removed years ago. Nothing can bring `/groups/{id}/tracks.json` back.

## What the app is

Plain HTML + jQuery 1.7.1 + SoundManager2 2.97a + iScroll, with a canvas visualizer. **Not Enyo**,
despite an unused `enyo.js` script tag in `index.html`.

The shipped ipk contained only a concatenated `js/build.js` - no `src/`. That bundle has been
**split back apart** into `js/src/*.js` at its IIFE boundaries; `js/build.sh` reconcatenates them
and reproduces the original byte-for-byte modulo whitespace. Re-run that comparison if you ever
doubt the split.

Note the original `js/build.sh` recipe lists `src/overlay.js`, but no Overlay layer was ever in the
shipped bundle - only six layers register via `proto.init.push` (Info, Play, Progress, Loading,
Volume, Waveform). It is not a missing file; it was never built in.

## Device TLS findings (measured, 2026-09-12)

Measured on real hardware with the `probe.html` diagnostic in this repo, **after** installing
[`webOSArchive/OpenSSL-legacyWebOS`](https://github.com/webOSArchive/OpenSSL-legacyWebOS)
(`browser-tls13` -> `luna-tls13` -> `curl-tls13` -> `ntpdate-sync`, then a reboot).

Before the patch this device was on stock **OpenSSL 0.9.8k (2009)** and https failed device-wide -
app XHR and `curl` alike. After the patch:

| test | result |
|---|---|
| XHR `https://api.soundcloud.com/tracks` (app WebKit) | **pass** - HTTP 401, handshake fine |
| XHR `https://samplelib.com/...` (app WebKit) | **pass** - HTTP 200 |
| device `curl https://api.soundcloud.com/tracks` | **pass** - 401 |
| `<audio>` local bundled mp3, currentTime advancing | **pass** - reached 0.59s |
| `<audio>` `https://samplelib.com/...` (TLS 1.2+ host) | **fail** - `MEDIA_ERR_DECODE`, stalled |

So the split is exact and confirmed:

- **Metadata is unblocked.** `luna-tls13` covers `LunaSysMgr`/`WebAppMgr`, so the app can call the
  SoundCloud API over https directly. No proxy needed for search or track lookup.
- **Audio is not.** The media pipeline is *deliberately* excluded from the modern stack (the patch
  ships a `media-pipeline-wrap.c` env-scrub wrapper for exactly this, after an earlier attempt
  "wedged playback after one track"). `<audio>` fetches the same https URL that XHR loads fine and
  dies with a decode error.

**Nuance worth recording:** the sibling `mlbatbat` project concluded HTML5 `<audio>` cannot play on
this device *at all*, because playbin needs the GStreamer `audioresample` element, which is absent.
This project measured a local 44.1 kHz MP3 playing correctly. Both are consistent: `audioresample`
is only needed when the source rate doesn't match the sink, so 44.1 kHz content passes straight
through and anything needing rate conversion fails. SoundCloud progressive streams are 128 kbps
44.1 kHz mp3 - the rate that works.

That nuance matters, because it means **playing a downloaded file from local storage via `<audio>`
is a viable option**, not just the gst-launch pipeline mlbatbat had to build.

## What the API actually returns (checked against the spec, not guessed)

SoundCloud publishes an OpenAPI 3 spec at
[`soundcloud/api` `openapi/api.yaml`](https://github.com/soundcloud/api/tree/master/openapi).
Reading it corrected two things this project had wrong:

- **The streams endpoint is `GET /tracks/{track_urn}/streams`** - a *URN*
  (`soundcloud:tracks:308946187`), not a numeric id. Track objects carry `urn` directly.
- **There is no progressive mp3.** The `Streams` schema has exactly three fields:
  `hls_aac_160_url`, `hls_mp3_128_url`, `preview_mp3_128_url`. The Track schema's old
  `stream_url` is marked `deprecated` and documented as "URL to stream (preview only)".

So a full-length track is **only** available as HLS. `access` on a track says which case you are
in: `playable` (full), `preview` (snippet only), `blocked` (metadata only) - which is why search
passes `access=playable`.

## How audio plays since 4.5.0: streamed through gst-launch

In October 2026 SoundCloud stopped offering mp3 for almost every track. What is left is AAC in
fragmented MP4 over HLS (`aac_160k`, sometimes only `aac_96k`, an `EXT-X-MAP` `init.mp4` plus
`dataNNN.m4s` segments). This device's `<audio>` cannot play AAC/MP4 at all, so the
download-to-a-file path described in the next section only still serves the few old uploads that
kept their mp3. `SCConfig.STREAM_MODE` is now `"gst"`:

- **The service plays the audio itself**, the way the sibling `mlbatbat11` plays MLB radio:
  `gst-launch-0.10 fdsrc name=scplayer fd=0 ! decodebin ! audioconvert ! pulsesink`, fed through
  its stdin. Heard on the TouchPad Go, from a jailed service; it exits 0 at end of stream, which is
  how the end of a track is detected.
- **Each `.m4s` is repackaged as ADTS** by `fmp4-adts.js` (the AAC frames are copied unchanged,
  each given a 7-byte ADTS header). Verified byte-identical to `ffmpeg -c copy -f adts` on seven
  tracks. Old mp3 tracks go through the same pipeline untouched.
- **Segments are fetched one at a time, at most three ahead** of what gst has consumed (stdin
  `drain`), so an hour-long mix costs no more memory or disk than a song, and sound starts in
  about 3 seconds whatever the length.
- **Position is wall-clock time in PLAYING** (gst-launch has no position query); seek restarts the
  pipeline at the segment containing the target, so it lands on a 10-second boundary.
- **Pause freezes gst (SIGSTOP), and nothing else.** Not `pactl suspend-sink` - every sound on the
  device goes through that one sink, so suspending it muted the whole tablet while a track sat
  paused.
- **Signals go through `/bin/sh -c kill`, never `child.kill()`**: in this jail `child.kill()`
  delivered SIGSTOP but not SIGCONT or SIGKILL, which left old pipelines playing after a seek.
- The app side is `js/src/gst-sound.js`, a stand-in for a SoundManager2 sound, so the canvas
  player (progress ring, scrubbing, volume, play button) is unchanged.
- **Notification-area controls** (`dashboard.html`, `js/sc-dashboard.js`): artwork, title,
  back / play-pause / next, shown while a track is playing or paused. Opened with the same
  `window.open(..., 'attributes={"window":"dashboard"}')` call Enyo's `Dashboard` makes
  underneath; the page must call `PalmSystem.stageReady()` or webOS shows it blank.
- **Built-in updater** (`js/sc-updater.js`, as in MLB At Bat 11): at launch it asks GitHub for the
  latest release of `SCConfig.UPDATE_REPO`, compares the tag with `appinfo.json`'s version, and
  if newer offers the release notes and hands the attached `.ipk` to Preware. To test it, install
  a build with a lower version - but remove the app first: ipkg reports success on a downgrade
  and silently keeps the newer version.

## How audio reached the device before 4.5.0 (mp3 only)

`<audio>` cannot fetch https on this hardware, but it plays a local 44.1 kHz mp3 fine. So
`com.cmcs.playersoundcloud.service` assembles the HLS stream into one local file and the app plays
a `file://` URL.

- **HLS assembly, not a single download.** The service fetches the `.m3u8`, resolves each segment
  URI (absolute, root-relative or relative to the playlist), and appends every segment to one
  file. HLS mp3/AAC segments are raw frames and concatenate cleanly - the same property the
  sibling `mlbatbat` service relies on. Unlike mlbatbat this is VOD, not live: the playlist is
  complete when fetched, so there is no re-polling and the result is a finite file. That is why
  this can end in a plain file `<audio>` plays instead of mlbatbat's gst-launch pipeline, and it
  keeps SoundManager2 and the whole canvas player working untouched.
  An `#EXT-X-KEY` other than `METHOD=NONE` fails loudly rather than concatenating ciphertext.
- **One curl for all segments, via a `-K` config file.** Measured on device: one curl *per*
  segment cost ~1.2 s/segment - 180 separate TLS handshakes and process spawns, ~37 s for a
  5-minute track. Handing curl every URL at once reuses the connection and writes the segments to
  stdout back to back, which appended to one file is exactly the concatenation wanted. A config
  file sidesteps command-line length limits.
- **curl, not Node's http** - this service runs in a webOS jail whose `/dev` has `urandom` but no
  `/dev/random`, and TLS stacks that want `/dev/random` abort at init. curl (the patched
  `curl-tls13` build) seeds from `/dev/urandom` and completes a modern handshake the media
  pipeline cannot.
- **Flat, dotted filename prefix in `/media/internal/`** - `fs.mkdirSync()` silently fails in this
  jail, so no subdirectory is possible. `/media/internal` is the user's USB-visible partition
  (its top level holds their DCIM, music and downloads), so buffer files are dotfiles:
  `.scplayer_<trackid>.mp3`. Not `/tmp`, which is a ~40 MB tmpfs that an hour-long DJ set would
  blow straight through.
- **Never use `fs.existsSync`.** Pairing it with `statSync` inside a swallowing `try/catch`
  reported 0 bytes for an entire download that was in fact writing correctly. `statSync` throwing
  *is* the existence check; `fileSize()` returns -1 when absent.
- **`postinst` registers the service on LS2.** Installing only copies files into place; without
  the registration every `palm://com.cmcs.playersoundcloud.service/` call fails with "Service does
  not exist". webOS wipes those files on each reinstall, so it must run every time.

### Buffer lifecycle - this is a streaming app, not a library

At most the playing track and the next one are on disk:

- The app prefetches the next track while the current one plays, so only the first track of a
  session waits.
- `releaseTrack` deletes a track's file as playback moves past it.
- `clearCache` runs on app unload, and the service sweeps leftovers at startup, so a crash or
  battery pull cannot leave audio behind.
- Nothing survives the session by design - there is no cross-session cache and no eviction policy
  to tune.

### Measured throughput (real hardware, over wifi)

| what | result |
|---|---|
| plain file, 480,697 bytes | 840 ms - **559 KB/s** |
| HLS, one curl per segment | ~1.2 s/segment (180 segments) - rejected |
| HLS, single batched curl | see below |

## What can and cannot play (measured, not assumed)

A track's `policy` decides everything, and the two restricted cases are **different mechanisms** -
conflating them led this project down a wrong path once already.

| policy | progressive resolve | encrypted variants | result here |
|---|---|---|---|
| (none) / `ALLOW` | 200 | 0% | **full playback** |
| `SNIP` | 200 | **0%** | 30s only - that is the entire asset |
| `MONETIZE` | **404** | 77% | **unplayable** |

**`MONETIZE` - a DRM wall.** The full track exists but its only playable form is Widevine-encrypted
CENC: `stream/ctr-encrypted-hls`, fMP4 segments from
`playback.media-streaming.soundcloud.cloud/cenc/...`, and a license POST to
`license.media-streaming.soundcloud.cloud/playback/widevine`.

This is a DRM gate, **not** a login gate. Confirmed with two browser HAR captures of the same track
("In the End", id 219074813) - one logged in, one logged out with the session cleared. Both played
it, both via Widevine. Browsers succeed because they ship a Widevine CDM; webOS 3.0.5 has none and
cannot get one. Logging in would not help.

**`SNIP` - no full track is published at all.** Nothing to do with DRM: measured across 191 SNIP
tracks, **none** had any encrypted transcoding. Both non-DRM paths are literally 30-second assets -
`cf-preview-media/preview/0/30/...` and `cf-hls-media/playlist/0/30/...` (5 segments, 29.8s) - and
the API reports the track's own `duration` as 30000ms. There is no longer version behind a
different protocol. Anonymous browser sessions can't play these at all, so this app getting 30
seconds is *more* than a browser manages, not less.

Both are filtered out of the queue by default, with counts reported so a short list is never a
mystery. `SCConfig.ALLOW_PREVIEWS` re-admits the SNIP ones (tagged "preview") if wanted. Failed
streams auto-skip, bounded at 5 consecutive.

Practical consequence: major-label catalogue is largely unreachable, while the independent content
SoundCloud is actually known for plays in full. Searching **tracks** surfaces far more playable
material than searching **playlists**, which skew commercial.

### Evaluated and rejected: org.webosports.app.music

[`Herrie82/org.webosports.app.music`](https://github.com/Herrie82/org.webosports.app.music)
ships a multi-provider music app with a backend daemon on port 8730. Its SoundCloud connector is
**not implemented** - its own `docs/MUSIC-CONNECTORS.md` verifies only spotify+youtube on device
and lists SoundCloud under "when we pick this up". Its research reaches the same conclusion as
this project ("public API, direct no-DRM stream URLs"). Its "shared stream-URL player (gst sink)"
would remove buffering waits, but measured throughput here (2.7 MB/s from SoundCloud's CDN, a
76 MB mix in 28s, a normal song in ~2s) makes that unnecessary, and it would not affect DRM.

## Status

- Build/install/launch loop working against real hardware.
- `js/src/` reconstructed from the shipped bundle and verified.
- `js/src/sc-api.js` written: OAuth token handling, search, track lookup, and a single
  `SCApi.streamUrl()` seam for the direct-vs-relay decision. Mock-backed so the UI is testable
  without credentials.
- TLS packages installed on the device and confirmed working (metadata over https reaches the app).
- Companion audio service built, registered on LS2, and confirmed downloading over https on
  hardware; `MOCK` fixtures point at real https mp3s so the whole fetch-and-play path runs without
  SoundCloud credentials.
- **Blocked on:** SoundCloud API credentials. Registration needs an Artist Pro subscription;
  request pending with support. Everything is behind `SCConfig.MOCK` and one `CLIENT_ID`, so the
  switch is a config change, not a code change.

### Service commands

    luna-send -n 1 -f palm://com.cmcs.playersoundcloud.service/fetchTrack \
        {"trackId":"123","url":"https://..."}
    luna-send -n 1 -f palm://com.cmcs.playersoundcloud.service/getFetchStatus {"trackId":"123"}
    luna-send -n 1 -f palm://com.cmcs.playersoundcloud.service/cancelFetch   {"trackId":"123"}
    luna-send -n 1 -f palm://com.cmcs.playersoundcloud.service/clearCache    {}
    luna-send -n 1 -f palm://com.cmcs.playersoundcloud.service/httpRequest   {"url":"https://..."}

After reinstalling, kill any running instance or it keeps serving stale code - the `postinst` does
this, but if you are editing the service by hand:

    for p in `ps ax | grep com.cmcs.playersoundcloud.service.js | grep -v grep | awk '{print $1}'`; do kill -9 $p; done

## Forced landscape, and the TouchPad Go (measured, 2026-09-19)

The app is landscape-only. That used to be a flat `PalmSystem.setWindowOrientation("right")`,
which is landscape **only on a portrait-native panel**. The HP TouchPad Go (7" prototype,
codename Opal) has the same 1024x768 panel mounted **landscape-native**, so "right" rotated the
app into portrait. `js/sc-device.js` now picks the orientation per device: `"up"` on the Go,
`"right"` everywhere else.

emu7800 identifies the Go by `PDL_GetHardwareID() == 701`, but that is a PDK call and this is a
`type: "web"` app with no libpdl. What the web runtime actually exposes, read off the Go:

| source | value on the Go | distinguishes it? |
| --- | --- | --- |
| `PalmSystem.deviceInfo.modelName` | `TouchPad Go` | **yes** - full TouchPad is `TouchPad` |
| `navigator.userAgent` | `... wOSSystem/234.83 Safari/534.6 TouchPad/1.0` | no - same as the TouchPad |
| `deviceInfo.screenWidth/Height` | `1024` / `768` | no - reported landscape on both |
| `com.palm.properties.productLineName` | `TouchPad` | no |
| `/etc/palm-build-info` BUILDNAME | `Nova-ATT-Topaz` | no - it runs the 9.7" TouchPad build |
| `com.palm.properties.boardType` | `opal-3G-dvt1` | yes, but not visible to a web app |
| `/proc/cpuinfo` Hardware | `SHORTLOIN` (TouchPad: `TENDERLOIN`) | yes, but not visible to a web app |

So the model name is the only usable signal, and `sc-device.js` matches on it. It also keeps a
settled-geometry backstop: if the window is still portrait ~3s after launch, it flips once. That
check is deliberately slow and twice-confirmed, because the window is briefly in the launcher's
orientation right after `setWindowOrientation()` and an eager check would flip a correct TouchPad
into portrait.

Verified on hardware (device log, app launch):

    SCDevice: orientation=up go=true deviceInfo={"modelName":"TouchPad Go",...,"screenWidth":1024,
    "screenHeight":768,"maximumCardWidth":1024,"maximumCardHeight":740,...} inner=1024x740

`inner=1024x740` is landscape and matches `maximumCard*`, and a `takeScreenShot` confirmed the
normal landscape layout.

## Building

    ./build.sh        # regenerates js/build.js, then palm-package via powershell

**A version bump has to touch two files.** `appinfo.json` is what `build.sh` reads to work out the
ipk name, but `palm-package` names the ipk from `com.cmcs.playersoundcloud.package/packageinfo.json`.
Bump only one and the build fails with `ERROR: palm-package failed - IPK not created` while the
package it actually wrote sits there under the old version number.

Uses the shared devkit at `../devkit/SDK/bin`. Install/launch:

    powershell.exe -Command "& 'C:\...\devkit\SDK\bin\palm-install.bat' '...\com.cmcs.playersoundcloud_4.4.2_all.ipk'"
    powershell.exe -Command "& 'C:\...\devkit\SDK\bin\palm-launch.bat' com.cmcs.playersoundcloud"

To re-run the TLS probe, point `appinfo.json`'s `main` at `probe.html`, rebuild, install, launch,
then read the results off the screen or from the device log:

    grep -ai tlsprobe /var/log/messages | tail -30

Note `palm-log -f` produced no output on this device; the `/var/log/messages` grep over
`novacom -t open tty://` is what worked. Also, `palm-install -list` is not a valid flag - it is
`--device-list`.
