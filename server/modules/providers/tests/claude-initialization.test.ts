import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeInitializationReader } from '@/modules/providers/list/claude/claude-initialization.provider.js';

/** A reader over a pretend Claude Code whose version, reading and clock the test sets. */
function createHarness() {
  const state = { installed: '2.1.353', time: 0, reads: 0, fail: false };
  const load = createClaudeInitializationReader({
    read: async () => {
      state.reads += 1;
      const version = state.installed;
      if (state.fail) {
        throw new Error('no CLI');
      }
      return { models: [{ value: version }] as never, commands: [] };
    },
    identify: async () => state.installed,
    now: () => state.time,
  });
  const models = async (options?: { refresh?: boolean }) => (await load(options))?.models.map((model) => model.value) ?? null;
  return { state, models };
}

test('one reading of Claude Code serves every caller', async () => {
  const { state, models } = createHarness();
  await Promise.all([models(), models()]);
  await models();
  assert.equal(state.reads, 1);
});

test('updating Claude Code shows its new models at once, not when the cache expires', async () => {
  const { state, models } = createHarness();
  assert.deepEqual(await models(), ['2.1.353']);
  state.installed = '2.1.354';
  assert.deepEqual(await models(), ['2.1.354']);
  assert.equal(state.reads, 2);
});

test('a caller after an update does not get a reading still under way for the version before', async () => {
  const { state, models } = createHarness();
  const before = models();
  await Promise.resolve();
  state.installed = '2.1.354';
  const after = models();
  assert.deepEqual(await before, ['2.1.353']);
  assert.deepEqual(await after, ['2.1.354']);
  assert.deepEqual(await models(), ['2.1.354'], 'the older reading does not replace the newer one');
});

test('a refresh asks again, and a failure is retried after a minute', async () => {
  const { state, models } = createHarness();
  await models();
  await models({ refresh: true });
  assert.equal(state.reads, 2);

  state.fail = true;
  assert.equal(await models({ refresh: true }), null);
  state.fail = false;
  assert.equal(await models(), null, 'the failure is kept for a moment');
  state.time += 61_000;
  assert.deepEqual(await models(), ['2.1.353']);
});
