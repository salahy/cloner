import { useCallback, useEffect, useRef, useState } from 'react';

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

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function pickSupportedAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

export interface UseVoiceAnswerResult {
  isRecording: boolean;
  durationMs: number;
  liveTranscript: string;
  audioBlob: Blob | null;
  error: string | null;
  start: () => Promise<void>;
  stop: () => Promise<{ blob: Blob | null; transcript: string }>;
  reset: () => void;
}

export function useVoiceAnswer(language = 'en-US'): UseVoiceAnswerResult {
  const [isRecording, setIsRecording] = useState(false);
  const [durationMs, setDurationMs] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef<number>(0);
  const isRecordingRef = useRef(false);
  const finalizedTranscriptRef = useRef('');
  const combinedTranscriptRef = useRef('');
  const mimeTypeRef = useRef<string>('audio/webm');

  const cleanupStreamsAndTimers = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onresult = null;
        recognitionRef.current.stop();
      } catch {
        // Ignore stop errors from inactive recognition instances
      }
      recognitionRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      isRecordingRef.current = false;
      if (
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== 'inactive'
      ) {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore unmount stop errors
        }
      }
      cleanupStreamsAndTimers();
    };
  }, [cleanupStreamsAndTimers]);

  const start = useCallback(async () => {
    if (isRecordingRef.current) return;

    setError(null);
    setAudioBlob(null);
    setLiveTranscript('');
    setDurationMs(0);
    chunksRef.current = [];
    finalizedTranscriptRef.current = '';
    combinedTranscriptRef.current = '';

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setError(
        'Microphone capture is not supported in this browser. Type your answer below instead.'
      );
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      const msg =
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Microphone access was denied. Enable mic permissions or type your answer below.'
          : 'Could not access microphone. Check your audio device or type your answer below.';
      setError(msg);
      return;
    }

    streamRef.current = stream;

    try {
      const mime = pickSupportedAudioMime();
      mimeTypeRef.current = mime || 'audio/webm';
      const recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start(250);
    } catch {
      cleanupStreamsAndTimers();
      setError('Audio recorder could not start in this browser.');
      return;
    }

    startedAtRef.current = Date.now();
    isRecordingRef.current = true;
    setIsRecording(true);

    timerRef.current = window.setInterval(() => {
      setDurationMs(Date.now() - startedAtRef.current);
    }, 100);

    // Start Web Speech API transcription in parallel if available
    const SpeechCtor = getSpeechRecognitionCtor();
    if (SpeechCtor) {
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
          let finalAddition = '';
          let interim = '';
          for (let i = event.resultIndex; i < event.results.length; i += 1) {
            const result = event.results[i];
            const phrase = result[0]?.transcript?.trim() ?? '';
            if (!phrase) continue;
            if (result.isFinal) {
              finalAddition = finalAddition
                ? `${finalAddition} ${phrase}`
                : phrase;
            } else {
              interim = interim ? `${interim} ${phrase}` : phrase;
            }
          }

          if (finalAddition) {
            finalizedTranscriptRef.current = finalizedTranscriptRef.current
              ? `${finalizedTranscriptRef.current} ${finalAddition}`
              : finalAddition;
          }

          const combined = [finalizedTranscriptRef.current, interim]
            .filter(Boolean)
            .join(' ')
            .trim();
          combinedTranscriptRef.current = combined;
          setLiveTranscript(combined);
        };

        recognition.onerror = (event: SpeechRecognitionErrorEventLike) => {
          if (
            event.error === 'no-speech' ||
            event.error === 'aborted' ||
            event.error === 'network'
          ) {
            return;
          }
          setError(
            `Live speech recognition paused (${event.error}); audio is still being recorded.`
          );
        };

        recognition.onend = () => {
          if (isRecordingRef.current && recognitionRef.current === recognition) {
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
        // Continue audio-only recording cleanly
      }
    }
  }, [cleanupStreamsAndTimers, language]);

  const stop = useCallback(async (): Promise<{
    blob: Blob | null;
    transcript: string;
  }> => {
    if (!isRecordingRef.current) {
      return {
        blob: audioBlob,
        transcript: combinedTranscriptRef.current.trim(),
      };
    }

    isRecordingRef.current = false;
    setIsRecording(false);

    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // Ignore stop errors
      }
      recognitionRef.current = null;
    }

    const recorder = mediaRecorderRef.current;
    let finalBlob: Blob | null = null;

    if (recorder && recorder.state !== 'inactive') {
      finalBlob = await new Promise<Blob | null>((resolve) => {
        recorder.onstop = () => {
          const blob =
            chunksRef.current.length > 0
              ? new Blob(chunksRef.current, {
                  type: recorder.mimeType || mimeTypeRef.current || 'audio/webm',
                })
              : null;
          resolve(blob);
        };
        try {
          recorder.stop();
        } catch {
          resolve(null);
        }
      });
    } else if (chunksRef.current.length > 0) {
      finalBlob = new Blob(chunksRef.current, {
        type: mimeTypeRef.current || 'audio/webm',
      });
    }

    mediaRecorderRef.current = null;
    cleanupStreamsAndTimers();

    const finalTranscript = combinedTranscriptRef.current.trim();
    setAudioBlob(finalBlob);
    setLiveTranscript(finalTranscript);

    return {
      blob: finalBlob,
      transcript: finalTranscript,
    };
  }, [audioBlob, cleanupStreamsAndTimers]);

  const reset = useCallback(() => {
    isRecordingRef.current = false;
    setIsRecording(false);
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== 'inactive'
    ) {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore
      }
    }
    mediaRecorderRef.current = null;
    cleanupStreamsAndTimers();
    chunksRef.current = [];
    finalizedTranscriptRef.current = '';
    combinedTranscriptRef.current = '';
    setDurationMs(0);
    setLiveTranscript('');
    setAudioBlob(null);
    setError(null);
  }, [cleanupStreamsAndTimers]);

  return {
    isRecording,
    durationMs,
    liveTranscript,
    audioBlob,
    error,
    start,
    stop,
    reset,
  };
}
