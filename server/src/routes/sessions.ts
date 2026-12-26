import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express, { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { AgentSpec, HandoffPackage, MediaKind, ObservedStep, PlatformType } from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import {
  forbidAuditorRole,
  HttpError,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { appendAudit } from '../services/auditService.js';
import { transcribeAudioWithProvider } from '../services/aiProviders.js';
import { synthesizeAgentFromSession } from '../services/agentSynthesizer.js';
import {
  analyzeRecordingSession,
  extractOutlookIntent,
} from '../services/workflowAnalyzer.js';
import { applySessionCopilotEdit } from '../services/workflowCopilot.js';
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
const CHUNK_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB recommended chunk size
const MAX_CHUNKED_UPLOAD_BYTES = 250 * 1024 * 1024; // 250 MB max total per chunked upload
const MAX_CHUNK_PARTS = 100;
const ORPHAN_CHUNK_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
const ORPHAN_CHUNK_CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const CHUNKS_ROOT_NAME = '.chunks';

interface ChunkUploadMetadata {
  uploadId: string;
  sessionId: string;
  kind: MediaKind;
  originalName: string;
  ext: string;
  mimeType: string;
  durationMs?: number;
  capturedAtMs?: number;
  label?: string;
  createdAtMs: number;
}

const chunkInitSchema = z.object({
  kind: z
    .enum(['screen_video', 'voice_audio', 'keyframe', 'combined_recording'])
    .default('screen_video'),
  filename: z.string().trim().min(1, 'filename is required').max(240),
  mimeType: z.string().trim().min(1).max(120).optional().default('application/octet-stream'),
  durationMs: z.number().nonnegative().optional(),
  capturedAtMs: z.number().nonnegative().optional(),
  timestampMs: z.number().nonnegative().optional(),
  label: z.string().trim().max(240).optional(),
});

const chunkCompleteSchema = z.object({
  totalParts: z.number().int().min(1).max(MAX_CHUNK_PARTS),
  durationMs: z.number().nonnegative().optional(),
});

function resolveSafeChunkDir(uploadsDir: string, uploadId: string): string | null {
  if (!SAFE_RESOURCE_ID_REGEX.test(uploadId)) return null;
  const chunksRoot = path.resolve(uploadsDir, CHUNKS_ROOT_NAME);
  const candidate = path.resolve(chunksRoot, uploadId);
  if (!candidate.startsWith(`${chunksRoot}${path.sep}`)) {
    return null;
  }
  return candidate;
}

function readChunkMetadata(chunkDir: string): ChunkUploadMetadata | null {
  const metaPath = path.join(chunkDir, 'meta.json');
  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ChunkUploadMetadata>;
    if (
      typeof parsed.uploadId === 'string' &&
      typeof parsed.sessionId === 'string' &&
      typeof parsed.ext === 'string' &&
      typeof parsed.originalName === 'string'
    ) {
      return parsed as ChunkUploadMetadata;
    }
    return null;
  } catch {
    return null;
  }
}

async function computeExistingPartsSize(
  chunkDir: string,
  excludePartNumber?: number
): Promise<number> {
  const entries = await fs.promises.readdir(chunkDir, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^part-(\d+)$/.exec(entry.name);
    if (!match) continue;
    const partNum = Number(match[1]);
    if (excludePartNumber !== undefined && partNum === excludePartNumber) {
      continue;
    }
    const stat = await fs.promises.stat(path.join(chunkDir, entry.name));
    total += stat.size;
  }
  return total;
}

async function concatenatePartsToFile(partPaths: string[], destPath: string): Promise<void> {
  const out = fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 });
  const finishPromise = new Promise<void>((resolve, reject) => {
    out.once('finish', resolve);
    out.once('error', reject);
  });

  try {
    for (const partPath of partPaths) {
      await new Promise<void>((resolve, reject) => {
        const reader = fs.createReadStream(partPath);
        const onOutError = (err: Error) => {
          reader.destroy();
          reject(err);
        };
        out.once('error', onOutError);
        reader.once('error', (err) => {
          out.removeListener('error', onOutError);
          reject(err);
        });
        reader.once('end', () => {
          out.removeListener('error', onOutError);
          resolve();
        });
        reader.pipe(out, { end: false });
      });
    }
    out.end();
    await finishPromise;
  } catch (err) {
    out.destroy();
    throw err;
  }
}

/**
 * Removes orphaned `.chunks/<uploadId>` staging directories older than `maxAgeMs`
 * (default: 2 hours). Returns the number of cleaned directories.
 */
export function cleanupOrphanedMediaChunks(
  uploadsDir: string,
  maxAgeMs = ORPHAN_CHUNK_MAX_AGE_MS,
  nowMs = Date.now()
): number {
  const chunksRoot = path.resolve(uploadsDir, CHUNKS_ROOT_NAME);
  if (!fs.existsSync(chunksRoot)) return 0;

  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(chunksRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const dirPath = path.resolve(chunksRoot, entry.name);
    if (!dirPath.startsWith(`${chunksRoot}${path.sep}`)) continue;
    try {
      const dirStat = fs.statSync(dirPath);
      let newestMs = dirStat.mtimeMs;
      if (entry.isDirectory()) {
        try {
          for (const child of fs.readdirSync(dirPath)) {
            const childStat = fs.statSync(path.join(dirPath, child));
            if (childStat.mtimeMs > newestMs) {
              newestMs = childStat.mtimeMs;
            }
          }
        } catch {
          // ignore unreadable child
        }
      }
      if (nowMs - newestMs > maxAgeMs) {
        fs.rmSync(dirPath, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // ignore concurrent removal races
    }
  }
  return removed;
}

const createSessionSchema = z.object({
  title: z.string().trim().min(1, 'Session title is required').max(200),
  description: z.string().max(4000).optional(),
  platform: z.enum(['desktop', 'mobile', 'web', 'cross-platform']).default('cross-platform'),
});

const quickDescribeSchema = z.object({
  description: z
    .string()
    .trim()
    .min(5, 'Task description must be at least 5 characters')
    .max(4000, 'Task description must be at most 4000 characters'),
  title: z.string().trim().max(200).optional(),
  autoBuildAgent: z.boolean().optional().default(false),
});

function deriveQuickDescribeTitle(description: string): string {
  const normalized = description.replace(/\s+/g, ' ').trim();
  const firstClause = normalized.split(/[\r\n.!?؟]+/)[0]?.trim() || normalized;
  if (firstClause.length <= 72) {
    return firstClause;
  }
  const cut = firstClause.slice(0, 68);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function inferQuickDescribePlatform(description: string): PlatformType {
  const outlookIntent = extractOutlookIntent(description);
  if (outlookIntent.isOutlookOrEmail && !/\b(?:gmail|webmail)\b|جيميل/iu.test(description)) {
    return 'desktop';
  }
  if (/\b(?:ios|android|mobile\s+app|phone\s+app)\b|موبايل|تطبيق\s+الجوال/iu.test(description)) {
    return 'mobile';
  }
  if (/\b(?:https?:\/\/|browser|chrome|edge|web\s*portal|gmail)\b|متصفح|موقع|جيميل/iu.test(description)) {
    return 'web';
  }
  return 'desktop';
}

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

const sessionCopilotEditSchema = z.object({
  instruction: z
    .string()
    .trim()
    .min(2, 'Copilot instruction must be at least 2 characters')
    .max(1500, 'Copilot instruction must be at most 1500 characters'),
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
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing/already-removed file
  }
}

export function createSessionsRouter(db: ClonerDatabase): Router {
  const router = Router();
  const inFlightAnalyses = new Set<string>();

  // Sweep orphaned chunk upload directories older than 2 hours periodically
  const orphanCleanupTimer = setInterval(() => {
    cleanupOrphanedMediaChunks(db.uploadsDir, ORPHAN_CHUNK_MAX_AGE_MS);
  }, ORPHAN_CHUNK_CLEANUP_INTERVAL_MS);
  orphanCleanupTimer.unref();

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

  router.post('/demos', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'load demo recording sessions');

      const parsed = demoPresetSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid presetId' });
        return;
      }
      const seeded = await createDemoSession(db, parsed.data.presetId);
      const session = (await db.updateSession(seeded.id, { recordedBy: actor.name })) ?? seeded;

      await appendAudit(db, {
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
  router.get('/', async (_req, res, next) => {
    try {
      res.json(await db.listSessionSummaries());
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'create capture sessions');

      const parsed = createSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid session payload' });
        return;
      }
      const session = await db.createSession({
        ...parsed.data,
        recordedBy: actor.name,
      });

      await appendAudit(db, {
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

  // Instant text-described workflow creation (Arabic, English, or mixed) with optional 1-click Agent synthesis
  router.post('/quick-describe', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'quick-describe workflow sessions');

      const parsed = quickDescribeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid quick-describe payload',
        });
        return;
      }

      const { description, autoBuildAgent } = parsed.data;
      const title =
        parsed.data.title && parsed.data.title.trim().length > 0
          ? parsed.data.title.trim()
          : deriveQuickDescribeTitle(description);
      const initialPlatform = inferQuickDescribePlatform(description);

      const created = await db.createSession({
        title,
        description,
        platform: initialPlatform,
        recordedBy: actor.name,
      });

      await db.addTranscriptSegments(created.id, [
        {
          startMs: 0,
          endMs: 8_000,
          text: description,
          source: 'manual',
        },
      ]);

      const hydratedSession = (await db.getSession(created.id)) ?? created;
      const settings = await db.getInternalSettings();
      const analysis = await analyzeRecordingSession(hydratedSession, settings, db.uploadsDir);
      const savedAnalysis = await db.saveAnalysis(analysis);

      let updatedSession = (await db.updateSession(created.id, {
        stage: 'understand',
        status: 'analyzed',
        platform: savedAnalysis.detectedPlatform,
      }))!;

      let savedAgent: AgentSpec | undefined;
      if (autoBuildAgent) {
        const [questions, connectors] = await Promise.all([
          db.listQuestions(created.id),
          db.listConnectors(),
        ]);
        const synthesized = await synthesizeAgentFromSession(
          updatedSession,
          savedAnalysis,
          questions,
          settings,
          {},
          connectors,
          actor
        );
        savedAgent = await db.saveAgent({
          ...synthesized,
          createdById: actor.id,
        });
        updatedSession = (await db.updateSession(created.id, {
          agentId: savedAgent.id,
          stage: 'agent',
          status: 'agent_built',
        }))!;
      }

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'capture',
        action: 'session.quick_described',
        resourceType: 'session',
        resourceId: updatedSession.id,
        summary: savedAgent
          ? `Quick-described workflow "${updatedSession.title}" (${savedAnalysis.steps.length} step(s)) and built agent "${savedAgent.name}" (${savedAgent.id}).`
          : `Quick-described workflow "${updatedSession.title}" (${savedAnalysis.steps.length} step(s), platform=${savedAnalysis.detectedPlatform}).`,
        outcome: 'success',
        metadata: {
          platform: savedAnalysis.detectedPlatform,
          stepCount: savedAnalysis.steps.length,
          autoBuildAgent: Boolean(autoBuildAgent),
          agentId: savedAgent?.id,
        },
      });

      res.status(201).json({
        session: updatedSession,
        analysis: savedAnalysis,
        ...(savedAgent ? { agent: savedAgent } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  // Get, update, delete session
  router.get('/:id', async (req, res, next) => {
    try {
      const session = await db.getSession(paramStr(req.params.id));
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      res.json(session);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'update recording sessions');

      const parsed = updateSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error:
            parsed.error.issues[0]?.message ??
            'Invalid update payload (workflow status is server-managed)',
        });
        return;
      }
      const updated = await db.updateSession(paramStr(req.params.id), parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'delete recording sessions');

      const deleted = await db.deleteSession(paramStr(req.params.id));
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
  router.post('/:id/handoff', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'hand off capture sessions to workforce');

      const sessionId = paramStr(req.params.id);
      const session = await db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = handoffSessionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid handoff payload' });
        return;
      }

      const [securityConfig, piiPolicy] = await Promise.all([
        db.getSecurityConfig(),
        db.getPolicy('pol_pii_redaction'),
      ]);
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
        finalAnalysis = await db.saveAnalysis({
          ...finalAnalysis,
          steps: redactedSteps,
        });
      }

      if (shouldRedact && finalTranscript.length > 0 && redactedFieldCount > 0) {
        await db.replaceTranscriptSegments(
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

      const updated = (await db.updateSession(sessionId, {
        status: 'handed_off',
        handoff,
      }))!;

      await appendAudit(db, {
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
    async (req, res, next) => {
      try {
        const actor = await resolveVerifiedActor(req, db);
        await forbidAuditorRole(actor, db, 'upload recording media');

        const sessionId = paramStr(req.params.id);
        if (!SAFE_RESOURCE_ID_REGEX.test(sessionId)) {
          res.status(400).json({ error: 'Invalid session identifier.' });
          return;
        }
        const session = await db.getSession(sessionId);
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
    async (req, res, next) => {
      const uploadedPath = req.file?.path;
      try {
        const sessionId = paramStr(req.params.id);
        const session = await db.getSession(sessionId);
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

        const asset = await db.addMediaAsset({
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

  // ==================== CHUNKED STREAMING MEDIA UPLOAD ====================

  // POST /api/sessions/:id/media/chunks/init
  router.post('/:id/media/chunks/init', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'upload recording media');

      const sessionId = paramStr(req.params.id);
      if (!SAFE_RESOURCE_ID_REGEX.test(sessionId)) {
        res.status(400).json({ error: 'Invalid session identifier.' });
        return;
      }

      const session = await db.getSession(sessionId);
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

      const parsed = chunkInitSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid chunked upload init payload',
        });
        return;
      }

      const safeOriginalName = path.basename(parsed.data.filename).slice(0, 200);
      const ext = path.extname(safeOriginalName).toLowerCase();
      if (!ext || !ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
        res.status(400).json({
          error: `Unsupported media file extension "${ext || '(none)'}". Allowed: ${Array.from(
            ALLOWED_MEDIA_EXTENSIONS
          ).join(', ')}`,
        });
        return;
      }

      const uploadId = `chk_${crypto.randomBytes(12).toString('hex')}`;
      const chunkDir = resolveSafeChunkDir(db.uploadsDir, uploadId);
      if (!chunkDir) {
        res.status(500).json({ error: 'Failed to allocate upload staging directory.' });
        return;
      }

      await fs.promises.mkdir(chunkDir, { recursive: true, mode: 0o700 });
      const meta: ChunkUploadMetadata = {
        uploadId,
        sessionId,
        kind: parsed.data.kind,
        originalName: safeOriginalName,
        ext,
        mimeType: parsed.data.mimeType,
        durationMs: parsed.data.durationMs,
        capturedAtMs: parsed.data.capturedAtMs ?? parsed.data.timestampMs,
        label: parsed.data.label?.trim() || undefined,
        createdAtMs: Date.now(),
      };
      const metaTmp = path.join(chunkDir, `meta.json.tmp.${crypto.randomBytes(4).toString('hex')}`);
      const metaFinal = path.join(chunkDir, 'meta.json');
      await fs.promises.writeFile(metaTmp, JSON.stringify(meta), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(metaTmp, metaFinal);

      res.status(201).json({
        uploadId,
        chunkSizeBytes: CHUNK_SIZE_BYTES,
        maxTotalBytes: MAX_CHUNKED_UPLOAD_BYTES,
      });
    } catch (err) {
      next(err);
    }
  });

  // PUT /api/sessions/:id/media/chunks/:uploadId/:partNumber
  router.put(
    '/:id/media/chunks/:uploadId/:partNumber',
    async (req, res, next) => {
      try {
        const actor = await resolveVerifiedActor(req, db);
        await forbidAuditorRole(actor, db, 'upload recording media');

        const sessionId = paramStr(req.params.id);
        const uploadId = paramStr(req.params.uploadId);
        const rawPart = paramStr(req.params.partNumber);

        if (!SAFE_RESOURCE_ID_REGEX.test(sessionId) || !SAFE_RESOURCE_ID_REGEX.test(uploadId)) {
          res.status(400).json({ error: 'Invalid session or upload identifier.' });
          return;
        }
        if (!/^\d+$/.test(rawPart)) {
          res.status(400).json({ error: 'partNumber must be a 1-indexed integer between 1 and 100.' });
          return;
        }
        const partNumber = Number(rawPart);
        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_CHUNK_PARTS) {
          res.status(400).json({
            error: `partNumber must be between 1 and ${MAX_CHUNK_PARTS}.`,
          });
          return;
        }

        const chunkDir = resolveSafeChunkDir(db.uploadsDir, uploadId);
        if (!chunkDir) {
          res.status(400).json({ error: 'Invalid upload staging path.' });
          return;
        }
        const meta = readChunkMetadata(chunkDir);
        if (!meta || meta.sessionId !== sessionId) {
          res.status(404).json({ error: 'Chunked upload session not found.' });
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    express.raw({ type: 'application/octet-stream', limit: '10mb' }),
    async (req, res, next) => {
      let tmpPartPath: string | undefined;
      try {
        const sessionId = paramStr(req.params.id);
        const uploadId = paramStr(req.params.uploadId);
        const partNumber = Number(paramStr(req.params.partNumber));

        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({
            error:
              'Chunk body must be a non-empty binary payload with Content-Type: application/octet-stream.',
          });
          return;
        }

        const session = await db.getSession(sessionId);
        if (!session) {
          res.status(404).json({ error: 'Session not found' });
          return;
        }

        const chunkDir = resolveSafeChunkDir(db.uploadsDir, uploadId);
        if (!chunkDir) {
          res.status(400).json({ error: 'Invalid upload staging path.' });
          return;
        }
        const meta = readChunkMetadata(chunkDir);
        if (!meta || meta.sessionId !== sessionId) {
          res.status(404).json({ error: 'Chunked upload session not found.' });
          return;
        }

        const otherPartsBytes = await computeExistingPartsSize(chunkDir, partNumber);
        const cumulativeBytes = otherPartsBytes + req.body.length;
        if (cumulativeBytes > MAX_CHUNKED_UPLOAD_BYTES) {
          res.status(413).json({
            error: `Chunked upload exceeds maximum allowed size (${Math.round(
              MAX_CHUNKED_UPLOAD_BYTES / (1024 * 1024)
            )} MB).`,
          });
          return;
        }

        const existingSessionBytes = session.media.reduce((sum, m) => sum + (m.sizeBytes || 0), 0);
        if (existingSessionBytes + cumulativeBytes > MAX_SESSION_MEDIA_BYTES) {
          res.status(413).json({
            error: `Session storage quota exceeded (max ${Math.round(
              MAX_SESSION_MEDIA_BYTES / (1024 * 1024)
            )} MB per session).`,
          });
          return;
        }

        const finalPartPath = path.join(chunkDir, `part-${partNumber}`);
        tmpPartPath = path.join(
          chunkDir,
          `part-${partNumber}.tmp.${crypto.randomBytes(6).toString('hex')}`
        );
        await fs.promises.writeFile(tmpPartPath, req.body, { mode: 0o600 });
        await fs.promises.rename(tmpPartPath, finalPartPath);
        tmpPartPath = undefined;

        res.status(200).json({
          ok: true,
          uploadId,
          partNumber,
          sizeBytes: req.body.length,
        });
      } catch (err) {
        unlinkQuietly(tmpPartPath);
        next(err);
      }
    }
  );

  // POST /api/sessions/:id/media/chunks/:uploadId/complete
  router.post('/:id/media/chunks/:uploadId/complete', async (req, res, next) => {
    let chunkDir: string | null = null;
    let finalFilePath: string | undefined;

    const cleanupAll = async () => {
      if (finalFilePath) {
        await fs.promises.unlink(finalFilePath).catch(() => undefined);
        finalFilePath = undefined;
      }
      if (chunkDir) {
        await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'upload recording media');

      const sessionId = paramStr(req.params.id);
      const uploadId = paramStr(req.params.uploadId);
      if (!SAFE_RESOURCE_ID_REGEX.test(sessionId) || !SAFE_RESOURCE_ID_REGEX.test(uploadId)) {
        res.status(400).json({ error: 'Invalid session or upload identifier.' });
        return;
      }

      const parsed = chunkCompleteSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Valid totalParts (1..100) is required',
        });
        return;
      }

      const session = await db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const resolvedChunkDir = resolveSafeChunkDir(db.uploadsDir, uploadId);
      if (!resolvedChunkDir) {
        res.status(400).json({ error: 'Invalid upload staging path.' });
        return;
      }
      const meta = readChunkMetadata(resolvedChunkDir);
      if (!meta || meta.sessionId !== sessionId) {
        res.status(404).json({ error: 'Chunked upload session not found.' });
        return;
      }
      chunkDir = resolvedChunkDir;

      const partPaths: string[] = [];
      let totalBytes = 0;
      for (let partNum = 1; partNum <= parsed.data.totalParts; partNum++) {
        const pPath = path.join(chunkDir, `part-${partNum}`);
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(pPath);
        } catch {
          await cleanupAll();
          res.status(400).json({
            error: `Missing uploaded media chunk part ${partNum} of ${parsed.data.totalParts}.`,
          });
          return;
        }
        if (!stat.isFile()) {
          await cleanupAll();
          res.status(400).json({ error: `Invalid chunk part ${partNum}.` });
          return;
        }
        totalBytes += stat.size;
        partPaths.push(pPath);
      }

      if (totalBytes <= 0) {
        await cleanupAll();
        res.status(400).json({ error: 'Uploaded media file is empty.' });
        return;
      }

      if (totalBytes > MAX_CHUNKED_UPLOAD_BYTES) {
        await cleanupAll();
        res.status(413).json({
          error: `Chunked upload exceeds maximum allowed size (${Math.round(
            MAX_CHUNKED_UPLOAD_BYTES / (1024 * 1024)
          )} MB).`,
        });
        return;
      }

      if (session.media.length >= MAX_SESSION_MEDIA_FILES) {
        await cleanupAll();
        res.status(413).json({
          error: `Session upload limit reached (max ${MAX_SESSION_MEDIA_FILES} media files per session).`,
        });
        return;
      }

      const existingBytes = session.media.reduce((sum, m) => sum + (m.sizeBytes || 0), 0);
      if (existingBytes + totalBytes > MAX_SESSION_MEDIA_BYTES) {
        await cleanupAll();
        res.status(413).json({
          error: `Session storage quota exceeded (max ${Math.round(
            MAX_SESSION_MEDIA_BYTES / (1024 * 1024)
          )} MB per session).`,
        });
        return;
      }

      const safeExt = ALLOWED_MEDIA_EXTENSIONS.has(meta.ext) ? meta.ext : '.bin';
      const finalFilename = `media_${Date.now()}_${crypto.randomBytes(12).toString('hex')}${safeExt}`;
      const resolvedUploads = path.resolve(db.uploadsDir);
      const candidateFinalPath = path.resolve(resolvedUploads, finalFilename);
      if (!candidateFinalPath.startsWith(`${resolvedUploads}${path.sep}`)) {
        await cleanupAll();
        res.status(400).json({ error: 'Upload target path validation failed.' });
        return;
      }
      finalFilePath = candidateFinalPath;

      await concatenatePartsToFile(partPaths, finalFilePath);

      const magicCheck = validateUploadedFileMagicBytes(finalFilePath, safeExt, 'media');
      if (!magicCheck.ok || !magicCheck.mimeType) {
        await cleanupAll();
        res.status(400).json({ error: magicCheck.error ?? 'Invalid media file content.' });
        return;
      }

      const asset = await db.addMediaAsset({
        sessionId,
        kind: meta.kind,
        filename: finalFilename,
        originalName: meta.originalName,
        mimeType: magicCheck.mimeType,
        sizeBytes: totalBytes,
        url: `/uploads/${finalFilename}`,
        durationMs: parsed.data.durationMs ?? meta.durationMs,
        timestampMs: meta.capturedAtMs,
        label: meta.label,
      });

      // Asset persisted cleanly — clear temp chunk directory
      finalFilePath = undefined;
      await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => undefined);

      res.status(201).json({ asset });
    } catch (err) {
      await cleanupAll();
      next(err);
    }
  });

  // DELETE /api/sessions/:id/media/chunks/:uploadId
  router.delete('/:id/media/chunks/:uploadId', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'upload recording media');

      const sessionId = paramStr(req.params.id);
      const uploadId = paramStr(req.params.uploadId);
      if (!SAFE_RESOURCE_ID_REGEX.test(sessionId) || !SAFE_RESOURCE_ID_REGEX.test(uploadId)) {
        res.status(400).json({ error: 'Invalid session or upload identifier.' });
        return;
      }

      const chunkDir = resolveSafeChunkDir(db.uploadsDir, uploadId);
      if (!chunkDir) {
        res.status(400).json({ error: 'Invalid upload staging path.' });
        return;
      }

      const meta = readChunkMetadata(chunkDir);
      if (meta && meta.sessionId !== sessionId) {
        res.status(404).json({ error: 'Chunked upload session not found.' });
        return;
      }

      await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => undefined);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // Transcript segments
  router.post('/:id/transcript', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'append transcript segments');

      const sessionId = paramStr(req.params.id);
      if (!(await db.getSession(sessionId))) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const parsed = transcriptBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid transcript payload' });
        return;
      }
      const segments = await db.addTranscriptSegments(sessionId, parsed.data.segments);
      res.status(201).json(segments);
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id/transcript', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'replace transcript segments');

      const sessionId = paramStr(req.params.id);
      if (!(await db.getSession(sessionId))) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const parsed = transcriptBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid transcript payload' });
        return;
      }
      const segments = await db.replaceTranscriptSegments(sessionId, parsed.data.segments);
      res.json(segments);
    } catch (err) {
      next(err);
    }
  });

  // Step markers
  router.post('/:id/markers', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'add recording step markers');

      const sessionId = paramStr(req.params.id);
      if (!(await db.getSession(sessionId))) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      const parsed = stepMarkerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid step marker' });
        return;
      }
      const marker = await db.addStepMarker({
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
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'analyze recording sessions');

      const session = await db.getSession(sessionId);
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

      await db.updateSession(sessionId, { status: 'analyzing' });
      const settings = await db.getInternalSettings();

      let activeSession = session;
      if (activeSession.transcript.length === 0) {
        const voiceAsset =
          activeSession.media.find((m) => m.kind === 'voice_audio') ??
          activeSession.media.find((m) => m.kind === 'combined_recording') ??
          activeSession.media.find((m) => m.kind === 'screen_video');
        if (voiceAsset) {
          try {
            const transcribed = await transcribeAudioWithProvider({
              uploadsDir: db.uploadsDir,
              filename: voiceAsset.filename,
              mimeType: voiceAsset.mimeType,
              language: settings.speechLanguage,
              settings,
            });
            if (transcribed && transcribed.text.trim().length > 0) {
              const segmentsToAdd =
                transcribed.segments && transcribed.segments.length > 0
                  ? transcribed.segments.map((seg) => ({
                      startMs: seg.startMs,
                      endMs: Math.max(seg.startMs + 500, seg.endMs),
                      text: seg.text,
                      source: transcribed.source,
                    }))
                  : [
                      {
                        startMs: 0,
                        endMs: Math.max(3000, activeSession.durationMs || 8000),
                        text: transcribed.text.trim(),
                        source: transcribed.source,
                      },
                    ];
              await db.addTranscriptSegments(sessionId, segmentsToAdd);
              activeSession = (await db.getSession(sessionId)) ?? activeSession;
            }
          } catch {
            // Non-blocking fallback: continue analysis with keyframes & OS window metadata
          }
        }
      }

      const analysis = await analyzeRecordingSession(activeSession, settings, db.uploadsDir);
      const savedAnalysis = await db.saveAnalysis(analysis);
      const updatedSession = (await db.updateSession(sessionId, {
        stage: 'understand',
        status: 'analyzed',
        platform: savedAnalysis.detectedPlatform,
      }))!;

      res.json({ session: updatedSession, analysis: savedAnalysis });
    } catch (err) {
      if (acquiredLock) {
        try {
          await db.updateSession(sessionId, { status: previousStatus });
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
  router.patch('/:id/analysis', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'edit workflow analysis');

      const sessionId = paramStr(req.params.id);
      const existing = await db.getAnalysis(sessionId);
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

      const updated = await db.saveAnalysis({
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

  // POST /api/sessions/:id/copilot-edit (Workflow Setup Copilot natural-language edit on analyzed session steps)
  router.post('/:id/copilot-edit', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'edit session workflow steps with copilot');

      const sessionId = paramStr(req.params.id);
      const session = await db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (!session.analysis) {
        res.status(400).json({
          error: 'Session has no workflow analysis yet. Analyze the session before running Copilot edits.',
        });
        return;
      }

      const parsed = sessionCopilotEditSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid copilot edit instruction',
        });
        return;
      }

      const settings = await db.getInternalSettings();
      const editResult = await applySessionCopilotEdit(
        session,
        session.analysis,
        parsed.data.instruction,
        settings
      );

      const validatedSteps = z.array(observedStepSchema).min(1).max(200).safeParse(editResult.steps);
      if (!validatedSteps.success) {
        res.status(400).json({
          error:
            validatedSteps.error.issues[0]?.message ??
            'Copilot produced an invalid workflow step payload',
        });
        return;
      }

      const nextSteps: ObservedStep[] = validatedSteps.data.map((step, idx) => ({
        ...step,
        index: idx + 1,
      }));

      const savedAnalysis = await db.saveAnalysis({
        ...session.analysis,
        steps: nextSteps,
        detectedApps: editResult.detectedApps ?? session.analysis.detectedApps,
      });

      const updatedSession = (await db.getSession(sessionId)) ?? {
        ...session,
        analysis: savedAnalysis,
      };

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'capture',
        action: 'session.copilot_edited',
        resourceType: 'session',
        resourceId: sessionId,
        summary: `Workflow Copilot edited session "${updatedSession.title}": ${editResult.summary}`,
        outcome: 'success',
        metadata: {
          instruction: parsed.data.instruction.slice(0, 300),
          stepCount: savedAnalysis.steps.length,
          changedStepId: editResult.changedStepId,
        },
      });

      res.json({
        session: updatedSession,
        analysis: savedAnalysis,
        summary: editResult.summary,
        ...(editResult.changedStepId ? { changedStepId: editResult.changedStepId } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
