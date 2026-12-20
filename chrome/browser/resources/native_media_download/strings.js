// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

// chrome.i18n reads catalogs from disk, not component extension resources.
const messages = {
  name: 'Media downloads',
  quickDownload: 'Quick download media',
  help: 'Direct HTTP(S) images, video and audio only. Blob/MSE streams, HLS/DASH assembly and DRM are not supported. Downloads use Chromium\'s download manager and are never opened automatically. Some sites require referrers that this downloader cannot supply.',
  siteSettings: 'Automatic downloads for a site',
  siteOrigin: 'Exact site origin (scheme, host and port)',
  automatic: 'Allow automatic downloads from this site',
  images: 'Images',
  videos: 'Video',
  audio: 'Audio',
  image: 'Image',
  video: 'Video',
  preferHighest: 'Prefer the largest advertised image or highest data-height/data-bitrate source',
  highResolutionOnly: 'High resolution only: images at least 1280px on one side, video at least 720px on its shorter side. Audio has no spatial threshold.',
  save: 'Save site rule',
  saved: 'Site rule saved. Up to 10 automatic downloads per page; failed attempts also count.',
  detectedMedia: 'Media on this page',
  savedSites: 'Saved sites',
  summary: '$1 detected; $2 / $3 automatic attempts on this page.',
  download: 'Download',
  downloadStarted: 'Download started. Check Downloads for progress or security warnings.',
  openDownloads: 'Open Downloads',
  remove: 'Remove',
  on: 'on',
  off: 'off',
  unavailable: 'Media downloads are unavailable for this tab.',
  untrustedSender: 'Untrusted media downloads request.',
  settingsPanelOnly: 'Change site rules from the Media downloads panel.',
  invalidOrigin: 'Enter an HTTP or HTTPS site origin.',
  allowlistFull: 'The allowlist is full (100 sites).',
  privateDisabled: 'Media downloads are disabled in private windows.',
  mediaGone: 'This media is no longer available. Refresh the panel.',
  unknownCommand: 'Unknown media downloads command.',
  directOnly: 'Only direct HTTP(S) media files can be downloaded.',
};

export function getMessage(key, substitutions = []) {
  return messages[key]?.replace(/\$(\d+)/g,
      (_, index) => String(substitutions[Number(index) - 1] ?? '')) || '';
}
