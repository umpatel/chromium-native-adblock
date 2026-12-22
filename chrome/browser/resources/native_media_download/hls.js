// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

(() => {
  const utils = globalThis.NativeMediaUtils;
  function fail(key) {
    throw new Error(key);
  }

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
    if (text.length > 16 * 1024 * 1024 || !/^#EXTM3U(?:\r?\n|$)/.test(text)) {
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
          start < 0 || length <= 0) {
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
          if (duration === undefined || ended) {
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
    const result = await fetchBytes({url}, signal, 16 * 1024 * 1024);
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

  async function downloadPart(part, signal, handle) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const writer = await handle.createWritable();
      let reader;
      const request = new AbortController();
      let timer;
      const resetTimeout = () => {
        clearTimeout(timer);
        timer = setTimeout(() => request.abort(), 30000);
      };
      try {
        resetTimeout();
        const response = await fetch(part.url, {
          credentials: 'include',
          signal: AbortSignal.any([signal, request.signal]),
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
        reader = response.body.getReader();
        let bytes = 0;
        while (true) {
          const {done, value} = await reader.read();
          if (done) {
            break;
          }
          resetTimeout();
          signal.throwIfAborted();
          await writer.write(value);
          bytes += value.byteLength;
        }
        if (!bytes || (part.range && bytes !== part.range.end - part.range.start + 1)) {
          fail('hlsNetwork');
        }
        await writer.close();
        return handle.getFile();
      } catch (error) {
        await writer.abort().catch(() => {});
        signal.throwIfAborted();
        if (attempt >= 2 || error.message === 'hlsRange' ||
            ['QuotaExceededError', 'NotAllowedError'].includes(error.name)) {
          throw error;
        }
      } finally {
        clearTimeout(timer);
        await reader?.cancel().catch(() => {});
      }
    }
  }

  async function assemble(playlist, signal, progress, output, convertToMp4 = false) {
    if (!output) {
      fail('hlsDisk');
    }
    const parts = [...(playlist.init ? [playlist.init] : []), ...playlist.segments];
    let bytes = 0;
    let extension;
    let transmuxer;
    let initialized = false;
    let produced = false;
    let pending = [];
    let buffered = 0;
    let carry = new Uint8Array();
    const flush = async () => {
      transmuxer.flush();
      const chunks = pending;
      pending = [];
      for (const chunk of chunks) {
        signal.throwIfAborted();
        await output.write(chunk);
      }
      buffered = 0;
    };
    const push = async value => {
      if (extension === 'aac') {
        transmuxer.push(value);
        buffered += value.length;
        if (buffered >= 1024 * 1024) {
          await flush();
        }
        return;
      }
      const data = new Uint8Array(carry.length + value.length);
      data.set(carry);
      data.set(value, carry.length);
      const end = data.length - data.length % 188;
      let start = 0;
      for (let offset = 0; offset < end; offset += 188) {
        if (data[offset] !== 0x47) {
          fail('hlsRemux');
        }
        const control = (data[offset + 3] >> 4) & 3;
        const payload = offset + 4 + (control === 3 ? data[offset + 4] + 1 : 0);
        if (data[offset + 3] & 0xc0) {
          fail('hlsEncrypted');
        }
        if ((control === 1 || control === 3) && (data[offset + 1] & 0x40) &&
            payload < offset + 188) {
          const table = payload + 1 + data[payload];
          if (table + 12 < offset + 188 && data[table] === 2) {
            const tableEnd = table + 3 + ((data[table + 1] & 15) << 8) +
                data[table + 2] - 4;
            let entry = table + 12 + ((data[table + 10] & 15) << 8) + data[table + 11];
            if (tableEnd > offset + 188) {
              fail('hlsRemux');
            }
            while (entry + 5 <= tableEnd) {
              if (![0x1b, 0x0f, 0x15].includes(data[entry])) {
                fail('hlsRemux');
              }
              entry += 5 + ((data[entry + 3] & 15) << 8) + data[entry + 4];
            }
          }
        }
        let key = false;
        if ((control === 1 || control === 3) && (data[offset + 1] & 0x40) &&
            payload + 9 < offset + 188 && data[payload] === 0 &&
            data[payload + 1] === 0 && data[payload + 2] === 1 &&
            (data[payload + 3] & 0xf0) === 0xe0) {
          key = control === 3 && data[offset + 4] > 0 &&
              Boolean(data[offset + 5] & 0x40);
          for (let n = payload + 9 + data[payload + 8]; n + 3 < offset + 188; n++) {
            if (data[n] === 0 && data[n + 1] === 0 &&
                ((data[n + 2] === 1 && (data[n + 3] & 31) === 5) ||
                 (data[n + 2] === 0 && data[n + 3] === 1 &&
                  n + 4 < offset + 188 && (data[n + 4] & 31) === 5))) {
              key = true;
              break;
            }
          }
        }
        if (key && buffered + offset - start >= 4 * 1024 * 1024) {
          transmuxer.push(data.subarray(start, offset));
          await flush();
          start = offset;
        }
      }
      transmuxer.push(data.subarray(start, end));
      buffered += end - start;
      carry = data.slice(end);
      if (buffered > 32 * 1024 * 1024) {
        fail('hlsRemux');
      }
    };
    for (let i = 0; i < parts.length; i++) {
      const file = await downloadPart(parts[i], signal, await output.createPart());
      const data = new Uint8Array(await file.slice(0, 188).arrayBuffer());
      const box = String.fromCharCode(...data.slice(4, 8));
      if (i === 0) {
        extension = playlist.init && box === 'ftyp' ? 'mp4' :
            !playlist.init && file.size >= 188 && file.size % 188 === 0 &&
                data[0] === 0x47 ? 'ts' :
            !playlist.init && data[0] === 0xff && (data[1] & 0xf6) === 0xf0 ? 'aac' : null;
        if (!extension) {
          fail('hlsUnsupported');
        }
        if (convertToMp4 && extension !== 'mp4') {
          if (!globalThis.muxjs?.Transmuxer) {
            fail('hlsRemux');
          }
          transmuxer = new globalThis.muxjs.Transmuxer();
          transmuxer.on('data', segment => {
            if (!initialized) {
              pending.push(segment.initSegment);
              initialized = true;
            }
            pending.push(segment.data);
            produced = true;
          });
        }
      } else if ((extension === 'mp4' && !['styp', 'moof', 'sidx', 'emsg'].includes(box)) ||
          (extension === 'ts' && (data[0] !== 0x47 || file.size % 188 !== 0)) ||
          (extension === 'aac' && !(data[0] === 0xff && (data[1] & 0xf6) === 0xf0))) {
        fail('hlsUnsupported');
      }
      const reader = file.stream().getReader();
      try {
        while (true) {
          const {done, value} = await reader.read();
          if (done) {
            break;
          }
          signal.throwIfAborted();
          if (transmuxer) {
            await push(value);
          } else {
            await output.write(value);
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      bytes += file.size;
      await output.removePart();
      progress({completed: i + 1, total: parts.length, bytes});
    }
    signal.throwIfAborted();
    if (transmuxer) {
      if (carry.length) {
        fail('hlsRemux');
      }
      await flush();
    }
    if (transmuxer && !produced) {
      fail('hlsRemux');
    }
    extension = transmuxer ? 'mp4' : extension;
    const type = extension === 'mp4' ? 'video/mp4' :
        extension === 'ts' ? 'video/mp2t' : 'audio/aac';
    return {blob: await output.complete(type), extension};
  }

  globalThis.NativeHls = Object.freeze({
    parsePlaylist, loadPlaylist, orderedVariants, resolvePlaylist, assemble,
  });
})();
