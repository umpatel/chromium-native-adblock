// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import './media_utils.js';
import {getMessage} from './strings.js';

const utils = globalThis.NativeMediaUtils;
const maxAutomaticDownloads = 10;
let queue = Promise.resolve();
const errorFor = key => new Error(getMessage(key));

function serial(work) {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

async function rules() {
  return (await chrome.storage.local.get('rules')).rules || {};
}

async function stateFor(tab) {
  const key = `tab:${tab.id}`;
  const saved = (await chrome.storage.session.get(key))[key];
  const document = await chrome.webNavigation.getFrame({tabId: tab.id, frameId: 0});
  return saved && saved.documentId === document?.documentId &&
      utils.origin(saved.page) === utils.origin(tab.url) ? saved : {
    page: tab.url, documentId: document?.documentId,
    frames: {}, seen: [], automaticCount: 0, error: '',
  };
}

async function saveState(tab, state) {
  await chrome.storage.session.set({[`tab:${tab.id}`]: state});
  const count = allCandidates(state).length;
  await chrome.action.setBadgeText({
    tabId: tab.id, text: state.error ? '!' : count ? String(count) : '',
  });
}

function allCandidates(state) {
  const candidates = new Map();
  for (const values of Object.values(state.frames)) {
    for (const candidate of values) {
      const previous = candidates.get(candidate.url);
      if (!previous || candidate.width * candidate.height > previous.width * previous.height) {
        candidates.set(candidate.url, candidate);
      }
    }
  }
  return [...candidates.values()]
      .sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 100);
}

async function startDownload(tab, state, candidate, automatic, rule) {
  const selected = {...candidate, url: rule.preferHighest ?
      candidate.url : candidate.currentUrl};
  selected.hls = utils.isHlsUrl(selected.url);
  if (automatic && (state.seen.includes(selected.url) ||
      state.automaticCount >= maxAutomaticDownloads)) {
    return;
  }
  if (automatic) {
    state.seen.push(selected.url);
    state.automaticCount++;
  }
  try {
    if (selected.hls) {
      const jobs = (await chrome.storage.session.get('hlsJobs')).hlsJobs || {};
      if (Object.keys(jobs).length >= 2) {
        throw errorFor('hlsBusy');
      }
      const jobId = crypto.randomUUID();
      jobs[jobId] = {
        candidate: selected, rule, automatic, sourceTabId: tab.id,
        documentId: state.documentId,
      };
      await chrome.storage.session.set({hlsJobs: jobs});
      try {
        const jobTab = await chrome.tabs.create({
          url: chrome.runtime.getURL(`hls.html?job=${jobId}`), active: !automatic,
        });
        jobs[jobId].tabId = jobTab.id;
        await chrome.storage.session.set({hlsJobs: jobs});
      } catch (error) {
        delete jobs[jobId];
        await chrome.storage.session.set({hlsJobs: jobs});
        throw error;
      }
      state.error = '';
      return;
    }
    const id = await chrome.downloads.download({
      url: selected.url, filename: utils.filename(selected),
      saveAs: false, conflictAction: 'uniquify',
    });
    state.error = '';
    await chrome.storage.session.set({
      [`download:${id}`]: {tabId: tab.id, documentId: state.documentId},
    });
  } catch (error) {
    state.error = error.message;
    if (!automatic) {
      throw error;
    }
  }
}

async function automaticDownloads(tab, state, rule) {
  if (!rule.enabled || tab.incognito) {
    return;
  }
  for (const candidate of allCandidates(state)) {
    if (utils.eligible(candidate, rule)) {
      await startDownload(tab, state, candidate, true, rule);
    }
  }
}

async function handle(message, sender) {
  if (sender.id !== chrome.runtime.id) {
    throw errorFor('untrustedSender');
  }
  if (message.type === 'discover') {
    const tab = sender.tab && await chrome.tabs.get(sender.tab.id);
    if (!tab || tab.incognito || !utils.origin(tab.url) ||
        utils.origin(sender.url) !== utils.origin(tab.url)) {
      return {};
    }
    const frame = await chrome.webNavigation.getFrame({
      tabId: tab.id, frameId: sender.frameId,
    });
    if (!frame || frame.documentId !== sender.documentId ||
        frame.documentLifecycle !== 'active') {
      return {};
    }
    const state = await stateFor(tab);
    if (Object.keys(state.frames).length >= 20 && !state.frames[sender.frameId]) {
      return {};
    }
    state.frames[sender.frameId] = (Array.isArray(message.candidates) ?
        message.candidates.slice(0, 100) : [])
        .map(utils.normalizeCandidate).filter(Boolean);
    const storedRules = await rules();
    const rule = utils.normalizeRule(storedRules[utils.origin(tab.url)]);
    await automaticDownloads(tab, state, rule);
    await saveState(tab, state);
    return {};
  }
  if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
    throw errorFor('settingsPanelOnly');
  }
  if (message.type === 'hlsJob' || message.type === 'hlsFinished') {
    const url = new URL(sender.url);
    if (url.pathname !== '/hls.html' || url.searchParams.get('job') !== message.jobId) {
      throw errorFor('settingsPanelOnly');
    }
    const jobs = (await chrome.storage.session.get('hlsJobs')).hlsJobs || {};
    const job = jobs[message.jobId];
    if (!job) {
      throw errorFor('hlsExpired');
    }
    if (message.type === 'hlsJob') {
      if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        const downloads = await root.getDirectoryHandle('hls-downloads', {create: true});
        for await (const [name] of downloads.entries()) {
          if (!Object.hasOwn(jobs, name)) {
            await downloads.removeEntry(name, {recursive: true}).catch(() => {});
          }
        }
      }
      return {job};
    }
    delete jobs[message.jobId];
    await chrome.storage.session.set({hlsJobs: jobs});
    if (message.error) {
      try {
        const tab = await chrome.tabs.get(job.sourceTabId);
        const state = await stateFor(tab);
        if (state.documentId === job.documentId) {
          state.error = String(message.error).slice(0, 500);
          await saveState(tab, state);
        }
      } catch {}
    }
    return {};
  }
  if (message.type === 'setRule') {
    const site = utils.origin(message.origin);
    if (!site) {
      throw errorFor('invalidOrigin');
    }
    const storedRules = await rules();
    if (message.rule === null) {
      delete storedRules[site];
    } else {
      if (!storedRules[site] && Object.keys(storedRules).length >= 100) {
        throw errorFor('allowlistFull');
      }
      storedRules[site] = utils.normalizeRule(message.rule);
    }
    await chrome.storage.local.set({rules: storedRules});
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.incognito && utils.origin(tab.url) === site) {
        const state = await stateFor(tab);
        await automaticDownloads(tab, state, utils.normalizeRule(storedRules[site]));
        await saveState(tab, state);
        chrome.tabs.sendMessage(tab.id, {type: 'rescan'}).catch(() => {});
      }
    }
    return {};
  }
  const tab = await chrome.tabs.get(message.tabId);
  if (tab.incognito) {
    throw errorFor('privateDisabled');
  }
  const state = await stateFor(tab);
  const storedRules = await rules();
  const rule = utils.normalizeRule(storedRules[utils.origin(tab.url)]);
  if (message.type === 'downloadHls') {
    const candidate = utils.normalizeCandidate({kind: 'video', url: message.url});
    if (!candidate?.hls) {
      throw errorFor('hlsInvalid');
    }
    await startDownload(tab, state, candidate, false, rule);
    await saveState(tab, state);
    return {};
  }
  if (message.type === 'panel') {
    return {
      origin: utils.origin(tab.url), rule, rules: storedRules,
      candidates: allCandidates(state), error: state.error,
      automaticCount: state.automaticCount, limit: maxAutomaticDownloads,
    };
  }
  if (message.type === 'download') {
    const candidate = allCandidates(state).find(value => value.url === message.url);
    if (!candidate) {
      throw errorFor('mediaGone');
    }
    await startDownload(tab, state, candidate, false, rule);
    await saveState(tab, state);
    return {};
  }
  throw errorFor('unknownCommand');
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  serial(() => handle(message, sender))
      .then(result => respond({ok: true, ...result}))
      .catch(error => respond({ok: false, error: error.message}));
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  serial(async () => {
    await chrome.storage.session.remove(`tab:${tabId}`);
    const jobs = (await chrome.storage.session.get('hlsJobs')).hlsJobs || {};
    for (const [id, job] of Object.entries(jobs)) {
      if (job.tabId === tabId) {
        delete jobs[id];
      }
    }
    await chrome.storage.session.set({hlsJobs: jobs});
  }).catch(() => {});
});

chrome.webNavigation.onCommitted.addListener(details => {
  serial(async () => {
    const tab = await chrome.tabs.get(details.tabId);
    if (details.frameId === 0) {
      await chrome.storage.session.remove(`tab:${tab.id}`);
      await chrome.action.setBadgeText({tabId: tab.id, text: ''});
    } else {
      const state = await stateFor(tab);
      delete state.frames[details.frameId];
      await saveState(tab, state);
    }
  }).catch(() => {});
});

chrome.downloads.onChanged.addListener(delta => {
  if (!delta.error && !delta.state) {
    return;
  }
  serial(async () => {
    const key = `download:${delta.id}`;
    const record = (await chrome.storage.session.get(key))[key];
    if (!record) {
      return;
    }
    if (delta.error) {
      try {
        const tab = await chrome.tabs.get(record.tabId);
        const state = await stateFor(tab);
        if (state.documentId !== record.documentId) {
          return;
        }
        state.error = delta.error.current;
        await saveState(tab, state);
      } catch {}
    }
    if (['complete', 'interrupted'].includes(delta.state?.current)) {
      await chrome.storage.session.remove(key);
    }
  });
});

chrome.downloads.onCreated.addListener(download => {
  if (!/^(?:application\/(?:vnd\.apple\.mpegurl|x-mpegurl|dash\+xml)|audio\/(?:mpegurl|x-mpegurl))$/i
      .test(download.mime || '')) {
    return;
  }
  serial(async () => {
    const key = `download:${download.id}`;
    const record = (await chrome.storage.session.get(key))[key];
    if (!record) {
      return;
    }
    await chrome.downloads.cancel(download.id).catch(() => {});
    const tab = await chrome.tabs.get(record.tabId);
    const state = await stateFor(tab);
    if (state.documentId !== record.documentId) {
      return;
    }
    state.error = getMessage('directOnly');
    await saveState(tab, state);
  }).catch(() => {});
});

async function createMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: 'quick-media', title: getMessage('quickDownload'),
    contexts: ['image', 'video', 'audio'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  });
  chrome.contextMenus.create({
    id: 'media-panel', title: getMessage('name'),
    contexts: ['page', 'image', 'video', 'audio'],
    documentUrlPatterns: ['http://*/*', 'https://*/*'],
  });
}

chrome.runtime.onInstalled.addListener(() => createMenus().catch(() => {}));
chrome.runtime.onStartup.addListener(() => createMenus().catch(() => {}));
chrome.contextMenus.onClicked.addListener((info, tab) => {
  serial(async () => {
    if (!tab || tab.incognito) {
      return;
    }
    if (info.menuItemId === 'media-panel') {
      await chrome.tabs.create({url: chrome.runtime.getURL(`popup.html?tab=${tab.id}`)});
      return;
    }
    if (info.menuItemId !== 'quick-media') {
      return;
    }
    const candidate = utils.normalizeCandidate({
      url: info.srcUrl, kind: info.mediaType,
    });
    if (!candidate) {
      throw errorFor('directOnly');
    }
    const state = await stateFor(tab);
    const rule = utils.normalizeRule((await rules())[utils.origin(tab.url)]);
    const selected = allCandidates(state).find(value =>
      value.currentUrl === candidate.url || value.url === candidate.url) || candidate;
    await startDownload(tab, state, selected, false, rule);
    await saveState(tab, state);
  }).catch(async error => {
    if (tab) {
      const state = await stateFor(tab);
      state.error = error.message;
      await saveState(tab, state);
    }
  });
});
