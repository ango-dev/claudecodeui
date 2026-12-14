import express from 'express';
import type { Request, Response } from 'express';

import { notificationChannelEndpointsDb, notificationPreferencesDb } from '@/modules/database/index.js';
import {
  DISCORD_CHANNEL,
  discordNotificationsService,
} from '@/modules/notifications/services/discord-notifications.service.js';
import {
  WEBHOOK_CHANNEL,
  webhookNotificationsService,
} from '@/modules/notifications/services/webhook-notifications.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function sanitizeEndpoint(endpoint: any) {
  // Signing secrets (webhook channel) are write-only: shown once when
  // generated, never returned again. The Discord token is stored under the
  // same key, although these routes refuse that channel outright.
  const metadata = notificationChannelEndpointsDb.parseMetadata(endpoint.metadata_json);
  delete metadata.secret;
  return {
    id: endpoint.id,
    channel: endpoint.channel,
    endpointId: endpoint.endpoint_id,
    label: endpoint.label,
    metadata,
    enabled: Boolean(endpoint.enabled),
    lastSeenAt: endpoint.last_seen_at,
    createdAt: endpoint.created_at,
    updatedAt: endpoint.updated_at,
  };
}

function readUserId(req: express.Request): number {
  const userId = Number((req as any).user?.id);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('Authenticated user is missing');
  }
  return userId;
}

// The webhook channel is configured only through its own routes below, which
// validate the URL and keep the signing secret out of responses.
function isWebhookChannel(channel: unknown): boolean {
  return readText(channel) === WEBHOOK_CHANNEL;
}

const WEBHOOK_CHANNEL_REFUSAL = { error: 'Use /api/notifications/webhook for the webhook channel' };

// The Discord channel likewise, and it is not even listed: its webhook URL is
// a credential that only its own routes may handle.
function isDiscordChannel(channel: unknown): boolean {
  return readText(channel) === DISCORD_CHANNEL;
}

const DISCORD_CHANNEL_REFUSAL = { error: 'Use /api/notifications/discord for the Discord channel' };

function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new AppError(`${field} must be a boolean.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return value;
}

function updateChannelPreference(userId: number, channel: string): unknown {
  const currentPrefs = notificationPreferencesDb.getPreferences(userId);
  const hasEnabledEndpoint = notificationChannelEndpointsDb.getEnabledEndpoints(userId, channel).length > 0;
  return notificationPreferencesDb.updatePreferences(userId, {
    ...currentPrefs,
    channels: { ...currentPrefs.channels, [channel]: hasEnabledEndpoint },
  });
}

router.get('/endpoints', (req, res) => {
  try {
    const channel = readText(req.query.channel);
    if (!channel) {
      return res.status(400).json({ error: 'channel is required' });
    }
    if (isDiscordChannel(channel)) {
      return res.status(400).json(DISCORD_CHANNEL_REFUSAL);
    }

    const userId = readUserId(req);
    const endpoints = notificationChannelEndpointsDb
      .getEndpoints(userId, channel)
      .map(sanitizeEndpoint);
    return res.json({ success: true, endpoints });
  } catch (error) {
    console.error('Error fetching notification endpoints:', error);
    return res.status(500).json({ error: 'Failed to fetch notification endpoints' });
  }
});

router.post('/endpoints/current', (req, res) => {
  try {
    const { channel, endpointId, label, metadata = {}, enabled = true } = req.body || {};
    const normalizedChannel = readText(channel);
    const normalizedEndpointId = readText(endpointId);
    if (!normalizedChannel || !normalizedEndpointId) {
      return res.status(400).json({ error: 'channel and endpointId are required' });
    }
    if (isWebhookChannel(normalizedChannel)) {
      return res.status(400).json(WEBHOOK_CHANNEL_REFUSAL);
    }
    if (isDiscordChannel(normalizedChannel)) {
      return res.status(400).json(DISCORD_CHANNEL_REFUSAL);
    }

    const userId = readUserId(req);
    const endpoint = notificationChannelEndpointsDb.upsertEndpoint({
      userId,
      channel: normalizedChannel,
      endpointId: normalizedEndpointId,
      label,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      enabled: enabled !== false,
    });

    const preferences = updateChannelPreference(userId, normalizedChannel);
    return res.json({ success: true, endpoint: sanitizeEndpoint(endpoint), preferences });
  } catch (error) {
    console.error('Error registering notification endpoint:', error);
    return res.status(500).json({ error: 'Failed to register notification endpoint' });
  }
});

router.patch('/endpoints/:channel/:endpointId', (req, res) => {
  try {
    const { channel, endpointId } = req.params;
    const { enabled } = req.body || {};
    if (isWebhookChannel(channel)) {
      return res.status(400).json(WEBHOOK_CHANNEL_REFUSAL);
    }
    if (isDiscordChannel(channel)) {
      return res.status(400).json(DISCORD_CHANNEL_REFUSAL);
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean' });
    }

    const userId = readUserId(req);
    const updated = notificationChannelEndpointsDb.setEndpointEnabled(userId, channel, endpointId, enabled);
    if (!updated) {
      return res.status(404).json({ error: 'Notification endpoint not found' });
    }

    const endpoint = notificationChannelEndpointsDb.getEndpoint(userId, channel, endpointId);
    const preferences = updateChannelPreference(userId, channel);
    return res.json({ success: true, endpoint: endpoint ? sanitizeEndpoint(endpoint) : null, preferences });
  } catch (error) {
    console.error('Error updating notification endpoint:', error);
    return res.status(500).json({ error: 'Failed to update notification endpoint' });
  }
});

router.delete('/endpoints/:channel/:endpointId', (req, res) => {
  try {
    const { channel, endpointId } = req.params;
    if (isWebhookChannel(channel)) {
      return res.status(400).json(WEBHOOK_CHANNEL_REFUSAL);
    }
    if (isDiscordChannel(channel)) {
      return res.status(400).json(DISCORD_CHANNEL_REFUSAL);
    }
    const userId = readUserId(req);
    const removed = notificationChannelEndpointsDb.removeEndpoint(userId, channel, endpointId);
    if (!removed) {
      return res.status(404).json({ error: 'Notification endpoint not found' });
    }

    const preferences = updateChannelPreference(userId, channel);
    return res.json({ success: true, preferences });
  } catch (error) {
    console.error('Error removing notification endpoint:', error);
    return res.status(500).json({ error: 'Failed to remove notification endpoint' });
  }
});

// ---------------------------------------------------------------------------
// Webhook channel (Settings > Notifications > Webhook)
// ---------------------------------------------------------------------------

router.get(
  '/webhook',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ webhook: webhookNotificationsService.getConfig(readUserId(req)) }));
  }),
);

router.put(
  '/webhook',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.url !== 'string') {
      throw new AppError('url is required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    const webhook = webhookNotificationsService.saveConfig(readUserId(req), {
      url: body.url,
      allowHttp: readOptionalBoolean(body.allowHttp, 'allowHttp'),
      enabled: readOptionalBoolean(body.enabled, 'enabled'),
    });
    res.json(createApiSuccessResponse({ webhook }));
  }),
);

router.delete(
  '/webhook',
  asyncHandler(async (req: Request, res: Response) => {
    const removed = webhookNotificationsService.removeConfig(readUserId(req));
    res.json(createApiSuccessResponse({ removed }));
  }),
);

router.post(
  '/webhook/secret',
  asyncHandler(async (req: Request, res: Response) => {
    // The only response that ever carries the secret.
    res.json(createApiSuccessResponse(webhookNotificationsService.createSecret(readUserId(req))));
  }),
);

router.delete(
  '/webhook/secret',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ webhook: webhookNotificationsService.removeSecret(readUserId(req)) }));
  }),
);

router.post(
  '/webhook/test',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await webhookNotificationsService.sendTestEvent(readUserId(req))));
  }),
);

// ---------------------------------------------------------------------------
// Discord channel (Settings > Notifications > Discord)
// ---------------------------------------------------------------------------

const DISCORD_EVENT_FIELDS = ['completed', 'failed', 'cancelled', 'background', 'decision'] as const;
const DISCORD_MENTION_FIELDS = ['decision', 'failed'] as const;

/** Reads an object of optional booleans with known keys; other keys are refused. */
function readBooleanSelection<K extends string>(value: unknown, keys: readonly K[], field: string): Partial<Record<K, boolean>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(`${field} must be an object.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  const selection: Partial<Record<K, boolean>> = {};
  for (const [key, flag] of Object.entries(value)) {
    if (!(keys as readonly string[]).includes(key) || typeof flag !== 'boolean') {
      throw new AppError(`${field}.${key} is not a known boolean option.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    selection[key as K] = flag;
  }
  return selection;
}

function readOptionalText(value: unknown, field: string, nullable = false): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null && nullable) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new AppError(`${field} must be a string.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return value;
}

router.get(
  '/discord',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ discord: discordNotificationsService.getConfig(readUserId(req)) }));
  }),
);

router.put(
  '/discord',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const discord = discordNotificationsService.saveConfig(readUserId(req), {
      url: readOptionalText(body.url, 'url') ?? undefined,
      enabled: readOptionalBoolean(body.enabled, 'enabled'),
      events: readBooleanSelection(body.events, DISCORD_EVENT_FIELDS, 'events'),
      includeNames: readOptionalBoolean(body.includeNames, 'includeNames'),
      includeReplyPreview: readOptionalBoolean(body.includeReplyPreview, 'includeReplyPreview'),
      mentionUserId: readOptionalText(body.mentionUserId, 'mentionUserId', true),
      mentionOn: readBooleanSelection(body.mentionOn, DISCORD_MENTION_FIELDS, 'mentionOn'),
    });
    res.json(createApiSuccessResponse({ discord }));
  }),
);

router.delete(
  '/discord',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ removed: discordNotificationsService.removeConfig(readUserId(req)) }));
  }),
);

router.post(
  '/discord/test',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await discordNotificationsService.sendTestMessage(readUserId(req))));
  }),
);

export default router;
