// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const resources = path.resolve(__dirname, '..', '..', '..', 'browser',
    'resources', 'native_media_download');
const base = 'https://media.test/path/master.m3u8?signature=keep';
const media = lines => '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + lines +
    '\n#EXT-X-ENDLIST\n';
const segment = '#EXTINF:4,\na.ts';

function harness(routes = {}) {
  const requests = [];
  const context = vm.createContext({
    URL, Blob, TextDecoder, AbortSignal,
    fetch: async (url, options) => {
      requests.push({url, ...options});
      options.signal.throwIfAborted();
      let route = routes[url];
      if (!route) {
        throw new Error('Unexpected request: ' + url);
      }
      if (typeof route === 'function') {
        route = await route();
      }
      const response = new Response(route.body ?? route, {
        status: route.status || 200, headers: route.headers || {},
      });
      Object.defineProperty(response, 'url', {value: route.url || url});
      return response;
    },
  });
  for (const file of ['media_utils.js', 'hls.js']) {
    vm.runInContext(fs.readFileSync(path.join(resources, file), 'utf8'), context);
  }
  return {hls: context.NativeHls, requests};
}

test('master playlists preserve URLs and order advertised qualities without guessing', () => {
  const {hls} = harness();
  const playlist = hls.parsePlaylist(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
low.m3u8?token=a,b
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720
../high.m3u8?token=unchanged
`, base);
  assert.equal(playlist.variants.length, 2);
  assert.equal(playlist.variants[0].url, 'https://media.test/path/low.m3u8?token=a,b');
  assert.equal(hls.orderedVariants(playlist.variants, true)[0].height, 720);
  assert.equal(hls.orderedVariants(playlist.variants, false)[0].height, 360);
});

test('encrypted playlists are rejected before any key or segment request', async () => {
  for (const line of ['#EXT-X-KEY:METHOD=AES-128,URI="never-request.key"',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="never-request.key"',
    '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="never-request.key"']) {
    const {hls, requests} = harness({[base]: media(line + '\n' + segment)});
    await assert.rejects(hls.resolvePlaylist({url: base}, new AbortController().signal),
        /hlsEncrypted/);
    assert.equal(requests.length, 1);
  }
});

test('live, discontinuous, partial, missing and malformed playlists fail explicitly', () => {
  const {hls} = harness();
  for (const text of ['<html>not media</html>', media(''),
    media('#EXTINF:4,\nhttps://user:password@media.test/a.ts'),
    media('#EXTINF:4,\nfile:///a.ts'), media('#EXTINF:4,\na.exe'),
    media('#EXT-X-BYTERANGE:20\n' + segment),
    media('#EXT-X-STREAM-INF:BANDWIDTH=20\n'),
    media('#EXTINF:4,\n#EXTINF:4,\na.ts')]) {
    assert.throws(() => hls.parsePlaylist(text, base), /hlsInvalid/);
  }
  assert.throws(() => hls.parsePlaylist('#EXTM3U\n' + segment, base), /hlsLive/);
  for (const line of ['#EXT-X-DISCONTINUITY', '#EXT-X-GAP', '#EXT-X-PART:DURATION=1,URI="a.ts"']) {
    assert.throws(() => hls.parsePlaylist(media(line + '\n' + segment), base),
        /hlsUnsupported/);
  }
});

test('separate audio variants cannot silently produce a video-only download', () => {
  const {hls} = harness();
  assert.throws(() => hls.parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=200000,AUDIO="sound"
video.m3u8`, base), /hlsSeparateAudio/);
});

test('TS segments concatenate in playlist order with exact byte-range requests', async () => {
  const first = new Uint8Array(188).fill(1);
  const second = new Uint8Array(188).fill(2);
  first[0] = second[0] = 0x47;
  const url = 'https://media.test/path/a.ts';
  const {hls, requests} = harness({
    [base]: media('#EXT-X-BYTERANGE:188@188\n' + segment +
      '\n#EXT-X-BYTERANGE:188\n' + segment),
    [url]: {body: first, status: 206, headers: {'Content-Range': 'bytes 188-375/564'}},
  });
  const playlist = await hls.resolvePlaylist({url: base}, new AbortController().signal);
  assert.equal(playlist.segments[1].range.start, 376);
  const progress = [];
  // Use two separately named segments to verify their output order.
  const other = harness({
    [url]: first, 'https://media.test/path/b.ts': second,
  });
  const output = await other.hls.assemble(
      hls.parsePlaylist(media(segment + '\n#EXTINF:4,\nb.ts'), base),
      new AbortController().signal, value => progress.push(value));
  assert.equal(output.extension, 'ts');
  assert.deepEqual(Buffer.from(await output.blob.arrayBuffer()), Buffer.concat([first, second]));
  assert.equal(progress[1].completed, 2);
  const ranged = await hls.assemble({...playlist, segments: [playlist.segments[0]]},
      new AbortController().signal, () => {});
  assert.equal(ranged.blob.size, 188);
  assert.equal(requests[1].headers.Range, 'bytes=188-375');
});

test('fragmented MP4 retains one initialization section and byte-exact fragments', async () => {
  const init = Buffer.from([0, 0, 0, 12, ...Buffer.from('ftypisom')]);
  const fragment = Buffer.from([0, 0, 0, 12, ...Buffer.from('moofdata')]);
  const {hls} = harness({
    'https://media.test/path/init.mp4': init,
    'https://media.test/path/a.m4s': fragment,
  });
  const playlist = hls.parsePlaylist(media(
      '#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\na.m4s'), base);
  const output = await hls.assemble(playlist, new AbortController().signal, () => {});
  assert.equal(output.extension, 'mp4');
  assert.deepEqual(Buffer.from(await output.blob.arrayBuffer()), Buffer.concat([init, fragment]));
});

test('bad ranges, HTML segments, segment limits and cancellation never yield output', async () => {
  const {hls, requests} = harness({'https://media.test/path/a.ts': '<html>error</html>'});
  await assert.rejects(hls.assemble(hls.parsePlaylist(media(segment), base),
      new AbortController().signal, () => {}), /hlsUnsupported/);
  await assert.rejects(hls.assemble(hls.parsePlaylist(media(
      '#EXT-X-BYTERANGE:188@0\n' + segment), base),
  new AbortController().signal, () => {}), /hlsRange/);
  assert.throws(() => hls.parsePlaylist(media((segment + '\n').repeat(2001)), base),
      /hlsInvalid/);
  const count = requests.length;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(hls.resolvePlaylist({url: base}, controller.signal));
  assert.equal(requests.length, count);
});

test('nested playlist cycles are bounded and redirect bases resolve relative segments', async () => {
  const nested = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n' + base;
  const first = harness({[base]: nested});
  await assert.rejects(first.hls.resolvePlaylist({url: base}, new AbortController().signal),
      /hlsInvalid/);
  assert.equal(first.requests.length, 1);
  const second = harness({
    [base]: {body: media(segment), url: 'https://cdn.test/other/playlist.m3u8'},
  });
  const playlist = await second.hls.resolvePlaylist({url: base}, new AbortController().signal);
  assert.equal(playlist.segments[0].url, 'https://cdn.test/other/a.ts');
});

test('transient segment failures retry twice without duplicating output', async () => {
  const bytes = new Uint8Array(188);
  bytes[0] = 0x47;
  let attempts = 0;
  const {hls} = harness({
    'https://media.test/path/a.ts': () => {
      if (++attempts < 3) {
        throw new Error('Temporary network error');
      }
      return bytes;
    },
  });
  const output = await hls.assemble(hls.parsePlaylist(media(segment), base),
      new AbortController().signal, () => {});
  assert.equal(attempts, 3);
  assert.equal(output.blob.size, bytes.length);
});

test('oversized playlists and parts fail without creating an assembled file', async () => {
  const {hls, requests} = harness({
    [base]: '#EXTM3U\n' + ' '.repeat(1024 * 1024),
    'https://media.test/path/a.ts': new Uint8Array(32 * 1024 * 1024 + 1),
  });
  await assert.rejects(hls.loadPlaylist(base, new AbortController().signal), /hlsSize/);
  await assert.rejects(hls.assemble(hls.parsePlaylist(media(segment), base),
      new AbortController().signal, () => {}), /hlsSize/);
  assert.equal(requests.length, 2);
});
