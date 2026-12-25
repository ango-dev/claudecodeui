import assert from 'node:assert/strict';

import { Suspense } from 'react';
import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { DirectoryRevealRequest, Project } from '@/shared/types';

/**
 * The Files tab shows ignored files too, reading what their folders hold when
 * they are opened, and leads to the places outside the project. The setting
 * takes all of that away again.
 */

const ROOT = '/work/site';
const harness = vi.hoisted(() => ({
  showAllFiles: true,
  getFiles: vi.fn(),
  getAllFiles: vi.fn(),
  getDirectoryFiles: vi.fn(),
  openProject: () => {},
}));
const answer = (data: unknown) => async () => ({ ok: true, json: async () => data, text: async () => '' });
const directory = (path: string, more = {}) => ({ type: 'directory', name: path.split('/').pop(), path, ...more });
const file = (path: string, more = {}) => ({ type: 'file', name: path.split('/').pop(), path, ...more });

vi.mock('@/shared/api', () => ({
  api: {
    getFiles: harness.getFiles, getAllFiles: harness.getAllFiles, getDirectoryFiles: harness.getDirectoryFiles,
    fileUploadLimits: async () => ({ ok: false }),
  },
}));
vi.mock('@/shared/context/UiPreferencesContext', () => ({ useUiPreferences: () => ({ showAllFiles: harness.showAllFiles }) }));
vi.mock('@/modules/file-places', () => ({
  FilePlaces: ({ initialPlace, onOpenProject }: { initialPlace: string; onOpenProject: () => void }) => {
    harness.openProject = onOpenProject;
    return <p>place: {initialPlace}</p>;
  },
}));

const { FilesTab: BareFilesTab } = await import('@/modules/file-tree');
/** As the workspace mounts it: the other places are loaded when first opened. */
const FilesTab = (props: ComponentProps<typeof BareFilesTab>) => <Suspense fallback={null}><BareFilesTab {...props} /></Suspense>;
const project: Project = { projectId: 'p1', displayName: 'site', fullPath: ROOT, path: ROOT };

beforeEach(() => {
  sessionStorage.clear();
  harness.showAllFiles = true;
  harness.getFiles.mockReset().mockImplementation(answer([file(`${ROOT}/index.ts`)]));
  harness.getAllFiles.mockReset().mockImplementation(answer([
    directory(`${ROOT}/dist`, { isIgnored: true, isUnread: true }), file(`${ROOT}/.env`, { isIgnored: true }), file(`${ROOT}/index.ts`),
  ]));
  harness.getDirectoryFiles.mockReset().mockImplementation(async (_id: string, path: string) => (
    (await answer(path.endsWith('/dist')
      ? [directory(`${ROOT}/dist/js`, { isIgnored: true, isUnread: true })]
      : [file(`${ROOT}/dist/js/app.js`, { isIgnored: true })])())
  ));
});

const choosePlace = async (name: RegExp) => {
  fireEvent.click(await screen.findByRole('button', { name: 'Choose where to look for files' }));
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};

test('ignored files are listed, and a folder is read once, when it is opened', async () => {
  render(<FilesTab selectedProject={project} />);
  await screen.findByText('.env');
  assert.equal(harness.getDirectoryFiles.mock.calls.length, 0);
  fireEvent.click(screen.getByText('dist'));
  fireEvent.click(await screen.findByText('js'));
  await screen.findByText('app.js');
  fireEvent.click(screen.getByText('dist'));
  fireEvent.click(screen.getByText('dist'));
  await screen.findByText('app.js');
  assert.deepEqual(harness.getDirectoryFiles.mock.calls.map(([, path]) => path), [`${ROOT}/dist`, `${ROOT}/dist/js`]);
});

test('a refresh reads the open folders again', async () => {
  render(<FilesTab selectedProject={project} />);
  fireEvent.click(await screen.findByText('dist'));
  await screen.findByText('js');
  harness.getDirectoryFiles.mockImplementation(answer([file(`${ROOT}/dist/new.js`)]));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('new.js');
  assert.ok(!screen.queryByText('js'));
});

test('a folder that cannot be read ends as an empty one, not in a loop', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  harness.getDirectoryFiles.mockRejectedValue(new Error('offline'));
  render(<FilesTab selectedProject={project} />);
  fireEvent.click(await screen.findByText('dist'));
  await waitFor(() => assert.ok(!screen.queryByText('Loading...')));
  assert.equal(harness.getDirectoryFiles.mock.calls.length, 1);
  vi.restoreAllMocks();
});

test('the other places are a menu away, and are kept until the project is asked for', async () => {
  const { unmount } = render(<FilesTab selectedProject={project} />);
  await choosePlace(/^This machine/);
  await screen.findByText('place: machine');
  unmount();
  render(<FilesTab selectedProject={project} />);
  await screen.findByText('place: machine');
  act(() => harness.openProject());
  await screen.findByText('index.ts');
});

test('a folder named in the chat leads back to the project, once', async () => {
  const request: DirectoryRevealRequest = { path: 'dist/' };
  sessionStorage.setItem('files-tab-place', 'servers');
  const { unmount } = render(<FilesTab selectedProject={project} revealDirectory={request} />);
  await screen.findByText('js');
  await choosePlace(/^Servers/);
  await screen.findByText('place: servers');
  unmount();
  // The workspace still holds the request it has already shown.
  const { rerender } = render(<FilesTab selectedProject={project} revealDirectory={request} />);
  await screen.findByText('place: servers');
  rerender(<FilesTab selectedProject={project} revealDirectory={{ path: 'dist/' }} />);
  await screen.findByText('index.ts');
});

test('turned off, it is the project\'s own files and nothing else', async () => {
  harness.showAllFiles = false;
  sessionStorage.setItem('files-tab-place', 'machine');
  render(<FilesTab selectedProject={project} />);
  await screen.findByText('index.ts');
  assert.equal(harness.getAllFiles.mock.calls.length, 0);
  assert.ok(!screen.queryByRole('button', { name: 'Choose where to look for files' }));
});
