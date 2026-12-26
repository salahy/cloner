import fs from 'node:fs';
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
import {
  SAFE_RESOURCE_ID_REGEX,
  validateUploadedFileMagicBytes,
} from '../services/securityMiddleware.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const MAX_SESSION_MEDIA_FILES = 100;
const MAX_SESSION_MEDIA_BYTES = 500 * 1024 * 1024; // 500 MB per session quota

const createSessionSchema = z.object({
  title: z.string().trim().min(1, 'Session title is required').max(200),
  description: z.string().max(4000).optional(),
  platform: z.enum(['desktop', 'mobile', 'web', 'cross-platform']).default('cross-platform'),
});

// Workflow `status` is strictly server-managed and excluded from client PATCH
const updateSessionSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(4000).optional(),
    platform: z.enum(['desktop', 'mobile', 'web', 'cross-platform']).optional(),
    stage: z.enum(['capture', 'understand', 'interview', 'agent']).optional(),
    durationMs: z.number().nonnegative().optional(),
  })
  .strict();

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
  segments: z
    .array(
      z.object({
        startMs: z.number().nonnegative(),
        endMs: z.number().nonnegative(),
        text: z.string().min(1).max(10_000),
        source: z.enum(['live_stt', 'whisper', 'gemini', 'manual', 'demo']).optional(),
      })
    )
    .max(500, 'At most 500 transcript segments may be submitted in a single batch'),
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

const stepActionTypeEnum = z.enum([
  'open_app',
  'navigate',
  'click',
  'type',
  'read_data',
  'send_email',
  'decision',
  'copy_paste',
  'upload_download',
  'api_call',
  'other',
]);

const observedStepSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    index: z.number().int().min(0).max(10_000).optional(),
    timestampMs: z.number().nonnegative(),
    title: z.string().trim().min(1).max(300),
    appName: z.string().trim().min(1).max(200),
    actionType: stepActionTypeEnum,
    visualObservation: z.string().max(4000),
    voiceIntent: z.string().max(4000),
    targetElement: z.string().max(400).optional(),
    windowTitle: z.string().max(400).optional(),
    processName: z.string().max(200).optional(),
    keyboardShortcut: z.string().max(100).optional(),
    excelContext: z.string().max(1000).optional(),
    inputValues: z.array(z.string().max(500)).max(50).optional(),
    confidence: z.number().min(0).max(1),
    keyframeUrl: z.string().max(500).optional(),
  })
  .strict();

const updateAnalysisSchema = z.object({
  summary: z.string().trim().min(1).max(4000).optional(),
  goalStatement: z.string().trim().min(1).max(2000).optional(),
  steps: z.array(observedStepSchema).max(200).optional(),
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

const PII_REDACTION_RULES: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: '[REDACTED_SSN]' },
  { pattern: /\b[A-Z]{2}\d{2}[A-Z0-9.]{6,26}\b/g, replacement: '[REDACTED_IBAN]' },
  { pattern: /\b(?:sk|pk|tok|api)[-_][A-Za-z0-9_-]{10,}\b/gi, replacement: '[REDACTED_SECRET]' },
  { pattern: /\*{4}\d{4}/g, replacement: '[REDACTED_ACCOUNT]' },
  { pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, replacement: '[REDACTED_EMAIL]' },
];

function redactPiiString(text: string): { redacted: string; count: number } {
  let out = text;
  let count = 0;
  for (const rule of PII_REDACTION_RULES) {
    out = out.replace(rule.pattern, () => {
      count += 1;
      return rule.replacement;
    });
  }
  return { redacted: out, count };
}

function unlinkQuietly(filePath: string | undefined): void {
  if (!filePath) return;
  void fs.promises.unlink(filePath).catch(() => undefined);
}

export function createSessionsRouter(db: ClonerDatabase): Router {
  const router = Router();
  const inFlightAnalyses = new Set<string>();

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, db.uploadsDir),
    filename: (_req, file, cb) => {
      // Strictly random server-generated filename — never embed URL params or user filenames
      const ext = path.extname(file.originalname).toLowerCase();
      const safeExt = ALLOWED_MEDIA_EXTENSIONS.has(ext) ? ext : '.bin';
      const token = crypto.randomBytes(12).toString('hex');
      cb(null, `media_${Date.now()}_${token}${safeExt}`);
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
        res.status(400).json({
          error:
            parsed.error.issues[0]?.message ??
            'Invalid update payload (workflow status is server-managed)',
        });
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
      const shouldRedact =
        parsed.data.redactionApplied ??
        Boolean(securityConfig.piiRedactionEnabled || piiPolicy?.enabled);

      let redactedFieldCount = 0;

      // Perform actual PII redaction when enabled and persist scrubbed text so the flag is truthful
      const finalTranscript = session.transcript.map((t) => {
        if (!shouldRedact) return t;
        const r = redactPiiString(t.text);
        redactedFieldCount += r.count;
        return { ...t, text: r.redacted };
      });

      let finalAnalysis = session.analysis;
      if (shouldRedact && finalAnalysis) {
        const redactedSteps = finalAnalysis.steps.map((s) => {
          const rTitle = redactPiiString(s.title);
          const rObs = redactPiiString(s.visualObservation);
          const rIntent = redactPiiString(s.voiceIntent);
          redactedFieldCount += rTitle.count + rObs.count + rIntent.count;
          return {
            ...s,
            title: rTitle.redacted,
            visualObservation: rObs.redacted,
            voiceIntent: rIntent.redacted,
          };
        });
        finalAnalysis = db.saveAnalysis({
          ...finalAnalysis,
          steps: redactedSteps,
        });
      }

      if (shouldRedact && finalTranscript.length > 0 && redactedFieldCount > 0) {
        db.replaceTranscriptSegments(
          sessionId,
          finalTranscript.map((t) => ({
            startMs: t.startMs,
            endMs: t.endMs,
            text: t.text,
            source: t.source,
          }))
        );
      }

      const finalQuestions = session.questions.map((q) => {
        if (!shouldRedact) {
          return {
            id: q.id,
            category: q.category,
            question: q.question,
            answer: q.answer ?? null,
          };
        }
        const rQ = redactPiiString(q.question);
        const rA = q.answer ? redactPiiString(q.answer) : { redacted: null, count: 0 };
        redactedFieldCount += rQ.count + rA.count;
        return {
          id: q.id,
          category: q.category,
          question: rQ.redacted,
          answer: rA.redacted,
        };
      });

      const redactionApplied = shouldRedact;

      const digestPayload = {
        sessionId: session.id,
        title: session.title,
        platform: session.platform,
        steps: finalAnalysis?.steps ?? [],
        transcript: finalTranscript.map((t) => ({
          startMs: t.startMs,
          endMs: t.endMs,
          text: t.text,
        })),
        questions: finalQuestions,
        redactionApplied,
        redactedFieldCount,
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
        )}, redaction=${redactionApplied ? `${redactedFieldCount} field(s) scrubbed` : 'off'}].`,
        outcome: 'success',
        metadata: {
          packageDigestSha256,
          redactionApplied,
          redactedFieldCount,
          stepCount: finalAnalysis?.steps.length ?? 0,
          answeredQuestions: session.questions.filter((q) => Boolean(q.answer)).length,
        },
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Media upload (pre-validated ID + session existence + quota BEFORE multer touches disk)
  router.post(
    '/:id/media',
    (req, res, next) => {
      try {
        const actor = resolveVerifiedActor(req, db);
        forbidAuditorRole(actor, db, 'upload recording media');

        const sessionId = paramStr(req.params.id);
        if (!SAFE_RESOURCE_ID_REGEX.test(sessionId)) {
          res.status(400).json({ error: 'Invalid session identifier.' });
          return;
        }
        const session = db.getSession(sessionId);
        if (!session) {
          res.status(404).json({ error: 'Session not found' });
          return;
        }
        if (session.media.length >= MAX_SESSION_MEDIA_FILES) {
          res.status(413).json({
            error: `Session upload limit reached (max ${MAX_SESSION_MEDIA_FILES} media files per session).`,
          });
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    upload.single('file'),
    (req, res, next) => {
      const uploadedPath = req.file?.path;
      try {
        const sessionId = paramStr(req.params.id);
        const session = db.getSession(sessionId);
        if (!session) {
          unlinkQuietly(uploadedPath);
          res.status(404).json({ error: 'Session not found' });
          return;
        }
        if (!req.file || !uploadedPath) {
          res.status(400).json({ error: 'No media file uploaded (expected form field "file")' });
          return;
        }

        // Assert resolved file stays strictly inside db.uploadsDir
        const resolvedUploads = path.resolve(db.uploadsDir);
        const resolvedFile = path.resolve(uploadedPath);
        if (!resolvedFile.startsWith(`${resolvedUploads}${path.sep}`)) {
          unlinkQuietly(uploadedPath);
          res.status(400).json({ error: 'Upload target path validation failed.' });
          return;
        }

        // Enforce per-session total byte quota
        const existingBytes = session.media.reduce((sum, m) => sum + (m.sizeBytes || 0), 0);
        if (existingBytes + req.file.size > MAX_SESSION_MEDIA_BYTES) {
          unlinkQuietly(uploadedPath);
          res.status(413).json({
            error: `Session storage quota exceeded (max ${Math.round(
              MAX_SESSION_MEDIA_BYTES / (1024 * 1024)
            )} MB per session).`,
          });
          return;
        }

        // Verify magic bytes match extension & derive authoritative MIME type on the server
        const ext = path.extname(req.file.filename).toLowerCase();
        const magicCheck = validateUploadedFileMagicBytes(resolvedFile, ext, 'media');
        if (!magicCheck.ok || !magicCheck.mimeType) {
          unlinkQuietly(uploadedPath);
          res.status(400).json({ error: magicCheck.error ?? 'Invalid media file content.' });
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
          originalName: path.basename(req.file.originalname).slice(0, 200),
          mimeType: magicCheck.mimeType,
          sizeBytes: req.file.size,
          url: `/uploads/${req.file.filename}`,
          durationMs,
          timestampMs,
          label,
        });

        res.status(201).json(asset);
      } catch (err) {
        unlinkQuietly(uploadedPath);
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

  // Stage 2: Analyze recording & voice (with concurrency guard and status revert on failure)
  router.post('/:id/analyze', async (req, res, next) => {
    const sessionId = paramStr(req.params.id);
    let acquiredLock = false;
    let previousStatus: import('@cloner/shared').RecordingSession['status'] = 'captured';

    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'analyze recording sessions');

      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      if (inFlightAnalyses.has(sessionId)) {
        res.status(409).json({ error: 'Analysis is already in progress for this session.' });
        return;
      }
      inFlightAnalyses.add(sessionId);
      acquiredLock = true;
      previousStatus = session.status === 'analyzing' ? 'captured' : session.status;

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
      if (acquiredLock) {
        try {
          db.updateSession(sessionId, { status: previousStatus });
        } catch {
          // ignore revert failure
        }
      }
      next(err);
    } finally {
      if (acquiredLock) {
        inFlightAnalyses.delete(sessionId);
      }
    }
  });

  // Update edited analysis summary / goal / steps (strictly zod-validated)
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
        ? parsed.data.steps.map((s, idx) => ({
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
