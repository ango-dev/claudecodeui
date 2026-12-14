import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { uploadAttachmentFiles } from '@/modules/chat/utils/uploadAttachmentFiles';
import { ControlledXhr } from '@/modules/chat/tests/uploadXhrFakes';

const REQUEST_ID = '12345678-1234-4234-8234-123456789abc';
const SERVER_ID = 'abcdefab-1234-4234-8234-123456789abc';
const files = () => [new File(['synthetic contents'], 'example.txt', { type: 'text/plain' })];
const serverHeaders = { 'Content-Type': 'application/json', 'X-Upload-Request-ID': SERVER_ID };
// A token with no expiry claim: `getStoredAuthToken` keeps it as it is.
const UNSIGNED_TOKEN = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.c2ln';

/** The one upload request the call under test opened. */
const request = () => {
  expect(ControlledXhr.requests).toHaveLength(1);
  return ControlledXhr.requests[0];
};

beforeEach(() => {
  ControlledXhr.requests = [];
  vi.stubGlobal('XMLHttpRequest', ControlledXhr);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('chat attachment upload', () => {
  it('does not make a request for an empty selection', async () => {
    expect(await uploadAttachmentFiles([], REQUEST_ID)).toEqual([]);
    expect(ControlledXhr.requests).toHaveLength(0);
  });

  it('posts multipart data with the request ID and the bearer token, without setting a content type', async () => {
    localStorage.setItem('auth-token', UNSIGNED_TOKEN);
    const attachments = [{ name: 'example.txt', path: '/synthetic/example.txt' }];
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    const xhr = request();
    expect([xhr.method, xhr.url]).toEqual(['POST', '/api/assets/files']);
    expect(xhr.requestHeaders['X-Upload-Request-ID']).toBe(REQUEST_ID);
    expect(xhr.requestHeaders.Authorization).toBe(`Bearer ${UNSIGNED_TOKEN}`);
    expect(xhr.requestHeaders['Content-Type']).toBeUndefined();
    expect(xhr.files().map((file) => file.name)).toEqual(['example.txt']);

    xhr.respond(200, { attachments }, serverHeaders);
    expect(await upload).toEqual(attachments);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('stores a refreshed token the server sends back, as authenticated fetches do', async () => {
    const refreshed = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJuZXcifQ.c2ln';
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().respond(200, { attachments: [{}] }, { 'X-Refreshed-Token': refreshed });
    await upload;
    expect(localStorage.getItem('auth-token')).toBe(refreshed);
  });

  it('reports each file\'s share of the bytes sent, in order', async () => {
    const onProgress = vi.fn();
    const upload = uploadAttachmentFiles([
      new File(['a'.repeat(300)], 'first.txt'),
      new File(['b'.repeat(100)], 'second.txt'),
    ], REQUEST_ID, { onProgress });
    const xhr = request();
    expect(onProgress).not.toHaveBeenCalled();

    // 400 bytes of files plus 100 of multipart framing: 50 per part, so the
    // first file spans 0-350 and the second 350-500.
    xhr.progress(0, 500);
    xhr.progress(175, 500);
    xhr.progress(350, 500);
    xhr.progress(425, 500);
    xhr.progress(500, 500);
    expect(onProgress.mock.calls.map(([shares]) => shares)).toEqual([
      [0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1],
    ]);

    xhr.respond(200, { attachments: [{}, {}] });
    await upload;
  });

  it('ignores progress the browser cannot measure and completes every file once the body is sent', async () => {
    const onProgress = vi.fn();
    const upload = uploadAttachmentFiles([new File(['x'], 'a.txt'), new File(['y'], 'b.txt')], REQUEST_ID, { onProgress });
    const xhr = request();
    xhr.progress(10, 0);
    expect(onProgress).not.toHaveBeenCalled();
    xhr.respond(200, { attachments: [{}, {}] });
    expect(onProgress).toHaveBeenLastCalledWith([1, 1]);
    await upload;
  });

  it('reports a network failure with the client ID and does not retry the POST', async () => {
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().fail();
    await expect(upload).rejects.toThrow(`Upload connection failed. Check your connection and try again. Reference: ${REQUEST_ID}`);
    expect(ControlledXhr.requests).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith({
      event: 'attachment_upload_failed', requestId: REQUEST_ID, phase: 'network', status: undefined,
    });
  });

  it.each([
    { error: 'Each file must be 10 MB or smaller.' },
    { error: { code: 'LIMIT_FILE_SIZE', message: 'Each file must be 10 MB or smaller.' } },
  ])('preserves a readable refusal and the server correlation ID', async (body) => {
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().respond(413, body, serverHeaders);
    await expect(upload).rejects.toThrow(`Each file must be 10 MB or smaller. Reference: ${SERVER_ID}`);
    expect(console.warn).toHaveBeenCalledWith({
      event: 'attachment_upload_failed', requestId: SERVER_ID, phase: 'http', status: 413,
    });
  });

  it('keeps the HTTP status when a proxy returns HTML instead of JSON', async () => {
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().respond(504, '<h1>Gateway timeout</h1>');
    await expect(upload).rejects.toThrow(`Upload failed (HTTP 504). Reference: ${REQUEST_ID}`);
  });

  it('does not display an arbitrary response header as a correlation ID', async () => {
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().respond(500, '{}', { 'X-Upload-Request-ID': 'not-a-request-id' });
    await expect(upload).rejects.toThrow(`Reference: ${REQUEST_ID}`);
  });

  it('distinguishes an unreadable response from an HTTP failure', async () => {
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().respond(200, '{');
    await expect(upload).rejects.toThrow('upload response was interrupted or invalid');
    expect(console.warn).toHaveBeenCalledWith(expect.objectContaining({ phase: 'response', status: 200 }));
  });

  it.each([null, {}, { attachments: [] }, { attachments: {} }])('rejects missing attachment metadata without a parser exception', async (body) => {
    const upload = uploadAttachmentFiles(files(), REQUEST_ID);
    request().respond(200, body);
    await expect(upload).rejects.toThrow('File upload returned an incomplete result');
    expect(console.warn).toHaveBeenCalledWith(expect.objectContaining({ phase: 'metadata', status: 200 }));
  });

  it('aborts the request when its signal fires, as a quiet AbortError', async () => {
    const controller = new AbortController();
    const upload = uploadAttachmentFiles(files(), REQUEST_ID, { signal: controller.signal });
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    expect(request().aborted).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('does not start an upload whose signal has already fired', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(uploadAttachmentFiles(files(), REQUEST_ID, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(ControlledXhr.requests).toHaveLength(0);
  });
});
