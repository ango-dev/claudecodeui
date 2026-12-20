# Providers Module Guide

This file documents the current provider contract in `server/modules/providers`.
Keep it current whenever provider wiring, skill discovery, or session sync
behavior changes. The goal is that a human or AI agent can add a new provider
without guessing which files need to move.

## Current Provider Shape

Every provider wrapper exposes seven facets:

- `runtime`
- `models`
- `auth`
- `mcp`
- `skills`
- `sessions`
- `sessionSynchronizer`

These correspond to the shared interfaces in `server/shared/interfaces.ts`:

- `IProviderRuntime`
- `IProviderModels`
- `IProviderAuth`
- `IProviderMcp`
- `IProviderSkills`
- `IProviderSessions`
- `IProviderSessionSynchronizer`

The services that consume them are:

- `providerModelsService`
- `providerAuthService`
- `providerMcpService`
- `providerSkillsService`
- `sessionsService`
- `sessionSynchronizerService`

Live execution is consumed through `providerRuntimeService`, which resolves the
provider-owned runtime through the same `providerRegistry` as every other facet.

Current provider ids in this repo are:

- `claude`
- `codex`
- `cursor` (turned off, see below)
- `opencode` (turned off, see below)
- `antigravity`

Those ids are mirrored in backend unions and frontend provider constants. If
adding a new provider, update every place that hardcodes this list.

## Enabled Providers (Cursor and OpenCode are turned off)

This app runs three agents: Claude Code, Codex and Antigravity. They are listed
once on each side, and everything that lists, resolves or runs a provider goes
through that list:

- backend: `ENABLED_PROVIDERS` in `server/shared/utils.ts`, with
  `isEnabledProvider()`, `assertEnabledProvider()` and
  `enabledProviderSqlCondition()`;
- frontend: `LLM_PROVIDERS` in `src/shared/constants.ts`.

Cursor and OpenCode stay in the code so CloudCLI updates keep merging: their
folders under `list/`, their tests, logos, locale strings and the `LLMProvider`
union are unchanged. They are inert:

- `providerRegistry.listProviders()` leaves them out, and
  `providerRegistry.resolveProvider()` throws `PROVIDER_DISABLED` (400) for
  them, so every provider service (models, auth, MCP, skills, CLI updater,
  sessions, runtime) refuses them with a clear message;
- the `:provider` routes and `POST /sessions` refuse them the same way, and the
  capability matrix lists only the enabled three;
- the session synchronizer and the filesystem watcher never scan or watch their
  folders; rows indexed for them earlier stay in the `sessions` table but are
  left out of every list, count, pin, archive and search query (and never
  pruned), and their files on disk are left alone;
- the chat gateway refuses `chat.send`, `chat.edit-send`, `chat.steer` and side
  questions in their sessions with a `PROVIDER_DISABLED` protocol error; token
  usage refuses them too;
- the Agent API, `/models`, the Shell tab (a plain shell instead of their CLI)
  and the global "add MCP server to all agents" skip them;
- a stored composer choice of either falls back to Claude Code.

To turn one back on, add it to both lists and restore its UI entries.

## Current File Layout

Each provider lives under its own folder in `server/modules/providers/list/`:

```text
server/modules/providers/list/<provider>/
  <provider>.provider.ts
  <provider>-runtime.provider.ts
  <provider>-auth.provider.ts
  <provider>-models.provider.ts
  <provider>-mcp.provider.ts
  <provider>-skills.provider.ts
  <provider>-sessions.provider.ts
  <provider>-session-synchronizer.provider.ts
```

The existing provider folders are `claude`, `codex`, `cursor`, `opencode`, and `antigravity`
(`cursor` and `opencode` are kept but turned off; see above).

Each provider wrapper owns its SDK/CLI runtime alongside its auth, model, and
session facets. Runtime adapters receive registry-backed model and session
lookups from `providerRuntimeService` at execution time instead of importing
those services themselves. This keeps `providerRegistry` as the only provider
mapping without creating a circular dependency. Application-level consumers
import the service from `server/modules/providers/index.ts`.

## What Each Facet Does

| Facet | Responsibility | Base / Service |
| --- | --- | --- |
| `runtime` | Run and abort live SDK/CLI sessions | `IProviderRuntime` -> `providerRuntimeService` |
| `models` | Resolve supported and active models | `IProviderModels` -> `providerModelsService` |
| `auth` | Report install/auth state and the CLI version for the provider runtime | `IProviderAuth` -> `providerAuthService`, `providerCliService` |
| `mcp` | Read, list, write, and remove provider-native MCP config | `McpProvider` -> `providerMcpService` |
| `skills` | Discover provider-native skill markdown files | `SkillsProvider` -> `providerSkillsService` |
| `sessions` | Normalize live events and fetch session history | `IProviderSessions` -> `sessionsService` |
| `sessionSynchronizer` | Scan transcript artifacts and upsert session metadata | `IProviderSessionSynchronizer` -> `sessionSynchronizerService` |
| `permissions` (optional) | Read and write the permission settings an agent keeps in its own config files | `IProviderPermissions` -> `providerPermissionsService` |

`sessions` and `sessionSynchronizer` are separate concerns:

- `sessions` handles runtime event normalization and history fetches.
- `sessionSynchronizer` handles file-backed session indexing into `sessionsDb`.

## Agent Settings Capabilities

Settings -> Agents draws the same five tabs for every enabled agent
(Account, Permissions, MCP Servers, Skills, Sessions) and the same controls in
each. What an agent cannot do is drawn disabled with a one-line reason, never
left out. The client reads all of this from `settings` on each row of the
capability matrix (`provider-capabilities.service.ts`, type
`AgentSettingsCapabilities`); an unsupported cell carries a translation key
under `settings:agents.unsupported`. Add a control there, not as an
`agent === '...'` branch in React.

| Control | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Skip permission prompts | yes (`bypassPermissions` via the SDK) | yes (bypass policy: no sandbox, `approval_policy=never`) | yes (`--dangerously-skip-permissions`) |
| Allow / Ask / Deny rules | allow + deny as CloudCLI preferences (SDK `allowedTools` / `disallowedTools`); ask disabled: the SDK has no list | all three, `prefix_rule` in `$CODEX_HOME/rules/cloudcli.rules` (allow / prompt / forbidden) | all three, `permissions.allow/ask/deny` in `~/.gemini/antigravity-cli/settings.json` |
| Config defaults | `permissions.defaultMode` in `~/.claude/settings.json` | `approval_policy`, `sandbox_mode` in `config.toml` (used outside CloudCLI; CloudCLI's chats pass both per turn) | `toolPermission` in `settings.json` |
| Read-only rule files | user + managed settings files | every other `.rules` file (e.g. `default.rules`) | disabled: agy has no other rule files |
| MCP scopes | user, project, local | user, project; local disabled | user, project; local disabled |
| MCP transports | stdio, http, sse | stdio, http; sse disabled | stdio, http; sse disabled |
| MCP fields | env, headers; cwd, env var names, bearer variable disabled | all | cwd, env, headers; env var names, bearer variable disabled |
| Skills | `~/.claude/skills`, `/name` | `~/.agents/skills`, `$name` | `~/.gemini/config/skills`, `/name` |
| Show sessions in the IDE | configurable (`showSessionsInVsCode` -> `CLAUDE_CODE_ENTRYPOINT`) | always: `codex app-server` records every thread as `source: "vscode"`, which `thread/list` returns by default, and has no flag or `thread/start` parameter to record another (0.177.4 schema) | unsupported: agy keeps its conversations in its own app-data folder and hides other apps' (`session/list`, 1.5.x changelog); the Antigravity app lists only its own |

Evidence: Codex from `codex app-server generate-json-schema` (`SessionSource`,
`ThreadListParams.sourceKinds`, `AskForApproval`, `SandboxMode`) and
`codex execpolicy check` for the rules file; agy from `agy --help`,
`agy mcp add --help`, `agy changelog` and its built-in Antigravity guide
(grant kinds `command()`, `read_file()`, `write_file()`, `mcp()`,
`read_url()`, `execute_url()`; `toolPermission` values); Claude from
`PermissionMode` in `@anthropic-ai/claude-agent-sdk`.

Config writers (`writeConfigFileAtomically`, `writeJsoncConfigEdits` in
`server/shared/utils.ts`, `codex-config.ts`) write through a temp file and a
rename, keep the file's mode and symlinks, refuse a target that resolves
outside the agent's folder or the workspace, refuse to overwrite a file the
agent could not parse either, and edit only the keys or tables they own, so
comments and unknown keys survive.

`GET/PUT /api/providers/:provider/permissions` serve the file-backed part of
the Permissions tab through `providerPermissionsService`, which first checks
the request against the capability matrix.

## How To Add A Provider

1. Add the provider id everywhere it is part of the contract.

- Update `server/shared/types.ts` `LLMProvider`.
- Add it to `ENABLED_PROVIDERS` in `server/shared/utils.ts` and to
  `LLM_PROVIDERS` in `src/shared/constants.ts`; nothing lists, resolves or runs
  a provider missing from them.
- Update `src/shared/types.ts` `LLMProvider` if the frontend should know about it.
- Update `server/modules/agent/agent.routes.ts` if the provider is launchable from the agent runtime.
- Update `server/index.ts` if the provider needs runtime boot or shutdown wiring.
- Update the `PROVIDER_ORDER` list in `public/api-docs.html` if the provider should appear in the public API docs.
- Update `src/components/chat/hooks/useChatProviderState.ts` and
  `src/components/chat/view/subcomponents/ProviderSelectionEmptyState.tsx` if
  the provider should be selectable in chat.
- Update `src/components/provider-auth/view/ProviderLoginModal.tsx` if the
  provider has a login/setup flow.

2. Create the wrapper class.

- Add `server/modules/providers/list/<provider>/<provider>.provider.ts`.
- Add `server/modules/providers/list/<provider>/<provider>-runtime.provider.ts`
  when the provider supports live SDK/CLI execution.
- Extend `AbstractProvider`.
- Expose readonly `auth`, `mcp`, `skills`, `sessions`, and `sessionSynchronizer`.
- Call `super('<provider>')`.

3. Implement auth.

- Return a full `ProviderAuthStatus`.
- Implement `checkInstalled()` with `probeCliVersion(...)` on the CLI the runtime
  actually runs; it fills `installed` and `installedVersion`, and the CLI
  update service reads versions through it. A CLI that updates itself can be
  added to `CLI_UPDATERS` in `services/provider-cli.service.ts`.
- Treat normal `not installed` / `not authenticated` states as data, not exceptions.
- Keep provider-specific credential discovery inside the auth provider.
- If the provider has no auth step, return a stable unauthenticated or not-installed status instead of omitting the facet.

4. Implement MCP.

- Extend `McpProvider`.
- Pass the supported scopes and transports to `super(...)`.
- Implement the four required methods:
  - `readScopedServers(...)`
  - `writeScopedServers(...)`
  - `buildServerConfig(...)`
  - `normalizeServerConfig(...)`
- Use the shared validation and normalization behavior from `McpProvider`.
- Keep the provider-specific config format local to the provider implementation.

Current MCP formats in this repo are:

| Provider | User / Project Storage | Supported Scopes | Supported Transports |
| --- | --- | --- | --- |
| Claude | `.mcp.json` in user / local / project locations | `user`, `local`, `project` | `stdio`, `http`, `sse` |
| Codex | `.codex/config.toml` | `user`, `project` | `stdio`, `http` |
| Cursor | `.cursor/mcp.json` | `user`, `project` | `stdio`, `http` |
| OpenCode | `~/.config/opencode/opencode.json` or `<workspace>/opencode.json` (`.jsonc` is read when present) | `user`, `project` | `stdio`, `http` |
| Antigravity | `~/.gemini/config/mcp_config.json` or `<workspace>/.agents/mcp_config.json` (`mcpServers`; remote servers as `serverUrl`, `url` also read) | `user`, `project` | `stdio`, `http` |

5. Implement skills.

- Extend `SkillsProvider`.
- Implement `getSkillSources(workspacePath)`.
- Return the actual discovery roots for the provider.
- Skills are discovered from `SKILL.md` files.
- `readProviderSkillMarkdownDefinition(...)` reads front matter `name` and `description`.
- If `name` is missing, the parent directory name is used as a fallback.
- Use `recursive: true` only when the provider stores skills in nested trees.
- Keep the emitted `command` string aligned with the provider's real skill syntax.

Current skill discovery roots are:

| Provider | User Roots | Project / Repo Roots | Prefix | Notes |
| --- | --- | --- | --- | --- |
| Claude | `~/.claude/skills` | `<workspace>/.claude/skills` | `/` | Also discovers Claude plugin skills from enabled plugin installs. Command skills live under `commands/`; markdown skills live under `skills/` and are scanned recursively. |
| Codex | `~/.agents/skills`, `~/.codex/skills/.system`, `/etc/codex/skills` | `<workspace>/.agents/skills`, `path.dirname(workspacePath)/.agents/skills`, topmost git root `.agents/skills` | `$` | Overlapping roots are deduplicated before scanning. |
| Cursor | `~/.cursor/skills` | `<workspace>/.cursor/skills`, `<workspace>/.agents/skills` | `/` | Uses slash-style commands. |
| OpenCode | `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills` | Cwd-to-topmost-git-root `.opencode/skills`, `.claude/skills`, and `.agents/skills` | `/` | Reuses OpenCode, Claude, and Agents skill locations. Overlapping roots are deduplicated before scanning. |
| Antigravity | `~/.gemini/config/skills` (also where skills are installed) | Cwd-to-topmost-git-root `.agents/skills` (and agy's `.agent`, `_agents`, `_agent` spellings) | `/` | agy offers skills as slash commands. |

Command forms currently used by the providers are:

- Claude user/project skills: `/skill-name`
- Claude plugin skills: `/plugin-name:skill-name`
- Codex skills: `$skill-name`
- Cursor skills: `/skill-name`
- OpenCode skills: `/skill-name`
- Antigravity skills: `/skill-name`

6. Implement sessions.

- Implement `normalizeMessage(raw, sessionId)` and `fetchHistory(sessionId, options)`.
- Use `createNormalizedMessage(...)` and `generateMessageId(...)` for emitted messages.
- Keep normalized message ids unique. If one raw event produces multiple text
  parts, append a discriminator so ids do not collide.
- Keep pagination consistent:
  - `limit: null` means unbounded/full history.
  - `limit: 0` means an empty page.
  - always return `total`, `hasMore`, `offset`, and `limit` when paginating.
- Sanitize any filesystem-derived ids before using them in file or database paths.
- Do not assume a provider's history format matches another provider's format.

7. Implement session synchronization.

- Implement `synchronize(since?: Date)` to scan provider artifacts and upsert
  sessions into `sessionsDb`.
- Implement `synchronizeFile(filePath)` for single-file watcher updates.
- Use the existing helpers when they fit:
  - `buildLookupMap(...)`
  - `extractFirstValidJsonlData(...)`
  - `findFilesRecursivelyCreatedAfter(...)`
  - `normalizeSessionName(...)`
  - `readFileTimestamps(...)`
- Make the sync resilient to partial, malformed, or missing provider files.
- The orchestration service runs all provider synchronizers and only advances
  `scan_state.last_scanned_at` when every provider succeeds.

Current session sync roots are:

| Provider | Scan Roots | Metadata Helpers / Notes |
| --- | --- | --- |
| Claude | `~/.claude/projects/**/*.jsonl` | Uses `~/.claude/history.jsonl` for name lookup and the trailing `ai-title`, `last-prompt`, or `custom-title` entries for title recovery. |
| Codex | `~/.codex/sessions/**/*.jsonl` | Uses `~/.codex/session_index.jsonl` for title lookup and the last `task_complete` message for a fallback title. Threads CloudCLI starts over `codex app-server` are recorded with `source: "vscode"` and `originator: "cloudcli"` (`codex exec` turns had `source: "exec"`); the indexer reads both. |
| Cursor | `~/.cursor/projects/**/*.jsonl` | Uses sibling `worker.log` to recover `workspacePath`, then derives the session title from the first user prompt. |
| OpenCode | `~/.local/share/opencode/opencode.db` | Reads active sessions/messages/parts from OpenCode's shared SQLite database and stores `jsonl_path` as `null` so deleting one app session cannot remove the shared DB. |
| Antigravity | agy's own ACP `session/list` (watcher: change events on `~/.gemini/antigravity-cli/conversations/<id>.db`) | Never opens agy's files: sessions come from `session/list`, history from a `session/load` replay, both in a short-lived `agy acp`. `jsonl_path` stays `null`. Full listings are throttled to one per 15 s; every listing returns every session, so nothing is missed. |

8. Register the provider.

- Add the new provider class to `server/modules/providers/provider.registry.ts`
  (the registry and the routes' provider parsing only accept ids in
  `ENABLED_PROVIDERS`).
- If the provider introduces a new service or lifecycle hook, export it from the module entrypoint that consumes providers.

9. Wire runtime and UI surfaces outside the providers module when needed.

If the provider can run live chat sessions, update the runtime entrypoints too:

- `server/modules/providers/list/<provider>/<provider>-runtime.provider.ts`
- `server/modules/providers/list/<provider>/<provider>.provider.ts`
- `server/modules/agent/agent.routes.ts`
- `server/index.ts`

If the provider is visible in the UI, update:

- provider model fallback files under `server/modules/providers/list/<provider>/`
- `src/components/chat/hooks/useChatProviderState.ts`
- `src/components/chat/view/subcomponents/ProviderSelectionEmptyState.tsx`
- `src/components/provider-auth/view/ProviderLoginModal.tsx`
- `src/components/mcp/constants.ts`

## Antigravity (`agy acp`)

Antigravity is the one provider driven over the Agent Client Protocol
(JSON-RPC 2.0, one message per line, on `agy acp`'s stdio). Its files:

| File | Role |
| --- | --- |
| `antigravity-cli.ts` | Finds agy: `ANTIGRAVITY_CLI_PATH`, then PATH, then `~/.local/bin/agy` (Windows: `%LOCALAPPDATA%` guesses). |
| `antigravity-acp.client.ts` | The ACP client: spawn, NDJSON framing, request/response correlation, notifications, agy's own requests (string ids), timeouts, process-group stop, exit hook, `-32000` auth detection. |
| `antigravity-auth.provider.ts` | `--version`, and sign-in through a `session/list` (cached 30 s). Never reads agy's token store. |
| `antigravity-models.provider.ts` | Catalog from an unprompted, closed `session/new` (not listed by agy), else `agy models`, else a built-in list; model families with agy's levels as effort. |
| `antigravity-sessions.provider.ts` | `AntigravityUpdateNormalizer` (session updates → chat messages, live and history), the tool-name mapping, history via `session/load`. |
| `antigravity-session-synchronizer.provider.ts` | Indexes `session/list`. |
| `antigravity-runtime.provider.ts` | One agy process per turn: new/resume, mode, model and effort, prompt, permission requests, cancel, steering. |
| `antigravity-usage.store.ts` | Last `usage_update` per session, for the token-usage endpoint. |

Rules: CloudCLI only ever starts the user's own `agy` with the user's own
sign-in. It never reads, copies or extracts agy's credentials, never reads
its conversation files, and never calls Google itself. The CLI's login is a
bare `agy` (its first interactive run signs in with Google).

Mappings:

- Permission modes: `default` → agy `default`, `acceptEdits` → `accept-edits`,
  `auto` → `auto`, `plan` → `plan` (all via `session/set_mode`, every turn,
  because agy does not keep a mode across processes), `bypassPermissions` →
  agy started with `--dangerously-skip-permissions`. agy's `auto` needs its
  terminal sandbox: where agy leaves `auto` out, refuses it, or reports
  another mode after switching, the turn uses `accept-edits` (never more
  permissive than auto) or agy's reported mode, and the chat gets one info
  note per session saying so.
- Models: the picker value is a family (`gemini-3.8-flash`) and the effort its
  `thought_level` (`low` … `max`); applied with `session/set_config_option`, or
  `session/set_model` with an effort-suffixed id when agy sends no config
  options.
- Tools: `run_command` → Bash, `view_file*` → Read, `write_to_file` /
  `create_file` / a diff without old text → Write, `replace_file_content` /
  `edit_file` → Edit, `grep_search` → Grep, `find_by_name` / `list_dir` →
  Glob, `read_url_content` → WebFetch, `search_web` → WebSearch,
  `invoke_subagent` / `browser_subagent` → Task, ACP `plan` → TodoWrite,
  CloudCLI's `AskUserQuestion` MCP tool → AskUserQuestion; anything else
  keeps agy's name.
- Subagents: a Task card carries `subagent`. Its steps come in ACP's subagent
  shapes when agy sends them (not recorded from agy 1.5.19): a
  `subagent_update` naming the child session, a `{ type: "session" }` content
  item on the call, the child's `session/update`s under its own session id
  (live: sent with `parentToolUseId`; history: the card's `subagentTools`)
  and its `state_update`. Child sessions never become rows of the chat or
  sessions of the sidebar. An agent agy reported nothing of beyond its call
  shows its task and result with `activityUnavailable`.
- Permission requests reach the chat banner with OpenCode's
  `context: { patterns, always }` shape, so the banner offers "Always allow";
  that answer picks agy's `allow_always` option when offered, else
  `allow_once` plus a per-chat memory in CloudCLI.
- Questions: agy has no ask-the-user tool over ACP (ACP's own
  `elicitation/create` is only sent to a client that advertises
  `elicitation`, and whether agy ever sends it is not known), so every `session/new`,
  `session/resume` and `session/load` carries CloudCLI's `AskUserQuestion`
  MCP server (the `agent-questions` module): `http` with a per-turn bearer
  token when agy declares `mcpCapabilities.http`, else the stdio shim
  (agy 1.5.19 declared no MCP capabilities). A call shows Claude's question
  card (`context: { answerFormat: 'label-lists' }`), is allowed without a
  separate approval, notifies like Claude's question, waits with no timeout
  (`ANTIGRAVITY_QUESTION_TIMEOUT_MS`), and is withdrawn by a stop; an
  unattended `/api/agent` run declines at once. The token stops working when
  the turn ends.

Tests: `tests/antigravity-*.test.ts`, against the fake agy in
`tests/fixtures/fake-agy.ts` (its message shapes are the ones recorded from
agy 1.5.19).

## Codex (`codex app-server`)

Every Codex operation runs over the CLI's own JSON-RPC surface,
`codex app-server` (newline-delimited JSON on stdio, the protocol Codex's IDE
clients use). CloudCLI depends on a pinned `@openai/codex` (0.177.4); a newer
`codex` on the server's PATH wins over it (`codex-cli.ts`). The protocol's
exact shapes come from the installed CLI:
`codex app-server generate-ts --out <dir>` (add `--experimental` for gated
fields such as `turn/start.collaborationMode`).

| File | Role |
| --- | --- |
| `codex-cli.ts` | Which Codex runs: the user's own install when at least as new as the bundled one, else the bundled package's native binary. |
| `codex-app-server.client.ts` | The JSON-RPC client: one `codex app-server` per operation, `initialize`, request/response correlation, notifications, the server's own requests (`onServerRequest`), and `connect` / `listModels` / `forkThread` / `askSideQuestion`. |
| `codex-runtime.provider.ts` | One app-server per chat turn, held past it while agents the turn spawned still run: `thread/start` or `thread/resume`, `turn/start`, streamed items, approval requests, `turn/steer`, `turn/interrupt`, `/compact` (`thread/compact/start`). |
| `codex-models.provider.ts` | The picker from `model/list` (cached 30 min, retried after 1 min on failure, re-read on refresh), else the built-in catalog; Bedrock as before. |
| `codex-sessions.provider.ts` | Normalizes live items (as the runtime transforms them) and reads rollout history from `~/.codex/sessions`. |

Mappings:

- Permission modes (sent on `thread/start`/`thread/resume` and `turn/start`):

  | CloudCLI mode | sandbox | approvalPolicy | approvalsReviewer | collaboration mode |
  | --- | --- | --- | --- | --- |
  | `default` | `workspace-write` | `untrusted` | `user` | default |
  | `acceptEdits` | `workspace-write` | `on-request` | `user` | default |
  | `auto` | `workspace-write` | `on-request` | `auto_review` | default |
  | `plan` | `read-only` | `on-request` | `user` | `plan` |
  | `bypassPermissions` | `danger-full-access` | `never` | `user` | default |

  The reviewer is always sent, because eligible ChatGPT accounts default to
  `auto_review`. Plan mode needs `experimentalApi`, which every turn declares;
  the first turn after a plan turn sends `collaborationMode: default` so the
  thread leaves plan mode.
- Approval requests: `item/commandExecution/requestApproval` → Bash (Network
  for a managed-network request), `item/fileChange/requestApproval` →
  Edit/Write, `item/permissions/requestApproval` → Permissions, all with the
  `context: { patterns, always }` shape, so the banner offers "Always allow".
  That answer is Codex's own exec-policy rule when Codex proposes one
  (`acceptWithExecpolicyAmendment`, saved in `~/.codex/rules`), else an
  approval CloudCLI remembers for the chat (exact command or file paths).
  Deny is `decline` (Codex tells the model and carries on); a stop answers
  `cancel`. `item/tool/requestUserInput` → AskUserQuestion, in every
  permission mode: Codex offers `request_user_input` outside plan mode only
  with its `default_mode_request_user_input` feature, which every
  `thread/start`/`thread/resume` turns on (`config`), together with
  `developerInstructions` (the user's own `developer_instructions` from
  `config/read`, then a short note on when to ask). Questions wait with no
  timeout (`CODEX_QUESTION_TIMEOUT_MS`); an unattended `/api/agent` run
  answers them at once with no answers.
  `serverRequest/resolved` withdraws a prompt Codex no longer waits on. MCP
  elicitations are cancelled.
- Items: `agentMessage` → text, `reasoning` → thinking, `commandExecution` →
  Bash (output streamed from `item/commandExecution/outputDelta`, shell
  wrapper stripped), `fileChange` → Edit/Write with the diff,
  `mcpToolCall` → `mcp__server__tool`, `webSearch` → WebSearch,
  `turn/plan/updated` → TodoWrite, `plan` → ExitPlanMode,
  `contextCompaction` → a "Context compacted" note,
  `thread/tokenUsage/updated` → the token budget.
- Spawned agents (`codex-live-subagents.ts`): each spawn is a `Task` card
  keyed by its `spawn_agent` call id — from the parent's `subAgentActivity`
  item (multi-agent v2: `kind: started` names the agent's thread,
  `kind: completed` reports a run that succeeded) or `collabAgentToolCall`
  `spawnAgent` (v1, with the prompt; `wait`'s `agentsStates` carries the
  answer). The agent's own thread notifications (same connection, its own
  `threadId`) become the card's steps, sent with `parentToolUseId` and ids
  prefixed with the thread id; its `turn/completed` settles the card
  (`failed` with `turn.error.message`). Any other thread is ignored. History
  reads the parent's `item_completed` `SubAgentActivity` /
  `CollabAgentToolCall` records and the agent's own rollout from its
  `subagent_history_start_ordinal` (before it is a copy of the parent's
  conversation), whose `task_complete` gives the answer or error. An agent
  with no outcome is `running` while its parent's app-server is up, else
  `stopped`: the agent ends with the app-server. Each agent is also a
  background task (`task_status`, task id = the spawn call id), so it gets a
  chip and a ✕ in the background-tasks strip.
- Agents that outlive their turn: Codex does not wait for spawned agents, so
  a turn can end with some still running in its app-server. Measured against
  0.177.4: their notifications keep coming on the same connection; at an
  agent's end the parent gets a `subAgentActivity` `completed` item (success
  only) and Codex queues the agent's result as mail for the parent's next
  turn (`trigger_turn: false`, `core/src/agent/control/completion.rs`); no
  parent turn starts by itself. That mail lives only in the app-server's
  memory: a next turn in the same process takes it (the model reads it from
  that turn's first follow-up request, after a tool call, and it is written
  to the thread's rollout during that turn, so every later turn has it),
  while one in a new process never sees it. The runtime therefore holds the
  app-server open, as the Claude runtime holds its CLI:
  - the turn reports `complete` at once; the session is background work
    (`listBackgroundWork`, `listHeldProcesses`), the chat run stays
    registered and the `in_flight_runs` row stays until the process ends;
  - once the last agent has settled (after a 250 ms quiet spell for what
    Codex still sends about it), with `notifyBackgroundWorkCompleted` when
    one finished on its own, the process is let go — unless an agent
    finished (or failed) on its own after its parent's turn ended, so Codex
    holds its result. Then the process is kept open, idle
    (`listIdleProcesses`): no work, so the run settles, the chat run
    completes, the `in_flight_runs` row goes (a restart resumes nothing),
    `onBackgroundWorkEnded` fires, and the session is in neither
    `listBackgroundWork` nor `listHeldProcesses` (no "Background work", no
    chips, no Stop; plugins' `listRunningSessions` leaves it out). It is
    still the session's process (`listProcesses`, the memory watchdog's tag).
    The running-sessions route lists it apart (`idleSessions`), which is how
    the composer knows to ask before a send. The idle hold ends with the next
    message (which takes the results), a send needing a new process (let go
    first), Stop, a session delete or context clear (`releaseHeldProcess`),
    server exit (`stopCodexAppServersOnExit`), or the idle limit
    (`CODEX_BG_WAIT_CEILING_MS`, quietly: only logged);
  - the next message runs as a `turn/start` on the same thread and process
    (`continueTurn`), with that turn's model, effort, approval policy,
    reviewer and collaboration mode. A turn needing another sandbox (plan
    mode, Bypass), another folder, or an edit (a rewound thread) cannot: the
    send preview says it would stop the work (`permissionMode`, `cwd`,
    `edit`), and sending it anyway interrupts the agents and waits for the
    process to exit before a new one resumes the thread. Over an idle
    process the preview adds `losesUnreadResults` (the send-check route
    passes it on), and the composer and edit banner warn that Codex hasn't
    read its subagents' results yet and a new process loses them. Nothing
    is held for it, since nothing runs: the send goes as usual (no queueing,
    no send menu), and a queued turn is dispatched at once, letting the idle
    process go;
  - Stop interrupts the turn and every running agent (`turn/interrupt` on
    each agent's thread); the strip's ✕ interrupts one agent;
  - the ceiling (`CODEX_BG_WAIT_CEILING_MS`, 6 h, 0 = none) measures silence:
    when it runs out, agents Codex still reports `active` (`thread/read`)
    are waited for again; the others settle as stopped, and with none left
    the process is let go with a background-wait notice in the session.
- Effort: the model's `supportedReasoningEfforts` (`low` … `ultra`, and
  `persistent` on GPT-6.3 Astra), passed as `turn/start.effort`.
- Context clearing: the next turn starts a new thread; earlier threads are
  read from their own rollout files (`FetchHistoryOptions.transcriptPath`).

Tests: `tests/codex-*.test.ts` and
`websocket/tests/chat-codex-app-server.test.ts`, against the fake app-server
in `tests/fixtures/fake-codex-app-server.ts` (shapes from the 0.177.4
protocol). `codex-models.test.ts` also asks the real bundled CLI for
`model/list` with an empty `CODEX_HOME`.

## Minimal Wrapper Template

```ts
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { <Provider>ProviderAuth } from './<provider>-auth.provider.js';
import { <Provider>ProviderModels } from './<provider>-models.provider.js';
import { <Provider>McpProvider } from './<provider>-mcp.provider.js';
import { <provider>Runtime } from './<provider>-runtime.provider.js';
import { <Provider>SkillsProvider } from './<provider>-skills.provider.js';
import { <Provider>SessionsProvider } from './<provider>-sessions.provider.js';
import { <Provider>SessionSynchronizer } from './<provider>-session-synchronizer.provider.js';
import type {
  IProviderAuth,
  IProviderMcp,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSessions,
  IProviderSkills,
} from '@/shared/interfaces.js';

export class <Provider>Provider extends AbstractProvider {
  readonly runtime: IProviderRuntime = <provider>Runtime;
  readonly models: IProviderModels = new <Provider>ProviderModels();
  readonly auth: IProviderAuth = new <Provider>ProviderAuth();
  readonly mcp: IProviderMcp = new <Provider>McpProvider();
  readonly skills: IProviderSkills = new <Provider>SkillsProvider();
  readonly sessions: IProviderSessions = new <Provider>SessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer =
    new <Provider>SessionSynchronizer();

  constructor() {
    super('<provider>');
  }
}
```

## Minimal Skills Template

```ts
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

export class <Provider>SkillsProvider extends SkillsProvider {
  constructor() {
    super('<provider>');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.<provider>', 'skills'),
        commandPrefix: '/',
      },
    ];
  }
}
```

## Minimal Session Sync Template

```ts
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

export class <Provider>SessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(since?: Date): Promise<number> {
    return 0;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    return null;
  }
}
```

## AI Prompt Template

Use this prompt when asking an AI agent to add a provider:

```text
Add a new provider "<provider>" using the current provider module architecture.

Requirements:
1) Create:
    - server/modules/providers/list/<provider>/<provider>.provider.ts
    - server/modules/providers/list/<provider>/<provider>-runtime.provider.ts
   - server/modules/providers/list/<provider>/<provider>-auth.provider.ts
   - server/modules/providers/list/<provider>/<provider>-models.provider.ts
   - server/modules/providers/list/<provider>/<provider>-mcp.provider.ts
   - server/modules/providers/list/<provider>/<provider>-skills.provider.ts
   - server/modules/providers/list/<provider>/<provider>-sessions.provider.ts
   - server/modules/providers/list/<provider>/<provider>-session-synchronizer.provider.ts
2) Register in:
    - server/modules/providers/provider.registry.ts
    - server/modules/providers/provider.routes.ts
   - server/shared/types.ts LLMProvider
   - src/types/app.ts LLMProvider
3) Mirror the nearest existing provider implementation for file naming, style,
   and error handling.
4) Implement skills support with SkillsProvider and the current skill roots.
5) Implement session synchronization if the provider stores transcript files.
6) Ensure sessions use unique ids, safe path handling, and correct pagination.
7) Keep `sessions` and `sessionSynchronizer` separate.
8) Run:
   - npx eslint <touched files>
   - npx tsc --noEmit -p server/tsconfig.json
```

## Validation

After adding or changing a provider, run the relevant checks:

```bash
npx eslint server/modules/providers/**/*.ts server/shared/types.ts server/shared/interfaces.ts
npx tsc --noEmit -p server/tsconfig.json
```

Useful tests in this repo:

- `server/modules/providers/tests/mcp.test.ts`
- `server/modules/providers/tests/skills.test.ts`
- `server/modules/providers/tests/opencode-sessions.test.ts`

If you touch sessions or session synchronization, add or update focused tests
alongside the implementation.

## Common Mistakes

- Adding provider files but forgetting `provider.registry.ts` or
  `provider.routes.ts`.
- Adding a live runtime without exposing it from the provider wrapper.
- Updating backend provider ids but not `src/types/app.ts` or the frontend
  provider constants.
- Omitting `runtime`, `skills`, or `sessionSynchronizer` from the wrapper.
- Returning duplicate normalized message ids for split content.
- Treating `limit === 0` as unbounded history.
- Building file paths from raw session ids without validation.
- Hardcoding a skill root without checking the provider's actual discovery rules.
- Forgetting that Claude plugin skills are discovered differently from normal
  user/project skill folders.
- Assuming one provider's MCP config file format works for the others.


