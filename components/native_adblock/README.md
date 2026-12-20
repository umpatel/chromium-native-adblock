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

Do not commit build outputs, browser profiles, downloaded personal data, or
authentication credentials.
