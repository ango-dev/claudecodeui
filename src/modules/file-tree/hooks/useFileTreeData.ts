import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { Project,FileTreeNode } from '@/shared/types';

type UseFileTreeDataResult = {
  files: FileTreeNode[];
  loading: boolean;
  error: string | null;
  refreshFiles: () => void;
};

const DEFAULT_LOAD_ERROR = 'Unable to load the file tree for this project.';

// The API reports refusals such as FILE_TREE_TOO_LARGE as { error: message }.
// Surfacing that message tells the user why the tree is missing and what to do
// about it, instead of leaving them with an unexplained empty tree.
function readResponseErrorMessage(responseBody: string): string | null {
  try {
    const parsedBody = JSON.parse(responseBody) as unknown;
    const message = typeof parsedBody === 'object' && parsedBody !== null && 'error' in parsedBody
      ? (parsedBody as { error: unknown }).error
      : null;
    return typeof message === 'string' && message.trim() ? message : null;
  } catch {
    return null;
  }
}

/** The tree with the folders read since put in their places. */
function withReadDirectories(nodes: FileTreeNode[], read: ReadonlyMap<string, FileTreeNode[]>): FileTreeNode[] {
  if (read.size === 0) return nodes;
  return nodes.map((node) => {
    const contents = node.isUnread ? read.get(node.path) : node.children;
    return contents ? { ...node, isUnread: false, children: withReadDirectories(contents, read) } : node;
  });
}

/** The open folders whose contents are still to be read. */
function findUnreadDirectories(nodes: FileTreeNode[], expandedDirs: ReadonlySet<string>): string[] {
  return nodes.flatMap((node) => {
    if (node.type !== 'directory' || !expandedDirs.has(node.path)) return [];
    return node.isUnread ? [node.path] : findUnreadDirectories(node.children ?? [], expandedDirs);
  });
}

/**
 * The project's files. With `showAll` ignored ones are among them, and what an
 * ignored folder holds is read once it is one of `expandedDirs`. Used by FileTree.
 */
export function useFileTreeData(
  selectedProject: Project | null,
  { showAll, expandedDirs }: { showAll: boolean; expandedDirs: ReadonlySet<string> },
): UseFileTreeDataResult {
  const [files, setFiles] = useState<FileTreeNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // What was read of the folders `files` leaves unread, by path. Emptied with each new `files`, so a refresh reads them again.
  const [readDirectories, setReadDirectories] = useState<ReadonlyMap<string, FileTreeNode[]>>(() => new Map());
  // Being read now; replaced with each new `files`, which tells a late answer that it is out of date.
  const pendingDirectoriesRef = useRef(new Set<string>());
  const abortControllerRef = useRef<AbortController | null>(null);

  const refreshFiles = useCallback(() => {
    setRefreshKey((prev) => prev + 1);
  }, []);

  useEffect(() => {
    // File-tree requests use the DB projectId; the backend resolves it to the
    // project's absolute path through the projects table.
    const projectId = selectedProject?.projectId;

    if (!projectId) {
      setFiles([]);
      setLoading(false);
      setError(null);
      return;
    }

    // Abort previous request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();

    // Track mount state so aborted or late responses do not enqueue stale state updates.
    let isActive = true;

    const fetchFiles = async () => {
      if (isActive) {
        setLoading(true);
        setError(null);
      }
      try {
        const response = await (showAll ? api.getAllFiles : api.getFiles)(projectId, { signal: abortControllerRef.current!.signal });

        if (!response.ok) {
          const errorText = await response.text();
          console.error('File fetch failed:', response.status, errorText);
          if (isActive) {
            setFiles([]);
            setError(readResponseErrorMessage(errorText) ?? DEFAULT_LOAD_ERROR);
          }
          return;
        }

        const data = (await response.json()) as FileTreeNode[];
        if (isActive) {
          pendingDirectoriesRef.current = new Set();
          setReadDirectories(new Map());
          setFiles(data);
        }
      } catch (error) {
        if ((error as { name?: string }).name === 'AbortError') {
          return;
        }

        console.error('Error fetching files:', error);
        if (isActive) {
          setFiles([]);
          setError(DEFAULT_LOAD_ERROR);
        }
      } finally {
        if (isActive) {
          setLoading(false);
        }
      }
    };

    void fetchFiles();

    return () => {
      isActive = false;
      abortControllerRef.current?.abort();
    };
  }, [selectedProject?.projectId, refreshKey, showAll]);

  const allFiles = useMemo(() => withReadDirectories(files, readDirectories), [files, readDirectories]);

  const projectId = selectedProject?.projectId;
  useEffect(() => {
    if (!projectId || !showAll) return;
    const pending = pendingDirectoriesRef.current;
    for (const directoryPath of findUnreadDirectories(allFiles, expandedDirs)) {
      if (pending.has(directoryPath)) continue;
      pending.add(directoryPath);
      void (async () => {
        let contents: FileTreeNode[] = [];
        try {
          const response = await api.getDirectoryFiles(projectId, directoryPath);
          if (response.ok) contents = (await response.json()) as FileTreeNode[];
          else console.error('Folder could not be read:', response.status, await response.text());
        } catch (error) {
          console.error('Folder could not be read:', error);
        }
        // An unreadable one shows as empty until the tree is refreshed.
        if (pendingDirectoriesRef.current === pending) {
          setReadDirectories((current) => new Map(current).set(directoryPath, contents));
        }
      })();
    }
  }, [allFiles, expandedDirs, projectId, showAll]);

  return {
    files: allFiles,
    loading,
    error,
    refreshFiles,
  };
}
