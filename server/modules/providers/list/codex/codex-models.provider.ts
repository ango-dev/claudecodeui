import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { createCodexProcessEnv, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  BedrockTarget,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  formatBedrockGeography,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * What each reasoning-effort level means, in the Codex CLI's own words (its
 * `model/list` descriptions, 0.177.4). Used for the built-in catalog, which
 * has no CLI to ask.
 */
const CODEX_EFFORT_DESCRIPTIONS: Record<string, string> = {
  low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth for everyday tasks',
  high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth for complex problems',
  max: 'Maximum reasoning depth for the hardest problems',
  ultra: 'Maximum reasoning with automatic task delegation',
  persistent: 'Keep working on long-running tasks',
};

const STANDARD_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const buildStaticEffort = (defaultEffort: string, levels: string[] = STANDARD_EFFORTS): ProviderModelOption['effort'] => ({
  default: defaultEffort,
  values: levels.map((value) => ({ value, description: CODEX_EFFORT_DESCRIPTIONS[value] })),
});

/**
 * Curated Codex catalog shipped as immutable CloudCLI defaults. It stands in
 * only when the Codex CLI cannot answer `model/list` (not installed, or it
 * fails to start); otherwise the CLI's own list, which follows the signed-in
 * account, is shown (see `buildCodexModelsDefinition`).
 *
 * Chats run the bundled `@openai/codex` CLI (or the user's own Codex when it
 * is newer), which takes model metadata from its own bundled catalog
 * (`codex debug models --bundled`), from a slug-prefix match against that
 * catalog, or (signed in to ChatGPT) from OpenAI's remote catalog; anything
 * else runs on fallback metadata. So every entry must be one of the bundled
 * catalog's exact slugs, which codex-models.test.ts checks. Taken from the
 * bundled catalog of 0.177.4, where GPT-6.3 Astra became the default; the
 * newest model of each family (Astra, Sol, Terra, Luna) is in the quick list
 * and every earlier one under "More models".
 */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gpt-6.3-astra',
      label: 'GPT-6.3 Astra',
      description: 'Our most capable and intuitive model.',
      effort: buildStaticEffort('low', [...STANDARD_EFFORTS, 'persistent']),
    },
    {
      value: 'gpt-6.2-sol',
      label: 'GPT-6.2 Sol',
      description: 'Fast, go-to model for coding and everyday work.',
      effort: buildStaticEffort('low'),
    },
    {
      value: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      description: 'Efficient model that excels at visual understanding and computer use.',
      effort: buildStaticEffort('low'),
    },
    {
      value: 'gpt-6-luna',
      label: 'GPT-6 Luna',
      description: 'Fast and affordable model for easier tasks.',
      effort: buildStaticEffort('medium', ['low', 'medium', 'high', 'xhigh', 'max']),
    },
    {
      value: 'gpt-6.2-astra',
      label: 'GPT-6.2 Astra',
      description: 'Previous generation model for complex coding and professional work.',
      group: 'more',
      effort: buildStaticEffort('low'),
    },
    {
      value: 'gpt-6.1-sol',
      label: 'GPT-6.1 Sol',
      description: 'Previous generation model for coding and everyday work.',
      group: 'more',
      effort: buildStaticEffort('low'),
    },
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Previous generation model for complex coding and professional work.',
      group: 'more',
      effort: buildStaticEffort('low'),
    },
    {
      value: 'gpt-6-sol',
      label: 'GPT-6 Sol',
      description: 'Legacy model for coding and everyday work.',
      group: 'more',
      effort: buildStaticEffort('medium'),
    },
    {
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Legacy model for coding and everyday work.',
      group: 'more',
      effort: buildStaticEffort('low'),
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      description: 'Legacy balanced model for agentic coding.',
      group: 'more',
      effort: buildStaticEffort('medium'),
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      description: 'Legacy fast model for simpler tasks.',
      group: 'more',
      effort: buildStaticEffort('medium', ['low', 'medium', 'high', 'xhigh', 'max']),
    },
    {
      value: 'gpt-5.5',
      label: 'GPT-5.5',
      description: 'Legacy coding model.',
      group: 'more',
      effort: buildStaticEffort('medium', ['low', 'medium', 'high', 'xhigh']),
    },
  ],
  DEFAULT: 'gpt-6.3-astra',
};

/** A successful `model/list` is reused this long; the catalog changes rarely. */
const CLI_MODELS_CACHE_TTL_MS = 30 * 60_000;
/** After a failure (no CLI, it would not start) the built-in catalog is used, and the CLI asked again after this long. */
const CLI_MODELS_FAILURE_RETRY_MS = 60_000;

let cliModelsCache: { value: unknown[] | null; expiresAt: number } | null = null;
let cliModelsInFlight: Promise<unknown[] | null> | null = null;

/**
 * The CLI's `model/list`, cached for this process. Resolves to null, never
 * rejects, when the CLI cannot answer, so the caller falls back to the
 * built-in catalog. `refresh` skips the cache (the models refresh action).
 */
const loadCodexCliModels = (refresh = false): Promise<unknown[] | null> => {
  // Under `node --test` a route test must not start the real CLI; the static
  // catalog stands in, as it does on a machine without Codex. The Claude
  // models provider guards its CLI lookup the same way.
  if (process.env.NODE_TEST_CONTEXT) {
    return Promise.resolve(null);
  }
  if (!refresh && cliModelsCache && cliModelsCache.expiresAt > Date.now()) {
    return Promise.resolve(cliModelsCache.value);
  }
  // Settles to null rather than rejecting, and always clears the in-flight
  // promise: a rejection kept here would be served to every caller until a
  // restart.
  cliModelsInFlight ??= codexAppServer.listModels()
    .then((models) => (models.length > 0 ? models : null))
    .catch((error: unknown) => {
      console.warn('[Codex] Could not read the CLI model list:', error instanceof Error ? error.message : error);
      return null;
    })
    .then((value) => {
      cliModelsCache = { value, expiresAt: Date.now() + (value ? CLI_MODELS_CACHE_TTL_MS : CLI_MODELS_FAILURE_RETRY_MS) };
      cliModelsInFlight = null;
      return value;
    });
  return cliModelsInFlight;
};

/** "GPT-6.3-Astra" (the CLI's display name) reads "GPT-6.3 Astra", the way OpenAI's docs write it. */
const readableCodexModelName = (displayName: string): string =>
  displayName.replace(/^(GPT-\d+(?:\.\d+)*)-(?=[A-Za-z])/, '$1 ');

/** A `gpt-<version>-<family>` slug's family and version ("gpt-6.2-sol" is sol 6.2), or null for any other id. */
const parseCodexModelFamily = (model: string): { family: string; version: number[] } | null => {
  const match = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/i.exec(model);
  return match ? { family: match[2].toLowerCase(), version: match[1].split('.').map(Number) } : null;
};

const compareVersions = (left: number[], right: number[]): number => {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

/**
 * Builds the picker catalog from the CLI's `model/list` answer (`v2/Model`
 * rows). Labels, descriptions and effort levels (with their descriptions and
 * the model's default level) are the CLI's own. The quick list keeps the
 * newest model of each family (`gpt-6.3-astra` over `gpt-6.2-astra`) plus the
 * CLI's default; every other model, and every model the CLI marks with an
 * `upgrade` to a newer one, goes under "More models", in the CLI's order.
 * DEFAULT is config.toml's `model` when the list has it, else the model the
 * CLI marks `isDefault`. null when the answer holds no usable model.
 *
 * Exported for tests.
 */
export function buildCodexModelsDefinition(
  models: unknown[],
  configuredModel?: string,
): ProviderModelsDefinition | null {
  type ParsedModel = { option: ProviderModelOption; isDefault: boolean; upgrade: boolean };
  const parsed: ParsedModel[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    const model = readObjectRecord(entry);
    const id = readOptionalString(model?.model) ?? readOptionalString(model?.id);
    if (!model || !id || model.hidden === true || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const efforts: unknown = model.supportedReasoningEfforts;
    const effortValues = (Array.isArray(efforts) ? efforts : [])
      .map((level) => {
        const record = readObjectRecord(level);
        const value = readOptionalString(record?.reasoningEffort);
        const description = readOptionalString(record?.description);
        return value ? { value, ...(description ? { description } : {}) } : null;
      })
      .filter((level): level is { value: string; description?: string } => level !== null);
    const defaultEffort = readOptionalString(model.defaultReasoningEffort);
    const description = readOptionalString(model.description);

    parsed.push({
      option: {
        value: id,
        label: readableCodexModelName(readOptionalString(model.displayName) ?? id),
        ...(description ? { description } : {}),
        ...(effortValues.length > 0
          ? {
            effort: {
              ...(defaultEffort && effortValues.some((level) => level.value === defaultEffort) ? { default: defaultEffort } : {}),
              values: effortValues,
            },
          }
          : {}),
      },
      isDefault: model.isDefault === true,
      upgrade: Boolean(readOptionalString(model.upgrade)),
    });
  }
  if (parsed.length === 0) {
    return null;
  }

  // The newest current (not upgrade-flagged) model of each family.
  const newestByFamily = new Map<string, { value: string; version: number[] }>();
  for (const { option, upgrade } of parsed) {
    const family = parseCodexModelFamily(option.value);
    if (!family || upgrade) {
      continue;
    }
    const newest = newestByFamily.get(family.family);
    if (!newest || compareVersions(family.version, newest.version) > 0) {
      newestByFamily.set(family.family, { value: option.value, version: family.version });
    }
  }
  const quickValues = new Set([...newestByFamily.values()].map((entry) => entry.value));
  const cliDefault = parsed.find((entry) => entry.isDefault)?.option.value;
  if (cliDefault) {
    quickValues.add(cliDefault);
  }
  // A list with no `gpt-<version>-<family>` model at all (a custom model
  // provider) keeps every model in the quick list rather than hiding them all.
  if (quickValues.size === 0) {
    parsed.forEach((entry) => quickValues.add(entry.option.value));
  }

  const quick = parsed.filter((entry) => quickValues.has(entry.option.value)).map((entry) => entry.option);
  const more = parsed
    .filter((entry) => !quickValues.has(entry.option.value))
    .map((entry) => ({ ...entry.option, group: 'more' as const }));
  const options = [...quick, ...more];

  return {
    OPTIONS: options,
    DEFAULT: options.find((option) => option.value === configuredModel)?.value
      ?? cliDefault
      ?? options[0].value,
  };
}

const CODEX_CONFIG_PATH = path.join(os.homedir(), '.codex', 'config.toml');

const CODEX_CLI_CATALOG_TIMEOUT_MS = 30_000;
// The catalog holds each model's base instructions and runs to several hundred kilobytes.
const CODEX_CLI_CATALOG_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Asks the Codex CLI for its model catalog, as parsed JSON. Under a Bedrock
 * model provider the CLI answers with the ids that provider takes. It reads
 * them from a table it ships: the answer is the same in every Region and for
 * every account, and says nothing about what Bedrock has.
 */
const readCodexCliCatalog = (): Promise<unknown> => new Promise((resolve, reject) => {
  const cli = resolveCodexCli();
  if (!cli) {
    reject(new Error('The Codex CLI is not installed.'));
    return;
  }

  const child = execFile(
    cli.executablePath,
    ['debug', 'models'],
    {
      cwd: os.homedir(),
      env: createCodexProcessEnv(cli),
      timeout: CODEX_CLI_CATALOG_TIMEOUT_MS,
      maxBuffer: CODEX_CLI_CATALOG_MAX_BYTES,
    },
    (error, stdout) => {
      if (error) {
        reject(new Error(`The Codex CLI could not list its models: ${error.message.split('\n')[0]}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('The Codex CLI printed a model list that is not JSON.'));
      }
    },
  );
  child.stdin?.end();
});

/**
 * Maps the Codex CLI's catalog to model options, keeping the models Bedrock
 * reports as available. `availableIds` is null when Bedrock could not be
 * asked, and every model the CLI lists is then kept.
 *
 * Label and description come from the built-in catalog's row of the same
 * model, where it has one. The label of an inference profile names its
 * geography. The effort levels are the CLI's own.
 */
const buildCodexBedrockModelOptions = (
  cliCatalog: unknown,
  availableIds: Set<string> | null,
): ProviderModelOption[] => {
  const models: unknown = readObjectRecord(cliCatalog)?.models;
  const options: ProviderModelOption[] = [];
  for (const entry of Array.isArray(models) ? models : []) {
    const model = readObjectRecord(entry);
    const id = readOptionalString(model?.slug);
    if (!id || model?.visibility !== 'list' || (availableIds && !availableIds.has(id))) {
      continue;
    }

    // `openai.gpt-6-sol` and `us.openai.gpt-6-sol` are both the built-in `gpt-6-sol`.
    const vendorIndex = id.indexOf('openai.');
    const builtInId = vendorIndex === -1 ? id : id.slice(vendorIndex + 'openai.'.length);
    const builtIn = CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === builtInId);
    const label = builtIn?.label ?? readOptionalString(model?.display_name) ?? id;
    const geography = formatBedrockGeography(id, 'openai');
    const description = builtIn?.description ?? readOptionalString(model?.description);
    const effortLevels: unknown = model?.supported_reasoning_levels;
    const effortValues = (Array.isArray(effortLevels) ? effortLevels : [])
      .map((level) => readOptionalString(readObjectRecord(level)?.effort))
      .filter((value): value is string => Boolean(value));
    const defaultEffort = readOptionalString(model?.default_reasoning_level);
    options.push({
      value: id,
      label: geography ? `${label} (${geography})` : label,
      ...(description ? { description } : {}),
      ...(effortValues.length > 0
        ? {
          effort: {
            ...(defaultEffort ? { default: defaultEffort } : {}),
            values: effortValues.map((value) => ({ value })),
          },
        }
        : {}),
    });
  }
  return options;
};

/** The neighbours this adapter reads Amazon Bedrock through, replaceable in tests. */
type CodexProviderModelsDependencies = {
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readCliCatalog?: () => Promise<unknown>;
  readConfiguredModel?: () => Promise<string | undefined>;
  /** The CLI's `model/list` rows, or null when it cannot answer; `refresh` skips any cache. */
  listCliModels?: (refresh: boolean) => Promise<unknown[] | null>;
};

/** The `model` of ~/.codex/config.toml, which the CLI runs when a chat names none. */
const readCodexConfiguredModel = async (): Promise<string | undefined> => {
  try {
    const raw = await readFile(CODEX_CONFIG_PATH, 'utf8');
    return readOptionalString(readObjectRecord(TOML.parse(raw))?.model);
  } catch {
    return undefined;
  }
};

/** Provider registry model adapter for the Codex model catalog (the CLI's own, or the built-in one) and active config. */
export class CodexProviderModels implements IProviderModels {
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly readCliCatalog: () => Promise<unknown>;
  private readonly readConfiguredModel: () => Promise<string | undefined>;
  private readonly listCliModels: (refresh: boolean) => Promise<unknown[] | null>;

  constructor(dependencies: CodexProviderModelsDependencies = {}) {
    this.readBedrockTarget = dependencies.readBedrockTarget
      ?? (() => new CodexProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = dependencies.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.readCliCatalog = dependencies.readCliCatalog ?? readCodexCliCatalog;
    this.readConfiguredModel = dependencies.readConfiguredModel ?? readCodexConfiguredModel;
    this.listCliModels = dependencies.listCliModels ?? loadCodexCliModels;
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Asks the CLI (or Amazon Bedrock) for its models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The CLI's own `model/list` (the signed-in account's models), or the
   * built-in catalog when the CLI cannot answer. While config.toml selects a
   * Bedrock model provider, the models the CLI lists for that provider and
   * Bedrock reports as available instead. The built-in ids are OpenAI's own
   * and Bedrock takes none of them. They stand in only when the CLI cannot
   * list its models at all.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      const cliModels = await this.listCliModels(refresh);
      const fromCli = cliModels ? buildCodexModelsDefinition(cliModels, await this.readConfiguredModel()) : null;
      return fromCli ?? CODEX_PREDEFINED_MODELS;
    }

    const { options, source } = await this.loadBedrockCatalog({
      provider: 'codex',
      target,
      refresh,
      build: async (bedrock) => {
        const cliCatalog = await this.readCliCatalog();
        try {
          const availableIds = target.endpoint === 'mantle'
            ? await bedrock.listMantleModelIds()
            : (await bedrock.listInferenceProfiles()).map((profile) => profile.id);
          return { options: buildCodexBedrockModelOptions(cliCatalog, new Set(availableIds)) };
        } catch (error) {
          // The CLI's list still names ids its Bedrock provider takes.
          return {
            options: buildCodexBedrockModelOptions(cliCatalog, null),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
    if (!options) {
      return { ...CODEX_PREDEFINED_MODELS, BEDROCK: source };
    }

    const configuredModel = await this.readConfiguredModel();
    return {
      OPTIONS: options,
      DEFAULT: options.find((option) => option.value === configuredModel)?.value ?? options[0].value,
      BEDROCK: source,
    };
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    const model = await this.readConfiguredModel();
    return model ? { model } : buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
