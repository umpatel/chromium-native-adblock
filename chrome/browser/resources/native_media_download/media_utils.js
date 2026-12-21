// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

(() => {
  const kinds = new Set(['image', 'video', 'audio']);
  const unsafeExtensions = /\.(?:exe|dll|msi|bat|cmd|ps1|lnk|com|scr|js|html?|m3u|mpd)$/i;

  function isHlsUrl(value) {
    try {
      return /\.m3u8$/i.test(decodeURIComponent(new URL(value).pathname));
    } catch {
      return false;
    }
  }

  function mediaUrl(value, base) {
    if (typeof value !== 'string' || value.length > 8192) {
      return null;
    }
    try {
      const url = new URL(value, base);
      if (!['http:', 'https:'].includes(url.protocol) ||
          url.username || url.password ||
          unsafeExtensions.test(decodeURIComponent(url.pathname))) {
        return null;
      }
      url.hash = '';
      return url.href;
    } catch {
      return null;
    }
  }

  function origin(value) {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) &&
          !url.username && !url.password ? url.origin : null;
    } catch {
      return null;
    }
  }

  function normalizeCandidate(value) {
    if (!value || !kinds.has(value.kind)) {
      return null;
    }
    const url = mediaUrl(value.url);
    const currentUrl = mediaUrl(value.currentUrl) || url;
    if (!url) {
      return null;
    }
    const dimension = n => Number.isFinite(n) && n > 0 ?
        Math.min(Math.floor(n), 100000) : 0;
    return {
      url,
      currentUrl,
      kind: value.kind,
      width: dimension(value.width),
      height: dimension(value.height),
      currentWidth: dimension(value.currentWidth ?? value.width),
      currentHeight: dimension(value.currentHeight ?? value.height),
      hls: isHlsUrl(url),
    };
  }

  function normalizeRule(value = {}) {
    return {
      enabled: value.enabled === true,
      images: value.images !== false,
      videos: value.videos !== false,
      audio: value.audio === true,
      preferHighest: value.preferHighest !== false,
      highResolutionOnly: value.highResolutionOnly !== false,
      hls: value.hls === true,
    };
  }

  function eligible(candidate, rule) {
    if (!rule.enabled ||
        !rule[{image: 'images', video: 'videos', audio: 'audio'}[candidate.kind]]) {
      return false;
    }
    if (candidate.hls) {
      // The selected playlist's advertised resolution is checked before fetching segments.
      return rule.hls;
    }
    if (!rule.highResolutionOnly || candidate.kind === 'audio') {
      return true;
    }
    const width = rule.preferHighest ? candidate.width : candidate.currentWidth;
    const height = rule.preferHighest ? candidate.height : candidate.currentHeight;
    return candidate.kind === 'image' ?
        Math.max(width, height) >= 1280 : Math.min(width, height) >= 720;
  }

  function largestSrcset(srcset, base) {
    if (typeof srcset !== 'string' || srcset.length > 32768) {
      return null;
    }
    let remaining = srcset;
    let best = null;
    let descriptorKind = null;
    for (let count = 0; remaining && count < 64; count++) {
      remaining = remaining.replace(/^[\s,]+/, '');
      const token = /^[^\s]+/.exec(remaining);
      if (!token) {
        break;
      }
      let source = token[0];
      remaining = remaining.slice(source.length);
      let descriptor = '';
      if (source.endsWith(',')) {
        source = source.replace(/,+$/, '');
      } else {
        const end = remaining.indexOf(',');
        descriptor = (end < 0 ? remaining : remaining.slice(0, end)).trim();
        remaining = end < 0 ? '' : remaining.slice(end + 1);
      }
      const match = descriptor ? /^([0-9]+(?:\.[0-9]+)?)(w|x)$/.exec(descriptor) :
          ['', '1', 'x'];
      const url = mediaUrl(source, base);
      if (!match || !url || Number(match[1]) <= 0 ||
          (match[2] === 'w' && !Number.isInteger(Number(match[1])))) {
        continue;
      }
      if (descriptorKind && descriptorKind !== match[2]) {
        return null;
      }
      descriptorKind = match[2];
      if (!best || Number(match[1]) > best.value) {
        best = {url, value: Number(match[1]), descriptor: match[2]};
      }
    }
    return best;
  }

  function filename(candidate) {
    const url = new URL(candidate.url);
    let name;
    try {
      name = decodeURIComponent(url.pathname.split('/').pop() || '');
    } catch {
      name = '';
    }
    name = name.replace(/[<>:"/\\|?*\x00-\x1f%]/g, '_')
        .replace(/[. ]+$/, '').slice(0, 120);
    if (!name || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
      name = candidate.kind + '.bin';
    }
    const host = url.hostname.replace(/[^a-zA-Z0-9.-]/g, '_').slice(0, 100);
    return `Media/${host}/${name}`;
  }

  globalThis.NativeMediaUtils = Object.freeze({
    mediaUrl, isHlsUrl, origin, normalizeCandidate, normalizeRule, eligible,
    largestSrcset, filename,
  });
})();
