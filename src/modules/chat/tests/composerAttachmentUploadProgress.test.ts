import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { ControlledXhr } from '@/modules/chat/tests/uploadXhrFakes';
import type { ChatMessage, PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * A send's attachments (files, and pasted texts as `.txt` files) stay in the
 * composer while they upload, each with its progress for its chip's ring:
 * they leave only once the message is out. A failed upload leaves them there,
 * marked failed with the reason, for a retry; removing one while it uploads
 * cancels the send and leaves the rest of the message.
 */

const queuedMessages = vi.hoisted(() => [] as Array<{ content: string; attachments: unknown[] }>);
vi.mock('@/shared/chatDrafts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    appendQueuedMessage: async (_scope: string, message: { content: string; attachments?: unknown[] }) => {
      queuedMessages.push({ content: message.content, attachments: message.attachments ?? [] });
      return { kept: true };
    },
  };
});

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-existing' };
const LONG_TEXT = 'x'.repeat(1_000);

const renderComposer = async ({ isLoading = false } = {}) => {
  const sent: Array<{ type: string; content?: string; options?: { attachments?: unknown[] } }> = [];
  const added: ChatMessage[] = [];
  const view = renderHook(() =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as (typeof sent)[number]); },
      scrollToBottom: () => undefined,
      addMessage: (message) => { added.push(message); },
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return {
    view,
    chatSends: () => sent.filter((message) => message.type === 'chat.send'),
    errors: () => added.filter((message) => message.type === 'error').map((message) => String(message.content)),
  };
};

type ComposerView = Awaited<ReturnType<typeof renderComposer>>['view'];

/** An image and a long pasted text in the composer, with something typed. */
const fillComposer = (view: ComposerView) => {
  const image = new File(['p'.repeat(300)], 'shot.png', { type: 'image/png' });
  act(() => {
    view.result.current.setInput('look at these');
    view.result.current.handlePaste({
      clipboardData: {
        items: [{ type: 'image/png', getAsFile: () => image }],
        files: [],
        getData: (type: string) => (type === 'text/plain' ? LONG_TEXT : ''),
      },
      preventDefault: () => undefined,
    } as never);
  });
  const [pasted] = view.result.current.pastedTexts;
  return { image, pastedId: pasted.id };
};

/** Starts a send and lets it reach its upload; `settled` resolves once the send does. */
const startSubmit = async (view: ComposerView) => {
  let settled!: Promise<void>;
  await act(async () => {
    settled = view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  // Wrapped: an async function returning the promise itself would wait for it.
  return { settled };
};

const lastRequest = () => ControlledXhr.requests[ControlledXhr.requests.length - 1];
const stored = (files: File[]) => ({ attachments: files.map((file) => ({ name: file.name, path: `/assets/${file.name}` })) });

beforeEach(() => {
  ControlledXhr.requests = [];
  queuedMessages.length = 0;
  vi.stubGlobal('XMLHttpRequest', ControlledXhr);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('the chips stay with their progress while the send uploads, and go once it is sent', async () => {
  const { view, chatSends } = await renderComposer();
  const { image, pastedId } = fillComposer(view);
  const { settled } = await startSubmit(view);

  const xhr = lastRequest();
  assert.deepEqual(xhr.files().map((file) => file.name), ['Pasted text.txt', 'shot.png']);
  assert.deepEqual(view.result.current.attachedFiles, [image], 'the image chip is still there');
  assert.equal(view.result.current.pastedTexts.length, 1, 'so is the pasted card');
  assert.deepEqual(view.result.current.attachmentUploads.get(image), { status: 'uploading', progress: null });
  assert.deepEqual(view.result.current.attachmentUploads.get(pastedId), { status: 'uploading', progress: null });

  // 1,300 bytes of files and 200 of framing: the paste spans 0-1,100, the image 1,100-1,500.
  act(() => { xhr.progress(550, 1_500); });
  assert.deepEqual(view.result.current.attachmentUploads.get(pastedId), { status: 'uploading', progress: 50 });
  assert.deepEqual(view.result.current.attachmentUploads.get(image), { status: 'uploading', progress: 0 });
  act(() => { xhr.progress(1_300, 1_500); });
  assert.deepEqual(view.result.current.attachmentUploads.get(pastedId), { status: 'uploading', progress: 100 });
  assert.deepEqual(view.result.current.attachmentUploads.get(image), { status: 'uploading', progress: 50 });
  assert.equal(chatSends().length, 0);

  await act(async () => {
    xhr.respond(200, stored(xhr.files()));
    await settled;
  });

  assert.deepEqual(chatSends().map((message) => message.content), ['look at these']);
  assert.deepEqual(view.result.current.attachedFiles, []);
  assert.deepEqual(view.result.current.pastedTexts, []);
  assert.equal(view.result.current.attachmentUploads.size, 0, 'no upload state outlives its chips');
});

test('progress that does not change a whole percent does not re-render the composer', async () => {
  const { view } = await renderComposer();
  fillComposer(view);
  const { settled } = await startSubmit(view);
  const xhr = lastRequest();

  act(() => { xhr.progress(550, 1_500); });
  const before = view.result.current.attachmentUploads;
  act(() => { xhr.progress(551, 1_500); });
  assert.equal(view.result.current.attachmentUploads, before);

  await act(async () => {
    xhr.respond(200, stored(xhr.files()));
    await settled;
  });
});

test('a queued message keeps its chips until its upload is done', async () => {
  const { view } = await renderComposer({ isLoading: true });
  const { image } = fillComposer(view);
  const { settled } = await startSubmit(view);
  const xhr = lastRequest();

  act(() => { xhr.progress(1_300, 1_500); });
  assert.deepEqual(view.result.current.attachedFiles, [image]);
  assert.equal(queuedMessages.length, 0, 'the card appears only once the files are stored');

  await act(async () => {
    xhr.respond(200, stored(xhr.files()));
    await settled;
  });
  assert.equal(queuedMessages.length, 1);
  assert.equal(queuedMessages[0].attachments.length, 2);
  assert.deepEqual(view.result.current.attachedFiles, []);
});

test('a failed upload leaves every chip marked failed with the reason, and retry sends it', async () => {
  const { view, chatSends, errors } = await renderComposer();
  const { image, pastedId } = fillComposer(view);
  const { settled } = await startSubmit(view);

  await act(async () => {
    lastRequest().respond(507, { error: 'Disk full.' }, { 'X-Upload-Request-ID': '12345678-1234-4234-8234-123456789abc' });
    await settled;
  });

  assert.equal(chatSends().length, 0);
  assert.deepEqual(view.result.current.attachedFiles, [image], 'the chips stay for a retry');
  assert.equal(view.result.current.input, 'look at these');
  const failed = { status: 'failed', message: 'Disk full. Reference: 12345678-1234-4234-8234-123456789abc' };
  assert.deepEqual(view.result.current.attachmentUploads.get(image), failed);
  assert.deepEqual(view.result.current.attachmentUploads.get(pastedId), failed);
  assert.deepEqual(errors(), [`Failed to upload files: ${failed.message}`], 'the transcript still says why');

  await act(async () => {
    view.result.current.retryAttachmentUpload();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(ControlledXhr.requests.length, 2);
  assert.deepEqual(view.result.current.attachmentUploads.get(image), { status: 'uploading', progress: null });
  await act(async () => {
    lastRequest().respond(200, stored(lastRequest().files()));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(chatSends().map((message) => message.content), ['look at these']);
  assert.deepEqual(view.result.current.attachedFiles, []);
});

test('removing an attachment while it uploads cancels the send and keeps the rest of the message', async () => {
  const { view, chatSends, errors } = await renderComposer();
  const { image, pastedId } = fillComposer(view);
  const { settled } = await startSubmit(view);
  const xhr = lastRequest();

  // The chip's remove control; the abort happens as the composer re-renders.
  act(() => { view.result.current.setAttachedFiles([]); });
  await act(async () => { await settled; });

  assert.equal(xhr.aborted, true);
  assert.equal(chatSends().length, 0);
  assert.deepEqual(errors(), [], 'a cancel is not an error');
  assert.equal(view.result.current.input, 'look at these');
  assert.equal(view.result.current.pastedTexts.length, 1);
  assert.equal(view.result.current.attachmentUploads.has(pastedId), false, 'the card is idle again');
  assert.equal(view.result.current.attachmentUploads.has(image), false);
});
