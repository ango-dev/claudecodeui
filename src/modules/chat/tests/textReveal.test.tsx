import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';
import { expectReplayedText, markLiveTextArrival } from '@/modules/chat/utils/liveTextArrivals';

/**
 * A reply that arrives while its row is on screen flows in instead of
 * appearing at once; text that was already there when the row mounted never
 * animates. Driven on fake timers, which stand in for animation frames.
 */

const STAMP = '2026-12-14T10:00:00.000Z';
const SESSION = 'session-reveal';
const REPLY = [
  'The current module mixes tokenizing with evaluation, which makes it hard to test either one in isolation.',
  'Splitting them gives us a small tokenizer and an evaluator that only ever sees well-formed input.',
  'That keeps the change **small** and easy to review, one commit at a time.',
].join('\n\n');
const REPLY_TEXT = REPLY.replace(/\*\*/g, '').replace(/\n\n/g, '');

const originalMatchMedia = window.matchMedia;
let stampCounter = 0;
/** A timestamp of its own per test: arrivals are remembered by it. */
const nextStamp = () => new Date(Date.parse(STAMP) + (stampCounter += 1) * 1000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  window.matchMedia = originalMatchMedia;
});

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const shownText = (container: HTMLElement) => (container.textContent ?? '').replace(/\n/g, '');
const reply = (content: string, isStreaming: boolean, arrivalStamp?: string) => (
  <StreamingMarkdown content={content} isStreaming={isStreaming} arrivalStamp={arrivalStamp} className="prose" />
);

describe('a reply that arrives whole over the live connection', () => {
  it('flows in a word at a time and is all there within about a second', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container } = render(reply(REPLY, false, stamp));
    assert.equal(shownText(container), '', 'nothing has been revealed yet');

    const lengths: number[] = [];
    for (let elapsed = 0; elapsed < 1000; elapsed += 100) {
      advance(100);
      const text = shownText(container);
      assert.ok(REPLY_TEXT.startsWith(text), `shows a prefix of the reply, got ${JSON.stringify(text.slice(-30))}`);
      lengths.push(text.length);
    }
    assert.ok(lengths[0] > 0 && lengths[0] < REPLY_TEXT.length / 2, 'the first tenth of a second shows only its start');
    assert.ok(new Set(lengths).size >= 6, 'it advances in many steps, not in one jump');
    assert.deepEqual(lengths, [...lengths].sort((a, b) => a - b), 'and never goes back');

    advance(400);
    assert.equal(shownText(container), REPLY_TEXT);
  });

  it('fades new text in a phrase at a time, each after its turn, and leaves phrases already shown alone', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container } = render(reply(REPLY, false, stamp));
    advance(150);
    const firstWords = [...container.querySelectorAll('.text-reveal-word')];
    assert.ok(firstWords.length > 1, 'revealed text is wrapped to fade in');
    assert.ok(firstWords[0].textContent?.startsWith('The '));
    assert.equal(firstWords.map((phrase) => phrase.textContent).join(''), shownText(container), 'the phrases are the text, nothing more');
    const delays = firstWords.map((phrase) => Number.parseInt((phrase as HTMLElement).style.animationDelay || '0', 10));
    assert.ok(delays.some((delay) => delay > 0), 'later phrases of a step wait their turn');
    assert.ok(delays.every((delay) => delay < 300), 'and none waits longer than a step');

    advance(300);
    const laterWords = [...container.querySelectorAll('.text-reveal-word')];
    assert.ok(laterWords.length > firstWords.length);
    assert.deepEqual(laterWords.slice(0, firstWords.length), firstWords, 'a phrase keeps its node, so its fade never runs twice');
  });

  it('spaces the phrases of a step a short beat apart, so several are part of the way in at once', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container } = render(reply(REPLY, false, stamp));
    advance(150);
    const delays = [...container.querySelectorAll<HTMLElement>('.text-reveal-word')]
      .map((phrase) => Number.parseInt(phrase.style.animationDelay || '0', 10));
    const beat = Math.min(...delays.filter((delay) => delay > 0));

    // The fade lasts many beats: that is what makes the edge of the text a
    // gradient. A fade about as short as a step read as words popping in.
    const css = readFileSync('src/index.css', 'utf8');
    const fadeMs = Number(/--motion-text-reveal:\s*(\d+)ms/.exec(css)?.[1]);
    assert.ok(beat > 0 && beat <= 40, `a beat is short, got ${beat}ms`);
    assert.ok(delays.every((delay) => delay % beat === 0), 'every phrase starts on a beat');
    assert.ok(fadeMs >= 450 && fadeMs <= 700, `the fade is long enough to be seen, got ${fadeMs}ms`);
    assert.ok(fadeMs / beat >= 10, 'and spans at least ten phrases');
    assert.match(css, /\.text-reveal-word \{\s*animation: motion-fade var\(--motion-text-reveal\) var\(--motion-ease-text-reveal\) backwards;/);
  });

  it('marks a list item it reveals, so its number fades in with its words', () => {
    const list = 'Steps:\n\n1. Parse the input once\n2. Keep the tokens around\n';
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container } = render(reply(list, false, stamp));
    advance(1500);

    const items = [...container.querySelectorAll('li')];
    assert.equal(items.length, 2);
    assert.ok(items.every((item) => item.classList.contains('text-reveal-item')));
    assert.equal(shownText(container), 'Steps:Parse the input onceKeep the tokens around');

    const history = render(reply(list, false, nextStamp()));
    assert.equal(history.container.querySelector('.text-reveal-item'), null, 'an item that was already there is left alone');
  });

  it('never shows raw emphasis markers on the way', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container } = render(reply(REPLY, false, stamp));
    for (let elapsed = 0; elapsed < 1400; elapsed += 32) {
      advance(32);
      assert.doesNotMatch(shownText(container), /\*/);
    }
    assert.ok(container.querySelector('strong'), 'the emphasis is rendered');
  });

  it('keeps its blocks\' DOM once it is complete', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container, rerender } = render(reply(REPLY, false, stamp));
    advance(1500);
    const blocks = [...container.querySelectorAll('.prose > div')];
    assert.equal(blocks.length, 3);

    // The saved copy takes the live row's place: same text, same component.
    rerender(reply(`${REPLY}\n`, false, stamp));
    assert.deepEqual([...container.querySelectorAll('.prose > div')], blocks);
    assert.equal(shownText(container), REPLY_TEXT);
  });
});

describe('text that was already there when its row mounted', () => {
  it('is shown at once: history, an older page, a session being opened', () => {
    const { container } = render(reply(REPLY, false, nextStamp()));

    assert.equal(shownText(container), REPLY_TEXT);
    assert.equal(container.querySelector('.text-reveal-word'), null, 'and is plain text, as it always was');
  });

  it('is shown at once when the row mounts again long after it arrived', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    advance(5000);
    const { container } = render(reply(REPLY, false, stamp));

    assert.equal(shownText(container), REPLY_TEXT);
  });

  it('is shown at once when it is a run replayed after a reload', () => {
    const stamp = nextStamp();
    expectReplayedText('session-reloaded');
    markLiveTextArrival('session-reloaded', stamp);
    const { container } = render(reply(REPLY, false, stamp));

    assert.equal(shownText(container), REPLY_TEXT);
  });

  it('stays put while a stream opened mid-way adds to it, and only the addition flows in', () => {
    const start = 'The current module mixes tokenizing with evaluation. ';
    const { container, rerender } = render(reply(start, true, nextStamp()));
    assert.equal(shownText(container), start.trim());

    rerender(reply(`${start}Splitting them gives us a small tokenizer and an evaluator that sees only well-formed input. `, true, STAMP));
    assert.equal(shownText(container), start.trim(), 'the new text is not shown in the same instant');
    advance(120);
    const partial = shownText(container);
    assert.ok(partial.length > start.length && partial.startsWith(start), partial);
    assert.ok(container.querySelector('.text-reveal-word')?.textContent?.startsWith('Splitting'), 'only the added words fade');

    advance(1300);
    assert.ok(shownText(container).endsWith('well-formed input.'));
  });
});

describe('a stream that keeps arriving', () => {
  it('is never more than about a second behind what has arrived', () => {
    const words = REPLY_TEXT.split(' ');
    let content = '';
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container, rerender } = render(reply('', true, stamp));
    // Six words every 100ms, as the store's stream flush would deliver them.
    for (let index = 0; index < words.length; index += 6) {
      content += `${words.slice(index, index + 6).join(' ')} `;
      rerender(reply(content, true, stamp));
      advance(100);
    }
    advance(1250);

    assert.equal(shownText(container).trim(), content.trim());
  });

  it('holds a word still being written back until it is whole, then shows it when the stream ends', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container, rerender } = render(reply('Hello wor', true, stamp));
    advance(1300);
    assert.equal(shownText(container), 'Hello');

    rerender(reply('Hello wor', false, stamp));
    advance(300);
    assert.equal(shownText(container), 'Hello wor');
  });

  it('shows a reply that is replaced, rather than added to, at once', () => {
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container, rerender } = render(reply(REPLY, true, stamp));
    advance(200);

    rerender(reply('Something else entirely.', false, stamp));
    assert.equal(shownText(container), 'Something else entirely.');
  });
});

describe('where nothing may animate', () => {
  it('shows live text at once under reduced motion', () => {
    window.matchMedia = ((query: string) => ({
      ...originalMatchMedia(query),
      matches: query.includes('prefers-reduced-motion'),
    })) as typeof window.matchMedia;
    const stamp = nextStamp();
    markLiveTextArrival(SESSION, stamp);
    const { container, rerender } = render(reply(REPLY, true, stamp));
    assert.equal(shownText(container), REPLY_TEXT);

    rerender(reply(`${REPLY} And more.`, true, stamp));
    assert.equal(shownText(container), `${REPLY_TEXT} And more.`);
    assert.equal(container.querySelector('.text-reveal-word'), null);
  });

  it('shows text at once in a render that gives no arrival stamp (an exported transcript)', () => {
    const { container, rerender } = render(reply('Hello', true));
    rerender(reply('Hello there, world.', true));

    assert.equal(shownText(container), 'Hello there, world.');
  });
});
