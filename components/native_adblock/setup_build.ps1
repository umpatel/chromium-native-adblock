# Copyright 2026 The Chromium Authors
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.

param(
    [string]$OutputDirectory = 'out\Adblock',
    [switch]$Build,
    [switch]$RunTests
)

$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..\..')
try {
    if (-not $env:DEPOT_TOOLS_WIN_TOOLCHAIN) {
        $env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
    }
    $preset = Join-Path $PSScriptRoot 'build_args.gn'
    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
    $arguments = Join-Path $OutputDirectory 'args.gn'
    if (-not (Test-Path $arguments)) {
        Copy-Item $preset $arguments
    }
    & gn gen $OutputDirectory
    if ($LASTEXITCODE -ne 0) {
        throw 'GN generation failed.'
    }
    if ($Build -or $RunTests) {
        $targets = @('chrome', 'native_adblock_unittests')
        if ($RunTests) {
            $targets += @('browser_tests', 'blink_unittests')
        }
        & autoninja -C $OutputDirectory @targets
        if ($LASTEXITCODE -ne 0) {
            throw 'Native-adblock build failed.'
        }
    }
    if ($RunTests) {
        & (Join-Path $OutputDirectory 'native_adblock_unittests.exe')
        if ($LASTEXITCODE -ne 0) {
            throw 'Native-adblock unit tests failed.'
        }
        & (Join-Path $OutputDirectory 'blink_unittests.exe') `
            '--gtest_filter=WebDocumentSubresourceFilterTest.*'
        if ($LASTEXITCODE -ne 0) {
            throw 'Subresource-filter composition tests failed.'
        }
        & (Join-Path $OutputDirectory 'browser_tests.exe') `
            '--gtest_filter=NativeAdblock*' '--test-launcher-jobs=1' '--headless'
        if ($LASTEXITCODE -ne 0) {
            throw 'Native-adblock browser tests failed.'
        }
    }
} finally {
    Pop-Location
}
