import fs from 'node:fs';
import path from 'node:path';
import type { ZodType } from 'zod';
import type { AIProviderId } from '@cloner/shared';
import type { InternalSettings } from '../db/database.js';

export interface MultimodalImageInput {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64Data: string;
  label?: string;
}

export interface MultimodalAudioInput {
  mimeType: string;
  base64Data: string;
}

export interface StructuredAICallParams<T = unknown> {
  settings: InternalSettings;
  systemPrompt: string;
  userPrompt: string;
  images?: MultimodalImageInput[];
  audio?: MultimodalAudioInput;
  maxTokens?: number;
  schema?: ZodType<T>;
}

export interface StructuredAIResult<T> {
  data: T;
  providerUsed: AIProviderId;
}

const SUPPORTED_VISION_MIMES = new Set<MultimodalImageInput['mimeType']>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;

/**
 * Redacts sensitive financial, personal, and credential patterns before sending text
 * to external cloud AI providers when privacyMode === 'redacted_cloud'.
 */
export function redactSensitiveText(text: string): string {
  if (!text) return text;
  let result = text;

  // 1. API keys, Bearer tokens, password/secret assignments
  result = result.replace(
    /\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|ghp_[0-9A-Za-z]{20,})\b/g,
    '[REDACTED_API_KEY]'
  );
  result = result.replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, 'Bearer [REDACTED_TOKEN]');
  result = result.replace(
    /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|pin)\s*[:=]\s*(['"]?)[^\s,'";]{4,}\2/gi,
    '$1: [REDACTED_SECRET]'
  );

  // 2. IBANs (e.g. DE89370400440532013000 or GB29 NWBK 6016 1331 9268 19)
  result = result.replace(
    /\b[A-Z]{2}\d{2}(?:[A-Z0-9]{11,30}|(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,4})?)\b/g,
    '[REDACTED_IBAN]'
  );

  // 3. SSN (XXX-XX-XXXX)
  result = result.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]');

  // 4. Credit / debit card numbers (13-19 digits with optional spaces or hyphens)
  result = result.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 13 && digitsOnly.length <= 19) {
      return '[REDACTED_CARD]';
    }
    return match;
  });

  // 5. Bank account / routing / wire numbers (8+ consecutive digits)
  result = result.replace(/\b\d{8,18}\b/g, '[REDACTED_ACCOUNT]');

  return result;
}

export function getEffectiveProvider(settings: InternalSettings): {
  provider: AIProviderId;
  reason?: string;
} {
  if (settings.privacyMode === 'local_only') {
    return {
      provider: 'local',
      reason: 'Privacy mode is set to local_only; external AI calls are disabled.',
    };
  }

  if (settings.activeProvider === 'local') {
    return { provider: 'local' };
  }

  if (settings.activeProvider === 'gemini') {
    if (settings.geminiApiKey) return { provider: 'gemini' };
    return {
      provider: 'local',
      reason: 'Gemini selected without an API key; falling back to local engine.',
    };
  }

  if (settings.activeProvider === 'openai') {
    if (settings.openaiApiKey) return { provider: 'openai' };
    return {
      provider: 'local',
      reason: 'OpenAI selected without an API key; falling back to local engine.',
    };
  }

  if (settings.activeProvider === 'anthropic') {
    if (settings.anthropicApiKey) return { provider: 'anthropic' };
    return {
      provider: 'local',
      reason: 'Anthropic selected without an API key; falling back to local engine.',
    };
  }

  return { provider: 'local' };
}

export function readImageAssetForProvider(
  uploadsDir: string,
  filename: string,
  mimeType: string,
  label?: string
): MultimodalImageInput | null {
  const normalizedMime = mimeType.toLowerCase().split(';')[0].trim();
  if (!SUPPORTED_VISION_MIMES.has(normalizedMime as MultimodalImageInput['mimeType'])) {
    return null;
  }

  const resolvedRoot = path.resolve(uploadsDir);
  const fullPath = path.resolve(resolvedRoot, path.basename(filename));
  if (!fullPath.startsWith(resolvedRoot + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }

  try {
    const stat = fs.statSync(fullPath);
    if (stat.size === 0 || stat.size > MAX_IMAGE_BYTES) return null;
    const base64Data = fs.readFileSync(fullPath).toString('base64');
    return {
      mimeType: normalizedMime as MultimodalImageInput['mimeType'],
      base64Data,
      label,
    };
  } catch {
    return null;
  }
}

export function readAudioAssetForProvider(
  uploadsDir: string,
  filename: string,
  mimeType: string
): { buffer: Buffer; mimeType: string; base64Data: string } | null {
  const resolvedRoot = path.resolve(uploadsDir);
  const fullPath = path.resolve(resolvedRoot, path.basename(filename));
  if (!fullPath.startsWith(resolvedRoot + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }

  try {
    const stat = fs.statSync(fullPath);
    if (stat.size === 0 || stat.size > MAX_AUDIO_BYTES) return null;
    const buffer = fs.readFileSync(fullPath);
    return {
      buffer,
      mimeType: mimeType.split(';')[0].trim() || 'audio/webm',
      base64Data: buffer.toString('base64'),
    };
  } catch {
    return null;
  }
}

export function extractJsonFromText<T>(rawText: string): T {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Strip markdown fences if present
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) {
      return JSON.parse(fenceMatch[1].trim()) as T;
    }
    // Attempt first outer object/array slice
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Provider response did not contain valid JSON');
  }
}

async function callGeminiStructured<T>(
  settings: InternalSettings,
  systemPrompt: string,
  userPrompt: string,
  images: MultimodalImageInput[],
  audio?: MultimodalAudioInput,
  maxTokens = 4096
): Promise<T> {
  const apiKey = settings.geminiApiKey!;
  const model = settings.geminiModel || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const parts: Array<Record<string, unknown>> = [{ text: userPrompt }];
  for (const img of images.slice(0, 6)) {
    if (img.label) {
      parts.push({ text: `[Keyframe: ${img.label}]` });
    }
    parts.push({
      inlineData: {
        mimeType: img.mimeType,
        data: img.base64Data,
      },
    });
  }
  if (audio) {
    parts.push({
      inlineData: {
        mimeType: audio.mimeType,
        data: audio.base64Data,
      },
    });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: maxTokens,
      },
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  const text = json.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? '')
    .join('')
    .trim();

  if (!text) {
    throw new Error('Gemini API returned an empty response');
  }
  return extractJsonFromText<T>(text);
}

async function callOpenAIStructured<T>(
  settings: InternalSettings,
  systemPrompt: string,
  userPrompt: string,
  images: MultimodalImageInput[],
  maxTokens = 4096
): Promise<T> {
  const apiKey = settings.openaiApiKey!;
  const model = settings.openaiModel || 'gpt-4o';

  const content: Array<Record<string, unknown>> = [{ type: 'text', text: userPrompt }];
  for (const img of images.slice(0, 8)) {
    if (img.label) {
      content.push({ type: 'text', text: `[Keyframe: ${img.label}]` });
    }
    content.push({
      type: 'image_url',
      image_url: {
        url: `data:${img.mimeType};base64,${img.base64Data}`,
        detail: 'auto',
      },
    });
  }

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OpenAI API HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error('OpenAI API returned an empty response');
  }
  return extractJsonFromText<T>(text);
}

async function callAnthropicStructured<T>(
  settings: InternalSettings,
  systemPrompt: string,
  userPrompt: string,
  images: MultimodalImageInput[],
  maxTokens = 4096
): Promise<T> {
  const apiKey = settings.anthropicApiKey!;
  const model = settings.anthropicModel || 'claude-sonnet-4-5';

  const content: Array<Record<string, unknown>> = [];
  for (const img of images.slice(0, 6)) {
    if (img.label) {
      content.push({ type: 'text', text: `[Keyframe: ${img.label}]` });
    }
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data: img.base64Data,
      },
    });
  }
  content.push({
    type: 'text',
    text: `${userPrompt}\n\nRespond ONLY with valid JSON (no markdown fences, no commentary).`,
  });

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: 0.2,
      system: systemPrompt,
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Anthropic API HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = json.content
    ?.filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('')
    .trim();
  if (!text) {
    throw new Error('Anthropic API returned an empty response');
  }
  return extractJsonFromText<T>(text);
}

/**
 * Invokes the active multimodal cloud AI provider if enabled & configured.
 * Returns null when running in local mode or if cloud inference fails so callers
 * can smoothly fall back to the local intelligent engine.
 */
export async function callStructuredAI<T>(
  params: StructuredAICallParams<T>
): Promise<StructuredAIResult<T> | null> {
  const { provider } = getEffectiveProvider(params.settings);
  if (provider === 'local') {
    return null;
  }

  const shouldRedact = params.settings.privacyMode === 'redacted_cloud';
  const systemPrompt = shouldRedact
    ? redactSensitiveText(params.systemPrompt)
    : params.systemPrompt;
  const userPrompt = shouldRedact ? redactSensitiveText(params.userPrompt) : params.userPrompt;
  // Never transmit raw, unredacted screen keyframes or audio recordings in redacted_cloud mode.
  const images = shouldRedact ? [] : (params.images ?? []);
  const audio = shouldRedact ? undefined : params.audio;

  try {
    let rawData: unknown;
    if (provider === 'gemini') {
      rawData = await callGeminiStructured<unknown>(
        params.settings,
        systemPrompt,
        userPrompt,
        images,
        audio,
        params.maxTokens
      );
    } else if (provider === 'openai') {
      rawData = await callOpenAIStructured<unknown>(
        params.settings,
        systemPrompt,
        userPrompt,
        images,
        params.maxTokens
      );
    } else if (provider === 'anthropic') {
      rawData = await callAnthropicStructured<unknown>(
        params.settings,
        systemPrompt,
        userPrompt,
        images,
        params.maxTokens
      );
    } else {
      return null;
    }

    if (params.schema) {
      const parsed = params.schema.safeParse(rawData);
      if (!parsed.success) {
        console.warn(
          `[Cloner AI] Provider '${provider}' returned invalid schema (${parsed.error.issues[0]?.message ?? 'validation failed'}); falling back to local engine.`
        );
        return null;
      }
      return { data: parsed.data, providerUsed: provider };
    }

    return { data: rawData as T, providerUsed: provider };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Cloner AI] Provider '${provider}' failed (${message}); falling back to local engine.`);
    return null;
  }
}

export function normalizeWhisperLanguage(language?: string): string | undefined {
  const cleaned = language?.trim().toLowerCase();
  if (!cleaned || cleaned === 'auto') {
    return undefined;
  }
  const base = cleaned.split('-')[0];
  return /^[a-z]{2,3}$/.test(base) ? base : undefined;
}

export interface TranscribedSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export async function transcribeAudioWithProvider(params: {
  settings: InternalSettings;
  uploadsDir: string;
  filename: string;
  mimeType: string;
  language?: string;
}): Promise<{ text: string; source: 'whisper' | 'gemini'; segments?: TranscribedSegment[] } | null> {
  const { settings } = params;
  // Respect activeProvider='local' and never send raw audio in local_only or redacted_cloud modes.
  const { provider } = getEffectiveProvider(settings);
  if (provider === 'local' || settings.privacyMode !== 'standard_cloud') {
    return null;
  }

  const audio = readAudioAssetForProvider(params.uploadsDir, params.filename, params.mimeType);
  if (!audio) return null;

  if (provider === 'openai' && settings.openaiApiKey) {
    try {
      const form = new FormData();
      const bytes = new Uint8Array(audio.buffer);
      form.append('file', new Blob([bytes], { type: audio.mimeType }), params.filename);
      form.append('model', 'whisper-1');
      form.append('response_format', 'verbose_json');
      const whisperLanguage = normalizeWhisperLanguage(params.language);
      if (whisperLanguage) {
        form.append('language', whisperLanguage);
      }

      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${settings.openaiApiKey}` },
        body: form,
        signal: AbortSignal.timeout(45_000),
      });

      if (res.ok) {
        const json = (await res.json()) as {
          text?: string;
          segments?: Array<{ start?: number; end?: number; text?: string }>;
        };
        const text = json.text?.trim();
        const segments: TranscribedSegment[] = Array.isArray(json.segments)
          ? json.segments
              .map((seg) => {
                const segText = typeof seg.text === 'string' ? seg.text.trim() : '';
                const startMs =
                  typeof seg.start === 'number' && Number.isFinite(seg.start)
                    ? Math.max(0, Math.round(seg.start * 1000))
                    : 0;
                const endMs =
                  typeof seg.end === 'number' && Number.isFinite(seg.end)
                    ? Math.max(startMs + 500, Math.round(seg.end * 1000))
                    : startMs + 2000;
                return { startMs, endMs, text: segText };
              })
              .filter((s) => s.text.length > 0)
          : [];
        if (text) {
          return {
            text,
            source: 'whisper',
            segments: segments.length > 0 ? segments : undefined,
          };
        }
      } else {
        const errBody = await res.text().catch(() => '');
        console.warn(
          `[Cloner AI] OpenAI Whisper returned HTTP ${res.status} for ${params.filename}: ${errBody.slice(0, 260)}`
        );
      }
    } catch (err) {
      console.warn('[Cloner AI] OpenAI Whisper transcription failed:', err);
    }
    return null;
  }

  if (provider === 'gemini' && settings.geminiApiKey) {
    try {
      const model = settings.geminiModel || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: 'Transcribe this spoken audio accurately and verbatim in the original spoken language(s) (including Arabic, English, or mixed speech). Return ONLY the plain transcript text with no extra commentary.',
                },
                {
                  inlineData: {
                    mimeType: audio.mimeType,
                    data: audio.base64Data,
                  },
                },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = json.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? '')
          .join('')
          .trim();
        if (text) {
          return { text, source: 'gemini' };
        }
      }
    } catch (err) {
      console.warn('[Cloner AI] Gemini audio transcription failed:', err);
    }
  }

  return null;
}

export async function testProviderConnection(
  settings: InternalSettings
): Promise<{ ok: boolean; provider: string; message: string }> {
  const active = settings.activeProvider;

  if (active === 'local') {
    return {
      ok: true,
      provider: 'local',
      message:
        'Local Multimodal Analysis Engine is active and ready. Zero data leaves this machine.',
    };
  }

  if (settings.privacyMode === 'local_only') {
    return {
      ok: false,
      provider: active,
      message: `Privacy Mode is set to "local_only", which blocks outbound calls to ${active}. Switch to "redacted_cloud" or "standard_cloud" to use ${active}.`,
    };
  }

  try {
    if (active === 'gemini') {
      if (!settings.geminiApiKey) {
        return {
          ok: false,
          provider: 'gemini',
          message: 'No Gemini API key configured. Enter a key or set GEMINI_API_KEY.',
        };
      }
      const model = settings.geminiModel || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}?key=${encodeURIComponent(settings.geminiApiKey)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          provider: 'gemini',
          message: `Gemini rejected the request (HTTP ${res.status}): ${body.slice(0, 180)}`,
        };
      }
      return {
        ok: true,
        provider: 'gemini',
        message: `Connected to Gemini (${model}) in ${settings.privacyMode} mode.`,
      };
    }

    if (active === 'openai') {
      if (!settings.openaiApiKey) {
        return {
          ok: false,
          provider: 'openai',
          message: 'No OpenAI API key configured. Enter a key or set OPENAI_API_KEY.',
        };
      }
      const res = await fetch('https://api.openai.com/v1/models', {
        headers: { Authorization: `Bearer ${settings.openaiApiKey}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          provider: 'openai',
          message: `OpenAI rejected the request (HTTP ${res.status}): ${body.slice(0, 180)}`,
        };
      }
      return {
        ok: true,
        provider: 'openai',
        message: `Connected to OpenAI (${settings.openaiModel}) + Whisper in ${settings.privacyMode} mode.`,
      };
    }

    if (active === 'anthropic') {
      if (!settings.anthropicApiKey) {
        return {
          ok: false,
          provider: 'anthropic',
          message: 'No Anthropic API key configured. Enter a key or set ANTHROPIC_API_KEY.',
        };
      }
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': settings.anthropicApiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: settings.anthropicModel || 'claude-sonnet-4-5',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'Respond with OK' }],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          provider: 'anthropic',
          message: `Anthropic rejected the request (HTTP ${res.status}): ${body.slice(0, 180)}`,
        };
      }
      return {
        ok: true,
        provider: 'anthropic',
        message: `Connected to Anthropic (${settings.anthropicModel}) in ${settings.privacyMode} mode.`,
      };
    }

    return { ok: false, provider: active, message: `Unsupported provider: ${active}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      provider: active,
      message: `Connection test failed for ${active}: ${msg}`,
    };
  }
}
