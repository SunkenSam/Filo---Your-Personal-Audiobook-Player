import type { ParsedAudioTags, TrackFilePointer } from '../types/models';

export interface ScannedAudioFile {
  id: string;
  fileName: string;
  folderPath: string; // joined directory path for pairing lyrics
  relativePath: string[];
  size: number;
  lastModified: number;
  filePointer: TrackFilePointer;
  tags: ParsedAudioTags;
  unreadableError?: string;
}

export interface ScannedLyricsFile {
  fileName: string;
  folderPath: string;
  relativePath: string[];
  ext: 'elrc' | 'lrc' | 'srt';
  filePointer: TrackFilePointer;
}

export interface ScannedCoverFile {
  fileName: string;
  folderPath: string;
  relativePath: string[];
  filePointer: TrackFilePointer;
}

export interface GroupedTrackDraft {
  trackNo: number;
  inferredTrackNo: boolean;
  title: string;
  fileName: string;
  folderPath: string;
  durationMs: number;
  startMs: number;
  size: number;
  lastModified: number;
  filePointer: TrackFilePointer;
  lyricsPointer?: TrackFilePointer;
  lyricsFileName?: string;
  tags: ParsedAudioTags;
}

export interface GroupedBookDraft {
  bookId: string;
  albumKey: string;
  title: string;
  author: string;
  albumArtist?: string;
  year?: string;
  genre?: string;
  description?: string;
  trackTotal: number;
  foundCount: number;
  totalDurationMs: number;
  isPartial: boolean;
  missingTrackRanges: string[];
  duplicateTrackWarnings: string[];
  untaggedBucket: boolean;
  groupingReason: string;
  tracks: GroupedTrackDraft[];
  coverSource: 'embedded' | 'folder' | 'generated';
  coverTrackIndex: number; // lowest-numbered track with embedded cover
  folderCover?: ScannedCoverFile;
  selected: boolean;
}

/**
 * Deterministic 64-bit-ish FNV-1a hex hash so rescans update the exact same book ID (plan §1 rule 8).
 */
export function hashAlbumKey(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (
    'bk-' +
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

export function normalizeGroupKey(artist: string, album: string): string {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${norm(artist)}::${norm(album)}`;
}

/**
 * Extract leading track number from filename as fallback only when trkn tag is absent.
 */
export function inferTrackNoFromFilename(fileName: string): number | null {
  const m = fileName.match(/^(\d{1,5})[\s._-]/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function cleanTitleFromFilename(fileName: string): string {
  return fileName
    .replace(/\.[^/.]+$/, '')
    .replace(/^\d{1,5}[\s._-]+/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compute compact human-readable missing ranges like "tracks 55 to 57 not found" (plan §1 rule 5).
 */
export function computeMissingRanges(
  presentTrackNos: number[],
  trackTotal: number
): string[] {
  if (trackTotal <= 1 || presentTrackNos.length === 0) return [];
  const present = new Set(presentTrackNos);
  const ranges: Array<[number, number]> = [];

  let runStart = -1;
  for (let n = 1; n <= trackTotal; n++) {
    if (!present.has(n)) {
      if (runStart === -1) runStart = n;
    } else if (runStart !== -1) {
      ranges.push([runStart, n - 1]);
      runStart = -1;
    }
  }
  if (runStart !== -1) {
    ranges.push([runStart, trackTotal]);
  }

  return ranges.map(([a, b]) =>
    a === b ? `track ${a} not found` : `tracks ${a} to ${b} not found`
  );
}

/**
 * Group scanned audio files into multi-track books following all 8 rules in Plan §1:
 * 1. Key = albumArtist (else artist) + album, lower-cased with spaces collapsed.
 * 2. Sort by track number, then file name.
 * 3. Take year, genre, description, cover from lowest-numbered track.
 * 4. Duplicate track numbers: keep one, emit warning.
 * 5. Missing numbers: list ranges, mark partial, preserve trackTotal.
 * 6. No album tag: put into "Untitled" bucket (never use folder names).
 * 7. Same album + different artist -> two books.
 * 8. Book id = hash of key.
 */
export function groupAudioFilesIntoBooks(
  audioFiles: ScannedAudioFile[],
  folderCovers: ScannedCoverFile[] = []
): GroupedBookDraft[] {
  const buckets = new Map<
    string,
    {
      album: string;
      artist: string;
      untagged: boolean;
      files: ScannedAudioFile[];
    }
  >();

  for (const af of audioFiles) {
    if (af.unreadableError) continue;
    const rawAlbum = af.tags.album?.trim() ?? '';
    const rawArtist = (af.tags.albumArtist || af.tags.artist || '').trim();

    if (!rawAlbum) {
      const key = normalizeGroupKey(rawArtist || 'unknown', '__untitled__');
      const existing = buckets.get(key);
      if (existing) {
        existing.files.push(af);
      } else {
        buckets.set(key, {
          album: 'Untitled',
          artist: rawArtist,
          untagged: true,
          files: [af],
        });
      }
      continue;
    }

    const key = normalizeGroupKey(rawArtist, rawAlbum);
    const existing = buckets.get(key);
    if (existing) {
      existing.files.push(af);
    } else {
      buckets.set(key, {
        album: rawAlbum,
        artist: rawArtist,
        untagged: false,
        files: [af],
      });
    }
  }

  const drafts: GroupedBookDraft[] = [];

  for (const [albumKey, bucket] of buckets.entries()) {
    // Sort by track number (if present, else filename prefix, else infinity), then filename
    const sorted = [...bucket.files].sort((a, b) => {
      const ta = a.tags.trackNo ?? inferTrackNoFromFilename(a.fileName) ?? Number.MAX_SAFE_INTEGER;
      const tb = b.tags.trackNo ?? inferTrackNoFromFilename(b.fileName) ?? Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return a.fileName.localeCompare(b.fileName, undefined, { numeric: true });
    });

    const seenTrackNos = new Map<number, string>();
    const duplicateTrackWarnings: string[] = [];
    const dedupedTracks: GroupedTrackDraft[] = [];
    let runningStartMs = 0;
    let maxDeclaredTotal = 0;

    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      const tagTrackNo = item.tags.trackNo;
      const inferredNo = tagTrackNo ?? inferTrackNoFromFilename(item.fileName);
      const trackNo = inferredNo ?? i + 1;

      if (item.tags.trackTotal && item.tags.trackTotal > maxDeclaredTotal) {
        maxDeclaredTotal = item.tags.trackTotal;
      }

      if (inferredNo !== null && seenTrackNos.has(inferredNo)) {
        duplicateTrackWarnings.push(
          `Duplicate track #${inferredNo}: kept "${seenTrackNos.get(inferredNo)}", skipped "${item.fileName}"`
        );
        continue;
      }

      if (inferredNo !== null) {
        seenTrackNos.set(inferredNo, item.fileName);
      }

      const durationMs = Math.max(1000, item.tags.durationMs ?? 0);
      const title = item.tags.title?.trim() || cleanTitleFromFilename(item.fileName) || `Track ${trackNo}`;

      dedupedTracks.push({
        trackNo,
        inferredTrackNo: !tagTrackNo,
        title,
        fileName: item.fileName,
        folderPath: item.folderPath,
        durationMs,
        startMs: runningStartMs,
        size: item.size,
        lastModified: item.lastModified,
        filePointer: item.filePointer,
        tags: item.tags,
      });

      runningStartMs += durationMs;
    }

    if (dedupedTracks.length === 0) continue;

    // Take metadata from the lowest-numbered track (rule 3)
    const first = dedupedTracks[0];
    const trackTotal = Math.max(maxDeclaredTotal, dedupedTracks.length);
    const presentNos = dedupedTracks.map((t) => t.trackNo);
    const missingTrackRanges =
      maxDeclaredTotal > dedupedTracks.length
        ? computeMissingRanges(presentNos, maxDeclaredTotal)
        : [];
    const isPartial = missingTrackRanges.length > 0 || dedupedTracks.length < trackTotal;

    // Cover source order: embedded cover from lowest-numbered track -> folder image -> generated (plan §5)
    const coverTrackIdx = dedupedTracks.findIndex((t) => t.tags.hasEmbeddedCover);
    const bookFolders = new Set(sorted.map((s) => s.folderPath));
    const matchingFolderCover = folderCovers.find((fc) => bookFolders.has(fc.folderPath));

    let coverSource: GroupedBookDraft['coverSource'] = 'generated';
    if (coverTrackIdx >= 0) coverSource = 'embedded';
    else if (matchingFolderCover) coverSource = 'folder';

    drafts.push({
      bookId: hashAlbumKey(albumKey),
      albumKey,
      title: bucket.album,
      author: bucket.artist,
      albumArtist: first.tags.albumArtist || first.tags.artist,
      year: first.tags.year,
      genre: first.tags.genre,
      description: first.tags.description,
      trackTotal,
      foundCount: dedupedTracks.length,
      totalDurationMs: runningStartMs,
      isPartial,
      missingTrackRanges,
      duplicateTrackWarnings,
      untaggedBucket: bucket.untagged,
      groupingReason: bucket.untagged
        ? 'No album tag — grouped in Untitled bucket'
        : `Album "${bucket.album}" · ${bucket.artist || 'No artist tag'}`,
      tracks: dedupedTracks,
      coverSource,
      coverTrackIndex: coverTrackIdx >= 0 ? coverTrackIdx : 0,
      folderCover: matchingFolderCover,
      selected: true,
    });
  }

  return drafts.sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Display cleanup (plan §9):
 * Splits "Chapter 12 - The Audience" into { prefix: "Ch 12", title: "The Audience" }
 * while keeping the raw title intact in storage.
 */
export function formatChapterDisplay(
  rawTitle: string,
  cleanEnabled: boolean
): { prefix?: string; title: string } {
  if (!cleanEnabled) return { title: rawTitle };
  const m = rawTitle.match(/^(?:Chapter|Ch\.?)\s+(\d+)\s*[-–—:]\s*(.+)$/i);
  if (m) {
    return {
      prefix: `Ch ${m[1]}`,
      title: m[2].trim(),
    };
  }
  return { title: rawTitle };
}
