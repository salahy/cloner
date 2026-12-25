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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export interface CreatedApp {
  app: Express;
  db: ClonerDatabase;
}

export function createApp(options: DatabaseOptions = {}): CreatedApp {
  const db = new ClonerDatabase(options);
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Static media uploads (keyframes, video, audio narration, voice answers)
  app.use(
    '/uploads',
    express.static(db.uploadsDir, {
      maxAge: '1h',
      setHeaders: (res) => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      },
    })
  );

  // Health endpoint
  app.get('/api/health', (_req, res) => {
    const settings = db.getPublicSettings();
    const counts = db.getCounts();
    res.json({
      ok: true,
      brand: 'Echoform',
      version: '2.0.0',
      activeProvider: settings.activeProvider,
      sessionCount: counts.sessionCount,
      agentCount: counts.agentCount,
      connectorCount: counts.connectorCount,
      pendingApprovalCount: counts.pendingApprovalCount,
    });
  });

  // Core API routers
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
