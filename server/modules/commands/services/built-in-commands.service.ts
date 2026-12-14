/** One command this app runs itself rather than sending to the agent. */
type BuiltInCommand = {
  name: string;
  description: string;
  namespace: 'builtin';
  metadata: { type: 'builtin' };
};

/**
 * The commands this app runs itself (`/help`, `/clear`, …): they show or
 * change something in the app and never reach the agent as a turn.
 *
 * Used by the commands router, which lists them, documents them in `/help`
 * and hides Claude Code commands of the same names.
 */
export const BUILT_IN_COMMANDS: readonly BuiltInCommand[] = [
  {
    name: '/help',
    description: 'Show help documentation for Claude Code',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/models',
    description: 'View available models for the current provider',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/clear',
    description: "Clear this session's context and keep its history",
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/cost',
    description: 'Display token usage information',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/memory',
    description: 'Open CLAUDE.md memory file for editing',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/config',
    description: 'Open settings and configuration',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/status',
    description: 'Show system status and version information',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
];

/**
 * Whether `name` (`/clear`, say) is one of the app's built-in commands.
 *
 * Used by the scheduled-messages module, through this module's barrel, to
 * refuse scheduling one: a scheduled message is sent to the agent as a turn,
 * and a built-in only means something run by the app in an open chat.
 */
export function isBuiltInCommandName(name: string): boolean {
  return BUILT_IN_COMMANDS.some((command) => command.name === name);
}
