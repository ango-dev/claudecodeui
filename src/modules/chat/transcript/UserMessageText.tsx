import { Fragment } from 'react';
import type { ReactNode } from 'react';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { splitUserMessageQuotes } from '@/modules/chat/utils/quoteReply';
import type { QuoteReference } from '@/shared/types';

/** A web address in typed text: up to the next whitespace or bracket that cannot be part of it. */
const WEB_ADDRESS = /\bhttps?:\/\/[^\s<>"'`]+/g;

/**
 * Where a web address found in running text ends: punctuation that closes the
 * sentence around it is not part of it, nor a closing bracket it never opened.
 */
function trimAddressEnd(address: string): string {
  let end = address.length;
  while (end > 0) {
    const last = address[end - 1];
    if ('.,;:!?'.includes(last)) {
      end -= 1;
      continue;
    }
    if (last === ')' && !address.slice(0, end).includes('(')) {
      end -= 1;
      continue;
    }
    break;
  }
  return address.slice(0, end);
}

/** Typed text with its web addresses made links; everything else exactly as typed. */
function linkifyTypedText(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(WEB_ADDRESS)) {
    const address = trimAddressEnd(match[0]);
    if (!address) continue;
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    nodes.push(
      <a
        key={start}
        href={address}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all text-primary underline underline-offset-2"
      >
        {address}
      </a>,
    );
    cursor = start + address.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

type UserMessageTextProps = {
  content: string;
  /** Opens the reply a quote was taken from; given for the session's own turns. */
  onQuoteClick?: (reference: QuoteReference) => void;
};

/**
 * Used by the chat module's message row (the user's bubble, and the question
 * of a side question) to show what the user typed as typed, the way Claude
 * Code shows it: not as Markdown, which turned `i*i` into an italic `ii`.
 * Line breaks and spacing are kept and web addresses are links. A quote taken
 * from the transcript is the one part still drawn as Markdown, because the
 * composer writes it as a `>` block and the chat draws it as a quote that
 * leads back to its source.
 */
export function UserMessageText({ content, onQuoteClick }: UserMessageTextProps) {
  return (
    // The typeface is the bubble's: the session's own turns are serif, a side
    // question's sans.
    <div className="prose prose-sm max-w-none dark:prose-invert">
      {splitUserMessageQuotes(content).map((part, index) => (
        <Fragment key={index}>
          {part.isQuote ? (
            <Markdown breaks onQuoteClick={onQuoteClick}>
              {part.text}
            </Markdown>
          ) : (
            <p className="whitespace-pre-wrap">{linkifyTypedText(part.text)}</p>
          )}
        </Fragment>
      ))}
    </div>
  );
}
