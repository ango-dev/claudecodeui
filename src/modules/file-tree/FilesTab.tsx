import { lazy, useCallback, useEffect, useState } from 'react';
import type { ComponentProps } from 'react';

import FileTree from '@/modules/file-tree/FileTree';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import type { DirectoryRevealRequest, FilePlace } from '@/shared/types';

// Loaded when one is first opened; the workspace's LazyPanel covers the wait.
const FilePlaces = lazy(() => import('@/modules/file-places').then((module) => ({ default: module.FilePlaces })));

/** Which place this browser tab was looking at; none stands for the project. */
const PLACE_KEY = 'files-tab-place';

function readPlace(): FilePlace | null {
  try {
    const stored = sessionStorage.getItem(PLACE_KEY);
    return stored === 'machine' || stored === 'servers' ? stored : null;
  } catch {
    return null;
  }
}

/** Requests that have been answered: the workspace still holds the last one when the tab is opened again. */
const shownReveals = new WeakSet<DirectoryRevealRequest>();

type FilesTabProps = Pick<ComponentProps<typeof FileTree>, 'selectedProject' | 'onFileOpen' | 'revealDirectory'>;

/**
 * Exported through the file-tree barrel; the project-workspace module renders
 * it as the Files tab. The project's tree, and unless "Show all files" is off,
 * the other places files can be in.
 */
export default function FilesTab({ selectedProject, onFileOpen, revealDirectory }: FilesTabProps) {
  const { showAllFiles } = useUiPreferences();
  // A folder named in the chat is one of the project's: a new request leaves the other places.
  const [place, setPlace] = useState(() => (revealDirectory && !shownReveals.has(revealDirectory) ? null : readPlace()));
  const [seenReveal, setSeenReveal] = useState(revealDirectory);
  if (revealDirectory !== seenReveal) {
    setSeenReveal(revealDirectory);
    if (revealDirectory) setPlace(null);
  }
  useEffect(() => {
    if (revealDirectory) shownReveals.add(revealDirectory);
  }, [revealDirectory]);

  useEffect(() => {
    try {
      if (place) sessionStorage.setItem(PLACE_KEY, place);
      else sessionStorage.removeItem(PLACE_KEY);
    } catch { /* private mode: it opens on the project next time */ }
  }, [place]);
  const openProject = useCallback(() => setPlace(null), []);

  if (place && showAllFiles) {
    return (
      <FilePlaces
        initialPlace={place}
        projectPath={selectedProject?.fullPath || selectedProject?.path || ''}
        onPlaceChange={setPlace}
        onOpenProject={openProject}
      />
    );
  }
  return (
    <FileTree
      selectedProject={selectedProject}
      onFileOpen={onFileOpen}
      revealDirectory={revealDirectory}
      showAll={showAllFiles}
      onOpenPlace={showAllFiles ? setPlace : undefined}
    />
  );
}
