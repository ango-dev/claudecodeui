import assert from 'node:assert/strict';

import { describe, it } from 'vitest';

import { countInitiallyMountedTailRows } from '@/modules/chat/utils/initialTailRows';
import type { ChatMessage, ToolGroupItem } from '@/shared/types';

const message = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  type: 'assistant',
  content,
  timestamp: 0,
  ...extra,
});

const codeReply = (lines: number) => message(`Here it is:\n\n\`\`\`ts\n${'const value = 1;\n'.repeat(lines)}\`\`\``);

describe('countInitiallyMountedTailRows', () => {
  it('mounts every row of a short transcript', () => {
    const rows = Array.from({ length: 5 }, () => message('ok'));
    assert.equal(countInitiallyMountedTailRows(rows, false, 900), 5);
  });

  it('mounts up to the cap when the newest rows are all one-liners', () => {
    const rows = Array.from({ length: 80 }, () => message('ok'));
    assert.equal(countInitiallyMountedTailRows(rows, false, 900), 30);
  });

  it('stops at the minimum once long replies already fill the window', () => {
    const rows = Array.from({ length: 50 }, () => codeReply(120));
    assert.equal(countInitiallyMountedTailRows(rows, false, 900), 3);
  });

  it('keeps mounting past the minimum until the window is covered', () => {
    // Eight one-liners (8 * 28 = 224px) leave most of 900 * 1.5 = 1350px
    // uncovered; each code reply has 21 lines (28 + 20 * 18 = 388px), and
    // three of them cover the rest.
    const rows = [
      ...Array.from({ length: 10 }, () => codeReply(18)),
      ...Array.from({ length: 8 }, () => message('ok')),
    ];
    assert.equal(countInitiallyMountedTailRows(rows, false, 900), 11);
  });

  it('counts long lines as several and blank lines as none', () => {
    const wrapped = message('x'.repeat(140 * 10));
    const blank = message('\n'.repeat(400));
    const rows = [...Array.from({ length: 20 }, () => blank), wrapped, ...Array.from({ length: 7 }, () => message('ok'))];
    // The wrapped reply (28 + 9 * 18 = 190px) does not fill 900 * 1.5, and
    // blank replies add only their one line, so every row is needed.
    assert.equal(countInitiallyMountedTailRows(rows, false, 900), 28);
  });

  it('treats a collapsed tool group as one line and hidden reasoning as nothing', () => {
    const group: ToolGroupItem = { _isGroup: true, toolName: 'Read', messages: [], timestamp: 0, preview: '' } as unknown as ToolGroupItem;
    const thinking = message('y\n'.repeat(500), { isThinking: true });
    const rows = [...Array.from({ length: 40 }, () => thinking), group];
    assert.equal(countInitiallyMountedTailRows(rows, false, 900), 30);
    assert.equal(countInitiallyMountedTailRows(rows, true, 900), 3);
  });
});
