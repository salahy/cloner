import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { ClonerDatabase } from '../db/database.js';
import {
  forbidAuditorRole,
  HttpError,
  resolveVerifiedActor,
} from '../services/actorContext.js';
import { analyzeRecordingSession } from '../services/workflowAnalyzer.js';
import {
  calculateReadinessPercent,
  generateInterviewQuestions,
  transcribeVoiceAnswer,
} from '../services/interviewer.js';
import {
  SAFE_RESOURCE_ID_REGEX,
  validateUploadedFileMagicBytes,
} from '../services/securityMiddleware.js';

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const generateSchema = z.object({
  followUp: z.boolean().optional(),
});

const answerSchema = z.object({
  answer: z.string().trim().min(1, 'Answer text is required').max(8000),
  answerAudioUrl: z
    .string()
    .max(500)
    .refine(
      (u) => u.startsWith('/uploads/') && !u.includes('..') && !u.includes('\\'),
      'answerAudioUrl must be a safe /uploads/ path'
    )
    .optional(),
});

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  '.webm',
  '.wav',
  '.mp3',
  '.ogg',
  '.m4a',
  '.aac',
  '.mp4',
]);

function unlinkQuietly(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing/already-removed file
  }
}

export function createInterviewRouter(db: ClonerDatabase): Router {
  const router = Router();

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, db.uploadsDir),
    filename: (_req, file, cb) => {
      // Strictly random server-generated filename — never embed URL params or user filenames
      const ext = path.extname(file.originalname).toLowerCase();
      const safeExt = ALLOWED_AUDIO_EXTENSIONS.has(ext) ? ext : '.webm';
      const token = crypto.randomBytes(12).toString('hex');
      cb(null, `voice_${Date.now()}_${token}${safeExt}`);
    },
  });

  const uploadAudio = multer({
    storage,
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!ext || !ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
        cb(
          new HttpError(
            400,
            `Unsupported audio file extension "${ext || '(none)'}". Allowed: ${Array.from(
              ALLOWED_AUDIO_EXTENSIONS
            ).join(', ')}`
          )
        );
        return;
      }
      cb(null, true);
    },
  });

  // POST /api/sessions/:id/interview/generate
  router.post('/:id/interview/generate', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'generate interview clarification questions');

      const sessionId = paramStr(req.params.id);
      const session = await db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = generateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid interview generate payload' });
        return;
      }

      const settings = await db.getInternalSettings();
      let analysis = session.analysis;
      if (!analysis) {
        analysis = await db.saveAnalysis(
          await analyzeRecordingSession(session, settings, db.uploadsDir)
        );
      }

      const existing = await db.listQuestions(sessionId);
      const isFollowUp = Boolean(parsed.data.followUp && existing.length > 0);

      const generated = await generateInterviewQuestions(
        session,
        analysis,
        existing,
        settings,
        { followUp: isFollowUp }
      );

      const allQuestions = isFollowUp
        ? await db.appendQuestions(sessionId, generated)
        : await db.replaceQuestions(sessionId, generated);

      const readinessPercent = calculateReadinessPercent(allQuestions);
      await db.updateSession(sessionId, {
        stage: 'interview',
        status: readinessPercent >= 80 ? 'ready_to_build' : 'interviewing',
      });

      res.json({
        questions: allQuestions,
        readinessPercent,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/sessions/:id/interview/:questionId/answer
  router.post('/:id/interview/:questionId/answer', async (req, res, next) => {
    try {
      const actor = await resolveVerifiedActor(req, db);
      await forbidAuditorRole(actor, db, 'submit interview clarification answers');

      const sessionId = paramStr(req.params.id);
      const questionId = paramStr(req.params.questionId);
      if (!(await db.getSession(sessionId))) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = answerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid answer' });
        return;
      }

      const updatedQuestion = await db.answerQuestion(
        sessionId,
        questionId,
        parsed.data.answer,
        parsed.data.answerAudioUrl
      );
      if (!updatedQuestion) {
        res.status(404).json({ error: 'Clarification question not found' });
        return;
      }

      const allQuestions = await db.listQuestions(sessionId);
      const readinessPercent = calculateReadinessPercent(allQuestions);
      const allRequiredAnswered = allQuestions
        .filter((q) => q.required)
        .every((q) => Boolean(q.answer && q.answer.trim().length > 0));

      const updatedSession = (await db.updateSession(sessionId, {
        stage: 'interview',
        status: allRequiredAnswered ? 'ready_to_build' : 'interviewing',
      }))!;

      res.json({
        question: updatedQuestion,
        readinessPercent,
        session: updatedSession,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/sessions/:id/interview/:questionId/voice
  router.post(
    '/:id/interview/:questionId/voice',
    async (req, res, next) => {
      try {
        const actor = await resolveVerifiedActor(req, db);
        await forbidAuditorRole(actor, db, 'upload interview voice answers');

        const sessionId = paramStr(req.params.id);
        const questionId = paramStr(req.params.questionId);
        if (
          !SAFE_RESOURCE_ID_REGEX.test(sessionId) ||
          !SAFE_RESOURCE_ID_REGEX.test(questionId)
        ) {
          res.status(400).json({ error: 'Invalid session or question identifier.' });
          return;
        }
        if (!(await db.getSession(sessionId))) {
          res.status(404).json({ error: 'Session not found' });
          return;
        }
        if (!(await db.getQuestion(sessionId, questionId))) {
          res.status(404).json({ error: 'Clarification question not found' });
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    uploadAudio.single('audio'),
    async (req, res, next) => {
      const uploadedPath = req.file?.path;
      try {
        const sessionId = paramStr(req.params.id);
        const questionId = paramStr(req.params.questionId);
        if (!(await db.getSession(sessionId))) {
          unlinkQuietly(uploadedPath);
          res.status(404).json({ error: 'Session not found' });
          return;
        }
        if (!(await db.getQuestion(sessionId, questionId))) {
          unlinkQuietly(uploadedPath);
          res.status(404).json({ error: 'Clarification question not found' });
          return;
        }
        if (!req.file || !uploadedPath) {
          res.status(400).json({ error: 'No audio file uploaded (expected form field "audio")' });
          return;
        }

        const resolvedUploads = path.resolve(db.uploadsDir);
        const resolvedFile = path.resolve(uploadedPath);
        if (!resolvedFile.startsWith(`${resolvedUploads}${path.sep}`)) {
          unlinkQuietly(uploadedPath);
          res.status(400).json({ error: 'Upload target path validation failed.' });
          return;
        }

        const ext = path.extname(req.file.filename).toLowerCase();
        const magicCheck = validateUploadedFileMagicBytes(resolvedFile, ext, 'audio');
        if (!magicCheck.ok || !magicCheck.mimeType) {
          unlinkQuietly(uploadedPath);
          res.status(400).json({ error: magicCheck.error ?? 'Invalid audio file content.' });
          return;
        }

        const transcriptFallback =
          typeof req.body?.transcriptFallback === 'string'
            ? req.body.transcriptFallback
            : undefined;
        const settings = await db.getInternalSettings();

        const transcribedText = await transcribeVoiceAnswer({
          settings,
          uploadsDir: db.uploadsDir,
          filename: req.file.filename,
          mimeType: magicCheck.mimeType,
          transcriptFallback,
        });

        const answerAudioUrl = `/uploads/${req.file.filename}`;
        const updatedQuestion = (await db.answerQuestion(
          sessionId,
          questionId,
          transcribedText,
          answerAudioUrl
        ))!;

        const allQuestions = await db.listQuestions(sessionId);
        const readinessPercent = calculateReadinessPercent(allQuestions);
        const allRequiredAnswered = allQuestions
          .filter((q) => q.required)
          .every((q) => Boolean(q.answer && q.answer.trim().length > 0));

        await db.updateSession(sessionId, {
          stage: 'interview',
          status: allRequiredAnswered ? 'ready_to_build' : 'interviewing',
        });

        res.json({
          question: updatedQuestion,
          transcribedText,
          readinessPercent,
        });
      } catch (err) {
        unlinkQuietly(uploadedPath);
        next(err);
      }
    }
  );

  return router;
}
