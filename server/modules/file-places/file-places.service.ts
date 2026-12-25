import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startPluginServer } from '@/modules/plugins/index.js';

/** Its name among the plugin processes; the page's upload socket (`/plugin-ws/<name>`) reaches it by this too. */
const PROCESS_NAME = 'cloudcli-files';
const PROCESS_DIRECTORY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'process');
/** TypeScript when CloudCLI itself runs from its sources (`npm run dev`). */
const isFromSource = import.meta.url.endsWith('.ts');

/**
 * The port of the process that lists, copies and edits files outside the
 * project, here or over SFTP. It starts with the first use and ends with
 * CloudCLI. A process of its own, so that neither a large copy nor a server
 * misbehaving can slow down or end the chats running in this one. Used by the
 * file-places routes.
 */
export function startFilePlacesProcess(): Promise<number> {
  return startPluginServer(
    PROCESS_NAME,
    PROCESS_DIRECTORY,
    isFromSource ? 'main.ts' : 'main.js',
    isFromSource ? ['--import', 'tsx'] : [],
  );
}
