import { createBrowser } from '@/modules/file-places/placeBrowser';
import type { Session } from '@/modules/file-places/placeBrowser';
import { closeDialogs } from '@/modules/file-places/placeDialog';
import { h } from '@/modules/file-places/dom';
import { rpc } from '@/modules/file-places/placesClient';
import type { PlacesHost } from '@/modules/file-places/placesClient';
import { injectStyles } from '@/modules/file-places/placeStyles';
import { createServersView, signIn } from '@/modules/file-places/serversView';
import type { FilePlace } from '@/shared/types';

/** Where each place was left in this browser tab, so that a reload or a look at another tab picks it up again. */
const MACHINE_FOLDER_KEY = 'file-places-machine-folder';
const SERVER_SESSION_KEY = 'file-places-server';
const NARROW_PX = 700;

function readStored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* private mode */ }
}

function readServerSession(): Session | null {
  try {
    const stored = JSON.parse(readStored(SERVER_SESSION_KEY) ?? 'null') as Session | null;
    return typeof stored?.connectionId === 'string' && typeof stored.path === 'string' ? stored : null;
  } catch {
    return null;
  }
}

/**
 * Shows a place's files in `container`: every folder of the machine CloudCLI
 * runs on, or the SFTP servers. Used by FilePlaces, which hears of a move
 * between the two through `onPlaceChange`. Returns what takes it off again.
 */
export function mountPlaces(container: HTMLElement, { place, host, onPlaceChange }: {
  place: FilePlace;
  host: PlacesHost;
  onPlaceChange: (place: FilePlace) => void;
}): () => void {
  injectStyles();
  const root = h('div', { class: 'sx-root' });
  container.replaceChildren(root);
  let destroyView = () => {};
  let isGone = false;
  let isConnecting = false;

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const toast = (message: string) => {
    root.querySelector('.sx-toast')?.remove();
    clearTimeout(toastTimer);
    const element = h('div', { class: 'sx-toast', role: 'status' }, message);
    root.append(element);
    toastTimer = setTimeout(() => element.remove(), 6000);
  };
  const toastError = (error: unknown) => toast(error instanceof Error ? error.message : String(error));

  const show = (element: HTMLElement, destroy = () => {}) => {
    destroyView();
    closeDialogs();
    destroyView = destroy;
    root.replaceChildren(element);
  };

  const connect = async (serverId: string, path?: string) => {
    if (isConnecting) return;
    isConnecting = true;
    toast('Connecting…');
    try {
      const step = await signIn(root, serverId, () => isGone);
      if (isGone) return;
      root.querySelector('.sx-toast')?.remove();
      if (step) showServer({ connectionId: step.connectionId, serverId, name: step.name, path: path ?? step.path });
    } catch (error) {
      toastError(error);
    } finally {
      isConnecting = false;
    }
  };

  const showServers = () => {
    store(SERVER_SESSION_KEY, null);
    onPlaceChange('servers');
    show(createServersView(root, {
      connect: (server) => void connect(server.id),
      openMachine: () => void openMachine(),
      openProject: () => host.openProject(),
    }));
  };

  const showServer = (session: Session) => {
    let current = session;
    const remember = (changed: Session) => {
      current = changed;
      store(SERVER_SESSION_KEY, JSON.stringify(changed));
    };
    remember(session);
    onPlaceChange('servers');
    const { element, destroy } = createBrowser({
      root, host, session, toast, remember, leave: showServers,
      reconnect: () => void connect(session.serverId, current.path),
    });
    show(element, destroy);
  };

  /** Opens where it was left, or in the home folder. The connection is asked for each time: it is new after a restart of CloudCLI. */
  const openMachine = async () => {
    try {
      const { connectionId, name, home, path } = await rpc<{ connectionId: string; name: string; home: string; path: string }>(
        'connect/host', { path: readStored(MACHINE_FOLDER_KEY) },
      );
      if (isGone) return;
      onPlaceChange('machine');
      const { element, destroy } = createBrowser({
        root, host, session: { connectionId, serverId: '', name, path, host: { home } }, toast,
        remember: (changed) => store(MACHINE_FOLDER_KEY, changed.path),
        leave: showServers,
        reconnect: () => void openMachine(),
      });
      show(element, destroy);
    } catch (error) {
      if (isGone) return;
      // The list has a way to try again.
      showServers();
      toastError(error);
    }
  };

  const measure = new ResizeObserver(([entry]) => {
    root.classList.toggle('sx-narrow', entry.contentRect.width < NARROW_PX);
  });
  measure.observe(root);

  const session = place === 'servers' ? readServerSession() : null;
  if (place === 'machine') void openMachine();
  else if (session) showServer(session);
  else showServers();

  return () => {
    isGone = true;
    destroyView();
    closeDialogs();
    measure.disconnect();
    clearTimeout(toastTimer);
    root.remove();
  };
}
