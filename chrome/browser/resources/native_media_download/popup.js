// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import './media_utils.js';
import {getMessage} from './strings.js';

const utils = globalThis.NativeMediaUtils;
const $ = id => document.getElementById(id);
const fields = ['enabled', 'images', 'videos', 'audio', 'preferHighest', 'highResolutionOnly', 'hls'];
let tabId;
let panel;
let updating = false;

for (const element of document.querySelectorAll('[data-i18n]')) {
  element.textContent = getMessage(element.dataset.i18n);
}
document.title = getMessage('name');

async function send(message) {
  const result = await chrome.runtime.sendMessage({...message, tabId});
  if (!result?.ok) {
    throw new Error(result?.error || getMessage('unavailable'));
  }
  return result;
}

function showRule(value) {
  const rule = utils.normalizeRule(value);
  for (const field of fields) {
    $(field).checked = rule[field];
  }
}

function item(label, action, callback) {
  const row = document.createElement('div');
  row.className = 'item';
  const text = document.createElement('span');
  text.textContent = label;
  const button = document.createElement('button');
  button.textContent = getMessage(action);
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await callback();
    } catch (error) {
      $('status').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  row.append(text, button);
  return row;
}

async function refresh() {
  if (updating) {
    return;
  }
  updating = true;
  try {
    panel = await send({type: 'panel'});
    $('count').textContent = getMessage('summary', [
      String(panel.candidates.length), String(panel.automaticCount), String(panel.limit),
    ]);
    $('candidates').replaceChildren(...panel.candidates.map(candidate => {
      const url = panel.rule.preferHighest ? candidate.url : candidate.currentUrl;
      const dimensions = candidate.width && candidate.height ?
          ` ${candidate.width}x${candidate.height}` : '';
      return item(`${getMessage(candidate.kind)}${candidate.hls ? ' HLS' : ''}${dimensions}: ${url}`,
          'download', async () => {
            await send({type: 'download', url: candidate.url});
            $('status').textContent = getMessage('downloadStarted');
          });
    }));
    $('sites').replaceChildren(...Object.entries(panel.rules).map(([origin, rule]) =>
      item(`${origin} (${getMessage(rule.enabled ? 'on' : 'off')})`,
          'remove', async () => {
            await send({type: 'setRule', origin, rule: null});
            if ($('origin').value === origin) {
              showRule();
            }
            await refresh();
          })));
    if (panel.error) {
      $('status').textContent = panel.error;
    }
  } finally {
    updating = false;
  }
}

$('origin').addEventListener('change', () => {
  showRule(panel?.rules[utils.origin($('origin').value)]);
});

$('save').addEventListener('click', async () => {
  try {
    const rule = Object.fromEntries(fields.map(field => [field, $(field).checked]));
    await send({type: 'setRule', origin: $('origin').value, rule});
    $('status').textContent = getMessage('saved');
    await refresh();
  } catch (error) {
    $('status').textContent = error.message;
  }
});

$('downloads').addEventListener('click', () => chrome.tabs.create({url: 'chrome://downloads'}));
$('downloadHls').addEventListener('click', async () => {
  try {
    await send({type: 'downloadHls', url: $('hlsUrl').value});
    $('status').textContent = getMessage('hlsOpened');
  } catch (error) {
    $('status').textContent = error.message;
  }
});

async function initialize() {
  const parameter = new URL(location.href).searchParams.get('tab');
  const active = await chrome.tabs.query({active: true, lastFocusedWindow: true});
  tabId = parameter !== null ? Number(parameter) : active[0]?.id;
  if (!Number.isInteger(tabId)) {
    throw new Error(getMessage('unavailable'));
  }
  await refresh();
  $('origin').value = panel.origin || '';
  showRule(panel.rule);
  setInterval(() => refresh().catch(error => {
    $('status').textContent = error.message;
  }), 2000);
}

initialize().catch(error => {
  $('status').textContent = error.message;
});
