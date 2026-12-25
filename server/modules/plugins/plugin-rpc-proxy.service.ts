import http from 'node:http';
import { pipeline } from 'node:stream';

import type { NextFunction, Request, Response } from 'express';

/**
 * Passes a request on to a plugin's server on this machine and its answer back,
 * streaming. Used by this module's RPC route, and by the file-places module for
 * the process behind the Files tab's other places.
 */
export function forwardToPluginServer(
  req: Request,
  res: Response,
  next: NextFunction,
  target: { port: number; path: string; headers?: Record<string, string> },
): void {
  const query = req.url.includes('?') ? `?${req.url.split('?').slice(1).join('?')}` : '';
  const proxyRequest = http.request({
    hostname: '127.0.0.1',
    port: target.port,
    path: `/${target.path}${query}`,
    method: req.method,
    headers: { 'content-type': String(req.headers['content-type'] ?? 'application/json'), ...target.headers },
  }, (proxyResponse) => {
    res.writeHead(proxyResponse.statusCode ?? 502, proxyResponse.headers);
    // Ends both sides when either does: a response the plugin breaks off
    // must reach the client as broken, not leave it waiting.
    pipeline(proxyResponse, res, () => {});
  });
  // Tells the plugin when the client has gone (a cancelled download), also
  // before it has answered, so it can stop the work and let go of its files.
  res.on('close', () => proxyRequest.destroy());
  proxyRequest.on('error', (error) => {
    if (!res.headersSent && !res.destroyed) next(error);
  });
  if (req.headers['content-length'] && req.body !== undefined) {
    const body = JSON.stringify(req.body);
    proxyRequest.setHeader('content-length', Buffer.byteLength(body));
    proxyRequest.write(body);
  }
  proxyRequest.end();
}
