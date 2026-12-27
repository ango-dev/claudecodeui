import {
  Bell,
  Bot,
  GitBranch,
  Info,
  KeyRound,
  ListChecks,
  MonitorPlay,
  Palette,
  Plug,
} from 'lucide-react';
import type { ComponentType } from 'react';

import type { AgentMcpCapabilities, FileStatusCode, LLMProvider, McpProvider, SettingsMainTab } from '@/shared/types';
import type { UserPreferenceKey } from '@/shared/userSettings';

/** The four buckets the git changes view sorts working-tree files into. */
type GitStatusFileGroup = 'modified' | 'added' | 'deleted' | 'untracked';

//----------------- BRANDING ------------

/**
 * Font stack used to render the CloudCLI wordmark consistently wherever the brand name
 * appears as text. Apply it inline so the wordmark does not inherit a themed font.
 */
export const CLOUDCLI_WORDMARK_FONT_FAMILY =
  '"Source Serif 4", Georgia, Cambria, "Times New Roman", serif';

// ---------------------------

//----------------- APPLICATION VERSION ------------

/**
 * Version of the installed package, baked into the client bundle at build time.
 * Compare it with the version reported by `/health` to detect a package that was
 * updated without restarting the server. Empty outside a Vite build (for example
 * under the `tsx` test runner), where no build-time value is injected.
 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';

// ---------------------------

//----------------- SETTINGS NAVIGATION ------------

/** Shape of one entry in `SETTINGS_MAIN_TABS`; only that constant needs it. */
type SettingsMainTabMeta = {
  id: SettingsMainTab;
  label: string;
  keywords: string;
  icon: ComponentType<{ className?: string }>;
};

/**
 * The ordered list of top-level settings tabs. The settings sidebar renders it directly and
 * the command palette turns each entry into an "open settings" command, so both stay in sync.
 */
export const SETTINGS_MAIN_TABS: SettingsMainTabMeta[] = [
  { id: 'agents', label: 'Agents', keywords: 'agents subagents claude code', icon: Bot },
  { id: 'appearance', label: 'Appearance', keywords: 'appearance theme dark light language', icon: Palette },
  { id: 'git', label: 'Git', keywords: 'git github commits', icon: GitBranch },
  { id: 'api', label: 'API Tokens', keywords: 'api tokens auth keys', icon: KeyRound },
  { id: 'tasks', label: 'Tasks', keywords: 'tasks taskmaster', icon: ListChecks },
  { id: 'browser', label: 'Browser', keywords: 'browser playwright chromium automation', icon: MonitorPlay },
  { id: 'notifications', label: 'Notifications', keywords: 'notifications alerts push', icon: Bell },
  { id: 'plugins', label: 'Plugins', keywords: 'plugins extensions integrations', icon: Plug },
  { id: 'about', label: 'About', keywords: 'about version info', icon: Info },
];

// ---------------------------

//----------------- CHAT REASONING EFFORT ------------

/**
 * Sentinel effort value meaning "use whatever the model defaults to". The composer's model
 * menu renders it as the first choice and the provider state treats it as "no explicit effort".
 */
export const DEFAULT_EFFORT_VALUE = 'default';

// ---------------------------

//----------------- CHAT ATTACHMENT LIMITS ------------

/** Most files the chat composer holds at once; the composer refuses the rest and names them in its rejection notice. */
export const MAX_CHAT_ATTACHMENT_COUNT = 10;

/** Largest single chat attachment, in megabytes. Source of truth for the byte limit below and for the size shown in the rejection notice. */
export const MAX_CHAT_ATTACHMENT_SIZE_MB = 10;

/** `MAX_CHAT_ATTACHMENT_SIZE_MB` in bytes, for comparing against `File.size` when a file is attached. */
export const MAX_CHAT_ATTACHMENT_SIZE_BYTES = MAX_CHAT_ATTACHMENT_SIZE_MB * 1024 * 1024;

// ---------------------------

//----------------- GIT CHANGE GROUPS ------------

/** Shape of one entry in `FILE_STATUS_GROUPS`; only that constant needs it. */
type GitStatusGroupEntry = {
  key: GitStatusFileGroup;
  status: FileStatusCode;
};

/**
 * The order in which the git changes view groups files, and the status code each group holds.
 * Both the change list and the status-grouping helper iterate it so the two stay aligned.
 */
export const FILE_STATUS_GROUPS: GitStatusGroupEntry[] = [
  { key: 'modified', status: 'M' },
  { key: 'added', status: 'A' },
  { key: 'deleted', status: 'D' },
  { key: 'untracked', status: 'U' },
];

// ---------------------------

//----------------- LLM PROVIDERS ------------

/**
 * Every coding agent the app runs, in the order provider lists show them:
 * Claude Code, Codex and Antigravity. Iterate or filter through this instead of
 * hand-writing a provider array, so every model, auth, settings and selection
 * list shows the same agents.
 *
 * `LLMProvider` still names Cursor and OpenCode, and per-provider records and
 * logos keep their entries so CloudCLI updates keep merging, but both are
 * turned off: nothing lists them, and a stored choice of either falls back to
 * Claude Code. The server's copy is `ENABLED_PROVIDERS` in
 * `server/shared/utils.ts`; turning an agent back on means adding it to both.
 */
export const LLM_PROVIDERS: readonly LLMProvider[] = ['claude', 'codex', 'antigravity'];

// ---------------------------

//----------------- MCP SERVER CAPABILITIES ------------

/** Display name for each provider that can host MCP servers, used in headings and buttons. */
export const MCP_PROVIDER_NAMES: Record<McpProvider, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

/**
 * What "Add MCP Server -> All agents" can write: one stdio or Streamable HTTP
 * server into every agent's user or project config. Shaped like an agent's
 * MCP capabilities so the same form draws it, with the agent-specific parts
 * disabled and explained. Used by the MCP module's server list and its hook.
 */
export const MCP_ALL_AGENTS_CAPABILITIES: AgentMcpCapabilities = {
  scopes: {
    user: { supported: true },
    project: { supported: true },
    local: { supported: false, reason: 'mcpAllAgentsNoLocalScope' },
  },
  transports: {
    stdio: { supported: true },
    http: { supported: true },
    sse: { supported: false, reason: 'mcpAllAgentsNoSse' },
  },
  fields: {
    cwd: { supported: false, reason: 'mcpAllAgentsAgentSpecific' },
    env: { supported: true },
    headers: { supported: true },
    envVarNames: { supported: false, reason: 'mcpAllAgentsAgentSpecific' },
    bearerTokenEnvVar: { supported: false, reason: 'mcpAllAgentsAgentSpecific' },
  },
  configPaths: {},
};

/**
 * Tool name the backend gives an MCP server's request for input ("elicitation") when it
 * forwards it as a permission request. The permission banner draws it with the elicitation
 * panel, and the composer steps aside while one is open, as it does for a question.
 */
export const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

// ---------------------------

//----------------- TERMINAL TIMING ------------

/**
 * Delay before the terminal is measured and fitted after it is attached. Gives the browser one
 * layout pass so the initial fit and the resize message sent to the backend use real dimensions.
 */
export const TERMINAL_INIT_DELAY_MS = 100;

// ---------------------------

//----------------- CODE EDITOR DISPLAY SETTINGS ------------

/**
 * The four localStorage keys the code-editor display settings used to live
 * under, kept only so `userSettings` can migrate an existing install onto the
 * stored `codeEditorSettings` preference. Nothing writes them any more.
 */
export const CODE_EDITOR_STORAGE_KEYS = {
  wordWrap: 'codeEditorWordWrap',
  showMinimap: 'codeEditorShowMinimap',
  lineNumbers: 'codeEditorLineNumbers',
  fontSize: 'codeEditorFontSize',
} as const;

/**
 * Values applied when a code-editor setting has never been written. These are
 * the editor's own historical defaults; the settings dialog used to carry its
 * own copy with a different fontSize, so merely opening it rewrote the user's
 * editor font.
 */
export const CODE_EDITOR_DEFAULTS = {
  wordWrap: false,
  showMinimap: true,
  lineNumbers: true,
  fontSize: '12',
} as const;


// ---------------------------

//----------------- PROVIDER TOOL SETTINGS STORAGE ------------

/**
 * Per-provider preference key holding that provider's tool-permission
 * settings, sent with every `chat.send`.
 *
 * `opencode` intentionally maps to its own key even though no settings UI
 * writes it yet: without the entry the lookup would fall through to Claude's
 * key and OpenCode sessions would silently inherit Claude's `skipPermissions`.
 * `antigravity` has its own key for the same reason.
 */
export const PROVIDER_PERMISSION_PREFERENCE_KEYS: Record<LLMProvider, UserPreferenceKey> = {
  claude: 'claudePermissions',
  cursor: 'cursorPermissions',
  codex: 'codexPermissions',
  opencode: 'opencodePermissions',
  antigravity: 'antigravityPermissions',
};

// ---------------------------

//----------------- CHAT HISTORY PAGING ------------

/**
 * Chat messages fetched per request when a session opens or scrolls back: the
 * default and the choices offered in Settings (chat history and settings).
 */
export const DEFAULT_MESSAGES_PER_PAGE = 50;
export const MESSAGES_PER_PAGE_OPTIONS = [20, 50, 100, 200] as const;

// ---------------------------

//----------------- TEXT INPUT COMPOSITION ------------

/**
 * How long after an IME composition ends an Enter still belongs to it, in
 * milliseconds.
 *
 * An Enter that confirms an IME candidate must not also submit.
 * `event.isComposing` alone is not enough: Safari fires `compositionend`
 * BEFORE the confirming Enter's `keydown`, so the flag is already `false` when
 * the handler runs. Chrome and Firefox fire it after, which is why the naive
 * guard looks correct on those two. That Safari sequence is synchronous
 * (microseconds), while a person pressing Enter a second time takes at least
 * 100ms and never lands inside this window. Used by the chat composer and by
 * the deny-reason field of a permission prompt: compare it with the time since
 * the field's last `compositionend`.
 */
export const SAFARI_IME_RACE_WINDOW_MS = 30;

// ---------------------------

//----------------- KEYBOARD ESCAPE LAYERS ------------

/**
 * Matches an open layer that dismisses itself on Escape: a menu, a modal
 * dialog, or any overlay marked with `data-escape-layer`. Page-wide Escape
 * handlers (closing the code editor, stopping a running chat turn) check for it
 * with `document.querySelector` and step aside while one is open, so dismissing
 * the layer is all that Escape does.
 */
export const ESCAPE_LAYER_SELECTOR = '[data-escape-layer], [aria-modal="true"], [role="menu"]';

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Links installed manifest IDs to the settings resource shared by recommendation cards and tab labels. */
export const PLUGIN_TRANSLATION_KEYS = {
  'project-stats': 'starterPlugin',
  'web-terminal': 'terminalPlugin',
  'workspace-scheduled-prompts': 'scheduledPromptPlugin',
  'prism': 'prismCloudCLI',
  'session-manager': 'sessionManagerPlugin',
  'token-cost-calculator': 'tokenCostCalculatorPlugin',
  'task-queue': 'taskQueuePlugin',
  'claude-github-issue': 'githubIssuesBoardPlugin',
  'claude-usage': 'claudeUsagePlugin',
  'codex-usage': 'codexUsagePlugin',
  'glm-usage': 'glmUsagePlugin',
  'agent-monitor': 'agentMonitorPlugin',
} as const;

// ---------------------------

//----------------- TRANSIENT SURFACE MOTION ------------

/**
 * How long a menu or popover takes to grow in, in milliseconds: the
 * `--motion-base` duration of `.motion-popover` in src/index.css, which must
 * stay equal to it. Work that a surface's opening sets off but that can wait
 * (a request, the parsing of its reply) is held until this has passed, so it
 * does not land on the main thread while the entrance plays. Read by
 * `deferPastSurfaceEntrance` in src/shared/utils.ts.
 */
export const SURFACE_ENTRANCE_MS = 240;
