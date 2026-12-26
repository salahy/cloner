import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { MediaAsset } from '@cloner/shared';
import { api } from '../api/client';
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  MAX_CHUNK_UPLOAD_RETRIES,
  uploadChunkWithRetry,
} from '../utils/chunkedUpload';

export type RecorderState = 'idle' | 'starting' | 'recording' | 'paused' | 'stopping';

export interface StreamingUploadStatus {
  active: boolean;
  partsUploaded: number;
  uploadedBytes: number;
}

export interface CapturedTranscriptLine {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  source: 'live_stt' | 'manual';
}

export interface OsActiveWindowInfo {
  appName: string;
  windowTitle: string;
  processName?: string;
  uiControl?: string;
  platform: string;
  timestamp: number;
  isSensitiveWindow?: boolean;
  matchedBlocklistRule?: string | null;
}

export interface CapturedKeyframeMetadata {
  windowTitle?: string;
  processName?: string;
  uiControl?: string;
  hotkey?: string;
}

export interface CapturedKeyframe {
  id: string;
  timestampMs: number;
  label: string;
  appContext?: string;
  windowTitle?: string;
  processName?: string;
  uiControl?: string;
  hotkey?: string;
  blob: Blob;
  /** Object URL created from `blob` (revoked on eviction, clear, or unmount). */
  previewUrl: string;
}

export interface DesktopCaptureSource {
  id: string;
  name: string;
  thumbnail?: string;
  thumbnailDataUrl?: string;
  appIcon?: string;
  appIconDataUrl?: string | null;
  display_id?: string;
  displayId?: string;
}

export interface ClonerDesktopBridge {
  isDesktop?: boolean;
  appMode?: string;
  platform?: string;
  version?: string;
  getDesktopSources?: () => Promise<DesktopCaptureSource[]>;
  listCaptureSources?: () => Promise<DesktopCaptureSource[]>;
  getSources?: () => Promise<DesktopCaptureSource[]>;
  getActiveWindow?: () => Promise<OsActiveWindowInfo | null>;
}

export interface StartDesktopCaptureOptions {
  desktopSourceId?: string;
  includeMic?: boolean;
  keyframeIntervalSec?: number;
  language?: string;
  initialAppContext?: string;
  /** Opt-in flag for browser SpeechRecognition (sends mic audio to browser speech servers). Defaults to false. */
  enableBrowserStt?: boolean;
  /** Optional existing session ID to enable threshold-based live chunked streaming uploads. */
  sessionId?: string;
  /** Override flush threshold in bytes for live chunk streaming (defaults to 5 MB). */
  streamingChunkBytes?: number;
}

export interface StartVoiceOnlyOptions {
  language?: string;
  allowSilentFallback?: boolean;
  /** Opt-in flag for browser SpeechRecognition (sends mic audio to browser speech servers). Defaults to false. */
  enableBrowserStt?: boolean;
  /** Optional existing session ID to enable threshold-based live chunked streaming uploads. */
  sessionId?: string;
  /** Override flush threshold in bytes for live chunk streaming (defaults to 5 MB). */
  streamingChunkBytes?: number;
}

export interface StopCaptureResult {
  screenVideoBlob: Blob | null;
  screenMimeType: string;
  voiceAudioBlob: Blob | null;
  voiceMimeType: string;
  /** Present when the screen track was already streamed and finalized via chunked upload. */
  streamedScreenAsset?: MediaAsset | null;
  /** Present when the voice track was already streamed and finalized via chunked upload. */
  streamedVoiceAsset?: MediaAsset | null;
  durationMs: number;
  transcript: CapturedTranscriptLine[];
  keyframes: CapturedKeyframe[];
}

export interface UseScreenVoiceRecorderOptions {
  /** Called when the browser/OS "Stop sharing" button ends a live screen capture so callers can preserve the recorded blobs. */
  onScreenShareEnded?: (result: StopCaptureResult) => void;
}

export interface UseScreenVoiceRecorderResult {
  state: RecorderState;
  elapsedMs: number;
  /** Subscribe to 60fps audio meter updates directly (avoids React re-renders). */
  subscribeWaveform: (listener: (levels: number[]) => void) => () => void;
  liveTranscript: CapturedTranscriptLine[];
  interimTranscript: string;
  capturedKeyframes: CapturedKeyframe[];
  screenStream: MediaStream | null;
  micEnabled: boolean;
  screenEnabled: boolean;
  activeOsWindow: OsActiveWindowInfo | null;
  privacyAutoPausedRule: string | null;
  streamingUploadStatus: StreamingUploadStatus;
  error: string | null;
  startDesktopCapture: (options?: StartDesktopCaptureOptions) => Promise<boolean>;
  startVoiceOnlyCapture: (options?: StartVoiceOnlyOptions) => Promise<boolean>;
  pause: () => void;
  resume: () => void;
  stop: () => Promise<StopCaptureResult>;
  captureKeyframeNow: (
    label?: string,
    appContext?: string,
    meta?: CapturedKeyframeMetadata
  ) => Promise<CapturedKeyframe | null>;
  addExternalKeyframe: (frame: {
    timestampMs?: number;
    label: string;
    appContext?: string;
    windowTitle?: string;
    processName?: string;
    uiControl?: string;
    hotkey?: string;
    blob: Blob;
  }) => CapturedKeyframe;
  setLiveTranscript: Dispatch<SetStateAction<CapturedTranscriptLine[]>>;
  clearCapturedBuffers: () => void;
  clearError: () => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
  message?: string;
}

interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

const LEVEL_BAR_COUNT = 28;
const IDLE_LEVELS: number[] = Array.from({ length: LEVEL_BAR_COUNT }, () => 0.08);

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function getClonerDesktopBridge(): ClonerDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    echoformDesktop?: ClonerDesktopBridge;
    clonerDesktop?: ClonerDesktopBridge;
  };
  return win.echoformDesktop ?? win.clonerDesktop ?? null;
}

function pickSupportedMime(candidates: string[]): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function stopMediaRecorderAsync(
  recorder: MediaRecorder | null,
  getChunks: () => Blob[],
  fallbackMime: string
): Promise<{ blob: Blob | null; mimeType: string }> {
  return new Promise((resolve) => {
    const buildResult = (mime: string) => {
      const current = getChunks();
      resolve({
        blob: current.length > 0 ? new Blob(current, { type: mime }) : null,
        mimeType: mime,
      });
    };

    if (!recorder) {
      buildResult(fallbackMime);
      return;
    }

    if (recorder.state === 'inactive') {
      buildResult(recorder.mimeType || fallbackMime);
      return;
    }

    const mime = recorder.mimeType || fallbackMime;
    recorder.onstop = () => {
      buildResult(mime);
    };
    try {
      recorder.stop();
    } catch {
      buildResult(mime);
    }
  });
}

const MAX_BUFFERED_KEYFRAMES = 60;
const MAX_MEDIA_BUFFER_BYTES = 250 * 1024 * 1024; // 250 MB safety cap

interface LiveChunkStream {
  sessionId: string;
  kind: 'screen_video' | 'voice_audio';
  filename: string;
  mimeType: string;
  thresholdBytes: number;
  customThreshold: boolean;
  uploadId: string | null;
  partsUploaded: number;
  uploadedBytes: number;
  failed: boolean;
  aborted: boolean;
  abortController: AbortController;
  chain: Promise<void>;
}

const IDLE_STREAMING_STATUS: StreamingUploadStatus = {
  active: false,
  partsUploaded: 0,
  uploadedBytes: 0,
};

function mimeToExt(mime: string, fallback: 'webm' | 'mp4' | 'm4a' = 'webm'): string {
  const lower = (mime || '').toLowerCase();
  if (lower.includes('mp4')) return fallback === 'm4a' ? 'm4a' : 'mp4';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('aac')) return 'aac';
  return fallback;
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors
    }
  });
}

export function useScreenVoiceRecorder(
  hookOptions?: UseScreenVoiceRecorderOptions
): UseScreenVoiceRecorderResult {
  const [state, setState] = useState<RecorderState>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState<CapturedTranscriptLine[]>(
    []
  );
  const [interimTranscript, setInterimTranscript] = useState('');
  const [capturedKeyframes, setCapturedKeyframes] = useState<CapturedKeyframe[]>(
    []
  );
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [micEnabled, setMicEnabled] = useState(false);
  const [screenEnabled, setScreenEnabled] = useState(false);
  const [activeOsWindow, setActiveOsWindow] = useState<OsActiveWindowInfo | null>(
    null
  );
  const [privacyAutoPausedRule, setPrivacyAutoPausedRule] = useState<string | null>(
    null
  );
  const [streamingUploadStatus, setStreamingUploadStatus] =
    useState<StreamingUploadStatus>(IDLE_STREAMING_STATUS);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef<boolean>(true);
  const startAttemptRef = useRef<number>(0);
  const onScreenShareEndedRef = useRef(hookOptions?.onScreenShareEnded);
  useEffect(() => {
    onScreenShareEndedRef.current = hookOptions?.onScreenShareEnded;
  }, [hookOptions?.onScreenShareEnded]);

  const stateRef = useRef<RecorderState>('idle');
  const screenStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const screenRecorderRef = useRef<MediaRecorder | null>(null);
  const voiceRecorderRef = useRef<MediaRecorder | null>(null);
  const screenChunksRef = useRef<Blob[]>([]);
  const voiceChunksRef = useRef<Blob[]>([]);
  const screenPendingBytesRef = useRef<number>(0);
  const voicePendingBytesRef = useRef<number>(0);
  const screenStreamUploadRef = useRef<LiveChunkStream | null>(null);
  const voiceStreamUploadRef = useRef<LiveChunkStream | null>(null);
  const mediaBufferedBytesRef = useRef<number>(0);
  const mediaCapWarnedRef = useRef<boolean>(false);
  const screenMimeRef = useRef<string>('video/webm');
  const voiceMimeRef = useRef<string>('audio/webm');

  const hiddenVideoRef = useRef<HTMLVideoElement | null>(null);
  const hiddenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const prevLumaGridRef = useRef<Float32Array | null>(null);
  const sceneDetectTimerRef = useRef<number | null>(null);
  const lastKeyframeAtRef = useRef<number>(0);
  const keyframeObjectUrlsRef = useRef<Set<string>>(new Set());

  const windowPollTimerRef = useRef<number | null>(null);
  const windowPollInFlightRef = useRef<boolean>(false);
  const lastWindowKeyRef = useRef<string>('');
  const activeOsWindowRef = useRef<OsActiveWindowInfo | null>(null);
  const privacyAutoPausedRef = useRef<boolean>(false);
  const activeLanguageRef = useRef<string>('en-US');
  const browserSttEnabledRef = useRef<boolean>(false);

  const keyframeTimerRef = useRef<number | null>(null);
  const initialFrameTimeoutRef = useRef<number | null>(null);
  const keyframeIntervalMsRef = useRef<number>(5000);
  const activeAppContextRef = useRef<string>('Full Desktop (All Apps)');

  const audioCtxRef = useRef<AudioContext | null>(null);
  const muxedAudioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioLevelsRef = useRef<number[]>(IDLE_LEVELS);
  const waveformListenersRef = useRef<Set<(levels: number[]) => void>>(new Set());

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const sttErrorCountRef = useRef<number>(0);

  const clockTimerRef = useRef<number | null>(null);
  const accumulatedMsRef = useRef<number>(0);
  const segmentStartedAtRef = useRef<number>(0);

  const transcriptRef = useRef<CapturedTranscriptLine[]>([]);
  const keyframesRef = useRef<CapturedKeyframe[]>([]);
  const stopFnRef = useRef<(() => Promise<StopCaptureResult>) | null>(null);

  useEffect(() => {
    transcriptRef.current = liveTranscript;
  }, [liveTranscript]);

  useEffect(() => {
    keyframesRef.current = capturedKeyframes;
  }, [capturedKeyframes]);

  const notifyWaveformListeners = useCallback((levels: number[]) => {
    audioLevelsRef.current = levels;
    waveformListenersRef.current.forEach((listener) => {
      try {
        listener(levels);
      } catch {
        // Ignore subscriber errors
      }
    });
  }, []);

  const subscribeWaveform = useCallback(
    (listener: (levels: number[]) => void): (() => void) => {
      waveformListenersRef.current.add(listener);
      listener(audioLevelsRef.current);
      return () => {
        waveformListenersRef.current.delete(listener);
      };
    },
    []
  );

  const revokeAllKeyframeUrls = useCallback(() => {
    keyframeObjectUrlsRef.current.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore
      }
    });
    keyframeObjectUrlsRef.current.clear();
  }, []);

  const getCurrentElapsedMs = useCallback((): number => {
    if (stateRef.current === 'recording' && segmentStartedAtRef.current > 0) {
      return accumulatedMsRef.current + (Date.now() - segmentStartedAtRef.current);
    }
    return accumulatedMsRef.current;
  }, []);

  const stopWaveformLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    notifyWaveformListeners(IDLE_LEVELS);
  }, [notifyWaveformListeners]);

  const startWaveformLoop = useCallback(
    (stream: MediaStream | null) => {
      stopWaveformLoop();
      if (!stream || stream.getAudioTracks().length === 0) return;
      if (typeof AudioContext === 'undefined') return;

      try {
        const audioCtx = new AudioContext();
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.76;

        const source = audioCtx.createMediaStreamSource(stream);
        source.connect(analyser);

        audioCtxRef.current = audioCtx;
        analyserRef.current = analyser;

        const bins = new Uint8Array(analyser.frequencyBinCount);
        const levelBuf = new Array<number>(LEVEL_BAR_COUNT).fill(0.08);
        const tick = () => {
          if (stateRef.current === 'recording' && analyserRef.current) {
            analyserRef.current.getByteFrequencyData(bins);
            const usableBins = Math.min(bins.length, 48);
            for (let i = 0; i < LEVEL_BAR_COUNT; i += 1) {
              const startIdx = Math.floor((i * usableBins) / LEVEL_BAR_COUNT);
              const endIdx = Math.max(
                startIdx + 1,
                Math.floor(((i + 1) * usableBins) / LEVEL_BAR_COUNT)
              );
              let sum = 0;
              for (let j = startIdx; j < endIdx; j += 1) {
                sum += bins[j] ?? 0;
              }
              const avg = sum / Math.max(1, endIdx - startIdx) / 255;
              levelBuf[i] = Math.max(0.08, Math.min(1, avg * 1.45));
            }
            notifyWaveformListeners(levelBuf);
          } else {
            notifyWaveformListeners(IDLE_LEVELS);
          }
          rafRef.current = requestAnimationFrame(tick);
        };

        rafRef.current = requestAnimationFrame(tick);
      } catch {
        // Ignore audio meter init failures
      }
    },
    [notifyWaveformListeners, stopWaveformLoop]
  );

  const stopSpeechRecognition = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onresult = null;
        recognitionRef.current.stop();
      } catch {
        // Ignore stop errors
      }
      recognitionRef.current = null;
    }
    setInterimTranscript('');
  }, []);

  const startSpeechRecognition = useCallback(
    (language = 'en-US') => {
      stopSpeechRecognition();
      const SpeechCtor = getSpeechRecognitionCtor();
      if (!SpeechCtor) return;

      sttErrorCountRef.current = 0;

      try {
        const recognition = new SpeechCtor();
        recognition.continuous = true;
        recognition.interimResults = true;
        const normalizedLang = language?.trim();
        recognition.lang =
          !normalizedLang || normalizedLang.toLowerCase() === 'auto'
            ? (typeof navigator !== 'undefined' && navigator.language) || 'en-US'
            : normalizedLang;

        recognition.onresult = (event: SpeechRecognitionEventLike) => {
          if (stateRef.current !== 'recording') return;
          let interim = '';
          const nowMs = getCurrentElapsedMs();

          for (let i = event.resultIndex; i < event.results.length; i += 1) {
            const result = event.results[i];
            const phrase = result[0]?.transcript?.trim() ?? '';
            if (!phrase) continue;
            if (result.isFinal) {
              const approxDuration = Math.max(
                1400,
                Math.min(12000, phrase.split(/\s+/).length * 420)
              );
              const startMs = Math.max(0, nowMs - approxDuration);
              const newLine: CapturedTranscriptLine = {
                id: makeLocalId('stt'),
                startMs,
                endMs: nowMs,
                text: phrase,
                source: 'live_stt',
              };
              setLiveTranscript((prev) => [...prev, newLine]);
            } else {
              interim = interim ? `${interim} ${phrase}` : phrase;
            }
          }
          setInterimTranscript(interim);
        };

        recognition.onerror = (event: SpeechRecognitionErrorEventLike) => {
          if (event.error === 'no-speech' || event.error === 'aborted') {
            return;
          }
          sttErrorCountRef.current += 1;
        };

        recognition.onend = () => {
          if (
            stateRef.current === 'recording' &&
            recognitionRef.current === recognition &&
            sttErrorCountRef.current < 4
          ) {
            try {
              recognition.start();
            } catch {
              // Ignore rapid restart race
            }
          }
        };

        recognitionRef.current = recognition;
        recognition.start();
      } catch {
        // Browser speech API unavailable or blocked; audio still records
      }
    },
    [getCurrentElapsedMs, stopSpeechRecognition]
  );

  const clearKeyframeTimers = useCallback(() => {
    if (keyframeTimerRef.current !== null) {
      window.clearInterval(keyframeTimerRef.current);
      keyframeTimerRef.current = null;
    }
    if (initialFrameTimeoutRef.current !== null) {
      window.clearTimeout(initialFrameTimeoutRef.current);
      initialFrameTimeoutRef.current = null;
    }
    if (sceneDetectTimerRef.current !== null) {
      window.clearInterval(sceneDetectTimerRef.current);
      sceneDetectTimerRef.current = null;
    }
    prevLumaGridRef.current = null;
  }, []);

  const clearOsWindowWatcher = useCallback(() => {
    if (windowPollTimerRef.current !== null) {
      window.clearInterval(windowPollTimerRef.current);
      windowPollTimerRef.current = null;
    }
    windowPollInFlightRef.current = false;
    lastWindowKeyRef.current = '';
    activeOsWindowRef.current = null;
    privacyAutoPausedRef.current = false;
    setActiveOsWindow(null);
    setPrivacyAutoPausedRule(null);
  }, []);

  const appendKeyframeCapped = useCallback((frame: CapturedKeyframe) => {
    setCapturedKeyframes((prev) => {
      const next = [...prev, frame];
      if (next.length <= MAX_BUFFERED_KEYFRAMES) {
        return next;
      }
      // Evict the oldest non-opening frame so opening context and recent frames stay intact.
      const evicted = next.splice(1, 1)[0];
      if (evicted?.previewUrl && keyframeObjectUrlsRef.current.has(evicted.previewUrl)) {
        try {
          URL.revokeObjectURL(evicted.previewUrl);
        } catch {
          // Ignore
        }
        keyframeObjectUrlsRef.current.delete(evicted.previewUrl);
      }
      return next;
    });
  }, []);

  const captureKeyframeNow = useCallback(
    async (
      label?: string,
      appContext?: string,
      meta?: CapturedKeyframeMetadata
    ): Promise<CapturedKeyframe | null> => {
      // Never capture pixels while paused or focused on a privacy-blocked window.
      if (
        stateRef.current !== 'recording' ||
        privacyAutoPausedRef.current ||
        activeOsWindowRef.current?.isSensitiveWindow
      ) {
        return null;
      }

      if (appContext) {
        activeAppContextRef.current = appContext;
      }

      const video = hiddenVideoRef.current;
      if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
        return null;
      }

      const maxWidth = 1280;
      const scale = Math.min(1, maxWidth / video.videoWidth);
      const targetWidth = Math.max(320, Math.round(video.videoWidth * scale));
      const targetHeight = Math.max(180, Math.round(video.videoHeight * scale));

      let canvas = hiddenCanvasRef.current;
      if (!canvas) {
        canvas = document.createElement('canvas');
        hiddenCanvasRef.current = canvas;
      }
      canvas.width = targetWidth;
      canvas.height = targetHeight;

      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      ctx.drawImage(video, 0, 0, targetWidth, targetHeight);

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas?.toBlob((result) => resolve(result), 'image/jpeg', 0.82);
      });
      if (!blob) return null;

      // Re-check after async encode in case pause/privacy/stop happened mid-frame.
      if (
        !mountedRef.current ||
        stateRef.current !== 'recording' ||
        privacyAutoPausedRef.current ||
        activeOsWindowRef.current?.isSensitiveWindow
      ) {
        return null;
      }

      const previewUrl = URL.createObjectURL(blob);
      keyframeObjectUrlsRef.current.add(previewUrl);

      lastKeyframeAtRef.current = Date.now();
      const timestampMs = getCurrentElapsedMs();
      const ctxLabel = appContext || activeAppContextRef.current;
      const safeOsWin =
        activeOsWindowRef.current && !activeOsWindowRef.current.isSensitiveWindow
          ? activeOsWindowRef.current
          : null;
      const frame: CapturedKeyframe = {
        id: makeLocalId('kf'),
        timestampMs,
        label: label || `${ctxLabel} · Frame`,
        appContext: ctxLabel,
        windowTitle: meta?.windowTitle ?? safeOsWin?.windowTitle,
        processName: meta?.processName ?? safeOsWin?.processName,
        uiControl: meta?.uiControl ?? safeOsWin?.uiControl,
        hotkey: meta?.hotkey,
        blob,
        previewUrl,
      };

      appendKeyframeCapped(frame);
      return frame;
    },
    [appendKeyframeCapped, getCurrentElapsedMs]
  );

  const addExternalKeyframe = useCallback(
    (frame: {
      timestampMs?: number;
      label: string;
      appContext?: string;
      windowTitle?: string;
      processName?: string;
      uiControl?: string;
      hotkey?: string;
      blob: Blob;
    }): CapturedKeyframe => {
      const previewUrl = URL.createObjectURL(frame.blob);
      keyframeObjectUrlsRef.current.add(previewUrl);
      lastKeyframeAtRef.current = Date.now();
      const created: CapturedKeyframe = {
        id: makeLocalId('kf'),
        timestampMs: frame.timestampMs ?? getCurrentElapsedMs(),
        label: frame.label,
        appContext: frame.appContext,
        windowTitle: frame.windowTitle,
        processName: frame.processName,
        uiControl: frame.uiControl,
        hotkey: frame.hotkey,
        blob: frame.blob,
        previewUrl,
      };
      appendKeyframeCapped(created);
      return created;
    },
    [appendKeyframeCapped, getCurrentElapsedMs]
  );

  const startKeyframeExtractionLoop = useCallback(
    (intervalSec: number) => {
      clearKeyframeTimers();
      const intervalMs = Math.max(2000, Math.round(intervalSec * 1000));
      keyframeIntervalMsRef.current = intervalMs;
      lastKeyframeAtRef.current = 0;

      initialFrameTimeoutRef.current = window.setTimeout(() => {
        if (stateRef.current === 'recording') {
          void captureKeyframeNow('Initial screen frame', activeAppContextRef.current);
        }
      }, 900);

      keyframeTimerRef.current = window.setInterval(() => {
        if (stateRef.current === 'recording') {
          void captureKeyframeNow(
            `${activeAppContextRef.current} snapshot`,
            activeAppContextRef.current
          );
        }
      }, intervalMs);

      // Visual Scene-Change Auto-Keyframe Detector (64x36 grayscale luma diff every 900ms)
      const gridW = 64;
      const gridH = 36;
      const diffThreshold = 0.11;
      const minElapsedMs = 1800;

      sceneDetectTimerRef.current = window.setInterval(() => {
        if (stateRef.current !== 'recording') return;
        const video = hiddenVideoRef.current;
        if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;

        let sCanvas = sceneCanvasRef.current;
        if (!sCanvas) {
          sCanvas = document.createElement('canvas');
          sCanvas.width = gridW;
          sCanvas.height = gridH;
          sceneCanvasRef.current = sCanvas;
        }
        const sCtx = sCanvas.getContext('2d', { willReadFrequently: true });
        if (!sCtx) return;

        try {
          sCtx.drawImage(video, 0, 0, gridW, gridH);
          const pixels = sCtx.getImageData(0, 0, gridW, gridH).data;
          const totalPixels = gridW * gridH;
          const currGrid = new Float32Array(totalPixels);
          for (let i = 0; i < totalPixels; i += 1) {
            const p = i * 4;
            currGrid[i] =
              (0.299 * (pixels[p] ?? 0) +
                0.587 * (pixels[p + 1] ?? 0) +
                0.114 * (pixels[p + 2] ?? 0)) /
              255;
          }

          const prevGrid = prevLumaGridRef.current;
          prevLumaGridRef.current = currGrid;

          if (!prevGrid || prevGrid.length !== currGrid.length) return;

          let diffSum = 0;
          for (let i = 0; i < totalPixels; i += 1) {
            diffSum += Math.abs(currGrid[i] - prevGrid[i]);
          }
          const meanDiff = diffSum / totalPixels;

          if (
            meanDiff > diffThreshold &&
            Date.now() - lastKeyframeAtRef.current >= minElapsedMs
          ) {
            const osWin =
              activeOsWindowRef.current &&
              !activeOsWindowRef.current.isSensitiveWindow
                ? activeOsWindowRef.current
                : null;
            void captureKeyframeNow(
              'Screen / Window Transition',
              osWin?.appName || activeAppContextRef.current,
              osWin
                ? {
                    windowTitle: osWin.windowTitle,
                    processName: osWin.processName,
                    uiControl: osWin.uiControl,
                  }
                : undefined
            );
          }
        } catch {
          // Ignore transient tainted/unready frame reads
        }
      }, 900);
    },
    [captureKeyframeNow, clearKeyframeTimers]
  );

  const startClock = useCallback(() => {
    if (clockTimerRef.current !== null) {
      window.clearInterval(clockTimerRef.current);
    }
    segmentStartedAtRef.current = Date.now();
    clockTimerRef.current = window.setInterval(() => {
      if (stateRef.current === 'recording') {
        setElapsedMs(
          accumulatedMsRef.current + (Date.now() - segmentStartedAtRef.current)
        );
      }
    }, 100);
  }, []);

  const stopClock = useCallback(() => {
    if (clockTimerRef.current !== null) {
      window.clearInterval(clockTimerRef.current);
      clockTimerRef.current = null;
    }
    if (stateRef.current === 'recording' && segmentStartedAtRef.current > 0) {
      accumulatedMsRef.current += Date.now() - segmentStartedAtRef.current;
      segmentStartedAtRef.current = 0;
      setElapsedMs(accumulatedMsRef.current);
    }
  }, []);

  const pauseInternal = useCallback(() => {
    if (stateRef.current !== 'recording') return;
    stopClock();
    stateRef.current = 'paused';
    setState('paused');

    if (screenRecorderRef.current?.state === 'recording') {
      try {
        screenRecorderRef.current.pause();
      } catch {
        // Ignore unsupported pause
      }
    }
    if (voiceRecorderRef.current?.state === 'recording') {
      try {
        voiceRecorderRef.current.pause();
      } catch {
        // Ignore unsupported pause
      }
    }
    stopSpeechRecognition();
  }, [stopClock, stopSpeechRecognition]);

  const resumeInternal = useCallback(() => {
    if (stateRef.current !== 'paused') return;
    stateRef.current = 'recording';
    setState('recording');
    startClock();

    if (screenRecorderRef.current?.state === 'paused') {
      try {
        screenRecorderRef.current.resume();
      } catch {
        // Ignore
      }
    }
    if (voiceRecorderRef.current?.state === 'paused') {
      try {
        voiceRecorderRef.current.resume();
      } catch {
        // Ignore
      }
    }
    if (micStreamRef.current && browserSttEnabledRef.current) {
      startSpeechRecognition(activeLanguageRef.current);
    }
  }, [startClock, startSpeechRecognition]);

  const startOsWindowWatcher = useCallback(() => {
    clearOsWindowWatcher();
    const bridge = getClonerDesktopBridge();
    if (!bridge?.getActiveWindow) return;

    const poll = async () => {
      if (windowPollInFlightRef.current) return;
      if (stateRef.current !== 'recording' && !privacyAutoPausedRef.current) {
        return;
      }
      windowPollInFlightRef.current = true;
      try {
        const info = await bridge.getActiveWindow?.();
        if (!info) return;
        if (stateRef.current === 'idle' || stateRef.current === 'stopping') {
          return;
        }

        activeOsWindowRef.current = info;
        setActiveOsWindow(info);

        if (info.isSensitiveWindow === true) {
          const matchedRule = info.matchedBlocklistRule ?? info.appName;
          if (stateRef.current === 'recording') {
            privacyAutoPausedRef.current = true;
            setPrivacyAutoPausedRule(matchedRule);
            pauseInternal();
          } else if (privacyAutoPausedRef.current) {
            setPrivacyAutoPausedRule(matchedRule);
          }
          return;
        }

        // Left sensitive window: auto-resume if recording was privacy-paused
        if (privacyAutoPausedRef.current && stateRef.current === 'paused') {
          privacyAutoPausedRef.current = false;
          setPrivacyAutoPausedRule(null);
          resumeInternal();
        }

        if (stateRef.current !== 'recording') return;

        // Ignore Echoform's own shell window so switching back to pause/stop never pollutes captured app context
        if (/echoform\s+(?:capture|workforce)/i.test(info.windowTitle || '')) {
          return;
        }

        const winKey = `${info.appName}|||${info.windowTitle}`;
        if (winKey && winKey !== lastWindowKeyRef.current) {
          const hadPrevious = Boolean(lastWindowKeyRef.current);
          lastWindowKeyRef.current = winKey;
          if (info.appName) {
            activeAppContextRef.current = info.appName;
          }
          if (hadPrevious) {
            void captureKeyframeNow(
              info.windowTitle
                ? `${info.appName} — ${info.windowTitle.slice(0, 48)}`
                : `Switched to ${info.appName}`,
              info.appName,
              {
                windowTitle: info.windowTitle,
                processName: info.processName,
                uiControl: info.uiControl,
              }
            );
          }
        }
      } catch {
        // Ignore transient OS focus query errors
      } finally {
        windowPollInFlightRef.current = false;
      }
    };

    void poll();
    windowPollTimerRef.current = window.setInterval(() => {
      void poll();
    }, 1500);
  }, [captureKeyframeNow, clearOsWindowWatcher, pauseInternal, resumeInternal]);

  const releaseAllStreams = useCallback(() => {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((track) => track.stop());
      screenStreamRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
    }
    if (muxedAudioCtxRef.current) {
      muxedAudioCtxRef.current.close().catch(() => {});
      muxedAudioCtxRef.current = null;
    }
    if (hiddenVideoRef.current) {
      hiddenVideoRef.current.pause();
      hiddenVideoRef.current.srcObject = null;
      hiddenVideoRef.current = null;
    }
    hiddenCanvasRef.current = null;
    sceneCanvasRef.current = null;
    prevLumaGridRef.current = null;
    setScreenStream(null);
    setScreenEnabled(false);
    setMicEnabled(false);
  }, []);

  const syncStreamingUploadStatus = useCallback(() => {
    if (!mountedRef.current) return;
    const screen = screenStreamUploadRef.current;
    const voice = voiceStreamUploadRef.current;
    const partsUploaded =
      (screen?.partsUploaded ?? 0) + (voice?.partsUploaded ?? 0);
    const uploadedBytes =
      (screen?.uploadedBytes ?? 0) + (voice?.uploadedBytes ?? 0);
    const active = Boolean(
      (screen && !screen.failed && !screen.aborted && screen.uploadId) ||
        (voice && !voice.failed && !voice.aborted && voice.uploadId)
    );
    setStreamingUploadStatus({ active, partsUploaded, uploadedBytes });
  }, []);

  const abortLiveChunkStream = useCallback((stream: LiveChunkStream | null) => {
    if (!stream) return;
    stream.aborted = true;
    stream.abortController.abort();
    if (stream.uploadId) {
      const uploadId = stream.uploadId;
      stream.uploadId = null;
      void api.abortChunkedMediaUpload(stream.sessionId, uploadId).catch(() => {
        // Best-effort server cleanup
      });
    }
  }, []);

  const abortAllLiveChunkStreams = useCallback(() => {
    abortLiveChunkStream(screenStreamUploadRef.current);
    abortLiveChunkStream(voiceStreamUploadRef.current);
    screenStreamUploadRef.current = null;
    voiceStreamUploadRef.current = null;
    screenPendingBytesRef.current = 0;
    voicePendingBytesRef.current = 0;
    if (mountedRef.current) {
      setStreamingUploadStatus(IDLE_STREAMING_STATUS);
    }
  }, [abortLiveChunkStream]);

  const createLiveChunkStream = useCallback(
    (
      sessionId: string,
      kind: 'screen_video' | 'voice_audio',
      filename: string,
      mimeType: string,
      customThresholdBytes?: number
    ): LiveChunkStream => ({
      sessionId,
      kind,
      filename,
      mimeType,
      thresholdBytes:
        customThresholdBytes && customThresholdBytes > 0
          ? customThresholdBytes
          : DEFAULT_CHUNK_SIZE_BYTES,
      customThreshold: Boolean(customThresholdBytes && customThresholdBytes > 0),
      uploadId: null,
      partsUploaded: 0,
      uploadedBytes: 0,
      failed: false,
      aborted: false,
      abortController: new AbortController(),
      chain: Promise.resolve(),
    }),
    []
  );

  const enqueueLiveChunkPart = useCallback(
    (stream: LiveChunkStream, partBlob: Blob) => {
      stream.chain = stream.chain.then(async () => {
        if (stream.failed || stream.aborted || partBlob.size === 0) return;
        try {
          if (!stream.uploadId) {
            const init = await api.initChunkedMediaUpload(stream.sessionId, {
              kind: stream.kind,
              filename: stream.filename,
              mimeType: stream.mimeType,
            });
            if (stream.aborted) {
              void api
                .abortChunkedMediaUpload(stream.sessionId, init.uploadId)
                .catch(() => {});
              return;
            }
            stream.uploadId = init.uploadId;
            if (!stream.customThreshold && init.chunkSizeBytes > 0) {
              stream.thresholdBytes = init.chunkSizeBytes;
            }
          }

          const nextPartNumber = stream.partsUploaded + 1;
          await uploadChunkWithRetry({
            sessionId: stream.sessionId,
            uploadId: stream.uploadId,
            partNumber: nextPartNumber,
            chunk: partBlob,
            maxRetries: MAX_CHUNK_UPLOAD_RETRIES,
            signal: stream.abortController.signal,
          });
          stream.partsUploaded = nextPartNumber;
          stream.uploadedBytes += partBlob.size;
          syncStreamingUploadStatus();
        } catch {
          if (stream.aborted) return;
          stream.failed = true;
          if (stream.uploadId) {
            const failedUploadId = stream.uploadId;
            stream.uploadId = null;
            void api
              .abortChunkedMediaUpload(stream.sessionId, failedUploadId)
              .catch(() => {});
          }
          syncStreamingUploadStatus();
          if (mountedRef.current) {
            setError(
              'Live chunk upload failed after retries — server staging cleaned up automatically.'
            );
          }
        }
      });
    },
    [syncStreamingUploadStatus]
  );

  const finalizeLiveChunkStream = useCallback(
    async (
      stream: LiveChunkStream | null,
      trailingBlob: Blob | null,
      durationMs: number
    ): Promise<{ blob: Blob | null; streamedAsset: MediaAsset | null }> => {
      if (!stream) {
        return { blob: trailingBlob, streamedAsset: null };
      }

      // Wait for any in-flight part uploads started during live recording.
      await stream.chain;

      if (stream.aborted || stream.failed) {
        return { blob: trailingBlob, streamedAsset: null };
      }

      // If no chunks crossed the streaming threshold during recording, hand back
      // the in-memory blob so short captures avoid unnecessary chunk init calls.
      if (!stream.uploadId) {
        return { blob: trailingBlob, streamedAsset: null };
      }

      const uploadId = stream.uploadId;
      try {
        if (trailingBlob && trailingBlob.size > 0) {
          const finalPart = stream.partsUploaded + 1;
          await uploadChunkWithRetry({
            sessionId: stream.sessionId,
            uploadId,
            partNumber: finalPart,
            chunk: trailingBlob,
            maxRetries: MAX_CHUNK_UPLOAD_RETRIES,
            signal: stream.abortController.signal,
          });
          stream.partsUploaded = finalPart;
          stream.uploadedBytes += trailingBlob.size;
          syncStreamingUploadStatus();
        }

        const completed = await api.completeChunkedMediaUpload(
          stream.sessionId,
          uploadId,
          {
            totalParts: stream.partsUploaded,
            durationMs,
          }
        );
        stream.uploadId = null;
        return { blob: null, streamedAsset: completed.asset };
      } catch {
        stream.failed = true;
        stream.uploadId = null;
        await api
          .abortChunkedMediaUpload(stream.sessionId, uploadId)
          .catch(() => {});
        if (mountedRef.current) {
          setError(
            'Could not finalize streamed capture chunks on server; temporary upload was cleaned up.'
          );
        }
        return { blob: null, streamedAsset: null };
      }
    },
    [syncStreamingUploadStatus]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startAttemptRef.current += 1;
      stateRef.current = 'idle';
      clearKeyframeTimers();
      clearOsWindowWatcher();
      stopClock();
      stopSpeechRecognition();
      stopWaveformLoop();
      abortAllLiveChunkStreams();
      if (
        screenRecorderRef.current &&
        screenRecorderRef.current.state !== 'inactive'
      ) {
        try {
          screenRecorderRef.current.stop();
        } catch {
          // Ignore
        }
      }
      if (
        voiceRecorderRef.current &&
        voiceRecorderRef.current.state !== 'inactive'
      ) {
        try {
          voiceRecorderRef.current.stop();
        } catch {
          // Ignore
        }
      }
      releaseAllStreams();
      revokeAllKeyframeUrls();
    };
  }, [
    abortAllLiveChunkStreams,
    clearKeyframeTimers,
    clearOsWindowWatcher,
    releaseAllStreams,
    revokeAllKeyframeUrls,
    stopClock,
    stopSpeechRecognition,
    stopWaveformLoop,
  ]);

  const startDesktopCapture = useCallback(
    async (options?: StartDesktopCaptureOptions): Promise<boolean> => {
      if (stateRef.current !== 'idle') return false;

      // Transition synchronously to 'starting' so concurrent clicks or hotkeys
      // cannot open a second getDisplayMedia / getUserMedia stream.
      const attempt = ++startAttemptRef.current;
      stateRef.current = 'starting';
      setState('starting');

      setError(null);
      abortAllLiveChunkStreams();
      screenChunksRef.current = [];
      voiceChunksRef.current = [];
      screenPendingBytesRef.current = 0;
      voicePendingBytesRef.current = 0;
      mediaBufferedBytesRef.current = 0;
      mediaCapWarnedRef.current = false;
      accumulatedMsRef.current = 0;
      setElapsedMs(0);

      const includeMic = options?.includeMic ?? true;
      const keyframeIntervalSec = options?.keyframeIntervalSec ?? 5;
      const language = options?.language ?? 'en-US';
      const enableBrowserStt = Boolean(options?.enableBrowserStt);
      const streamSessionId = options?.sessionId;
      const streamChunkBytes = options?.streamingChunkBytes;
      activeLanguageRef.current = language;
      browserSttEnabledRef.current = enableBrowserStt;
      activeAppContextRef.current =
        options?.initialAppContext || 'Full Desktop (All Apps)';

      const abortStart = (
        dStream: MediaStream | null,
        mStream: MediaStream | null
      ) => {
        stopStreamTracks(dStream);
        stopStreamTracks(mStream);
        if (mountedRef.current && startAttemptRef.current === attempt) {
          stateRef.current = 'idle';
          setState('idle');
        }
      };

      if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
        abortStart(null, null);
        setError(
          'Screen recording APIs are unavailable in this environment. Try Upload + Voiceover or the Multi-App Ops Sandbox.'
        );
        return false;
      }

      let displayStream: MediaStream | null = null;
      try {
        if (options?.desktopSourceId) {
          // Electron desktopCapturer source constraint
          const electronVideoConstraint = {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: options.desktopSourceId,
              maxFrameRate: 15,
            },
          } as unknown as MediaTrackConstraints;

          displayStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: electronVideoConstraint,
          });
        } else if (navigator.mediaDevices.getDisplayMedia) {
          displayStream = await navigator.mediaDevices.getDisplayMedia({
            video: {
              frameRate: 15,
              displaySurface: 'monitor',
            } as MediaTrackConstraints,
            audio: true,
          });
        } else {
          abortStart(null, null);
          setError(
            'Screen sharing is not supported in this browser. Switch to Mobile / File Upload or Multi-App Ops Sandbox.'
          );
          return false;
        }
      } catch (err) {
        abortStart(null, null);
        const cancelled =
          err instanceof DOMException &&
          (err.name === 'NotAllowedError' || err.name === 'AbortError');
        if (mountedRef.current) {
          setError(
            cancelled
              ? 'Screen capture permission was cancelled. Pick a window/screen to record, or use the Multi-App Ops Sandbox.'
              : 'Unable to start screen capture. Try the Multi-App Ops Sandbox or upload a recording.'
          );
        }
        return false;
      }

      if (
        !mountedRef.current ||
        stateRef.current !== 'starting' ||
        startAttemptRef.current !== attempt
      ) {
        abortStart(displayStream, null);
        return false;
      }

      let micStream: MediaStream | null = null;
      if (includeMic && navigator.mediaDevices.getUserMedia) {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
        } catch {
          if (mountedRef.current) {
            setError(
              'Screen recording started without microphone access. You can type narration notes live below.'
            );
          }
        }
      }

      if (
        !mountedRef.current ||
        stateRef.current !== 'starting' ||
        startAttemptRef.current !== attempt
      ) {
        abortStart(displayStream, micStream);
        return false;
      }

      screenStreamRef.current = displayStream;
      micStreamRef.current = micStream;
      setScreenStream(displayStream);
      setScreenEnabled(true);
      setMicEnabled(Boolean(micStream));

      // Hidden video element for crisp canvas keyframe extraction
      const videoEl = document.createElement('video');
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.srcObject = displayStream;
      hiddenVideoRef.current = videoEl;
      void videoEl.play().catch(() => {});

      // Monitor OS/browser "Stop sharing" action: stop gracefully & preserve captured blobs
      const primaryVideoTrack = displayStream.getVideoTracks()[0];
      if (primaryVideoTrack) {
        primaryVideoTrack.onended = () => {
          if (
            stateRef.current !== 'recording' &&
            stateRef.current !== 'paused'
          ) {
            return;
          }
          const stopFn = stopFnRef.current;
          if (!stopFn) {
            setScreenEnabled(false);
            clearKeyframeTimers();
            return;
          }
          void stopFn().then((result) => {
            if (!mountedRef.current) return;
            setError(
              'Screen sharing ended from the browser or OS — recording stopped automatically and your captured video and frames were preserved.'
            );
            onScreenShareEndedRef.current?.(result);
          });
        };
      }

      // Start screen MediaRecorder (mux microphone audio into the video so playback includes your voice)
      try {
        const videoMime = pickSupportedMime([
          'video/webm;codecs=vp9,opus',
          'video/webm;codecs=vp8,opus',
          'video/webm',
          'video/mp4',
        ]);
        screenMimeRef.current = videoMime || 'video/webm';
        if (streamSessionId) {
          const ext = mimeToExt(screenMimeRef.current, 'webm');
          screenStreamUploadRef.current = createLiveChunkStream(
            streamSessionId,
            'screen_video',
            `screen-capture.${ext}`,
            screenMimeRef.current,
            streamChunkBytes
          );
        }

        let recordingStream: MediaStream = displayStream;
        const displayAudioTracks = displayStream.getAudioTracks();
        const micAudioTracks = micStream?.getAudioTracks() ?? [];
        if (micAudioTracks.length > 0 && typeof MediaStream !== 'undefined') {
          try {
            if (displayAudioTracks.length > 0 && typeof AudioContext !== 'undefined') {
              const mixCtx = new AudioContext();
              const dest = mixCtx.createMediaStreamDestination();
              mixCtx.createMediaStreamSource(new MediaStream(displayAudioTracks)).connect(dest);
              mixCtx.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(dest);
              muxedAudioCtxRef.current = mixCtx;
              recordingStream = new MediaStream([
                ...displayStream.getVideoTracks(),
                ...dest.stream.getAudioTracks(),
              ]);
            } else {
              recordingStream = new MediaStream([
                ...displayStream.getVideoTracks(),
                ...micAudioTracks,
              ]);
            }
          } catch {
            recordingStream = displayStream;
          }
        }

        const sRecorder = videoMime
          ? new MediaRecorder(recordingStream, { mimeType: videoMime })
          : new MediaRecorder(recordingStream);

        sRecorder.ondataavailable = (ev: BlobEvent) => {
          if (!ev.data || ev.data.size === 0) return;
          const liveStream = screenStreamUploadRef.current;
          if (
            !liveStream &&
            mediaBufferedBytesRef.current + ev.data.size > MAX_MEDIA_BUFFER_BYTES
          ) {
            if (!mediaCapWarnedRef.current && mountedRef.current) {
              mediaCapWarnedRef.current = true;
              setError(
                'Recording reached the 250 MB in-memory buffer limit. Stop recording now to upload your capture safely.'
              );
            }
            return;
          }
          mediaBufferedBytesRef.current += ev.data.size;
          screenChunksRef.current.push(ev.data);
          screenPendingBytesRef.current += ev.data.size;

          // Flush buffered chunks to server once threshold (5 MB) is reached so RAM stays flat.
          if (
            liveStream &&
            !liveStream.failed &&
            !liveStream.aborted &&
            screenPendingBytesRef.current >= liveStream.thresholdBytes
          ) {
            const drained = screenChunksRef.current;
            const drainedBytes = screenPendingBytesRef.current;
            screenChunksRef.current = [];
            screenPendingBytesRef.current = 0;
            mediaBufferedBytesRef.current = Math.max(
              0,
              mediaBufferedBytesRef.current - drainedBytes
            );
            enqueueLiveChunkPart(
              liveStream,
              new Blob(drained, { type: liveStream.mimeType })
            );
          }
        };
        screenRecorderRef.current = sRecorder;
        sRecorder.start(500);
      } catch {
        setError(
          'Live video encoding is limited in this browser; capturing keyframes and voice instead.'
        );
      }

      // Start dedicated voice MediaRecorder
      if (micStream) {
        try {
          const audioMime = pickSupportedMime([
            'audio/webm;codecs=opus',
            'audio/webm',
            'audio/mp4',
          ]);
          voiceMimeRef.current = audioMime || 'audio/webm';
          if (streamSessionId) {
            const ext = mimeToExt(voiceMimeRef.current, 'webm');
            voiceStreamUploadRef.current = createLiveChunkStream(
              streamSessionId,
              'voice_audio',
              `voice-narration.${ext}`,
              voiceMimeRef.current,
              streamChunkBytes
            );
          }
          const vRecorder = audioMime
            ? new MediaRecorder(micStream, { mimeType: audioMime })
            : new MediaRecorder(micStream);

          vRecorder.ondataavailable = (ev: BlobEvent) => {
            if (!ev.data || ev.data.size === 0) return;
            const liveStream = voiceStreamUploadRef.current;
            if (
              !liveStream &&
              mediaBufferedBytesRef.current + ev.data.size > MAX_MEDIA_BUFFER_BYTES
            ) {
              return;
            }
            mediaBufferedBytesRef.current += ev.data.size;
            voiceChunksRef.current.push(ev.data);
            voicePendingBytesRef.current += ev.data.size;

            if (
              liveStream &&
              !liveStream.failed &&
              !liveStream.aborted &&
              voicePendingBytesRef.current >= liveStream.thresholdBytes
            ) {
              const drained = voiceChunksRef.current;
              const drainedBytes = voicePendingBytesRef.current;
              voiceChunksRef.current = [];
              voicePendingBytesRef.current = 0;
              mediaBufferedBytesRef.current = Math.max(
                0,
                mediaBufferedBytesRef.current - drainedBytes
              );
              enqueueLiveChunkPart(
                liveStream,
                new Blob(drained, { type: liveStream.mimeType })
              );
            }
          };
          voiceRecorderRef.current = vRecorder;
          vRecorder.start(400);
        } catch {
          // Keep going with screen + narration
        }
      }

      stateRef.current = 'recording';
      setState('recording');
      startClock();
      startKeyframeExtractionLoop(keyframeIntervalSec);
      startOsWindowWatcher();
      startWaveformLoop(micStream ?? displayStream);
      if (micStream && enableBrowserStt) {
        startSpeechRecognition(language);
      }

      return true;
    },
    [
      abortAllLiveChunkStreams,
      clearKeyframeTimers,
      createLiveChunkStream,
      enqueueLiveChunkPart,
      startClock,
      startKeyframeExtractionLoop,
      startOsWindowWatcher,
      startSpeechRecognition,
      startWaveformLoop,
    ]
  );

  const startVoiceOnlyCapture = useCallback(
    async (options?: StartVoiceOnlyOptions): Promise<boolean> => {
      if (stateRef.current !== 'idle') return false;

      const attempt = ++startAttemptRef.current;
      stateRef.current = 'starting';
      setState('starting');

      setError(null);
      abortAllLiveChunkStreams();
      voiceChunksRef.current = [];
      voicePendingBytesRef.current = 0;
      mediaBufferedBytesRef.current = 0;
      mediaCapWarnedRef.current = false;
      accumulatedMsRef.current = 0;
      setElapsedMs(0);

      const language = options?.language ?? 'en-US';
      const enableBrowserStt = Boolean(options?.enableBrowserStt);
      const streamSessionId = options?.sessionId;
      const streamChunkBytes = options?.streamingChunkBytes;
      activeLanguageRef.current = language;
      browserSttEnabledRef.current = enableBrowserStt;
      const allowSilentFallback = options?.allowSilentFallback ?? false;

      const abortStart = (mStream: MediaStream | null) => {
        stopStreamTracks(mStream);
        if (mountedRef.current && startAttemptRef.current === attempt) {
          stateRef.current = 'idle';
          setState('idle');
        }
      };

      let micStream: MediaStream | null = null;
      if (navigator.mediaDevices?.getUserMedia) {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
        } catch {
          if (!allowSilentFallback) {
            abortStart(null);
            if (mountedRef.current) {
              setError(
                'Microphone permission was denied or unavailable. Enable microphone access or type your narration notes below.'
              );
            }
            return false;
          }
          if (mountedRef.current) {
            setError(
              'Microphone unavailable — recording in interactive sandbox timeline mode. Click app actions or type narration notes below.'
            );
          }
        }
      } else if (!allowSilentFallback) {
        abortStart(null);
        setError(
          'Microphone recording is not supported here. Type your narration notes directly below.'
        );
        return false;
      }

      if (
        !mountedRef.current ||
        stateRef.current !== 'starting' ||
        startAttemptRef.current !== attempt
      ) {
        abortStart(micStream);
        return false;
      }

      micStreamRef.current = micStream;
      setMicEnabled(Boolean(micStream));
      setScreenEnabled(false);

      if (micStream) {
        try {
          const audioMime = pickSupportedMime([
            'audio/webm;codecs=opus',
            'audio/webm',
            'audio/mp4',
          ]);
          voiceMimeRef.current = audioMime || 'audio/webm';
          if (streamSessionId) {
            const ext = mimeToExt(voiceMimeRef.current, 'webm');
            voiceStreamUploadRef.current = createLiveChunkStream(
              streamSessionId,
              'voice_audio',
              `voice-narration.${ext}`,
              voiceMimeRef.current,
              streamChunkBytes
            );
          }
          const vRecorder = audioMime
            ? new MediaRecorder(micStream, { mimeType: audioMime })
            : new MediaRecorder(micStream);

          vRecorder.ondataavailable = (ev: BlobEvent) => {
            if (!ev.data || ev.data.size === 0) return;
            const liveStream = voiceStreamUploadRef.current;
            if (
              !liveStream &&
              mediaBufferedBytesRef.current + ev.data.size > MAX_MEDIA_BUFFER_BYTES
            ) {
              return;
            }
            mediaBufferedBytesRef.current += ev.data.size;
            voiceChunksRef.current.push(ev.data);
            voicePendingBytesRef.current += ev.data.size;

            if (
              liveStream &&
              !liveStream.failed &&
              !liveStream.aborted &&
              voicePendingBytesRef.current >= liveStream.thresholdBytes
            ) {
              const drained = voiceChunksRef.current;
              const drainedBytes = voicePendingBytesRef.current;
              voiceChunksRef.current = [];
              voicePendingBytesRef.current = 0;
              mediaBufferedBytesRef.current = Math.max(
                0,
                mediaBufferedBytesRef.current - drainedBytes
              );
              enqueueLiveChunkPart(
                liveStream,
                new Blob(drained, { type: liveStream.mimeType })
              );
            }
          };
          voiceRecorderRef.current = vRecorder;
          vRecorder.start(400);
        } catch {
          // Continue with timeline & narration
        }
      }

      stateRef.current = 'recording';
      setState('recording');
      startClock();
      if (micStream) {
        startWaveformLoop(micStream);
        if (enableBrowserStt) {
          startSpeechRecognition(language);
        }
      }

      return true;
    },
    [
      abortAllLiveChunkStreams,
      createLiveChunkStream,
      enqueueLiveChunkPart,
      startClock,
      startSpeechRecognition,
      startWaveformLoop,
    ]
  );

  const pause = useCallback(() => {
    privacyAutoPausedRef.current = false;
    setPrivacyAutoPausedRule(null);
    pauseInternal();
  }, [pauseInternal]);

  const resume = useCallback(() => {
    privacyAutoPausedRef.current = false;
    setPrivacyAutoPausedRule(null);
    resumeInternal();
  }, [resumeInternal]);

  const stop = useCallback(async (): Promise<StopCaptureResult> => {
    if (
      stateRef.current === 'idle' ||
      stateRef.current === 'stopping' ||
      stateRef.current === 'starting'
    ) {
      return {
        screenVideoBlob: null,
        screenMimeType: screenMimeRef.current,
        voiceAudioBlob: null,
        voiceMimeType: voiceMimeRef.current,
        streamedScreenAsset: null,
        streamedVoiceAsset: null,
        durationMs: accumulatedMsRef.current,
        transcript: transcriptRef.current,
        keyframes: keyframesRef.current,
      };
    }

    const finalDurationMs = getCurrentElapsedMs();
    stopClock();
    stateRef.current = 'stopping';
    setState('stopping');

    clearKeyframeTimers();
    clearOsWindowWatcher();
    stopSpeechRecognition();
    stopWaveformLoop();

    const [screenResult, voiceResult] = await Promise.all([
      stopMediaRecorderAsync(
        screenRecorderRef.current,
        () => screenChunksRef.current,
        screenMimeRef.current
      ),
      stopMediaRecorderAsync(
        voiceRecorderRef.current,
        () => voiceChunksRef.current,
        voiceMimeRef.current
      ),
    ]);

    const activeScreenStream = screenStreamUploadRef.current;
    const activeVoiceStream = voiceStreamUploadRef.current;
    screenStreamUploadRef.current = null;
    voiceStreamUploadRef.current = null;

    const [finalScreen, finalVoice] = await Promise.all([
      finalizeLiveChunkStream(activeScreenStream, screenResult.blob, finalDurationMs),
      finalizeLiveChunkStream(activeVoiceStream, voiceResult.blob, finalDurationMs),
    ]);

    if (finalScreen.streamedAsset) {
      screenChunksRef.current = [];
      screenPendingBytesRef.current = 0;
    }
    if (finalVoice.streamedAsset) {
      voiceChunksRef.current = [];
      voicePendingBytesRef.current = 0;
    }

    screenRecorderRef.current = null;
    voiceRecorderRef.current = null;
    releaseAllStreams();

    stateRef.current = 'idle';
    if (mountedRef.current) {
      setState('idle');
      setElapsedMs(finalDurationMs);
      setStreamingUploadStatus(IDLE_STREAMING_STATUS);
    }

    return {
      screenVideoBlob: finalScreen.blob,
      screenMimeType: screenResult.mimeType,
      voiceAudioBlob: finalVoice.blob,
      voiceMimeType: voiceResult.mimeType,
      streamedScreenAsset: finalScreen.streamedAsset,
      streamedVoiceAsset: finalVoice.streamedAsset,
      durationMs: finalDurationMs,
      transcript: transcriptRef.current,
      keyframes: keyframesRef.current,
    };
  }, [
    clearKeyframeTimers,
    clearOsWindowWatcher,
    finalizeLiveChunkStream,
    getCurrentElapsedMs,
    releaseAllStreams,
    stopClock,
    stopSpeechRecognition,
    stopWaveformLoop,
  ]);

  useEffect(() => {
    stopFnRef.current = stop;
  }, [stop]);

  const clearCapturedBuffers = useCallback(() => {
    abortAllLiveChunkStreams();
    screenChunksRef.current = [];
    voiceChunksRef.current = [];
    screenPendingBytesRef.current = 0;
    voicePendingBytesRef.current = 0;
    mediaBufferedBytesRef.current = 0;
    mediaCapWarnedRef.current = false;
    accumulatedMsRef.current = 0;
    lastKeyframeAtRef.current = 0;
    prevLumaGridRef.current = null;
    revokeAllKeyframeUrls();
    setElapsedMs(0);
    setLiveTranscript([]);
    setInterimTranscript('');
    setCapturedKeyframes([]);
    setPrivacyAutoPausedRule(null);
    setError(null);
  }, [abortAllLiveChunkStreams, revokeAllKeyframeUrls]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    state,
    elapsedMs,
    subscribeWaveform,
    liveTranscript,
    interimTranscript,
    capturedKeyframes,
    screenStream,
    micEnabled,
    screenEnabled,
    activeOsWindow,
    privacyAutoPausedRule,
    streamingUploadStatus,
    error,
    startDesktopCapture,
    startVoiceOnlyCapture,
    pause,
    resume,
    stop,
    captureKeyframeNow,
    addExternalKeyframe,
    setLiveTranscript,
    clearCapturedBuffers,
    clearError,
  };
}
