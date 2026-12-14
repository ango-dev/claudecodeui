import { useMemo } from 'react';

import type { ChatMessage, RevealStep } from '@/shared/types';
import { MarkdownBody } from '@/modules/chat/transcript/Markdown';
import { useTextReveal } from '@/modules/chat/hooks/useTextReveal';
import { splitMarkdownBlocks } from '@/modules/chat/utils/streamingMarkdown';

/**
 * The reveal steps that drew part of one block, with offsets counted from the
 * block's start, in the form MarkdownBody's `revealSteps` takes. A string so
 * that a block no step touches any more keeps an equal prop, and its memoized
 * render, while later blocks are revealed.
 */
function describeBlockSteps(steps: readonly RevealStep[], blockStart: number, blockLength: number): string | undefined {
  const blockEnd = blockStart + blockLength;
  let described = '';
  // Steps are in order and a block is near the end of them while it matters.
  for (let index = steps.length - 1; index >= 0 && steps[index].to > blockStart; index--) {
    const step = steps[index];
    if (step.from < blockEnd) {
      const entry = `${step.from - blockStart}:${step.to - blockStart}:${Math.round(step.durationMs)}`;
      described = described ? `${entry},${described}` : entry;
    }
  }
  return described || undefined;
}

type StreamingMarkdownProps = {
  content: string;
  /** False once the reply is complete. */
  isStreaming: boolean;
  className?: string;
  /**
   * The reply's timestamp, given by the live transcript so text that arrives
   * while the reader watches is revealed progressively (see useTextReveal).
   * Left out where nothing may animate, such as an exported document.
   */
  arrivalStamp?: ChatMessage['timestamp'];
};

/**
 * Used by chat's MessageComponent for an assistant reply, streaming or not.
 *
 * A reply that is only being read (history, an older page, another session
 * opened) is one markdown document, rendered once.
 *
 * A live reply (one that streams, or arrived, while this row was mounted) is
 * rendered block by block instead: it is split at every boundary across which
 * markdown blocks are independent (splitMarkdownBlocks), and each piece goes
 * through its own memo(MarkdownBody), keyed by where it starts. Text is added
 * many times a second, by the stream and by the reveal that paces it onto the
 * screen, and only the piece being written is parsed again; the pieces before
 * it keep their props, and so their DOM, their selection and a code block's
 * "Copied" tick. The pieces are siblings inside the single prose container
 * below, so block spacing matches the unsplit document.
 *
 * The reply keeps that shape when it completes. MessageComponent used to
 * switch components at that moment, and this component used to fall back to
 * one document: either way the finished reply threw away its DOM and rebuilt
 * it. messageStreamEnd.test.tsx pins that it does not.
 *
 * A boundary is not final while text follows it: a list, table or blockquote
 * starting after a blank line makes that line unsafe to split at, and the two
 * pieces it separated become one again (the later one remounts inside the
 * earlier). That is what keeps the pieces equal to the unsplit document.
 */
export default function StreamingMarkdown({
  content,
  isStreaming,
  className,
  arrivalStamp,
}: StreamingMarkdownProps) {
  const { visibleContent, fadeFrom, steps, isLive } = useTextReveal(content, isStreaming, arrivalStamp);
  const blocks = useMemo(
    () => (isLive ? splitMarkdownBlocks(visibleContent) : [{ start: 0, text: visibleContent }]),
    [visibleContent, isLive],
  );

  return (
    <div className={className}>
      {blocks.map((block) => {
        // Only blocks holding text newer than the mount fade their words in.
        const fades = fadeFrom !== null && block.start + block.text.length > fadeFrom;
        return block.text && (
          <MarkdownBody
            key={block.start}
            revealFrom={fades ? Math.max(0, fadeFrom - block.start) : undefined}
            revealSteps={fades ? describeBlockSteps(steps, block.start, block.text.length) : undefined}
          >
            {block.text}
          </MarkdownBody>
        );
      })}
    </div>
  );
}
