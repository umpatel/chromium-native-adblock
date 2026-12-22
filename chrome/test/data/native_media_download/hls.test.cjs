// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const os = require('node:os');

const resources = path.resolve(__dirname, '..', '..', '..', 'browser',
    'resources', 'native_media_download');
const base = 'https://media.test/path/master.m3u8?signature=keep';
const media = lines => '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + lines +
    '\n#EXT-X-ENDLIST\n';
const segment = '#EXTINF:4,\na.ts';

function harness(routes = {}) {
  const requests = [];
  const context = vm.createContext({
    URL, Blob, TextDecoder, AbortSignal, AbortController, Uint8Array, ArrayBuffer,
    setTimeout, clearTimeout,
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
  context.window = context;
  vm.runInContext(fs.readFileSync(path.resolve(resources, '..', '..', '..', '..',
      'third_party', 'mux_js', 'mux-mp4.js'), 'utf8'), context);
  for (const file of ['media_utils.js', 'hls.js']) {
    vm.runInContext(fs.readFileSync(path.join(resources, file), 'utf8'), context);
  }
  return {hls: context.NativeHls, requests, muxjs: context.muxjs};
}

async function diskOutput(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chromium-hls-test-'));
  const target = path.join(directory, 'output');
  const writer = await fs.promises.open(target, 'w');
  let closed = false;
  t.after(async () => {
    if (!closed) {
      await writer.close();
    }
    fs.rmSync(directory, {recursive: true, force: true});
  });
  return {
    async createPart() {
      const file = path.join(directory, 'part');
      return {
        async createWritable() {
          const stream = await fs.promises.open(file, 'w');
          return {
            async write(bytes) { await stream.write(bytes); },
            async close() { await stream.close(); },
            async abort() { await stream.close(); },
          };
        },
        async getFile() { return fs.openAsBlob(file); },
      };
    },
    async removePart() { await fs.promises.unlink(path.join(directory, 'part')); },
    async write(bytes) { await writer.write(bytes); },
    async complete() {
      await writer.close();
      closed = true;
      return fs.openAsBlob(target);
    },
    async dispose() {
      if (!closed) {
        await writer.close();
      }
    },
  };
}

test('disk snapshots preserve media MIME type instead of downloading as text', async () => {
  const bytes = Uint8Array.of(0, 0, 0, 8, 102, 116, 121, 112);
  const snapshot = new File([bytes], 'output', {type: 'text/plain'});
  let closed = false;
  const directory = {
    async getDirectoryHandle() { return directory; },
    async getFileHandle() {
      return {
        async createWritable() {
          return {async close() { closed = true; }};
        },
        async getFile() {
          assert.equal(closed, true);
          return snapshot;
        },
      };
    },
  };
  const context = vm.createContext({
    File,
    navigator: {storage: {async getDirectory() { return directory; }}},
  });
  vm.runInContext(fs.readFileSync(path.join(resources, 'disk_storage.js'), 'utf8')
      .replace('export async function', 'async function'), context);
  const output = await context.createDiskOutput('test-job');
  const result = await output.complete('video/mp4');
  assert.equal(result.type, 'video/mp4');
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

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

test('TS segments concatenate in playlist order with exact byte-range requests', async t => {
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
      new AbortController().signal, value => progress.push(value), await diskOutput(t));
  assert.equal(output.extension, 'ts');
  assert.deepEqual(Buffer.from(await output.blob.arrayBuffer()), Buffer.concat([first, second]));
  assert.equal(progress[1].completed, 2);
  const ranged = await hls.assemble({...playlist, segments: [playlist.segments[0]]},
      new AbortController().signal, () => {}, await diskOutput(t));
  assert.equal(ranged.blob.size, 188);
  assert.equal(requests[1].headers.Range, 'bytes=188-375');
});

test('fragmented MP4 retains one initialization section and byte-exact fragments', async t => {
  const init = Buffer.from([0, 0, 0, 12, ...Buffer.from('ftypisom')]);
  const fragment = Buffer.from([0, 0, 0, 12, ...Buffer.from('moofdata')]);
  const {hls} = harness({
    'https://media.test/path/init.mp4': init,
    'https://media.test/path/a.m4s': fragment,
  });
  const playlist = hls.parsePlaylist(media(
      '#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\na.m4s'), base);
  const output = await hls.assemble(playlist, new AbortController().signal, () => {}, await diskOutput(t));
  assert.equal(output.extension, 'mp4');
  assert.deepEqual(Buffer.from(await output.blob.arrayBuffer()), Buffer.concat([init, fragment]));
});

test('bad ranges, HTML segments and cancellation never yield output', async t => {
  const {hls, requests} = harness({'https://media.test/path/a.ts': '<html>error</html>'});
  await assert.rejects(hls.assemble(hls.parsePlaylist(media(segment), base),
      new AbortController().signal, () => {}, await diskOutput(t)), /hlsUnsupported/);
  await assert.rejects(hls.assemble(hls.parsePlaylist(media(
      '#EXT-X-BYTERANGE:188@0\n' + segment), base),
  new AbortController().signal, () => {}, await diskOutput(t)), /hlsRange/);
  assert.equal(hls.parsePlaylist(media((segment + '\n').repeat(2001)), base).segments.length, 2001);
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

test('transient segment failures retry twice without duplicating output', async t => {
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
      new AbortController().signal, () => {}, await diskOutput(t));
  assert.equal(attempts, 3);
  assert.equal(output.blob.size, bytes.length);
});

test('oversized playlist metadata is rejected before media download', async () => {
  const {hls, requests} = harness({
    [base]: '#EXTM3U\n' + ' '.repeat(16 * 1024 * 1024),
  });
  await assert.rejects(hls.loadPlaylist(base, new AbortController().signal), /hlsSize/);
  assert.equal(requests.length, 1);
});

test('downloads over 256 MiB and parts over 32 MiB stream through disk without size caps', async t => {
  const partSize = Math.ceil(34 * 1024 * 1024 / 188) * 188;
  const chunk = new Uint8Array(188 * 512);
  for (let i = 0; i < chunk.length; i += 188) {
    chunk[i] = 0x47;
  }
  const {hls} = harness({
    'https://media.test/path/a.ts': () => {
      let remaining = partSize;
      return {body: new ReadableStream({
        pull(controller) {
          if (!remaining) {
            controller.close();
            return;
          }
          const value = chunk.subarray(0, Math.min(remaining, chunk.length));
          remaining -= value.length;
          controller.enqueue(value);
        },
      })};
    },
  });
  const playlist = hls.parsePlaylist(media((segment + '\n').repeat(8)), base);
  const output = await hls.assemble(playlist, new AbortController().signal, () => {}, await diskOutput(t));
  assert.equal(output.blob.size, partSize * 8);
  assert(output.blob.size > 256 * 1024 * 1024);
  assert.equal(output.extension, 'ts');
});

test('H.264/AAC TS remuxing writes genuine MP4 initialization and media to disk', async t => {
  const fixture = fs.readFileSync(path.resolve(resources, '..', '..', '..', '..',
      'media', 'test', 'data', 'bear-1280x720-hls.ts'));
  const {hls} = harness({'https://media.test/path/a.ts': fixture});
  const output = await hls.assemble(hls.parsePlaylist(media(segment), base),
      new AbortController().signal, () => {}, await diskOutput(t), true);
  const bytes = Buffer.from(await output.blob.arrayBuffer());
  assert.equal(output.extension, 'mp4');
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert(bytes.includes(Buffer.from('moov')));
  assert(bytes.includes(Buffer.from('moof')));
  assert(bytes.includes(Buffer.from('avc1')));
  assert(bytes.includes(Buffer.from('mp4a')));
  assert.notDeepEqual(bytes, fixture);
});

test('remuxing across TS segment boundaries preserves audio and video samples', async t => {
  const fixture = fs.readFileSync(path.resolve(resources, '..', '..', '..', '..',
      'media', 'test', 'data', 'bear-1280x720-hls.ts'));
  const split = Math.floor(fixture.length / 188 / 2) * 188;
  const {hls, muxjs} = harness({
    'https://media.test/path/a.ts': fixture.subarray(0, split),
    'https://media.test/path/b.ts': fixture.subarray(split),
  });
  const reference = [];
  const muxer = new muxjs.Transmuxer();
  muxer.on('data', segment => reference.push(segment.data));
  muxer.push(new Uint8Array(fixture));
  muxer.flush();
  const output = await hls.assemble(hls.parsePlaylist(media(segment +
      '\n#EXTINF:4,\nb.ts'), base), new AbortController().signal, () => {},
  await diskOutput(t), true);
  const counts = bytes => {
    const tracks = {};
    const walk = (start, end, track) => {
      for (let offset = start; offset + 8 <= end;) {
        const size = bytes.readUInt32BE(offset);
        const name = bytes.toString('ascii', offset + 4, offset + 8);
        assert(size >= 8 && offset + size <= end);
        if (name === 'moof' || name === 'traf') {
          walk(offset + 8, offset + size, undefined);
        } else if (name === 'tfhd') {
          track = bytes.readUInt32BE(offset + 12);
        } else if (name === 'trun') {
          tracks[track] = (tracks[track] || 0) + bytes.readUInt32BE(offset + 12);
        }
        offset += size;
      }
    };
    walk(0, bytes.length);
    return tracks;
  };
  assert.deepEqual(counts(Buffer.from(await output.blob.arrayBuffer())),
      counts(Buffer.concat(reference)));
});

test('ADTS AAC remuxes to an audio MP4 without a fabricated video track', async t => {
  const fixture = fs.readFileSync(path.resolve(resources, '..', '..', '..', '..',
      'media', 'test', 'data', 'bear.adts'));
  const {hls, muxjs} = harness({'https://media.test/path/a.ts': fixture});
  const output = await hls.assemble(hls.parsePlaylist(media(segment), base),
      new AbortController().signal, () => {}, await diskOutput(t), true);
  const bytes = Buffer.from(await output.blob.arrayBuffer());
  assert.equal(output.extension, 'mp4');
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert(bytes.includes(Buffer.from('mp4a')));
  assert.deepEqual(Array.from(muxjs.probe.tracks(bytes), track => track.type), ['audio']);
});
