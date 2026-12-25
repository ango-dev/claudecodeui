import { useEffect, useRef } from 'react';

import { mountPlaces } from '@/modules/file-places/mountPlaces';
import type { FilePlace } from '@/shared/types';

type FilePlacesProps = {
  /** The place to open first; moving on from there is up to the view, which reports it. */
  initialPlace: FilePlace;
  projectPath: string;
  onPlaceChange: (place: FilePlace) => void;
  onOpenProject: () => void;
};

/**
 * Rendered by the file-tree module's FilesTab for files outside the project:
 * the machine CloudCLI runs on, and SFTP servers. The views below it are plain
 * DOM, brought over from the SFTP plugin; this gives them a place on the page.
 */
export default function FilePlaces({ initialPlace, projectPath, onPlaceChange, onOpenProject }: FilePlacesProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // The mounted views read these when they need them; a new callback must not mount them again.
  const latestRef = useRef({ initialPlace, projectPath, onPlaceChange, onOpenProject });
  const projectListenersRef = useRef(new Set<() => void>());

  useEffect(() => {
    latestRef.current = { initialPlace, projectPath, onPlaceChange, onOpenProject };
  });

  useEffect(() => {
    projectListenersRef.current.forEach((listener) => listener());
  }, [projectPath]);

  useEffect(() => {
    const listeners = projectListenersRef.current;
    return mountPlaces(containerRef.current!, {
      place: latestRef.current.initialPlace,
      onPlaceChange: (place) => latestRef.current.onPlaceChange(place),
      host: {
        get projectPath() { return latestRef.current.projectPath; },
        onProjectChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        openProject: () => latestRef.current.onOpenProject(),
      },
    });
  }, []);

  return <div ref={containerRef} className="h-full overflow-hidden" />;
}
