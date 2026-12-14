import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findFilesRecursivelyCreatedAfter } from '@/shared/utils.js';

/**
 * The transcript scan behind every /api/projects answer stats a directory's
 * files together instead of one at a time. What it finds, and in what order,
 * must not change: the same list as a full rescan (which stats nothing) when
 * every file is new, nothing when none is.
 */

const makeTree = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'find-files-'));
  await writeFile(path.join(root, 'a.jsonl'), '{}');
  await mkdir(path.join(root, 'b', 'deeper'), { recursive: true });
  await writeFile(path.join(root, 'b', 'c.jsonl'), '{}');
  await writeFile(path.join(root, 'b', 'notes.txt'), '');
  await writeFile(path.join(root, 'b', 'deeper', 'e.jsonl'), '{}');
  await writeFile(path.join(root, 'd.jsonl'), '{}');
  for (let index = 0; index < 50; index += 1) {
    await writeFile(path.join(root, `many-${String(index).padStart(2, '0')}.jsonl`), '{}');
  }
  return root;
};

test('finds the same files in the same order as a full rescan when all are new', async () => {
  const root = await makeTree();
  try {
    const fullRescan = await findFilesRecursivelyCreatedAfter(root, '.jsonl', null);
    const sinceLongAgo = await findFilesRecursivelyCreatedAfter(root, '.jsonl', new Date(0));
    assert.equal(fullRescan.length, 54);
    assert.deepEqual(sinceLongAgo, fullRescan);
    assert.ok(fullRescan.every((file) => file.endsWith('.jsonl')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('finds nothing created after a scan that is newer than every file', async () => {
  const root = await makeTree();
  try {
    const later = new Date(Date.now() + 60_000);
    assert.deepEqual(await findFilesRecursivelyCreatedAfter(root, '.jsonl', later), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing root is an empty list', async () => {
  assert.deepEqual(
    await findFilesRecursivelyCreatedAfter(path.join(os.tmpdir(), 'no-such-folder-for-find-files'), '.jsonl', new Date(0)),
    [],
  );
});
