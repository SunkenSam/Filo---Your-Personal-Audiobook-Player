import Dexie, { type Table } from 'dexie';
import type {
  Book,
  BookChaptersRecord,
  Bookmark,
  CharacterNote,
  CoverRecord,
  ListeningSession,
  NameCorrection,
  Progress,
  ReaderSettings,
  ScanCacheEntry,
  SourceRecord,
  TrackRef,
  TranscriptChunk,
} from '../types/models';

export interface StoredBlob {
  key: string;
  blob: Blob;
  size: number;
  mimeType: string;
  createdAt: number;
}

export interface KeyValueRecord {
  key: string;
  value: unknown;
}

class FolioDatabase extends Dexie {
  books!: Table<Book, string>;
  chapters!: Table<BookChaptersRecord, string>;
  chunks!: Table<TranscriptChunk, string>;
  progress!: Table<Progress, string>;
  bookmarks!: Table<Bookmark, string>;
  nameCorrections!: Table<NameCorrection, string>;
  characterNotes!: Table<CharacterNote, string>;
  listeningSessions!: Table<ListeningSession, number>;
  kv!: Table<KeyValueRecord, string>;
  blobs!: Table<StoredBlob, string>;
  // Folio v2 tables
  sources!: Table<SourceRecord, string>;
  tracks!: Table<TrackRef, string>;
  covers!: Table<CoverRecord, string>;
  scanCache!: Table<ScanCacheEntry, string>;

  constructor() {
    super('folio-audiobook-reader');
    this.version(1).stores({
      books: 'id, title, author, addedAt, queueOrder',
      chapters: 'bookId',
      chunks: 'id, bookId, chapterIndex, [bookId+chapterIndex]',
      progress: 'bookId, updatedAt',
      bookmarks: 'id, bookId, startMs, createdAt',
      nameCorrections: 'id, bookId',
      characterNotes: 'id, bookId, name',
      listeningSessions: '++id, bookId, dateKey, [bookId+dateKey]',
      kv: 'key',
      blobs: 'key',
    });

    this.version(2)
      .stores({
        books: 'id, kind, albumKey, title, author, addedAt, queueOrder',
        chapters: 'bookId',
        chunks: 'id, bookId, chapterIndex, [bookId+chapterIndex]',
        progress: 'bookId, updatedAt',
        bookmarks: 'id, bookId, startMs, createdAt',
        nameCorrections: 'id, bookId',
        characterNotes: 'id, bookId, name',
        listeningSessions: '++id, bookId, dateKey, [bookId+dateKey]',
        kv: 'key',
        blobs: 'key',
        sources: 'id, kind, lastScanAt',
        tracks: 'id, bookId, [bookId+orderIndex], [bookId+trackNo]',
        covers: 'bookId',
        scanCache: 'key, sourceId',
      })
      .upgrade((tx) => {
        return tx
          .table('books')
          .toCollection()
          .modify((book: Book) => {
            if (!book.kind) book.kind = 'single';
            if (!book.sourceType) book.sourceType = 'local-copy';
          });
      });
  }
}

export const db = new FolioDatabase();

export const DEFAULT_SETTINGS: ReaderSettings = {
  theme: 'cover-tint',
  dynamicColorEnabled: true,
  contrastLevel: 'standard',
  highContrast: false,
  readingMode: 'lyrics',
  libraryViewMode: 'grid',
  displayCleanChapterTitles: true,
  autoRescanOnStart: true,
  driveClientId: '',
  lyricsFontSize: 44,
  lyricsRegroupSentences: false,
  lyricsWordPop: false,
  lyricsWordGlow: false,
  bookFontFamily: 'system',
  bookFontSize: 19,
  bookLineHeight: 1.72,
  bookColumnWidth: 66,
  bookTwoColumn: false,
  bookHighlightUnit: 'line',
  bookTrailMode: 'sentence-start',
  bookScrollMode: 'follow',
  bookAutoResumeIdle: true,
  bookFocusRuler: false,
  skipBackSec: 15,
  skipForwardSec: 30,
  smartRewindEnabled: true,
  smartRewindMaxSec: 15,
  snapChapterToSentence: false,
  pauseAtChapterEnd: false,
  showSpeedAdjustedTime: true,
  timelineScale: 'chapter',
  keepScreenOn: true,
  boostDb: 0,
  silenceSkipEnabled: false,
  silenceSkipThresholdMs: 1400,
  headsetButtonsMode: 'skip',
  dimDuringSleep: true,
  pauseFadeLastWord: false,
  spoilerGuard: true,
};

export async function loadSavedSettings(): Promise<ReaderSettings> {
  try {
    const rec = await db.kv.get('settings');
    if (rec && typeof rec.value === 'object' && rec.value !== null) {
      return { ...DEFAULT_SETTINGS, ...(rec.value as Partial<ReaderSettings>) };
    }
  } catch {
    // fallback to defaults
  }
  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(settings: ReaderSettings): Promise<void> {
  await db.kv.put({ key: 'settings', value: settings });
}

export async function deleteBookData(bookId: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.books,
      db.chapters,
      db.chunks,
      db.progress,
      db.bookmarks,
      db.nameCorrections,
      db.characterNotes,
      db.listeningSessions,
      db.tracks,
      db.covers,
    ],
    async () => {
      await db.books.delete(bookId);
      await db.chapters.delete(bookId);
      await db.chunks.where('bookId').equals(bookId).delete();
      await db.progress.delete(bookId);
      await db.bookmarks.where('bookId').equals(bookId).delete();
      await db.nameCorrections.where('bookId').equals(bookId).delete();
      await db.characterNotes.where('bookId').equals(bookId).delete();
      await db.listeningSessions.where('bookId').equals(bookId).delete();
      await db.tracks.where('bookId').equals(bookId).delete();
      await db.covers.delete(bookId);
    }
  );
}
