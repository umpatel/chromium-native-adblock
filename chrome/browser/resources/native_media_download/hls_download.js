// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import './media_utils.js';
import './hls.js';
import './mux-mp4.js';
import {createDiskOutput} from './disk_storage.js';
import {getMessage} from './strings.js';

const $ = id => document.getElementById(id);
const utils = globalThis.NativeMediaUtils;
const hls = globalThis.NativeHls;
const jobId = new URL(location.href).searchParams.get('job');
const controller = new AbortController();
let job;
let choices;
let blobUrl;
let downloadId;
let finished = false;
let diskOutput;
let working = false;

async function finish(error = '') {
  if (finished) {
    return;
  }
  finished = true;
  $('start').disabled = true;
  $('cancel').disabled = true;
  $('quality').disabled = true;
  $('convert').disabled = true;
  if (blobUrl) {
    URL.revokeObjectURL(blobUrl);
  }
  await diskOutput?.dispose();
  await chrome.runtime.sendMessage({type: 'hlsFinished', jobId, error}).catch(() => {});
}

async function failed(error) {
  $('status').textContent = controller.signal.aborted ?
      getMessage('hlsCancelled') : getMessage(error.message) || error.message;
  await finish($('status').textContent);
}

async function start() {
  working = true;
  $('start').disabled = true;
  $('quality').disabled = true;
  $('convert').disabled = true;
  try {
    const choice = choices[Number($('quality').value)];
    const playlist = await hls.resolvePlaylist(choice, controller.signal, job.rule.preferHighest);
    if (job.automatic && job.rule.highResolutionOnly && job.candidate.kind !== 'audio' &&
        Math.min(playlist.width, playlist.height) < 720) {
      throw new Error('hlsResolution');
    }
    diskOutput = await createDiskOutput(jobId);
    const result = await hls.assemble(playlist, controller.signal, value => {
      $('progress').max = value.total;
      $('progress').value = value.completed;
      $('status').textContent = getMessage('hlsProgress', [
        value.completed, value.total, (value.bytes / 1048576).toFixed(1),
      ]);
    }, diskOutput, $('convert').checked);
    controller.signal.throwIfAborted();
    blobUrl = URL.createObjectURL(result.blob);
    const filename = utils.filename(job.candidate).replace(/\.[^/.]+$/, '') +
        '.' + result.extension;
    downloadId = await chrome.downloads.download({
      url: blobUrl, filename, saveAs: false, conflictAction: 'uniquify',
    });
    if (controller.signal.aborted) {
      await chrome.downloads.cancel(downloadId).catch(() => {});
      controller.signal.throwIfAborted();
    }
    $('status').textContent = getMessage('hlsSaving');
    await checkDownload();
  } catch (error) {
    await failed(error);
  } finally {
    working = false;
  }
}

async function checkDownload() {
  if (downloadId === undefined || finished) {
    return;
  }
  const [download] = await chrome.downloads.search({id: downloadId});
  if (download?.state === 'complete') {
    $('status').textContent = getMessage('hlsComplete');
    await finish();
  } else if (download?.state === 'interrupted') {
    await failed(new Error(download.error || 'hlsNetwork'));
  }
}

chrome.downloads.onChanged.addListener(delta => {
  if (delta.id === downloadId) {
    checkDownload().catch(failed);
  }
});
$('start').addEventListener('click', start);
$('cancel').addEventListener('click', async () => {
  controller.abort();
  if (downloadId !== undefined) {
    await chrome.downloads.cancel(downloadId).catch(() => {});
  }
  if (!working) {
    await failed(new Error('hlsCancelled'));
  }
});
$('downloads').addEventListener('click', event => {
  event.preventDefault();
  chrome.tabs.create({url: 'chrome://downloads'});
});
window.addEventListener('pagehide', () => controller.abort());

async function initialize() {
  const response = await chrome.runtime.sendMessage({type: 'hlsJob', jobId});
  if (!response?.ok || !response.job) {
    throw new Error('hlsExpired');
  }
  job = response.job;
  $('source').textContent = job.candidate.url;
  const playlist = await hls.loadPlaylist(job.candidate.url, controller.signal);
  controller.signal.throwIfAborted();
  choices = playlist.variants.length ?
      hls.orderedVariants(playlist.variants, job.rule.preferHighest) : [job.candidate];
  $('quality').replaceChildren(...choices.map((choice, index) => {
    const option = document.createElement('option');
    option.value = index;
    option.textContent = choice.height ? `${choice.width}x${choice.height}` :
        getMessage('hlsOriginal');
    if (choice.bandwidth) {
      option.textContent += ` (${Math.round(choice.bandwidth / 1000)} kbps)`;
    }
    return option;
  }));
  $('quality').disabled = false;
  $('start').disabled = false;
  $('status').textContent = getMessage('hlsReady');
  if (job.automatic) {
    await start();
  }
}

initialize().catch(failed);
