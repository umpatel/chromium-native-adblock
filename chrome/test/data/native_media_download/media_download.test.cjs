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
const id = 'pgiakahigliimlklhmmbjendkjepidga';
const extensionUrl = `chrome-extension://${id}/popup.html`;
const largeImage = {
  url: 'https://cdn.test/large.jpg', currentUrl: 'https://cdn.test/small.jpg',
  kind: 'image', width: 2000, height: 1400, currentWidth: 640, currentHeight: 448,
};

function event() {
  const listeners = [];
  return {addListener: listener => listeners.push(listener), listeners};
}

function harness(initial = {}) {
  const local = structuredClone(initial.local || {});
  const session = structuredClone(initial.session || {});
  const downloads = [];
  const createdTabs = [];
  const tab = {id: 1, url: 'https://site.test/page', incognito: false};
  const frame = {documentId: 'document-1', documentLifecycle: 'active'};
  const area = data => ({
    async get(key) { return {[key]: structuredClone(data[key])}; },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(key) { delete data[key]; },
  });
  const chrome = {
    runtime: {
      id, getURL: value => `chrome-extension://${id}/${value}`,
      onMessage: event(), onInstalled: event(), onStartup: event(),
    },
    storage: {local: area(local), session: area(session)},
    tabs: {
      async get(tabId) {
        assert.equal(tabId, 1);
        return {...tab};
      },
      async query() { return [{...tab}]; },
      async sendMessage() {},
      async create(options) {
        const created = {id: 100 + createdTabs.length, ...options};
        createdTabs.push(created);
        return created;
      },
      onRemoved: event(),
    },
    webNavigation: {
      async getFrame() { return {...frame}; },
      onCommitted: event(),
    },
    action: {async setBadgeText() {}},
    downloads: {
      async download(options) {
        downloads.push(options);
        return downloads.length;
      },
      onChanged: event(),
      onCreated: event(),
      async cancel() {},
    },
    contextMenus: {
      async removeAll() {},
      create() {},
      onClicked: event(),
    },
    i18n: {getMessage: key => key},
  };
  const context = vm.createContext({
    chrome, URL, console, crypto: require('node:crypto'), navigator: initial.navigator,
  });
  vm.runInContext(fs.readFileSync(path.join(resources, 'media_utils.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(resources, 'strings.js'), 'utf8')
      .replace('export function getMessage', 'function getMessage'), context);
  vm.runInContext(fs.readFileSync(path.join(resources, 'background.js'), 'utf8')
      .replace("import './media_utils.js';", '')
      .replace("import {getMessage} from './strings.js';", ''), context);
  const sender = {
    id, url: tab.url, tab: {...tab}, frameId: 0, documentId: frame.documentId,
  };
  const send = (message, source = {...sender, tab: {...tab}}) => new Promise(resolve => {
    chrome.runtime.onMessage.listeners[0](message, source, resolve);
  });
  const panelSend = message => send({tabId: 1, ...message}, {id, url: extensionUrl});
  const discover = (candidates, overrides = {}) =>
    send({type: 'discover', candidates}, {...sender, tab: {...tab}, ...overrides});
  const setRule = (rule, origin = 'https://site.test') =>
    panelSend({type: 'setRule', origin, rule});
  return {
    context, utils: context.NativeMediaUtils, chrome, local, session, downloads,
    tab, frame, sender, send, panelSend, discover, setRule, createdTabs,
  };
}

test('largest srcset selects width and density candidates without rewriting URLs', () => {
  const {utils} = harness();
  assert.equal(utils.largestSrcset(
      '/small.jpg 640w, /large.jpg?signature=a,b 2400w', 'https://site.test/').url,
      'https://site.test/large.jpg?signature=a,b');
  assert.equal(utils.largestSrcset(
      '/small.jpg 1x, /large.jpg 2x', 'https://site.test/').value, 2);
  assert.equal(utils.largestSrcset(
      '/small.jpg 1x, /large.jpg 2400w', 'https://site.test/'), null);
});

test('unsupported streams and unsafe URLs never become download candidates', () => {
  const {utils} = harness();
  for (const url of ['blob:https://site.test/123', 'data:image/png;base64,AA',
    'https://site.test/stream.m3u', 'https://site.test/stream.mpd',
    'https://user:password@site.test/a.jpg', 'https://site.test/a.exe',
    'https://site.test/a.%65xe']) {
    assert.equal(utils.normalizeCandidate({...largeImage, url}), null);
  }
});

test('filenames cannot escape the media directory or use reserved Windows names', () => {
  const {utils} = harness();
  assert.equal(utils.filename({...largeImage, url: 'https://site.test/CON'}),
      'Media/site.test/image.bin');
  assert.equal(utils.filename({...largeImage, url: 'https://site.test/..%2F..%2Fa.jpg'}),
      'Media/site.test/.._.._a.jpg');
});

test('discovery is available for quick save but never downloads by default', async () => {
  const h = harness();
  await h.discover([largeImage]);
  const panel = await h.panelSend({type: 'panel'});
  assert.equal(panel.candidates.length, 1);
  assert.equal(panel.rule.enabled, false);
  assert.equal(h.downloads.length, 0);
});

test('explicit approval downloads the largest rendition and suppresses duplicates', async () => {
  const h = harness();
  await h.discover([largeImage]);
  await h.setRule({enabled: true});
  await h.discover([largeImage]);
  await h.discover([largeImage]);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].url, largeImage.url);
  assert.equal(h.downloads[0].saveAs, false);
  assert.equal(h.downloads[0].conflictAction, 'uniquify');
});

test('context-menu quick save selects discovered high resolution without site approval', async () => {
  const h = harness();
  await h.discover([largeImage]);
  h.chrome.contextMenus.onClicked.listeners[0]({
    menuItemId: 'quick-media', srcUrl: largeImage.currentUrl, mediaType: 'image',
  }, h.tab);
  const panel = await h.panelSend({type: 'panel'});
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].url, largeImage.url);
  assert.equal(panel.automaticCount, 0);
  assert.equal(panel.rule.enabled, false);
});

test('context-menu quick save handles undiscovered direct audio but not private tabs', async () => {
  const h = harness();
  const info = {
    menuItemId: 'quick-media', srcUrl: 'https://site.test/song.mp3', mediaType: 'audio',
  };
  h.chrome.contextMenus.onClicked.listeners[0](info, h.tab);
  await h.panelSend({type: 'panel'});
  assert.equal(h.downloads[0].url, info.srcUrl);
  h.chrome.contextMenus.onClicked.listeners[0](info, {...h.tab, incognito: true});
  await h.panelSend({type: 'panel'});
  assert.equal(h.downloads.length, 1);
});

test('allowlisting an origin does not approve a subdomain or different port', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  h.tab.url = 'https://sub.site.test/page';
  await h.discover([largeImage], {url: h.tab.url});
  h.tab.url = 'https://site.test:444/page';
  await h.discover([largeImage], {url: h.tab.url});
  assert.equal(h.downloads.length, 0);
});

test('cross-origin frames and stale documents cannot trigger downloads', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  await h.discover([largeImage], {url: 'https://unapproved.test/frame', frameId: 1});
  await h.discover([largeImage], {documentId: 'old-document'});
  assert.equal(h.downloads.length, 0);
  const panel = await h.panelSend({type: 'panel'});
  assert.equal(panel.candidates.length, 0);
});

test('private tabs cannot collect, automatically download, or quick save media', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  h.tab.incognito = true;
  await h.discover([largeImage]);
  const result = await h.panelSend({type: 'download', url: largeImage.url});
  assert.equal(result.ok, false);
  assert.equal(h.downloads.length, 0);
});

test('high-resolution filtering applies to the actually selected rendition', async () => {
  const h = harness();
  await h.discover([largeImage]);
  await h.setRule({enabled: true, preferHighest: false});
  assert.equal(h.downloads.length, 0);
  await h.setRule({enabled: true, preferHighest: false, highResolutionOnly: false});
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].url, largeImage.currentUrl);
});

test('media type controls and 720p video threshold are enforced', async () => {
  const h = harness();
  await h.setRule({enabled: true, images: false, videos: true, audio: false});
  await h.discover([
    largeImage,
    {kind: 'audio', url: 'https://site.test/a.mp3'},
    {kind: 'video', url: 'https://site.test/low.mp4', width: 640, height: 480},
    {kind: 'video', url: 'https://site.test/high.mp4', width: 1280, height: 720},
  ]);
  assert.deepEqual(h.downloads.map(d => d.url), ['https://site.test/high.mp4']);
});

test('audio downloads require their own opt-in and no spatial threshold', async () => {
  const h = harness();
  await h.setRule({enabled: true, images: false, videos: false, audio: true});
  await h.discover([{kind: 'audio', url: 'https://site.test/a.flac'}]);
  assert.equal(h.downloads.length, 1);
});

test('automatic download cap survives repeated discovery batches', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  for (let i = 0; i < 15; i++) {
    await h.discover([{...largeImage, url: `https://site.test/${i}.jpg`}]);
  }
  assert.equal(h.downloads.length, 10);
  const panel = await h.panelSend({type: 'panel'});
  assert.equal(panel.automaticCount, 10);
});

test('manual quick save works without auto approval and rejects unknown media', async () => {
  const h = harness();
  await h.discover([largeImage]);
  assert.equal((await h.panelSend({type: 'download', url: largeImage.url})).ok, true);
  assert.equal(h.downloads.length, 1);
  assert.equal((await h.panelSend({
    type: 'download', url: 'https://site.test/not-discovered.jpg',
  })).ok, false);
});

test('page scripts cannot change the allowlist through discovery messages', async () => {
  const h = harness();
  const result = await h.send({type: 'setRule', origin: 'https://site.test',
    rule: {enabled: true}});
  assert.equal(result.ok, false);
  assert.deepEqual(h.local, {});
});

test('removing approval prevents subsequent automatic downloads', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  await h.discover([largeImage]);
  await h.setRule(null);
  await h.discover([{...largeImage, url: 'https://site.test/new.jpg'}]);
  assert.equal(h.downloads.length, 1);
});

test('failed automatic attempts are surfaced and do not retry indefinitely', async () => {
  const h = harness();
  let attempts = 0;
  h.chrome.downloads.download = async () => {
    attempts++;
    throw new Error('NETWORK_FAILED');
  };
  await h.setRule({enabled: true});
  await h.discover([largeImage]);
  await h.discover([largeImage]);
  assert.equal(attempts, 1);
  const panel = await h.panelSend({type: 'panel'});
  assert.equal(panel.error, 'NETWORK_FAILED');
});

test('service worker restarts preserve approval and automatic duplicate suppression', async () => {
  const first = harness();
  await first.setRule({enabled: true});
  await first.discover([largeImage]);
  const second = harness({local: first.local, session: first.session});
  await second.discover([largeImage]);
  assert.equal(second.downloads.length, 0);
  const panel = await second.panelSend({type: 'panel'});
  assert.equal(panel.rule.enabled, true);
  assert.equal(panel.automaticCount, 1);
});

test('fragment navigation does not reset the automatic budget or lose discovered media', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  await h.discover([largeImage]);
  h.tab.url += '#next';
  const panel = await h.panelSend({type: 'panel'});
  assert.equal(panel.candidates.length, 1);
  assert.equal(panel.automaticCount, 1);
  await h.discover([largeImage]);
  assert.equal(h.downloads.length, 1);
});

test('a new document resets candidates and allows a new automatic download', async () => {
  const h = harness();
  await h.setRule({enabled: true});
  await h.discover([largeImage]);
  h.tab.url = 'https://site.test/next';
  h.frame.documentId = 'document-2';
  h.chrome.webNavigation.onCommitted.listeners[0]({tabId: 1, frameId: 0});
  await h.discover([largeImage], {documentId: 'document-2', url: h.tab.url});
  assert.equal(h.downloads.length, 2);
  assert.equal((await h.panelSend({type: 'panel'})).automaticCount, 1);
});

test('HLS is discoverable but automatic assembly requires an additional opt-in', async () => {
  const h = harness();
  const candidate = {kind: 'video', url: 'https://site.test/master.m3u8'};
  await h.setRule({enabled: true});
  await h.discover([candidate]);
  assert.equal(h.createdTabs.length, 0);
  assert.equal((await h.panelSend({type: 'panel'})).candidates[0].hls, true);
  await h.setRule({enabled: true, hls: true});
  assert.equal(h.createdTabs.length, 1);
  assert.equal(h.createdTabs[0].active, false);
  assert.equal(h.downloads.length, 0);
  await h.discover([candidate]);
  assert.equal(h.createdTabs.length, 1);
  const [job] = Object.values(h.session.hlsJobs);
  assert.equal(job.automatic, true);
  assert.equal(job.rule.highResolutionOnly, true);
});

test('manual HLS jobs are bounded and only their extension page can read or finish them', async () => {
  const h = harness();
  for (let i = 0; i < 2; i++) {
    assert.equal((await h.panelSend({
      type: 'downloadHls', url: `https://site.test/${i}.m3u8`,
    })).ok, true);
  }
  assert.equal(h.createdTabs[0].active, true);
  assert.equal((await h.panelSend({
    type: 'downloadHls', url: 'https://site.test/third.m3u8',
  })).ok, false);
  const jobId = Object.keys(h.session.hlsJobs)[0];
  assert.equal((await h.send({type: 'hlsJob', jobId})).ok, false);
  assert.equal((await h.panelSend({type: 'hlsJob', jobId})).ok, false);
  const source = {id, url: h.createdTabs[0].url};
  assert.equal((await h.send({type: 'hlsJob', jobId}, source)).job.candidate.url,
      'https://site.test/0.m3u8');
  await h.send({type: 'hlsFinished', jobId, error: 'Test failure'}, source);
  assert.equal((await h.panelSend({type: 'panel'})).error, 'Test failure');
  assert.equal(Object.keys(h.session.hlsJobs).length, 1);
  h.chrome.tabs.onRemoved.listeners[0](h.createdTabs[1].id);
  await h.panelSend({type: 'panel'});
  assert.equal(Object.keys(h.session.hlsJobs).length, 0);
});

test('content scripts cannot start HLS jobs and private tabs remain excluded', async () => {
  const h = harness();
  const message = {type: 'downloadHls', url: 'https://site.test/master.m3u8'};
  assert.equal((await h.send(message)).ok, false);
  h.tab.incognito = true;
  assert.equal((await h.panelSend(message)).ok, false);
  assert.equal(h.createdTabs.length, 0);
});

test('serialized disk cleanup removes orphan jobs without deleting a concurrent download', async () => {
  const removed = [];
  let names;
  const h = harness({navigator: {storage: {
    async getDirectory() {
      return {async getDirectoryHandle() {
        return {
          async *entries() {
            for (const name of names) {
              yield [name, {}];
            }
          },
          async removeEntry(name) { removed.push(name); },
        };
      }};
    },
  }}});
  for (let i = 0; i < 2; i++) {
    await h.panelSend({type: 'downloadHls', url: `https://site.test/${i}.m3u8`});
  }
  const ids = Object.keys(h.session.hlsJobs);
  names = [...ids, 'orphaned-previous-download'];
  const response = await h.send({type: 'hlsJob', jobId: ids[0]},
      {id, url: h.createdTabs[0].url});
  assert.equal(response.ok, true);
  assert.deepEqual(removed, ['orphaned-previous-download']);
  assert.equal(Object.keys(h.session.hlsJobs).length, 2);
});
