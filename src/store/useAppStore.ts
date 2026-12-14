import { create } from 'zustand';
import { db, DEFAULT_SETTINGS, deleteBookData, loadSavedSettings, saveSettings } from '../storage/db';
import { deleteStoredFile } from '../storage/opfs';
import {
  getBookCoverFullUrl,
  getBookCoverThumbUrl,
  revokeBookCoverUrls,
} from '../storage/covers';
import { audioEngine, type UndoSeekState } from '../audio/AudioEngine';
import { requestSourcePermission, checkSourcePermission } from '../audio/trackSource';
import { syncClock, type LoopRange } from '../sync/SyncClock';
import { wordIndex } from '../sync/wordIndex';
import { ensureDemoBookSeeded } from '../import/sampleBook';
import { rescanDeviceSource } from '../import/folderScan';
import { rescanDriveSource } from '../drive/driveScan';
import { clearDriveAuthNotice, initDriveAuth, subscribeDriveAuth } from '../drive/auth';
import type {
  Book,
  Bookmark,
  Chapter,
  CharacterNote,
  ListeningSession,
  NameCorrection,
  Progress,
  ReaderSettings,
  SourceRecord,
  TrackRef,
} from '../types/models';

export type ActiveScreen = 'home' | 'library' | 'search' | 'detail' | 'player' | 'settings';
export type RightPanelTab = 'chapters' | 'bookmarks' | 'search';
export type OpenSheet =
  | null
  | 'speed'
  | 'sleep'
  | 'settings'
  | 'audio'
  | 'import'
  | 'panel-sheet'
  | 'quote-card';

export interface PermissionBannerState {
  kind: 'device-folder' | 'google-drive';
  sourceId?: string;
  sourceName?: string;
  message: string;
}

interface AppState {
  initialized: boolean;
  screen: ActiveScreen;
  previousBrowseScreen: 'home' | 'library' | 'search';
  detailBookId: string | null;

  books: Book[];
  sources: SourceRecord[];
  progressMap: Record<string, Progress>;
  coverUrls: Record<string, string>; // 512px WebP thumbs for library
  coverFullUrls: Record<string, string>; // 1024px WebP for player & book detail
  listeningSessions: ListeningSession[];

  // Active book state
  activeBookId: string | null;
  activeBook: Book | null;
  activeChapters: Chapter[];
  activeTracks: TrackRef[];
  activeChapterIndex: number;
  activeBookmarks: Bookmark[];
  activeCorrections: NameCorrection[];
  activeCharacterNotes: CharacterNote[];

  // Playback UI state (high-frequency position stays in SyncClock!)
  isPlaying: boolean;
  rate: number;
  volume: number;
  loopRange: LoopRange | null;
  undoSeek: UndoSeekState | null;
  controlsLocked: boolean;
  focusMode: boolean;

  // Panels, sheets, banners
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  openSheet: OpenSheet;
  quoteCardBookmark: Bookmark | null;
  activeSearchQuery: string;
  toastMessage: string | null;
  permissionBanner: PermissionBannerState | null;
  rescanNotice: string | null;
  bookEndedPromptBookId: string | null;

  // Settings
  settings: ReaderSettings;

  // Actions
  init: () => Promise<void>;
  refreshLibrary: () => Promise<void>;
  openBook: (bookId: string, autoPlay?: boolean, seekMs?: number) => Promise<void>;
  openBookDetail: (bookId: string) => void;
  goToLibrary: () => void;
  setScreen: (screen: ActiveScreen) => void;
  toggleFavorite: (bookId: string) => Promise<void>;
  removeBook: (bookId: string) => Promise<void>;

  updateSettings: (patch: Partial<ReaderSettings>) => void;
  setBookCalibration: (offsetMs: number, driftSlope?: number) => Promise<void>;
  updateBookSkipMargins: (bookId: string, introSec: number, outroSec: number) => Promise<void>;

  // Sources & rescanning
  reconnectSource: (sourceId: string) => Promise<boolean>;
  rescanSource: (sourceId: string) => Promise<void>;
  removeSource: (sourceId: string, alsoRemoveBooks?: boolean) => Promise<void>;
  runQuietStartupRescan: () => Promise<void>;
  clearPermissionBanner: () => void;
  clearRescanNotice: () => void;
  dismissBookEndedPrompt: () => void;

  addBookmark: (bm: Omit<Bookmark, 'id' | 'createdAt'>) => Promise<Bookmark>;
  updateBookmark: (id: string, patch: Partial<Bookmark>) => Promise<void>;
  deleteBookmark: (id: string) => Promise<void>;

  addNameCorrection: (from: string, to: string, caseSensitive?: boolean) => Promise<void>;
  deleteNameCorrection: (id: string) => Promise<void>;

  saveCharacterNote: (name: string, note: string, existingId?: string) => Promise<void>;
  deleteCharacterNote: (id: string) => Promise<void>;

  setRightPanelOpen: (open: boolean) => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setOpenSheet: (sheet: OpenSheet) => void;
  openQuoteCard: (bookmark: Bookmark) => void;
  setFocusMode: (focus: boolean) => void;
  setControlsLocked: (locked: boolean) => void;
  setLoopRange: (range: LoopRange | null) => void;
  setActiveSearchQuery: (q: string) => void;
  showToast: (msg: string) => void;
}

let toastTimer: number | null = null;

export function isBookFinished(book: Book, progress?: Progress): boolean {
  if (!progress || book.duration <= 0) return false;
  const pct = progress.positionMs / book.duration;
  if (pct >= 0.985) return true;
  if (
    book.totalChapters > 0 &&
    (progress.completedChapters?.length ?? 0) >= book.totalChapters
  ) {
    return true;
  }
  return false;
}

export const useAppStore = create<AppState>((set, get) => ({
  initialized: false,
  screen: 'home',
  previousBrowseScreen: 'home',
  detailBookId: null,

  books: [],
  sources: [],
  progressMap: {},
  coverUrls: {},
  coverFullUrls: {},
  listeningSessions: [],

  activeBookId: null,
  activeBook: null,
  activeChapters: [],
  activeTracks: [],
  activeChapterIndex: 0,
  activeBookmarks: [],
  activeCorrections: [],
  activeCharacterNotes: [],

  isPlaying: false,
  rate: 1.0,
  volume: 1.0,
  loopRange: null,
  undoSeek: null,
  controlsLocked: false,
  focusMode: false,

  rightPanelOpen: true,
  rightPanelTab: 'chapters',
  openSheet: null,
  quoteCardBookmark: null,
  activeSearchQuery: '',
  toastMessage: null,
  permissionBanner: null,
  rescanNotice: null,
  bookEndedPromptBookId: null,

  settings: DEFAULT_SETTINGS,

  init: async () => {
    if (get().initialized) return;

    initDriveAuth();
    subscribeDriveAuth((snap) => {
      if (snap.notice && snap.configured) {
        get().showToast(snap.notice);
        clearDriveAuthNotice();
      }
    });
    const settings = await loadSavedSettings();
    await ensureDemoBookSeeded();

    audioEngine.setEventHandlers({
      onPlaybackChange: (isPlaying) => set({ isPlaying }),
      onRateChange: (rate) => set({ rate }),
      onVolumeChange: (volume) => set({ volume }),
      onChapterChange: (chapterIndex) => set({ activeChapterIndex: chapterIndex }),
      onUndoSeekChange: (undoSeek) => set({ undoSeek }),
      onChapterCompleted: (chapterIndex) => {
        const state = get();
        if (state.activeBookId) {
          const prev = state.progressMap[state.activeBookId];
          const setCompleted = new Set(prev?.completedChapters ?? []);
          setCompleted.add(chapterIndex);
          const track = state.activeTracks[chapterIndex];
          set({
            progressMap: {
              ...state.progressMap,
              [state.activeBookId]: {
                ...prev,
                bookId: state.activeBookId,
                positionMs: audioEngine.getCurrentMs(),
                trackNo: track?.trackNo ?? prev?.trackNo,
                trackOrderIndex: chapterIndex,
                rate: audioEngine.getRate(),
                updatedAt: Date.now(),
                completedChapters: Array.from(setCompleted),
              },
            },
          });
        }
        const ch = get().activeChapters[chapterIndex];
        const chLabel = ch?.trackNo ? `Chapter ${ch.trackNo}` : `Chapter ${chapterIndex + 1}`;
        get().showToast(`Finished ${chLabel}`);
      },
      onBookEnded: (endedBookId) => {
        const books = get().books;
        const current = books.find((b) => b.id === endedBookId);
        // Auto-queue next volume in same series if configured
        if (current?.volumeGroup) {
          const sameSeries = books
            .filter((b) => b.volumeGroup === current.volumeGroup)
            .sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0));
          const idx = sameSeries.findIndex((b) => b.id === endedBookId);
          if (idx >= 0 && idx < sameSeries.length - 1) {
            const nextBook = sameSeries[idx + 1];
            get().showToast(`Up next: ${nextBook.title}`);
            void get().openBook(nextBook.id, true);
            return;
          }
        }
        // Otherwise show Next-Book / Finished prompt (Plan §9)
        set({ bookEndedPromptBookId: endedBookId });
      },
      onAuthOrPermissionNeeded: (kind) => {
        const activeBook = get().activeBook;
        const sourceId = activeBook?.sourceIds?.[0];
        const source = get().sources.find((s) => s.id === sourceId);
        set({
          permissionBanner: {
            kind,
            sourceId,
            sourceName: source?.name,
            message:
              kind === 'google-drive'
                ? 'Google Drive authorization expired. Reconnect to resume streaming — your local library and progress are preserved.'
                : `Folder permission needed for "${source?.name || 'your audiobooks folder'}". Tap Reconnect to continue.`,
          },
        });
      },
      onError: (message) => get().showToast(message),
    });

    audioEngine.updateSettings(settings);
    set({ settings });
    await get().refreshLibrary();

    // Preload most recent unfinished book (or most recent overall) into AudioEngine ready to play
    const books = get().books;
    const progressMap = get().progressMap;
    if (books.length > 0) {
      const sorted = [...books].sort((a, b) => {
        const pa = progressMap[a.id]?.updatedAt ?? a.addedAt;
        const pb = progressMap[b.id]?.updatedAt ?? b.addedAt;
        return pb - pa;
      });
      const unfinished = sorted.find((b) => !isBookFinished(b, progressMap[b.id]));
      const pick = unfinished ?? sorted[0];
      await get().openBook(pick.id, false);
      // Land on Home screen with MiniPlayer docked so user sees Material shell + Hero card
      set({ screen: 'home' });
    }

    set({ initialized: true });

    // Quiet background rescan check for saved device folders (Plan §3)
    if (settings.autoRescanOnStart) {
      void get().runQuietStartupRescan();
    }
  },

  refreshLibrary: async () => {
    const [books, progressList, sessions, sources] = await Promise.all([
      db.books.orderBy('addedAt').reverse().toArray(),
      db.progress.toArray(),
      db.listeningSessions.toArray(),
      db.sources.toArray(),
    ]);

    const progressMap: Record<string, Progress> = {};
    for (const p of progressList) progressMap[p.bookId] = p;

    const existingThumbs = { ...get().coverUrls };
    const existingFulls = { ...get().coverFullUrls };

    await Promise.all(
      books.map(async (b) => {
        if (!existingThumbs[b.id]) {
          const url = await getBookCoverThumbUrl(b);
          if (url) existingThumbs[b.id] = url;
        }
      })
    );

    set({
      books,
      sources,
      progressMap,
      coverUrls: existingThumbs,
      coverFullUrls: existingFulls,
      listeningSessions: sessions,
    });
  },

  openBook: async (bookId: string, autoPlay = false, seekMs?: number) => {
    const book = await db.books.get(bookId);
    if (!book) return;

    const [chapRec, tracks, progress, bookmarks, corrections, charNotes] = await Promise.all([
      db.chapters.get(bookId),
      db.tracks.where('bookId').equals(bookId).sortBy('orderIndex'),
      db.progress.get(bookId),
      db.bookmarks.where('bookId').equals(bookId).sortBy('startMs'),
      db.nameCorrections.where('bookId').equals(bookId).toArray(),
      db.characterNotes.where('bookId').equals(bookId).toArray(),
    ]);

    const chapters = chapRec?.chapters ?? [
      { index: 0, title: book.title, startMs: 0, endMs: book.duration },
    ];

    let fullCoverUrl: string | null = get().coverFullUrls[bookId] ?? null;
    if (!fullCoverUrl) {
      fullCoverUrl = await getBookCoverFullUrl(book);
      if (fullCoverUrl) {
        set((s) => ({
          coverFullUrls: { ...s.coverFullUrls, [bookId]: fullCoverUrl! },
          coverUrls: s.coverUrls[bookId]
            ? s.coverUrls
            : { ...s.coverUrls, [bookId]: fullCoverUrl! },
        }));
      }
    }

    wordIndex.setBook(bookId, chapters, corrections);

    // If caller passed explicit seekMs (e.g. from BookDetail track tap or "Listen again"), override start position
    const effectiveProgress: Progress | undefined =
      seekMs !== undefined
        ? {
            bookId,
            positionMs: seekMs,
            rate: progress?.rate ?? 1.0,
            updatedAt: Date.now(),
            completedChapters: progress?.completedChapters ?? [],
          }
        : progress;

    set({
      activeBookId: bookId,
      activeBook: book,
      activeChapters: chapters,
      activeTracks: tracks,
      activeBookmarks: bookmarks,
      activeCorrections: corrections,
      activeCharacterNotes: charNotes,
      loopRange: null,
      bookEndedPromptBookId: null,
      screen: 'player',
    });

    await audioEngine.loadBook(book, chapters, tracks, effectiveProgress, fullCoverUrl);

    if (autoPlay) {
      await audioEngine.play();
    }
  },

  openBookDetail: (bookId: string) => {
    const cur = get().screen;
    const prevBrowse =
      cur === 'home' || cur === 'library' || cur === 'search' ? cur : get().previousBrowseScreen;
    const book = get().books.find((b) => b.id === bookId);
    if (book && !get().coverFullUrls[bookId]) {
      void getBookCoverFullUrl(book).then((url) => {
        if (url) {
          set((s) => ({ coverFullUrls: { ...s.coverFullUrls, [bookId]: url } }));
        }
      });
    }
    set({
      detailBookId: bookId,
      previousBrowseScreen: prevBrowse,
      screen: 'detail',
    });
  },

  goToLibrary: () => {
    void audioEngine.persistProgress(true);
    void get().refreshLibrary();
    set((s) => ({
      screen: s.previousBrowseScreen || 'home',
      focusMode: false,
      openSheet: null,
    }));
  },

  setScreen: (screen) => {
    if (screen === 'home' || screen === 'library' || screen === 'search') {
      set({ screen, previousBrowseScreen: screen, focusMode: false });
    } else {
      set({ screen });
    }
  },

  toggleFavorite: async (bookId) => {
    const book = await db.books.get(bookId);
    if (!book) return;
    const next = !book.isFavorite;
    await db.books.update(bookId, { isFavorite: next });
    set((s) => ({
      books: s.books.map((b) => (b.id === bookId ? { ...b, isFavorite: next } : b)),
      activeBook: s.activeBook?.id === bookId ? { ...s.activeBook, isFavorite: next } : s.activeBook,
    }));
  },

  removeBook: async (bookId) => {
    const book = await db.books.get(bookId);
    if (!book) return;
    if (get().activeBookId === bookId) {
      audioEngine.pause();
      set({
        activeBookId: null,
        activeBook: null,
        activeChapters: [],
        activeTracks: [],
        activeBookmarks: [],
        screen: 'library',
      });
    }
    if (get().detailBookId === bookId) {
      set({ detailBookId: null, screen: 'library' });
    }
    await deleteBookData(bookId);
    if (book.audioKey) await deleteStoredFile(book.audioKey);
    if (book.coverKey) await deleteStoredFile(book.coverKey);
    revokeBookCoverUrls(bookId);
    set((s) => {
      const nextThumbs = { ...s.coverUrls };
      const nextFulls = { ...s.coverFullUrls };
      delete nextThumbs[bookId];
      delete nextFulls[bookId];
      return { coverUrls: nextThumbs, coverFullUrls: nextFulls };
    });
    await get().refreshLibrary();
    get().showToast(`Removed "${book.title}"`);
  },

  updateSettings: (patch) => {
    const next = { ...get().settings, ...patch };
    set({ settings: next });
    audioEngine.updateSettings(next);
    void saveSettings(next);
  },

  setBookCalibration: async (offsetMs, driftSlope) => {
    const book = get().activeBook;
    if (!book) return;
    const nextSlope = driftSlope ?? book.driftSlope ?? 1;
    await db.books.update(book.id, { offsetMs, driftSlope: nextSlope });
    syncClock.setCalibration(offsetMs, nextSlope);
    set((s) => ({
      activeBook: s.activeBook
        ? { ...s.activeBook, offsetMs, driftSlope: nextSlope }
        : null,
      books: s.books.map((b) =>
        b.id === book.id ? { ...b, offsetMs, driftSlope: nextSlope } : b
      ),
    }));
  },

  updateBookSkipMargins: async (bookId, introSec, outroSec) => {
    const safeIntro = Math.max(0, Math.min(300, Math.round(introSec)));
    const safeOutro = Math.max(0, Math.min(300, Math.round(outroSec)));
    await db.books.update(bookId, { skipIntroSec: safeIntro, skipOutroSec: safeOutro });
    if (get().activeBookId === bookId) {
      audioEngine.updateBookSkipMargins(safeIntro, safeOutro);
    }
    set((s) => ({
      activeBook:
        s.activeBook?.id === bookId
          ? { ...s.activeBook, skipIntroSec: safeIntro, skipOutroSec: safeOutro }
          : s.activeBook,
      books: s.books.map((b) =>
        b.id === bookId ? { ...b, skipIntroSec: safeIntro, skipOutroSec: safeOutro } : b
      ),
    }));
  },

  reconnectSource: async (sourceId: string) => {
    const source = await db.sources.get(sourceId);
    if (!source) return false;
    const granted = await requestSourcePermission(source);
    await get().refreshLibrary();
    if (granted) {
      set({ permissionBanner: null });
      get().showToast(`Reconnected "${source.name}"`);
      void get().rescanSource(sourceId);
    } else {
      get().showToast('Folder permission was not granted');
    }
    return granted;
  },

  rescanSource: async (sourceId: string) => {
    const source = await db.sources.get(sourceId);
    if (!source) return;
    try {
      if (source.kind === 'device-folder') {
        const res = await rescanDeviceSource(sourceId);
        if (res.needsPermission) {
          set({
            permissionBanner: {
              kind: 'device-folder',
              sourceId,
              sourceName: source.name,
              message: `Reconnect "${source.name}" to check for new chapters.`,
            },
          });
          return;
        }
        await get().refreshLibrary();
        if (res.newTracks > 0 || res.missingTracks > 0) {
          const msg = `${source.name}: ${res.newTracks} new track${res.newTracks === 1 ? '' : 's'}${
            res.missingTracks > 0 ? `, ${res.missingTracks} missing` : ''
          }`;
          set({ rescanNotice: msg });
          get().showToast(msg);
        } else {
          get().showToast(`"${source.name}" is up to date`);
        }
      } else if (source.kind === 'google-drive') {
        const res = await rescanDriveSource(sourceId);
        if (res.needsAuth) {
          set({
            permissionBanner: {
              kind: 'google-drive',
              sourceId,
              sourceName: source.name,
              message: 'Sign in to Google Drive to sync changes.',
            },
          });
          return;
        }
        await get().refreshLibrary();
        if (res.newTracks > 0) {
          const msg = `${source.name}: ${res.newTracks} new track${res.newTracks === 1 ? '' : 's'} found`;
          set({ rescanNotice: msg });
          get().showToast(msg);
        } else {
          get().showToast(`"${source.name}" is up to date`);
        }
      }
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : 'Rescan failed');
    }
  },

  removeSource: async (sourceId: string, alsoRemoveBooks = false) => {
    const source = await db.sources.get(sourceId);
    await db.sources.delete(sourceId);
    await db.scanCache.where('sourceId').equals(sourceId).delete();
    if (alsoRemoveBooks) {
      const books = await db.books.toArray();
      const linked = books.filter((b) => b.sourceIds?.includes(sourceId));
      for (const b of linked) {
        await get().removeBook(b.id);
      }
    }
    await get().refreshLibrary();
    get().showToast(`Removed source "${source?.name ?? 'folder'}"`);
  },

  runQuietStartupRescan: async () => {
    const sources = await db.sources.toArray();
    let totalNew = 0;

    for (const source of sources) {
      if (source.kind === 'device-folder' && source.handle) {
        const perm = await checkSourcePermission(source);
        if (perm !== 'granted') {
          await db.sources.update(source.id, { permissionState: perm });
          if (!get().permissionBanner) {
            set({
              permissionBanner: {
                kind: 'device-folder',
                sourceId: source.id,
                sourceName: source.name,
                message: `Folder "${source.name}" needs permission to play tracks.`,
              },
            });
          }
          continue;
        }
        try {
          const res = await rescanDeviceSource(source.id);
          totalNew += res.newTracks;
        } catch {
          // stay quiet on background rescan error
        }
      }
    }

    if (totalNew > 0) {
      await get().refreshLibrary();
      set({
        rescanNotice: `Found ${totalNew} new track${totalNew === 1 ? '' : 's'} in your folders.`,
      });
    }
  },

  clearPermissionBanner: () => set({ permissionBanner: null }),
  clearRescanNotice: () => set({ rescanNotice: null }),
  dismissBookEndedPrompt: () => set({ bookEndedPromptBookId: null }),

  addBookmark: async (bm) => {
    const created: Bookmark = {
      ...bm,
      id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: Date.now(),
    };
    await db.bookmarks.put(created);
    if (get().activeBookId === bm.bookId) {
      const updated = await db.bookmarks.where('bookId').equals(bm.bookId).sortBy('startMs');
      set({ activeBookmarks: updated });
    }
    return created;
  },

  updateBookmark: async (id, patch) => {
    await db.bookmarks.update(id, patch);
    const bookId = get().activeBookId;
    if (bookId) {
      const updated = await db.bookmarks.where('bookId').equals(bookId).sortBy('startMs');
      set({ activeBookmarks: updated });
    }
  },

  deleteBookmark: async (id) => {
    await db.bookmarks.delete(id);
    const bookId = get().activeBookId;
    if (bookId) {
      const updated = await db.bookmarks.where('bookId').equals(bookId).sortBy('startMs');
      set({ activeBookmarks: updated });
    }
  },

  addNameCorrection: async (from, to, caseSensitive = false) => {
    const bookId = get().activeBookId;
    if (!bookId || !from.trim() || !to.trim()) return;
    const rec: NameCorrection = {
      id: `nc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      bookId,
      from: from.trim(),
      to: to.trim(),
      caseSensitive,
    };
    await db.nameCorrections.put(rec);
    const list = await db.nameCorrections.where('bookId').equals(bookId).toArray();
    wordIndex.setCorrections(list);
    set({ activeCorrections: list });
  },

  deleteNameCorrection: async (id) => {
    await db.nameCorrections.delete(id);
    const bookId = get().activeBookId;
    if (!bookId) return;
    const list = await db.nameCorrections.where('bookId').equals(bookId).toArray();
    wordIndex.setCorrections(list);
    set({ activeCorrections: list });
  },

  saveCharacterNote: async (name, note, existingId) => {
    const bookId = get().activeBookId;
    if (!bookId || !name.trim()) return;
    const rec: CharacterNote = {
      id: existingId ?? `cn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      bookId,
      name: name.trim(),
      note: note.trim(),
      updatedAt: Date.now(),
    };
    await db.characterNotes.put(rec);
    const list = await db.characterNotes.where('bookId').equals(bookId).toArray();
    set({ activeCharacterNotes: list });
  },

  deleteCharacterNote: async (id) => {
    await db.characterNotes.delete(id);
    const bookId = get().activeBookId;
    if (!bookId) return;
    const list = await db.characterNotes.where('bookId').equals(bookId).toArray();
    set({ activeCharacterNotes: list });
  },

  setRightPanelOpen: (open) => set({ rightPanelOpen: open }),
  setRightPanelTab: (tab) => set({ rightPanelTab: tab }),

  setOpenSheet: (sheet) => {
    const prev = get().openSheet;
    if (sheet && !prev && typeof window !== 'undefined') {
      try {
        window.history.pushState({ folioSheet: sheet }, '');
      } catch {
        // ignore history errors
      }
    }
    set({ openSheet: sheet });
  },

  openQuoteCard: (bookmark) => {
    get().setOpenSheet('quote-card');
    set({ quoteCardBookmark: bookmark });
  },

  setFocusMode: (focusMode) => {
    const prev = get().focusMode;
    if (focusMode && !prev && typeof window !== 'undefined') {
      try {
        window.history.pushState({ folioFocus: true }, '');
      } catch {
        // ignore
      }
    }
    set({ focusMode });
  },

  setControlsLocked: (controlsLocked) => set({ controlsLocked }),

  setLoopRange: (loopRange) => {
    syncClock.setLoopRange(loopRange);
    set({ loopRange });
  },

  setActiveSearchQuery: (activeSearchQuery) => set({ activeSearchQuery }),

  showToast: (msg) => {
    if (toastTimer !== null) clearTimeout(toastTimer);
    set({ toastMessage: msg });
    toastTimer = window.setTimeout(() => {
      set({ toastMessage: null });
    }, 3000);
  },
}));
