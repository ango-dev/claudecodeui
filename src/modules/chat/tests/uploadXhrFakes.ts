/**
 * Stand-ins for the browser's XMLHttpRequest, which the chat composer uploads
 * attachments with (fetch cannot report upload progress). jsdom's own would
 * go to the network. Install one per test with
 * `vi.stubGlobal('XMLHttpRequest', ...)`.
 */

const progressEvent = (type: string, loaded: number, total: number) => (
  Object.assign(new Event(type), { loaded, total, lengthComputable: total > 0 })
);

const formDataSize = (body: unknown) => (
  body instanceof FormData
    ? [...body.values()].reduce((sum, value) => sum + (typeof value === 'string' ? value.length : value.size), 0)
    : 0
);

/**
 * Hands the request to whatever `fetch` the test stubbed, and reports its
 * answer back the way the browser does: one upload progress event, then
 * `load`. For the composer tests that fake the server as a `fetch` handler.
 */
export class FetchBackedXhr extends EventTarget {
  readonly upload = new EventTarget();
  status = 0;
  responseText = '';
  private method = 'GET';
  private url = '';
  private readonly requestHeaders: Record<string, string> = {};
  private responseHeaders = new Headers();
  private aborted = false;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.requestHeaders[name] = value;
  }

  getResponseHeader(name: string) {
    return this.responseHeaders.get(name);
  }

  abort() {
    this.aborted = true;
    this.dispatchEvent(new Event('abort'));
  }

  send(body?: Document | XMLHttpRequestBodyInit | null) {
    const total = formDataSize(body);
    void (async () => {
      try {
        const response = await fetch(this.url, { method: this.method, headers: this.requestHeaders, body: body as BodyInit });
        if (this.aborted) return;
        this.upload.dispatchEvent(progressEvent('progress', total, total));
        this.upload.dispatchEvent(progressEvent('load', total, total));
        this.status = response.status;
        this.responseHeaders = response.headers;
        this.responseText = await response.text();
        if (this.aborted) return;
        this.dispatchEvent(new Event('load'));
      } catch {
        if (!this.aborted) this.dispatchEvent(new Event('error'));
      }
    })();
  }
}

/**
 * An upload the test drives by hand: every request it opens is recorded in
 * `ControlledXhr.requests`, and the test reports progress, answers, fails or
 * watches it being aborted.
 */
export class ControlledXhr extends EventTarget {
  static requests: ControlledXhr[] = [];
  readonly upload = new EventTarget();
  status = 0;
  responseText = '';
  method = '';
  url = '';
  body: unknown = null;
  aborted = false;
  readonly requestHeaders: Record<string, string> = {};
  private responseHeaders: Record<string, string> = {};

  constructor() {
    super();
    ControlledXhr.requests.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.requestHeaders[name] = value;
  }

  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }

  send(body?: unknown) {
    this.body = body;
  }

  abort() {
    this.aborted = true;
    this.dispatchEvent(new Event('abort'));
  }

  /** The files the request carries, in order. */
  files() {
    return (this.body as FormData).getAll('files') as File[];
  }

  /** The browser reports `loaded` of `total` request bytes sent. */
  progress(loaded: number, total: number) {
    this.upload.dispatchEvent(progressEvent('progress', loaded, total));
  }

  /** The last byte is out and the server answers with `status` and `body` (JSON-encoded unless a string). */
  respond(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.upload.dispatchEvent(progressEvent('load', 1, 1));
    this.status = status;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.responseHeaders = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
    this.dispatchEvent(new Event('load'));
  }

  /** The connection drops. */
  fail() {
    this.dispatchEvent(new Event('error'));
  }
}
