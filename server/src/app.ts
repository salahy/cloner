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
import { createAuthRouter } from './routes/auth.js';
import { createMcpDemoRouter } from './routes/mcpDemo.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createWorkerRouter } from './routes/worker.js';
import { getAuthMode, resolveVerifiedActor } from './services/actorContext.js';
import { getEncryptionStatus } from './services/cryptoService.js';
import {
  createRateLimiter,
  securityHeadersMiddleware,
} from './services/securityMiddleware.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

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

export function createApp(options: DatabaseOptions = {}): CreatedApp {
  const db = new ClonerDatabase(options);
  const app = express();

  app.disable('x-powered-by');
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

  // Static media uploads (keyframes, video, audio narration, voice answers)
  app.use(
    '/uploads',
    express.static(db.uploadsDir, {
      maxAge: '1h',
      setHeaders: (res) => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox"
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
      },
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
  app.get('/api/ready', (_req, res) => {
    const dbOk = db.ping();
    const enc = getEncryptionStatus();
    if (!dbOk) {
      res.status(503).json({
        ok: false,
        status: 'not_ready',
        db: 'disconnected',
        timestamp: new Date().toISOString(),
      });
      return;
    }
    res.json({
      ok: true,
      status: 'ready',
      db: 'connected',
      version: '3.0.0',
      authMode: getAuthMode(),
      encryptionAtRest: enc.enabled,
      encryptionAlgorithm: enc.algorithm,
      timestamp: new Date().toISOString(),
    });
  });

  // Health endpoint
  app.get('/api/health', (_req, res) => {
    const settings = db.getPublicSettings();
    const counts = db.getCounts();
    res.json({
      ok: true,
      brand: 'Echoform',
      version: '3.0.0',
      activeProvider: settings.activeProvider,
      sessionCount: counts.sessionCount,
      agentCount: counts.agentCount,
      connectorCount: counts.connectorCount,
      pendingApprovalCount: counts.pendingApprovalCount,
    });
  });

  // Enforce signed HttpOnly cookie authentication (verified against live DB) when authMode === 'enforced'
  app.use('/api', (req, res, next) => {
    if (getAuthMode() !== 'enforced') {
      next();
      return;
    }
    const fullPath = `/api${req.path}`;
    if (isPublicApiPath(fullPath)) {
      next();
      return;
    }
    const actor = resolveVerifiedActor(req, db);
    if (!actor.authenticated) {
      res.status(401).json({
        error: 'Authentication required. Sign in via POST /api/auth/login to obtain a session cookie.',
      });
      return;
    }
    next();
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

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      res.status(400).json({ error: `Upload error: ${err.message}` });
      return;
    }
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    if (status >= 500) {
      console.error('[Echoform Server Error]', err);
    }
    res.status(status).json({ error: message });
  });

  return { app, db };
}
