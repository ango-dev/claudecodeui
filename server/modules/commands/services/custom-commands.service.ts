import path from 'node:path';

import { parseFrontMatter } from '@/shared/frontmatter.js';
import { AppError } from '@/shared/utils.js';

/** The filesystem calls custom-command lookup and expansion need; injected so tests can stand in for disk. */
type CustomCommandFileSystem = Pick<typeof import('node:fs/promises'), 'access' | 'readdir' | 'readFile'>;

type CustomCommandsServiceDependencies = {
  fileSystem: CustomCommandFileSystem;
  /** The home directory whose `.claude/commands` holds the user's own commands. */
  homeDirectory(): string;
};

/** Which folder a custom command came from: the project's `.claude/commands` or the user's. */
type CustomCommandNamespace = 'project' | 'user';

/** A custom command file as the `/list` route reports it. */
type CustomCommandEntry = {
  name: string;
  path: string;
  relativePath: string;
  description: string;
  namespace: CustomCommandNamespace;
  metadata: Record<string, unknown>;
};

/** A custom command's body with its arguments filled in, as `/execute` returns it. */
type ExpandedCustomCommand = {
  content: string;
  metadata: Record<string, unknown>;
  hasFileIncludes: boolean;
  hasBashCommands: boolean;
};

/**
 * Fills a custom command's `$ARGUMENTS` with `argumentsText` and `$1`, `$2`, …
 * with the matching `args` token; a `$N` with no token is left as written.
 * One pass with a replacer function, so the user's text is inserted literally:
 * `$&`/`$$` in it are not replacement patterns, and a `$1` it contains is not
 * substituted again.
 */
function substituteCommandArguments(template: string, argumentsText: string, args: unknown[]): string {
  return template.replace(/\$ARGUMENTS|\$([1-9]\d*)\b/g, (placeholder, position?: string) => {
    if (position === undefined) {
      return argumentsText;
    }
    const value = args[Number(position) - 1];
    return value === undefined ? placeholder : String(value);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The argument text and tokens of a typed custom command, split exactly as
 * the chat composer splits them before it calls `/execute`: everything after
 * the name (line breaks included), trimmed, is `$ARGUMENTS`; its
 * whitespace-separated tokens are `$1`, `$2`, … Null when `message` does not
 * open with `commandName` followed by whitespace or the end.
 */
function splitCommandMessage(message: string, commandName: string): { argumentsText: string; args: string[] } | null {
  const match = message.trimStart().match(new RegExp(`^${escapeRegExp(commandName)}(?=\\s|$)([\\s\\S]*)`));
  if (!match) {
    return null;
  }
  const argumentsText = match[1].trim();
  return { argumentsText, args: argumentsText ? argumentsText.split(/\s+/) : [] };
}

function readErrorCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Builds the custom-command service around a filesystem and home directory.
 *
 * Used by the commands router (its `/list` and `/execute` routes, with the
 * router's injected adapters) and by this module's assembly, which binds it to
 * the real disk for the scheduled-messages dispatcher. One implementation, so
 * a scheduled custom command is looked up and expanded exactly as the
 * composer's own send expands it.
 */
export function createCustomCommandsService(dependencies: CustomCommandsServiceDependencies) {
  const { fileSystem } = dependencies;

  const userCommandsDirectory = (): string => path.join(dependencies.homeDirectory(), '.claude', 'commands');
  const projectCommandsDirectory = (projectPath: string): string => path.join(projectPath, '.claude', 'commands');

  /** Every `.md` command under `directory`, recursively; a missing or unreadable folder has none. */
  async function scanCommandsDirectory(
    directory: string,
    baseDirectory: string,
    namespace: CustomCommandNamespace,
  ): Promise<CustomCommandEntry[]> {
    const commands: CustomCommandEntry[] = [];

    try {
      await fileSystem.access(directory);
      const entries = await fileSystem.readdir(directory, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
          commands.push(...await scanCommandsDirectory(fullPath, baseDirectory, namespace));
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          try {
            const fileContent = await fileSystem.readFile(fullPath, 'utf8');
            const { data: frontmatter, content: commandContent } = parseFrontMatter(fileContent);

            // The name is the path below the commands folder without `.md`,
            // with `/` separators on every platform: `sub/name.md` is `/sub/name`.
            const relativePath = path.relative(baseDirectory, fullPath);
            const commandName = `/${relativePath.replace(/\.md$/, '').replace(/\\/g, '/')}`;

            // The frontmatter description, or else the first line of the body.
            let description = frontmatter.description || '';
            if (!description) {
              const firstLine = commandContent.trim().split('\n')[0];
              description = firstLine.replace(/^#+\s*/, '').trim();
            }

            commands.push({
              name: commandName,
              path: fullPath,
              relativePath,
              description,
              namespace,
              metadata: frontmatter,
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`Error parsing command file ${fullPath}:`, message);
          }
        }
      }
    } catch (error) {
      // A folder that does not exist or cannot be read simply has no commands.
      const code = readErrorCode(error);
      if (code !== 'ENOENT' && code !== 'EACCES') {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Error scanning directory ${directory}:`, message);
      }
    }

    return commands;
  }

  /**
   * The project's commands (when there is a project), then the user's, each
   * in scan order. Callers that sort must sort stably, so a project command
   * keeps winning over a user command of the same name.
   */
  async function listCustomCommands(projectPath: string | null): Promise<CustomCommandEntry[]> {
    const commands: CustomCommandEntry[] = [];
    if (projectPath) {
      const projectDirectory = projectCommandsDirectory(projectPath);
      commands.push(...await scanCommandsDirectory(projectDirectory, projectDirectory, 'project'));
    }
    const userDirectory = userCommandsDirectory();
    commands.push(...await scanCommandsDirectory(userDirectory, userDirectory, 'user'));
    return commands;
  }

  /**
   * Reads the command file at `commandPath` and fills in its arguments.
   * The file must lie inside the user's or the project's `.claude/commands`
   * folder (403 otherwise); a missing file rejects with the filesystem's
   * ENOENT error. Nothing in the body is run: `!` lines and `@file`
   * references stay text, flagged for the caller.
   */
  async function expandCustomCommandFile(input: {
    commandPath: string;
    projectPath: string | null;
    argumentsText: string;
    args: unknown[];
  }): Promise<ExpandedCustomCommand> {
    const resolvedPath = path.resolve(input.commandPath);
    const isInside = (base: string): boolean => {
      const relative = path.relative(path.resolve(base), resolvedPath);
      return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    };
    if (!(isInside(userCommandsDirectory()) || (input.projectPath && isInside(projectCommandsDirectory(input.projectPath))))) {
      throw new AppError('Command must be in .claude/commands directory', {
        code: 'COMMAND_PATH_FORBIDDEN',
        statusCode: 403,
      });
    }

    const fileContent = await fileSystem.readFile(input.commandPath, 'utf8');
    const { data: metadata, content: commandContent } = parseFrontMatter(fileContent);
    const content = substituteCommandArguments(commandContent, input.argumentsText, input.args);

    return {
      content,
      metadata,
      hasFileIncludes: content.includes('@'),
      hasBashCommands: content.includes('!'),
    };
  }

  /**
   * Expands a typed custom command message (`/review src`, say) into the
   * prompt it stands for, now: the command is looked up by name in the
   * project's and the user's command folders (a project command wins, as in
   * the composer's list), its file is read as it is at this moment, and its
   * arguments are split and filled in as the composer does before a send.
   *
   * Rejects with an AppError when the message does not open with the command,
   * or when no such command exists any more, and with the read error when its
   * file cannot be read.
   */
  async function expandCustomCommandMessage(input: {
    projectPath: string | null;
    commandName: string;
    message: string;
  }): Promise<string> {
    const split = splitCommandMessage(input.message, input.commandName);
    if (!split) {
      throw new AppError(`The message does not start with the custom command ${input.commandName}.`, {
        code: 'CUSTOM_COMMAND_MISMATCH',
        statusCode: 400,
      });
    }
    const command = (await listCustomCommands(input.projectPath))
      .find((candidate) => candidate.name === input.commandName);
    if (!command) {
      throw new AppError(`The custom command ${input.commandName} no longer exists.`, {
        code: 'CUSTOM_COMMAND_NOT_FOUND',
        statusCode: 404,
      });
    }
    const expanded = await expandCustomCommandFile({
      commandPath: command.path,
      projectPath: input.projectPath,
      argumentsText: split.argumentsText,
      args: split.args,
    });
    return expanded.content;
  }

  return { listCustomCommands, expandCustomCommandFile, expandCustomCommandMessage };
}
