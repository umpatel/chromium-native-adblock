// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

(() => {
  const utils = globalThis.NativeMediaUtils;
  let timer;
  let last = '';
  let stopped = false;

  function scan() {
    if (stopped || document.hidden) {
      return;
    }
    const candidates = new Map();
    const elements = document.querySelectorAll('img,video,audio');
    for (let index = 0; index < Math.min(elements.length, 1000); index++) {
      const element = elements[index];
      const kind = element.tagName === 'IMG' ? 'image' :
          element.tagName === 'VIDEO' ? 'video' : 'audio';
      const sources = [...element.querySelectorAll('source')];
      const playlist = kind !== 'image' && sources.find(source =>
        utils.isHlsUrl(utils.mediaUrl(source.src, document.baseURI)));
      const currentUrl = utils.mediaUrl(element.currentSrc || element.src, document.baseURI) ||
          (playlist && utils.mediaUrl(playlist.src, document.baseURI));
      if (!currentUrl || (kind !== 'image' && element.mediaKeys)) {
        continue;
      }
      let url = currentUrl;
      let width = kind === 'image' ? element.naturalWidth : element.videoWidth || 0;
      let height = kind === 'image' ? element.naturalHeight : element.videoHeight || 0;
      const currentWidth = width;
      const currentHeight = height;
      if (kind === 'image') {
        const picture = element.parentElement?.tagName === 'PICTURE' ?
            element.parentElement : null;
        const srcsets = [element.srcset, ...(picture ?
            [...picture.querySelectorAll('source')].map(source => source.srcset) : [])];
        let best;
        let advertisedWidth = 0;
        for (const srcset of srcsets) {
          const candidate = utils.largestSrcset(srcset, document.baseURI);
          const candidateWidth = candidate?.descriptor === 'w' ? candidate.value :
              (candidate?.value || 0) * (element.clientWidth || width);
          if (candidate && candidateWidth > advertisedWidth) {
            best = candidate;
            advertisedWidth = candidateWidth;
          }
        }
        if (best && advertisedWidth >= width) {
          url = best.url;
          if (advertisedWidth > width) {
            height = width ? height * advertisedWidth / width : 0;
            width = advertisedWidth;
          }
        }
      } else {
        let quality = kind === 'video' ? height : 0;
        for (const source of sources) {
          const nextUrl = utils.mediaUrl(source.src, document.baseURI);
          const value = Number(source.getAttribute(kind === 'video' ?
              'data-height' : 'data-bitrate'));
          if (nextUrl && value > quality) {
            url = nextUrl;
            if (kind === 'video') {
              width = height ? width * value / height : 0;
              height = value;
            }
            quality = value;
          }
        }
      }
      const candidate = utils.normalizeCandidate({
        url, currentUrl, kind, width, height, currentWidth, currentHeight,
      });
      const previous = candidates.get(url);
      if (candidate && (!previous ||
          candidate.width * candidate.height > previous.width * previous.height)) {
        candidates.set(url, candidate);
      }
    }
    const values = [...candidates.values()]
        .sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 100);
    const fingerprint = JSON.stringify(values);
    if (fingerprint !== last) {
      last = fingerprint;
      chrome.runtime.sendMessage({type: 'discover', candidates: values}).catch(() => {
        stopped = true;
        observer.disconnect();
      });
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(scan, 750);
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['src', 'srcset', 'sizes', 'data-height', 'data-bitrate'],
  });
  document.addEventListener('load', schedule, true);
  document.addEventListener('loadedmetadata', schedule, true);
  document.addEventListener('visibilitychange', schedule);
  chrome.runtime.onMessage.addListener(message => {
    if (message.type === 'rescan') {
      last = '';
      schedule();
    }
  });
  scan();
})();
