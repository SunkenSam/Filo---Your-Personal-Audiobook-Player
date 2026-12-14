export function formatTimecode(ms: number, forceHours = false): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0 || forceHours) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

export function formatHumanDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours} h ${minutes} min`;
  }
  if (minutes > 0) {
    return `${minutes} min ${seconds} s`;
  }
  return `${seconds} s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}

export function getDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Player behaviour formulas from PDF Page 8:
 * - Time left in chapter: (chapter end - position) / speed
 * - Time left in book: (duration - position) / speed
 * - Percent = position / duration
 */
export function computeTimeMetrics(
  positionMs: number,
  durationMs: number,
  chapterStartMs: number,
  chapterEndMs: number,
  rate: number,
  speedAdjusted: boolean
) {
  const divisor = speedAdjusted ? Math.max(0.25, rate) : 1;
  const safePos = Math.max(0, Math.min(positionMs, durationMs || positionMs));
  const chapterElapsedMs = Math.max(0, safePos - chapterStartMs);
  const chapterRemainingMs = Math.max(0, chapterEndMs - safePos) / divisor;
  const bookRemainingMs = Math.max(0, durationMs - safePos) / divisor;
  const percent = durationMs > 0 ? Math.min(100, Math.max(0, (safePos / durationMs) * 100)) : 0;

  return {
    elapsedMs: safePos,
    chapterElapsedMs,
    chapterRemainingMs,
    bookRemainingMs,
    percent,
  };
}

/**
 * Lightweight audio container inspection to display real codec/sample rate in footer (PDF p.9).
 * Reads only the first few KB so even 1+ GB M4B files never allocate large buffers.
 */
export async function probeAudioFileInfo(file: File): Promise<{
  codec?: string;
  sampleRate?: number;
}> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  let codec: string | undefined;
  let sampleRate: number | undefined;

  if (ext === 'm4b' || ext === 'm4a' || ext === 'aac') codec = 'AAC';
  else if (ext === 'mp3') codec = 'MP3';
  else if (ext === 'opus' || ext === 'ogg') codec = 'Opus';
  else if (ext === 'wav') codec = 'WAV';
  else if (ext === 'flac') codec = 'FLAC';

  try {
    const headerSlice = file.slice(0, Math.min(file.size, 65536));
    const buf = new Uint8Array(await headerSlice.arrayBuffer());

    // WAV RIFF header sample rate at offset 24 (uint32 LE)
    if (
      buf.length >= 28 &&
      buf[0] === 0x52 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x46
    ) {
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const sr = view.getUint32(24, true);
      if (sr >= 8000 && sr <= 192000) sampleRate = sr;
      codec = 'PCM WAV';
    }

    // MP4/M4B/M4A: look for 'mp4a' atom or 'mdhd' timescale
    if (ext === 'm4b' || ext === 'm4a') {
      const ascii = new TextDecoder('latin1').decode(buf);
      const mp4aIdx = ascii.indexOf('mp4a');
      if (mp4aIdx >= 0 && mp4aIdx + 28 < buf.length) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const srFixed = view.getUint16(mp4aIdx + 24, false);
        if (srFixed >= 8000 && srFixed <= 96000) sampleRate = srFixed;
      }
    }

    // MP3 frame header scan for MPEG1 sample rates
    if (ext === 'mp3') {
      const mp3Rates = [44100, 48000, 32000];
      for (let i = 0; i < buf.length - 4; i++) {
        if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) {
          const srIdx = (buf[i + 2] >> 2) & 0x03;
          if (srIdx < 3) {
            sampleRate = mp3Rates[srIdx];
            break;
          }
        }
      }
    }
  } catch {
    // Ignore probe errors; PDF p.9 says "read it from the file, hide if unknown"
  }

  return { codec, sampleRate };
}
