import { db } from '../storage/db';
import { ensureDriveAccessToken, getDriveAuthSnapshot } from './auth';
import { saveBookCoverFromBlob, saveGeneratedBookCover } from '../storage/covers';
import { readAudioTags, type ByteReader } from '../import/mp4Tags';
import {
  cleanTitleFromFilename,
  groupAudioFilesIntoBooks,
  hashAlbumKey,
  inferTrackNoFromFilename,
  type GroupedBookDraft,
  type ScannedAudioFile,
  type ScannedCoverFile,
  type ScannedLyricsFile,
} from '../import/grouping';
import { pairLyricsToBookDrafts } from '../import/lyricsPairing';
import type { ScanProgress, ScanReviewResult, UnreadableFileItem } from '../import/folderScan';
import type {
  Book,
  Chapter,
  ParsedAudioTags,
  ScanCacheEntry,
  SourceRecord,
  TrackRef,
} from '../types/models';

const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const AUDIO_EXTS = new Set(['m4b', 'm4a', 'mp3', 'mp4']);
const LYRICS_EXTS = new Set(['elrc', 'lrc', 'srt']);
const COVER_STEMS = new Set(['cover', 'folder', 'front', 'album', 'artwork']);
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);

export interface DriveFolderItem {
  id: string;
  name: string;
  modifiedTime?: string;
}

interface RawDriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  parents?: string[];
}

function getExt(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function getStem(name: string): string {
  const idx = name.lastIndexOf('.');
  return (idx >= 0 ? name.slice(0, idx) : name).toLowerCase();
}

function isCoverFile(name: string): boolean {
  const ext = getExt(name);
  if (!IMAGE_EXTS.has(ext)) return false;
  return COVER_STEMS.has(getStem(name));
}

/**
 * Safely parse a pasted Google Drive folder URL or raw Drive folder ID.
 * Validates strict character allowlist to prevent path injection.
 */
export function parseDriveFolderId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Try matching standard Drive folder URLs:
  // https://drive.google.com/drive/folders/<ID>
  // https://drive.google.com/drive/u/0/folders/<ID>?usp=sharing
  // https://drive.google.com/open?id=<ID>
  const folderMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{10,128})/);
  if (folderMatch) return folderMatch[1];

  const idParamMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{10,128})/);
  if (idParamMatch) return idParamMatch[1];

  // Raw Drive folder ID
  if (/^[a-zA-Z0-9_-]{10,128}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

async function driveFetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let token = await ensureDriveAccessToken(false);
  let refreshedOnce = false;

  let attempt = 0;
  while (attempt < 4) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    if (res.status === 401 && !refreshedOnce) {
      refreshedOnce = true;
      token = await ensureDriveAccessToken(true);
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('DRIVE_AUTH_REQUIRED');
    }
    if (res.status === 429 || res.status >= 500) {
      attempt++;
      const retryAfter = Number(res.headers.get('Retry-After'));
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 10_000)
          : 400 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Google Drive error (${res.status}): ${body.slice(0, 140)}`);
    }
    return (await res.json()) as T;
  }
  throw new Error('Google Drive rate limit reached. Try again in a moment.');
}

/**
 * List Drive subfolders inside `parentId` (or 'root' for My Drive root) so the user can browse
 * and pick an audiobooks folder cleanly (Plan §4).
 */
export async function listDriveSubfolders(
  parentId = 'root',
  signal?: AbortSignal
): Promise<DriveFolderItem[]> {
  if (parentId !== 'root' && !/^[a-zA-Z0-9_-]{10,128}$/.test(parentId)) {
    throw new Error('Invalid Drive folder ID');
  }
  const q = `'${parentId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
  const results: DriveFolderItem[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q,
      pageSize: '200',
      orderBy: 'name_natural',
      fields: 'nextPageToken,files(id,name,modifiedTime)',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const data = await driveFetchJson<{
      files?: DriveFolderItem[];
      nextPageToken?: string;
    }>(`${DRIVE_API}?${params.toString()}`, signal);

    if (data.files) results.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken && results.length < 500);

  return results;
}

export async function getDriveFolderMetadata(
  folderId: string,
  signal?: AbortSignal
): Promise<{ id: string; name: string }> {
  const params = new URLSearchParams({
    fields: 'id,name,mimeType',
    supportsAllDrives: 'true',
  });
  const data = await driveFetchJson<{ id: string; name: string }>(
    `${DRIVE_API}/${encodeURIComponent(folderId)}?${params.toString()}`,
    signal
  );
  return { id: data.id, name: data.name || 'Drive Folder' };
}

/**
 * ByteReader over HTTP Range requests to Google Drive (Plan §2 & §4).
 * Reads only the tiny header/moov/ilst slices needed for tag parsing — never downloads full audio during scan!
 */
export function createDriveRangeReader(
  driveId: string,
  size: number,
  signal?: AbortSignal
): ByteReader {
  return {
    size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      if (offset >= size || length <= 0) return new Uint8Array(0);
      const end = Math.min(size - 1, offset + length - 1);

      let token = await ensureDriveAccessToken(false);
      let refreshedOnce = false;
      let attempt = 0;
      while (attempt < 4) {
        const res = await fetch(
          `${DRIVE_API}/${encodeURIComponent(driveId)}?alt=media&supportsAllDrives=true`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              Range: `bytes=${offset}-${end}`,
            },
            signal,
          }
        );
        if (res.status === 401 && !refreshedOnce) {
          refreshedOnce = true;
          token = await ensureDriveAccessToken(true);
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          throw new Error('DRIVE_AUTH_REQUIRED');
        }
        if (res.status === 429 || res.status >= 500) {
          attempt++;
          const retryAfter = Number(res.headers.get('Retry-After'));
          const delay =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 10_000)
              : 350 * Math.pow(2, attempt);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        if (!res.ok) {
          throw new Error(`Drive range read failed (${res.status})`);
        }
        const buf = await res.arrayBuffer();
        return new Uint8Array(buf);
      }
      throw new Error('Drive range read throttled (429)');
    },
  };
}

interface DiscoveredDriveAudio {
  file: RawDriveFile;
  folderPath: string;
  relativePath: string[];
  size: number;
  lastModified: number;
}

async function listDriveFilesRecursive(
  rootFolderId: string,
  sourceId: string,
  onProgress?: (p: ScanProgress) => void,
  signal?: AbortSignal
): Promise<{
  audio: DiscoveredDriveAudio[];
  lyrics: ScannedLyricsFile[];
  covers: ScannedCoverFile[];
}> {
  const audio: DiscoveredDriveAudio[] = [];
  const lyrics: ScannedLyricsFile[] = [];
  const covers: ScannedCoverFile[] = [];

  const queue: Array<{ id: string; path: string[] }> = [{ id: rootFolderId, path: [] }];
  const visited = new Set<string>([rootFolderId]);

  while (queue.length > 0) {
    if (signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
    const folder = queue.shift()!;
    const folderPath = folder.path.join('/');
    let pageToken: string | undefined;

    do {
      if (signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
      const params = new URLSearchParams({
        q: `'${folder.id}' in parents and trashed = false`,
        pageSize: '1000',
        fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);

      const data = await driveFetchJson<{
        files?: RawDriveFile[];
        nextPageToken?: string;
      }>(`${DRIVE_API}?${params.toString()}`, signal);

      for (const item of data.files ?? []) {
        if (item.name.startsWith('.')) continue;

        if (item.mimeType === FOLDER_MIME) {
          if (!visited.has(item.id)) {
            visited.add(item.id);
            queue.push({ id: item.id, path: [...folder.path, item.name] });
          }
          continue;
        }

        const rel = [...folder.path, item.name];
        const ext = getExt(item.name);

        if (AUDIO_EXTS.has(ext)) {
          audio.push({
            file: item,
            folderPath,
            relativePath: rel,
            size: parseInt(item.size ?? '0', 10) || 0,
            lastModified: item.modifiedTime ? Date.parse(item.modifiedTime) || 0 : 0,
          });
        } else if (LYRICS_EXTS.has(ext)) {
          lyrics.push({
            fileName: item.name,
            folderPath,
            relativePath: rel,
            ext: ext as 'elrc' | 'lrc' | 'srt',
            filePointer: { kind: 'drive', sourceId, driveId: item.id },
          });
        } else if (isCoverFile(item.name)) {
          covers.push({
            fileName: item.name,
            folderPath,
            relativePath: rel,
            filePointer: { kind: 'drive', sourceId, driveId: item.id },
          });
        }
      }

      onProgress?.({
        phase: 'listing',
        scanned: audio.length,
        total: audio.length,
        currentFile: folder.path[folder.path.length - 1] || 'Google Drive',
      });

      pageToken = data.nextPageToken;
    } while (pageToken);
  }

  return { audio, lyrics, covers };
}

/**
 * Scan a Google Drive folder recursively (Plan §4):
 * - Uses small HTTP Range requests (6 concurrent) to read MP4/MP3 tags without downloading full files.
 * - Reuses `db.scanCache` so rescans skip unchanged files.
 * - Optional `fastFilenameMode`: reads full tags of the first track per subfolder, then uses filename numbers
 *   & shared album metadata for remaining tracks if the user wants ultra-fast Drive scanning on 1,000+ files.
 */
export async function scanDriveFolder(
  folderId: string,
  folderName?: string,
  options?: {
    existingSourceId?: string;
    fastFilenameMode?: boolean;
    onProgress?: (p: ScanProgress) => void;
    signal?: AbortSignal;
  }
): Promise<ScanReviewResult> {
  const meta = folderName
    ? { id: folderId, name: folderName }
    : await getDriveFolderMetadata(folderId, options?.signal);

  const sourceId =
    options?.existingSourceId ?? `src-drv-${hashAlbumKey(`drive::${meta.id}`).slice(3)}`;

  const { audio, lyrics, covers } = await listDriveFilesRecursive(
    meta.id,
    sourceId,
    options?.onProgress,
    options?.signal
  );

  const existingCache = await db.scanCache.where('sourceId').equals(sourceId).toArray();
  const cacheMap = new Map<string, ScanCacheEntry>();
  for (const e of existingCache) cacheMap.set(e.key, e);

  const scannedAudio: ScannedAudioFile[] = [];
  const unreadableFiles: UnreadableFileItem[] = [];
  const cacheEntriesToWrite: ScanCacheEntry[] = [];
  let cacheHits = 0;

  // Group by folder so fastFilenameMode can sample the first track per folder if enabled
  const folderSampleTags = new Map<string, ParsedAudioTags>();
  if (options?.fastFilenameMode) {
    const firstByFolder = new Map<string, DiscoveredDriveAudio>();
    for (const item of audio) {
      if (!firstByFolder.has(item.folderPath)) {
        firstByFolder.set(item.folderPath, item);
      }
    }
    for (const [fPath, firstItem] of firstByFolder.entries()) {
      if (options?.signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
      try {
        const reader = createDriveRangeReader(firstItem.file.id, firstItem.size, options?.signal);
        const res = await readAudioTags(reader, firstItem.file.name, { readCover: false });
        folderSampleTags.set(fPath, res.tags);
      } catch {
        // ignore sample error; will fall back to per-file handling
      }
    }
  }

  let completed = 0;
  let cursor = 0;
  const total = audio.length;
  const CONCURRENCY = 6;

  const runner = async () => {
    while (cursor < total) {
      if (options?.signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
      const idx = cursor++;
      const item = audio[idx];
      const cacheKey = `${sourceId}:${item.file.id}`;
      const cached = cacheMap.get(cacheKey);
      let tags: ParsedAudioTags | null = null;

      if (cached && cached.size === item.size && cached.lastModified === item.lastModified) {
        tags = cached.tags;
        cacheHits++;
      } else if (options?.fastFilenameMode && folderSampleTags.has(item.folderPath)) {
        const sample = folderSampleTags.get(item.folderPath)!;
        const inferredNo = inferTrackNoFromFilename(item.file.name);
        // Estimate duration from file size (~64 kbps AAC/MP3 audiobook bitrate) until track plays
        const estDurationMs = item.size > 0 ? Math.max(10_000, Math.round((item.size * 8) / 64)) : 300_000;
        tags = {
          title: cleanTitleFromFilename(item.file.name) || item.file.name,
          artist: sample.artist,
          albumArtist: sample.albumArtist,
          album: sample.album,
          year: sample.year,
          genre: sample.genre,
          description: sample.description,
          trackNo: inferredNo ?? undefined,
          trackTotal: sample.trackTotal,
          durationMs: estDurationMs,
          hasEmbeddedCover: sample.hasEmbeddedCover,
        };
      } else {
        try {
          const reader = createDriveRangeReader(item.file.id, item.size, options?.signal);
          const res = await readAudioTags(reader, item.file.name, { readCover: false });
          tags = res.tags;
          cacheEntriesToWrite.push({
            key: cacheKey,
            sourceId,
            path: item.relativePath.join('/'),
            size: item.size,
            lastModified: item.lastModified,
            tags,
            updatedAt: Date.now(),
          });
        } catch (err) {
          if (err instanceof Error && err.message === 'DRIVE_AUTH_REQUIRED') {
            throw err;
          }
          unreadableFiles.push({
            fileName: item.file.name,
            folderPath: item.folderPath,
            reason: err instanceof Error ? err.message : 'Unable to read tags over Drive',
          });
        }
      }

      if (tags) {
        scannedAudio.push({
          id: cacheKey,
          fileName: item.file.name,
          folderPath: item.folderPath,
          relativePath: item.relativePath,
          size: item.size,
          lastModified: item.lastModified,
          filePointer: { kind: 'drive', sourceId, driveId: item.file.id },
          tags,
        });
      }

      completed++;
      if (completed % 2 === 0 || completed === total) {
        options?.onProgress?.({
          phase: 'reading-tags',
          scanned: completed,
          total,
          currentFile: item.file.name,
        });
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(1, total)) }, () => runner())
  );

  options?.onProgress?.({ phase: 'grouping', scanned: total, total });
  const books = groupAudioFilesIntoBooks(scannedAudio, covers);
  const pairing = pairLyricsToBookDrafts(books, lyrics);

  return {
    sourceId,
    sourceKind: 'google-drive',
    sourceName: meta.name,
    driveFolderId: meta.id,
    books,
    unmatchedLyrics: pairing.unmatchedLyrics,
    unreadableFiles,
    totalAudioFiles: total,
    pairedLyricsCount: pairing.pairedCount,
    cacheHits,
    cacheEntriesToWrite,
  };
}

/**
 * Commit approved Google Drive books into IndexedDB.
 * Reads embedded cover ONCE per book via Range requests; never copies audio to device.
 */
export async function commitDriveScanToLibrary(
  review: ScanReviewResult,
  selectedBooks: GroupedBookDraft[],
  onProgress?: (p: ScanProgress) => void
): Promise<{ addedBooks: number; totalTracks: number }> {
  const now = Date.now();
  const totalTracks = selectedBooks.reduce((sum, b) => sum + b.tracks.length, 0);
  const totalBytes = selectedBooks.reduce(
    (sum, b) => sum + b.tracks.reduce((ts, t) => ts + t.size, 0),
    0
  );

  const sourceRecord: SourceRecord = {
    id: review.sourceId,
    kind: 'google-drive',
    name: review.sourceName,
    driveFolderId: review.driveFolderId,
    permissionState: 'granted',
    lastScanAt: now,
    fileCount: totalTracks,
    totalBytes,
  };
  await db.sources.put(sourceRecord);

  if (review.cacheEntriesToWrite.length > 0) {
    await db.scanCache.bulkPut(review.cacheEntriesToWrite);
  }

  for (let bi = 0; bi < selectedBooks.length; bi++) {
    const draft = selectedBooks[bi];
    onProgress?.({
      phase: 'saving',
      scanned: bi + 1,
      total: selectedBooks.length,
      currentFile: draft.title,
    });

    const existingBook = await db.books.get(draft.bookId);
    const mergedSourceIds = Array.from(
      new Set([...(existingBook?.sourceIds ?? []), review.sourceId])
    );
    const totalBookSize = draft.tracks.reduce((sum, t) => sum + t.size, 0);

    const bookRecord: Book = {
      id: draft.bookId,
      kind: 'tracks',
      title: draft.title,
      author: draft.author,
      albumArtist: draft.albumArtist,
      albumKey: draft.albumKey,
      year: draft.year,
      genre: draft.genre,
      description: draft.description,
      duration: draft.totalDurationMs,
      totalChapters: draft.tracks.length,
      totalWords: existingBook?.totalWords ?? 0,
      totalCues: existingBook?.totalCues ?? 0,
      trackTotal: draft.trackTotal,
      isPartial: draft.isPartial,
      missingTrackRanges: draft.missingTrackRanges,
      sourceType: 'google-drive',
      sourceIds: mergedSourceIds,
      sourceLabel: 'Google Drive',
      audioName: draft.tracks[0]?.fileName ?? draft.title,
      audioSize: totalBookSize,
      audioKey: existingBook?.audioKey ?? '',
      coverKey: existingBook?.coverKey,
      coverSeed: existingBook?.coverSeed,
      addedAt: existingBook?.addedAt ?? now,
      offsetMs: existingBook?.offsetMs ?? 0,
      driftSlope: existingBook?.driftSlope ?? 1,
      skipIntroSec: existingBook?.skipIntroSec ?? 0,
      skipOutroSec: existingBook?.skipOutroSec ?? 0,
      isFavorite: existingBook?.isFavorite,
      audioCodec:
        draft.tracks[0]?.tags.codec ||
        draft.tracks[0]?.fileName.split('.').pop()?.toUpperCase() ||
        'M4B',
      sampleRate: draft.tracks[0]?.tags.sampleRate,
    };

    const trackRefs: TrackRef[] = draft.tracks.map((t, idx) => ({
      id: `${draft.bookId}:${idx}`,
      bookId: draft.bookId,
      orderIndex: idx,
      trackNo: t.trackNo,
      title: t.title,
      fileName: t.fileName,
      durationMs: t.durationMs,
      startMs: t.startMs,
      size: t.size,
      lastModified: t.lastModified,
      file: t.filePointer,
      lyrics: t.lyricsPointer,
      lyricsStatus: t.lyricsPointer ? 'pending' : 'none',
      missing: false,
    }));

    const chapters: Chapter[] = trackRefs.map((tr) => ({
      index: tr.orderIndex,
      title: tr.title,
      startMs: tr.startMs,
      endMs: tr.startMs + tr.durationMs,
      trackNo: tr.trackNo,
      missing: tr.missing,
    }));

    await db.transaction('rw', [db.books, db.tracks, db.chapters], async () => {
      await db.books.put(bookRecord);
      await db.tracks.where('bookId').equals(draft.bookId).delete();
      await db.tracks.bulkPut(trackRefs);
      await db.chapters.put({ bookId: draft.bookId, chapters });
    });

    // Fetch cover art ONCE per book (Plan §5)
    const existingCover = await db.covers.get(draft.bookId);
    if (!existingCover) {
      let savedCover = false;
      if (draft.coverSource === 'embedded') {
        const coverTrack = draft.tracks[draft.coverTrackIndex] ?? draft.tracks[0];
        if (coverTrack && coverTrack.filePointer.kind === 'drive') {
          try {
            const reader = createDriveRangeReader(coverTrack.filePointer.driveId, coverTrack.size);
            const res = await readAudioTags(reader, coverTrack.fileName, { readCover: true });
            if (res.coverBlob) {
              await saveBookCoverFromBlob(draft.bookId, res.coverBlob, 'embedded');
              savedCover = true;
            }
          } catch {
            // fall through
          }
        }
      }
      if (!savedCover && draft.folderCover && draft.folderCover.filePointer.kind === 'drive') {
        try {
          const token = await ensureDriveAccessToken(false);
          if (token) {
            const res = await fetch(
              `${DRIVE_API}/${encodeURIComponent(draft.folderCover.filePointer.driveId)}?alt=media&supportsAllDrives=true`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            if (res.ok) {
              const blob = await res.blob();
              await saveBookCoverFromBlob(draft.bookId, blob, 'folder');
              savedCover = true;
            }
          }
        } catch {
          // fall through
        }
      }
      if (!savedCover) {
        await saveGeneratedBookCover(draft.bookId, draft.title, draft.author);
      }
    }
  }

  return { addedBooks: selectedBooks.length, totalTracks };
}

/**
 * Quiet background rescan for a Google Drive source when Drive is signed in.
 */
export async function rescanDriveSource(sourceId: string): Promise<{
  needsAuth?: boolean;
  newTracks: number;
  updatedBooks: number;
}> {
  const source = await db.sources.get(sourceId);
  if (!source || source.kind !== 'google-drive' || !source.driveFolderId) {
    return { newTracks: 0, updatedBooks: 0 };
  }
  if (!getDriveAuthSnapshot().connected) {
    return { needsAuth: true, newTracks: 0, updatedBooks: 0 };
  }
  try {
    await ensureDriveAccessToken(false);
  } catch {
    return { needsAuth: true, newTracks: 0, updatedBooks: 0 };
  }

  const allTracks = await db.tracks.toArray();
  const prevTracks = allTracks.filter((tr) => tr.file.sourceId === sourceId);
  const prevKeys = new Set(prevTracks.map((t) => `${t.bookId}::${t.trackNo}`));

  const review = await scanDriveFolder(source.driveFolderId, source.name, {
    existingSourceId: sourceId,
  });

  let newTracks = 0;
  for (const b of review.books) {
    for (const t of b.tracks) {
      if (!prevKeys.has(`${b.bookId}::${t.trackNo}`)) newTracks++;
    }
  }

  if (review.books.length > 0) {
    await commitDriveScanToLibrary(review, review.books);
  }
  await db.sources.update(sourceId, { lastScanAt: Date.now() });
  return { newTracks, updatedBooks: review.books.length };
}
