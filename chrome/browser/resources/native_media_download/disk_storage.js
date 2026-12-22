// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

export async function createDiskOutput(jobId) {
  const root = await navigator.storage.getDirectory();
  const downloads = await root.getDirectoryHandle('hls-downloads', {create: true});
  const directory = await downloads.getDirectoryHandle(jobId, {create: true});
  const handle = await directory.getFileHandle('output', {create: true});
  const writer = await handle.createWritable();
  let closed = false;
  return {
    async createPart() {
      return directory.getFileHandle('part', {create: true});
    },
    async removePart() {
      await directory.removeEntry('part');
    },
    async write(bytes) {
      await writer.write(bytes);
    },
    async complete(type) {
      await writer.close();
      closed = true;
      const snapshot = await handle.getFile();
      // Retain the disk-backed contents while setting the download's MIME type.
      return new File([snapshot], snapshot.name, {type});
    },
    async dispose() {
      if (!closed) {
        await writer.abort().catch(() => {});
        closed = true;
      }
      await downloads.removeEntry(jobId, {recursive: true}).catch(() => {});
    },
  };
}
