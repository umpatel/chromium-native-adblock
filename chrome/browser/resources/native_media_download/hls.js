// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

(() => {
  const utils = globalThis.NativeMediaUtils;
  const maxBytes = 256 * 1024 * 1024;
  const maxSegments = 2000;
  const fail = key => {
 throw new Error(key);
};

  function attributes(text) {
    const result = {};
    let remaining = text;
    while (remaining) {
      const match = /^([A-Z0-9-]+)=("[^"]*"|[^,"]+)(?:,|$)/.exec(remaining);
      if (!match || Object.hasOwn(result, match[1])) {
        fail('hlsInvalid');
      }
      result[match[1]] = match[2].replace(/^"|"$/g, '');
      remaining = remaining.slice(match[0].length);
    }
    return result;
  }

  function parsePlaylist(text, base) {
    if (text.length > 1024 * 1024 || !/^#EXTM3U(?:\r?\n|$)/.test(text)) {
      fail('hlsInvalid');
    }
    const lines = text.split(/\r?\n/).map(line => line.trim());
    const variants = [];
    const segments = [];
    const externalAudio = new Set();
    let variant;
    let duration;
    let rangeText;
    let init;
    let ended = false;
    let previous;
    const address = value => utils.mediaUrl(value, base) || fail('hlsInvalid');
    const range = (value, url, last) => {
      if (!value) {
        return null;
      }
      const match = /^(\d+)(?:@(\d+))?$/.exec(value);
      if (!match) {
        fail('hlsInvalid');
      }
      const length = Number(match[1]);
      const start = match[2] !== undefined ? Number(match[2]) :
          last?.url === url && last.range ? last.range.end + 1 : NaN;
      const end = start + length - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || length <= 0 || length > maxBytes) {
        fail('hlsInvalid');
      }
      return {start, end};
    };
    for (const line of lines.slice(1)) {
      if (!line) {
        continue;
      }
      if (line.startsWith('#EXT-X-SESSION-KEY:') ||
          (line.startsWith('#EXT-X-KEY:') &&
           attributes(line.slice(11)).METHOD !== 'NONE')) {
        fail('hlsEncrypted');
      }
      if (/^#EXT-X-(?:DISCONTINUITY(?:$|:)|GAP(?:$|:)|SKIP:|PART:|PRELOAD-HINT:|DEFINE:|I-FRAMES-ONLY)/.test(line)) {
        fail('hlsUnsupported');
      }
      if (line === '#EXT-X-ENDLIST') {
        ended = true;
      } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
        if (variant || duration !== undefined) {
          fail('hlsInvalid');
        }
        variant = attributes(line.slice(18));
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const media = attributes(line.slice(13));
        if (media.TYPE === 'AUDIO' && media.URI) {
          externalAudio.add(media['GROUP-ID']);
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const map = attributes(line.slice(11));
        const url = address(map.URI);
        const next = {url, range: range(map.BYTERANGE, url)};
        if (segments.length || init) {
          if (JSON.stringify(next) !== JSON.stringify(init)) {
            fail('hlsUnsupported');
          }
        }
        init = next;
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        if (rangeText) {
          fail('hlsInvalid');
        }
        rangeText = line.slice(17);
      } else if (line.startsWith('#EXTINF:')) {
        if (duration !== undefined) {
          fail('hlsInvalid');
        }
        duration = Number(line.slice(8).split(',')[0]);
        if (!Number.isFinite(duration) || duration <= 0) {
          fail('hlsInvalid');
        }
      } else if (!line.startsWith('#')) {
        const url = address(line);
        if (variant) {
          const dimensions = /^(\d+)x(\d+)$/.exec(variant.RESOLUTION || '');
          variants.push({
            url, width: Number(dimensions?.[1] || 0), height: Number(dimensions?.[2] || 0),
            bandwidth: Number(variant['AVERAGE-BANDWIDTH'] || variant.BANDWIDTH) || 0,
            audio: variant.AUDIO,
          });
          variant = undefined;
        } else {
          if (duration === undefined || ended || segments.length >= maxSegments) {
            fail('hlsInvalid');
          }
          previous = {url, range: range(rangeText, url, previous)};
          segments.push(previous);
          rangeText = undefined;
          duration = undefined;
        }
      }
    }
    if (variant || duration !== undefined || rangeText ||
        (variants.length && (segments.length || init))) {
      fail('hlsInvalid');
    }
    if (variants.length) {
      const available = variants.filter(value => !externalAudio.has(value.audio));
      if (!available.length) {
        fail('hlsSeparateAudio');
      }
      return {variants: available, segments: []};
    }
    if (!ended) {
      fail('hlsLive');
    }
    if (!segments.length) {
      fail('hlsInvalid');
    }
    return {variants: [], segments, init};
  }

  async function fetchBytes(part, signal, limit) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const response = await fetch(part.url, {
          credentials: 'include',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
          headers: part.range ?
              {Range: `bytes=${part.range.start}-${part.range.end}`} : {},
        });
        if (!response.ok || !response.body || !utils.mediaUrl(response.url) ||
            (part.url.startsWith('https:') && !response.url.startsWith('https:'))) {
          fail('hlsNetwork');
        }
        if (part.range && (response.status !== 206 ||
            !response.headers.get('Content-Range')?.startsWith(
                `bytes ${part.range.start}-${part.range.end}/`))) {
          fail('hlsRange');
        }
        const reader = response.body.getReader();
        const chunks = [];
        let length = 0;
        try {
          while (true) {
            const {done, value} = await reader.read();
            if (done) {
              break;
            }
            length += value.byteLength;
            if (length > limit) {
              fail('hlsSize');
            }
            chunks.push(value);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (!length || (part.range &&
            length !== part.range.end - part.range.start + 1)) {
          fail('hlsNetwork');
        }
        return {bytes: new Uint8Array(await new Blob(chunks).arrayBuffer()), url: response.url};
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 2 || ['hlsSize', 'hlsRange'].includes(error.message)) {
          throw error;
        }
      }
    }
  }

  async function loadPlaylist(url, signal) {
    if (!utils.mediaUrl(url)) {
      fail('hlsInvalid');
    }
    const result = await fetchBytes({url}, signal, 1024 * 1024);
    return parsePlaylist(new TextDecoder().decode(result.bytes), result.url);
  }

  function orderedVariants(variants, preferHighest) {
    return preferHighest ? [...variants].sort((a, b) =>
      b.width * b.height - a.width * a.height || b.bandwidth - a.bandwidth) : variants;
  }

  async function resolvePlaylist(choice, signal, preferHighest = true) {
    const visited = new Set();
    for (let depth = 0; depth < 4; depth++) {
      if (visited.has(choice.url)) {
        fail('hlsInvalid');
      }
      visited.add(choice.url);
      const playlist = await loadPlaylist(choice.url, signal);
      if (!playlist.variants.length) {
        return {...playlist, width: choice.width || 0, height: choice.height || 0};
      }
      choice = orderedVariants(playlist.variants, preferHighest)[0];
    }
    fail('hlsInvalid');
  }

  async function assemble(playlist, signal, progress) {
    const parts = [...(playlist.init ? [playlist.init] : []), ...playlist.segments];
    const chunks = [];
    let bytes = 0;
    let extension;
    for (let i = 0; i < parts.length; i++) {
      const result = await fetchBytes(parts[i], signal, Math.min(32 * 1024 * 1024, maxBytes - bytes));
      const data = result.bytes;
      const box = String.fromCharCode(...data.slice(4, 8));
      if (i === 0) {
        extension = playlist.init && box === 'ftyp' ? 'mp4' :
            !playlist.init && data.length >= 188 && data.length % 188 === 0 &&
                data[0] === 0x47 ? 'ts' :
            !playlist.init && data[0] === 0xff && (data[1] & 0xf6) === 0xf0 ? 'aac' : null;
        if (!extension) {
          fail('hlsUnsupported');
        }
      } else if ((extension === 'mp4' && !['styp', 'moof', 'sidx', 'emsg'].includes(box)) ||
          (extension === 'ts' && (data[0] !== 0x47 || data.length % 188 !== 0)) ||
          (extension === 'aac' && !(data[0] === 0xff && (data[1] & 0xf6) === 0xf0))) {
        fail('hlsUnsupported');
      }
      bytes += data.byteLength;
      chunks.push(data);
      progress({completed: i + 1, total: parts.length, bytes});
    }
    signal.throwIfAborted();
    return {
      blob: new Blob(chunks, {type: {mp4: 'video/mp4', ts: 'video/mp2t', aac: 'audio/aac'}[extension]}),
      extension,
    };
  }

  globalThis.NativeHls = Object.freeze({
    parsePlaylist, loadPlaylist, orderedVariants, resolvePlaylist, assemble,
  });
})();
