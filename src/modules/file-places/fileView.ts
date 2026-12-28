/**
 * Opens a file over the panes, the way CloudCLI's Files tab does: text in an
 * editor, pictures, PDFs, sound and video as what they are, and anything else
 * with a button to download it.
 */

import { showDialog } from '@/modules/file-places/placeDialog';
import { h, icon, iconButton } from '@/modules/file-places/dom';
import type { IconName } from '@/modules/file-places/dom';
import type { Editor } from '@/modules/file-places/placeEditor';
import { RpcError, TooLargeError, fetchFile, saveBlob } from '@/modules/file-places/placesClient';
import type { Rpc } from '@/modules/file-places/placesClient';
import { attachImageZoom } from '@/shared/ui';
import { isDarkPage, readEditorPreferences, watchAppearance } from '@/modules/file-places/editorPreferences';

/** Which file, as the file-places process is asked for it. */
export type EditTarget = { path: string; side?: 'project'; root?: string };

type Opened = { text: string; hash: string };

/**
 * Unsaved text of this browser tab. The view is taken off the page
 * whenever another CloudCLI tab is shown, and an iPad reloads pages it has put
 * aside; neither may cost the user what they typed.
 */
type Draft = { serverId: string; target: EditTarget; text: string; hash: string };
const DRAFT_KEY = 'file-places-draft';

export function readDraft(serverId: string): Draft | null {
  try {
    const draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? 'null') as Draft | null;
    return draft && draft.serverId === serverId && typeof draft.text === 'string' ? draft : null;
  } catch {
    return null;
  }
}

function writeDraft(draft: Draft | null): void {
  try {
    if (draft) sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch { /* full, or private mode: the text is still in the editor */ }
}

/** What the browser shows by itself, and what each is served to it as: never what the file claims. */
const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon',
  bmp: 'image/bmp', avif: 'image/avif', apng: 'image/apng', pdf: 'application/pdf',
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', m4v: 'video/x-m4v',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/opus', oga: 'audio/ogg',
  ogg: 'audio/ogg', weba: 'audio/webm',
};
/** Shown from the page's memory, so there is an end to it. */
const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
const SAVED_MS = 2000;

const extensionOf = (name: string): string => name.split('.').pop()?.toLowerCase() ?? '';
const saveKeys = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Refused on a page without HTTPS; the old way still works there.
    const field = h('textarea', { value: text, style: 'position:fixed;opacity:0' });
    document.body.append(field);
    field.select();
    const isCopied = document.execCommand('copy');
    field.remove();
    return isCopied;
  }
}

export type FileView = { destroy(): void };

export type FileViewOptions = {
  root: HTMLElement;
  ask: Rpc;
  serverId: string;
  target: EditTarget;
  draft: Draft | null;
  onSaved: () => void;
  onClosed: () => void;
  toast: (message: string) => void;
};

/** The bar and body every kind of file is shown in. */
function createFrame({ root, target }: FileViewOptions, label: string, tools: (HTMLElement | null)[], requestClose: () => void) {
  const name = target.path.split('/').pop() ?? target.path;
  const mark = h('span', { class: 'sx-unsaved', role: 'img', title: 'Unsaved changes', 'aria-label': 'Unsaved changes', hidden: true });
  const setLook = (button: HTMLElement, look: IconName, title: string) => {
    button.replaceChildren(icon(look));
    button.title = title;
    button.setAttribute('aria-label', title);
  };
  const copyButton = h('button', {
    type: 'button', class: 'sx-copy', onclick: async () => {
      if (!await copyText(target.path)) return;
      setLook(copyButton, 'check', 'File path copied');
      setTimeout(() => setLook(copyButton, 'copy', 'Copy file path'), SAVED_MS);
    },
  });
  setLook(copyButton, 'copy', 'Copy file path');
  const fullButton = h('button', {
    type: 'button', class: 'sx-icon', onclick: () => setLook(fullButton, element.classList.toggle('sx-full') ? 'shrink' : 'expand',
      element.classList.contains('sx-full') ? 'Exit fullscreen' : 'Fullscreen'),
  });
  setLook(fullButton, 'expand', 'Fullscreen');
  const body = h('div', { class: 'sx-edit-body' });
  const element = h('section', { class: 'sx-edit', 'aria-label': `${label} ${name}` },
    h('header', { class: 'sx-edit-head' },
      h('div', { class: 'sx-edit-file' },
        h('div', {}, h('h3', {}, name), mark),
        h('div', {}, h('p', { title: target.path }, target.path), copyButton)),
      h('div', { class: 'sx-tools' }, ...tools, fullButton, iconButton('close', 'Close', requestClose))),
    body);
  const onKey = (event: KeyboardEvent) => {
    // Something nearer takes it: a dialog, a menu, the editor's own search.
    if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[role="dialog"], [role="menu"]')) return;
    event.preventDefault();
    requestClose();
  };
  document.addEventListener('keydown', onKey);
  root.append(element);
  return {
    name, element, body, setLook,
    markUnsaved: (isUnsaved: boolean) => { mark.hidden = !isUnsaved; },
    remove: () => {
      document.removeEventListener('keydown', onKey);
      element.remove();
    },
  };
}

export async function openFile(options: FileViewOptions): Promise<FileView> {
  const { target, draft, ask } = options;
  if (draft) return openText(options, { text: draft.text, hash: draft.hash });
  const type = MEDIA_TYPES[extensionOf(target.path)];
  if (type) return openMedia(options, type);
  try {
    return await openText(options, await ask<Opened>('read', { ...target }));
  } catch (error) {
    if (!(error instanceof RpcError) || (error.code !== 'BINARY' && error.code !== 'TOO_LARGE')) throw error;
    return openOther(options, error.message);
  }
}

// ── What is not text ──────────────────────────────────────────────────────────

/** Downloads the file, saying so in the button. */
function downloadButton({ ask, target, toast }: FileViewOptions, make: (onclick: () => void) => HTMLButtonElement): HTMLButtonElement {
  const button = make(async () => {
    button.disabled = true;
    try {
      const { blob, name } = await fetchFile(ask, { ...target }, { signal: new AbortController().signal });
      saveBlob(blob, name);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function openOther(options: FileViewOptions, reason: string): FileView {
  const close = () => {
    frame.remove();
    options.onClosed();
  };
  const frame = createFrame(options, 'About', [downloadButton(options, (onclick) => iconButton('download', 'Download file', onclick))], close);
  frame.body.append(h('div', { class: 'sx-other' },
    h('span', {}, icon('filePlus')),
    h('h3', {}, 'No preview'),
    h('p', {}, `${reason} You can download it to this device.`),
    h('div', { class: 'sx-actions' },
      downloadButton(options, (onclick) => h('button', { type: 'button', class: 'sx-button sx-primary', onclick }, icon('download'), 'Download original file')),
      h('button', { type: 'button', class: 'sx-button', onclick: close }, 'Close'))));
  return { destroy: () => frame.remove() };
}

async function openMedia(options: FileViewOptions, type: string): Promise<FileView> {
  const abort = new AbortController();
  let url = '';
  let zoom: ReturnType<typeof attachImageZoom> | null = null;
  const destroy = () => {
    abort.abort();
    zoom?.destroy();
    if (url) URL.revokeObjectURL(url);
    frame.remove();
  };
  const openTab = iconButton('external', 'Open in new tab', () => { window.open(url, '_blank', 'noopener'); }, { hidden: true });
  const zoomTools = type.startsWith('image/')
    ? [
      iconButton('zoomOut', 'Zoom out', () => zoom?.zoomOut()),
      h('button', { type: 'button', class: 'sx-place sx-zoom', title: 'Show the whole picture', onclick: () => zoom?.reset() }, '100%'),
      iconButton('zoomIn', 'Zoom in', () => zoom?.zoomIn()),
    ]
    : [];
  const frame = createFrame(options, 'Showing', [
    ...zoomTools, openTab, downloadButton(options, (onclick) => iconButton('download', 'Download file', onclick)),
  ], () => {
    destroy();
    options.onClosed();
  });
  frame.body.classList.add('sx-media');
  frame.body.append(h('p', {}, 'Loading preview…'));
  void (async () => {
    const { blob } = await fetchFile(options.ask, { ...options.target }, { signal: abort.signal, type, limit: MAX_MEDIA_BYTES });
    // A frame shows whatever it is given, with this page's rights if it were HTML.
    if (type === 'application/pdf' && !(await blob.slice(0, 1024).text()).includes('%PDF-')) throw new Error('This is not a PDF, whatever its name says');
    if (abort.signal.aborted) return;
    url = URL.createObjectURL(blob);
    const failed = () => frame.body.replaceChildren(h('p', { role: 'alert' }, 'Unable to display this file.'));
    const shown = type.startsWith('image/') ? h('img', { src: url, alt: frame.name, onerror: failed })
      : type.startsWith('video/') ? h('video', { src: url, controls: true, playsInline: true, onerror: failed })
        : type.startsWith('audio/') ? h('audio', { src: url, controls: true, onerror: failed })
          : h('iframe', { src: url, title: frame.name });
    // An SVG is safe as a picture; in a tab of its own its scripts would run as CloudCLI's.
    openTab.hidden = type === 'image/svg+xml';
    frame.body.replaceChildren(...(type.startsWith('audio/') ? [h('p', {}, frame.name)] : []), shown);
    if (shown instanceof HTMLImageElement) {
      zoom = attachImageZoom(frame.body, shown, (scale) => { zoomTools[1].textContent = `${Math.round(scale * 100)}%`; });
    }
  })().catch((error: unknown) => {
    if (abort.signal.aborted) return;
    const reason = error instanceof TooLargeError ? 'It is too large to show here; download it instead.' : error instanceof Error ? error.message : String(error);
    frame.body.replaceChildren(h('p', { role: 'alert' }, reason));
  });
  return { destroy };
}

/** Runs a page's HTML in a tab of its own, sandboxed so that it is a stranger to CloudCLI. */
function previewHtml(name: string, text: string): void {
  const page = window.open('', '_blank');
  if (!page) return;
  page.opener = null;
  page.document.title = name;
  page.document.body.style.margin = '0';
  const frame = page.document.createElement('iframe');
  frame.title = name;
  frame.setAttribute('sandbox', 'allow-forms allow-modals allow-popups allow-scripts');
  frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff';
  frame.srcdoc = text;
  page.document.body.append(frame);
}

// ── Text ──────────────────────────────────────────────────────────────────────

async function openText(options: FileViewOptions, opened: Opened): Promise<FileView> {
  const { root, ask, serverId, target, draft, onSaved, onClosed, toast } = options;
  const { createEditor, renderMarkdown } = await import('@/modules/file-places/placeEditor');

  let { hash } = opened;
  let isDirty = draft !== null;
  let isSaving = false;
  let isPreview = false;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  const keepDraft = () => {
    clearTimeout(draftTimer);
    writeDraft(isDirty ? { serverId, target, text: editor.text(), hash } : null);
  };

  const saveButton = iconButton('save', 'Save', () => void save());
  const show = (isSaved = false) => {
    clearTimeout(savedTimer);
    frame.markUnsaved(isDirty);
    saveButton.disabled = isSaving;
    saveButton.classList.toggle('sx-saved', isSaved);
    frame.setLook(saveButton, isSaved ? 'check' : 'save', isSaving ? 'Saving…' : isSaved ? 'Saved!' : 'Save');
    if (isSaved) savedTimer = setTimeout(() => show(), SAVED_MS);
  };

  const save = async (overwrite = false): Promise<boolean> => {
    if (isSaving) return false;
    if (!isDirty && !overwrite) {
      show(true);
      return true;
    }
    const text = editor.text();
    isSaving = true;
    show();
    try {
      ({ hash } = await ask<{ hash: string }>('write', { ...target, text, hash: overwrite ? null : hash }));
      // Typed while it was being saved: that part is still unsaved.
      isDirty = editor.text() !== text;
      keepDraft();
      isSaving = false;
      show(!isDirty);
      stopComparing();
      onSaved();
      return !isDirty;
    } catch (error) {
      isSaving = false;
      show();
      if (error instanceof RpcError && error.code === 'CHANGED') return resolveChange();
      toast(`Not saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  /** Someone else, an agent perhaps, wrote the file while it was open here. */
  const resolveChange = async (): Promise<boolean> => {
    const theirs = await ask<Opened>('read', { ...target }).catch(() => null);
    const result = await showDialog(root, {
      title: `${name} has changed`,
      text: [theirs
        ? 'Something else has changed it since you opened it. You can look at the differences first, or put your version in its place.'
        : 'It was moved, deleted or replaced by something else since you opened it. Saving puts your version in its place.'],
      actions: [
        { id: 'overwrite', label: 'Save mine anyway', look: 'danger' },
        ...(theirs ? [{ id: 'compare', label: 'Compare', look: 'primary' as const }] : []),
      ],
    });
    if (result?.action === 'overwrite') return save(true);
    if (result?.action === 'compare' && theirs) {
      setPreview(false);
      editor.compareWith(theirs.text);
      comparing.hidden = false;
      // What is saved from here on was decided with that version in view.
      hash = theirs.hash;
    }
    return false;
  };
  const stopComparing = () => {
    if (comparing.hidden) return;
    comparing.hidden = true;
    editor.compareWith(null);
  };

  const close = async () => {
    if (isDirty) {
      const result = await showDialog(root, {
        title: `Save ${name}?`,
        text: ['You have changes that are not saved.'],
        actions: [{ id: 'discard', label: 'Discard', look: 'danger' }, { id: 'save', label: 'Save', look: 'primary' }],
      });
      if (!result || (result.action === 'save' && !await save())) return;
    }
    isDirty = false;
    keepDraft();
    destroy();
    onClosed();
  };

  const setPreview = (on: boolean) => {
    if (on === isPreview) return;
    isPreview = on;
    // Made from Markdown by renderMarkdown, which lets no HTML of the file through.
    if (on) preview.innerHTML = renderMarkdown(editor.text());
    preview.hidden = !on;
    surface.hidden = on;
    frame.setLook(previewButton, on ? 'code' : 'eye', on ? 'Edit markdown' : 'Preview markdown');
    previewButton.setAttribute('aria-pressed', String(on));
  };
  const previewButton = iconButton('eye', 'Preview markdown', () => setPreview(!isPreview));

  const extension = extensionOf(target.path);
  const frame = createFrame(options, 'Editing', [
    extension === 'md' || extension === 'markdown' ? previewButton : null,
    extension === 'html' || extension === 'htm' ? iconButton('eye', 'Open HTML preview in new tab', () => previewHtml(name, editor.text())) : null,
    iconButton('search', 'Find', () => {
      setPreview(false);
      editor.find();
    }),
    iconButton('download', 'Download file', () => saveBlob(new Blob([editor.text()], { type: 'text/plain' }), name)),
    saveButton,
  ], () => void close());
  const { name } = frame;

  const comparing = h('div', { class: 'sx-comparing', hidden: true },
    h('span', {}, 'Your version, with what differs from the file as it is now.'),
    h('button', { type: 'button', class: 'sx-button', onclick: () => stopComparing() }, 'Done comparing'));
  const surface = h('div', { class: 'sx-surface' });
  const preview = h('article', { class: 'sx-markdown', hidden: true });
  const [lines, characters] = [h('span', {}), h('span', {})];
  const count = () => {
    const text = editor.text();
    lines.textContent = `Lines: ${text.split('\n').length}`;
    characters.textContent = `Characters: ${text.length}`;
  };
  frame.body.append(comparing, surface, preview);
  frame.element.append(h('footer', { class: 'sx-edit-foot' }, lines, characters, h('span', {}, `Press ${saveKeys} to save • Esc to close`)));

  const look = () => ({ ...readEditorPreferences(), isDark: isDarkPage() });
  let countTimer: ReturnType<typeof setTimeout> | undefined;
  const editor: Editor = createEditor({
    parent: surface, name, text: opened.text, look: look(),
    onChange: () => {
      if (!isDirty) {
        isDirty = true;
        show();
      }
      clearTimeout(countTimer);
      countTimer = setTimeout(count, 150);
      clearTimeout(draftTimer);
      draftTimer = setTimeout(keepDraft, 400);
    },
  });
  const stopWatching = watchAppearance(() => editor.setLook(look()));
  const onKey = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (!document.querySelector('[role="dialog"]')) void save();
  };
  document.addEventListener('keydown', onKey);
  const destroy = () => {
    if (isDirty) keepDraft();
    for (const timer of [draftTimer, savedTimer, countTimer]) clearTimeout(timer);
    window.removeEventListener('pagehide', keepDraft);
    document.removeEventListener('keydown', onKey);
    stopWatching();
    editor.destroy();
    frame.remove();
  };
  window.addEventListener('pagehide', keepDraft);
  show();
  count();
  if (!matchMedia('(pointer: coarse)').matches) editor.focus();
  if (draft) toast('Your unsaved changes are back');
  return { destroy };
}
