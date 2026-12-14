import { db } from '../storage/db';
import { ensureDriveAccessToken, getDriveAuthSnapshot } from '../drive/auth';
import { buildSingleTrackChunk } from '../import/parsers';
import { checkLyricsDurationMatch } from '../import/lyricsPairing';
import { wordIndex } from '../sync/wordIndex';
import type { SourceRecord, TrackFilePointer, TrackRef } from '../types/models';

/**
 * In-memory file registry for multi-file fallback picks (when showDirectoryPicker isn't used).
 * Nothing is copied to OPFS; files live only for the current session.
 */
const sessionFileRegistry = new Map<string, File>();

export function registerSessionFile(sourceId: string, name: string, file: File): void {
  sessionFileRegistry.set(`${sourceId}::${name}`, file);
}

export function getSessionFile(sourceId: string, name: string): File | null {
  return sessionFileRegistry.get(`${sourceId}::${name}`) ?? null;
}

type PermissionHandle = FileSystemDirectoryHandle & {
  queryPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
};

export async function checkSourcePermission(source: SourceRecord): Promise<'granted' | 'prompt' | 'denied'> {
  if (source.kind === 'google-drive') {
    const auth = getDriveAuthSnapshot();
    return auth.connected ? 'granted' : 'prompt';
  }
  if (source.kind === 'file-batch') {
    return 'granted';
  }
  const handle = source.handle as PermissionHandle | undefined;
  if (!handle) return 'denied';
  try {
    if (typeof handle.queryPermission === 'function') {
      const st = await handle.queryPermission({ mode: 'read' });
      return st === 'granted' ? 'granted' : st === 'denied' ? 'denied' : 'prompt';
    }
    return 'granted';
  } catch {
    return 'prompt';
  }
}

export async function requestSourcePermission(source: SourceRecord): Promise<boolean> {
  if (source.kind !== 'device-folder') return true;
  const handle = source.handle as PermissionHandle | undefined;
  if (!handle) return false;
  try {
    if (typeof handle.requestPermission === 'function') {
      const st = await handle.requestPermission({ mode: 'read' });
      const mapped = st === 'granted' ? 'granted' : st === 'denied' ? 'denied' : 'prompt';
      await db.sources.update(source.id, { permissionState: mapped });
      return st === 'granted';
    }
    return true;
  } catch {
    return false;
  }
}

async function resolveDeviceFile(sourceId: string, path: string[]): Promise<File> {
  const source = await db.sources.get(sourceId);
  if (!source?.handle) {
    throw new Error('Folder reference not found. Reconnect the folder in Library.');
  }
  const perm = await checkSourcePermission(source);
  if (perm !== 'granted') {
    await db.sources.update(sourceId, { permissionState: perm });
    throw new Error('FOLDER_PERMISSION_REQUIRED');
  }

  let dir = source.handle;
  for (let i = 0; i < path.length - 1; i++) {
    dir = await dir.getDirectoryHandle(path[i]);
  }
  const fileName = path[path.length - 1];
  const fh = await dir.getFileHandle(fileName);
  return fh.getFile();
}

/**
 * Deduplicate simultaneous in-flight Google Drive downloads for the same driveId
 * so rapid seeks or concurrent preload calls never fetch the same audio file twice.
 */
const inflightDriveBlobs = new Map<string, Promise<Blob>>();

/**
 * Fetch audio/lyrics directly from Google Drive API (Google Drive -> Browser).
 * Audio bytes NEVER pass through Cloudflare Workers or Pages Functions.
 * Features:
 * - Transparent short-lived token refresh via `/api/auth/token` (and single forced refresh retry on 401)
 * - Exponential backoff on HTTP 429 / 5xx rate limits
 * - In-flight request deduplication
 */
async function fetchDriveBlob(driveId: string, signal?: AbortSignal): Promise<Blob> {
  // Reuse an already-running download for the same file when no independent abort is triggered
  const existing = inflightDriveBlobs.get(driveId);
  if (existing && !signal?.aborted) {
    return existing;
  }

  const runFetch = async (): Promise<Blob> => {
    let token = await ensureDriveAccessToken(false);
    let refreshedOnce = false;
    let attempt = 0;

    while (attempt < 4) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveId)}?alt=media&supportsAllDrives=true`,
        {
          headers: { Authorization: `Bearer ${token}` },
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
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10_000)
            : 450 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      if (!res.ok) {
        throw new Error(`Google Drive fetch failed (${res.status})`);
      }

      return res.blob();
    }

    throw new Error('Google Drive rate limit reached. Try again in a moment.');
  };

  const promise = runFetch().finally(() => {
    if (inflightDriveBlobs.get(driveId) === promise) {
      inflightDriveBlobs.delete(driveId);
    }
  });

  inflightDriveBlobs.set(driveId, promise);
  return promise;
}

/**
 * Resolve any TrackFilePointer into a Blob/File without copying into app storage.
 */
export async function resolvePointerToBlob(
  pointer: TrackFilePointer,
  signal?: AbortSignal
): Promise<Blob> {
  if (pointer.kind === 'device') {
    return resolveDeviceFile(pointer.sourceId, pointer.path);
  }
  if (pointer.kind === 'drive') {
    return fetchDriveBlob(pointer.driveId, signal);
  }
  const file = getSessionFile(pointer.sourceId, pointer.name);
  if (!file) {
    throw new Error('File handle expired after reload. Re-scan folder to keep persistent access.');
  }
  return file;
}

/**
 * Resolve a track audio pointer into an Object URL (never copies to OPFS).
 * Caller MUST call URL.revokeObjectURL(url) when leaving the track!
 */
export async function resolveTrackAudioUrl(
  track: TrackRef,
  signal?: AbortSignal
): Promise<string> {
  const blob = await resolvePointerToBlob(track.file, signal);
  return URL.createObjectURL(blob);
}

/**
 * Lazily load and parse a single track's paired lyrics (.elrc/.lrc/.srt) into db.chunks.
 */
const inflightLyrics = new Map<string, Promise<boolean>>();

export async function ensureTrackLyricsLoaded(track: TrackRef): Promise<boolean> {
  if (!track.lyrics) return false;
  const chunkKey = `${track.bookId}:${track.orderIndex}`;

  const existing = await db.chunks.get(chunkKey);
  if (existing && existing.wordCount > 0) {
    if (track.lyricsStatus !== 'ready') {
      await db.tracks.update(track.id, { lyricsStatus: 'ready' });
    }
    return true;
  }

  const running = inflightLyrics.get(chunkKey);
  if (running) return running;

  const task = (async () => {
    try {
      const blob = await resolvePointerToBlob(track.lyrics!);
      const rawText = await blob.text();
      const name =
        track.lyrics!.kind === 'device'
          ? track.lyrics!.path[track.lyrics!.path.length - 1]
          : track.lyrics!.kind === 'file-ref'
          ? track.lyrics!.name
          : 'track.elrc';
      const lower = name.toLowerCase();
      const ext: 'elrc' | 'lrc' | 'srt' = lower.endsWith('.srt')
        ? 'srt'
        : lower.endsWith('.lrc')
        ? 'lrc'
        : 'elrc';

      const built = buildSingleTrackChunk({
        bookId: track.bookId,
        chapterIndex: track.orderIndex,
        trackStartMs: track.startMs,
        trackDurationMs: track.durationMs,
        rawText,
        ext,
      });

      const warning = checkLyricsDurationMatch(built.lastLocalWordStartMs, track.durationMs);

      await db.chunks.put(built.chunk);
      await db.tracks.update(track.id, {
        lyricsStatus: 'ready',
        lyricsWarning: warning,
      });
      await wordIndex.reloadChunk(track.orderIndex);
      return true;
    } catch {
      await db.tracks.update(track.id, { lyricsStatus: 'error' }).catch(() => {});
      return false;
    } finally {
      inflightLyrics.delete(chunkKey);
    }
  })();

  inflightLyrics.set(chunkKey, task);
  return task;
}

// Background idle lyrics queue: parses remaining tracks gently without blocking playback
let bgQueueAbort: AbortController | null = null;

export function stopBackgroundLyricsQueue(): void {
  if (bgQueueAbort) {
    bgQueueAbort.abort();
    bgQueueAbort = null;
  }
}

export function startBackgroundLyricsQueue(tracks: TrackRef[], startAroundIndex: number): void {
  stopBackgroundLyricsQueue();
  const pending = tracks.filter((t) => t.lyrics && t.lyricsStatus !== 'ready');
  if (pending.length === 0) return;

  // Sort by proximity to current track so nearby chapters are ready first
  pending.sort(
    (a, b) =>
      Math.abs(a.orderIndex - startAroundIndex) - Math.abs(b.orderIndex - startAroundIndex)
  );

  const controller = new AbortController();
  bgQueueAbort = controller;

  const processNext = (idx: number) => {
    if (controller.signal.aborted || idx >= pending.length) return;
    // Limit background eager pre-parsing to 12 nearby tracks for Drive to avoid unnecessary quota burn;
    // device folders can parse further when idle.
    const item = pending[idx];
    if (item.lyrics?.kind === 'drive' && idx >= 12) return;

    const run = async () => {
      if (controller.signal.aborted) return;
      await ensureTrackLyricsLoaded(item);
      if (!controller.signal.aborted) {
        const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
          .requestIdleCallback;
        if (typeof ric === 'function') {
          ric(() => processNext(idx + 1), { timeout: 2500 });
        } else {
          window.setTimeout(() => processNext(idx + 1), 350);
        }
      }
    };
    void run();
  };

  window.setTimeout(() => processNext(0), 1200);
}
