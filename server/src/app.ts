import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import { ClonerDatabase, type DatabaseOptions } from './db/database.js';
import { createSessionsRouter } from './routes/sessions.js';
import { createInterviewRouter } from './routes/interview.js';
import { createAgentsRouter } from './routes/agents.js';
import { createSettingsRouter } from './routes/settings.js';
import { createAdminRouter } from './routes/admin.js';
import { createSandboxSystemsRouter } from './routes/sandboxSystems.js';
import { createAuthRouter, setSessionCookie } from './routes/auth.js';
import { createMcpDemoRouter } from './routes/mcpDemo.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createWorkerRouter } from './routes/worker.js';
import {
  extractWorkerTokenFromRequest,
  getAuthMode,
  resolveVerifiedActor,
  type WorkerAuthenticatedRequest,
} from './services/actorContext.js';
import {
  assertMasterKeyReady,
  getEncryptionStatus,
  getSessionIdleTimeoutSec,
} from './services/cryptoService.js';
import {
  createRateLimiter,
  securityHeadersMiddleware,
} from './services/securityMiddleware.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

export interface CreatedApp {
  app: Express;
  db: ClonerDatabase;
}

const PUBLIC_API_PREFIXES = [
  '/api/health',
  '/api/live',
  '/api/ready',
  '/api/auth/login',
  '/api/auth/demo-switch',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/oidc/',
  '/api/webhooks/',
];

function isPublicApiPath(reqPath: string): boolean {
  return PUBLIC_API_PREFIXES.some(
    (prefix) => reqPath === prefix || reqPath.startsWith(prefix)
  );
}

function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // same-origin / curl / Electron desktop shell
  const envOrigins = (process.env.ECHOFORM_CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (envOrigins.includes(origin)) return true;

  if (process.env.NODE_ENV !== 'production') {
    if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)) {
      return true;
    }
  }
  return false;
}

function configureTrustProxy(app: Express): void {
  const raw = process.env.ECHOFORM_TRUST_PROXY?.trim();
  if (!raw) return;
  const lower = raw.toLowerCase();
  if (lower === 'true') {
    app.set('trust proxy', true);
  } else if (lower === 'false') {
    app.set('trust proxy', false);
  } else if (/^\d+$/.test(raw)) {
    app.set('trust proxy', Number(raw));
  } else {
    app.set('trust proxy', raw);
  }
}

export async function createApp(options: DatabaseOptions = {}): Promise<CreatedApp> {
  // Fail fast in production if ECHOFORM_MASTER_KEY / _FILE is missing
  assertMasterKeyReady();

  const db = await ClonerDatabase.open(options);
  const app = express();

  app.disable('x-powered-by');
  configureTrustProxy(app);

  // Request correlation ID & structured JSON access logging
  app.use((req, res, next) => {
    const incomingId = req.header('x-request-id')?.trim();
    const requestId =
      incomingId && SAFE_REQUEST_ID_REGEX.test(incomingId)
        ? incomingId
        : crypto.randomUUID();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startNs = process.hrtime.bigint();
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (!isTest) {
      res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
        const cleanPath = (req.originalUrl || req.url || '/').split('?')[0];
        const entry = {
          level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
          type: 'http_access',
          ts: new Date().toISOString(),
          requestId,
          method: req.method,
          path: cleanPath,
          status: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
          ip: req.ip || req.socket.remoteAddress || 'unknown',
        };
        if (res.statusCode >= 500) {
          console.error(JSON.stringify(entry));
        } else {
          console.log(JSON.stringify(entry));
        }
      });
    }
    next();
  });

  app.use(securityHeadersMiddleware);
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, isAllowedCorsOrigin(origin));
      },
      credentials: true,
    })
  );

  // Capture raw request bytes for exact HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '25mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

  // Sliding-window API rate limiter (300 req/min per IP; skipped cleanly in Vitest/test mode)
  app.use(
    '/api',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: 300,
      keyPrefix: 'api-general',
    })
  );

  // Kubernetes / Docker liveness probe
  app.get('/api/live', (_req, res) => {
    res.json({
      ok: true,
      status: 'live',
      timestamp: new Date().toISOString(),
    });
  });

  // Kubernetes / Docker readiness probe
  app.get('/api/ready', async (_req, res, next) => {
    try {
      const dbOk = await db.ping();
      const enc = getEncryptionStatus();
      if (!dbOk) {
        res.status(503).json({
          ok: false,
          status: 'not_ready',
          db: 'disconnected',
          databaseDialect: db.dialect,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      res.json({
        ok: true,
        status: 'ready',
        db: 'connected',
        databaseDialect: db.dialect,
        version: '3.0.0',
        authMode: getAuthMode(),
        encryptionAtRest: enc.enabled,
        encryptionAlgorithm: enc.algorithm,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  // Health endpoint: minimal `{ ok, status, timestamp }` when unauthenticated in enforced mode
  app.get('/api/health', async (req, res, next) => {
    try {
      if (getAuthMode() === 'enforced') {
        const actor = await resolveVerifiedActor(req, db);
        if (!actor.authenticated) {
          res.json({
            ok: true,
            status: 'ok',
            timestamp: new Date().toISOString(),
          });
          return;
        }
      }
      const [settings, counts] = await Promise.all([db.getPublicSettings(), db.getCounts()]);
      res.json({
        ok: true,
        brand: 'Echoform',
        version: '3.0.0',
        databaseDialect: db.dialect,
        activeProvider: settings.activeProvider,
        sessionCount: counts.sessionCount,
        agentCount: counts.agentCount,
        connectorCount: counts.connectorCount,
        pendingApprovalCount: counts.pendingApprovalCount,
      });
    } catch (err) {
      next(err);
    }
  });

  // Static media uploads (keyframes, video, audio narration, voice answers) — AUTHENTICATED in enforced mode
  app.use(
    '/uploads',
    async (req, res, next) => {
      try {
        if (getAuthMode() === 'enforced') {
          const actor = await resolveVerifiedActor(req, db);
          if (!actor.authenticated) {
            res.status(401).json({
              error: 'Authentication required to access uploaded media assets.',
            });
            return;
          }
          if (actor.mustChangePassword) {
            res.status(403).json({
              error: 'Password change required before accessing uploaded media assets.',
              code: 'PASSWORD_CHANGE_REQUIRED',
            });
            return;
          }
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    express.static(db.uploadsDir, {
      dotfiles: 'deny',
      maxAge: 0,
      setHeaders: (res) => {
        res.setHeader(
          'Cross-Origin-Resource-Policy',
          process.env.NODE_ENV === 'production' ? 'same-origin' : 'same-site'
        );
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox"
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
      },
    })
  );

  // Enforce signed HttpOnly cookie authentication (verified against live DB + tokenVersion + idle timeout),
  // dedicated worker API tokens on /api/worker/jobs*, and sliding idle timeout refresh on active cookies.
  app.use('/api', async (req, res, next) => {
    try {
      const fullPath = `/api${req.path}`;
      const isWorkerJobsPath =
        fullPath === '/api/worker/jobs' || fullPath.startsWith('/api/worker/jobs/');

      if (isWorkerJobsPath) {
        const rawWorkerToken = extractWorkerTokenFromRequest(req);
        if (rawWorkerToken) {
          const verifiedToken = await db.verifyWorkerToken(rawWorkerToken);
          if (!verifiedToken || !verifiedToken.scopes.some((s) => s === 'worker:jobs' || s === '*')) {
            res.status(401).json({
              error: 'Invalid, expired, or revoked worker API token.',
            });
            return;
          }
          (req as WorkerAuthenticatedRequest).workerToken = verifiedToken;
          next();
          return;
        }
      }

      const authMode = getAuthMode();
      const actor = await resolveVerifiedActor(req, db);

      // Refresh sliding idle window for active cookie sessions (never extending absolute expiry)
      if (
        actor.authenticated &&
        actor.authSource === 'cookie' &&
        fullPath !== '/api/auth/logout' &&
        fullPath !== '/api/auth/change-password'
      ) {
        const nowSec = Math.floor(Date.now() / 1000);
        const idleTimeoutSec = getSessionIdleTimeoutSec();
        const remainingIdle = (actor.sessionIdleExp ?? nowSec) - nowSec;
        if (idleTimeoutSec - remainingIdle >= 60) {
          const dbUser = await db.getUserById(actor.id);
          if (dbUser && dbUser.active) {
            setSessionCookie(req, res, dbUser, dbUser.tokenVersion, {
              absoluteExp: actor.sessionExp,
              jti: actor.sessionJti,
            });
          }
        }
      }

      if (authMode !== 'enforced') {
        next();
        return;
      }
      if (isPublicApiPath(fullPath)) {
        next();
        return;
      }
      if (!actor.authenticated) {
        res.status(401).json({
          error: 'Authentication required. Sign in via POST /api/auth/login to obtain a session cookie.',
        });
        return;
      }
      if (actor.mustChangePassword && fullPath !== '/api/auth/change-password') {
        res.status(403).json({
          error:
            'Password change required before accessing the API. Call POST /api/auth/change-password.',
          code: 'PASSWORD_CHANGE_REQUIRED',
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  });

  // Core & v3 API routers
  app.use('/api/auth', createAuthRouter(db));
  app.use('/api/mcp', createMcpDemoRouter(db));
  app.use('/api/webhooks', createWebhooksRouter(db));
  app.use('/api/worker', createWorkerRouter(db));
  app.use('/api/sessions', createSessionsRouter(db));
  app.use('/api/sessions', createInterviewRouter(db));
  app.use('/api/agents', createAgentsRouter(db));
  app.use('/api/settings', createSettingsRouter(db));
  app.use('/api/admin', createAdminRouter(db));
  app.use('/api/sandbox-systems', createSandboxSystemsRouter(db));

  // Unknown /api/* routes return JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Serve built web/dist in production single-port mode if present
  const webDistDir = path.resolve(REPO_ROOT, 'web', 'dist');
  const webIndexPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(webIndexPath)) {
    app.use(express.static(webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
        next();
        return;
      }
      res.sendFile(webIndexPath);
    });
  }

  // Centralized error handler (never leaks raw internal errors on 5xx)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = (req as Request & { requestId?: string }).requestId;

    if (err instanceof multer.MulterError) {
      res.status(400).json({ error: `Upload error: ${err.message}`, requestId });
      return;
    }
    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      res.status(400).json({ error: 'Malformed JSON request body', requestId });
      return;
    }

    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;

    if (status >= 500) {
      console.error(
        JSON.stringify({
          level: 'error',
          type: 'unhandled_server_error',
          ts: new Date().toISOString(),
          requestId,
          path: (req.originalUrl || req.url || '/').split('?')[0],
          message: err instanceof Error ? err.message : String(err),
        })
      );
      res.status(status).json({ error: 'Internal server error', requestId });
      return;
    }

    const message = err instanceof Error ? err.message : 'Request failed';
    res.status(status).json({ error: message, requestId });
  });

  return { app, db };
}
