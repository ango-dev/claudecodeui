import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createPluginsRouter } from '@/modules/plugins/plugins.routes.js';

/**
 * A plugin can stream a long answer (a download) through its RPC route. When
 * the client leaves, the plugin has to hear of it; when the plugin breaks off,
 * the client has to.
 */

const listen = (handler: http.RequestListener) => new Promise<http.Server>((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
});
const portOf = (server: http.Server) => (server.address() as AddressInfo).port;

async function withProxy(plugin: http.RequestListener, runTest: (url: string) => Promise<void>): Promise<void> {
  const pluginServer = await listen(plugin);
  const app = express();
  app.use('/api/plugins', createPluginsRouter({
    prepareRpc: async () => ({ port: portOf(pluginServer), secrets: {} }),
  } as never));
  const host = await listen(app);
  try {
    await runTest(`http://127.0.0.1:${portOf(host)}/api/plugins/demo/rpc/download`);
  } finally {
    for (const server of [host, pluginServer]) {
      server.closeAllConnections();
      server.close();
    }
  }
}

test('a client that leaves mid-stream ends the request at the plugin', { timeout: 5_000 }, async () => {
  let left = () => {};
  const pluginHeard = new Promise<void>((resolve) => { left = resolve; });
  await withProxy((_request, response) => {
    response.on('close', left);
    response.write('first part');
  }, async (url) => {
    const abort = new AbortController();
    const response = await fetch(url, { signal: abort.signal });
    await response.body?.getReader().read();
    abort.abort();
    await pluginHeard;
  });
});

test('a client that leaves before the plugin answered ends the request too', { timeout: 5_000 }, async () => {
  let asked = () => {};
  let left = () => {};
  const pluginAsked = new Promise<void>((resolve) => { asked = resolve; });
  const pluginHeard = new Promise<void>((resolve) => { left = resolve; });
  await withProxy((_request, response) => {
    response.on('close', left);
    asked();
  }, async (url) => {
    const abort = new AbortController();
    const response = fetch(url, { signal: abort.signal }).catch(() => null);
    await pluginAsked;
    abort.abort();
    await response;
    await pluginHeard;
  });
});

test('an answer the plugin breaks off fails at the client instead of hanging', { timeout: 5_000 }, async () => {
  await withProxy((_request, response) => {
    response.writeHead(200, { 'content-length': 100 });
    response.write('first part', () => setTimeout(() => response.destroy(), 20));
  }, async (url) => {
    const response = await fetch(url);
    await assert.rejects(response.text());
  });
});

test('a whole answer arrives as it was sent', async () => {
  await withProxy((_request, response) => {
    response.writeHead(201, { 'x-plugin': 'demo' });
    response.end('whole');
  }, async (url) => {
    const response = await fetch(url);
    assert.deepEqual([response.status, response.headers.get('x-plugin'), await response.text()], [201, 'demo', 'whole']);
  });
});
