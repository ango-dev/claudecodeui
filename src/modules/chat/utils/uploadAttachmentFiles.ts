import { api, openAuthenticatedXhr, readApiErrorMessage } from '@/shared/api';

type UploadAttachmentOptions = {
  /**
   * Called with each file's share of the request sent so far, 0 to 1, in the
   * order of `files`. Not called before the browser reports any progress (the
   * request is still opening), so a caller shows that time as indeterminate.
   */
  onProgress?: (fileProgress: number[]) => void;
  /** Aborts the request; the promise then rejects with an `AbortError` DOMException. */
  signal?: AbortSignal;
};

const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Each file's share of a multipart request `loaded` of `total` bytes in. The
 * files go in order, one part each, so a file is done once the bytes before
 * it and its own are sent. The boundaries and part headers are spread evenly
 * across the parts: their exact size is the browser's business.
 */
const progressPerFile = (sizes: number[], loaded: number, total: number): number[] => {
  const payload = sizes.reduce((sum, size) => sum + size, 0);
  const overheadPerPart = Math.max(0, total - payload) / sizes.length;
  let start = 0;
  return sizes.map((size) => {
    const span = size + overheadPerPart;
    const share = span > 0 ? (loaded - start) / span : Number(loaded >= start);
    start += span;
    return Math.min(1, Math.max(0, share));
  });
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Used by the chat composer to upload files with a correlation ID and readable
 * failures. It goes through XMLHttpRequest rather than fetch because only XHR
 * reports how much of the request body has been sent, which the composer
 * shows as a progress ring on each attachment.
 */
export function uploadAttachmentFiles(
  files: File[],
  requestId: string,
  { onProgress, signal }: UploadAttachmentOptions = {},
): Promise<unknown[]> {
  if (files.length === 0) return Promise.resolve([]);
  if (signal?.aborted) return Promise.reject(new DOMException('Upload canceled.', 'AbortError'));

  const formData = new FormData();
  files.forEach((file) => formData.append('files', file));
  const failure = (message: string, phase: string, status?: number, reference = requestId) => {
    // Do not log filenames, file data, auth headers or raw transport/parser errors.
    console.warn({ event: 'attachment_upload_failed', requestId: reference, phase, status });
    return new Error(`${message} Reference: ${reference}`);
  };
  const sizes = files.map((file) => file.size);

  return new Promise<unknown[]>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abortUpload = () => xhr.abort();
    const settle = (settleWith: () => void) => {
      signal?.removeEventListener('abort', abortUpload);
      settleWith();
    };

    openAuthenticatedXhr(xhr, 'POST', api.assets.uploadFilesUrl, { 'X-Upload-Request-ID': requestId });

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress?.(progressPerFile(sizes, event.loaded, event.total));
      }
    });
    // Every byte is out; the server is storing the files and will answer.
    xhr.upload.addEventListener('load', () => onProgress?.(sizes.map(() => 1)));

    xhr.addEventListener('error', () => settle(() => reject(
      failure('Upload connection failed. Check your connection and try again.', 'network'),
    )));
    xhr.addEventListener('abort', () => settle(() => reject(new DOMException('Upload canceled.', 'AbortError'))));
    xhr.addEventListener('load', () => settle(() => {
      const headerId = xhr.getResponseHeader('X-Upload-Request-ID');
      const reference = headerId && REQUEST_ID_PATTERN.test(headerId) ? headerId : requestId;
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(failure(readApiErrorMessage(parseJson(xhr.responseText) ?? null) ?? `Upload failed (HTTP ${xhr.status}).`,
          'http', xhr.status, reference));
        return;
      }

      const result = parseJson(xhr.responseText);
      if (result === undefined) {
        reject(failure('The upload response was interrupted or invalid. Please try attaching the files again.',
          'response', xhr.status, reference));
        return;
      }
      if (!result || typeof result !== 'object' || !('attachments' in result)
        || !Array.isArray(result.attachments) || result.attachments.length !== files.length) {
        reject(failure('File upload returned an incomplete result. Please try attaching the files again.',
          'metadata', xhr.status, reference));
        return;
      }
      resolve(result.attachments);
    }));

    signal?.addEventListener('abort', abortUpload, { once: true });
    xhr.send(formData);
  });
}
