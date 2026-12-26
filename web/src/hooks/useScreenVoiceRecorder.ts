import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

export type RecorderState = 'idle' | 'recording' | 'paused' | 'stopping';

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
  dataUrl: string;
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
}

export interface StartVoiceOnlyOptions {
  language?: string;
  allowSilentFallback?: boolean;
}

export interface StopCaptureResult {
  screenVideoBlob: Blob | null;
  screenMimeType: string;
  voiceAudioBlob: Blob | null;
  voiceMimeType: string;
  durationMs: number;
  transcript: CapturedTranscriptLine[];
  keyframes: CapturedKeyframe[];
}

export interface UseScreenVoiceRecorderResult {
  state: RecorderState;
  elapsedMs: number;
  audioLevels: number[];
  liveTranscript: CapturedTranscriptLine[];
  interimTranscript: string;
  capturedKeyframes: CapturedKeyframe[];
  screenStream: MediaStream | null;
  micEnabled: boolean;
  screenEnabled: boolean;
  activeOsWindow: OsActiveWindowInfo | null;
  privacyAutoPausedRule: string | null;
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
    dataUrl: string;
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
  chunks: Blob[],
  fallbackMime: string
): Promise<{ blob: Blob | null; mimeType: string }> {
  return new Promise((resolve) => {
    if (!recorder) {
      if (chunks.length > 0) {
        resolve({
          blob: new Blob(chunks, { type: fallbackMime }),
          mimeType: fallbackMime,
        });
      } else {
        resolve({ blob: null, mimeType: fallbackMime });
      }
      return;
    }

    if (recorder.state === 'inactive') {
      const mime = recorder.mimeType || fallbackMime;
      resolve({
        blob: chunks.length > 0 ? new Blob(chunks, { type: mime }) : null,
        mimeType: mime,
      });
      return;
    }

    const mime = recorder.mimeType || fallbackMime;
    recorder.onstop = () => {
      resolve({
        blob: chunks.length > 0 ? new Blob(chunks, { type: mime }) : null,
        mimeType: mime,
      });
    };
    try {
      recorder.stop();
    } catch {
      resolve({
        blob: chunks.length > 0 ? new Blob(chunks, { type: mime }) : null,
        mimeType: mime,
      });
    }
  });
}

export function useScreenVoiceRecorder(): UseScreenVoiceRecorderResult {
  const [state, setState] = useState<RecorderState>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [audioLevels, setAudioLevels] = useState<number[]>(IDLE_LEVELS);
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
  const [error, setError] = useState<string | null>(null);

  const stateRef = useRef<RecorderState>('idle');
  const screenStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const screenRecorderRef = useRef<MediaRecorder | null>(null);
  const voiceRecorderRef = useRef<MediaRecorder | null>(null);
  const screenChunksRef = useRef<Blob[]>([]);
  const voiceChunksRef = useRef<Blob[]>([]);
  const screenMimeRef = useRef<string>('video/webm');
  const voiceMimeRef = useRef<string>('audio/webm');

  const hiddenVideoRef = useRef<HTMLVideoElement | null>(null);
  const hiddenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sceneCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const prevLumaGridRef = useRef<Float32Array | null>(null);
  const sceneDetectTimerRef = useRef<number | null>(null);
  const lastKeyframeAtRef = useRef<number>(0);

  const windowPollTimerRef = useRef<number | null>(null);
  const windowPollInFlightRef = useRef<boolean>(false);
  const lastWindowKeyRef = useRef<string>('');
  const activeOsWindowRef = useRef<OsActiveWindowInfo | null>(null);
  const privacyAutoPausedRef = useRef<boolean>(false);
  const activeLanguageRef = useRef<string>('en-US');

  const keyframeTimerRef = useRef<number | null>(null);
  const initialFrameTimeoutRef = useRef<number | null>(null);
  const keyframeIntervalMsRef = useRef<number>(5000);
  const activeAppContextRef = useRef<string>('Full Desktop (All Apps)');

  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const sttErrorCountRef = useRef<number>(0);

  const clockTimerRef = useRef<number | null>(null);
  const accumulatedMsRef = useRef<number>(0);
  const segmentStartedAtRef = useRef<number>(0);

  const transcriptRef = useRef<CapturedTranscriptLine[]>([]);
  const keyframesRef = useRef<CapturedKeyframe[]>([]);

  useEffect(() => {
    transcriptRef.current = liveTranscript;
  }, [liveTranscript]);

  useEffect(() => {
    keyframesRef.current = capturedKeyframes;
  }, [capturedKeyframes]);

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
    setAudioLevels(IDLE_LEVELS);
  }, []);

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
        const tick = () => {
          if (stateRef.current === 'recording' && analyserRef.current) {
            analyserRef.current.getByteFrequencyData(bins);
            const nextLevels: number[] = [];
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
              nextLevels.push(Math.max(0.08, Math.min(1, avg * 1.45)));
            }
            setAudioLevels(nextLevels);
          } else {
            setAudioLevels(IDLE_LEVELS);
          }
          rafRef.current = requestAnimationFrame(tick);
        };

        rafRef.current = requestAnimationFrame(tick);
      } catch {
        // Ignore audio meter init failures
      }
    },
    [stopWaveformLoop]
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
        recognition.lang = language || 'en-US';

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

  const captureKeyframeNow = useCallback(
    async (
      label?: string,
      appContext?: string,
      meta?: CapturedKeyframeMetadata
    ): Promise<CapturedKeyframe | null> => {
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
      const dataUrl = canvas.toDataURL('image/jpeg', 0.78);

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas?.toBlob((result) => resolve(result), 'image/jpeg', 0.82);
      });
      if (!blob) return null;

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
        dataUrl,
      };

      setCapturedKeyframes((prev) => [...prev, frame]);
      return frame;
    },
    [getCurrentElapsedMs]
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
      dataUrl: string;
    }): CapturedKeyframe => {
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
        dataUrl: frame.dataUrl,
      };
      setCapturedKeyframes((prev) => [...prev, created]);
      return created;
    },
    [getCurrentElapsedMs]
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
    if (micStreamRef.current) {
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

  useEffect(() => {
    return () => {
      stateRef.current = 'idle';
      clearKeyframeTimers();
      clearOsWindowWatcher();
      stopClock();
      stopSpeechRecognition();
      stopWaveformLoop();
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
    };
  }, [
    clearKeyframeTimers,
    clearOsWindowWatcher,
    releaseAllStreams,
    stopClock,
    stopSpeechRecognition,
    stopWaveformLoop,
  ]);

  const startDesktopCapture = useCallback(
    async (options?: StartDesktopCaptureOptions): Promise<boolean> => {
      if (stateRef.current !== 'idle') return false;

      setError(null);
      screenChunksRef.current = [];
      voiceChunksRef.current = [];
      accumulatedMsRef.current = 0;
      setElapsedMs(0);

      const includeMic = options?.includeMic ?? true;
      const keyframeIntervalSec = options?.keyframeIntervalSec ?? 5;
      const language = options?.language ?? 'en-US';
      activeLanguageRef.current = language;
      activeAppContextRef.current =
        options?.initialAppContext || 'Full Desktop (All Apps)';

      if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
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
          setError(
            'Screen sharing is not supported in this browser. Switch to Mobile / File Upload or Multi-App Ops Sandbox.'
          );
          return false;
        }
      } catch (err) {
        const cancelled =
          err instanceof DOMException &&
          (err.name === 'NotAllowedError' || err.name === 'AbortError');
        setError(
          cancelled
            ? 'Screen capture permission was cancelled. Pick a window/screen to record, or use the Multi-App Ops Sandbox.'
            : 'Unable to start screen capture. Try the Multi-App Ops Sandbox or upload a recording.'
        );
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
          setError(
            'Screen recording started without microphone access. You can type narration notes live below.'
          );
        }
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

      // Monitor OS/browser "Stop sharing" action
      const primaryVideoTrack = displayStream.getVideoTracks()[0];
      if (primaryVideoTrack) {
        primaryVideoTrack.onended = () => {
          setScreenEnabled(false);
          clearKeyframeTimers();
        };
      }

      // Start screen MediaRecorder
      try {
        const videoMime = pickSupportedMime([
          'video/webm;codecs=vp9,opus',
          'video/webm;codecs=vp8,opus',
          'video/webm',
          'video/mp4',
        ]);
        screenMimeRef.current = videoMime || 'video/webm';
        const sRecorder = videoMime
          ? new MediaRecorder(displayStream, { mimeType: videoMime })
          : new MediaRecorder(displayStream);

        sRecorder.ondataavailable = (ev: BlobEvent) => {
          if (ev.data && ev.data.size > 0) {
            screenChunksRef.current.push(ev.data);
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
          const vRecorder = audioMime
            ? new MediaRecorder(micStream, { mimeType: audioMime })
            : new MediaRecorder(micStream);

          vRecorder.ondataavailable = (ev: BlobEvent) => {
            if (ev.data && ev.data.size > 0) {
              voiceChunksRef.current.push(ev.data);
            }
          };
          voiceRecorderRef.current = vRecorder;
          vRecorder.start(400);
        } catch {
          // Keep going with screen + STT
        }
      }

      stateRef.current = 'recording';
      setState('recording');
      startClock();
      startKeyframeExtractionLoop(keyframeIntervalSec);
      startOsWindowWatcher();
      startWaveformLoop(micStream ?? displayStream);
      if (micStream) {
        startSpeechRecognition(language);
      }

      return true;
    },
    [
      clearKeyframeTimers,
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

      setError(null);
      voiceChunksRef.current = [];
      accumulatedMsRef.current = 0;
      setElapsedMs(0);

      const language = options?.language ?? 'en-US';
      activeLanguageRef.current = language;
      const allowSilentFallback = options?.allowSilentFallback ?? false;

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
            setError(
              'Microphone permission was denied or unavailable. Enable microphone access or type your narration notes below.'
            );
            return false;
          }
          setError(
            'Microphone unavailable — recording in interactive sandbox timeline mode. Click app actions or type narration notes below.'
          );
        }
      } else if (!allowSilentFallback) {
        setError(
          'Microphone recording is not supported here. Type your narration notes directly below.'
        );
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
          const vRecorder = audioMime
            ? new MediaRecorder(micStream, { mimeType: audioMime })
            : new MediaRecorder(micStream);

          vRecorder.ondataavailable = (ev: BlobEvent) => {
            if (ev.data && ev.data.size > 0) {
              voiceChunksRef.current.push(ev.data);
            }
          };
          voiceRecorderRef.current = vRecorder;
          vRecorder.start(400);
        } catch {
          // Continue with timeline & STT
        }
      }

      stateRef.current = 'recording';
      setState('recording');
      startClock();
      if (micStream) {
        startWaveformLoop(micStream);
        startSpeechRecognition(language);
      }

      return true;
    },
    [startClock, startSpeechRecognition, startWaveformLoop]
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
    if (stateRef.current === 'idle' || stateRef.current === 'stopping') {
      return {
        screenVideoBlob: null,
        screenMimeType: screenMimeRef.current,
        voiceAudioBlob: null,
        voiceMimeType: voiceMimeRef.current,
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
        screenChunksRef.current,
        screenMimeRef.current
      ),
      stopMediaRecorderAsync(
        voiceRecorderRef.current,
        voiceChunksRef.current,
        voiceMimeRef.current
      ),
    ]);

    screenRecorderRef.current = null;
    voiceRecorderRef.current = null;
    releaseAllStreams();

    stateRef.current = 'idle';
    setState('idle');
    setElapsedMs(finalDurationMs);

    return {
      screenVideoBlob: screenResult.blob,
      screenMimeType: screenResult.mimeType,
      voiceAudioBlob: voiceResult.blob,
      voiceMimeType: voiceResult.mimeType,
      durationMs: finalDurationMs,
      transcript: transcriptRef.current,
      keyframes: keyframesRef.current,
    };
  }, [
    clearKeyframeTimers,
    clearOsWindowWatcher,
    getCurrentElapsedMs,
    releaseAllStreams,
    stopClock,
    stopSpeechRecognition,
    stopWaveformLoop,
  ]);

  const clearCapturedBuffers = useCallback(() => {
    screenChunksRef.current = [];
    voiceChunksRef.current = [];
    accumulatedMsRef.current = 0;
    lastKeyframeAtRef.current = 0;
    prevLumaGridRef.current = null;
    setElapsedMs(0);
    setLiveTranscript([]);
    setInterimTranscript('');
    setCapturedKeyframes([]);
    setPrivacyAutoPausedRule(null);
    setError(null);
  }, []);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    state,
    elapsedMs,
    audioLevels,
    liveTranscript,
    interimTranscript,
    capturedKeyframes,
    screenStream,
    micEnabled,
    screenEnabled,
    activeOsWindow,
    privacyAutoPausedRule,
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
