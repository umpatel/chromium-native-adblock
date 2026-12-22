# Native ad blocking for Chromium

Experimental Windows integration of `adblock-rust` 0.13.6. The browser owns
profile policy and filter-list downloads, a sandboxed utility service owns the
engine, and renderer snapshots provide additive request and basic cosmetic
filtering. Chromium's existing Safe Browsing filtering remains independent.

The feature is disabled in ordinary builds. Both presets in this directory
enable it. Scriptlets, advanced cosmetics, and a settings UI are not included.

## Clone the feature branch on another machine

First install depot_tools and the Windows build prerequisites described in
[Chromium's Windows instructions](../../docs/windows_build_instructions.md).
Run the following in a new, empty checkout directory with depot_tools on PATH:

```powershell
gclient config --name=src https://github.com/umpatel/chromium-native-adblock.git
git clone --config core.autocrlf=false --depth=1 --branch feature/native-adblock-rust https://github.com/umpatel/chromium-native-adblock.git src
gclient sync
```

The integration is based on Chromium revision
`4fbe04f116d71f651ec7cdcf3c63253578862df2`. Do not replace the feature branch
with the fork's upstream `main` branch when syncing.

## Build and package

From the checkout directory above:

```powershell
.\src\components\native_adblock\setup_build.ps1 -RunTests
.\src\components\native_adblock\package_build.ps1
```

The first command builds and tests the isolated debug configuration in
`src\out\Adblock`. Debug binaries require Microsoft debug runtimes and must
not be redistributed.

The second builds the Windows x64 release installer and runs native unit tests.
Transfer `src\out\AdblockRelease\Chromium-Native-Adblock-Windows-x64.zip` to
the other machine, extract it, and run the installer. See `INSTALL.txt` for
installation details, source notices, and development-build limitations.
The release installer is unsigned and has no automatic browser/security updates.

Both presets enable H.264/AAC through `proprietary_codecs = true` and
`ffmpeg_branding = "Chrome"` while retaining Chromium browser branding.
For an existing output directory, add those settings to its `args.gn` before
rebuilding; the setup scripts do not overwrite existing arguments.
The release packaging script rejects configurations without these settings.
Windows HEVC and Dolby Vision decoding depend on platform decoders and hardware;
the build flags alone do not guarantee playback. Protected streaming requires
separately licensed DRM integration and is not included. Review codec patent
and redistribution requirements before distributing binaries.

Native blocking defaults to enabled in these builds. Initial filter-list
downloads need an internet connection. For a UTF-8 local filter list, launch
the browser with `--native-adblock-rules=<absolute-path-to-rules>`.

## Media downloads

Both presets also enable the bundled Media downloads component extension through
`enable_native_media_download = true`. It uses Chromium's download manager and
is independent of the ad-blocking engine and media playback codecs.
For an existing output directory, add the flag to `args.gn` before rebuilding.

Right-click an image, video or audio element and select **Quick download media**
to save it without a Save As dialog. Right-click a page and select **Media
downloads**, or use its toolbar panel, to inspect detected media and manage site
rules. Downloads are saved under `Media/<media-host>/` in the configured download
directory; Chromium still applies download policies and security checks.

Automatic downloads are off by default. Approve an exact HTTP(S) origin and
choose images, video and/or audio. Approval does not extend to subdomains,
different ports, cross-origin embedded frames or private windows. You can remove
approval from the saved-sites list. Rules persist within the browser profile.

The high-resolution option requires images to have a side at least 1280 pixels
and videos to have a shorter side at least 720 pixels. Audio has no spatial
threshold and requires its own opt-in. The highest-rendition option selects the
largest image `srcset` candidate and media sources explicitly labelled with
`data-height` (video) or `data-bitrate` (audio); otherwise it uses the current
source. It does not guess hidden site-specific quality URLs.

There are at most 10 automatic download attempts per page navigation, with URL
deduplication. Failed attempts also count; manual downloads remain available.
Direct HTTP(S) media and unencrypted HLS (`.m3u8`) recordings are supported.
For HLS, choose a detected playlist or paste its URL into the panel's HLS field.
A dedicated tab offers advertised quality choices, progress and cancellation.
Keep it open until the assembled file finishes saving through Chromium Downloads.
**Save as MP4** is selected by default. H.264/AAC MPEG-TS or ADTS AAC is remuxed
to fragmented MP4 with the bundled Apache-licensed mux.js library, without
decoding or re-encoding. Existing fragmented MP4 is preserved. Unsupported
codecs fail explicitly; uncheck the option to retain TS/AAC instead.
Muxed MPEG-TS, fragmented MP4 with `EXT-X-MAP`, ADTS AAC, relative URLs and
byte-range segments are supported. Output retains its original `.ts`, `.mp4`
or `.aac` container when MP4 remuxing is disabled; there is no transcoding.
Media segments and assembled/remuxed output are streamed to temporary
origin-private filesystem files in the browser profile, not accumulated as a
whole-file in-memory Blob. Completed disk-backed files are copied to the
configured download directory by Chromium's download manager.
There is no fixed total-size, per-segment-size or segment-count cap. Available
disk space is the practical limit; staging plus the final copy can require
roughly twice the output size, with additional space for the current segment.
The extension's `unlimitedStorage` permission avoids the ordinary origin quota.
Network and codec buffers remain bounded; MP4 remuxing requires usable H.264
random-access boundaries within a 32 MiB codec buffer. Playlist metadata is
limited to 16 MiB and two HLS download tabs may run concurrently.
Temporary files are removed after completion/cancellation; files left by a
closed tab or crash are cleaned when the next HLS download starts.
Transient requests are retried up to twice. Media requests have a 30-second
idle timeout, reset by arriving data, rather than a total-duration deadline;
playlist requests retain a 30-second request timeout.
Downloads cannot resume after closing the HLS tab or restarting the browser.

Automatic HLS downloads require the additional **Also allow HLS recordings**
opt-in, as well as site and media-type approval. Highest-rendition selection
uses master-playlist resolution and bandwidth. Automatic high-resolution-only
video requires at least 720 pixels on the shorter side of the selected variant;
playlists without sufficient advertised/known dimensions are skipped.

Live capture, encrypted HLS (including AES-128), DRM, separate audio/video
track merging, discontinuities, DASH, arbitrary blob/MSE extraction and CSS
background images are not supported. No encryption keys are requested.
An HLS URL must be advertised by a media element or entered explicitly; there is
no network interception or site-specific extraction (including YouTube).
Some sites require referrers that the
extension download API cannot supply. Downloading never opens a file or
bypasses a security warning. Approving a site allows it to trigger file transfers
and consume bandwidth/storage; review site rules carefully.

Downloader policy tests use the existing Node test runner:

```powershell
node --test src\chrome\test\data\native_media_download\media_download.test.cjs src\chrome\test\data\native_media_download\hls.test.cjs
```

Do not commit build outputs, browser profiles, downloaded personal data, or
authentication credentials.
