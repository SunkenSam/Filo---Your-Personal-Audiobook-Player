import type { GroupedBookDraft, ScannedLyricsFile } from './grouping';
import { inferTrackNoFromFilename } from './grouping';

function stemWithoutExt(fileName: string): string {
  return fileName.replace(/\.[^/.]+$/, '').toLowerCase();
}

function normalizedStem(fileName: string): string {
  return stemWithoutExt(fileName).replace(/[^a-z0-9]+/g, '');
}

function extPriority(ext: 'elrc' | 'lrc' | 'srt'): number {
  if (ext === 'elrc') return 3;
  if (ext === 'lrc') return 2;
  return 1;
}

export interface LyricsPairingSummary {
  pairedCount: number;
  unmatchedLyrics: ScannedLyricsFile[];
}

/**
 * Pair lyrics files (.elrc, .lrc, .srt) with scanned audio tracks (plan §6):
 * 1. Same folder and exact stem without extension (preferring .elrc > .lrc > .srt).
 * 2. Same folder and punctuation-normalized stem (handles minor _/- variations).
 * 3. Fallback: same folder and matching leading track number (e.g. 0002).
 */
export function pairLyricsToBookDrafts(
  books: GroupedBookDraft[],
  lyricsFiles: ScannedLyricsFile[]
): LyricsPairingSummary {
  // Index lyrics by folder
  const byFolderExact = new Map<string, ScannedLyricsFile>();
  const byFolderNorm = new Map<string, ScannedLyricsFile>();
  const byFolderNum = new Map<string, ScannedLyricsFile>();
  const usedLyrics = new Set<ScannedLyricsFile>();

  const putBetter = (map: Map<string, ScannedLyricsFile>, key: string, item: ScannedLyricsFile) => {
    const existing = map.get(key);
    if (!existing || extPriority(item.ext) > extPriority(existing.ext)) {
      map.set(key, item);
    }
  };

  for (const lf of lyricsFiles) {
    putBetter(byFolderExact, `${lf.folderPath}::${stemWithoutExt(lf.fileName)}`, lf);
    putBetter(byFolderNorm, `${lf.folderPath}::${normalizedStem(lf.fileName)}`, lf);
    const num = inferTrackNoFromFilename(lf.fileName);
    if (num !== null) {
      putBetter(byFolderNum, `${lf.folderPath}::${num}`, lf);
    }
  }

  let pairedCount = 0;

  for (const book of books) {
    for (const track of book.tracks) {
      const folder = track.folderPath;

      let match =
        byFolderExact.get(`${folder}::${stemWithoutExt(track.fileName)}`) ??
        byFolderNorm.get(`${folder}::${normalizedStem(track.fileName)}`);

      if (!match) {
        const leadingNum = inferTrackNoFromFilename(track.fileName) ?? track.trackNo;
        match = byFolderNum.get(`${folder}::${leadingNum}`);
      }

      if (match) {
        track.lyricsPointer = match.filePointer;
        track.lyricsFileName = match.fileName;
        usedLyrics.add(match);
        pairedCount++;
      }
    }
  }

  const unmatchedLyrics = lyricsFiles.filter((lf) => !usedLyrics.has(lf));
  return { pairedCount, unmatchedLyrics };
}

/**
 * Sanity check from Plan §6: warn only when the last word starts > 5 seconds off track end.
 */
export function checkLyricsDurationMatch(
  lastWordStartMs: number,
  trackDurationMs: number
): string | undefined {
  if (trackDurationMs <= 0 || lastWordStartMs <= 0) return undefined;
  const diffMs = Math.abs(trackDurationMs - lastWordStartMs);
  if (diffMs > 5000) {
    return `Lyrics end (${Math.round(lastWordStartMs / 1000)}s) differs from track length (${Math.round(
      trackDurationMs / 1000
    )}s)`;
  }
  return undefined;
}
