#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import compression from 'compression';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import { closeMemoryWatchdog, initializeMemoryWatchdog, memoryWatchdogRoutes } from '@/modules/memory-watchdog/index.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    providerRuntimeService,
    reapOrphanedOpenCodeServers,
} from '@/modules/providers/index.js';
import { chatRunRegistry, createWebSocketServer } from '@/modules/websocket/index.js';
import {
    collectInterruptedRuns,
    initializeInFlightRunTracking,
    isServerShuttingDown,
    markServerShuttingDown,
    recoverInterruptedRuns,
    waitForAgentNetwork,
} from '@/modules/run-recovery/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { agentQuestionsMcpRoutes } from './modules/agent-questions/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule, keepAwakeService } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import { promptPresetsRoutes } from './modules/prompt-presets/index.js';
import {
    chatSchedulesRoutes,
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { filePlacesRoutes } from './modules/file-places/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush, setNotificationReplyResolver, setNotificationRunResolver } from './modules/notifications/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const queryAntigravity = providerRuntimeService.getRunner('antigravity');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
    queryAntigravity,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));
// Run lifecycle notifications (Discord, webhook) dedupe per chat run, so
// back-to-back turns of one session are each reported.
setNotificationRunResolver((appSessionId: string) => chatRunRegistry.getRun(appSessionId)?.runId ?? null);
// Discord previews a finished run's reply (or a failed run's error) from what
// the run's frames last said.
setNotificationReplyResolver((appSessionId: string) => chatRunRegistry.getRunReply(appSessionId));

createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));

// A plugin's RPC answer is proxied as the plugin writes it, and may be a stream.
const PLUGIN_RPC_PATH = /^\/api\/plugins\/[^/]+\/rpc\//;

/**
 * Server-sent event streams (clone progress, conversation search, `/api/agent`
 * with stream=true) and proxied plugin RPC responses must reach the client as
 * they are written; a compressor would hold their writes back in its buffer.
 * A range request asks for bytes of the file as stored, so it is answered
 * as is. Everything else uses the package's default test (compressible types
 * only; already-encoded responses are left alone).
 */
function shouldCompressResponse(req: Request, res: Response): boolean {
    const contentType = String(res.getHeader('Content-Type') ?? '');
    if (contentType.startsWith('text/event-stream') || PLUGIN_RPC_PATH.test(req.originalUrl) || req.headers.range) {
        return false;
    }
    return compression.filter(req, res);
}

// The app shell is ~1.7 MB of JavaScript and a long transcript's history is a
// megabyte of JSON; gzip cuts both by about 3-4x for anyone not on localhost
// (phones, tunnels, remote hosts). WebSocket upgrades never pass through here.
app.use(compression({ filter: shouldCompressResponse }));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Bodies are parsed only after a route's auth check, so an unauthenticated
// client cannot make the server buffer and parse a 50 MB payload. Routes that
// check credentials themselves get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// The MCP endpoint of CloudCLI's question tool, called by agents CloudCLI
// started (Antigravity). Mounted ahead of the optional API key: an agent has
// no API key, and every request must carry its own run's random bearer token,
// which reaches only that run's question card (see the agent-questions module).
app.use('/api/agent-questions-mcp', parsePublicBody, agentQuestionsMcpRoutes);

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, parseAuthenticatedBody, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// Memory watchdog settings and status (protected)
app.use('/api/memory-watchdog', authenticateToken, parseAuthenticatedBody, memoryWatchdogRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// The Files tab's other places: this computer and SFTP servers (protected)
app.use('/api/file-places', authenticateToken, parseAuthenticatedBody, filePlacesRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', parsePublicBody, browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, parseAuthenticatedBody, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, parseAuthenticatedBody, scheduledMessagesRoutes);
app.use('/api/chat-schedules', authenticateToken, parseAuthenticatedBody, chatSchedulesRoutes);

// Saved composer prompts, per user and per project (protected)
app.use('/api/prompt-presets', authenticateToken, parseAuthenticatedBody, promptPresetsRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', parsePublicBody, agentRoutes);

app.use('/api/voice', authenticateToken, parseAuthenticatedBody, voiceRoutes);

// Serve public files (like api-docs.html)
app.use(express.static(path.join(APP_ROOT, 'public')));

// Build output hashed assets: the build writes a Brotli and a gzip copy of each
// text asset beside it (vite.config.js, precompressAssets). Send the best one
// the browser accepts, so these are never compressed per request.
const DIST_ASSETS_DIRECTORY = path.join(APP_ROOT, 'dist', 'assets');
const PRECOMPRESSED_ENCODINGS = [
    { encoding: 'br', extension: '.br' },
    { encoding: 'gzip', extension: '.gz' },
] as const;

function servePrecompressedAsset(req: Request, res: Response, next: NextFunction) {
    // A range is a slice of the original file, which an encoded copy cannot
    // serve: express.static answers those.
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.path.startsWith('/assets/') || req.headers.range) {
        return next();
    }

    const assetPath = path.join(DIST_ASSETS_DIRECTORY, path.normalize(req.path.slice('/assets/'.length)));
    if (!assetPath.startsWith(DIST_ASSETS_DIRECTORY + path.sep)) {
        return next();
    }

    // acceptsEncodings honours q-values, so `br;q=0` is a refusal.
    const variant = PRECOMPRESSED_ENCODINGS.find(({ encoding, extension }) => (
        req.acceptsEncodings(encoding) === encoding && fs.existsSync(assetPath + extension)
    ));
    if (!variant) {
        return next();
    }

    // The type and caching of the original file; the body is its encoded copy.
    // Content-Encoding is set first, so the compression middleware leaves it.
    res.type(path.extname(assetPath));
    res.setHeader('Content-Encoding', variant.encoding);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(assetPath + variant.extension, (error) => {
        if (error && !res.headersSent) {
            res.removeHeader('Content-Encoding');
            next();
        }
    });
}
app.use(servePrecompressedAsset);

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  // body-parser rejects oversized or malformed bodies with a client-safe http-error.
  if (
    typeof err === 'object' && err !== null
    && 'expose' in err && err.expose === true
    && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500
    && 'type' in err && typeof err.type === 'string'
  ) {
    return res.status(err.status).json({
      success: false,
      error: {
        code: err.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        message: err.type === 'entity.too.large' ? 'Request body is too large' : 'Request body could not be parsed',
      },
    });
  }

  // Express reports other client mistakes (such as a malformed URL escape) as
  // errors carrying a 4xx status; they are not server faults, so they keep
  // that status and are not logged as crashes.
  const clientStatus = (err as { status?: unknown; statusCode?: unknown } | null)?.status
    ?? (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof clientStatus === 'number' && clientStatus >= 400 && clientStatus < 500) {
    const exposed = (err as { expose?: unknown }).expose === true && err instanceof Error;
    return res.status(clientStatus).json({
      success: false,
      error: {
        code: 'BAD_REQUEST',
        message: exposed ? err.message : 'Bad request',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Runs the previous process still had in flight are the ones its
        // restart cut off. Read them before anything can start a turn (a new
        // turn of a session replaces its row), then record every turn from now on.
        const interruptedRuns = collectInterruptedRuns();
        initializeInFlightRunTracking(providerRuntimeService);

        // Reads the saved "keep this computer awake while agents work" choice
        // before any run can start.
        keepAwakeService.initialize();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // OpenCode turn servers a killed CloudCLI process left behind keep
            // running until stopped; this is the first chance to do so.
            void reapOrphanedOpenCodeServers()
                .then((count) => {
                    if (count > 0) {
                        console.log(`${terminalTextStyles.info('[INFO]')} Stopped ${count} OpenCode server(s) left running by an earlier CloudCLI process`);
                    }
                })
                .catch((error) => {
                    console.warn('[WARN] Could not check for leftover OpenCode servers:', getErrorMessage(error));
                });

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // After a power cut this machine can be up before the network is,
            // and a turn started too early fails for good. A person's own
            // message is not held back: they see it fail and can try again.
            const networkReady = waitForAgentNetwork().catch((error) => {
                console.error('[RunRecovery] Could not check the network:', getErrorMessage(error));
            });
            // Tells each session the restart cut off what happened and,
            // unless the user turned it off, resumes it, one at a time. A
            // message queued in one of them waits for its resumed turn.
            void recoverInterruptedRuns(interruptedRuns, { runtime: providerRuntimeService, networkReady }).catch((error) => {
                console.error('[RunRecovery] Could not recover interrupted sessions:', getErrorMessage(error));
            });
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            void networkReady.then(() => {
                if (!isServerShuttingDown()) {
                    initializeScheduledMessageDispatcher(providerRuntimeService);
                }
            });
            // Warns, and at worst stops, the session process using the most
            // memory before the kernel's OOM killer picks a victim (Linux only).
            initializeMemoryWatchdog(providerRuntimeService);

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        await closeSessionsWatcher();
        closeScheduledMessageDispatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            // First, before anything can settle: the runs this shutdown cuts
            // off (agents stopped with the service, runs ending as the process
            // exits) keep their in-flight rows, so the next boot resumes them.
            // A user's stop deletes its row; this must not look like one.
            markServerShuttingDown();
            closeMemoryWatchdog();
            keepAwakeService.shutdown();
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
