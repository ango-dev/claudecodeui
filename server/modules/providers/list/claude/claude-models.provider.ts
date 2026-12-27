import { readFile } from 'node:fs/promises';

import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

import { sessionsDb } from '@/modules/database/index.js';
import { ClaudeProviderAuth } from '@/modules/providers/list/claude/claude-auth.provider.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import { claudeModelRestrictionsService } from '@/modules/providers/services/claude-model-restrictions.service.js';
import type { ClaudeModelRestrictions } from '@/modules/providers/services/claude-model-restrictions.service.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  BedrockFoundationModel,
  BedrockInferenceProfile,
  BedrockTarget,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  loadClaudeCodeInitialization,
  type ClaudeCodeInitialization,
} from '@/modules/providers/list/claude/claude-initialization.provider.js';
import {
  buildDefaultProviderCurrentActiveModel,
  formatBedrockGeography,
  isPlaceholderProviderModel,
  stripAnsiSequences,
} from '@/shared/utils.js';

/**
 * Ultracode is not one of the SDK's reasoning-effort levels. Selecting it runs the turn at
 * `xhigh` effort with standing dynamic-workflow orchestration, which the Claude runtime
 * translates into the session-scoped `ultracode` setting. It is therefore only offered on
 * models this catalog already marks as xhigh-capable.
 */
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';

const ULTRACODE_EFFORT_OPTION = {
  value: CLAUDE_ULTRACODE_EFFORT,
  description: 'Highest effort plus standing workflow orchestration.',
};

const EFFORT_LEVELS_WITH_XHIGH = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
// Opus 4.6 and Sonnet 4.6 predate the xhigh level; Claude Code rejects it for them.
const EFFORT_LEVELS_WITHOUT_XHIGH = ['low', 'medium', 'high', 'max'] as const;

/**
 * Builds the effort control for one pinned model version. The levels and default mirror the
 * ones Claude Code's own model picker declares for that version, so an unchanged control sends
 * the effort Claude Code would have used anyway. Ultracode is appended when asked for: Claude
 * Code honours it only on xhigh-capable models. Arrays are built per call so options never
 * share them.
 */
const buildPinnedModelEffort = (
  defaultEffort: string,
  levels: readonly string[],
  { ultracode }: { ultracode: boolean },
): NonNullable<ProviderModelOption['effort']> => ({
  default: defaultEffort,
  values: [
    ...levels.map((value) => ({ value })),
    ...(ultracode ? [ULTRACODE_EFFORT_OPTION] : []),
  ],
});

/**
 * Exact model versions, listed after the aliases above. An alias such as `opus` follows
 * whichever release is newest; these stay on one release, which is what a user picks them for.
 *
 * New models do not depend on this list: Claude Code reports its own, and
 * `buildClaudeModelsDefinition` puts them first. This adds what it does not report: the earlier
 * versions it still accepts, and the newest ones while the installed Claude Code predates them.
 */
const CLAUDE_PINNED_MODEL_OPTIONS: ProviderModelOption[] = [
  {
    value: 'claude-fable-5-2',
    label: 'Fable 5.2',
    description: 'Pinned to Fable 5.2, the current Fable release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-fable-5-1',
    label: 'Fable 5.1',
    description: 'Pinned to Fable 5.1.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-fable-5',
    label: 'Fable 5',
    description: 'Pinned to Fable 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5-6',
    label: 'Opus 5.6',
    description: 'Pinned to Opus 5.6, the current Opus release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5-5',
    label: 'Opus 5.5',
    description: 'Pinned to Opus 5.5.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5',
    label: 'Opus 5',
    description: 'Pinned to Opus 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-8',
    label: 'Opus 4.8',
    description: 'Pinned to Opus 4.8.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-7',
    label: 'Opus 4.7',
    description: 'Pinned to Opus 4.7.',
    effort: buildPinnedModelEffort('xhigh', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-6',
    label: 'Opus 4.6',
    description: 'Pinned to Opus 4.6.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITHOUT_XHIGH, { ultracode: false }),
  },
  {
    value: 'claude-sonnet-5-6',
    label: 'Sonnet 5.6',
    description: 'Pinned to Sonnet 5.6, the current Sonnet release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-5-5',
    label: 'Sonnet 5.5',
    description: 'Pinned to Sonnet 5.5.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-5',
    label: 'Sonnet 5',
    description: 'Pinned to Sonnet 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-4-6',
    label: 'Sonnet 4.6',
    description: 'Pinned to Sonnet 4.6.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITHOUT_XHIGH, { ultracode: false }),
  },
  {
    value: 'claude-haiku-5-5',
    label: 'Haiku 5.5',
    description: 'Pinned to Haiku 5.5, the current Haiku release.',
    // Ultracode is left out for the same reason as on the `haiku` alias.
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: false }),
  },
  {
    // Claude Code's picker sends the dated id for this release, so the catalog does too.
    value: 'claude-haiku-4-5-20251001',
    label: 'Haiku 4.5',
    description: 'Pinned to Haiku 4.5. Has no effort control.',
  },
];

export const CLAUDE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: 'Default (recommended)',
      description: 'Use the model set in your Claude settings, or the recommended one for your account.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'best',
      label: 'Best available',
      description: 'Use Fable when available, otherwise the latest Opus model.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'fable',
      label: 'Fable',
      description: 'Most capable Claude model for the hardest, longest-running tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet',
      label: 'Sonnet',
      description: 'Latest Sonnet model for everyday coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet[1m]',
      label: 'Sonnet (1M context)',
      description: 'Latest Sonnet model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus',
      label: 'Opus',
      description: 'Latest Opus model for complex reasoning and coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus[1m]',
      label: 'Opus (1M context)',
      description: 'Latest Opus model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'haiku',
      label: 'Haiku',
      description: 'Fast and efficient Claude model for simple tasks.',
      // `medium` is the level Claude Code already runs Haiku at when none is sent, so
      // sessions that predate this control keep the effort they have been running with.
      // Ultracode is left out: standing workflow orchestration is not what Haiku is for.
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'opusplan',
      label: 'Opus Plan',
      description: 'Use Opus while planning, then switch to Sonnet for execution.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    // Under "More models" in this app's picker, which keeps the quick list to
    // the aliases.
    ...CLAUDE_PINNED_MODEL_OPTIONS.map((option) => ({ ...option, group: 'more' as const })),
  ],
  DEFAULT: 'default',
};

/** Order of Claude Code's model menu; aliases it does not list keep the CLI's order after these. */
const PRIMARY_MODEL_ORDER = ['default', 'opus', 'fable', 'sonnet', 'haiku'];

/**
 * A model id without its `[1m]` context suffix or a date stamp, so variants
 * of one model compare equal ("claude-haiku-4-5-20251001" is Haiku 4.5).
 */
const modelKey = (model: string): string => model.replace(/\[1m\]$/i, '').replace(/-\d{8}$/, '');

/**
 * The newest version of each family: the first of the family in the pinned
 * list, which runs newest first. The quick list always offers these: when
 * Claude Code's alias for a family runs an older model (an older Claude Code,
 * or a provider it maps to an earlier release), the newest takes the alias's
 * place and the alias moves to "More models".
 */
const LATEST_CLAUDE_MODELS: ProviderModelOption[] = CLAUDE_PINNED_MODEL_OPTIONS.filter((option, index, all) => {
  const family = /^claude-([a-z]+)-/.exec(option.value)?.[1];
  return all.findIndex((candidate) => /^claude-([a-z]+)-/.exec(candidate.value)?.[1] === family) === index;
});

/** A Claude model id's family and version ("claude-fable-5-2" is fable 5.2), or null for an alias or another id. */
const parseClaudeModelVersion = (model: string): { family: string; version: number } | null => {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  if (!match) {
    return null;
  }
  const [, family, major, minor] = match;
  return { family, version: Number(major) + Number(minor ?? 0) / 100 };
};

/**
 * The levels Claude Code reports for a model, with the default it runs at: it
 * does not report that one, so it comes from the pinned list. For a model that
 * is not there, `high`, or its strongest level below.
 */
const buildEffort = (levels: string[], runs: string): ProviderModelOption['effort'] => {
  if (levels.length === 0) {
    return undefined;
  }
  const values = levels.map((value) => ({ value }));
  if (levels.includes('xhigh')) {
    values.push(ULTRACODE_EFFORT_OPTION);
  }
  const known = CLAUDE_PINNED_MODEL_OPTIONS.find((option) => option.value === runs)?.effort?.default;
  return {
    default: known && levels.includes(known) ? known : levels.includes('high') ? 'high' : levels[levels.length - 1],
    values,
  };
};

/** "claude-opus-4-8" reads "Opus 4.8"; anything else is returned as is. */
const readableClaudeModelName = (model: string): string => {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:\b|$)/.exec(model);
  if (!match) {
    return model;
  }
  const [, family, major, minor] = match;
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${minor ? `${major}.${minor}` : major}`;
};

/** A model id without its `[1m]` context suffix, so variants of one model compare equal. */
const baseModelId = (model: string): string => model.replace(/\[1m\]$/i, '');

type ClaudeCodeModel = ModelInfo & { resolvedModel?: string };

/**
 * Splits a Claude Code model entry into the name a person picks it by and a
 * short summary. Claude Code versions differ: some describe an alias as
 * "Opus 5.5 · Best for everyday, complex tasks", others give the name as
 * `displayName` and only the summary as `description`.
 */
const describeClaudeCodeModel = (model: ClaudeCodeModel): { name: string; summary?: string } => {
  const description = model.description?.trim() ?? '';
  const separator = description.indexOf(' · ');
  if (separator > 0) {
    return { name: description.slice(0, separator).trim(), summary: description.slice(separator + 3).trim() };
  }
  // "Default (recommended)" and bare aliases ("Opus") say less than the model they run.
  const resolved = model.resolvedModel ? readableClaudeModelName(baseModelId(model.resolvedModel)) : null;
  const displayName = model.displayName?.trim() ?? '';
  const isGenericName = !displayName || /^default\b/i.test(displayName) || !/\d/.test(displayName);
  const name = isGenericName ? (resolved ?? (displayName || model.value)) : displayName;
  return { name, summary: description || undefined };
};

/**
 * Turns Claude Code's model list into this app's catalog, laid out like
 * Claude Code's menu: Default and the current aliases (one entry per model
 * they run), then every other model under "More models", earlier models this
 * app knows of included. Default says what it runs ("Default (Opus 5.5)").
 * Exported for tests.
 */
export function buildClaudeModelsDefinition(models: ModelInfo[]): ProviderModelsDefinition {
  const rank = (value: string) => {
    const index = PRIMARY_MODEL_ORDER.indexOf(value);
    return index === -1 ? PRIMARY_MODEL_ORDER.length : index;
  };
  const entries = (models as ClaudeCodeModel[]).map((model) => ({
    model,
    ...describeClaudeCodeModel(model),
    // The model actually run: an alias's resolved id, or the id itself.
    runs: modelKey(model.resolvedModel ?? model.value),
  }));
  const toOption = (entry: (typeof entries)[number], group?: 'more'): ProviderModelOption => ({
    value: entry.model.value,
    label: entry.model.value === 'default' ? `Default (${entry.name})` : entry.name,
    resolvesTo: entry.model.resolvedModel ?? entry.model.value,
    ...(entry.summary ? { description: entry.summary } : {}),
    ...(group ? { group } : {}),
    effort: entry.model.supportsEffort ? buildEffort(entry.model.supportedEffortLevels ?? [], entry.runs) : undefined,
  });

  // Aliases (`opus`, `sonnet[1m]`, ...) make the main list, one per model run;
  // Default always stays, as it is what a new session uses.
  const primary: ProviderModelOption[] = [];
  const primaryRuns = new Set<string>();
  const aliases = entries
    .filter((entry) => !entry.model.value.startsWith('claude-'))
    .sort((first, second) => rank(first.model.value) - rank(second.model.value));
  for (const entry of aliases) {
    if (entry.model.value !== 'default' && primaryRuns.has(entry.runs)) {
      continue;
    }
    if (entry.model.value !== 'default') {
      primaryRuns.add(entry.runs);
    }
    primary.push(toOption(entry));
  }

  // Everything else goes under "More models", once per model, skipping what
  // the main list already offers: full ids Claude Code lists, then the
  // earlier models it no longer lists but still accepts.
  const more: ProviderModelOption[] = [];
  const moreRuns = new Set<string>(primaryRuns);
  const fullIds = entries.filter((entry) => entry.model.value.startsWith('claude-'));
  for (const entry of fullIds) {
    if (!moreRuns.has(entry.runs)) {
      moreRuns.add(entry.runs);
      more.push(toOption(entry, 'more'));
    }
  }
  for (const model of CLAUDE_PINNED_MODEL_OPTIONS) {
    if (!moreRuns.has(modelKey(model.value))) {
      moreRuns.add(modelKey(model.value));
      more.push({ ...model, group: 'more', resolvesTo: model.value });
    }
  }

  // The quick list offers each family's newest model. An alias that runs an
  // older one gives its place to the newest (a full id Claude Code accepts)
  // and joins "More models" under the model it runs.
  const newestByFamily = new Map<string, { value: string; label: string; version: number }>();
  const consider = (value: string, label: string) => {
    const parsed = parseClaudeModelVersion(value);
    if (!parsed) {
      return;
    }
    const known = newestByFamily.get(parsed.family);
    if (!known || parsed.version > known.version) {
      newestByFamily.set(parsed.family, { value, label, version: parsed.version });
    }
  };
  for (const entry of entries) {
    consider(entry.runs, readableClaudeModelName(entry.runs));
  }
  for (const model of LATEST_CLAUDE_MODELS) {
    consider(modelKey(model.value), model.label);
  }
  for (const [index, option] of primary.entries()) {
    const runs = modelKey(option.resolvesTo ?? option.value);
    const parsed = parseClaudeModelVersion(runs);
    // Only a family's plain alias (`fable`, not `default` or `fable[1m]`).
    if (!parsed || option.value !== parsed.family) {
      continue;
    }
    const newest = newestByFamily.get(parsed.family);
    if (!newest || newest.version <= parsed.version) {
      continue;
    }
    // The newest version's own effort levels when this app knows them.
    const pinned = CLAUDE_PINNED_MODEL_OPTIONS.find((model) => modelKey(model.value) === newest.value);
    primary[index] = {
      ...option,
      value: newest.value,
      label: newest.label,
      resolvesTo: newest.value,
      ...(pinned?.effort ? { effort: pinned.effort } : {}),
    };
    primaryRuns.delete(runs);
    primaryRuns.add(newest.value);
    const listed = more.findIndex((candidate) => modelKey(candidate.resolvesTo ?? candidate.value) === newest.value);
    if (listed !== -1) {
      more.splice(listed, 1);
    }
    if (!more.some((candidate) => modelKey(candidate.resolvesTo ?? candidate.value) === runs)) {
      more.push({ ...option, label: readableClaudeModelName(runs), group: 'more' });
    }
  }

  // Claude Code's order for the models this app knows; a newer one it does
  // not know yet goes first.
  const knownOrder = CLAUDE_PINNED_MODEL_OPTIONS.map((model) => modelKey(model.value));
  const orderOf = (option: ProviderModelOption) => knownOrder.indexOf(modelKey(option.resolvesTo ?? option.value));
  more.sort((first, second) => orderOf(first) - orderOf(second));

  return {
    OPTIONS: [...primary, ...more],
    DEFAULT: primary.some((option) => option.value === 'default') ? 'default' : primary[0]?.value ?? 'default',
  };
}

export const findClaudeModelOption = (model: string | undefined | null): ProviderModelOption | null => {
  const normalizedModel = typeof model === 'string' ? model.trim() : '';
  if (!normalizedModel) {
    return null;
  }

  return CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === normalizedModel) ?? null;
};
type ClaudeInitEvent = {
  sessionId?: string;
  session_id?: string;
  type?: string;
  subtype?: string;
  model?: string;
  message?: {
    content?: unknown;
    model?: string;
  };
};

/**
 * The model one transcript event names, if any. Every event of a session's
 * transcript file is the session's own, so its `sessionId` is not checked:
 * it carries the provider's id, which differs from the app session id (a
 * fork, a session continued after a context clear), and a check against the
 * app id discarded every event and fell back to the default model.
 *
 * Exported for tests.
 */
export const extractClaudeEventModel = (event: ClaudeInitEvent): string | null => {
  const contentModel = extractClaudeModelFromMessageContent(event.message?.content);
  if (contentModel) {
    return contentModel;
  }

  const directModel = event.model?.trim();
  if (directModel && !isPlaceholderProviderModel(directModel)) {
    return directModel;
  }

  const messageModel = event.message?.model?.trim();
  return messageModel && !isPlaceholderProviderModel(messageModel) ? messageModel : null;
};

const extractTaggedContent = (content: string, tagName: string): string | null => {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
};

const extractClaudeModelFromTextContent = (content: string): string | null => {
  const localCommandStdout = extractTaggedContent(content, 'local-command-stdout');
  if (localCommandStdout !== null) {
    const cleanedStdout = stripAnsiSequences(localCommandStdout).replace(/\s+/g, ' ').trim();
    const changedModel = /(?:set|changed|switched)\s+model\s+to\s+(.+?)\.?$/i.exec(cleanedStdout);
    const stdoutModel = changedModel?.[1]?.trim();
    // A placeholder stdout hit must not shadow a real <model> tag further down.
    if (stdoutModel && !isPlaceholderProviderModel(stdoutModel)) {
      return stdoutModel;
    }
  }

  const modelTag = extractTaggedContent(content, 'model')?.trim();
  return modelTag && !isPlaceholderProviderModel(modelTag) ? modelTag : null;
};

const extractClaudeModelFromMessageContent = (content: unknown): string | null => {
  if (typeof content === 'string') {
    return extractClaudeModelFromTextContent(content);
  }

  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (!part || typeof part !== 'object' || !('text' in part) || typeof part.text !== 'string') {
      continue;
    }

    // extractClaudeModelFromTextContent rejects placeholders, so a placeholder
    // part yields null here and a later part can still supply the real model.
    const model = extractClaudeModelFromTextContent(part.text);
    if (model) {
      return model;
    }
  }

  return null;
};

const readClaudeSessionModelFromJsonl = async (
  jsonlPath: string,
): Promise<ProviderCurrentActiveModel | null> => {
  const content = await readFile(jsonlPath, 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const event = JSON.parse(lines[index]) as ClaudeInitEvent;
      const model = extractClaudeEventModel(event);
      if (model) {
        return { model };
      }
    } catch {
      // Skip malformed JSONL lines that can happen during concurrent writes.
    }
  }

  return null;
};

/**
 * Alias rows of the built-in catalog. Claude Code resolves each of them itself,
 * on Amazon Bedrock through the ids pinned in its settings
 * (`ANTHROPIC_DEFAULT_OPUS_MODEL` and its siblings). They stay listed there.
 */
const CLAUDE_ALIAS_MODEL_OPTIONS = CLAUDE_PREDEFINED_MODELS.OPTIONS.filter(
  // The pinned versions are copied into the catalog with their "More models"
  // group, so they are told apart by that group rather than by identity.
  (option) => option.group !== 'more',
);

/**
 * The id the built-in catalog pins a release under, from Bedrock's foundation
 * model id: `anthropic.claude-opus-4-6-v1` gives `claude-opus-4-6`.
 */
const toClaudePinnedModelId = (foundationModelId: string): string => (
  foundationModelId.replace(/^anthropic\./, '').replace(/-v\d+(:\d+)?$/, '')
);

/**
 * Builds the exact-version rows of a Bedrock catalog: one per inference
 * profile whose foundation model Bedrock lists for Anthropic. That join drops
 * the other vendors' profiles and the profiles of retired models, which
 * Bedrock keeps listing. A row takes the effort control of the same release in
 * the built-in catalog, and has none when the built-in catalog lacks the release.
 *
 * Releases follow the built-in catalog's order. The rest come after, newest first.
 */
const buildClaudeBedrockModelOptions = (
  profiles: BedrockInferenceProfile[],
  models: BedrockFoundationModel[],
): ProviderModelOption[] => {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  const newestProfileByModel = new Map<string, string>();
  const rows = profiles.flatMap((profile) => {
    const model = modelsById.get(profile.modelId);
    if (!model) {
      return [];
    }

    if (profile.createdAt > (newestProfileByModel.get(model.id) ?? '')) {
      newestProfileByModel.set(model.id, profile.createdAt);
    }
    const pinnedIndex = CLAUDE_PINNED_MODEL_OPTIONS.findIndex(
      (option) => option.value === toClaudePinnedModelId(model.id),
    );
    return [{ profile, model, pinnedIndex: pinnedIndex === -1 ? Number.MAX_SAFE_INTEGER : pinnedIndex }];
  });
  rows.sort((left, right) => (
    left.pinnedIndex - right.pinnedIndex
    || (newestProfileByModel.get(right.model.id) ?? '').localeCompare(newestProfileByModel.get(left.model.id) ?? '')
    || left.model.id.localeCompare(right.model.id)
    || left.profile.id.localeCompare(right.profile.id)
  ));

  return rows.map(({ profile, model, pinnedIndex }) => {
    const name = model.name.replace(/^Claude /, '');
    const geography = formatBedrockGeography(profile.id, 'anthropic');
    const description = [profile.description, model.legacy ? 'Legacy on Amazon Bedrock.' : '']
      .filter(Boolean)
      .join(' ');
    const effort = CLAUDE_PINNED_MODEL_OPTIONS[pinnedIndex]?.effort;
    return {
      value: profile.id,
      label: geography ? `${name} (${geography})` : name,
      ...(description ? { description } : {}),
      // Exact versions sit under "More models", as the built-in pinned rows do,
      // so the quick list keeps to the aliases.
      group: 'more' as const,
      // Copied: the two profiles of one release must not share the arrays.
      ...(effort ? { effort: structuredClone(effort) } : {}),
    };
  });
};

/** The neighbours this adapter reads Claude Code and Amazon Bedrock through, replaceable in tests. */
type ClaudeProviderModelsDependencies = {
  loadInitialization?: (options?: { refresh?: boolean }) => Promise<ClaudeCodeInitialization | null>;
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readModelRestrictions?: () => Promise<ClaudeModelRestrictions | null>;
};

export class ClaudeProviderModels implements IProviderModels {
  private readonly loadInitialization: (options?: { refresh?: boolean }) => Promise<ClaudeCodeInitialization | null>;
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly readModelRestrictions: () => Promise<ClaudeModelRestrictions | null>;

  constructor(dependencies: ClaudeProviderModelsDependencies = {}) {
    this.loadInitialization = dependencies.loadInitialization ?? loadClaudeCodeInitialization;
    this.readBedrockTarget = dependencies.readBedrockTarget
      ?? (() => new ClaudeProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = dependencies.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.readModelRestrictions = dependencies.readModelRestrictions
      ?? (() => claudeModelRestrictionsService.read());
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Asks Claude Code, or Amazon Bedrock while it runs there, for its models again. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The CLI's model restrictions as a filter for rows from outside this
   * adapter's catalog: the Providers service applies it to the user's own models.
   */
  async readModelFilter(): Promise<(options: ProviderModelOption[]) => ProviderModelOption[]> {
    const restrictions = await this.readModelRestrictions();
    return (options) => claudeModelRestrictionsService.filterOptions(options, restrictions);
  }

  /**
   * The catalog the picker shows: every model CloudCLI knows, less the ones the
   * CLI's own model restrictions (`availableModels`, `deniedModels`) rule out.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const catalog = await this.readUnrestrictedCatalog(refresh);
    const restrictions = await this.readModelRestrictions();
    return restrictions
      ? { ...catalog, OPTIONS: claudeModelRestrictionsService.filterOptions(catalog.OPTIONS, restrictions) }
      : catalog;
  }

  /**
   * While the CLI runs on Amazon Bedrock, the alias rows followed by the models
   * Bedrock lists; until a listing has succeeded the built-in catalog stands in.
   * Otherwise Claude Code's own model list for this account, or the built-in
   * catalog when Claude Code cannot be read.
   */
  private async readUnrestrictedCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      const initialization = await this.loadInitialization({ refresh });
      return initialization && initialization.models.length > 0
        ? buildClaudeModelsDefinition(initialization.models)
        : CLAUDE_PREDEFINED_MODELS;
    }

    const { options, source } = await this.loadBedrockCatalog({
      provider: 'claude',
      target,
      refresh,
      build: async (bedrock) => ({
        options: buildClaudeBedrockModelOptions(
          await bedrock.listInferenceProfiles(),
          await bedrock.listFoundationModels('Anthropic'),
        ),
      }),
    });
    return {
      OPTIONS: options ? [...CLAUDE_ALIAS_MODEL_OPTIONS, ...options] : CLAUDE_PREDEFINED_MODELS.OPTIONS,
      DEFAULT: CLAUDE_PREDEFINED_MODELS.DEFAULT,
      BEDROCK: source,
    };
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    try {
      const jsonlPath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
      const activeModel = jsonlPath
        ? await readClaudeSessionModelFromJsonl(jsonlPath)
        : null;
      if (activeModel?.model) {
        return activeModel;
      }
    } catch {
      // Fall through to the provider default when the session-backed lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
