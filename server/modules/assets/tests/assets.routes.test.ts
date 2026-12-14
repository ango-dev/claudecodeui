import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import assetsRouter from '@/modules/assets/assets.routes.js';

/**
 * The images route serves whatever stored upload it is named, on the app's
 * own origin. Only a raster image may render inline; anything else (an
 * uploaded `.html` attachment, an SVG that can carry scripts) is sent as a
 * download, and no response may be content-sniffed into something else.
 */

async function withAssetsServer(run: (baseUrl: string, assetsDir: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'assets-routes-home-'));
  const realHomedir = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => home;
  const assetsDir = path.join(home, '.cloudcli', 'assets');
  await mkdir(assetsDir, { recursive: true });
  const app = express();
  app.use('/api/assets', assetsRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/assets`, assetsDir);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    (os as unknown as { homedir: () => string }).homedir = realHomedir;
    await rm(home, { recursive: true, force: true });
  }
}

test('a raster image is served inline from the images route', async () => {
  await withAssetsServer(async (baseUrl, assetsDir) => {
    await writeFile(path.join(assetsDir, '1-shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const response = await fetch(`${baseUrl}/images/1-shot.png`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('content-disposition'), null);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  });
});

test('an uploaded HTML file is never rendered inline from the images route', async () => {
  await withAssetsServer(async (baseUrl, assetsDir) => {
    await writeFile(path.join(assetsDir, '2-page.html'), '<script>alert(document.cookie)</script>');
    const response = await fetch(`${baseUrl}/images/2-page.html`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  });
});

test('an SVG and an unknown type are downloads, not inline documents', async () => {
  await withAssetsServer(async (baseUrl, assetsDir) => {
    await writeFile(path.join(assetsDir, '3-icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await writeFile(path.join(assetsDir, '4-notes.xhtml'), '<html xmlns="http://www.w3.org/1999/xhtml"/>');
    for (const name of ['3-icon.svg', '4-notes.xhtml']) {
      const response = await fetch(`${baseUrl}/images/${name}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-disposition') ?? '', /^attachment/, name);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    }
  });
});
