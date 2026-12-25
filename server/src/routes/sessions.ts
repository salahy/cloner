import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { MediaKind, ObservedStep } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { analyzeRecordingSession } from '../services/workflowAnalyzer.js';
import { createDemoSession, DEMO_PRESETS } from '../services/demoSeeder.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const createSessionSchema = z.object({
  title: z.string().trim().min(1, 'Session title is required').max(200),
  description: z.string().max(4000).optional(),
  platform: z.enum(['desktop', 'mobile', 'web', 'cross-platform']).default('cross-platform'),
});

const updateSessionSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4000).optional(),
  platform: z.enum(['desktop', 'mobile', 'web', 'cross-platform']).optional(),
  stage: z.enum(['capture', 'understand', 'interview', 'agent']).optional(),
  status: z
    .enum([
      'recording',
      'captured',
      'analyzing',
      'analyzed',
      'interviewing',
      'ready_to_build',
      'agent_built',
    ])
    .optional(),
  durationMs: z.number().nonnegative().optional(),
});

const demoPresetSchema = z.object({
  presetId: z.enum(['bank_wire_ops', 'kyc_email_onboarding', 'mobile_expense_approval']),
});

const transcriptBatchSchema = z.object({
  segments: z.array(
    z.object({
      startMs: z.number().nonnegative(),
      endMs: z.number().nonnegative(),
      text: z.string().min(1),
      source: z.enum(['live_stt', 'whisper', 'gemini', 'manual', 'demo']).optional(),
    })
  ),
});

const stepMarkerSchema = z.object({
  timestampMs: z.number().nonnegative(),
  label: z.string().trim().min(1).max(240),
  note: z.string().max(1000).optional(),
  appContext: z.string().max(160).optional(),
  keyframeUrl: z.string().max(500).optional(),
});

const updateAnalysisSchema = z.object({
  summary: z.string().trim().min(1).optional(),
  goalStatement: z.string().trim().min(1).optional(),
  steps: z.array(z.record(z.unknown())).optional(),
});

const VALID_MEDIA_KINDS = new Set<MediaKind>([
  'screen_video',
  'voice_audio',
  'keyframe',
  'combined_recording',
]);

export function createSessionsRouter(db: ClonerDatabase): Router {
  const router = Router();

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, db.uploadsDir),
    filename: (req, file, cb) => {
      const sessionId = paramStr(req.params.id) || 'upload';
      const safeExt = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
      const token = crypto.randomBytes(6).toString('hex');
      cb(null, `${sessionId}_${Date.now()}_${token}${safeExt || '.bin'}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: 250 * 1024 * 1024 },
  });

  // Demo presets (registered before /:id to avoid route collision)
  router.get('/demos/presets', (_req, res) => {
    res.json(DEMO_PRESETS);
  });

  router.post('/demos', (req, res, next) => {
    try {
      const parsed = demoPresetSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid presetId' });
        return;
      }
      const session = createDemoSession(db, parsed.data.presetId);
      res.status(201).json(session);
    } catch (err) {
      next(err);
    }
  });

  // List & create sessions
  router.get('/', (_req, res, next) => {
    try {
      res.json(db.listSessionSummaries());
    } catch (err) {
      next(err);
    }
  });

  router.post('/', (req, res, next) => {
    try {
      const parsed = createSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid session payload' });
        return;
      }
      const session = db.createSession(parsed.data);
      res.status(201).json(session);
    } catch (err) {
      next(err);
    }
  });

  // Get, update, delete session
  router.get('/:id', (req, res, next) => {
    try {
      const session = db.getSession(paramStr(req.params.id));
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      res.json(session);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', (req, res, next) => {
    try {
      const parsed = updateSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update payload' });
        return;
      }
      const updated = db.updateSession(paramStr(req.params.id), parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', (req, res, next) => {
    try {
      const deleted = db.deleteSession(paramStr(req.params.id));
      if (!deleted) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // Media upload
  router.post('/:id/media', upload.single('file'), (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.id);
      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'No media file uploaded (expected form field "file")' });
        return;
      }

      const rawKind = typeof req.body?.kind === 'string' ? req.body.kind : 'screen_video';
      const kind: MediaKind = VALID_MEDIA_KINDS.has(rawKind as MediaKind)
        ? (rawKind as MediaKind)
        : 'screen_video';

      const durationMs =
        req.body?.durationMs !== undefined && !Number.isNaN(Number(req.body.durationMs))
          ? Number(req.body.durationMs)
          : undefined;
      const timestampMs =
        req.body?.timestampMs !== undefined && !Number.isNaN(Number(req.body.timestampMs))
          ? Number(req.body.timestampMs)
          : undefined;
      const label =
        typeof req.body?.label === 'string' && req.body.label.trim().length > 0
          ? req.body.label.trim()
          : undefined;

      const asset = db.addMediaAsset({
        sessionId,
        kind,
        filename: req.file.filename,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype || 'application/octet-stream',
        sizeBytes: req.file.size,
        url: `/uploads/${req.file.filename}`,
        durationMs,
        timestampMs,
        label,
      });

      res.status(201).json(asset);
    } catch (err) {
      next(err);
    }
  });

  // Transcript segments
  router.post('/:id/transcript', (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.id);
      if (!db.getSession(sessionId)) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const parsed = transcriptBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid transcript payload' });
        return;
      }
      const segments = db.addTranscriptSegments(sessionId, parsed.data.segments);
      res.status(201).json(segments);
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id/transcript', (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.id);
      if (!db.getSession(sessionId)) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const parsed = transcriptBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid transcript payload' });
        return;
      }
      const segments = db.replaceTranscriptSegments(sessionId, parsed.data.segments);
      res.json(segments);
    } catch (err) {
      next(err);
    }
  });

  // Step markers
  router.post('/:id/markers', (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.id);
      if (!db.getSession(sessionId)) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const parsed = stepMarkerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid step marker' });
        return;
      }
      const marker = db.addStepMarker({
        sessionId,
        ...parsed.data,
      });
      res.status(201).json(marker);
    } catch (err) {
      next(err);
    }
  });

  // Stage 2: Analyze recording & voice
  router.post('/:id/analyze', async (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.id);
      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      db.updateSession(sessionId, { status: 'analyzing' });
      const settings = db.getInternalSettings();
      const analysis = await analyzeRecordingSession(session, settings, db.uploadsDir);
      const savedAnalysis = db.saveAnalysis(analysis);
      const updatedSession = db.updateSession(sessionId, {
        stage: 'understand',
        status: 'analyzed',
        platform: savedAnalysis.detectedPlatform,
      })!;

      res.json({ session: updatedSession, analysis: savedAnalysis });
    } catch (err) {
      next(err);
    }
  });

  // Update edited analysis summary / goal / steps
  router.patch('/:id/analysis', (req, res, next) => {
    try {
      const sessionId = paramStr(req.params.id);
      const existing = db.getAnalysis(sessionId);
      if (!existing) {
        res.status(404).json({ error: 'Workflow analysis not found for this session' });
        return;
      }
      const parsed = updateAnalysisSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid analysis update' });
        return;
      }

      const nextSteps: ObservedStep[] = parsed.data.steps
        ? (parsed.data.steps as unknown as ObservedStep[]).map((s, idx) => ({
            ...s,
            index: idx + 1,
          }))
        : existing.steps;

      const updated = db.saveAnalysis({
        ...existing,
        summary: parsed.data.summary ?? existing.summary,
        goalStatement: parsed.data.goalStatement ?? existing.goalStatement,
        steps: nextSteps,
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
