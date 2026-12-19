import express from 'express';
import type { Request, Response } from 'express';

import {
  handleAgentQuestionsMcpMessage,
  isAgentQuestionChannelOpen,
} from '@/modules/agent-questions/agent-questions.service.js';

/**
 * The streamable-HTTP MCP endpoint of CloudCLI's question tool (see
 * agent-questions.service.ts). Stateless: every POST carries one JSON-RPC
 * message (or a batch) and its run's bearer token; nothing is kept between
 * requests but the run's channel. A `tools/call` waits for the user, so its
 * answer goes out as a server-sent event behind keep-alive comments when the
 * client accepts a stream, else as plain JSON. No server-initiated stream is
 * offered, so GET and DELETE are refused as the MCP spec allows.
 */
const router = express.Router();

/** How often a waiting `tools/call` stream sends a comment, so idle-timeouts along the way do not cut it. */
const KEEP_ALIVE_MS = 20_000;

function readBearerToken(header: unknown): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function refuseMethod(_req: Request, res: Response): void {
  res.setHeader('Allow', 'POST');
  res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed.' } });
}

router.get('/', refuseMethod);
router.delete('/', refuseMethod);

router.post('/', async (req, res) => {
  const token = readBearerToken(req.headers.authorization);
  if (!token || !isAgentQuestionChannelOpen(token)) {
    res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown or expired CloudCLI question token.' } });
    return;
  }

  const body: unknown = req.body;
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  if (messages.length === 0 || messages.some((message) => !message || typeof message !== 'object')) {
    res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Expected a JSON-RPC message.' } });
    return;
  }

  // The agent gave up on the request (its own timeout, a stop): the call it
  // was waiting on is withdrawn from the chat.
  const connection = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      connection.abort();
    }
  });

  const single = messages[0] as Record<string, unknown>;
  const streamCall = !batch
    && single.method === 'tools/call'
    && single.id !== undefined && single.id !== null
    && String(req.headers.accept ?? '').includes('text/event-stream');

  if (streamCall) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const keepAlive = setInterval(() => res.write(': waiting for the user\n\n'), KEEP_ALIVE_MS);
    try {
      const response = await handleAgentQuestionsMcpMessage(token, single, connection.signal);
      if (!connection.signal.aborted) {
        res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      }
    } finally {
      clearInterval(keepAlive);
      res.end();
    }
    return;
  }

  const responses = (await Promise.all(
    messages.map((message) => handleAgentQuestionsMcpMessage(token, message, connection.signal)),
  )).filter((response) => response !== null);
  if (responses.length === 0) {
    // Only notifications or responses: accepted, nothing to answer.
    res.status(202).end();
    return;
  }
  res.json(batch ? responses : responses[0]);
});

export default router;
