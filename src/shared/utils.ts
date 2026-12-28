import { clsx, type ClassValue } from 'clsx';
import type { AnimationEvent } from 'react';
import type { i18n as I18n } from 'i18next';
import { twMerge } from 'tailwind-merge';

import { PLUGIN_TRANSLATION_KEYS, SURFACE_ENTRANCE_MS } from '@/shared/constants';
import type { PastedText, Plugin, Project, ProjectSession, QueuedDraft, SlashCommand } from '@/shared/types';

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

/**
 * Turns a markdown message into readable plain text (code kept, markup removed).
 * Used by chat's copy button and the message right-click menu for "Copy message".
 */
export const convertMarkdownToPlainText = (markdown: string): string => {
  let plainText = markdown.replace(/\r\n/g, '\n');
  const codeBlocks: string[] = [];
  plainText = plainText.replace(/```[\w-]*\n([\s\S]*?)```/g, (_match, code: string) => {
    const placeholder = `@@CODEBLOCK${codeBlocks.length}@@`;
    codeBlocks.push(code.replace(/\n$/, ''));
    return placeholder;
  });
  plainText = plainText.replace(/`([^`]+)`/g, '$1');
  plainText = plainText.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1');
  plainText = plainText.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
  plainText = plainText.replace(/^>\s?/gm, '');
  plainText = plainText.replace(/^#{1,6}\s+/gm, '');
  plainText = plainText.replace(/^[-*+]\s+/gm, '');
  plainText = plainText.replace(/^\d+\.\s+/gm, '');
  plainText = plainText.replace(/(\*\*|__)(.*?)\1/g, '$2');
  plainText = plainText.replace(/(\*|_)(.*?)\1/g, '$2');
  plainText = plainText.replace(/~~(.*?)~~/g, '$1');
  plainText = plainText.replace(/<\/?[^>]+(>|$)/g, '');
  plainText = plainText.replace(/\n{3,}/g, '\n\n');
  plainText = plainText.replace(/@@CODEBLOCK(\d+)@@/g, (_match, index: string) => codeBlocks[Number(index)] ?? '');
  return plainText.trim();
};

/**
 * Saves a blob through the browser's download flow under `fileName`. The name
 * goes to the anchor's `download` attribute as-is, so non-ASCII names survive.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = fileName;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Revoking in the same task can cancel the download in Firefox and Safari,
  // which read the object URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'CloudCLI UI';

/**
 * Reads a session's own name: the persisted `summary` (the custom name the sessions API
 * returns for every provider, Cursor included), else the `name` a Cursor session object
 * may carry locally, else ''. Used by `getSessionTitle` and by the spoken session name,
 * which says nothing in place of a placeholder.
 */
export const getSessionOwnName = (session: ProjectSession): string =>
  (session.summary as string) || (session.name as string) || '';

/**
 * Resolves the human-readable label for a session: its own name (`getSessionOwnName`),
 * else the provider's placeholder. Reads the same fields in the same order as the
 * sidebar row, so the header, document title and sidebar never disagree about a
 * session's name.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  const title = getSessionOwnName(session);
  if (session.__provider === 'cursor') {
    return title || 'Untitled Session';
  }

  return title || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

// ---------------------------

//----------------- SLASH COMMANDS ------------

/**
 * Whether a slash command is a provider skill (as opposed to a built-in or a
 * custom `.md` command). Skills are mapped with `type: 'skill'`; the metadata
 * check catches entries that only carry the skill marker there. Used wherever
 * commands are grouped or executed differently by kind.
 */
export const isSkillCommand = (command: SlashCommand): boolean =>
  command.type === 'skill' || command.metadata?.type === 'skill';

/**
 * True for a command Claude Code itself runs: a skill, or one of its own
 * commands (`/compact`, `/clear`, ...). Such a command is sent as the prompt
 * rather than executed by this app.
 */
export const isPromptCommand = (command: SlashCommand): boolean =>
  isSkillCommand(command) || command.type === 'cli' || command.metadata?.type === 'cli';

// ---------------------------

//----------------- CHAT COMPOSER ------------

/**
 * The text of a message that carries its pasted-text cards inline rather than
 * as `.txt` files: each card, in paste order, then what was typed, joined by a
 * blank line (blank parts are left out); a typed slash command goes first
 * instead. Used by chat where a paste cannot travel as a file — a typed slash
 * command (whose input is its argument text) and a scheduled message — and
 * for the session name of a new chat sent with nothing typed.
 */
export const withPastedTexts = (pastedTexts: PastedText[], typed: string): string => {
  const pasted = pastedTexts.map((entry) => entry.text);
  // A typed slash command has to lead the message for Claude to run it, with
  // the pasted text after it as its input.
  const parts = typed.trimStart().startsWith('/') ? [typed, ...pasted] : [...pasted, typed];
  return parts.filter((part) => part.trim()).join('\n\n');
};

/**
 * The file name the pasted-text card at `index` (0-based, in paste order) is
 * sent as, the way Claude names pasted content: `Pasted text.txt`, then
 * `Pasted text (2).txt`, `Pasted text (3).txt`, ... Used by chat's composer to
 * label each card and by `createPastedTextFiles`, so both always agree.
 */
export const pastedTextFileName = (index: number): string => (
  index === 0 ? 'Pasted text.txt' : `Pasted text (${index + 1}).txt`
);

/**
 * Turns pasted-text cards into the `.txt` files a message carries in their
 * place, in paste order and named by `pastedTextFileName`. Each file holds the
 * card's text exactly, UTF-8 encoded. Used by chat's composer when it sends,
 * queues or steers a message, to upload the pastes with the other attachments.
 */
export const createPastedTextFiles = (pastedTexts: PastedText[]): File[] => (
  pastedTexts.map((pasted, index) => new File(
    [pasted.text],
    pastedTextFileName(index),
    { type: 'text/plain;charset=utf-8' },
  ))
);

/**
 * A fresh id for a client-side optimistic chat row, `local_<time>_<random>`.
 * The `local_` prefix is what the session store reads to retire such a row
 * once the persisted transcript holds the message. Used by chat for every
 * echo it adds, and by the composer to pick a sent message's echo id up front
 * so it can hand the same id to the server with the send.
 */
export const createLocalMessageId = (): string => (
  `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
);

/**
 * Whether a queued message is sent as a turn of its own even while "Combine
 * queued messages" is on: a slash command (the provider takes a command as the
 * whole turn), or a message queued with the send menu's "Queue separately".
 * Mirrors the server's `planQueuedTurn`, so what the composer shows matches
 * what is sent. Used by the chat composer to word its Enter hint (a new
 * message cannot join such a message) and by the merged queue card to group
 * the queue into the messages it will send.
 */
export const isQueuedDraftSentAlone = (draft: Pick<QueuedDraft, 'content' | 'separate'>): boolean => (
  draft.separate === true || draft.content.trimStart().startsWith('/')
);

// ---------------------------


//----------------- KEYBOARD SHORTCUT LABELS ------------

/**
 * Whether this client is an Apple device (macOS, iOS, iPadOS), where the
 * shortcut modifier is ⌘ rather than Ctrl. iPadOS reports itself as a Mac,
 * which is right here: an iPad keyboard has ⌘ too. Handlers accept either
 * modifier (`event.metaKey || event.ctrlKey`); this only decides the label.
 */
export const isApplePlatform = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
    || navigator.platform
    || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
};

/**
 * Whether the client has a pointer that hovers (a mouse or trackpad), the
 * same test as the `touch:` Tailwind variant. Phones and tablets without one
 * usually have no keyboard either, so shortcut hints are left out there. Use
 * `touch:hidden` in markup; this is for text that has no element to hide,
 * such as a placeholder.
 */
export const hasKeyboardShortcutHints = (): boolean => (
  typeof window === 'undefined' || !window.matchMedia?.('(hover: none)').matches
);

/** A key in a shortcut: "Mod" is ⌘ on Apple devices and Ctrl elsewhere; others are named as on the key. */
export type ShortcutKey = 'Mod' | 'Shift' | 'Alt' | 'Enter' | 'Tab' | 'Esc' | string;

const APPLE_KEY_LABELS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Enter: '↩', Esc: 'esc' };
const OTHER_KEY_LABELS: Record<string, string> = { Mod: 'Ctrl', Esc: 'Esc' };

/**
 * A shortcut as this client writes it: Apple's symbols run together ("⌘↩",
 * "⌘K", "⇧Tab"), elsewhere names joined by "+" ("Ctrl+Enter", "Ctrl+K").
 * Used for every shortcut shown in the interface, so none is hard-coded to
 * one platform.
 */
export const formatShortcut = (...keys: ShortcutKey[]): string => {
  if (isApplePlatform()) {
    return keys.map((key) => APPLE_KEY_LABELS[key] ?? key).join('');
  }
  return keys.map((key) => OTHER_KEY_LABELS[key] ?? key).join('+');
};

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Resolves the settings card text and workspace tab label from the same plugin translation. */
export function getLocalizedPluginText(
  plugin: Pick<Plugin, 'name' | 'displayName' | 'description'>,
  i18n: Pick<I18n, 'resolvedLanguage' | 'language' | 'getFixedT'>,
) {
  const { displayName, description } = plugin;
  const locale = i18n.resolvedLanguage ?? i18n.language;
  if (locale === 'en' || !Object.prototype.hasOwnProperty.call(PLUGIN_TRANSLATION_KEYS, plugin.name)) {
    return { name: displayName, description };
  }

  const translationKey = PLUGIN_TRANSLATION_KEYS[plugin.name as keyof typeof PLUGIN_TRANSLATION_KEYS];
  const t = i18n.getFixedT(locale, 'settings', `pluginSettings.${translationKey}`);
  return {
    name: t('name', { defaultValue: displayName, fallbackLng: false }),
    description: t('description', { defaultValue: description, fallbackLng: false }),
  };
}

// ---------------------------

//----------------- WEBSOCKET RECONNECTION ------------

/**
 * Timing and environment hooks for `createReconnectScheduler`. Every field is
 * optional; tests pass fakes for the timers, `random` and `isOnline`.
 */
export type ReconnectSchedulerOptions = {
  /** Opens a new socket. Called with no socket open or opening. */
  reconnect: () => void;
  /** Ceiling of the first delayed retry; each further failure doubles it. */
  baseDelayMs?: number;
  /** Largest delay between two retries, and the delay used while offline. */
  maxDelayMs?: number;
  /** Returns a number in [0, 1); spreads the retries of many tabs apart. */
  random?: () => number;
  /** False while the browser knows it has no network at all. */
  isOnline?: () => boolean;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/** What a socket owner drives its reconnects with; see `createReconnectScheduler`. */
export type ReconnectScheduler = {
  /** The socket closed on its own (or a handshake failed): plan the next attempt. */
  scheduleRetry: () => void;
  /**
   * A sign the connection can work again (back online, page shown again):
   * makes a planned attempt now instead of waiting out its backoff. Does
   * nothing when no attempt is planned, so it never opens a second socket.
   */
  retryNow: () => void;
  /** A socket opened: the next drop retries immediately again. */
  reset: () => void;
  /** Drops a planned attempt (the owner unmounts or closes on purpose). */
  cancel: () => void;
  /** Whether an attempt is planned; read by tests and by resume handling. */
  isRetryPending: () => boolean;
};

/**
 * Plans the reconnects of one socket. The first retry after a socket that was
 * open drops is immediate, so a blip (server restart already over, a proxy
 * recycling the connection) costs one round trip. Each further failure waits
 * longer: a delay drawn from [ceiling / 2, ceiling], where the ceiling starts
 * at `baseDelayMs` and doubles up to `maxDelayMs`. The random half keeps many
 * tabs from retrying in lockstep against a server that is down. The cap is
 * low on purpose: a server restart that takes a few seconds must not be met
 * by a long wait once it is back (the old fixed 3 s delay never waited more),
 * and a failed attempt against a down server costs it nothing. While the
 * browser reports itself offline the scheduler waits `maxDelayMs`, since
 * nothing can connect until the `online` event, which should call `retryNow`.
 *
 * Used by the chat websocket provider and the shell socket.
 */
export function createReconnectScheduler({
  reconnect,
  baseDelayMs = 500,
  maxDelayMs = 3_000,
  random = Math.random,
  isOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  setTimer = (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: ReconnectSchedulerOptions): ReconnectScheduler {
  // Attempts since the last socket that opened; 0 means the next one is the first.
  let failedAttempts = 0;
  let pendingTimer: unknown = null;

  const clearPending = () => {
    if (pendingTimer !== null) {
      clearTimer(pendingTimer);
      pendingTimer = null;
    }
  };

  const attempt = () => {
    pendingTimer = null;
    failedAttempts += 1;
    reconnect();
  };

  return {
    scheduleRetry() {
      clearPending();
      let delayMs: number;
      if (!isOnline()) {
        delayMs = maxDelayMs;
      } else if (failedAttempts === 0) {
        delayMs = 0;
      } else {
        const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (failedAttempts - 1));
        delayMs = Math.round(ceiling / 2 + random() * (ceiling / 2));
      }
      pendingTimer = setTimer(attempt, delayMs);
    },
    retryNow() {
      if (pendingTimer === null || !isOnline()) {
        return;
      }
      clearPending();
      attempt();
    },
    reset() {
      clearPending();
      failedAttempts = 0;
    },
    cancel() {
      clearPending();
    },
    isRetryPending() {
      return pendingTimer !== null;
    },
  };
}

/**
 * Calls `onResume` whenever the page has reason to think its network
 * connections may have died or can work again: the browser came back online,
 * the page became visible, it was restored from the back/forward cache or an
 * iOS home-screen app resumed (`pageshow`), or the window regained focus.
 * Returns a function that removes the listeners.
 *
 * Used by the chat websocket provider and the shell socket to reconnect at
 * once, or to check that a socket that still looks open answers.
 */
export function onConnectionResumeSignal(onResume: (reason: 'online' | 'visible' | 'pageshow' | 'focus') => void): () => void {
  const handleOnline = () => onResume('online');
  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      onResume('visible');
    }
  };
  const handlePageShow = () => onResume('pageshow');
  const handleFocus = () => onResume('focus');
  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pageshow', handlePageShow);
  window.addEventListener('focus', handleFocus);
  return () => {
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('pageshow', handlePageShow);
    window.removeEventListener('focus', handleFocus);
  };
}

// ---------------------------

//----------------- TRANSIENT SURFACE MOTION ------------

/**
 * Runs `callback` once a menu or popover that has just opened has finished
 * growing in (SURFACE_ENTRANCE_MS), or at once where motion is reduced and
 * there is no entrance to wait for. Returns a function that cancels it.
 *
 * For work an opening sets off but that the surface can show a moment later:
 * a request whose reply re-renders the menu, or a refetch whose reply has to
 * be parsed. Done during the entrance, it competes on the main thread with
 * the frames that create, paint and commit the surface's layer, and a reply
 * that changes the menu repaints that layer while it animates.
 *
 * Used by the sidebar (a session's provider id) and chat (the `@` file list)
 * modules.
 */
export function deferPastSurfaceEntrance(callback: () => void): () => void {
  const reducedMotion = typeof window !== 'undefined'
    && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  if (reducedMotion) {
    callback();
    return () => {};
  }
  const timer = window.setTimeout(callback, SURFACE_ENTRANCE_MS);
  return () => window.clearTimeout(timer);
}

/**
 * `onAnimationEnd` handler for a surface marked `motion-glass` (see
 * src/index.css): once the surface's own entrance has ended it is marked
 * `data-motion-settled`, and only then does its backdrop blur apply. A blur
 * on a surface that scales or fades has to be re-sampled from the page behind
 * it and re-blurred on every frame of the movement; on a still surface it is
 * redone only when what is behind it changes. The attribute is set on the element
 * directly, so settling costs no React render. Animations of its children
 * bubble here too and are ignored.
 *
 * Used by the auth and onboarding modules for their cards and by the chat
 * module for the command-result dialog.
 */
export function markMotionSettled(event: AnimationEvent<HTMLElement>): void {
  if (event.target === event.currentTarget) {
    event.currentTarget.setAttribute('data-motion-settled', '');
  }
}

/**
 * Whether a motion that has to be waited out (an exit that keeps something on
 * screen until its animation ends) can play here: not where the user asked
 * for reduced motion, and not where no animations run at all (the test DOM),
 * since nothing would ever report the end. Reads no layout.
 *
 * Used by the shared useExitMotion hook and DisclosureBody primitive.
 */
export function canPlayMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof Element.prototype.getAnimations === 'function'
    && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/**
 * What would make a copy count as a live element: the Escape-layer markers
 * (see ESCAPE_LAYER_SELECTOR), roles and ids that scripts, labels and tests
 * look up, and anything a screen reader would announce. makeLifelessCopy
 * strips these.
 */
const LIVE_ATTRIBUTES = ['id', 'role', 'aria-modal', 'aria-label', 'aria-labelledby', 'data-escape-layer', 'data-testid', 'tabindex'];
const LIVE_SELECTOR = LIVE_ATTRIBUTES.map((name) => `[${name}]`).join(',');

/**
 * A deep copy of `element` that nothing can take for the live one: inert,
 * hidden from screen readers, and without the ids, roles, test ids and tab
 * stops of the original (LIVE_ATTRIBUTES). Not inserted anywhere yet.
 *
 * Used by the shared useExitMotion hook and DisclosureBody primitive, which
 * play an exit on a copy of something React has already removed or hidden.
 */
export function makeLifelessCopy<T extends HTMLElement>(element: T): T {
  const copy = element.cloneNode(true) as T;
  copy.setAttribute('aria-hidden', 'true');
  copy.setAttribute('inert', '');
  for (const node of [copy, ...copy.querySelectorAll(LIVE_SELECTOR)]) {
    for (const name of LIVE_ATTRIBUTES) {
      node.removeAttribute(name);
    }
  }
  return copy;
}

// ---------------------------

//----------------- REASONING EFFORT NAMES ------------

const EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
  ultracode: 'Ultracode',
};

/** A reasoning-effort level as it is shown to the user. Used by the chat's effort menu and the settings module's Model tab; an unknown level reads as it is. */
export const effortName = (value: string): string => EFFORT_LABELS[value] ?? value;
