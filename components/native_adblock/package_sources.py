# Copyright 2026 The Chromium Authors
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.

"""Package Rust copyleft sources and the native integration with the installer."""

import pathlib
import sys
import tomllib
import zipfile


def main():
    component = pathlib.Path(__file__).resolve().parent
    root = component.parents[1]
    vendor = root / 'third_party' / 'rust' / 'chromium_crates_io' / 'vendor'
    notices = [
        'Rust copyleft dependencies: complete vendored source and license files.',
        'Native integration: source under the Chromium BSD-style license.',
        'Other Chromium third-party notices are available at chrome://credits.',
        '',
    ]
    with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED,
                         strict_timestamps=False) as archive:
        for manifest in sorted(vendor.glob('*/Cargo.toml')):
            package = tomllib.loads(manifest.read_text(encoding='utf-8'))['package']
            license_name = package.get('license', '')
            if not any(name in license_name for name in ('MPL', 'LGPL', 'GPL')):
                continue
            notices.append(
                f"{package['name']} {package['version']}: {license_name}")
            for source in sorted(manifest.parent.rglob('*')):
                if source.is_file():
                    archive.write(source, pathlib.Path('rust') /
                                  source.relative_to(vendor))
        extensions = {'.cc', '.h', '.rs', '.mojom', '.gn', '.gni', '.ps1',
                      '.py', '.txt'}
        for source in sorted(component.iterdir()):
            if source.is_file() and source.suffix in extensions:
                archive.write(source, pathlib.Path('native_adblock') / source.name)
        archive.write(root / 'LICENSE', 'LICENSE.txt')
        archive.writestr('NOTICE.txt', '\n'.join(notices) + '\n')


if __name__ == '__main__':
    main()
