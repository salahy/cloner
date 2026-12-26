import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaAsset, RecordingSession } from '@cloner/shared';
import { api, ApiError } from '../api/client';
import { CaptureStudio } from '../components/CaptureStudio';
import {
  useScreenVoiceRecorder,
  type CapturedKeyframe,
} from '../hooks/useScreenVoiceRecorder';
import { sampleKeyframesEvenly } from '../utils/captureMedia';
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  uploadBlobInChunks,
  uploadMediaSmart,
} from '../utils/chunkedUpload';

function makeKeyframe(index: number, timestampMs: number): CapturedKeyframe {
  return {
    id: `kf-${index}`,
    timestampMs,
    label: `Frame ${index}`,
    blob: new Blob([`frame-${index}`], { type: 'image/jpeg' }),
    previewUrl: `blob:frame-${index}`,
  };
}

function makeMediaAsset(overrides?: Partial<MediaAsset>): MediaAsset {
  return {
    id: 'asset_1',
    sessionId: 'sess_1',
    kind: 'screen_video',
    filename: 'screen-capture.webm',
    originalName: 'screen-capture.webm',
    mimeType: 'video/webm',
    sizeBytes: 1024,
    url: '/uploads/screen-capture.webm',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSession(overrides?: Partial<RecordingSession>): RecordingSession {
  return {
    id: 'sess_1',
    title: 'Test Workflow Capture',
    description: 'Captured workflow',
    platform: 'cross-platform',
    stage: 'capture',
    status: 'captured',
    durationMs: 12_000,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    media: [],
    transcript: [],
    markers: [],
    questions: [],
    ...overrides,
  };
}

class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];
  static isTypeSupported = vi.fn(() => true);

  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType: string;
  ondataavailable: ((ev: BlobEvent) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    this.mimeType = options?.mimeType || 'video/webm';
    MockMediaRecorder.instances.push(this);
  }

  start() {
    this.state = 'recording';
  }

  pause() {
    this.state = 'paused';
  }

  resume() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    this.onstop?.();
  }

  emitData(blob: Blob) {
    this.ondataavailable?.({ data: blob } as BlobEvent);
  }
}

function installMediaDeviceMocks() {
  MockMediaRecorder.instances = [];
  const makeTrack = () => ({ stop: vi.fn(), onended: null as (() => void) | null });
  const mockDisplayStream = {
    getTracks: () => [makeTrack()],
    getVideoTracks: () => [makeTrack()],
    getAudioTracks: () => [],
  } as unknown as MediaStream;
  const mockMicStream = {
    getTracks: () => [makeTrack()],
    getVideoTracks: () => [],
    getAudioTracks: () => [makeTrack()],
  } as unknown as MediaStream;

  Object.defineProperty(globalThis, 'MediaRecorder', {
    value: MockMediaRecorder,
    writable: true,
    configurable: true,
  });

  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getDisplayMedia: vi.fn().mockResolvedValue(mockDisplayStream),
      getUserMedia: vi.fn().mockResolvedValue(mockMicStream),
    },
    writable: true,
    configurable: true,
  });

  return { mockDisplayStream, mockMicStream };
}

describe('sampleKeyframesEvenly', () => {
  it('preserves opening and final frames and samples evenly across a long timeline', () => {
    // 60 frames over 300 seconds (5s apart), shuffled out of order
    const frames = Array.from({ length: 60 }, (_, idx) =>
      makeKeyframe(idx, idx * 5000)
    ).reverse();

    const sampled = sampleKeyframesEvenly(frames, 12);
    expect(sampled).toHaveLength(12);
    expect(sampled[0].timestampMs).toBe(0);
    expect(sampled[sampled.length - 1].timestampMs).toBe(59 * 5000);

    // Monotonically increasing across the entire 5-minute timeline
    for (let i = 1; i < sampled.length; i += 1) {
      expect(sampled[i].timestampMs).toBeGreaterThan(sampled[i - 1].timestampMs);
    }
    // Middle frames cover the middle of the timeline (not bunched in first 60s)
    expect(sampled[6].timestampMs).toBeGreaterThanOrEqual(140_000);
  });

  it('returns all frames unchanged when below cap and handles maxCount <= 1', () => {
    const shortList = [makeKeyframe(0, 1000), makeKeyframe(1, 2000)];
    expect(sampleKeyframesEvenly(shortList, 12)).toEqual(shortList);
    expect(sampleKeyframesEvenly(shortList, 1)).toEqual([shortList[0]]);
  });
});

describe('Chunked streaming media upload helper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses standard uploadMedia for blobs <= 4 MB and chunked upload for blobs > 4 MB', async () => {
    const stdSpy = vi
      .spyOn(api, 'uploadMedia')
      .mockResolvedValue(makeMediaAsset({ id: 'small_asset' }));
    const initSpy = vi.spyOn(api, 'initChunkedMediaUpload').mockResolvedValue({
      uploadId: 'upl_large',
      chunkSizeBytes: 5 * 1024 * 1024,
      maxTotalBytes: 250 * 1024 * 1024,
    });
    const partSpy = vi.spyOn(api, 'uploadMediaChunk').mockResolvedValue({
      ok: true,
      partNumber: 1,
      sizeBytes: 5 * 1024 * 1024,
    });
    const completeSpy = vi.spyOn(api, 'completeChunkedMediaUpload').mockResolvedValue({
      asset: makeMediaAsset({ id: 'large_asset' }),
    });

    // Small blob (1 MB <= 4 MB threshold) -> standard multipart upload
    const smallBlob = new Blob([new Uint8Array(1024 * 1024)], { type: 'video/webm' });
    const smallRes = await uploadMediaSmart({
      sessionId: 'sess_1',
      blob: smallBlob,
      filename: 'small.webm',
      kind: 'screen_video',
    });
    expect(smallRes.id).toBe('small_asset');
    expect(stdSpy).toHaveBeenCalledTimes(1);
    expect(initSpy).not.toHaveBeenCalled();

    // Large blob (11 MB > 4 MB threshold) -> 3 chunks of 5 MB, 5 MB, 1 MB
    const largeBlob = new Blob([new Uint8Array(11 * 1024 * 1024)], {
      type: 'video/webm',
    });
    const progressEvents: number[] = [];
    const largeRes = await uploadMediaSmart({
      sessionId: 'sess_1',
      blob: largeBlob,
      filename: 'large.webm',
      kind: 'screen_video',
      durationMs: 42_000,
      onProgress: (p) => progressEvents.push(p.percent),
    });

    expect(largeRes.id).toBe('large_asset');
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(partSpy).toHaveBeenCalledTimes(3);
    expect(partSpy.mock.calls[0][2]).toBe(1);
    expect(partSpy.mock.calls[0][3].size).toBe(5 * 1024 * 1024);
    expect(partSpy.mock.calls[1][2]).toBe(2);
    expect(partSpy.mock.calls[1][3].size).toBe(5 * 1024 * 1024);
    expect(partSpy.mock.calls[2][2]).toBe(3);
    expect(partSpy.mock.calls[2][3].size).toBe(1 * 1024 * 1024);
    expect(completeSpy).toHaveBeenCalledWith('sess_1', 'upl_large', {
      totalParts: 3,
      durationMs: 42_000,
    });
    expect(progressEvents).toEqual([45, 91, 100]);
  });

  it('retries a transiently failing chunk up to 2 times and aborts with DELETE cleanup on unrecoverable failure', async () => {
    vi.spyOn(api, 'initChunkedMediaUpload').mockResolvedValue({
      uploadId: 'upl_retry',
      chunkSizeBytes: 5 * 1024 * 1024,
      maxTotalBytes: 250 * 1024 * 1024,
    });
    let part2Attempts = 0;
    const partSpy = vi
      .spyOn(api, 'uploadMediaChunk')
      .mockImplementation(async (_sid, _uid, partNum) => {
        if (partNum === 2) {
          part2Attempts += 1;
          if (part2Attempts <= 2) {
            throw new ApiError('Temporary upstream 503', 503);
          }
        }
        return { ok: true, partNumber: partNum, sizeBytes: 1024 };
      });
    const completeSpy = vi.spyOn(api, 'completeChunkedMediaUpload').mockResolvedValue({
      asset: makeMediaAsset({ id: 'retried_asset' }),
    });
    const abortSpy = vi.spyOn(api, 'abortChunkedMediaUpload').mockResolvedValue(undefined);

    const blob = new Blob([new Uint8Array(6 * 1024 * 1024)], { type: 'video/webm' });
    const res = await uploadBlobInChunks({
      sessionId: 'sess_1',
      blob,
      filename: 'retry.webm',
      kind: 'screen_video',
      retryDelayMs: 0,
    });

    expect(res.id).toBe('retried_asset');
    expect(part2Attempts).toBe(3); // initial + 2 retries
    expect(completeSpy).toHaveBeenCalledTimes(1);
    expect(abortSpy).not.toHaveBeenCalled();

    // Now simulate 3 consecutive failures on part 1 -> must exhaust retries & call DELETE cleanup
    partSpy.mockRejectedValue(new ApiError('Persistent 502', 502));
    await expect(
      uploadBlobInChunks({
        sessionId: 'sess_1',
        blob,
        filename: 'fail.webm',
        kind: 'screen_video',
        retryDelayMs: 0,
      })
    ).rejects.toThrow(/Persistent 502/);

    expect(abortSpy).toHaveBeenCalledWith('sess_1', 'upl_retry');
  });
});

describe('useScreenVoiceRecorder live threshold chunk streaming', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('flushes buffered chunks incrementally once threshold is reached when sessionId is known and completes on stop', async () => {
    installMediaDeviceMocks();

    const initSpy = vi.spyOn(api, 'initChunkedMediaUpload').mockResolvedValue({
      uploadId: 'upl_live_1',
      chunkSizeBytes: 1024,
      maxTotalBytes: 250 * 1024 * 1024,
    });
    const partSpy = vi.spyOn(api, 'uploadMediaChunk').mockResolvedValue({
      ok: true,
      partNumber: 1,
      sizeBytes: 1024,
    });
    const completeSpy = vi.spyOn(api, 'completeChunkedMediaUpload').mockResolvedValue({
      asset: makeMediaAsset({ id: 'live_streamed_asset' }),
    });

    const { result } = renderHook(() => useScreenVoiceRecorder());

    await act(async () => {
      const started = await result.current.startDesktopCapture({
        includeMic: false,
        sessionId: 'sess_live_1',
        streamingChunkBytes: 1024,
      });
      expect(started).toBe(true);
    });

    const screenRecorder = MockMediaRecorder.instances[0];
    expect(screenRecorder).toBeDefined();

    // Emit 2 chunks totaling >= 1024 bytes -> triggers part 1 flush
    await act(async () => {
      screenRecorder.emitData(new Blob([new Uint8Array(600)], { type: 'video/webm' }));
      screenRecorder.emitData(new Blob([new Uint8Array(600)], { type: 'video/webm' }));
    });

    await waitFor(() => {
      expect(initSpy).toHaveBeenCalledTimes(1);
      expect(partSpy).toHaveBeenCalledTimes(1);
    });

    // Emit smaller tail chunk (< threshold) and stop -> tail uploaded as part 2, then completed
    let stopResult: Awaited<ReturnType<typeof result.current.stop>> | undefined;
    await act(async () => {
      screenRecorder.emitData(new Blob([new Uint8Array(300)], { type: 'video/webm' }));
      stopResult = await result.current.stop();
    });

    expect(partSpy).toHaveBeenCalledTimes(2);
    expect(completeSpy).toHaveBeenCalledWith('sess_live_1', 'upl_live_1', {
      totalParts: 2,
      durationMs: expect.any(Number),
    });
    expect(stopResult?.streamedScreenAsset?.id).toBe('live_streamed_asset');
    expect(stopResult?.screenVideoBlob).toBeNull();
  });
});

describe('CaptureStudio behavioral flows', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as { echoformDesktop?: unknown }).echoformDesktop;
  });

  it('blocks Mark Step when paused or when privacy-paused / sensitive window is focused', async () => {
    installMediaDeviceMocks();
    const user = userEvent.setup();
    const onToast = vi.fn();

    render(
      <CaptureStudio
        session={null}
        settings={null}
        securityConfig={null}
        demoPresets={[]}
        onSessionCreated={vi.fn()}
        onSessionUpdated={vi.fn()}
        onProceedToUnderstand={vi.fn()}
        onToast={onToast}
      />
    );

    // Start live recording
    await user.click(document.getElementById('btn-record-toggle')!);
    expect(await screen.findByText(/0 markers/i)).toBeInTheDocument();

    // Pause recording -> Mark Step button becomes disabled and hotkey is blocked
    await user.click(document.getElementById('btn-pause-resume')!);
    const markStepBtn = document.getElementById('btn-mark-step') as HTMLButtonElement;
    expect(markStepBtn).toBeDisabled();

    // Even dispatching the desktop hotkey while paused/sensitive must block and warn
    act(() => {
      window.dispatchEvent(
        new CustomEvent('echoform:desktop-shortcut', {
          detail: {
            action: 'mark-step',
            activeWindow: {
              appName: '1Password',
              windowTitle: 'Vault Unlock',
              isSensitiveWindow: true,
              matchedBlocklistRule: '1Password',
            },
          },
          cancelable: true,
        })
      );
    });

    expect(screen.getByText(/0 markers/i)).toBeInTheDocument();
  });

  it('clears prior take buffers when starting a new recording take', async () => {
    installMediaDeviceMocks();
    const user = userEvent.setup();

    render(
      <CaptureStudio
        session={null}
        settings={null}
        securityConfig={null}
        demoPresets={[]}
        onSessionCreated={vi.fn()}
        onSessionUpdated={vi.fn()}
        onProceedToUnderstand={vi.fn()}
        onToast={vi.fn()}
      />
    );

    // Add a manual narration note to take 1
    await user.type(
      document.getElementById('manual-narration-input')!,
      'First take narration line'
    );
    await user.click(document.getElementById('btn-add-narration')!);
    expect(screen.getByText('First take narration line')).toBeInTheDocument();

    // Start a fresh take -> prior narration buffer is cleared cleanly
    await user.click(document.getElementById('btn-record-toggle')!);
    await waitFor(() => {
      expect(screen.queryByText('First take narration line')).not.toBeInTheDocument();
    });
  });

  it('saves idempotently across retries without duplicating session or chunked media uploads', async () => {
    const user = userEvent.setup();
    const onToast = vi.fn();
    const onProceed = vi.fn();

    const createdSession = makeSession({ id: 'sess_idem_1' });
    const analyzedSession = makeSession({ id: 'sess_idem_1', status: 'analyzed', stage: 'understand' });

    const createSessionSpy = vi
      .spyOn(api, 'createSession')
      .mockResolvedValue(createdSession);
    const initChunkSpy = vi.spyOn(api, 'initChunkedMediaUpload').mockResolvedValue({
      uploadId: 'upl_idem',
      chunkSizeBytes: 5 * 1024 * 1024,
      maxTotalBytes: 250 * 1024 * 1024,
    });
    const partChunkSpy = vi.spyOn(api, 'uploadMediaChunk').mockResolvedValue({
      ok: true,
      partNumber: 1,
      sizeBytes: 5 * 1024 * 1024,
    });
    const completeChunkSpy = vi.spyOn(api, 'completeChunkedMediaUpload').mockResolvedValue({
      asset: makeMediaAsset({ id: 'chunked_video_1', sessionId: 'sess_idem_1' }),
    });
    const updateSessionSpy = vi
      .spyOn(api, 'updateSession')
      .mockResolvedValue(createdSession);

    let transcriptAttempts = 0;
    const addTranscriptSpy = vi
      .spyOn(api, 'addTranscriptSegments')
      .mockImplementation(async () => {
        transcriptAttempts += 1;
        if (transcriptAttempts === 1) {
          throw new Error('Transient transcript sync failure');
        }
        return [];
      });
    const analyzeSpy = vi.spyOn(api, 'analyzeSession').mockResolvedValue({
      session: analyzedSession,
      analysis: {
        id: 'an_1',
        sessionId: 'sess_idem_1',
        summary: 'Analyzed workflow',
        goalStatement: 'Automate workflow',
        detectedPlatform: 'desktop',
        providerUsed: 'local',
        steps: [],
        detectedApps: [],
        detectedVariables: [],
        ambiguities: [],
        estimatedTimeSavedMinutes: 10,
        automationFeasibility: 'high',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    render(
      <CaptureStudio
        session={null}
        settings={null}
        securityConfig={null}
        demoPresets={[]}
        onSessionCreated={vi.fn()}
        onSessionUpdated={vi.fn()}
        onProceedToUnderstand={onProceed}
        onToast={onToast}
      />
    );

    // Switch to Upload tab and attach a >4 MB video file (5.5 MB -> 2 chunks) + a narration line
    await user.click(document.getElementById('mode-tab-upload')!);
    const bigFile = new File(
      [new Uint8Array(CHUNKED_UPLOAD_THRESHOLD_BYTES + 1.5 * 1024 * 1024)],
      'wire-walkthrough.mp4',
      { type: 'video/mp4' }
    );
    const fileInput = document.getElementById('upload-video-input') as HTMLInputElement;
    await user.upload(fileInput, bigFile);

    await user.type(
      document.getElementById('manual-narration-input')!,
      'Escalate variances over $25k'
    );
    await user.click(document.getElementById('btn-add-narration')!);

    // First attempt: creates session + uploads chunked video, then fails on transcript sync
    await user.click(document.getElementById('btn-understand-recording')!);
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('Transient transcript sync failure', true);
    });
    expect(createSessionSpy).toHaveBeenCalledTimes(1);
    expect(initChunkSpy).toHaveBeenCalledTimes(1);
    expect(partChunkSpy).toHaveBeenCalledTimes(2);
    expect(completeChunkSpy).toHaveBeenCalledTimes(1);
    expect(addTranscriptSpy).toHaveBeenCalledTimes(1);
    expect(analyzeSpy).not.toHaveBeenCalled();

    // Second attempt (retry): must NOT create another session or re-upload the 5.5 MB video
    await user.click(document.getElementById('btn-understand-recording')!);
    await waitFor(() => {
      expect(analyzeSpy).toHaveBeenCalledWith('sess_idem_1');
    });
    expect(createSessionSpy).toHaveBeenCalledTimes(1);
    expect(initChunkSpy).toHaveBeenCalledTimes(1);
    expect(partChunkSpy).toHaveBeenCalledTimes(2);
    expect(completeChunkSpy).toHaveBeenCalledTimes(1);
    expect(addTranscriptSpy).toHaveBeenCalledTimes(2);
    expect(updateSessionSpy).toHaveBeenCalledTimes(1);
    expect(onProceed).toHaveBeenCalledWith(analyzedSession);
  });
});
