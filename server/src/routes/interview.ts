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

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

const generateSchema = z.object({
  followUp: z.boolean().optional(),
});

const answerSchema = z.object({
  answer: z.string().trim().min(1, 'Answer text is required').max(8000),
  answerAudioUrl: z.string().max(500).optional(),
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

export function createInterviewRouter(db: ClonerDatabase): Router {
  const router = Router();

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, db.uploadsDir),
    filename: (req, file, cb) => {
      const sessionId = paramStr(req.params.id) || 'ses';
      const qId = paramStr(req.params.questionId) || 'q';
      const safeExt = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10);
      const token = crypto.randomBytes(4).toString('hex');
      cb(null, `${sessionId}_${qId}_${token}${safeExt || '.webm'}`);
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
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'generate interview clarification questions');

      const sessionId = paramStr(req.params.id);
      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = generateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid interview generate payload' });
        return;
      }

      const settings = db.getInternalSettings();
      let analysis = session.analysis;
      if (!analysis) {
        analysis = db.saveAnalysis(
          await analyzeRecordingSession(session, settings, db.uploadsDir)
        );
      }

      const existing = db.listQuestions(sessionId);
      const isFollowUp = Boolean(parsed.data.followUp && existing.length > 0);

      const generated = await generateInterviewQuestions(
        session,
        analysis,
        existing,
        settings,
        { followUp: isFollowUp }
      );

      const allQuestions = isFollowUp
        ? db.appendQuestions(sessionId, generated)
        : db.replaceQuestions(sessionId, generated);

      const readinessPercent = calculateReadinessPercent(allQuestions);
      db.updateSession(sessionId, {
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
  router.post('/:id/interview/:questionId/answer', (req, res, next) => {
    try {
      const actor = resolveVerifiedActor(req, db);
      forbidAuditorRole(actor, db, 'submit interview clarification answers');

      const sessionId = paramStr(req.params.id);
      const questionId = paramStr(req.params.questionId);
      if (!db.getSession(sessionId)) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const parsed = answerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid answer' });
        return;
      }

      const updatedQuestion = db.answerQuestion(
        sessionId,
        questionId,
        parsed.data.answer,
        parsed.data.answerAudioUrl
      );
      if (!updatedQuestion) {
        res.status(404).json({ error: 'Clarification question not found' });
        return;
      }

      const allQuestions = db.listQuestions(sessionId);
      const readinessPercent = calculateReadinessPercent(allQuestions);
      const allRequiredAnswered = allQuestions
        .filter((q) => q.required)
        .every((q) => Boolean(q.answer && q.answer.trim().length > 0));

      const updatedSession = db.updateSession(sessionId, {
        stage: 'interview',
        status: allRequiredAnswered ? 'ready_to_build' : 'interviewing',
      })!;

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
    (req, _res, next) => {
      try {
        const actor = resolveVerifiedActor(req, db);
        forbidAuditorRole(actor, db, 'upload interview voice answers');
        next();
      } catch (err) {
        next(err);
      }
    },
    uploadAudio.single('audio'),
    async (req, res, next) => {
      try {
        const sessionId = paramStr(req.params.id);
        const questionId = paramStr(req.params.questionId);
        if (!db.getSession(sessionId)) {
          res.status(404).json({ error: 'Session not found' });
          return;
        }
        if (!db.getQuestion(sessionId, questionId)) {
          res.status(404).json({ error: 'Clarification question not found' });
          return;
        }
        if (!req.file) {
          res.status(400).json({ error: 'No audio file uploaded (expected form field "audio")' });
          return;
        }

        const transcriptFallback =
          typeof req.body?.transcriptFallback === 'string'
            ? req.body.transcriptFallback
            : undefined;
        const settings = db.getInternalSettings();

        const transcribedText = await transcribeVoiceAnswer({
          settings,
          uploadsDir: db.uploadsDir,
          filename: req.file.filename,
          mimeType: req.file.mimetype || 'audio/webm',
          transcriptFallback,
        });

        const answerAudioUrl = `/uploads/${req.file.filename}`;
        const updatedQuestion = db.answerQuestion(
          sessionId,
          questionId,
          transcribedText,
          answerAudioUrl
        )!;

        const allQuestions = db.listQuestions(sessionId);
        const readinessPercent = calculateReadinessPercent(allQuestions);
        const allRequiredAnswered = allQuestions
          .filter((q) => q.required)
          .every((q) => Boolean(q.answer && q.answer.trim().length > 0));

        db.updateSession(sessionId, {
          stage: 'interview',
          status: allRequiredAnswered ? 'ready_to_build' : 'interviewing',
        });

        res.json({
          question: updatedQuestion,
          transcribedText,
          readinessPercent,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
