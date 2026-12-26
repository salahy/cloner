import type { CapturedKeyframe } from '../hooks/useScreenVoiceRecorder';

/**
 * Evenly samples up to `maxCount` keyframes across the full capture timeline
 * (always keeping first and last frame) so long recordings never drop everything past 60s.
 */
export function sampleKeyframesEvenly(
  frames: CapturedKeyframe[],
  maxCount: number
): CapturedKeyframe[] {
  if (frames.length <= maxCount) return frames;
  const sorted = [...frames].sort((a, b) => a.timestampMs - b.timestampMs);
  if (maxCount <= 1) return sorted.slice(0, maxCount);

  const sampled: CapturedKeyframe[] = [];
  const used = new Set<number>();
  for (let i = 0; i < maxCount; i += 1) {
    const idx = Math.round((i * (sorted.length - 1)) / (maxCount - 1));
    if (!used.has(idx)) {
      used.add(idx);
      sampled.push(sorted[idx]);
    }
  }
  return sampled;
}
