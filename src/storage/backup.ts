import { db, saveSettings } from './db';
import { formatTimecode } from '../utils/format';
import type {
  Bookmark,
  CharacterNote,
  ListeningSession,
  NameCorrection,
  Progress,
  ReaderSettings,
  SourceRecord,
  TrackRef,
} from '../types/models';

export interface SerializableSourceBackup {
  id: string;
  kind: SourceRecord['kind'];
  name: string;
  driveFolderId?: string;
  lastScanAt: number;
  permissionState: SourceRecord['permissionState'];
  fileCount?: number;
  totalBytes?: number;
}

export interface FolioBackupPayload {
  version: '1.0' | '2.0';
  exportedAt: string;
  settings: ReaderSettings | null;
  progress: Progress[];
  bookmarks: Bookmark[];
  nameCorrections: NameCorrection[];
  characterNotes: CharacterNote[];
  listeningSessions: ListeningSession[];
  sources?: SerializableSourceBackup[];
  tracks?: TrackRef[];
  bookOffsets: Array<{
    bookId: string;
    title: string;
    offsetMs: number;
    driftSlope?: number;
    skipIntroSec?: number;
    skipOutroSec?: number;
  }>;
}

/**
 * Export full Folio metadata backup (Plan §9):
 * includes progress, bookmarks, notes, settings, sources metadata (without non-serializable folder handles),
 * track references, and per-book calibration/skip margins. Never includes audio blobs.
 */
export async function exportBackupJson(): Promise<string> {
  const [
    books,
    progress,
    bookmarks,
    nameCorrections,
    characterNotes,
    listeningSessions,
    sources,
    tracks,
    settingsRec,
  ] = await Promise.all([
    db.books.toArray(),
    db.progress.toArray(),
    db.bookmarks.toArray(),
    db.nameCorrections.toArray(),
    db.characterNotes.toArray(),
    db.listeningSessions.toArray(),
    db.sources.toArray(),
    db.tracks.toArray(),
    db.kv.get('settings'),
  ]);

  const serializableSources: SerializableSourceBackup[] = sources.map((s) => ({
    id: s.id,
    kind: s.kind,
    name: s.name,
    driveFolderId: s.driveFolderId,
    lastScanAt: s.lastScanAt,
    permissionState: s.permissionState,
    fileCount: s.fileCount,
    totalBytes: s.totalBytes,
  }));

  const payload: FolioBackupPayload = {
    version: '2.0',
    exportedAt: new Date().toISOString(),
    settings: (settingsRec?.value as ReaderSettings) ?? null,
    progress,
    bookmarks,
    nameCorrections,
    characterNotes,
    listeningSessions,
    sources: serializableSources,
    tracks,
    bookOffsets: books.map((b) => ({
      bookId: b.id,
      title: b.title,
      offsetMs: b.offsetMs,
      driftSlope: b.driftSlope,
      skipIntroSec: b.skipIntroSec,
      skipOutroSec: b.skipOutroSec,
    })),
  };

  return JSON.stringify(payload, null, 2);
}

export async function importBackupJson(jsonText: string): Promise<{
  progressCount: number;
  bookmarkCount: number;
  notesCount: number;
  sourcesCount: number;
}> {
  const parsed = JSON.parse(jsonText) as Partial<FolioBackupPayload>;
  if (!parsed || typeof parsed !== 'object' || !parsed.version) {
    throw new Error('Invalid Folio backup file.');
  }

  let progressCount = 0;
  let bookmarkCount = 0;
  let notesCount = 0;
  let sourcesCount = 0;

  await db.transaction(
    'rw',
    [
      db.progress,
      db.bookmarks,
      db.nameCorrections,
      db.characterNotes,
      db.listeningSessions,
      db.books,
      db.sources,
      db.tracks,
      db.kv,
    ],
    async () => {
      if (Array.isArray(parsed.progress) && parsed.progress.length > 0) {
        await db.progress.bulkPut(parsed.progress);
        progressCount = parsed.progress.length;
      }
      if (Array.isArray(parsed.bookmarks) && parsed.bookmarks.length > 0) {
        await db.bookmarks.bulkPut(parsed.bookmarks);
        bookmarkCount = parsed.bookmarks.length;
      }
      if (Array.isArray(parsed.nameCorrections) && parsed.nameCorrections.length > 0) {
        await db.nameCorrections.bulkPut(parsed.nameCorrections);
      }
      if (Array.isArray(parsed.characterNotes) && parsed.characterNotes.length > 0) {
        await db.characterNotes.bulkPut(parsed.characterNotes);
        notesCount = parsed.characterNotes.length;
      }
      if (Array.isArray(parsed.listeningSessions) && parsed.listeningSessions.length > 0) {
        await db.listeningSessions.bulkPut(parsed.listeningSessions);
      }
      if (Array.isArray(parsed.sources) && parsed.sources.length > 0) {
        for (const src of parsed.sources) {
          const existing = await db.sources.get(src.id);
          await db.sources.put({
            id: src.id,
            kind: src.kind,
            name: src.name,
            driveFolderId: src.driveFolderId,
            lastScanAt: src.lastScanAt,
            permissionState: existing?.handle ? existing.permissionState : src.permissionState || 'prompt',
            fileCount: src.fileCount,
            totalBytes: src.totalBytes,
            handle: existing?.handle,
          });
          sourcesCount++;
        }
      }
      if (Array.isArray(parsed.tracks) && parsed.tracks.length > 0) {
        await db.tracks.bulkPut(parsed.tracks);
      }
      if (Array.isArray(parsed.bookOffsets)) {
        for (const off of parsed.bookOffsets) {
          const existing = await db.books.get(off.bookId);
          if (existing) {
            await db.books.update(off.bookId, {
              offsetMs: off.offsetMs,
              driftSlope: off.driftSlope,
              skipIntroSec: off.skipIntroSec ?? existing.skipIntroSec,
              skipOutroSec: off.skipOutroSec ?? existing.skipOutroSec,
            });
          }
        }
      }
    }
  );

  if (parsed.settings) {
    await saveSettings(parsed.settings);
  }

  return { progressCount, bookmarkCount, notesCount, sourcesCount };
}

export function exportBookmarksToMarkdown(bookTitle: string, bookmarks: Bookmark[]): string {
  const lines = [`# ${bookTitle} — Bookmarks & Highlights`, ''];
  const sorted = [...bookmarks].sort((a, b) => a.startMs - b.startMs);
  for (const bm of sorted) {
    const time = formatTimecode(bm.startMs, true);
    const colourTag = bm.colour && bm.colour !== 'none' ? ` (${bm.colour})` : '';
    lines.push(`## ${time}${colourTag}`);
    if (bm.quote) {
      lines.push(`> ${bm.quote}`);
    }
    if (bm.note) {
      lines.push('');
      lines.push(bm.note);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function exportBookmarksToCsv(bookmarks: Bookmark[]): string {
  const escape = (val: string) => `"${val.replace(/"/g, '""')}"`;
  const rows = [['Time', 'StartMs', 'Colour', 'Quote', 'Note', 'CreatedAt'].join(',')];
  const sorted = [...bookmarks].sort((a, b) => a.startMs - b.startMs);
  for (const bm of sorted) {
    rows.push(
      [
        escape(formatTimecode(bm.startMs, true)),
        String(bm.startMs),
        escape(bm.colour ?? 'none'),
        escape(bm.quote ?? ''),
        escape(bm.note ?? ''),
        escape(new Date(bm.createdAt).toISOString()),
      ].join(',')
    );
  }
  return rows.join('\n');
}

export function triggerDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
