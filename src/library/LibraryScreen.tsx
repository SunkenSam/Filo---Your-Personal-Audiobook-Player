import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Download,
  Folder,
  FolderSync,
  HardDrive,
  LayoutGrid,
  List,
  LogOut,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { db } from '../storage/db';
import { exportBackupJson, importBackupJson, triggerDownload } from '../storage/backup';
import {
  getStorageEstimate,
  requestPersistentStorage,
  type StorageEstimateInfo,
} from '../storage/opfs';
import {
  disconnectGoogleDrive,
  getDriveAuthSnapshot,
  signInGoogleDrive,
  subscribeDriveAuth,
  type DriveAuthSnapshot,
} from '../drive/auth';
import { formatChapterDisplay } from '../import/grouping';
import { isBookFinished, useAppStore } from '../store/useAppStore';
import { PWAInstallButton } from '../pwa/PWAInstallButton';
import { SettingsSheet } from '../player/SettingsSheet';
import { BookGrid } from './BookGrid';
import { ImportModal } from './ImportModal';
import { formatBytes, formatHumanDuration, getDateKey } from '../utils/format';
import type { Chapter, ContrastLevel } from '../types/models';

type SortMode = 'recent' | 'title' | 'author' | 'progress';
type LibraryFilter = 'all' | 'in-progress' | 'not-started' | 'finished' | 'device' | 'drive';

const FILTER_OPTIONS: Array<{ id: LibraryFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'not-started', label: 'Not started' },
  { id: 'finished', label: 'Finished' },
  { id: 'device', label: 'Device' },
  { id: 'drive', label: 'Drive' },
];

export const LibraryScreen: React.FC = () => {
  const screen = useAppStore((s) => s.screen);
  const books = useAppStore((s) => s.books);
  const sources = useAppStore((s) => s.sources);
  const progressMap = useAppStore((s) => s.progressMap);
  const coverUrls = useAppStore((s) => s.coverUrls);
  const coverFullUrls = useAppStore((s) => s.coverFullUrls);
  const activeBookId = useAppStore((s) => s.activeBookId);
  const listeningSessions = useAppStore((s) => s.listeningSessions);
  const settings = useAppStore((s) => s.settings);
  const permissionBanner = useAppStore((s) => s.permissionBanner);
  const rescanNotice = useAppStore((s) => s.rescanNotice);

  const openBook = useAppStore((s) => s.openBook);
  const openBookDetail = useAppStore((s) => s.openBookDetail);
  const toggleFavorite = useAppStore((s) => s.toggleFavorite);
  const removeBook = useAppStore((s) => s.removeBook);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const openSheet = useAppStore((s) => s.openSheet);
  const setOpenSheet = useAppStore((s) => s.setOpenSheet);
  const setScreen = useAppStore((s) => s.setScreen);
  const refreshLibrary = useAppStore((s) => s.refreshLibrary);
  const reconnectSource = useAppStore((s) => s.reconnectSource);
  const rescanSource = useAppStore((s) => s.rescanSource);
  const removeSource = useAppStore((s) => s.removeSource);
  const clearPermissionBanner = useAppStore((s) => s.clearPermissionBanner);
  const clearRescanNotice = useAppStore((s) => s.clearRescanNotice);
  const showToast = useAppStore((s) => s.showToast);

  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortMode>('recent');
  const [filterBy, setFilterBy] = useState<LibraryFilter>('all');
  const [heroChapters, setHeroChapters] = useState<Chapter[]>([]);
  const [driveAuth, setDriveAuth] = useState<DriveAuthSnapshot>(() => getDriveAuthSnapshot());
  const [driveClientDraft, setDriveClientDraft] = useState(settings.driveClientId ?? '');
  const [storage, setStorage] = useState<StorageEstimateInfo>({
    usage: 0,
    quota: 0,
    persisted: false,
  });

  const restoreRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => subscribeDriveAuth(setDriveAuth), []);

  useEffect(() => {
    void getStorageEstimate().then(setStorage);
  }, [books.length]);

  const handleRequestPersist = async () => {
    const granted = await requestPersistentStorage();
    const est = await getStorageEstimate();
    setStorage(est);
    showToast(
      granted
        ? 'Persistent local storage enabled'
        : 'Browser kept default storage policy (install as app for persistent storage)'
    );
  };

  // Hero card book: most recent UNFINISHED book; if all finished, show most recent with Finished + Listen again (Plan §7)
  const heroBook = useMemo(() => {
    if (books.length === 0) return null;
    const sorted = [...books].sort((a, b) => {
      const pa = progressMap[a.id]?.updatedAt ?? a.addedAt;
      const pb = progressMap[b.id]?.updatedAt ?? b.addedAt;
      return pb - pa;
    });
    const unfinished = sorted.find((b) => !isBookFinished(b, progressMap[b.id]));
    return unfinished ?? sorted[0];
  }, [books, progressMap]);

  // Load upcoming chapters for the Hero card right column on wide layouts
  useEffect(() => {
    if (!heroBook) {
      setHeroChapters([]);
      return;
    }
    let cancelled = false;
    void db.chapters.get(heroBook.id).then((rec) => {
      if (!cancelled) setHeroChapters(rec?.chapters ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [heroBook?.id]);

  // Listening stats
  const stats = useMemo(() => {
    const todayKey = getDateKey();
    const byDay = new Map<string, number>();
    for (const s of listeningSessions) {
      byDay.set(s.dateKey, (byDay.get(s.dateKey) ?? 0) + s.durationMs);
    }
    const todayMs = byDay.get(todayKey) ?? 0;

    let streak = 0;
    const cursor = new Date();
    for (let i = 0; i < 365; i++) {
      const key = getDateKey(cursor);
      if ((byDay.get(key) ?? 0) >= 60_000) {
        streak++;
      } else if (i > 0) {
        break;
      }
      cursor.setDate(cursor.getDate() - 1);
    }
    return { todayMs, streak };
  }, [listeningSessions]);

  const filteredBooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = books.filter((b) => {
      const prog = progressMap[b.id];
      const pos = prog?.positionMs ?? 0;
      const finished = isBookFinished(b, prog);

      if (filterBy === 'in-progress' && (pos <= 0 || finished)) return false;
      if (filterBy === 'not-started' && pos > 0) return false;
      if (filterBy === 'finished' && !finished) return false;
      if (filterBy === 'device' && b.sourceType === 'google-drive') return false;
      if (filterBy === 'drive' && b.sourceType !== 'google-drive') return false;

      if (!q) return true;
      return (
        b.title.toLowerCase().includes(q) ||
        b.author.toLowerCase().includes(q) ||
        (b.genre?.toLowerCase().includes(q) ?? false) ||
        (b.volumeGroup?.toLowerCase().includes(q) ?? false)
      );
    });

    list.sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title);
      if (sortBy === 'author') return a.author.localeCompare(b.author);
      if (sortBy === 'progress') {
        const pa = a.duration > 0 ? (progressMap[a.id]?.positionMs ?? 0) / a.duration : 0;
        const pb = b.duration > 0 ? (progressMap[b.id]?.positionMs ?? 0) / b.duration : 0;
        return pb - pa;
      }
      const ua = progressMap[a.id]?.updatedAt ?? a.addedAt;
      const ub = progressMap[b.id]?.updatedAt ?? b.addedAt;
      return ub - ua;
    });
    return list;
  }, [books, filterBy, progressMap, query, sortBy]);

  // Storage breakdown by source & book (Plan §9)
  const storageBreakdown = useMemo(() => {
    const copiedBooks = books.filter((b) => b.kind !== 'tracks');
    const folderBooks = books.filter((b) => b.sourceType === 'device-folder');
    const driveBooks = books.filter((b) => b.sourceType === 'google-drive');
    const copiedBytes = copiedBooks.reduce((sum, b) => sum + (b.audioSize || 0), 0);
    const folderBytes = folderBooks.reduce((sum, b) => sum + (b.audioSize || 0), 0);
    const driveBytes = driveBooks.reduce((sum, b) => sum + (b.audioSize || 0), 0);
    return { copiedBooks, folderBooks, driveBooks, copiedBytes, folderBytes, driveBytes };
  }, [books]);

  const heroProg = heroBook ? progressMap[heroBook.id] : undefined;
  const heroPos = heroProg?.positionMs ?? 0;
  const heroRate = heroProg?.rate ?? 1;
  const heroFinished = heroBook ? isBookFinished(heroBook, heroProg) : false;
  const heroPct =
    heroBook && heroBook.duration > 0 ? Math.min(100, (heroPos / heroBook.duration) * 100) : 0;
  const heroRemMs = heroBook
    ? Math.max(0, heroBook.duration - heroPos) / Math.max(0.25, heroRate)
    : 0;
  const heroShowAuthor =
    !!heroBook?.author &&
    heroBook.author.trim().length > 0 &&
    heroBook.author.toLowerCase() !== 'unknown author';

  const heroCurrentChapIdx = useMemo(() => {
    if (heroChapters.length === 0) return 0;
    let idx = 0;
    for (let i = 0; i < heroChapters.length; i++) {
      if (heroChapters[i].startMs <= heroPos) idx = i;
      else break;
    }
    return idx;
  }, [heroChapters, heroPos]);

  const heroUpcoming = heroChapters.slice(heroCurrentChapIdx, heroCurrentChapIdx + 4);

  const handlePermissionAction = async () => {
    if (!permissionBanner) return;
    if (permissionBanner.kind === 'device-folder' && permissionBanner.sourceId) {
      await reconnectSource(permissionBanner.sourceId);
    } else if (permissionBanner.kind === 'google-drive') {
      try {
        await signInGoogleDrive(settings.driveClientId);
        clearPermissionBanner();
        showToast('Signed in to Google Drive');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Google Drive sign-in failed');
      }
    }
  };

  return (
    <div className="h-full overflow-y-auto folio-scroll pb-36 min-[600px]:pb-24">
      {/* Flat Material Top Bar (no glassmorphism) */}
      <header
        className="sticky top-0 z-20 border-b"
        style={{
          backgroundColor: 'var(--md-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <h1
              className="text-xl font-semibold tracking-tight truncate"
              style={{ fontFamily: 'var(--font-lyrics)' }}
            >
              {screen === 'home' && 'Home'}
              {screen === 'library' && `Library (${books.length})`}
              {screen === 'search' && 'Search'}
              {screen === 'settings' && 'Settings & Storage'}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton compact />
            <button
              type="button"
              onClick={() => setOpenSheet('import')}
              className="min-h-[44px] px-4 rounded-2xl inline-flex items-center gap-2 text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
              style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>Add</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-7">
        {/* Permission / Reconnect Banner */}
        {permissionBanner && (
          <div
            className="rounded-2xl px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
            style={{
              backgroundColor: 'var(--md-primary-container)',
              color: 'var(--md-on-primary-container)',
            }}
          >
            <div className="text-xs sm:text-sm font-medium">{permissionBanner.message}</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handlePermissionAction()}
                className="min-h-[40px] px-4 rounded-xl text-xs font-semibold cursor-pointer"
                style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
              >
                {permissionBanner.kind === 'google-drive' ? 'Sign in' : 'Reconnect'}
              </button>
              <button
                type="button"
                aria-label="Dismiss notice"
                onClick={clearPermissionBanner}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* Quiet Rescan Notice */}
        {rescanNotice && (
          <div
            className="rounded-2xl px-4 py-3 flex items-center justify-between gap-3 text-xs"
            style={{
              backgroundColor: 'var(--md-secondary-container)',
              color: 'var(--md-on-secondary-container)',
            }}
          >
            <div className="flex items-center gap-2 font-medium">
              <FolderSync className="w-4 h-4 shrink-0" />
              <span>{rescanNotice}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss rescan notice"
              onClick={clearRescanNotice}
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-xl cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* ============================ HOME SCREEN ============================ */}
        {screen === 'home' && (
          <>
            {heroBook && (
              <section
                className="rounded-[28px] p-5 sm:p-7 grid grid-cols-1 lg:grid-cols-12 gap-6 items-center"
                style={{
                  backgroundColor: 'var(--md-surface-container)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {/* Left Column: Cover + Details + Primary CTA */}
                <div className="lg:col-span-7 flex flex-col sm:flex-row items-start sm:items-center gap-5">
                  <button
                    type="button"
                    onClick={() => openBookDetail(heroBook.id)}
                    className="w-32 h-32 sm:w-40 sm:h-40 rounded-[20px] overflow-hidden shrink-0 cursor-pointer"
                    style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                  >
                    {(coverFullUrls[heroBook.id] || coverUrls[heroBook.id]) ? (
                      <img
                        src={coverFullUrls[heroBook.id] || coverUrls[heroBook.id]}
                        alt={heroBook.title}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center p-3 text-center text-sm font-semibold">
                        {heroBook.title}
                      </div>
                    )}
                  </button>

                  <div className="min-w-0 flex-1 space-y-2 w-full">
                    <div
                      className="text-xs font-semibold flex items-center gap-2"
                      style={{ color: heroFinished ? 'var(--md-primary)' : 'var(--text-dim)' }}
                    >
                      {heroFinished ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Finished</span>
                        </>
                      ) : (
                        <span>Continue listening</span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => openBookDetail(heroBook.id)}
                      className="block text-left cursor-pointer"
                    >
                      <h2
                        className="text-2xl sm:text-3xl font-semibold tracking-tight leading-tight hover:underline"
                        style={{ fontFamily: 'var(--font-lyrics)', textWrap: 'balance' }}
                      >
                        {heroBook.title}
                      </h2>
                    </button>

                    <div
                      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {heroShowAuthor && (
                        <>
                          <span>{heroBook.author}</span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <span>
                        {heroFinished ? '100% complete' : `${Math.round(heroPct)}% complete`}
                      </span>
                      {!heroFinished && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{formatHumanDuration(heroRemMs)} left</span>
                        </>
                      )}
                    </div>

                    <div
                      className="h-1.5 w-full max-w-md rounded-full overflow-hidden mt-2"
                      style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
                    >
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${heroPct}%`, backgroundColor: 'var(--md-primary)' }}
                      />
                    </div>

                    <div className="pt-2 flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => void openBook(heroBook.id, true, heroFinished ? 0 : undefined)}
                        className="min-h-[48px] px-5 rounded-2xl inline-flex items-center gap-2 text-sm font-semibold cursor-pointer"
                        style={{
                          backgroundColor: 'var(--md-primary)',
                          color: 'var(--md-on-primary)',
                        }}
                      >
                        {heroFinished ? (
                          <>
                            <RotateCcw className="w-4 h-4" />
                            <span>Listen again</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-4 h-4 fill-current" />
                            <span>{heroPos > 0 ? 'Continue' : 'Start listening'}</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => openBookDetail(heroBook.id)}
                        className="min-h-[48px] px-4 rounded-2xl text-sm font-medium cursor-pointer"
                        style={{
                          backgroundColor: 'var(--md-surface-container-high)',
                          color: 'var(--md-on-surface)',
                        }}
                      >
                        Book details
                      </button>
                    </div>
                  </div>
                </div>

                {/* Right Column on Wide Viewports: Next tracks queue */}
                {heroUpcoming.length > 0 && (
                  <div
                    className="lg:col-span-5 rounded-2xl p-4 space-y-2"
                    style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                  >
                    <div className="flex items-center justify-between text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                      <span>Up next</span>
                      <span className="tabular-nums">
                        {heroBook.totalChapters} track{heroBook.totalChapters === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="space-y-1">
                      {heroUpcoming.map((ch) => {
                        const cleaned = formatChapterDisplay(
                          ch.title,
                          settings.displayCleanChapterTitles
                        );
                        const isCur = ch.index === heroCurrentChapIdx;
                        return (
                          <button
                            key={ch.index}
                            type="button"
                            onClick={() => void openBook(heroBook.id, true, ch.startMs)}
                            className="w-full min-h-[40px] px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left text-xs cursor-pointer transition-colors"
                            style={{
                              backgroundColor: isCur
                                ? 'var(--md-secondary-container)'
                                : 'transparent',
                              color: isCur
                                ? 'var(--md-on-secondary-container)'
                                : 'var(--md-on-surface)',
                            }}
                          >
                            <span className="truncate">
                              <span className="opacity-65 tabular-nums mr-1.5">
                                {cleaned.prefix || `#${ch.trackNo ?? ch.index + 1}`}
                              </span>
                              <span>{cleaned.title}</span>
                            </span>
                            <span className="tabular-nums opacity-65 shrink-0">
                              {formatHumanDuration(Math.max(0, ch.endMs - ch.startMs))}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* Recent Books Row */}
            <section className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-lg font-semibold">Recent books</h2>
                <button
                  type="button"
                  onClick={() => setScreen('library')}
                  className="text-xs font-semibold cursor-pointer"
                  style={{ color: 'var(--md-primary)' }}
                >
                  View all ({books.length})
                </button>
              </div>
              <BookGrid
                books={books.slice(0, 10)}
                progressMap={progressMap}
                coverUrls={coverUrls}
                activeBookId={activeBookId}
                viewMode={settings.libraryViewMode}
                onOpenDetail={(id) => openBookDetail(id)}
                onQuickPlay={(id) => void openBook(id, true)}
                onToggleFavorite={(id) => void toggleFavorite(id)}
                onRemove={(id) => void removeBook(id)}
              />
            </section>
          </>
        )}

        {/* ============================ LIBRARY SCREEN ============================ */}
        {screen === 'library' && (
          <section className="space-y-4">
            {/* Filter chips + Sort + Grid/List Toggle (Plan §7) */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                {FILTER_OPTIONS.map((opt) => {
                  const active = filterBy === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFilterBy(opt.id)}
                      className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
                      style={{
                        backgroundColor: active
                          ? 'var(--md-secondary-container)'
                          : 'var(--md-surface-container)',
                        color: active
                          ? 'var(--md-on-secondary-container)'
                          : 'var(--text-muted)',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <select
                  aria-label="Sort books"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortMode)}
                  className="h-10 rounded-xl px-3 text-xs font-medium border cursor-pointer"
                  style={{
                    backgroundColor: 'var(--md-surface-container)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <option value="recent">Recent</option>
                  <option value="title">Title</option>
                  <option value="author">Author</option>
                  <option value="progress">Progress</option>
                </select>

                <div
                  className="inline-flex items-center p-0.5 rounded-xl"
                  style={{ backgroundColor: 'var(--md-surface-container)' }}
                >
                  <button
                    type="button"
                    aria-label="Grid view"
                    onClick={() => updateSettings({ libraryViewMode: 'grid' })}
                    className="w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer"
                    style={{
                      backgroundColor:
                        settings.libraryViewMode === 'grid'
                          ? 'var(--md-secondary-container)'
                          : 'transparent',
                      color:
                        settings.libraryViewMode === 'grid'
                          ? 'var(--md-on-secondary-container)'
                          : 'var(--text-muted)',
                    }}
                  >
                    <LayoutGrid className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    aria-label="List view"
                    onClick={() => updateSettings({ libraryViewMode: 'list' })}
                    className="w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer"
                    style={{
                      backgroundColor:
                        settings.libraryViewMode === 'list'
                          ? 'var(--md-secondary-container)'
                          : 'transparent',
                      color:
                        settings.libraryViewMode === 'list'
                          ? 'var(--md-on-secondary-container)'
                          : 'var(--text-muted)',
                    }}
                  >
                    <List className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>

            <BookGrid
              books={filteredBooks}
              progressMap={progressMap}
              coverUrls={coverUrls}
              activeBookId={activeBookId}
              viewMode={settings.libraryViewMode}
              onOpenDetail={(id) => openBookDetail(id)}
              onQuickPlay={(id) => void openBook(id, true)}
              onToggleFavorite={(id) => void toggleFavorite(id)}
              onRemove={(id) => void removeBook(id)}
            />
          </section>
        )}

        {/* ============================ SEARCH SCREEN ============================ */}
        {screen === 'search' && (
          <section className="space-y-5">
            <div className="relative max-w-xl">
              <Search
                className="w-5 h-5 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--text-dim)' }}
              />
              <input
                type="search"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search titles, authors, genres, or series..."
                aria-label="Search library"
                className="w-full h-13 rounded-2xl pl-12 pr-4 text-sm border focus:outline-none"
                style={{
                  backgroundColor: 'var(--md-surface-container)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <BookGrid
              books={filteredBooks}
              progressMap={progressMap}
              coverUrls={coverUrls}
              activeBookId={activeBookId}
              viewMode="list"
              onOpenDetail={(id) => openBookDetail(id)}
              onQuickPlay={(id) => void openBook(id, true)}
              onToggleFavorite={(id) => void toggleFavorite(id)}
              onRemove={(id) => void removeBook(id)}
            />
          </section>
        )}

        {/* ============================ SETTINGS & STORAGE SCREEN ============================ */}
        {screen === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Material Dynamic Color & Display Preferences */}
            <section
              className="rounded-3xl p-5 space-y-4"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold">Appearance &amp; Dynamic Color</h2>
                <button
                  type="button"
                  onClick={() => setOpenSheet('settings')}
                  className="text-xs font-semibold cursor-pointer"
                  style={{ color: 'var(--md-primary)' }}
                >
                  All reader settings
                </button>
              </div>

              <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
                <div>
                  <div>Material dynamic color from cover</div>
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Tints surfaces and controls from the active audiobook cover
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.dynamicColorEnabled}
                  onChange={(e) => updateSettings({ dynamicColorEnabled: e.target.checked })}
                  className="w-5 h-5 accent-current cursor-pointer"
                />
              </label>

              <div className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
                  Contrast level
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(['standard', 'medium', 'high'] as ContrastLevel[]).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => updateSettings({ contrastLevel: lvl })}
                      className="min-h-[42px] rounded-xl text-xs font-semibold capitalize cursor-pointer"
                      style={{
                        backgroundColor:
                          settings.contrastLevel === lvl
                            ? 'var(--md-secondary-container)'
                            : 'var(--md-surface-container-low)',
                        color:
                          settings.contrastLevel === lvl
                            ? 'var(--md-on-secondary-container)'
                            : 'var(--text-muted)',
                      }}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
                <div>
                  <div>Clean chapter titles in display</div>
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Formats &ldquo;Chapter 12 - Title&rdquo; as &ldquo;Ch 12 · Title&rdquo;
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.displayCleanChapterTitles}
                  onChange={(e) => updateSettings({ displayCleanChapterTitles: e.target.checked })}
                  className="w-5 h-5 accent-current cursor-pointer"
                />
              </label>

              <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
                <div>
                  <div>Quiet folder rescan on launch</div>
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Automatically checks saved folders for new tracks
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.autoRescanOnStart}
                  onChange={(e) => updateSettings({ autoRescanOnStart: e.target.checked })}
                  className="w-5 h-5 accent-current cursor-pointer"
                />
              </label>
            </section>

            {/* Google Drive Account */}
            <section
              className="rounded-3xl p-5 space-y-4"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center gap-2 text-base font-semibold">
                <Cloud className="w-5 h-5" />
                <span>Google Drive</span>
              </div>

              {driveAuth.connected ? (
                <div
                  className="rounded-2xl p-4 flex items-center justify-between gap-3"
                  style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                >
                  <div className="min-w-0">
                    <div className="text-sm font-semibold truncate">
                      {driveAuth.displayName || 'Connected'}
                    </div>
                    <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                      {driveAuth.email || 'Read-only access'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void disconnectGoogleDrive().then(() => showToast('Disconnected Google Drive'))}
                    className="min-h-[42px] px-4 rounded-xl inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0"
                    style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Disconnect</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    Connect read-only Google Drive access to scan and stream multi-track audiobooks without downloading them to device storage.
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      void signInGoogleDrive(settings.driveClientId)
                        .then(() => showToast('Connected Google Drive'))
                        .catch((err) => showToast(err instanceof Error ? err.message : 'Sign-in failed'))
                    }
                    className="gsi-material-button"
                  >
                    <div className="gsi-material-button-content-wrapper">
                      <div className="gsi-material-button-icon">
                        <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" style={{ display: 'block' }}>
                          <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
                          <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
                          <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
                          <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98-6.19C6.51 42.62 14.62 48 24 48z" />
                        </svg>
                      </div>
                      <span className="gsi-material-button-contents">Sign in with Google</span>
                    </div>
                  </button>
                </div>
              )}

              {/* Optional custom Web OAuth Client ID */}
              <div className="pt-2 border-t space-y-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <label className="text-xs block" style={{ color: 'var(--text-muted)' }}>
                  Optional custom Google OAuth Web Client ID
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={driveClientDraft}
                    onChange={(e) => setDriveClientDraft(e.target.value)}
                    placeholder="Leave blank to use built-in sign-in"
                    className="flex-1 min-w-0 h-10 rounded-xl px-3 text-xs border"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      updateSettings({ driveClientId: driveClientDraft.trim() });
                      showToast('Saved OAuth client preference');
                    }}
                    className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold cursor-pointer"
                    style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                  >
                    Save
                  </button>
                </div>
              </div>
            </section>

            {/* Connected Sources (Folders & Drive) */}
            <section
              className="rounded-3xl p-5 space-y-4"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold">Scanned folders &amp; sources ({sources.length})</h2>
                <button
                  type="button"
                  onClick={() => setOpenSheet('import')}
                  className="text-xs font-semibold cursor-pointer"
                  style={{ color: 'var(--md-primary)' }}
                >
                  + Add source
                </button>
              </div>

              {sources.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  No scanned folders yet. Tap Add to scan a device folder or Google Drive folder.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {sources.map((src) => (
                    <div
                      key={src.id}
                      className="rounded-2xl p-3.5 flex items-center justify-between gap-3"
                      style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {src.kind === 'google-drive' ? (
                          <Cloud className="w-4 h-4 shrink-0" />
                        ) : (
                          <Folder className="w-4 h-4 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-sm font-semibold truncate">{src.name}</div>
                          <div className="text-xs tabular-nums" style={{ color: 'var(--text-dim)' }}>
                            {src.fileCount ?? 0} tracks · {formatBytes(src.totalBytes ?? 0)}
                            {src.permissionState !== 'granted' ? ' · Needs permission' : ''}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {src.kind === 'device-folder' && src.permissionState !== 'granted' ? (
                          <button
                            type="button"
                            onClick={() => void reconnectSource(src.id)}
                            className="min-h-[38px] px-3 rounded-xl text-xs font-semibold cursor-pointer"
                            style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                          >
                            Reconnect
                          </button>
                        ) : (
                          <button
                            type="button"
                            aria-label={`Rescan ${src.name}`}
                            onClick={() => void rescanSource(src.id)}
                            className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl cursor-pointer"
                            style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                          >
                            <RefreshCw className="w-4 h-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`Remove ${src.name}`}
                          onClick={() => void removeSource(src.id, false)}
                          className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl cursor-pointer opacity-75 hover:opacity-100"
                          style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Storage Breakdown by Source & Book + Backup/Restore (Plan §9) */}
            <section
              className="rounded-3xl p-5 space-y-4"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-base font-semibold">
                  <HardDrive className="w-5 h-5" />
                  <span>Storage &amp; backup</span>
                </div>
                <span className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {formatBytes(storage.usage)}
                  {storage.quota > 0 ? ` of ${formatBytes(storage.quota)}` : ''}
                </span>
              </div>

              <div
                className="h-2 w-full rounded-full overflow-hidden"
                style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
              >
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${
                      storage.quota > 0
                        ? Math.min(100, Math.max(2, (storage.usage / storage.quota) * 100))
                        : 4
                    }%`,
                    backgroundColor: 'var(--md-primary)',
                  }}
                />
              </div>

              {/* Breakdown by source type */}
              <div className="grid grid-cols-3 gap-2 text-xs">
                <div
                  className="rounded-2xl p-3"
                  style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                >
                  <div style={{ color: 'var(--text-dim)' }}>App copies</div>
                  <div className="font-semibold tabular-nums mt-0.5">
                    {formatBytes(storageBreakdown.copiedBytes)}
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {storageBreakdown.copiedBooks.length} book{storageBreakdown.copiedBooks.length === 1 ? '' : 's'}
                  </div>
                </div>
                <div
                  className="rounded-2xl p-3"
                  style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                >
                  <div className="flex items-center gap-1" style={{ color: 'var(--text-dim)' }}>
                    <Smartphone className="w-3 h-3" /> Folder refs
                  </div>
                  <div className="font-semibold tabular-nums mt-0.5">
                    0 B copied
                  </div>
                  <div className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {storageBreakdown.folderBooks.length} ({formatBytes(storageBreakdown.folderBytes)})
                  </div>
                </div>
                <div
                  className="rounded-2xl p-3"
                  style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                >
                  <div className="flex items-center gap-1" style={{ color: 'var(--text-dim)' }}>
                    <Cloud className="w-3 h-3" /> Drive refs
                  </div>
                  <div className="font-semibold tabular-nums mt-0.5">
                    0 B copied
                  </div>
                  <div className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {storageBreakdown.driveBooks.length} ({formatBytes(storageBreakdown.driveBytes)})
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span style={{ color: 'var(--text-muted)' }}>
                  Today: <strong style={{ color: 'var(--md-on-surface)' }}>{formatHumanDuration(stats.todayMs)}</strong> · Streak:{' '}
                  <strong style={{ color: 'var(--md-on-surface)' }}>
                    {stats.streak} day{stats.streak === 1 ? '' : 's'}
                  </strong>
                </span>
                {!storage.persisted && (
                  <button
                    type="button"
                    onClick={() => void handleRequestPersist()}
                    className="inline-flex items-center gap-1.5 underline font-medium cursor-pointer"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Keep persistent</span>
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={async () => {
                    const json = await exportBackupJson();
                    triggerDownload(
                      `folio-backup-${new Date().toISOString().slice(0, 10)}.json`,
                      json,
                      'application/json'
                    );
                    showToast('Exported v2 metadata backup JSON');
                  }}
                  className="min-h-[44px] px-4 rounded-xl inline-flex items-center gap-2 text-xs font-semibold cursor-pointer"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  <Download className="w-4 h-4" />
                  <span>Backup JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() => restoreRef.current?.click()}
                  className="min-h-[44px] px-4 rounded-xl inline-flex items-center gap-2 text-xs font-semibold cursor-pointer"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  <Upload className="w-4 h-4" />
                  <span>Restore JSON</span>
                </button>
                <input
                  ref={restoreRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    try {
                      const res = await importBackupJson(await f.text());
                      await refreshLibrary();
                      showToast(
                        `Restored ${res.progressCount} books, ${res.bookmarkCount} marks & ${res.sourcesCount} sources`
                      );
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : 'Restore failed');
                    }
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <PWAInstallButton />
              </div>
            </section>
          </div>
        )}
      </main>

      {/* Modals */}
      {openSheet === 'import' && <ImportModal onClose={() => setOpenSheet(null)} />}
      {openSheet === 'settings' && (
        <SettingsSheet initialTab="display" onClose={() => setOpenSheet(null)} />
      )}
    </div>
  );
};
