/** The connected screen: the project and the server side by side, and what is being copied. */

import type { PlaceConflictChoice, PlaceTransfer } from '@/shared/types';
import { showDialog } from '@/modules/file-places/placeDialog';
import { formatSize, h, icon, iconButton } from '@/modules/file-places/dom';
import type { IconName } from '@/modules/file-places/dom';
import { openFile, readDraft } from '@/modules/file-places/fileView';
import type { EditTarget, FileView } from '@/modules/file-places/fileView';
import { RpcError, fetchFile, rpc, saveBlob } from '@/modules/file-places/placesClient';
import type { PlacesHost, Rpc } from '@/modules/file-places/placesClient';
import { Pane, isFolder } from '@/modules/file-places/placePane';
import type { PaneAction, Selected } from '@/modules/file-places/placePane';
import { uploadFiles } from '@/modules/file-places/uploadToPlace';

const POLL_MS = 600;

export type Session = {
  connectionId: string;
  serverId: string;
  name: string;
  path: string;
  /** Set for the machine CloudCLI runs on: one pane, no sign-in, nothing to disconnect. */
  host?: { home: string };
};

export type BrowserOptions = {
  root: HTMLElement;
  host: PlacesHost;
  session: Session;
  /** The session changed: another folder is open. */
  remember: (session: Session) => void;
  toast: (message: string) => void;
  /** Signs in again after the connection was lost. */
  reconnect: () => void;
  leave: () => void;
};

/** A transfer in the list: the file-places process's, or one with this device that the page itself is doing. */
type Shown = PlaceTransfer & { device?: { abort: AbortController; kind: 'upload' | 'download' } };

/** The page's own transfers of one connection, and who shows them. */
type DeviceTransfers = { list: Shown[]; changed: (() => void) | null; ended: ((shown: Shown) => void) | null };

/**
 * By connection, and outside the view: it is taken off the page whenever
 * another CloudCLI tab is shown, while uploads and downloads go on.
 */
const allDeviceTransfers = new Map<string, DeviceTransfers>();
function deviceTransfersOf(connectionId: string): DeviceTransfers {
  let transfers = allDeviceTransfers.get(connectionId);
  if (!transfers) allDeviceTransfers.set(connectionId, transfers = { list: [], changed: null, ended: null });
  return transfers;
}

const isActive = ({ state }: PlaceTransfer): boolean => state === 'waiting' || state === 'scanning' || state === 'running';

export function createBrowser({ root, host, session, remember, toast, reconnect, leave }: BrowserOptions): { element: HTMLElement; destroy: () => void } {
  const { connectionId } = session;
  const project = () => host.projectPath;
  const device = deviceTransfersOf(connectionId);
  let serverTransfers: PlaceTransfer[] = [];
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let isDestroyed = false;
  let isLost = false;

  const lose = () => {
    if (isLost || isDestroyed) return;
    isLost = true;
    if (session.host) {
      // Only CloudCLI was restarted; there is nobody to ask.
      reconnect();
      return;
    }
    element.classList.add('sx-lost');
    notice.hidden = false;
  };
  /** Every call that names the connection, noticing when it is gone. */
  const ask: Rpc = async <T>(path: string, input: Record<string, unknown> = {}): Promise<T> => {
    try {
      return await rpc<T>(path, { connectionId, ...input });
    } catch (error) {
      if (error instanceof RpcError && error.code === 'DISCONNECTED') lose();
      throw error;
    }
  };
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  };

  // ── What the panes can do ──

  /** Asked once for all of them, which it lists. */
  const askConflict = async (names: string[], place: string): Promise<PlaceConflictChoice | null> => {
    const result = await showDialog(root, {
      title: names.length === 1 ? `${names[0]} is already there` : `${names.length} of these are already there`,
      text: [
        `In ${place}${names.length > 1 ? `: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ` and ${names.length - 12} more` : ''}` : ''}`,
        'Folders are merged: Replace overwrites files with the same name, Skip keeps the ones that are there.',
      ],
      actions: [
        { id: 'skip', label: names.length === 1 ? 'Skip' : 'Skip those' },
        { id: 'replace', label: names.length === 1 ? 'Replace' : `Replace all ${names.length}`, look: 'primary' },
      ],
    });
    return result ? result.action as PlaceConflictChoice : null;
  };

  const copy = (from: Pane, to: Pane, direction: PlaceTransfer['direction']) => (selected: Selected[]) => void attempt(async () => {
    if (!project()) throw new Error('Open a project first');
    if (!to.path) throw new Error('The folder to copy into is not open');
    const input = {
      root: project(), direction, destination: to.path, sources: selected.map(({ path }) => path),
    };
    let answer = await ask<{ conflicts?: string[] }>('transfer/start', input);
    if (answer.conflicts) {
      const conflict = await askConflict(answer.conflicts, input.destination);
      if (!conflict) return;
      answer = await ask('transfer/start', { ...input, conflict });
    }
    from.clearSelection();
    void poll();
  });

  const makeFolder = (pane: () => Pane, side: 'project' | 'server') => async () => {
    const target = pane();
    const { path } = target;
    if (!path) return;
    const result = await showDialog(root, {
      title: 'New folder',
      fields: [{ name: 'name', label: 'Name' }],
      actions: [{ id: 'make', label: 'Create', look: 'primary' }],
      submit: async (_action, { name }) => { await ask('mkdir', { side, root: project(), path, name }); },
    });
    if (result) await target.refresh();
  };

  // ── Editing ──

  let editor: FileView | null = null;
  let isOpening = false;
  const edit = (target: EditTarget, draft: ReturnType<typeof readDraft> = null) => void attempt(async () => {
    if (editor || isOpening) return;
    isOpening = true;
    try {
      const opened = await openFile({
        root, ask, serverId: session.serverId, target, draft, toast,
        onSaved: () => void (target.side ? projectPane : serverPane).refresh(),
        onClosed: () => { editor = null; },
      });
      if (isDestroyed) opened.destroy();
      else editor = opened;
    } finally {
      isOpening = false;
    }
  });

  const makeFile = (pane: () => Pane, side: 'project' | 'server') => async () => {
    const target = pane();
    const { path } = target;
    if (!path) return;
    const place = side === 'project' ? { side, root: project() } as const : {};
    let made = '';
    const result = await showDialog(root, {
      title: 'New file',
      fields: [{ name: 'name', label: 'Name', placeholder: '.env' }],
      actions: [{ id: 'make', label: 'Create', look: 'primary' }],
      submit: async (_action, { name }) => { ({ path: made } = await ask<{ path: string }>('create', { ...place, path, name })); },
    });
    if (!result) return;
    void target.refresh();
    edit({ ...place, path: made });
  };

  const rename = async ([entry]: Selected[]) => {
    const result = await showDialog(root, {
      title: `Rename ${entry.name}`,
      fields: [{ name: 'name', label: 'New name', value: entry.name }],
      actions: [{ id: 'rename', label: 'Rename', look: 'primary' }],
      submit: async (_action, { name }) => { if (name !== entry.name) await ask('rename', { path: entry.path, name }); },
    });
    if (result) await serverPane.refresh();
  };

  const remove = async (selected: Selected[]) => {
    const folders = selected.some(({ kind }) => kind === 'dir');
    const result = await showDialog(root, {
      title: selected.length === 1 ? `Delete ${selected[0].name}?` : `Delete ${selected.length} items?`,
      text: [
        h('code', {}, selected.slice(0, 8).map(({ path }) => path).join('\n') + (selected.length > 8 ? `\nand ${selected.length - 8} more` : '')),
        `From ${session.name}${folders ? ', with everything inside' : ''}. This cannot be undone.`,
      ],
      actions: [{ id: 'delete', label: 'Delete', look: 'danger' }],
      submit: async () => { await ask('remove', { paths: selected.map(({ path }) => path) }); },
    });
    if (result) void poll();
  };

  /** Lists a transfer this page is about to do, and runs it. */
  const runOnDevice = (
    kind: 'upload' | 'download', names: string[], bytesTotal: number, work: (shown: Shown, signal: AbortSignal) => Promise<void>,
  ) => {
    const abort = new AbortController();
    const shown: Shown = {
      id: `device-${Math.random().toString(36).slice(2)}`, direction: 'toServer', device: { abort, kind }, state: 'running',
      title: names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`,
      filesTotal: names.length, filesDone: 0, bytesTotal, bytesDone: 0, skipped: 0, errorCount: 0, errors: [],
    };
    device.list.push(shown);
    device.changed?.();
    void work(shown, abort.signal).then(() => { shown.state = shown.errorCount > 0 ? 'failed' : 'done'; }, (error: unknown) => {
      shown.state = abort.signal.aborted ? 'cancelled' : 'failed';
      if (!abort.signal.aborted) addError(shown, shown.title, error);
    }).then(() => {
      device.changed?.();
      device.ended?.(shown);
    });
  };
  const addError = (shown: Shown, path: string, error: unknown) => {
    shown.errorCount += 1;
    shown.errors.push({ path, message: error instanceof Error ? error.message : String(error) });
  };

  const download = (selected: Selected[]) => {
    serverPane.clearSelection();
    runOnDevice('download', selected.map(({ name }) => name), selected.reduce((sum, { size }) => sum + size, 0), async (shown, signal) => {
      let before = 0;
      for (const { name, path, size } of selected) {
        signal.throwIfAborted();
        try {
          const { blob } = await fetchFile(ask, { path }, {
            signal,
            onProgress: (received) => {
              shown.bytesDone = before + received;
              device.changed?.();
            },
          });
          saveBlob(blob, name);
          shown.filesDone += 1;
        } catch (error) {
          signal.throwIfAborted();
          addError(shown, name, error);
        }
        before += size;
      }
    });
  };

  const upload = (files: File[]) => void attempt(async () => {
    const directory = serverPane.path;
    if (files.length === 0 || !directory) return;
    const taken = await ask<string[]>('conflicts', { directory, names: files.map(({ name }) => name) });
    const conflict = taken.length > 0 ? await askConflict(taken, directory) : 'skip';
    if (!conflict) return;
    runOnDevice('upload', files.map(({ name }) => name), files.reduce((sum, { size }) => sum + size, 0), (shown, signal) => {
      let before = 0;
      return uploadFiles({
        connectionId, directory, files, conflict, signal,
        onProgress: (_file, sent) => {
          shown.bytesDone = before + sent;
          device.changed?.();
        },
        onFileDone: (file, outcome) => {
          before += file.size;
          if (outcome === 'done') shown.filesDone += 1;
          else if (outcome === 'skipped') shown.skipped += 1;
          else addError(shown, file.name, outcome.message);
          device.changed?.();
        },
      });
    });
  });

  const picker = h('input', {
    type: 'file', multiple: true, hidden: true, onchange: () => {
      upload([...(picker.files ?? [])]);
      picker.value = '';
    },
  });

  const disconnect = async () => {
    if (!isLost && [...serverTransfers, ...device.list].some(isActive)) {
      const result = await showDialog(root, {
        title: 'Files are still being copied',
        text: ['Disconnecting cancels that. What has been copied so far stays.'],
        actions: [{ id: 'leave', label: 'Disconnect', look: 'danger' }],
      });
      if (!result) return;
    }
    for (const shown of device.list) shown.device?.abort.abort();
    void rpc('disconnect', { connectionId }).catch(() => undefined);
    leave();
  };

  // ── Layout ──

  const projectButton = h('button', {
    type: 'button', class: 'sx-place', hidden: !project(), title: 'Back to the project\'s files', onclick: () => host.openProject(),
  }, 'Project');
  /** Where to go from this machine's files, and the upload button. */
  const hostTools = (home: string) => ({
    places: [
      h('button', { type: 'button', class: 'sx-place', title: 'Connect to a server over SFTP', onclick: leave }, 'Servers'),
      h('button', { type: 'button', class: 'sx-place', title: 'Go to the home folder', onclick: () => void serverPane.open(home) }, 'Home'),
      projectButton,
      h('span', { class: 'sx-divider', 'aria-hidden': 'true' }),
    ],
    main: h('button', { type: 'button', class: 'sx-button sx-primary', title: 'Upload from this device', onclick: () => picker.click() }, icon('upload'), 'Upload'),
  });
  const projectPane: Pane = new Pane({
    title: 'This project',
    icon: 'folder',
    load: (path) => ask('list', { side: 'project', root: project(), path }),
    onOpenFile: ({ path }) => edit({ side: 'project', root: project(), path }),
    tools: [
      iconButton('filePlus', 'New file in the project', () => void makeFile(() => projectPane, 'project')()),
      iconButton('folderPlus', 'New folder in the project', () => void makeFolder(() => projectPane, 'project')()),
    ],
    top: project,
    topLabel: () => project().split('/').filter(Boolean).pop() ?? 'Project',
    actions: [{ icon: 'right', label: 'Copy to server', look: 'primary', run: (selected) => copy(projectPane, serverPane, 'toServer')(selected) }],
  });
  const serverPane: Pane = new Pane({
    title: session.host ? 'Files on this machine' : session.name,
    icon: session.host ? 'computer' : 'server',
    ...(session.host ? hostTools(session.host.home) : {}),
    load: (path) => ask('list', { path }),
    tools: [
      // A button with a word on it when it is this machine.
      ...(session.host ? [] : [iconButton('upload', 'Upload from this device', () => picker.click())]),
      iconButton('filePlus', session.host ? 'New file' : 'New file on the server', () => void makeFile(() => serverPane, 'server')()),
      iconButton('folderPlus', session.host ? 'New folder' : 'New folder on the server', () => void makeFolder(() => serverPane, 'server')()),
    ],
    top: () => '/',
    topLabel: () => '/',
    onOpenFile: ({ path }) => edit({ path }),
    onPath: (path) => remember({ ...session, path }),
    onDrop: (files, folders) => {
      if (folders > 0) toast('Folders cannot be uploaded from this device yet, only the files in them');
      upload(files);
    },
    actions: [
      ...(session.host ? [] : [{
        icon: 'left', label: 'Copy to project', look: 'primary', run: (selected) => copy(serverPane, projectPane, 'toProject')(selected),
      } satisfies PaneAction]),
      { icon: 'download', label: 'Download', fits: (selected) => selected.every((entry) => !isFolder(entry)), run: download },
      { icon: 'pencil', label: 'Rename', fits: (selected) => selected.length === 1, run: (selected) => void rename(selected) },
      { icon: 'trash', label: 'Delete', look: 'danger', run: (selected) => void remove(selected) },
    ],
  });

  const panes = h('div', { class: `sx-panes${session.host ? ' sx-single' : ''}`, 'data-side': 'server' },
    session.host ? null : projectPane.element, serverPane.element);
  const sides = (['project', 'server'] as const).map((side) => h('button', {
    type: 'button', 'aria-pressed': String(side === 'server'), onclick: () => {
      panes.dataset.side = side;
      sides.forEach((button, index) => button.setAttribute('aria-pressed', String((index === 0) === (side === 'project'))));
    },
  }, side === 'project' ? 'Project' : 'Server'));
  const notice = h('div', { class: 'sx-notice', role: 'alert', hidden: true },
    h('p', {}, `The connection to ${session.name} was closed.`),
    h('button', { type: 'button', class: 'sx-button sx-primary', onclick: reconnect }, 'Reconnect'));
  const transferRows = h('div', {});
  const transferPanel = h('section', { class: 'sx-transfers', 'aria-label': 'Transfers', hidden: true },
    h('header', {}, 'Transfers', h('button', {
      type: 'button', onclick: () => {
        device.list = device.list.filter(isActive);
        serverTransfers = serverTransfers.filter(isActive);
        drawTransfers();
        void ask('transfers/clear').catch(() => undefined);
      },
    }, 'Clear finished')), transferRows);
  const element = h('div', { class: 'sx-root-inner', style: 'display:contents' },
    // This machine needs no bar of its own: its pane's says where it is.
    session.host ? null : h('div', { class: 'sx-top' },
      // Not disconnected by it: "Servers" comes back to this.
      iconButton('left', 'Back to the project\'s files', () => host.openProject()),
      h('div', { class: 'sx-where' }, h('span', { class: 'sx-dot' }), h('span', {}, session.name)),
      h('div', { class: 'sx-switch', role: 'group', 'aria-label': 'Side' }, ...sides),
      h('button', { type: 'button', class: 'sx-button', onclick: () => void disconnect() }, 'Disconnect')),
    notice, panes, transferPanel, picker);

  // ── Transfers ──

  const rows = new Map<string, { element: HTMLElement; update: (shown: Shown) => void }>();

  const createRow = (first: Shown) => {
    const name: IconName = first.device?.kind ?? (first.direction === 'delete' ? 'trash' : first.direction === 'toServer' ? 'right' : 'left');
    const state = h('span', { class: 'sx-transfer-state' });
    const fill = h('div', {});
    const bar = h('div', { class: 'sx-bar' }, fill);
    const errors = h('ul', { hidden: true });
    const cancel = iconButton('close', `Cancel ${first.title}`, () => {
      if (first.device) first.device.abort.abort();
      else void attempt(() => ask('transfer/cancel', { id: first.id }));
    });
    const row = h('div', { class: 'sx-transfer' },
      h('div', { class: 'sx-transfer-line' }, icon(name), h('span', { class: 'sx-transfer-title', title: first.title }, first.title), state, cancel), bar, errors);
    return {
      element: row,
      update: (shown: Shown) => {
        state.textContent = describe(shown);
        const part = shown.bytesTotal > 0 ? shown.bytesDone / shown.bytesTotal : shown.filesTotal > 0 ? shown.filesDone / shown.filesTotal : 0;
        fill.style.transform = `scaleX(${Math.min(1, part)})`;
        bar.hidden = !isActive(shown) || shown.direction === 'delete';
        cancel.hidden = !isActive(shown);
        row.classList.toggle('sx-bad', shown.state === 'failed');
        errors.hidden = shown.errors.length === 0;
        if (errors.childElementCount !== shown.errors.length) {
          errors.replaceChildren(...shown.errors.map(({ path, message }) => h('li', {}, `${path}: ${message}`)));
        }
      },
    };
  };

  const drawTransfers = () => {
    const all: Shown[] = [...serverTransfers, ...device.list];
    transferPanel.hidden = all.length === 0;
    const ids = new Set(all.map(({ id }) => id));
    for (const [id, row] of rows) {
      if (!ids.has(id)) {
        row.element.remove();
        rows.delete(id);
      }
    }
    for (const shown of all) {
      let row = rows.get(shown.id);
      if (!row) {
        row = createRow(shown);
        rows.set(shown.id, row);
        transferRows.prepend(row.element);
      }
      row.update(shown);
    }
  };

  const poll = async () => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    try {
      const before = new Set(serverTransfers.filter(isActive).map(({ id }) => id));
      const known = new Set(serverTransfers.map(({ id }) => id));
      serverTransfers = await ask<PlaceTransfer[]>('transfers');
      if (isDestroyed) return;
      drawTransfers();
      const ended = serverTransfers.filter((transfer) => !isActive(transfer) && (before.has(transfer.id) || !known.has(transfer.id)));
      if (ended.some(({ direction }) => direction !== 'toProject')) void serverPane.refresh();
      if (ended.some(({ direction }) => direction === 'toProject') && project()) void projectPane.refresh();
    } catch {
      if (isLost) {
        serverTransfers = serverTransfers.map((transfer) => (isActive(transfer) ? { ...transfer, state: 'failed' } : transfer));
        drawTransfers();
        return;
      }
    }
    if (!isDestroyed && !pollTimer && serverTransfers.some(isActive)) pollTimer = setTimeout(() => void poll(), POLL_MS);
  };

  // ── Start ──

  const openProject = () => {
    if (session.host) return;
    if (project()) void projectPane.open(project());
    else projectPane.say('Open a project to copy files to and from it.');
  };
  let shownProject = project();
  const stopWatching = host.onProjectChange(() => {
    if (project() === shownProject) return;
    shownProject = project();
    projectButton.hidden = !shownProject;
    openProject();
  });
  const onHidden = () => {
    projectPane.redraw();
    serverPane.redraw();
  };
  element.addEventListener('sx-hidden', onHidden);
  device.changed = () => drawTransfers();
  device.ended = (shown) => { if (!isLost && shown.device?.kind === 'upload') void serverPane.refresh(); };
  openProject();
  void serverPane.open(session.path);
  const draft = readDraft(session.serverId);
  if (draft) edit(draft.target, draft);
  void poll();

  return {
    element,
    destroy: () => {
      isDestroyed = true;
      if (pollTimer) clearTimeout(pollTimer);
      stopWatching();
      editor?.destroy();
      device.changed = null;
      device.ended = null;
    },
  };
}

function describe(shown: PlaceTransfer): string {
  if (shown.direction === 'delete') {
    const count = `${shown.filesDone} ${shown.filesDone === 1 ? 'item' : 'items'}`;
    const errors = shown.errorCount > 0 ? `, ${shown.errorCount} could not be` : '';
    return isActive(shown) ? `Deleting, ${count} so far` : `${shown.state === 'cancelled' ? 'Cancelled, ' : ''}${count} deleted${errors}`;
  }
  const files = shown.filesTotal > 1 ? `${shown.filesDone} of ${shown.filesTotal} files, ` : '';
  const skipped = shown.skipped > 0 ? `, ${shown.skipped} skipped` : '';
  switch (shown.state) {
    case 'waiting': return 'Waiting';
    case 'scanning': return 'Looking through the files…';
    case 'running': return `${files}${formatSize(shown.bytesDone)} of ${formatSize(shown.bytesTotal)}`;
    case 'cancelled': return 'Cancelled';
    case 'failed': return `${shown.errorCount === 1 ? '1 error' : `${shown.errorCount} errors`}, ${shown.filesDone} copied${skipped}`;
    default: return shown.filesDone === 1 && !skipped ? `Done, ${formatSize(shown.bytesDone)}` : `Done, ${shown.filesDone} files${skipped}`;
  }
}
