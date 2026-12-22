# Copyright 2026 The Chromium Authors
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.

param(
    [string]$OutputDirectory = 'out\AdblockRelease',
    [int]$Jobs = 10,
    [switch]$PackageOnly
)

$ErrorActionPreference = 'Stop'
if ($Jobs -lt 1) {
    throw 'Jobs must be positive.'
}

Push-Location (Join-Path $PSScriptRoot '..\..')
try {
    $env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
    $arguments = Join-Path $OutputDirectory 'args.gn'
    if (-not (Test-Path $arguments)) {
        Copy-Item (Join-Path $PSScriptRoot 'package_build_args.gn') $arguments
    }
    $settings = Get-Content $arguments -Raw
    foreach ($setting in @('is_debug = false', 'is_component_build = false',
                          'generate_about_credits = true',
                          'enable_native_adblock = true',
                          'enable_native_media_download = true',
                          'proprietary_codecs = true',
                          'ffmpeg_branding = "Chrome"')) {
        if ($settings -notmatch "(?m)^\s*$([regex]::Escape($setting))\s*$") {
            throw "Packaging requires an explicit '$setting' in args.gn."
        }
    }
    if (-not $PackageOnly) {
        & gn gen $OutputDirectory
        if ($LASTEXITCODE -ne 0) {
            throw 'Release GN generation failed.'
        }
        & autoninja -C $OutputDirectory "-j$Jobs" mini_installer native_adblock_unittests
        if ($LASTEXITCODE -ne 0) {
            throw 'Installer build failed.'
        }
        & (Join-Path $OutputDirectory 'native_adblock_unittests.exe')
        if ($LASTEXITCODE -ne 0) {
            throw 'Native-adblock unit tests failed.'
        }
    }

    $package = Join-Path $OutputDirectory 'package'
    New-Item -ItemType Directory -Force -Path $package | Out-Null
    $installer = Join-Path $package 'Chromium-Native-Adblock-Windows-x64.exe'
    Copy-Item (Join-Path $OutputDirectory 'mini_installer.exe') $installer -Force
    Copy-Item (Join-Path $PSScriptRoot 'INSTALL.txt') $package -Force
    Copy-Item 'LICENSE' (Join-Path $package 'LICENSE.txt') -Force
    Copy-Item 'third_party\mux_js\LICENSE' (Join-Path $package 'mux-js-LICENSE.txt') -Force
    & 'third_party\cpython3\host\bin\python3.exe' `
        (Join-Path $PSScriptRoot 'package_sources.py') `
        (Join-Path $package 'CopyleftSources.zip')
    if ($LASTEXITCODE -ne 0) {
        throw 'Source-notice archive generation failed.'
    }
    Get-ChildItem $package -File | Where-Object { $_.Name -ne 'SHA256SUMS.txt' } |
        Sort-Object Name | ForEach-Object {
            $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            "$hash  $($_.Name)"
        } |
        Set-Content (Join-Path $package 'SHA256SUMS.txt') -Encoding ascii
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $bundle = Join-Path $OutputDirectory 'Chromium-Native-Adblock-Windows-x64.zip'
    if (Test-Path $bundle) {
        Remove-Item -LiteralPath $bundle
    }
    [IO.Compression.ZipFile]::CreateFromDirectory(
        (Resolve-Path $package).Path,
        $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($bundle))
    Write-Output "Installer: $((Resolve-Path $installer).Path)"
    Write-Output "Transfer bundle: $((Resolve-Path $bundle).Path)"
} finally {
    Pop-Location
}
