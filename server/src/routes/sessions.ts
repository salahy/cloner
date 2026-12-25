import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { HandoffPackage, MediaKind, ObservedStep } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import {
  forbidAuditorRole,
  HttpError,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
import { transcribeAudioWithProvider } from '../services/aiProviders.js';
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
      'handed_off',
      'agent_built',
    ])
    .optional(),
  durationMs: z.number().nonnegative().optional(),
});

const handoffSessionSchema = z.object({
  redactionApplied: z.boolean().optional(),
  notes: z.string().max(2000).optional(),
});

const demoPresetSchema = z.object({
  presetId: z.enum([
    'bank_wire_ops',
    'custom_desktop_excel_ops',
    'kyc_email_onboarding',
    'mobile_expense_approval',
  ]),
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
  windowTitle: z.string().max(300).optional(),
  processName: z.string().max(160).optional(),
  uiControl: z.string().max(240).optional(),
  hotkey: z.string().max(64).optional(),
  keyframeUrl: z.string().max(500).optional(),
});

const updateAnalysisSchema = z.object({
  summary: z.string().trim().min(1).optional(),
  goalStatement: z.string().trim().min(1).optional(),
  steps: z.array(z.record(z.string(), z.unknown())).optional(),
});

const VALID_MEDIA_KINDS = new Set<MediaKind>([
  'screen_video',
  'voice_audio',
  'keyframe',
  'combined_recording',
]);

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  '.webm',
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.m4v',
  '.wav',
  '.mp3',
  '.ogg',
  '.m4a',
  '.aac',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
]);

function countRedactedPiiPatterns(texts: string[]): number {
  const patterns = [
    /\*{4}\d{4}/g,
    /\b[A-Z]{2}\d{2}[A-Z0-9.]{6,26}\b/g,
    /\b\d{3}-\d{2}-\d{4}\b/g,
    /\b(?:sk|pk|tok|api)[-_][A-Za-z0-9]{10,}\b/gi,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  ];
  let count = 0;
  for (const text of texts) {
    for (const rx of patterns) {
      const matches = text.match(rx);
      if (matches) count += matches.length;
    }
  }
  return count;
}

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
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!ext || !ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
        cb(
          new HttpError(
            400,
            `Unsupported media file extension "${ext || '(none)'}". Allowed: ${Array.from(
              ALLOWED_MEDIA_EXTENSIONS
            ).join(', ')}`
          )
        );
        return;
      }
      cb(null, true);
    },
  });

  // Demo presets (registered before /:id to avoid route collision)
  router.get('/demos/presets', (_req, res) => {
    res.json(DEMO_PRESETS);
  });

  router.post('/demos', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'load demo recording sessions');

      const parsed = demoPresetSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid presetId' });
        return;
      }
      const seeded = createDemoSession(db, parsed.data.presetId);
      const session = db.updateSession(seeded.id, { recordedBy: actor.name }) ?? seeded;

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'capture',
        action: 'session.demo_loaded',
        resourceType: 'session',
        resourceId: session.id,
        summary: `Loaded demo workflow recording "${session.title}" (${parsed.data.presetId}).`,
        outcome: 'success',
        metadata: { presetId: parsed.data.presetId, platform: session.platform },
      });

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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'create capture sessions');

      const parsed = createSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid session payload' });
        return;
      }
      const session = db.createSession({
        ...parsed.data,
        recordedBy: actor.name,
      });

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'capture',
        action: 'session.created',
        resourceType: 'session',
        resourceId: session.id,
        summary: `Started Capture session "${session.title}" (${session.platform}).`,
        outcome: 'success',
        metadata: { platform: session.platform },
      });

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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'update recording sessions');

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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'delete recording sessions');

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

  // Handoff from Echoform Capture (App 1) -> Echoform Workforce (App 2)
  router.post('/:id/handoff', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'hand off capture sessions to workforce');

      const sessionId = paramStr(req.params.id);
      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = handoffSessionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid handoff payload' });
        return;
      }

      const securityConfig = db.getSecurityConfig();
      const piiPolicy = db.getPolicy('pol_pii_redaction');
      const redactionApplied =
        parsed.data.redactionApplied ??
        Boolean(securityConfig.piiRedactionEnabled || piiPolicy?.enabled);

      const textsToScan: string[] = [
        ...session.transcript.map((t) => t.text),
        ...(session.analysis?.steps.map((s) => `${s.title} ${s.visualObservation} ${s.voiceIntent}`) ?? []),
        ...session.questions.map((q) => `${q.question} ${q.answer ?? ''}`),
      ];
      const redactedFieldCount = redactionApplied ? countRedactedPiiPatterns(textsToScan) : 0;

      const digestPayload = {
        sessionId: session.id,
        title: session.title,
        platform: session.platform,
        steps: session.analysis?.steps ?? [],
        transcript: session.transcript.map((t) => ({
          startMs: t.startMs,
          endMs: t.endMs,
          text: t.text,
        })),
        questions: session.questions.map((q) => ({
          id: q.id,
          category: q.category,
          question: q.question,
          answer: q.answer ?? null,
        })),
        redactionApplied,
      };
      const packageDigestSha256 = crypto
        .createHash('sha256')
        .update(JSON.stringify(digestPayload))
        .digest('hex');

      const handoff: HandoffPackage = {
        handedOffAt: new Date().toISOString(),
        handedOffBy: actor.name,
        handedOffRole: actor.role,
        redactionApplied,
        redactedFieldCount,
        packageDigestSha256,
        notes: parsed.data.notes?.trim() || undefined,
      };

      const updated = db.updateSession(sessionId, {
        status: 'handed_off',
        handoff,
      })!;

      appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'capture',
        action: 'session.handed_off',
        resourceType: 'handoff',
        resourceId: sessionId,
        summary: `Handed off session "${session.title}" from Capture to Workforce [SHA-256 ${packageDigestSha256.slice(
          0,
          12
        )}, redaction=${redactionApplied ? `${redactedFieldCount} field(s)` : 'off'}].`,
        outcome: 'success',
        metadata: {
          packageDigestSha256,
          redactionApplied,
          redactedFieldCount,
          stepCount: session.analysis?.steps.length ?? 0,
          answeredQuestions: session.questions.filter((q) => Boolean(q.answer)).length,
        },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Media upload
  router.post(
    '/:id/media',
    (req, _res, next) => {
      try {
        const actor = resolveVerifiedActor(req, db);
        forbidAuditorRole(actor, db, 'upload recording media');
        next();
      } catch (err) {
        next(err);
      }
    },
    upload.single('file'),
    (req, res, next) => {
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
    }
  );

  // Transcript segments
  router.post('/:id/transcript', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'append transcript segments');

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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'replace transcript segments');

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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'add recording step markers');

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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'analyze recording sessions');

      const sessionId = paramStr(req.params.id);
      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      db.updateSession(sessionId, { status: 'analyzing' });
      const settings = db.getInternalSettings();

      let activeSession = session;
      if (activeSession.transcript.length === 0) {
        const voiceAsset = activeSession.media.find((m) => m.kind === 'voice_audio');
        if (voiceAsset) {
          try {
            const transcribed = await transcribeAudioWithProvider({
              uploadsDir: db.uploadsDir,
              filename: voiceAsset.filename,
              mimeType: voiceAsset.mimeType,
              settings,
            });
            if (transcribed && transcribed.text.trim().length > 0) {
              db.addTranscriptSegments(sessionId, [
                {
                  startMs: 0,
                  endMs: Math.max(3000, activeSession.durationMs || 8000),
                  text: transcribed.text.trim(),
                  source: transcribed.source,
                },
              ]);
              activeSession = db.getSession(sessionId) ?? activeSession;
            }
          } catch {
            // Non-blocking fallback: continue analysis with keyframes & OS window metadata
          }
        }
      }

      const analysis = await analyzeRecordingSession(activeSession, settings, db.uploadsDir);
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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'edit workflow analysis');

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
