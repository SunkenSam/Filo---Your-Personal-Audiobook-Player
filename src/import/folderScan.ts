import { db } from '../storage/db';
import { saveBookCoverFromBlob, saveGeneratedBookCover } from '../storage/covers';
import { registerSessionFile, checkSourcePermission } from '../audio/trackSource';
import { createBlobReader, readAudioTags } from './mp4Tags';
import {
  groupAudioFilesIntoBooks,
  hashAlbumKey,
  type GroupedBookDraft,
  type ScannedAudioFile,
  type ScannedCoverFile,
  type ScannedLyricsFile,
} from './grouping';
import { pairLyricsToBookDrafts } from './lyricsPairing';
import type { ParseWorkerRequest, ParseWorkerResponse } from './parsers.worker';
import type {
  Book,
  Chapter,
  ParsedAudioTags,
  ScanCacheEntry,
  SourceRecord,
  TrackFilePointer,
  TrackRef,
} from '../types/models';

const AUDIO_EXTS = new Set(['m4b', 'm4a', 'mp3', 'mp4']);
const LYRICS_EXTS = new Set(['elrc', 'lrc', 'srt']);
const COVER_STEMS = new Set(['cover', 'folder', 'front', 'album', 'artwork']);
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);

export interface ScanProgress {
  phase: 'listing' | 'reading-tags' | 'grouping' | 'saving';
  scanned: number;
  total: number;
  currentFile?: string;
}

export interface UnreadableFileItem {
  fileName: string;
  folderPath: string;
  reason: string;
}

export interface ScanReviewResult {
  sourceId: string;
  sourceKind: 'device-folder' | 'google-drive' | 'file-batch';
  sourceName: string;
  dirHandle?: FileSystemDirectoryHandle;
  driveFolderId?: string;
  books: GroupedBookDraft[];
  unmatchedLyrics: ScannedLyricsFile[];
  unreadableFiles: UnreadableFileItem[];
  totalAudioFiles: number;
  pairedLyricsCount: number;
  cacheHits: number;
  cacheEntriesToWrite: ScanCacheEntry[];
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
 * Small worker pool (up to 4 workers) for fast local MP4/MP3 tag extraction without blocking UI.
 */
class TagWorkerPool {
  private workers: Worker[] = [];
  private busy = new Set<Worker>();
  private queue: Array<{
    req: ParseWorkerRequest;
    resolve: (res: ParseWorkerResponse) => void;
    reject: (err: Error) => void;
  }> = [];
  private idCounter = 0;

  constructor(size = 4) {
    const count = Math.max(1, Math.min(size, navigator.hardwareConcurrency || 4));
    for (let i = 0; i < count; i++) {
      try {
        const w = new Worker(new URL('./parsers.worker.ts', import.meta.url), {
          type: 'module',
        });
        this.workers.push(w);
      } catch {
        // Fallback handled in run()
      }
    }
  }

  public async readTags(file: Blob, fileName: string, readCover = false): Promise<{
    tags: ParsedAudioTags;
    coverBlob?: Blob;
  }> {
    if (this.workers.length === 0) {
      return readAudioTags(createBlobReader(file), fileName, { readCover });
    }

    const req: ParseWorkerRequest = {
      kind: 'read-tags',
      id: `tag-${++this.idCounter}`,
      file,
      fileName,
      readCover,
    };

    const res = await new Promise<ParseWorkerResponse>((resolve, reject) => {
      this.queue.push({ req, resolve, reject });
      this.drain();
    });

    if (!res.ok || !res.tags) {
      throw new Error(res.error || 'Failed to read audio tags');
    }
    return { tags: res.tags, coverBlob: res.coverBlob };
  }

  private drain() {
    if (this.queue.length === 0) return;
    const freeWorker = this.workers.find((w) => !this.busy.has(w));
    if (!freeWorker) return;

    const job = this.queue.shift()!;
    this.busy.add(freeWorker);

    const onMessage = (e: MessageEvent<ParseWorkerResponse>) => {
      if (e.data.id !== job.req.id) return;
      cleanup();
      this.busy.delete(freeWorker);
      job.resolve(e.data);
      this.drain();
    };
    const onError = (e: ErrorEvent) => {
      cleanup();
      this.busy.delete(freeWorker);
      job.reject(new Error(e.message || 'Tag worker error'));
      this.drain();
    };
    const cleanup = () => {
      freeWorker.removeEventListener('message', onMessage);
      freeWorker.removeEventListener('error', onError);
    };

    freeWorker.addEventListener('message', onMessage);
    freeWorker.addEventListener('error', onError);
    freeWorker.postMessage(job.req);
  }

  public terminate() {
    for (const w of this.workers) {
      w.terminate();
    }
    this.workers = [];
    this.busy.clear();
    this.queue = [];
  }
}

interface DiscoveredLocalAudio {
  file: File;
  fileName: string;
  folderPath: string;
  relativePath: string[];
  filePointer: TrackFilePointer;
}

async function walkDirectoryHandle(
  dir: FileSystemDirectoryHandle,
  prefix: string[],
  sourceId: string,
  audioOut: DiscoveredLocalAudio[],
  lyricsOut: ScannedLyricsFile[],
  coversOut: ScannedCoverFile[],
  onProgress?: (p: ScanProgress) => void,
  signal?: AbortSignal
): Promise<void> {
  const iter = (
    dir as unknown as {
      entries: () => AsyncIterableIterator<[string, FileSystemHandle]>;
    }
  ).entries();

  for await (const [name, handle] of iter) {
    if (signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
    if (name.startsWith('.')) continue;

    const rel = [...prefix, name];
    const folderPath = prefix.join('/');

    if (handle.kind === 'directory') {
      await walkDirectoryHandle(
        handle as FileSystemDirectoryHandle,
        rel,
        sourceId,
        audioOut,
        lyricsOut,
        coversOut,
        onProgress,
        signal
      );
    } else if (handle.kind === 'file') {
      const ext = getExt(name);
      if (AUDIO_EXTS.has(ext)) {
        const file = await (handle as FileSystemFileHandle).getFile();
        audioOut.push({
          file,
          fileName: name,
          folderPath,
          relativePath: rel,
          filePointer: { kind: 'device', sourceId, path: rel },
        });
        if (audioOut.length % 15 === 0) {
          onProgress?.({
            phase: 'listing',
            scanned: audioOut.length,
            total: audioOut.length,
            currentFile: name,
          });
        }
      } else if (LYRICS_EXTS.has(ext)) {
        lyricsOut.push({
          fileName: name,
          folderPath,
          relativePath: rel,
          ext: ext as 'elrc' | 'lrc' | 'srt',
          filePointer: { kind: 'device', sourceId, path: rel },
        });
      } else if (isCoverFile(name)) {
        coversOut.push({
          fileName: name,
          folderPath,
          relativePath: rel,
          filePointer: { kind: 'device', sourceId, path: rel },
        });
      }
    }
  }
}

async function scanDiscoveredAudio(params: {
  sourceId: string;
  sourceKind: 'device-folder' | 'file-batch';
  sourceName: string;
  dirHandle?: FileSystemDirectoryHandle;
  discoveredAudio: DiscoveredLocalAudio[];
  lyricsFiles: ScannedLyricsFile[];
  coverFiles: ScannedCoverFile[];
  onProgress?: (p: ScanProgress) => void;
  signal?: AbortSignal;
}): Promise<ScanReviewResult> {
  const {
    sourceId,
    sourceKind,
    sourceName,
    dirHandle,
    discoveredAudio,
    lyricsFiles,
    coverFiles,
    onProgress,
    signal,
  } = params;

  const existingCache = await db.scanCache
    .where('sourceId')
    .equals(sourceId)
    .toArray();
  const cacheMap = new Map<string, ScanCacheEntry>();
  for (const entry of existingCache) {
    cacheMap.set(entry.key, entry);
  }

  const pool = new TagWorkerPool(4);
  const scannedAudio: ScannedAudioFile[] = [];
  const unreadableFiles: UnreadableFileItem[] = [];
  const cacheEntriesToWrite: ScanCacheEntry[] = [];
  let cacheHits = 0;
  let completed = 0;
  const total = discoveredAudio.length;

  try {
    // Process in concurrent batches of 8 feeding the 4-worker pool
    const CONCURRENCY = 8;
    let cursor = 0;

    const workerLoop = async () => {
      while (cursor < total) {
        if (signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
        const idx = cursor++;
        const item = discoveredAudio[idx];
        const relKey = `${sourceId}:${item.relativePath.join('/')}`;
        const cached = cacheMap.get(relKey);

        let tags: ParsedAudioTags | null = null;

        if (
          cached &&
          cached.size === item.file.size &&
          cached.lastModified === item.file.lastModified
        ) {
          tags = cached.tags;
          cacheHits++;
        } else {
          try {
            const res = await pool.readTags(item.file, item.fileName, false);
            tags = res.tags;
            cacheEntriesToWrite.push({
              key: relKey,
              sourceId,
              path: item.relativePath.join('/'),
              size: item.file.size,
              lastModified: item.file.lastModified,
              tags,
              updatedAt: Date.now(),
            });
          } catch (err) {
            unreadableFiles.push({
              fileName: item.fileName,
              folderPath: item.folderPath,
              reason: err instanceof Error ? err.message : 'Unreadable audio file',
            });
          }
        }

        if (tags) {
          scannedAudio.push({
            id: relKey,
            fileName: item.fileName,
            folderPath: item.folderPath,
            relativePath: item.relativePath,
            size: item.file.size,
            lastModified: item.file.lastModified,
            filePointer: item.filePointer,
            tags,
          });
        }

        completed++;
        if (completed % 3 === 0 || completed === total) {
          onProgress?.({
            phase: 'reading-tags',
            scanned: completed,
            total,
            currentFile: item.fileName,
          });
        }
      }
    };

    const runners = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, total)) }, () =>
      workerLoop()
    );
    await Promise.all(runners);
  } finally {
    pool.terminate();
  }

  onProgress?.({ phase: 'grouping', scanned: total, total });
  const books = groupAudioFilesIntoBooks(scannedAudio, coverFiles);
  const pairing = pairLyricsToBookDrafts(books, lyricsFiles);

  return {
    sourceId,
    sourceKind,
    sourceName,
    dirHandle,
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
 * Scan a local folder chosen with showDirectoryPicker({ mode: 'read' }).
 * Never copies audio files into OPFS/IndexedDB (Plan §3).
 */
export async function scanDeviceDirectory(
  dirHandle: FileSystemDirectoryHandle,
  options?: {
    existingSourceId?: string;
    onProgress?: (p: ScanProgress) => void;
    signal?: AbortSignal;
  }
): Promise<ScanReviewResult> {
  const sourceId =
    options?.existingSourceId ??
    `src-dev-${hashAlbumKey(`device::${dirHandle.name}::${Date.now()}`).slice(3)}`;

  const discoveredAudio: DiscoveredLocalAudio[] = [];
  const lyricsFiles: ScannedLyricsFile[] = [];
  const coverFiles: ScannedCoverFile[] = [];

  options?.onProgress?.({ phase: 'listing', scanned: 0, total: 0, currentFile: dirHandle.name });

  await walkDirectoryHandle(
    dirHandle,
    [],
    sourceId,
    discoveredAudio,
    lyricsFiles,
    coverFiles,
    options?.onProgress,
    options?.signal
  );

  return scanDiscoveredAudio({
    sourceId,
    sourceKind: 'device-folder',
    sourceName: dirHandle.name,
    dirHandle,
    discoveredAudio,
    lyricsFiles,
    coverFiles,
    onProgress: options?.onProgress,
    signal: options?.signal,
  });
}

/**
 * Fallback scanner when showDirectoryPicker isn't available (uses <input webkitdirectory> or multi-file pick).
 * Keeps file references strictly in session memory — never copies audio into OPFS.
 */
export async function scanFileBatch(
  files: File[],
  folderName: string,
  options?: {
    onProgress?: (p: ScanProgress) => void;
    signal?: AbortSignal;
  }
): Promise<ScanReviewResult> {
  const sourceId = `src-batch-${Date.now().toString(36)}`;
  const discoveredAudio: DiscoveredLocalAudio[] = [];
  const lyricsFiles: ScannedLyricsFile[] = [];
  const coverFiles: ScannedCoverFile[] = [];

  for (const file of files) {
    const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const rel = rawRel.split('/').filter(Boolean);
    const name = rel[rel.length - 1] || file.name;
    if (name.startsWith('.')) continue;
    const folderPath = rel.slice(0, -1).join('/');
    const ext = getExt(name);

    registerSessionFile(sourceId, rawRel, file);

    if (AUDIO_EXTS.has(ext)) {
      discoveredAudio.push({
        file,
        fileName: name,
        folderPath,
        relativePath: rel,
        filePointer: { kind: 'file-ref', sourceId, name: rawRel },
      });
    } else if (LYRICS_EXTS.has(ext)) {
      lyricsFiles.push({
        fileName: name,
        folderPath,
        relativePath: rel,
        ext: ext as 'elrc' | 'lrc' | 'srt',
        filePointer: { kind: 'file-ref', sourceId, name: rawRel },
      });
    } else if (isCoverFile(name)) {
      coverFiles.push({
        fileName: name,
        folderPath,
        relativePath: rel,
        filePointer: { kind: 'file-ref', sourceId, name: rawRel },
      });
    }
  }

  return scanDiscoveredAudio({
    sourceId,
    sourceKind: 'file-batch',
    sourceName: folderName || 'Selected folder',
    discoveredAudio,
    lyricsFiles,
    coverFiles,
    onProgress: options?.onProgress,
    signal: options?.signal,
  });
}

async function resolveLocalFileForCover(
  pointer: TrackFilePointer,
  dirHandle?: FileSystemDirectoryHandle
): Promise<Blob | null> {
  if (pointer.kind === 'device' && dirHandle) {
    try {
      let dir = dirHandle;
      for (let i = 0; i < pointer.path.length - 1; i++) {
        dir = await dir.getDirectoryHandle(pointer.path[i]);
      }
      const fh = await dir.getFileHandle(pointer.path[pointer.path.length - 1]);
      return await fh.getFile();
    } catch {
      return null;
    }
  }
  if (pointer.kind === 'file-ref') {
    const { getSessionFile } = await import('../audio/trackSource');
    return getSessionFile(pointer.sourceId, pointer.name);
  }
  return null;
}

/**
 * Commit user-approved books from ScanReview into IndexedDB (SourceRecord, Book, TrackRef[], Chapter[], CoverRecord).
 * Preserves existing progress, bookmarks, and calibration when updating an existing book.
 */
export async function commitDeviceScanToLibrary(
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
    kind: review.sourceKind,
    name: review.sourceName,
    handle: review.dirHandle,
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
      sourceType: review.sourceKind === 'device-folder' ? 'device-folder' : 'local-copy',
      sourceIds: mergedSourceIds,
      sourceLabel: review.sourceKind === 'device-folder' ? 'Device' : 'Selected files',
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

    // Extract cover art ONCE per book (Plan §5)
    const existingCover = await db.covers.get(draft.bookId);
    if (!existingCover) {
      let savedCover = false;
      if (draft.coverSource === 'embedded') {
        const coverTrack = draft.tracks[draft.coverTrackIndex] ?? draft.tracks[0];
        if (coverTrack) {
          const blob = await resolveLocalFileForCover(coverTrack.filePointer, review.dirHandle);
          if (blob) {
            try {
              const res = await readAudioTags(createBlobReader(blob), coverTrack.fileName, {
                readCover: true,
              });
              if (res.coverBlob) {
                await saveBookCoverFromBlob(draft.bookId, res.coverBlob, 'embedded');
                savedCover = true;
              }
            } catch {
              // fall through to folder / generated cover
            }
          }
        }
      }
      if (!savedCover && draft.folderCover) {
        const blob = await resolveLocalFileForCover(draft.folderCover.filePointer, review.dirHandle);
        if (blob) {
          await saveBookCoverFromBlob(draft.bookId, blob, 'folder');
          savedCover = true;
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
 * Quiet background rescan for a saved device folder on app launch (Plan §3).
 * Never deletes missing tracks (marks missing: true) and preserves listening progress.
 */
export async function rescanDeviceSource(sourceId: string): Promise<{
  needsPermission?: boolean;
  newTracks: number;
  missingTracks: number;
  updatedBooks: number;
}> {
  const source = await db.sources.get(sourceId);
  if (!source || source.kind !== 'device-folder' || !source.handle) {
    return { newTracks: 0, missingTracks: 0, updatedBooks: 0 };
  }

  const perm = await checkSourcePermission(source);
  if (perm !== 'granted') {
    await db.sources.update(sourceId, { permissionState: perm });
    return { needsPermission: true, newTracks: 0, missingTracks: 0, updatedBooks: 0 };
  }

  const review = await scanDeviceDirectory(source.handle, { existingSourceId: sourceId });

  if (review.cacheEntriesToWrite.length > 0) {
    await db.scanCache.bulkPut(review.cacheEntriesToWrite);
  }

  const allTracks = await db.tracks.toArray();
  const existingTracks = allTracks.filter((tr) => tr.file.sourceId === sourceId);
  const prevByBookTrack = new Map<string, TrackRef>();
  for (const tr of existingTracks) {
    prevByBookTrack.set(`${tr.bookId}::${tr.trackNo}`, tr);
  }

  let newTracks = 0;
  let missingTracks = 0;
  const seenKeys = new Set<string>();

  for (const draft of review.books) {
    for (const t of draft.tracks) {
      const k = `${draft.bookId}::${t.trackNo}`;
      seenKeys.add(k);
      if (!prevByBookTrack.has(k)) {
        newTracks++;
      }
    }
  }

  // Commit discovered updates (preserves progress & bookmarks)
  if (review.books.length > 0) {
    await commitDeviceScanToLibrary(review, review.books);
  }

  // Re-attach any previously existing tracks that are now missing on disk (marked missing: true)
  const missingByBook = new Map<string, TrackRef[]>();
  for (const [k, prev] of prevByBookTrack.entries()) {
    if (!seenKeys.has(k)) {
      missingTracks++;
      const list = missingByBook.get(prev.bookId) ?? [];
      list.push({ ...prev, missing: true });
      missingByBook.set(prev.bookId, list);
    }
  }

  for (const [bookId, missingList] of missingByBook.entries()) {
    const currentTracks = await db.tracks.where('bookId').equals(bookId).sortBy('orderIndex');
    const merged = [...currentTracks, ...missingList].sort((a, b) => a.trackNo - b.trackNo);
    let runningStart = 0;
    const reindexed: TrackRef[] = merged.map((tr, idx) => {
      const next: TrackRef = {
        ...tr,
        id: `${bookId}:${idx}`,
        orderIndex: idx,
        startMs: runningStart,
      };
      runningStart += tr.durationMs;
      return next;
    });
    const chapters: Chapter[] = reindexed.map((tr) => ({
      index: tr.orderIndex,
      title: tr.title,
      startMs: tr.startMs,
      endMs: tr.startMs + tr.durationMs,
      trackNo: tr.trackNo,
      missing: tr.missing,
    }));
    await db.transaction('rw', [db.tracks, db.chapters, db.books], async () => {
      await db.tracks.where('bookId').equals(bookId).delete();
      await db.tracks.bulkPut(reindexed);
      await db.chapters.put({ bookId, chapters });
      await db.books.update(bookId, { duration: runningStart, totalChapters: reindexed.length });
    });
  }

  await db.sources.update(sourceId, { lastScanAt: Date.now(), permissionState: 'granted' });
  return { newTracks, missingTracks, updatedBooks: review.books.length };
}
