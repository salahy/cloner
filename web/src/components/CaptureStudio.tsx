import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import type {
  AgentSpec,
  DemoPresetInfo,
  PlatformType,
  ProviderSettings,
  RecordingSession,
  SecurityGovernanceConfig,
} from '@cloner/shared';
import {
  AlertCircle,
  ArrowRight,
  Bookmark,
  CheckCircle2,
  EyeOff,
  FileAudio,
  Film,
  Globe,
  Layers,
  Lock,
  Mic,
  MicOff,
  Monitor,
  Pause,
  Play,
  Plus,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Video,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api/client';
import {
  getClonerDesktopBridge,
  useScreenVoiceRecorder,
} from '../hooks/useScreenVoiceRecorder';
import type {
  CapturedKeyframe,
  CapturedTranscriptLine,
  DesktopCaptureSource,
  StopCaptureResult,
} from '../hooks/useScreenVoiceRecorder';
import { PracticeWorkspace } from './PracticeWorkspace';
import type { PracticeActionEvent } from './PracticeWorkspace';
import { sampleKeyframesEvenly } from '../utils/captureMedia';
import { uploadMediaSmart } from '../utils/chunkedUpload';
import '../styles/studio.css';

export interface CaptureStudioProps {
  session: RecordingSession | null;
  settings: ProviderSettings | null;
  securityConfig?: SecurityGovernanceConfig | null;
  demoPresets: DemoPresetInfo[];
  onSessionCreated: (session: RecordingSession) => void;
  onSessionUpdated: (session: RecordingSession) => void;
  onProceedToUnderstand: (session: RecordingSession) => void;
  onQuickAgentBuilt?: (agent: AgentSpec, session: RecordingSession) => void;
  onToast: (message: string, isError?: boolean) => void;
}

const QUICK_DESCRIBE_EXAMPLES: Array<{ label: string; text: string }> = [
  {
    label: 'Outlook → Move email',
    text: "Open Majdi's email in Outlook and move it to the Payments folder",
  },
  {
    label: 'عربي · نقل إيميل أوتلوك',
    text: 'افتح إيميل مجدي في أوتلوك وانقله إلى مجلد الدفعات',
  },
  {
    label: 'Excel → Daily report',
    text: 'Open the daily invoice sheet in Excel, sum today totals, and draft a summary email in Outlook',
  },
];

type CaptureMode = 'live' | 'upload' | 'sandbox';

interface PendingMarker {
  id: string;
  timestampMs: number;
  label: string;
  appContext: string;
  note?: string;
  windowTitle?: string;
  processName?: string;
  uiControl?: string;
  hotkey?: string;
}

const DEFAULT_APP_CONTEXT = 'Full Desktop (All Apps)';

const COMMON_APP_CONTEXT_PRESETS = [
  'Microsoft Excel',
  'File Explorer / PDF',
  'Terminal / ERP',
  'Browser / Portal',
  'Email Client',
];

const DEFAULT_SENSITIVE_WINDOW_BLOCKLIST = [
  '1Password',
  'KeePassXC',
  'Windows Hello',
  'SWIFT HSM Token',
];

function formatTimecode(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalTenths = Math.floor(safeMs / 100);
  const tenths = totalTenths % 10;
  const totalSecs = Math.floor(totalTenths / 10);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function formatShortTs(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatPrivacyMode(
  mode: ProviderSettings['privacyMode'] | undefined
): string {
  switch (mode) {
    case 'local_only':
      return 'Local Only';
    case 'redacted_cloud':
      return 'Redacted Cloud';
    case 'standard_cloud':
      return 'Cloud Multimodal';
    default:
      return 'Local Only';
  }
}

function computeLumaGridFromCanvas(
  sourceCanvas: HTMLCanvasElement,
  scratchCanvas: HTMLCanvasElement
): Float32Array | null {
  const w = scratchCanvas.width;
  const h = scratchCanvas.height;
  const sCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!sCtx) return null;
  sCtx.drawImage(sourceCanvas, 0, 0, w, h);
  const data = sCtx.getImageData(0, 0, w, h).data;
  const total = w * h;
  const grid = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    grid[i] =
      (0.299 * (data[p] ?? 0) +
        0.587 * (data[p + 1] ?? 0) +
        0.114 * (data[p + 2] ?? 0)) /
      255;
  }
  return grid;
}

function meanGridDiff(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / len;
}

async function extractKeyframesFromVideoFile(
  file: File,
  maxCount = 10
): Promise<{ keyframes: CapturedKeyframe[]; durationMs: number }> {
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = objectUrl;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Metadata timeout')), 7000);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('Unsupported video codec'));
      };
    });

    const durationSec =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : 10;
    const durationMs = Math.round(durationSec * 1000);

    const vw = video.videoWidth || 960;
    const vh = video.videoHeight || 540;
    const scale = Math.min(1, 960 / vw);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(320, Math.round(vw * scale));
    canvas.height = Math.max(180, Math.round(vh * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { keyframes: [], durationMs };
    }

    const lumaCanvas = document.createElement('canvas');
    lumaCanvas.width = 64;
    lumaCanvas.height = 36;

    const sampleCount = 16;
    const candidates: Array<{
      seekSec: number;
      diffScore: number;
      frame: CapturedKeyframe;
    }> = [];
    let prevGrid: Float32Array | null = null;

    for (let i = 0; i < sampleCount; i += 1) {
      const fraction = 0.03 + (i / (sampleCount - 1)) * 0.94;
      const seekSec = Math.min(
        Math.max(0.1, durationSec * fraction),
        Math.max(0.1, durationSec - 0.15)
      );

      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 2500);
        video.onseeked = () => {
          window.clearTimeout(timer);
          resolve();
        };
        try {
          video.currentTime = seekSec;
        } catch {
          window.clearTimeout(timer);
          resolve();
        }
      });

      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const grid = computeLumaGridFromCanvas(canvas, lumaCanvas);
      const diffScore =
        prevGrid && grid ? meanGridDiff(grid, prevGrid) : i === 0 ? 1 : 0;
      if (grid) {
        prevGrid = grid;
      }

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((res) => resolve(res), 'image/jpeg', 0.8);
      });

      if (blob) {
        candidates.push({
          seekSec,
          diffScore,
          frame: {
            id: `upload-kf-${Date.now()}-${i}`,
            timestampMs: Math.round(seekSec * 1000),
            label:
              i === 0
                ? 'Opening Screen Frame'
                : diffScore > 0.11
                ? 'Screen / App Transition'
                : `Uploaded Frame ${i + 1}`,
            appContext: file.name,
            blob,
            previewUrl: URL.createObjectURL(blob),
          },
        });
      }
    }

    // Keep the sharpest distinct scene transitions up to maxCount, sorted chronologically
    const selected =
      candidates.length <= maxCount
        ? candidates
        : [
            candidates[0],
            ...[...candidates.slice(1)]
              .sort((a, b) => b.diffScore - a.diffScore)
              .slice(0, maxCount - 1),
          ].sort((a, b) => a.seekSec - b.seekSec);

    const selectedSet = new Set(selected);
    candidates.forEach((c) => {
      if (!selectedSet.has(c)) {
        URL.revokeObjectURL(c.frame.previewUrl);
      }
    });

    return {
      keyframes: selected.map((c, idx) => ({
        ...c.frame,
        label:
          idx === 0
            ? 'Opening Screen Frame'
            : c.diffScore > 0.11
            ? `Scene Transition ${idx + 1}`
            : `Uploaded Frame ${idx + 1}`,
      })),
      durationMs,
    };
  } catch {
    return { keyframes: [], durationMs: 0 };
  } finally {
    video.src = '';
    URL.revokeObjectURL(objectUrl);
  }
}

interface UploadProgressState {
  sessionId: string | null;
  uploadedVideoFile: File | null;
  uploadedAudioFile: File | null;
  screenBlobUploaded: boolean;
  voiceBlobUploaded: boolean;
  uploadedKeyframeIds: Set<string>;
  uploadedKeyframeUrls: Map<string, string>;
  uploadedMarkerIds: Set<string>;
  uploadedAutoMarkerSigs: Set<string>;
  transcriptUploaded: boolean;
  durationUpdated: boolean;
}

function createUploadProgressState(): UploadProgressState {
  return {
    sessionId: null,
    uploadedVideoFile: null,
    uploadedAudioFile: null,
    screenBlobUploaded: false,
    voiceBlobUploaded: false,
    uploadedKeyframeIds: new Set(),
    uploadedKeyframeUrls: new Map(),
    uploadedMarkerIds: new Set(),
    uploadedAutoMarkerSigs: new Set(),
    transcriptUploaded: false,
    durationUpdated: false,
  };
}

export function CaptureStudio({
  session,
  settings,
  securityConfig,
  demoPresets,
  onSessionCreated,
  onSessionUpdated,
  onProceedToUnderstand,
  onQuickAgentBuilt,
  onToast,
}: CaptureStudioProps) {
  const [quickDescription, setQuickDescription] = useState('');
  const [quickDescribeMode, setQuickDescribeMode] = useState<
    null | 'workflow' | 'build_run'
  >(null);
  const [mode, setMode] = useState<CaptureMode>('live');
  const [platform, setPlatform] = useState<PlatformType>(
    session?.platform ?? 'cross-platform'
  );
  const [activeAppContext, setActiveAppContext] = useState<string>(
    DEFAULT_APP_CONTEXT
  );
  const [customApps, setCustomApps] = useState<string[]>([]);
  const [showCustomAppInput, setShowCustomAppInput] = useState(false);
  const [customAppDraft, setCustomAppDraft] = useState('');
  const [manualNote, setManualNote] = useState('');
  const [autoLogSandboxNarration, setAutoLogSandboxNarration] = useState(true);
  // Explicit opt-in for browser SpeechRecognition (sends mic audio to browser speech servers).
  // Defaults OFF so mic audio never leaves the device silently in strict privacy environments.
  const [browserSttEnabled, setBrowserSttEnabled] = useState(false);

  // Electron native desktop source picker
  const [desktopSources, setDesktopSources] = useState<DesktopCaptureSource[]>(
    []
  );
  const [selectedSourceId, setSelectedSourceId] = useState<string | undefined>(
    undefined
  );

  // Pending finalized recording blobs from live/sandbox capture
  const [pendingScreenBlob, setPendingScreenBlob] = useState<{
    blob: Blob;
    mimeType: string;
  } | null>(null);
  const [pendingVoiceBlob, setPendingVoiceBlob] = useState<{
    blob: Blob;
    mimeType: string;
  } | null>(null);
  const [pendingDurationMs, setPendingDurationMs] = useState<number>(0);
  const [pendingMarkers, setPendingMarkers] = useState<PendingMarker[]>([]);

  // Upload mode state
  const [uploadedVideoFile, setUploadedVideoFile] = useState<File | null>(null);
  const [uploadedVideoPreview, setUploadedVideoPreview] = useState<{
    file: File;
    url: string;
  } | null>(null);
  const uploadedVideoUrl =
    uploadedVideoFile && uploadedVideoPreview?.file === uploadedVideoFile
      ? uploadedVideoPreview.url
      : null;
  const [uploadedAudioFile, setUploadedAudioFile] = useState<File | null>(null);
  const [extractedFrames, setExtractedFrames] = useState<CapturedKeyframe[]>([]);
  const [isExtractingFrames, setIsExtractingFrames] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // Preview lightbox / active frame
  const [selectedPreviewFrame, setSelectedPreviewFrame] = useState<{
    url: string;
    label: string;
    timestampMs: number;
  } | null>(null);

  // Busy states
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeStatusText, setAnalyzeStatusText] = useState('');
  const [loadingDemoId, setLoadingDemoId] = useState<string | null>(null);
  const [streamedScreenReady, setStreamedScreenReady] = useState(false);
  const [streamedVoiceReady, setStreamedVoiceReady] = useState(false);

  // Synchronous lock, abort controller & idempotency tracker for save/upload queue
  const analyzingLockRef = useRef(false);
  const uploadProgressRef = useRef<UploadProgressState>(createUploadProgressState());
  const uploadAbortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      uploadAbortControllerRef.current?.abort();
      uploadAbortControllerRef.current = null;
    };
  }, []);

  const handleScreenShareEnded = useCallback(
    (result: StopCaptureResult) => {
      if (result.streamedScreenAsset) {
        setPendingScreenBlob(null);
        setStreamedScreenReady(true);
        uploadProgressRef.current.screenBlobUploaded = true;
      } else if (result.screenVideoBlob) {
        setPendingScreenBlob({
          blob: result.screenVideoBlob,
          mimeType: result.screenMimeType,
        });
      }
      if (result.streamedVoiceAsset) {
        setPendingVoiceBlob(null);
        setStreamedVoiceReady(true);
        uploadProgressRef.current.voiceBlobUploaded = true;
      } else if (result.voiceAudioBlob) {
        setPendingVoiceBlob({
          blob: result.voiceAudioBlob,
          mimeType: result.voiceMimeType,
        });
      }
      setPendingDurationMs((prev) => Math.max(prev, result.durationMs));
      onToast(
        'Screen sharing ended — recording stopped automatically and preserved locally.'
      );
    },
    [onToast]
  );

  const recorder = useScreenVoiceRecorder({
    onScreenShareEnded: handleScreenShareEnded,
  });

  // Track external session transitions without setState inside useEffect
  const currentSessionId = session?.id ?? null;
  const [trackedSessionId, setTrackedSessionId] = useState<string | null>(
    currentSessionId
  );
  const [internalCreatedSessionId, setInternalCreatedSessionId] = useState<
    string | null
  >(null);

  if (currentSessionId !== trackedSessionId) {
    setTrackedSessionId(currentSessionId);
    if (
      currentSessionId &&
      currentSessionId === internalCreatedSessionId
    ) {
      setInternalCreatedSessionId(null);
    } else {
      setPlatform(session?.platform ?? 'cross-platform');
      setPendingScreenBlob(null);
      setPendingVoiceBlob(null);
      setStreamedScreenReady(false);
      setStreamedVoiceReady(false);
      setPendingDurationMs(0);
      setPendingMarkers([]);
      setUploadedVideoFile(null);
      setUploadedAudioFile(null);
      setExtractedFrames([]);
      setSelectedPreviewFrame(null);
    }
  }

  // Reset idempotent upload tracker when switching external sessions
  useEffect(() => {
    if (uploadProgressRef.current.sessionId !== currentSessionId) {
      uploadProgressRef.current = createUploadProgressState();
    }
  }, [currentSessionId]);

  // Revoke extractedFrames object URLs whenever replaced or unmounted
  useEffect(() => {
    const framesToClean = extractedFrames;
    return () => {
      framesToClean.forEach((f) => {
        if (f.previewUrl.startsWith('blob:')) {
          URL.revokeObjectURL(f.previewUrl);
        }
      });
    };
  }, [extractedFrames]);

  // Refs
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const recorderStateRef = useRef(recorder.state);
  const recorderMicEnabledRef = useRef(recorder.micEnabled);

  useEffect(() => {
    recorderStateRef.current = recorder.state;
    recorderMicEnabledRef.current = recorder.micEnabled;
  }, [recorder.micEnabled, recorder.state]);

  // Create preview object URL in useEffect (StrictMode-safe) and revoke on change/unmount
  useEffect(() => {
    if (!uploadedVideoFile) return;
    let cancelled = false;
    const url = URL.createObjectURL(uploadedVideoFile);
    queueMicrotask(() => {
      if (!cancelled) {
        setUploadedVideoPreview({ file: uploadedVideoFile, url });
      }
    });
    return () => {
      cancelled = true;
      URL.revokeObjectURL(url);
    };
  }, [uploadedVideoFile]);

  // Attach live screen MediaStream to preview <video>
  useEffect(() => {
    const videoEl = liveVideoRef.current;
    if (!videoEl) return;
    if (recorder.screenStream) {
      videoEl.srcObject = recorder.screenStream;
      void videoEl.play().catch(() => {});
    } else {
      videoEl.srcObject = null;
    }
  }, [recorder.screenStream, mode]);

  // Draw live Braun studio audio waveform meter onto <canvas> via subscription (zero 60fps React re-renders)
  const drawWaveform = useCallback((levels: number[]) => {
    const canvas = waveformCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    ctx.fillStyle = '#10100E';
    ctx.fillRect(0, 0, width, height);

    const count = levels.length;
    const gap = 2;
    const barW = Math.max(2, Math.floor((width - gap * (count + 1)) / count));
    const offsetX = Math.floor((width - count * (barW + gap)) / 2);

    const isLive = recorderStateRef.current === 'recording';
    const isMicOn = recorderMicEnabledRef.current;

    for (let i = 0; i < count; i += 1) {
      const level = levels[i] ?? 0.08;
      const barH = Math.max(3, Math.round(level * (height - 8)));
      const x = offsetX + i * (barW + gap);
      const y = Math.floor((height - barH) / 2);

      if (isLive && level > 0.65) {
        ctx.fillStyle = '#D9381E';
      } else if (isLive && isMicOn) {
        ctx.fillStyle = '#F6F5F1';
      } else {
        // Accessible contrast (>4.9:1) against #10100E dark meter tray
        ctx.fillStyle = '#86847B';
      }
      ctx.fillRect(x, y, barW, barH);
    }
  }, []);

  const { subscribeWaveform } = recorder;
  useEffect(() => {
    return subscribeWaveform(drawWaveform);
  }, [drawWaveform, subscribeWaveform, recorder.state, recorder.micEnabled]);

  // Warn before closing/navigating away while recording or holding unsaved capture media
  const hasUnsavedCapture =
    recorder.state === 'starting' ||
    recorder.state === 'recording' ||
    recorder.state === 'paused' ||
    Boolean(pendingScreenBlob) ||
    Boolean(pendingVoiceBlob) ||
    Boolean(uploadedVideoFile) ||
    Boolean(uploadedAudioFile) ||
    recorder.capturedKeyframes.length > 0 ||
    recorder.liveTranscript.length > 0 ||
    pendingMarkers.length > 0 ||
    extractedFrames.length > 0;

  useEffect(() => {
    if (!hasUnsavedCapture) return;
    const handleBeforeUnload = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [hasUnsavedCapture]);

  // Load Electron desktop sources if running inside Echoform Capture Desktop App
  const refreshElectronSources = useCallback(async () => {
    const bridge = getClonerDesktopBridge();
    if (!bridge) return;
    const fetcher =
      bridge.getDesktopSources ?? bridge.listCaptureSources ?? bridge.getSources;
    if (!fetcher) return;
    try {
      const sources = await fetcher();
      if (Array.isArray(sources) && sources.length > 0) {
        setDesktopSources(sources);
        setSelectedSourceId((prev) => prev ?? sources[0].id);
      }
    } catch {
      // Fall back to standard browser picker
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const bridge = getClonerDesktopBridge();
    const fetcher =
      bridge?.getDesktopSources ??
      bridge?.listCaptureSources ??
      bridge?.getSources;
    if (!fetcher) return;

    void fetcher()
      .then((sources) => {
        if (!cancelled && Array.isArray(sources) && sources.length > 0) {
          setDesktopSources(sources);
          setSelectedSourceId((prev) => prev ?? sources[0].id);
        }
      })
      .catch(() => {
        // Fall back to browser display picker
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const resetPriorTakeBuffers = useCallback(() => {
    recorder.clearCapturedBuffers();
    setPendingScreenBlob(null);
    setPendingVoiceBlob(null);
    setStreamedScreenReady(false);
    setStreamedVoiceReady(false);
    setPendingDurationMs(0);
    setPendingMarkers([]);
    setSelectedPreviewFrame(null);
    uploadProgressRef.current = createUploadProgressState();
  }, [recorder]);

  // Start / Stop Recording handler across modes
  const handleToggleRecording = useCallback(async () => {
    if (recorder.state === 'starting' || recorder.state === 'stopping' || isAnalyzing) {
      return;
    }

    if (recorder.state === 'recording' || recorder.state === 'paused') {
      const result: StopCaptureResult = await recorder.stop();
      if (result.streamedScreenAsset) {
        setPendingScreenBlob(null);
        setStreamedScreenReady(true);
        uploadProgressRef.current.screenBlobUploaded = true;
      } else {
        setPendingScreenBlob(
          result.screenVideoBlob
            ? {
                blob: result.screenVideoBlob,
                mimeType: result.screenMimeType,
              }
            : null
        );
      }
      if (result.streamedVoiceAsset) {
        setPendingVoiceBlob(null);
        setStreamedVoiceReady(true);
        uploadProgressRef.current.voiceBlobUploaded = true;
      } else {
        setPendingVoiceBlob(
          result.voiceAudioBlob
            ? {
                blob: result.voiceAudioBlob,
                mimeType: result.voiceMimeType,
              }
            : null
        );
      }
      setPendingDurationMs(result.durationMs);
      onToast('Recording stopped. Review frames & narration or click Understand.');
      return;
    }

    // Clear buffers cleanly before starting a new take so timelines and blobs never mix.
    const hadPreviousTake =
      Boolean(pendingScreenBlob) ||
      Boolean(pendingVoiceBlob) ||
      streamedScreenReady ||
      streamedVoiceReady ||
      recorder.capturedKeyframes.length > 0 ||
      recorder.liveTranscript.length > 0 ||
      pendingMarkers.length > 0;

    if (hadPreviousTake) {
      resetPriorTakeBuffers();
    }

    const allowBrowserStt =
      browserSttEnabled && settings?.privacyMode !== 'local_only';

    if (mode === 'live') {
      const started = await recorder.startDesktopCapture({
        desktopSourceId: selectedSourceId,
        includeMic: true,
        keyframeIntervalSec: settings?.captureKeyframeIntervalSec ?? 5,
        language: settings?.speechLanguage ?? 'en-US',
        initialAppContext: activeAppContext,
        enableBrowserStt: allowBrowserStt,
        sessionId: session?.id,
      });
      if (started) {
        onToast(
          hadPreviousTake
            ? 'Previous unsaved take cleared — live desktop & voice recording started.'
            : 'Live desktop & voice recording started.'
        );
      }
    } else if (mode === 'sandbox') {
      const started = await recorder.startVoiceOnlyCapture({
        language: settings?.speechLanguage ?? 'en-US',
        allowSilentFallback: true,
        enableBrowserStt: allowBrowserStt,
        sessionId: session?.id,
      });
      if (started) {
        onToast(
          'Sandbox recording active — click through Outlook, CoreBank, Excel & Compliance while explaining aloud.'
        );
      }
    } else {
      const started = await recorder.startVoiceOnlyCapture({
        language: settings?.speechLanguage ?? 'en-US',
        allowSilentFallback: false,
        enableBrowserStt: allowBrowserStt,
        sessionId: session?.id,
      });
      if (started) {
        onToast('Voiceover microphone active — narrate your uploaded recording.');
      }
    }
  }, [
    activeAppContext,
    browserSttEnabled,
    isAnalyzing,
    mode,
    onToast,
    pendingMarkers.length,
    pendingScreenBlob,
    pendingVoiceBlob,
    recorder,
    resetPriorTakeBuffers,
    selectedSourceId,
    session?.id,
    settings?.captureKeyframeIntervalSec,
    settings?.privacyMode,
    settings?.speechLanguage,
    streamedScreenReady,
    streamedVoiceReady,
  ]);

  // Register custom desktop app context inline
  const handleAddCustomApp = useCallback(() => {
    const trimmed = customAppDraft.trim();
    if (!trimmed) return;
    setCustomApps((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setActiveAppContext(trimmed);
    setCustomAppDraft('');
    setShowCustomAppInput(false);
    onToast(`Added custom desktop app context: ${trimmed}`);
  }, [customAppDraft, onToast]);

  // Mark Step / App Switch button on Tape Deck (or OS global hotkey)
  const handleMarkStep = useCallback(
    async (shortcutWindow?: {
      appName?: string;
      windowTitle?: string;
      processName?: string;
      uiControl?: string;
      isSensitiveWindow?: boolean;
      matchedBlocklistRule?: string | null;
    } | null) => {
      if (
        recorder.state === 'paused' ||
        Boolean(recorder.privacyAutoPausedRule) ||
        recorder.activeOsWindow?.isSensitiveWindow ||
        shortcutWindow?.isSensitiveWindow
      ) {
        onToast(
          'Capture is paused or focused on a sensitive window — step marking is disabled.',
          true
        );
        return;
      }

      const ts = recorder.elapsedMs;
      const osWin =
        shortcutWindow && !shortcutWindow.isSensitiveWindow
          ? shortcutWindow
          : recorder.activeOsWindow && !recorder.activeOsWindow.isSensitiveWindow
            ? recorder.activeOsWindow
            : null;
      const ctxApp = osWin?.appName || activeAppContext;
      const label = `${ctxApp} · Key Step`;
      setPendingMarkers((prev) => [
        ...prev,
        {
          id: `mk-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          timestampMs: ts,
          label,
          appContext: ctxApp,
          windowTitle: osWin?.windowTitle,
          processName: osWin?.processName,
          uiControl: osWin?.uiControl,
        },
      ]);
      if (recorder.screenEnabled && recorder.state === 'recording') {
        await recorder.captureKeyframeNow(
          label,
          ctxApp,
          osWin
            ? {
                windowTitle: osWin.windowTitle,
                processName: osWin.processName,
                uiControl: osWin.uiControl,
              }
            : undefined
        );
      }
      onToast(`Marked step at ${formatShortTs(ts)} (${ctxApp})`);
    },
    [activeAppContext, onToast, recorder]
  );

  // Wire global Electron desktop hotkeys dispatched by App.tsx
  useEffect(() => {
    const onDesktopShortcut = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        action: 'toggle-recording' | 'mark-step';
        activeWindow?: {
          appName?: string;
          windowTitle?: string;
          processName?: string;
          uiControl?: string;
          isSensitiveWindow?: boolean;
          matchedBlocklistRule?: string | null;
        } | null;
      }>).detail;
      if (!detail) return;
      if (detail.action === 'toggle-recording') {
        ev.preventDefault();
        void handleToggleRecording();
      } else if (detail.action === 'mark-step') {
        ev.preventDefault();
        if (recorder.state === 'recording' || mode === 'sandbox') {
          void handleMarkStep(detail.activeWindow);
        } else {
          onToast('Start a live recording before marking steps with the hotkey.');
        }
      }
    };
    window.addEventListener('echoform:desktop-shortcut', onDesktopShortcut);
    return () => {
      window.removeEventListener('echoform:desktop-shortcut', onDesktopShortcut);
    };
  }, [handleMarkStep, handleToggleRecording, mode, onToast, recorder.state]);

  // Handle PracticeWorkspace sandbox action click
  const handleSandboxAction = useCallback(
    (event: PracticeActionEvent) => {
      setActiveAppContext(event.appName);
      const ts =
        recorder.state === 'recording'
          ? recorder.elapsedMs
          : pendingMarkers.length * 4500 + 2000;

      if (event.snapshotBlob) {
        recorder.addExternalKeyframe({
          timestampMs: ts,
          label: event.actionLabel,
          appContext: event.appName,
          windowTitle: event.windowTitle,
          processName: event.processName,
          uiControl: event.uiControl,
          hotkey: event.hotkey,
          blob: event.snapshotBlob,
        });
      }

      setPendingMarkers((prev) => [
        ...prev,
        {
          id: `ops-mk-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          timestampMs: ts,
          label: event.actionLabel,
          appContext: event.appName,
          windowTitle: event.windowTitle,
          processName: event.processName,
          uiControl: event.uiControl,
          hotkey: event.hotkey,
        },
      ]);

      setPendingDurationMs((prev) => Math.max(prev, ts + 3000));

      if (autoLogSandboxNarration && (!recorder.micEnabled || recorder.state !== 'recording')) {
        const line: CapturedTranscriptLine = {
          id: `ops-narr-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          startMs: ts,
          endMs: ts + 3200,
          text: event.narrationSuggestion,
          source: 'manual',
        };
        recorder.setLiveTranscript((prev) => [...prev, line]);
      }
    },
    [
      autoLogSandboxNarration,
      pendingMarkers.length,
      recorder,
    ]
  );

  // Add manual voice/text narration note
  const handleAddManualNote = () => {
    const trimmed = manualNote.trim();
    if (!trimmed) return;
    const ts =
      recorder.state === 'recording'
        ? recorder.elapsedMs
        : Math.max(
            pendingDurationMs,
            (recorder.liveTranscript.length + (session?.transcript.length ?? 0)) *
              4000
          );

    const newLine: CapturedTranscriptLine = {
      id: `manual-${Date.now()}`,
      startMs: ts,
      endMs: ts + 3000,
      text: trimmed,
      source: 'manual',
    };
    recorder.setLiveTranscript((prev) => [...prev, newLine]);
    setPendingDurationMs((prev) => Math.max(prev, ts + 3500));
    setManualNote('');
  };

  // Upload Video file handler
  const handleVideoFileSelected = async (file: File) => {
    setUploadedVideoFile(file);
    setPlatform(
      file.name.toLowerCase().includes('mobile') ||
        file.name.toLowerCase().includes('ios') ||
        file.name.toLowerCase().includes('android')
        ? 'mobile'
        : 'desktop'
    );
    setIsExtractingFrames(true);
    const { keyframes, durationMs } = await extractKeyframesFromVideoFile(file, 10);
    setExtractedFrames(keyframes);
    if (durationMs > 0) {
      setPendingDurationMs((prev) => Math.max(prev, durationMs));
    }
    setIsExtractingFrames(false);
    if (keyframes.length > 0) {
      onToast(
        `Loaded ${file.name} and extracted ${keyframes.length} scene-aware keyframes.`
      );
    } else {
      onToast(`Loaded ${file.name}. Add voiceover or narration notes, then analyze.`);
    }
  };

  const handleVideoInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void handleVideoFileSelected(file);
    }
  };

  const handleAudioInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setUploadedAudioFile(file);
      onToast(`Attached voice narration audio: ${file.name}`);
    }
  };

  const handleDropVideo = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file && (file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv)$/i.test(file.name))) {
      void handleVideoFileSelected(file);
    } else if (file) {
      onToast('Please drop a video file (.mp4, .webm, or .mov).', true);
    }
  };

  // Combined Filmstrip items (persisted session keyframes + live/sandbox + uploaded)
  const filmstripItems = useMemo(() => {
    const persisted = (session?.media ?? [])
      .filter((m) => m.kind === 'keyframe')
      .map((m) => ({
        id: m.id,
        url: m.url,
        timestampMs: m.timestampMs ?? 0,
        label: m.label || m.originalName,
        appContext: session?.platform ?? 'recorded',
      }));

    const localCaptured = [...recorder.capturedKeyframes, ...extractedFrames].map(
      (k) => ({
        id: k.id,
        url: k.previewUrl,
        timestampMs: k.timestampMs,
        label: k.label,
        appContext: k.appContext || activeAppContext,
      })
    );

    return [...persisted, ...localCaptured].sort(
      (a, b) => a.timestampMs - b.timestampMs
    );
  }, [
    activeAppContext,
    extractedFrames,
    recorder.capturedKeyframes,
    session?.media,
    session?.platform,
  ]);

  // Combined narration lines
  const combinedNarration = useMemo(() => {
    const saved = (session?.transcript ?? []).map((t) => ({
      id: t.id,
      startMs: t.startMs,
      text: t.text,
      isLocal: false,
    }));
    const local = recorder.liveTranscript.map((t) => ({
      id: t.id,
      startMs: t.startMs,
      text: t.text,
      isLocal: true,
    }));
    return [...saved, ...local].sort((a, b) => a.startMs - b.startMs);
  }, [recorder.liveTranscript, session?.transcript]);

  const hasCapturedAnything =
    filmstripItems.length > 0 ||
    combinedNarration.length > 0 ||
    Boolean(pendingScreenBlob) ||
    Boolean(pendingVoiceBlob) ||
    streamedScreenReady ||
    streamedVoiceReady ||
    Boolean(uploadedVideoFile) ||
    Boolean(uploadedAudioFile) ||
    (session?.media.length ?? 0) > 0 ||
    recorder.state === 'recording' ||
    recorder.state === 'paused';

  // Persist everything idempotently & run Stage 2 Multimodal Analysis
  const handleUnderstandRecording = async () => {
    // Synchronous guard prevents double-clicks while recorder.stop() is awaiting
    if (analyzingLockRef.current || isAnalyzing) return;
    analyzingLockRef.current = true;
    setIsAnalyzing(true);

    const uploadController = new AbortController();
    uploadAbortControllerRef.current = uploadController;

    try {
      let screenBlobToUpload = pendingScreenBlob;
      let voiceBlobToUpload = pendingVoiceBlob;
      let hasStreamedScreen = streamedScreenReady;
      let hasStreamedVoice = streamedVoiceReady;
      let extraDuration = pendingDurationMs;
      let localTranscriptToSave = recorder.liveTranscript;
      let localFramesToUpload = [...recorder.capturedKeyframes, ...extractedFrames];

      // If still recording, stop gracefully first
      if (recorder.state === 'recording' || recorder.state === 'paused') {
        setAnalyzeStatusText('Finalizing active recording...');
        const stopRes = await recorder.stop();
        if (stopRes.streamedScreenAsset) {
          screenBlobToUpload = null;
          hasStreamedScreen = true;
          setPendingScreenBlob(null);
          setStreamedScreenReady(true);
          uploadProgressRef.current.screenBlobUploaded = true;
        } else if (stopRes.screenVideoBlob) {
          screenBlobToUpload = {
            blob: stopRes.screenVideoBlob,
            mimeType: stopRes.screenMimeType,
          };
          setPendingScreenBlob(screenBlobToUpload);
        }
        if (stopRes.streamedVoiceAsset) {
          voiceBlobToUpload = null;
          hasStreamedVoice = true;
          setPendingVoiceBlob(null);
          setStreamedVoiceReady(true);
          uploadProgressRef.current.voiceBlobUploaded = true;
        } else if (stopRes.voiceAudioBlob) {
          voiceBlobToUpload = {
            blob: stopRes.voiceAudioBlob,
            mimeType: stopRes.voiceMimeType,
          };
          setPendingVoiceBlob(voiceBlobToUpload);
        }
        extraDuration = Math.max(extraDuration, stopRes.durationMs);
        setPendingDurationMs(extraDuration);
        localTranscriptToSave = stopRes.transcript;
        localFramesToUpload = [...stopRes.keyframes, ...extractedFrames];
      }

      const totalMediaEvidence =
        (session?.media.length ?? 0) +
        localFramesToUpload.length +
        (screenBlobToUpload || hasStreamedScreen ? 1 : 0) +
        (voiceBlobToUpload || hasStreamedVoice ? 1 : 0) +
        (uploadedVideoFile ? 1 : 0) +
        (uploadedAudioFile ? 1 : 0);

      const totalTranscriptEvidence =
        (session?.transcript.length ?? 0) + localTranscriptToSave.length;

      if (totalMediaEvidence === 0 && totalTranscriptEvidence === 0) {
        onToast(
          'Record your screen/voice, interact with the Multi-App Sandbox, upload a video, or load a demo recording first.',
          true
        );
        return;
      }

      const progress = uploadProgressRef.current;
      let targetSessionId = session?.id ?? progress.sessionId;
      let targetSessionDurationMs = session?.durationMs ?? 0;

      if (!targetSessionId) {
        setAnalyzeStatusText('Creating recording session...');
        const defaultTitle =
          mode === 'sandbox'
            ? 'Bank Wire Discrepancy Reconciliation'
            : uploadedVideoFile
            ? uploadedVideoFile.name.replace(/\.[^.]+$/, '')
            : `${activeAppContext} Workflow Capture`;

        const created = await api.createSession({
          title: defaultTitle,
          description:
            mode === 'sandbox'
              ? 'Multi-platform operations demonstration across Outlook Desktop, CoreBank Ledger, Excel Recon, and Compliance Portal.'
              : 'Captured screen and spoken workflow demonstration.',
          platform,
        });
        targetSessionId = created.id;
        targetSessionDurationMs = created.durationMs;
        progress.sessionId = created.id;
        setInternalCreatedSessionId(created.id);
        onSessionCreated(created);
      } else if (!progress.sessionId) {
        progress.sessionId = targetSessionId;
      }

      // Upload video file or recorded screen video (chunked for >4 MB, idempotent across retries)
      if (uploadedVideoFile && progress.uploadedVideoFile !== uploadedVideoFile) {
        setAnalyzeStatusText('Uploading screen recording video...');
        await uploadMediaSmart({
          sessionId: targetSessionId,
          blob: uploadedVideoFile,
          filename: uploadedVideoFile.name,
          kind: 'screen_video',
          mimeType: uploadedVideoFile.type || 'video/mp4',
          durationMs: extraDuration || undefined,
          label: uploadedVideoFile.name,
          signal: uploadController.signal,
          onProgress: (p) => {
            setAnalyzeStatusText(
              `Uploading screen recording video (part ${p.partNumber}/${p.totalParts} · ${p.percent}%)...`
            );
          },
        });
        progress.uploadedVideoFile = uploadedVideoFile;
      } else if (screenBlobToUpload && !progress.screenBlobUploaded) {
        setAnalyzeStatusText('Uploading captured screen stream...');
        const ext = screenBlobToUpload.mimeType.includes('mp4') ? 'mp4' : 'webm';
        await uploadMediaSmart({
          sessionId: targetSessionId,
          blob: screenBlobToUpload.blob,
          filename: `screen-capture.${ext}`,
          kind: 'screen_video',
          mimeType:
            screenBlobToUpload.mimeType ||
            screenBlobToUpload.blob.type ||
            'video/webm',
          durationMs: extraDuration || undefined,
          label: `${activeAppContext} Screen Capture`,
          signal: uploadController.signal,
          onProgress: (p) => {
            setAnalyzeStatusText(
              `Uploading captured screen stream (part ${p.partNumber}/${p.totalParts} · ${p.percent}%)...`
            );
          },
        });
        progress.screenBlobUploaded = true;
      }

      // Upload voice audio file or recorded microphone track (chunked for >4 MB)
      if (uploadedAudioFile && progress.uploadedAudioFile !== uploadedAudioFile) {
        setAnalyzeStatusText('Uploading voice narration track...');
        await uploadMediaSmart({
          sessionId: targetSessionId,
          blob: uploadedAudioFile,
          filename: uploadedAudioFile.name,
          kind: 'voice_audio',
          mimeType: uploadedAudioFile.type || 'audio/webm',
          durationMs: extraDuration || undefined,
          label: uploadedAudioFile.name,
          signal: uploadController.signal,
          onProgress: (p) => {
            setAnalyzeStatusText(
              `Uploading voice narration track (part ${p.partNumber}/${p.totalParts} · ${p.percent}%)...`
            );
          },
        });
        progress.uploadedAudioFile = uploadedAudioFile;
      } else if (voiceBlobToUpload && !progress.voiceBlobUploaded) {
        setAnalyzeStatusText('Uploading spoken narration track...');
        const mime = (voiceBlobToUpload.mimeType || voiceBlobToUpload.blob.type || '').toLowerCase();
        const ext = mime.includes('mp4') || mime.includes('m4a')
          ? 'm4a'
          : mime.includes('ogg')
            ? 'ogg'
            : mime.includes('wav')
              ? 'wav'
              : mime.includes('mpeg') || mime.includes('mp3')
                ? 'mp3'
                : mime.includes('aac')
                  ? 'aac'
                  : 'webm';
        await uploadMediaSmart({
          sessionId: targetSessionId,
          blob: voiceBlobToUpload.blob,
          filename: `voice-narration.${ext}`,
          kind: 'voice_audio',
          mimeType:
            voiceBlobToUpload.mimeType ||
            voiceBlobToUpload.blob.type ||
            'audio/webm',
          durationMs: extraDuration || undefined,
          label: 'Spoken Workflow Narration',
          signal: uploadController.signal,
          onProgress: (p) => {
            setAnalyzeStatusText(
              `Uploading spoken narration track (part ${p.partNumber}/${p.totalParts} · ${p.percent}%)...`
            );
          },
        });
        progress.voiceBlobUploaded = true;
      }

      // Evenly sample up to 12 keyframes across the full recording timeline
      const totalCapturedFrames = localFramesToUpload.length;
      const framesSlice = sampleKeyframesEvenly(localFramesToUpload, 12);
      if (framesSlice.length > 0) {
        const sampledNote =
          totalCapturedFrames > framesSlice.length
            ? ` (evenly sampled from ${totalCapturedFrames} captured)`
            : '';
        setAnalyzeStatusText(
          `Uploading ${framesSlice.length} visual keyframes${sampledNote}...`
        );
        for (let i = 0; i < framesSlice.length; i += 1) {
          const kf = framesSlice[i];
          if (progress.uploadedKeyframeIds.has(kf.id)) continue;
          const uploadedAsset = await api.uploadMedia(
            targetSessionId,
            kf.blob,
            `keyframe-${i + 1}.jpg`,
            {
              kind: 'keyframe',
              timestampMs: kf.timestampMs,
              label: kf.label,
            }
          );
          progress.uploadedKeyframeIds.add(kf.id);
          if (uploadedAsset?.url) {
            progress.uploadedKeyframeUrls.set(kf.id, uploadedAsset.url);
          }
        }
      }

      // Persist explicit step markers (skip already persisted on retry)
      for (const mk of pendingMarkers) {
        if (progress.uploadedMarkerIds.has(mk.id)) continue;
        await api.addStepMarker(targetSessionId, {
          timestampMs: mk.timestampMs,
          label: mk.label,
          appContext: mk.appContext,
          note: mk.note,
          windowTitle: mk.windowTitle,
          processName: mk.processName,
          uiControl: mk.uiControl,
          hotkey: mk.hotkey,
        });
        progress.uploadedMarkerIds.add(mk.id);
      }

      // Auto-persist distinct OS window/control transitions captured passively during recording
      let lastAutoSignature = '';
      for (const kf of framesSlice) {
        const hasOsTelemetry = Boolean(
          kf.processName || kf.windowTitle || kf.uiControl
        );
        if (!hasOsTelemetry) continue;
        if (/echoform\s+(?:capture|workforce)/i.test(kf.windowTitle || '')) {
          continue;
        }
        const nearManualMarker = pendingMarkers.some(
          (mk) => Math.abs(mk.timestampMs - kf.timestampMs) <= 1500
        );
        if (nearManualMarker) continue;

        const sig = `${kf.processName || ''}|${kf.windowTitle || ''}|${kf.uiControl || ''}`;
        if (sig === lastAutoSignature) continue;
        lastAutoSignature = sig;
        const dedupKey = `${kf.id}|${sig}`;
        if (progress.uploadedAutoMarkerSigs.has(dedupKey)) continue;

        await api.addStepMarker(targetSessionId, {
          timestampMs: kf.timestampMs,
          label: kf.label,
          appContext: kf.appContext,
          windowTitle: kf.windowTitle,
          processName: kf.processName,
          uiControl: kf.uiControl,
          hotkey: kf.hotkey,
          keyframeUrl: progress.uploadedKeyframeUrls.get(kf.id),
        });
        progress.uploadedAutoMarkerSigs.add(dedupKey);
      }

      // Persist transcript lines
      if (localTranscriptToSave.length > 0 && !progress.transcriptUploaded) {
        setAnalyzeStatusText('Syncing spoken explanation transcript...');
        await api.addTranscriptSegments(
          targetSessionId,
          localTranscriptToSave.map((seg) => ({
            startMs: seg.startMs,
            endMs: seg.endMs,
            text: seg.text,
            source: seg.source,
          }))
        );
        progress.transcriptUploaded = true;
      }

      if (
        extraDuration > 0 &&
        extraDuration > targetSessionDurationMs &&
        !progress.durationUpdated
      ) {
        await api.updateSession(targetSessionId, {
          durationMs: extraDuration,
        });
        progress.durationUpdated = true;
      }

      // Clear local buffers & idempotency state now that everything is persisted
      recorder.clearCapturedBuffers();
      setPendingScreenBlob(null);
      setPendingVoiceBlob(null);
      setStreamedScreenReady(false);
      setStreamedVoiceReady(false);
      setPendingMarkers([]);
      setUploadedVideoFile(null);
      setUploadedAudioFile(null);
      setExtractedFrames([]);
      uploadProgressRef.current = createUploadProgressState();

      // Trigger Stage 2 Multimodal Analysis
      setAnalyzeStatusText('Understanding visual frames & spoken intent...');
      const { session: analyzedSession } = await api.analyzeSession(
        targetSessionId
      );

      onSessionUpdated(analyzedSession);
      const sampledToast =
        totalCapturedFrames > framesSlice.length
          ? ` (kept ${framesSlice.length} of ${totalCapturedFrames} keyframes evenly across timeline)`
          : '';
      onToast(
        `Workflow understood!${sampledToast} Review observed steps and ambiguities.`
      );
      onProceedToUnderstand(analyzedSession);
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : 'Failed to analyze recording session.',
        true
      );
    } finally {
      if (uploadAbortControllerRef.current === uploadController) {
        uploadAbortControllerRef.current = null;
      }
      analyzingLockRef.current = false;
      setIsAnalyzing(false);
      setAnalyzeStatusText('');
    }
  };

  // Load real backend Demo Recording Preset
  const handleLoadDemo = async (
    preset: DemoPresetInfo,
    autoAnalyze: boolean
  ) => {
    if (loadingDemoId || isAnalyzing) return;
    setLoadingDemoId(preset.id);
    try {
      resetPriorTakeBuffers();
      const created = await api.createDemoSession(preset.id);
      onSessionCreated(created);

      if (autoAnalyze) {
        setIsAnalyzing(true);
        setAnalyzeStatusText(`Analyzing ${preset.title}...`);
        const { session: analyzed } = await api.analyzeSession(created.id);
        onSessionUpdated(analyzed);
        onToast(`Loaded and analyzed "${preset.title}".`);
        onProceedToUnderstand(analyzed);
      } else {
        onToast(
          `Loaded "${preset.title}" with keyframes & voice transcript. Click Understand Recording & Voice when ready.`
        );
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to load demo recording.',
        true
      );
    } finally {
      setLoadingDemoId(null);
      setIsAnalyzing(false);
      setAnalyzeStatusText('');
    }
  };

  // Instant Quick Describe (Arabic or English -> Step 2 Visual Workflow Map or Step 3 Run Live)
  const handleQuickDescribe = async (autoBuildAgent: boolean) => {
    const trimmed = quickDescription.trim();
    if (!trimmed) {
      onToast(
        'Describe the task you want to automate in Arabic or English first.',
        true
      );
      return;
    }
    if (quickDescribeMode || isAnalyzing) return;

    setQuickDescribeMode(autoBuildAgent ? 'build_run' : 'workflow');
    try {
      const result = await api.quickDescribeSession({
        description: trimmed,
        autoBuildAgent,
      });

      const nextSession = result.session;
      onSessionCreated(nextSession);

      if (autoBuildAgent) {
        let builtAgent = result.agent;
        let finalSession = nextSession;
        if (!builtAgent) {
          const synthesized = await api.synthesizeAgent(nextSession.id, {});
          builtAgent = synthesized.agent;
          finalSession = synthesized.session;
        }
        if (onQuickAgentBuilt) {
          onQuickAgentBuilt(builtAgent, finalSession);
        } else {
          onProceedToUnderstand(finalSession);
        }
      } else {
        onToast('Workflow created! Review the visual steps or connect APIs.');
        onProceedToUnderstand(nextSession);
      }
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : 'Could not generate workflow from description.',
        true
      );
    } finally {
      setQuickDescribeMode(null);
    }
  };

  const isRecordingOrPaused =
    recorder.state === 'recording' || recorder.state === 'paused';

  const displayTimecodeMs =
    isRecordingOrPaused || recorder.elapsedMs > 0
      ? recorder.elapsedMs
      : Math.max(pendingDurationMs, session?.durationMs ?? 0);

  const hasDesktopBridge = Boolean(getClonerDesktopBridge()?.getActiveWindow);
  const piiRedactionStatus: 'active' | 'paused' | 'unknown' =
    !securityConfig
      ? 'unknown'
      : securityConfig.piiRedactionEnabled
        ? 'active'
        : 'paused';
  const blocklistWindows =
    securityConfig?.sensitiveWindowBlocklist &&
    securityConfig.sensitiveWindowBlocklist.length > 0
      ? securityConfig.sensitiveWindowBlocklist
      : DEFAULT_SENSITIVE_WINDOW_BLOCKLIST;

  return (
    <div className="capture-studio">
      {/* Clean Welcoming Hero */}
      <div className="studio-intro-row">
        <div>
          <h1 className="studio-heading">What would you like to automate?</h1>
          <p className="studio-lead">
            Describe a task in Arabic or English for an instant workflow, or
            record your screen and voice while doing it once.
          </p>
        </div>

        <div
          className="studio-platform-selector"
          role="group"
          aria-label="Target workflow platform"
        >
          {(
            [
              { id: 'cross-platform', label: 'Multi-App', icon: Layers },
              { id: 'desktop', label: 'Desktop', icon: Monitor },
              { id: 'mobile', label: 'Mobile', icon: Smartphone },
              { id: 'web', label: 'Web', icon: Globe },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                id={`platform-chip-${item.id}`}
                type="button"
                className={`platform-chip ${
                  platform === item.id ? 'is-active' : ''
                }`}
                onClick={() => setPlatform(item.id)}
              >
                <Icon size={12} strokeWidth={2} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Loaded Session Banner (e.g., when returning to an existing session) */}
      {session && (session.media.length > 0 || session.transcript.length > 0) && (
        <div className="loaded-session-banner">
          <div className="loaded-session-info">
            <div className="loaded-session-title">
              <CheckCircle2 size={16} color="var(--accent-ready)" />
              <span>Loaded Session: {session.title}</span>
              <span className="tag tag-ready">Ready to Review</span>
            </div>
            <div className="loaded-session-stats">
              {session.media.filter((m) => m.kind === 'keyframe').length} keyframes
              {' · '}
              {session.transcript.length} narration segments
              {' · '}
              {session.markers.length} step markers
              {session.durationMs > 0
                ? ` · ${formatShortTs(session.durationMs)}`
                : ''}
            </div>
          </div>

          <div className="loaded-session-actions">
            {session.analysis && (
              <button
                id="btn-view-existing-analysis"
                type="button"
                className="btn btn-sm"
                onClick={() => onProceedToUnderstand(session)}
              >
                Review Workflow
                <ArrowRight size={13} />
              </button>
            )}
            <button
              id="btn-banner-understand"
              type="button"
              className="btn btn-sm btn-primary"
              disabled={isAnalyzing}
              onClick={() => void handleUnderstandRecording()}
            >
              <Sparkles size={13} />
              {session.analysis ? 'Re-Analyze Session' : 'Analyze Recording'}
            </button>
          </div>
        </div>
      )}

      {/* PRIMARY PATH 1: Quick Describe (Instant — Arabic or English) */}
      <section
        id="quick-describe-card"
        className="quick-describe-card"
        aria-label="Quick describe task automation"
      >
        <div className="quick-describe-head">
          <div className="quick-describe-title-group">
            <span className="tag tag-ready">
              <Sparkles size={11} />
              Instant · Arabic or English
            </span>
            <h2 className="quick-describe-title">Quick Describe</h2>
          </div>
          <span className="quick-describe-hint">
            No screen recording needed — type what you want done
          </span>
        </div>

        <label className="sr-only" htmlFor="quick-describe-input">
          Describe your task in Arabic or English
        </label>
        <textarea
          id="quick-describe-input"
          dir="auto"
          className="textarea quick-describe-textarea"
          rows={3}
          placeholder="Describe your task in Arabic or English — e.g., Open Majdi's email in Outlook and move it to the Payments folder"
          value={quickDescription}
          disabled={Boolean(quickDescribeMode) || isAnalyzing}
          onChange={(e) => setQuickDescription(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && quickDescription.trim()) {
              e.preventDefault();
              void handleQuickDescribe(false);
            }
          }}
        />

        <div className="quick-describe-footer">
          <div className="quick-describe-examples" aria-label="Example tasks">
            <span className="quick-describe-examples-label">Try:</span>
            {QUICK_DESCRIBE_EXAMPLES.map((ex) => (
              <button
                key={ex.label}
                type="button"
                className="quick-example-chip"
                disabled={Boolean(quickDescribeMode) || isAnalyzing}
                onClick={() => setQuickDescription(ex.text)}
              >
                {ex.label}
              </button>
            ))}
          </div>

          <div className="quick-describe-actions">
            <button
              id="btn-quick-describe-workflow"
              type="button"
              className="btn btn-primary"
              disabled={
                !quickDescription.trim() ||
                Boolean(quickDescribeMode) ||
                isAnalyzing
              }
              onClick={() => void handleQuickDescribe(false)}
            >
              {quickDescribeMode === 'workflow' ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  <span>Creating Workflow…</span>
                </>
              ) : (
                <>
                  <span>Create Workflow</span>
                  <ArrowRight size={15} />
                </>
              )}
            </button>

            <button
              id="btn-quick-describe-build-run"
              type="button"
              className="btn btn-ready"
              disabled={
                !quickDescription.trim() ||
                Boolean(quickDescribeMode) ||
                isAnalyzing
              }
              onClick={() => void handleQuickDescribe(true)}
            >
              {quickDescribeMode === 'build_run' ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  <span>Building Automation…</span>
                </>
              ) : (
                <>
                  <Zap size={14} />
                  <span>Build &amp; Run Now</span>
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {/* PRIMARY PATH 2: Record Screen & Voice (+ subtle secondary mode tabs) */}
      <div className="capture-section-bar">
        <div className="capture-section-heading">
          <span className="capture-section-badge mono">OR</span>
          <div>
            <h2 className="capture-section-title">Record Screen &amp; Voice</h2>
            <p className="capture-section-sub">
              Show Echoform your clicks across desktop apps while talking aloud
            </p>
          </div>
        </div>

        <div
          className="capture-mode-pills"
          role="tablist"
          aria-label="Capture mode"
        >
          <button
            id="mode-tab-live"
            type="button"
            role="tab"
            aria-selected={mode === 'live'}
            className={`capture-mode-pill ${mode === 'live' ? 'is-active' : ''}`}
            onClick={() => setMode('live')}
          >
            <Monitor size={13} strokeWidth={2} />
            <span>Record Screen &amp; Voice</span>
          </button>

          <button
            id="mode-tab-upload"
            type="button"
            role="tab"
            aria-selected={mode === 'upload'}
            className={`capture-mode-pill ${mode === 'upload' ? 'is-active' : ''}`}
            onClick={() => setMode('upload')}
          >
            <Upload size={13} strokeWidth={2} />
            <span>Upload Video</span>
          </button>

          <button
            id="mode-tab-sandbox"
            type="button"
            role="tab"
            aria-selected={mode === 'sandbox'}
            className={`capture-mode-pill ${mode === 'sandbox' ? 'is-active' : ''}`}
            onClick={() => setMode('sandbox')}
          >
            <Layers size={13} strokeWidth={2} />
            <span>Practice Sandbox</span>
          </button>
        </div>
      </div>

      {/* Tactile Braun Studio Tape Deck */}
      <section className="studio-tape-deck" aria-label="Studio capture deck">
        <div className="deck-transport-group">
          <button
            id="btn-record-toggle"
            type="button"
            className={`deck-rec-btn ${isRecordingOrPaused ? 'is-recording' : ''}`}
            disabled={
              recorder.state === 'starting' ||
              recorder.state === 'stopping' ||
              isAnalyzing
            }
            onClick={() => void handleToggleRecording()}
          >
            {isRecordingOrPaused ? (
              <>
                <Square size={13} fill="currentColor" />
                <span>Stop Recording</span>
              </>
            ) : recorder.state === 'starting' ? (
              <>
                <span className="spinner" aria-hidden="true" />
                <span>Starting…</span>
              </>
            ) : (
              <>
                <span className="deck-rec-led" aria-hidden="true" />
                <span>
                  {mode === 'live'
                    ? 'Record Screen & Voice'
                    : mode === 'sandbox'
                    ? 'Record Sandbox & Voice'
                    : 'Record Voiceover'}
                </span>
              </>
            )}
          </button>

          {isRecordingOrPaused && (
            <button
              id="btn-pause-resume"
              type="button"
              className="deck-ctrl-btn"
              onClick={() =>
                recorder.state === 'paused' ? recorder.resume() : recorder.pause()
              }
            >
              {recorder.state === 'paused' ? (
                <>
                  <Play size={13} />
                  <span>Resume</span>
                </>
              ) : (
                <>
                  <Pause size={13} />
                  <span>Pause</span>
                </>
              )}
            </button>
          )}

          <button
            id="btn-mark-step"
            type="button"
            className="deck-ctrl-btn is-accent"
            disabled={
              recorder.state === 'paused' ||
              Boolean(recorder.privacyAutoPausedRule) ||
              (recorder.state !== 'recording' && mode !== 'sandbox')
            }
            onClick={() => void handleMarkStep()}
            title="Stamp a keyframe & app transition marker in the timeline"
          >
            <Bookmark size={13} />
            <span>Mark Step / App Switch</span>
          </button>
        </div>

        <div className="deck-telemetry-group">
          <div
            className={`deck-timecode ${
              recorder.state === 'recording' ? 'is-live' : ''
            }`}
            aria-label="Recording timecode"
          >
            {formatTimecode(displayTimecodeMs)}
          </div>

          <canvas
            ref={waveformCanvasRef}
            width={148}
            height={34}
            className="deck-waveform-canvas"
            aria-label="Live microphone waveform level meter"
          />

          <div className="deck-status-pills">
            <span className={`deck-badge ${recorder.micEnabled ? 'is-on' : ''}`}>
              {recorder.micEnabled ? <Mic size={11} /> : <MicOff size={11} />}
              {recorder.micEnabled ? 'MIC LIVE' : 'MIC STANDBY'}
            </span>
            <span className="deck-badge">
              <ShieldCheck size={11} />
              {formatPrivacyMode(settings?.privacyMode)}
            </span>
            <span className="deck-badge" title="Active app context tag">
              {activeAppContext}
            </span>
            {recorder.streamingUploadStatus.active && (
              <span
                className="deck-badge is-on"
                title="Media chunks are streaming incrementally to the server to keep browser RAM flat"
              >
                <Upload size={11} />
                STREAMING · {recorder.streamingUploadStatus.partsUploaded} parts (
                {(recorder.streamingUploadStatus.uploadedBytes / (1024 * 1024)).toFixed(1)} MB)
              </span>
            )}
          </div>
        </div>
      </section>

      {/* On-Device Privacy Guard Strip */}
      <section
        id="capture-privacy-guard"
        className="privacy-guard-strip"
        aria-label="On-device privacy guard"
      >
        <div className="privacy-guard-left">
          <span
            className={`privacy-guard-status ${
              piiRedactionStatus === 'active' ? 'is-active' : 'is-paused'
            }`}
            title="Masks account numbers, IBANs, SSNs, and auth tokens before handoff or LLM analysis"
          >
            <ShieldCheck size={14} strokeWidth={2} />
            <span>
              PII Redaction:{' '}
              {piiRedactionStatus === 'active'
                ? 'Active'
                : piiRedactionStatus === 'paused'
                  ? 'Paused'
                  : 'Unknown (config unavailable)'}
            </span>
          </span>

          <span className="privacy-guard-divider" aria-hidden="true" />

          {hasDesktopBridge ? (
            <div className="privacy-guard-blocklist">
              <span className="privacy-guard-meta">
                <EyeOff size={12} strokeWidth={2} />
                <span>Auto-Pause Windows ({blocklistWindows.length}):</span>
              </span>
              <div className="privacy-guard-pills">
                {blocklistWindows.slice(0, 4).map((win) => (
                  <span key={win} className="privacy-guard-pill">
                    {win}
                  </span>
                ))}
                {blocklistWindows.length > 4 && (
                  <span className="privacy-guard-pill is-more">
                    +{blocklistWindows.length - 4} more
                  </span>
                )}
              </div>
            </div>
          ) : (
            <span
              className="privacy-guard-meta"
              title="OS window auto-pause requires the Echoform Capture Desktop app; browser tabs cannot inspect other OS windows."
            >
              <EyeOff size={12} strokeWidth={2} />
              <span>Auto-Pause Windows: Desktop App Only</span>
            </span>
          )}
        </div>

        <span
          className="privacy-guard-readonly"
          title="Echoform Capture operates strictly in read-only capture mode and never holds production Vault credentials or API keys."
        >
          <Lock size={12} strokeWidth={2} />
          <span>Capture-Only Mode (Zero Prod Secrets)</span>
        </span>
      </section>

      {/* Compact Privacy Auto-Pause Banner (Electron OS blocklist watcher) */}
      {recorder.privacyAutoPausedRule && (
        <div
          id="privacy-auto-pause-banner"
          className="privacy-auto-pause-banner"
          role="alert"
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <EyeOff size={15} />
            <strong>Privacy Auto-Pause Active</strong>
            <span>
              — Recording paused while focused on sensitive window matching{' '}
              <code className="mono">{recorder.privacyAutoPausedRule}</code>.
              It will resume automatically when you switch back.
            </span>
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => recorder.resume()}
          >
            Resume Now
          </button>
        </div>
      )}

      {/* Non-fatal Permission / Recorder Notice */}
      {recorder.error && (
        <div className="capture-notice" role="status">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <AlertCircle size={15} />
            {recorder.error}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={recorder.clearError}
            aria-label="Dismiss notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Main Capture Grid: Active Stage + Live Voice Narration */}
      <div className="capture-main-grid">
        {/* Left Stage Column */}
        <div>
          {mode === 'live' && (
            <div className="capture-stage-card">
              <div className="capture-stage-toolbar">
                <div className="app-context-strip">
                  <span className="app-context-label">Desktop Scope</span>
                  <button
                    type="button"
                    className={`app-context-chip ${
                      activeAppContext === DEFAULT_APP_CONTEXT ? 'is-active' : ''
                    }`}
                    onClick={() => setActiveAppContext(DEFAULT_APP_CONTEXT)}
                  >
                    {DEFAULT_APP_CONTEXT}
                  </button>
                  {[...COMMON_APP_CONTEXT_PRESETS, ...customApps].map(
                    (appLabel) => (
                      <button
                        key={appLabel}
                        type="button"
                        className={`app-context-chip ${
                          activeAppContext === appLabel ? 'is-active' : ''
                        }`}
                        onClick={() => setActiveAppContext(appLabel)}
                      >
                        {appLabel}
                      </button>
                    )
                  )}

                  {showCustomAppInput ? (
                    <form
                      className="custom-app-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleAddCustomApp();
                      }}
                    >
                      <input
                        id="custom-desktop-app-input"
                        type="text"
                        className="input custom-app-inline-input"
                        placeholder="e.g. LoanDeskPro.exe, AutoCAD, Tally"
                        value={customAppDraft}
                        onChange={(e) => setCustomAppDraft(e.target.value)}
                        autoFocus
                      />
                      <button
                        id="btn-confirm-custom-app"
                        type="submit"
                        className="btn btn-sm btn-primary"
                        disabled={!customAppDraft.trim()}
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-label="Cancel custom app input"
                        onClick={() => {
                          setShowCustomAppInput(false);
                          setCustomAppDraft('');
                        }}
                      >
                        <X size={13} />
                      </button>
                    </form>
                  ) : (
                    <button
                      id="btn-add-custom-desktop-app"
                      type="button"
                      className="app-context-chip app-context-add-btn"
                      onClick={() => setShowCustomAppInput(true)}
                    >
                      <Plus size={11} />
                      <span>Add Custom Desktop App</span>
                    </button>
                  )}
                </div>

                {recorder.activeOsWindow && (
                  <div
                    id="live-os-window-readout"
                    className={`os-active-window-pill mono ${
                      recorder.activeOsWindow.isSensitiveWindow
                        ? 'is-sensitive'
                        : ''
                    }`}
                    title="Currently focused OS window reported by Electron Desktop"
                  >
                    <Monitor size={12} />
                    <span>
                      {recorder.activeOsWindow.appName}
                      {recorder.activeOsWindow.windowTitle
                        ? ` — ${recorder.activeOsWindow.windowTitle}`
                        : ''}
                    </span>
                  </div>
                )}
              </div>

              <div className="stage-viewport">
                {recorder.screenStream ? (
                  <>
                    <video
                      ref={liveVideoRef}
                      className="stage-live-video"
                      muted
                      autoPlay
                      playsInline
                    />
                    <div className="stage-overlay-pill">
                      <span
                        className="deck-rec-led"
                        style={{
                          background: recorder.privacyAutoPausedRule
                            ? 'var(--accent-amber)'
                            : 'var(--accent-signal)',
                          animation: recorder.privacyAutoPausedRule
                            ? 'none'
                            : 'recPulse 1.1s infinite',
                        }}
                      />
                      <span>
                        {recorder.privacyAutoPausedRule
                          ? `PRIVACY PAUSED (${recorder.privacyAutoPausedRule})`
                          : `CAPTURING · ${
                              recorder.activeOsWindow
                                ? `${recorder.activeOsWindow.appName}${
                                    recorder.activeOsWindow.windowTitle
                                      ? ` — ${recorder.activeOsWindow.windowTitle.slice(0, 36)}`
                                      : ''
                                  }`
                                : activeAppContext
                            }`}{' '}
                        · {recorder.capturedKeyframes.length} frames
                      </span>
                    </div>
                  </>
                ) : (
                  <div className="stage-idle-viewfinder">
                    <div className="viewfinder-frame-icon">
                      <Video size={24} strokeWidth={1.7} />
                    </div>
                    <h2 className="viewfinder-title">
                      Ready for Full-Desktop &amp; Voice Capture
                    </h2>
                    <p className="viewfinder-copy">
                      Share your entire display across Excel, custom desktop
                      .exe apps, terminals, PDFs, or browser portals. Scene
                      changes and app switches capture automatically while you
                      explain each step aloud.
                    </p>
                    <div className="viewfinder-actions">
                      <button
                        id="btn-viewfinder-start"
                        type="button"
                        className="btn btn-signal"
                        onClick={() => void handleToggleRecording()}
                      >
                        Start Screen &amp; Voice Capture
                      </button>
                      <button
                        id="btn-switch-to-sandbox"
                        type="button"
                        className="btn"
                        style={{
                          background: 'var(--bg-ink-elevated)',
                          borderColor: 'var(--border-ink)',
                          color: 'var(--ink-on-dark)',
                        }}
                        onClick={() => setMode('sandbox')}
                      >
                        Try Multi-App Ops Sandbox
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Electron Native Desktop Window Picker */}
              {desktopSources.length > 0 && (
                <div className="electron-sources-bar">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <span className="field-label">
                      Desktop Windows &amp; Displays (Native App Capture)
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void refreshElectronSources()}
                    >
                      Refresh Sources
                    </button>
                  </div>
                  <div className="electron-sources-grid">
                    {desktopSources.map((src) => {
                      const thumb = src.thumbnailDataUrl ?? src.thumbnail;
                      return (
                        <button
                          key={src.id}
                          type="button"
                          className={`electron-source-card ${
                            selectedSourceId === src.id ? 'is-selected' : ''
                          }`}
                          onClick={() => {
                            setSelectedSourceId(src.id);
                            setActiveAppContext(src.name);
                          }}
                        >
                          {thumb && (
                            <img
                              src={thumb}
                              alt={src.name}
                              className="electron-source-thumb"
                            />
                          )}
                          <span
                            style={{
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {src.name}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {mode === 'upload' && (
            <div className="panel">
              <div className="panel-header">
                <div>
                  <div className="panel-title">
                    Upload Desktop or Mobile Screen Recording
                  </div>
                  <div className="panel-subtitle">
                    Supports .mp4, .webm, and .mov from iPhone, Android, macOS,
                    or Windows. Keyframes extract automatically.
                  </div>
                </div>
                {uploadedVideoFile && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setUploadedVideoFile(null);
                      setExtractedFrames([]);
                    }}
                  >
                    <Trash2 size={13} /> Clear Video
                  </button>
                )}
              </div>

              <div className="upload-studio-grid">
                {!uploadedVideoFile ? (
                  <div
                    className={`upload-dropzone ${
                      isDraggingOver ? 'is-dragging' : ''
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDraggingOver(true);
                    }}
                    onDragLeave={() => setIsDraggingOver(false)}
                    onDrop={handleDropVideo}
                    onClick={() => videoInputRef.current?.click()}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        videoInputRef.current?.click();
                      }
                    }}
                  >
                    <Upload size={26} color="var(--ink-secondary)" />
                    <div style={{ fontWeight: 650, fontSize: '0.95rem' }}>
                      Drop desktop or mobile screen recording here
                    </div>
                    <div
                      style={{
                        fontSize: '0.78rem',
                        color: 'var(--ink-muted)',
                        maxWidth: 420,
                      }}
                    >
                      Or click to browse .mp4, .webm, .mov files. Echoform
                      Capture will extract visual frames and pair them with your
                      voiceover.
                    </div>
                    <input
                      ref={videoInputRef}
                      id="upload-video-input"
                      type="file"
                      accept="video/mp4,video/webm,video/quicktime,video/*"
                      style={{ display: 'none' }}
                      onChange={handleVideoInputChange}
                    />
                  </div>
                ) : (
                  <div className="upload-preview-shell">
                    {uploadedVideoUrl && (
                      <video
                        src={uploadedVideoUrl}
                        controls
                        className="upload-video-player"
                      />
                    )}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        fontSize: '0.78rem',
                        color: 'var(--ink-secondary)',
                      }}
                    >
                      <span className="mono">{uploadedVideoFile.name}</span>
                      <span>
                        {isExtractingFrames
                          ? 'Extracting keyframes...'
                          : `${extractedFrames.length} keyframes extracted`}
                      </span>
                    </div>
                  </div>
                )}

                {/* Voiceover Recorder + Audio Upload Strip */}
                <div className="upload-voiceover-bar">
                  <div>
                    <div style={{ fontWeight: 650, fontSize: '0.84rem' }}>
                      Spoken Explanation / Voiceover Track
                    </div>
                    <div
                      style={{ fontSize: '0.73rem', color: 'var(--ink-muted)' }}
                    >
                      {uploadedAudioFile
                        ? `Attached: ${uploadedAudioFile.name}`
                        : pendingVoiceBlob
                        ? 'Recorded voiceover track ready'
                        : 'Record narration aloud while playing the video, or attach an audio memo.'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      id="btn-upload-voiceover-record"
                      type="button"
                      className={`btn btn-sm ${
                        isRecordingOrPaused ? 'btn-signal' : 'btn-primary'
                      }`}
                      onClick={() => void handleToggleRecording()}
                    >
                      <Mic size={13} />
                      {isRecordingOrPaused
                        ? 'Stop Voiceover'
                        : 'Record Voiceover'}
                    </button>

                    <button
                      id="btn-upload-audio-file"
                      type="button"
                      className="btn btn-sm"
                      onClick={() => audioInputRef.current?.click()}
                    >
                      <FileAudio size={13} />
                      Upload Audio
                    </button>
                    <input
                      ref={audioInputRef}
                      id="upload-audio-input"
                      type="file"
                      accept="audio/*"
                      style={{ display: 'none' }}
                      onChange={handleAudioInputChange}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {mode === 'sandbox' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '8px 12px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 8,
                  fontSize: '0.77rem',
                  color: 'var(--ink-secondary)',
                }}
              >
                <span>
                  Click actions across all 5 apps below (including custom desktop{' '}
                  <span className="mono">LoanDeskPro.exe</span>) — every action captures
                  a real keyframe snapshot &amp; timeline marker.
                </span>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    cursor: 'pointer',
                    fontWeight: 600,
                    color: 'var(--ink-primary)',
                  }}
                >
                  <input
                    id="sandbox-auto-narration-toggle"
                    type="checkbox"
                    checked={autoLogSandboxNarration}
                    onChange={(e) =>
                      setAutoLogSandboxNarration(e.target.checked)
                    }
                  />
                  Auto-log narration cues when mic is off
                </label>
              </div>
              <PracticeWorkspace
                isRecording={recorder.state === 'recording'}
                onActionCaptured={handleSandboxAction}
              />
            </div>
          )}
        </div>

        {/* Right Column: Live Voice Narration & Manual Notes */}
        <aside className="panel narration-panel" aria-label="Voice narration">
          <div className="panel-header">
            <div>
              <div className="panel-title">Voice Narration &amp; Intent</div>
              <div className="panel-subtitle">
                Live speech-to-text stream + editable spoken notes
              </div>
            </div>
            <span className="tag mono">{combinedNarration.length} lines</span>
          </div>

          <div className="narration-stream">
            {combinedNarration.length === 0 && !recorder.interimTranscript ? (
              <div
                style={{
                  padding: '32px 12px',
                  textAlign: 'center',
                  color: 'var(--ink-muted)',
                  fontSize: '0.8rem',
                  lineHeight: 1.55,
                }}
              >
                Explain <strong>why</strong> you click each step, what thresholds
                trigger exceptions, and who gets notified. Your spoken words
                appear here with timestamps — or type notes below.
              </div>
            ) : (
              <>
                {combinedNarration.map((line) => (
                  <div key={line.id} className="narration-line">
                    <span className="narration-ts">
                      {formatShortTs(line.startMs)}
                    </span>
                    <span className="narration-text">{line.text}</span>
                    {line.isLocal ? (
                      <button
                        type="button"
                        className="narration-remove-btn"
                        aria-label="Remove narration note"
                        onClick={() =>
                          recorder.setLiveTranscript((prev) =>
                            prev.filter((item) => item.id !== line.id)
                          )
                        }
                      >
                        <X size={13} />
                      </button>
                    ) : (
                      <span />
                    )}
                  </div>
                ))}

                {recorder.interimTranscript && (
                  <div className="narration-line is-interim">
                    <span className="narration-ts">LIVE</span>
                    <span>{recorder.interimTranscript}</span>
                    <span />
                  </div>
                )}
              </>
            )}
          </div>

          <div className="narration-composer">
            <label
              className="checkbox-row"
              style={{ marginBottom: 8, fontSize: 'var(--text-xs)', color: 'var(--ink-secondary)' }}
            >
              <input
                id="toggle-browser-stt"
                type="checkbox"
                checked={
                  browserSttEnabled && settings?.privacyMode !== 'local_only'
                }
                disabled={
                  isRecordingOrPaused ||
                  recorder.state === 'starting' ||
                  settings?.privacyMode === 'local_only'
                }
                onChange={(e) => setBrowserSttEnabled(e.target.checked)}
              />
              <span>
                Browser Live STT{' '}
                <span style={{ color: 'var(--ink-muted)' }}>
                  {settings?.privacyMode === 'local_only'
                    ? '(disabled in Local-Only privacy mode)'
                    : '(opt-in: streams mic audio to browser speech service)'}
                </span>
              </span>
            </label>
            <label className="field-label" htmlFor="manual-narration-input">
              Add / Clarify Narration Note
            </label>
            <div className="narration-composer-row">
              <input
                id="manual-narration-input"
                type="text"
                className="input"
                placeholder='e.g. "If discrepancy exceeds $25k, escalate to Treasury Supervisor"'
                value={manualNote}
                onChange={(e) => setManualNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddManualNote();
                  }
                }}
              />
              <button
                id="btn-add-narration"
                type="button"
                className="btn btn-sm"
                onClick={handleAddManualNote}
                disabled={!manualNote.trim()}
              >
                <Plus size={14} />
                Add
              </button>
            </div>
          </div>
        </aside>
      </div>

      {/* Keyframe Filmstrip */}
      <section className="panel filmstrip-panel" aria-label="Captured keyframes">
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <Film size={16} color="var(--ink-secondary)" />
            <div>
              <div className="panel-title">Keyframe Filmstrip</div>
              <div className="panel-subtitle">
                Timestamped screen states paired with your spoken workflow
                explanation
              </div>
            </div>
          </div>
          <span className="tag mono">{filmstripItems.length} frames</span>
        </div>

        {filmstripItems.length === 0 ? (
          <div
            style={{
              padding: '22px 20px',
              fontSize: '0.8rem',
              color: 'var(--ink-muted)',
            }}
          >
            Keyframes appear automatically while recording, uploading a video,
            clicking actions in the Multi-App Ops Sandbox, or loading a sample
            workflow below.
          </div>
        ) : (
          <>
            <div className="filmstrip-track">
              {filmstripItems.map((frame) => (
                <button
                  key={frame.id}
                  type="button"
                  className="filmstrip-item"
                  onClick={() =>
                    setSelectedPreviewFrame({
                      url: frame.url,
                      label: frame.label,
                      timestampMs: frame.timestampMs,
                    })
                  }
                >
                  <div className="filmstrip-thumb-wrap">
                    <img
                      src={frame.url}
                      alt={frame.label}
                      className="filmstrip-thumb"
                    />
                    <span className="filmstrip-ts-badge">
                      {formatShortTs(frame.timestampMs)}
                    </span>
                  </div>
                  <div className="filmstrip-meta">
                    <span className="filmstrip-label">{frame.label}</span>
                    <span className="filmstrip-app">{frame.appContext}</span>
                  </div>
                </button>
              ))}
            </div>

            {selectedPreviewFrame && (
              <div
                style={{
                  padding: '12px 18px 16px',
                  borderTop: '1px solid var(--border-subtle)',
                  background: 'var(--bg-surface-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 16,
                  flexWrap: 'wrap',
                }}
              >
                <img
                  src={selectedPreviewFrame.url}
                  alt={selectedPreviewFrame.label}
                  style={{
                    width: 280,
                    maxWidth: '100%',
                    borderRadius: 8,
                    border: '1px solid var(--border-default)',
                  }}
                />
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div className="mono" style={{ fontSize: '0.72rem', color: 'var(--accent-slate)' }}>
                    FRAME @ {formatShortTs(selectedPreviewFrame.timestampMs)}
                  </div>
                  <div style={{ fontWeight: 650, marginTop: 4 }}>
                    {selectedPreviewFrame.label}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ marginTop: 8, paddingLeft: 0 }}
                    onClick={() => setSelectedPreviewFrame(null)}
                  >
                    Close Frame Preview
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* Primary Stage 1 -> Stage 2 CTA Dock */}
      <div className="analyze-cta-dock">
        <div className="analyze-readiness-summary">
          <div className="analyze-readiness-title">
            {isAnalyzing
              ? analyzeStatusText || 'Analyzing visual frames & voice...'
              : hasCapturedAnything
              ? 'Ready for Multimodal Understanding'
              : 'Capture or load a workflow to begin'}
          </div>
          <div className="analyze-readiness-metrics">
            <span>{filmstripItems.length} keyframes</span>
            <span>·</span>
            <span>{combinedNarration.length} voice lines</span>
            <span>·</span>
            <span>
              {(session?.markers.length ?? 0) + pendingMarkers.length} markers
            </span>
            {(pendingScreenBlob || uploadedVideoFile || streamedScreenReady) && (
              <>
                <span>·</span>
                <span>{streamedScreenReady ? '1 video streamed' : '1 video ready'}</span>
              </>
            )}
            {(pendingVoiceBlob || uploadedAudioFile || streamedVoiceReady) && (
              <>
                <span>·</span>
                <span>{streamedVoiceReady ? '1 voice audio streamed' : '1 voice audio ready'}</span>
              </>
            )}
          </div>
        </div>

        <button
          id="btn-understand-recording"
          type="button"
          className="btn btn-primary btn-lg"
          disabled={!hasCapturedAnything || isAnalyzing}
          onClick={() => void handleUnderstandRecording()}
        >
          {isAnalyzing ? (
            <>
              <span className="spinner" aria-hidden="true" />
              <span>Understanding Workflow...</span>
            </>
          ) : (
            <>
              <Sparkles size={16} />
              <span>Understand Recording &amp; Voice</span>
              <ArrowRight size={16} />
            </>
          )}
        </button>
      </div>

      {/* Optional Sample Demo Recordings (collapsed by default so Step 1 stays calm) */}
      {demoPresets.length > 0 && (
        <details className="demo-strip-details">
          <summary className="demo-strip-summary">
            <span className="demo-strip-heading">
              <Layers size={15} />
              <span>Try Sample Demo Workflows ({demoPresets.length})</span>
            </span>
            <span className="demo-strip-sub">
              Pre-recorded desktop &amp; banking workflows with keyframes and narration
            </span>
          </summary>

          <section
            className="demo-strip-section"
            aria-label="Sample multi-platform workflow recordings"
          >
            <div className="demo-cards-grid">
              {demoPresets.map((preset) => {
                const isBusy = loadingDemoId === preset.id;
                return (
                  <article key={preset.id} className="demo-preset-card">
                    <div>
                      <div className="demo-preset-top">
                        <span className="tag tag-slate">
                          {preset.platform === 'mobile'
                            ? 'Mobile'
                            : preset.platform === 'desktop'
                            ? 'Desktop'
                            : 'Cross-Platform'}
                        </span>
                        <span
                          className="mono"
                          style={{ fontSize: '0.7rem', color: 'var(--ink-muted)' }}
                        >
                          {formatShortTs(preset.durationSec * 1000)}
                        </span>
                      </div>

                      <h3 className="demo-preset-title">{preset.title}</h3>
                      <p className="demo-preset-subtitle">{preset.description}</p>

                      <div className="demo-preset-apps">
                        {preset.apps.map((appName) => (
                          <span key={appName} className="tag">
                            {appName}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="demo-preset-footer">
                      <button
                        id={`btn-load-demo-${preset.id}`}
                        type="button"
                        className="btn btn-sm"
                        disabled={Boolean(loadingDemoId) || isAnalyzing}
                        onClick={() => void handleLoadDemo(preset, false)}
                      >
                        {isBusy ? 'Loading...' : 'Load Recording'}
                      </button>
                      <button
                        id={`btn-analyze-demo-${preset.id}`}
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={Boolean(loadingDemoId) || isAnalyzing}
                        onClick={() => void handleLoadDemo(preset, true)}
                      >
                        Load &amp; Understand
                        <ArrowRight size={12} />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        </details>
      )}
    </div>
  );
}
