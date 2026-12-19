/**
 * The stdio face of CloudCLI's question tool, for agents that start MCP
 * servers only over stdio (an ACP agent that does not declare
 * `mcpCapabilities.http`). It relays each newline-delimited JSON-RPC message
 * from stdin to the run's HTTP endpoint (agent-questions-mcp.routes.ts) and
 * writes the endpoint's answers to stdout; the tool itself lives in the
 * server.
 *
 * Started by the agent with the command `buildAgentQuestionsAcpMcpServer`
 * names, which sets CLOUDCLI_AGENT_QUESTIONS_MCP_URL and
 * CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN. Deliberately imports nothing of
 * CloudCLI's, so it starts fast and runs the same from source and from the
 * build. The token is sent only to the endpoint and never printed.
 */
import readline from 'node:readline';

const endpointUrl = process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_URL ?? '';
const token = process.env.CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN ?? '';

/** Aborted when stdin closes: every relayed request is dropped, which withdraws its question. */
const shutdown = new AbortController();

type JsonRpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string };

const write = (message: unknown) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const writeError = (id: unknown, message: string) => write({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message } });

/** Writes every JSON-RPC message carried by a server-sent event stream's `data:` lines. */
async function relayEventStream(body: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  const flushEvent = (block: string) => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) {
      write(JSON.parse(data));
    }
  };
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary >= 0) {
      flushEvent(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
      boundary = buffer.search(/\r?\n\r?\n/);
    }
  }
  if (buffer.trim()) {
    flushEvent(buffer);
  }
}

async function relay(message: JsonRpcMessage): Promise<void> {
  const isRequest = typeof message.method === 'string' && message.id !== undefined && message.id !== null;
  try {
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(message),
      signal: shutdown.signal,
    });
    if (response.status === 202) {
      return;
    }
    if (!response.ok) {
      if (isRequest) {
        writeError(message.id, `CloudCLI's question endpoint answered HTTP ${response.status}; the run that started this server has ended.`);
      }
      return;
    }
    if ((response.headers.get('content-type') ?? '').includes('text/event-stream') && response.body) {
      await relayEventStream(response.body);
      return;
    }
    const answer = await response.json() as unknown;
    for (const entry of Array.isArray(answer) ? answer : [answer]) {
      write(entry);
    }
  } catch (error) {
    if (isRequest && !shutdown.signal.aborted) {
      writeError(message.id, `CloudCLI could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

if (!endpointUrl || !token) {
  process.stderr.write('CloudCLI question server: CLOUDCLI_AGENT_QUESTIONS_MCP_URL and CLOUDCLI_AGENT_QUESTIONS_MCP_TOKEN must be set.\n');
  process.exit(2);
}

const reader = readline.createInterface({ input: process.stdin });
reader.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  let message: JsonRpcMessage;
  try {
    message = JSON.parse(line) as JsonRpcMessage;
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
    return;
  }
  // Each message on its own: a cancellation must get through while a call waits.
  void relay(message);
});
reader.on('close', () => {
  shutdown.abort();
  process.exit(0);
});
