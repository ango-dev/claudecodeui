import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import {
  canReachTarget,
  readAgentNetworkTargets,
  waitForAgentNetwork,
} from '@/modules/run-recovery/services/agent-network.service.js';

const TARGETS = [{ host: 'one.test', port: 443 }, { host: 'two.test', port: 443 }];

/** A network that comes up at `upAt`, on a clock that only waiting moves. */
function createNetwork(upAt: number, { shutdownAt = Infinity }: { shutdownAt?: number } = {}) {
  const state = { time: 0, tried: [] as string[] };
  return {
    state,
    dependencies: {
      targets: TARGETS,
      canReach: async ({ host }: { host: string }) => {
        state.tried.push(host);
        return state.time >= upAt;
      },
      wait: async (ms: number) => { state.time += ms; },
      now: () => state.time,
      isShuttingDown: () => state.time >= shutdownAt,
    },
  };
}

test('with the network up, nothing is waited for', async () => {
  const { state, dependencies } = createNetwork(0);
  await waitForAgentNetwork(dependencies);
  assert.equal(state.time, 0);
  assert.deepEqual(state.tried, ['one.test']);
});

test('a network that is slow to come up is waited out, one target at a time', async () => {
  const { state, dependencies } = createNetwork(9 * 60_000);
  await waitForAgentNetwork(dependencies);
  assert.equal(state.time, 9 * 60_000);
  assert.deepEqual(state.tried.slice(0, 3), ['one.test', 'two.test', 'one.test']);
});

test('the wait ends with the server, and is given up only after hours', async () => {
  const stopping = createNetwork(Infinity, { shutdownAt: 60_000 });
  await waitForAgentNetwork(stopping.dependencies);
  assert.equal(stopping.state.time, 60_000);

  const never = createNetwork(Infinity);
  await waitForAgentNetwork(never.dependencies);
  assert.equal(never.state.time, 6 * 60 * 60_000);
});

test('a name that does not resolve and a port nobody answers both count as not up', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;

  assert.equal(await canReachTarget({ host: '127.0.0.1', port }), true);
  await new Promise((resolve) => { server.close(resolve); });
  assert.equal(await canReachTarget({ host: '127.0.0.1', port }), false);
  assert.equal(await canReachTarget({ host: 'cloudcli-no-such-host.invalid', port: 443 }), false);
});

test('a proxy is what has to answer when there is one, and a custom Claude address is tried first', () => {
  assert.deepEqual(readAgentNetworkTargets({ HTTPS_PROXY: 'http://proxy.lan:3128' }), [{ host: 'proxy.lan', port: 3128 }]);
  assert.deepEqual(readAgentNetworkTargets({ ANTHROPIC_BASE_URL: 'http://gateway.lan' })[0], { host: 'gateway.lan', port: 80 });
  assert.deepEqual(readAgentNetworkTargets({ ANTHROPIC_BASE_URL: 'not a url' })[0], { host: 'api.anthropic.com', port: 443 });
});
