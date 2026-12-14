import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowLeft,
  Check,
  Cloud,
  CornerDownRight,
  FastForward,
  Gauge,
  Heart,
  Play,
  RotateCcw,
  Search,
  Share2,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { db } from '../storage/db';
import { audioEngine } from '../audio/AudioEngine';
import { syncClock } from '../sync/SyncClock';
import { formatChapterDisplay } from '../import/grouping';
import { isBookFinished, useAppStore } from '../store/useAppStore';
import { formatHumanDuration, formatTimecode } from '../utils/format';
import type { Bookmark, Chapter, TrackRef } from '../types/models';

const SmallProgressRing: React.FC<{ fraction: number }> = ({ fraction }) => {
  const r = 9;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, fraction));
  return (
    <svg className="w-6 h-6 -rotate-90 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke="var(--border-subtle)"
        strokeWidth="2.5"
      />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke="var(--md-primary)"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - clamped)}
      />
    </svg>
  );
};

interface BookDetailProps {
  bookId: string;
}

/**
 * Dedicated Book Detail Page (Plan §8):
 * Cover (240px), serif title, author (hidden if unknown), metadata line,
 * progress bar, Continue/Listen again CTA, speed & skip intro/outro controls,
 * 2-line clamped expandable description, and virtualized Contents/Bookmarks tabs.
 */
export const BookDetail: React.FC<BookDetailProps> = ({ bookId }) => {
  const books = useAppStore((s) => s.books);
  const progressMap = useAppStore((s) => s.progressMap);
  const coverUrls = useAppStore((s) => s.coverUrls);
  const coverFullUrls = useAppStore((s) => s.coverFullUrls);
  const activeBookId = useAppStore((s) => s.activeBookId);
  const settings = useAppStore((s) => s.settings);
  const openBook = useAppStore((s) => s.openBook);
  const goToLibrary = useAppStore((s) => s.goToLibrary);
  const toggleFavorite = useAppStore((s) => s.toggleFavorite);
  const removeBook = useAppStore((s) => s.removeBook);
  const updateBookSkipMargins = useAppStore((s) => s.updateBookSkipMargins);
  const showToast = useAppStore((s) => s.showToast);

  const book = useMemo(() => books.find((b) => b.id === bookId) ?? null, [books, bookId]);
  const progress = progressMap[bookId];

  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [tracks, setTracks] = useState<TrackRef[]>([]);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [tab, setTab] = useState<'contents' | 'bookmarks'>('contents');
  const [searchTrack, setSearchTrack] = useState('');
  const [goToNum, setGoToNum] = useState('');
  const [descExpanded, setDescExpanded] = useState(false);
  const [skipPopoverOpen, setSkipPopoverOpen] = useState(false);
  const [introSec, setIntroSec] = useState(book?.skipIntroSec ?? 0);
  const [outroSec, setOutroSec] = useState(book?.skipOutroSec ?? 0);
  const [livePosMs, setLivePosMs] = useState(() =>
    activeBookId === bookId ? audioEngine.getCurrentMs() : progress?.positionMs ?? 0
  );

  const listParentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setIntroSec(book?.skipIntroSec ?? 0);
    setOutroSec(book?.skipOutroSec ?? 0);
  }, [book?.id, book?.skipIntroSec, book?.skipOutroSec]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      db.chapters.get(bookId),
      db.tracks.where('bookId').equals(bookId).sortBy('orderIndex'),
      db.bookmarks.where('bookId').equals(bookId).sortBy('startMs'),
    ]).then(([chapRec, trs, bms]) => {
      if (cancelled) return;
      setChapters(chapRec?.chapters ?? []);
      setTracks(trs);
      setBookmarks(bms);
    });
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  useEffect(() => {
    if (activeBookId !== bookId) {
      setLivePosMs(progress?.positionMs ?? 0);
      return;
    }
    setLivePosMs(audioEngine.getCurrentMs());
    return syncClock.subscribeTime((rawMs) => setLivePosMs(rawMs));
  }, [activeBookId, bookId, progress?.positionMs]);

  const completedSet = useMemo(
    () => new Set(progress?.completedChapters ?? []),
    [progress?.completedChapters]
  );

  const currentChapterIndex = useMemo(() => {
    if (chapters.length === 0) return 0;
    let idx = 0;
    for (let i = 0; i < chapters.length; i++) {
      if (chapters[i].startMs <= livePosMs) idx = i;
      else break;
    }
    return idx;
  }, [chapters, livePosMs]);

  const filteredChapters = useMemo(() => {
    const q = searchTrack.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter((c) => {
      const numStr = String(c.trackNo ?? c.index + 1);
      return c.title.toLowerCase().includes(q) || numStr.includes(q);
    });
  }, [chapters, searchTrack]);

  const rowVirtualizer = useVirtualizer({
    count: filteredChapters.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => 68,
    overscan: 10,
  });

  if (!book) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-8 text-center">
        <p className="text-base font-medium">Book not found</p>
        <button
          type="button"
          onClick={goToLibrary}
          className="mt-4 min-h-[48px] px-5 rounded-2xl text-sm font-medium cursor-pointer"
          style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
        >
          Back to library
        </button>
      </div>
    );
  }

  const coverUrl = coverFullUrls[book.id] || coverUrls[book.id];
  const finished = isBookFinished(book, progress);
  const posMs = activeBookId === book.id ? livePosMs : progress?.positionMs ?? 0;
  const pct = book.duration > 0 ? Math.min(100, (posMs / book.duration) * 100) : 0;
  const rate = progress?.rate ?? 1.0;
  const remainingMs = Math.max(0, book.duration - posMs) / Math.max(0.25, rate);
  const showAuthor =
    !!book.author && book.author.trim().length > 0 && book.author.toLowerCase() !== 'unknown author';
  const totalTrackCount = book.trackTotal || chapters.length || book.totalChapters || 1;
  const finishedCount = completedSet.size;

  const metaParts: string[] = [];
  if (book.year) metaParts.push(book.year);
  if (book.genre) metaParts.push(book.genre);
  metaParts.push(`${finishedCount} of ${totalTrackCount} finished`);
  metaParts.push(formatHumanDuration(book.duration));

  const jumpToCurrentRow = () => {
    const idx = filteredChapters.findIndex((c) => c.index === currentChapterIndex);
    if (idx >= 0) {
      rowVirtualizer.scrollToIndex(idx, { align: 'center' });
    }
  };

  const handleGoToNumber = (e: React.FormEvent) => {
    e.preventDefault();
    const n = parseInt(goToNum, 10);
    if (!Number.isFinite(n)) return;
    const matchIdx = filteredChapters.findIndex(
      (c) => (c.trackNo ?? c.index + 1) === n || c.index + 1 === n
    );
    if (matchIdx >= 0) {
      rowVirtualizer.scrollToIndex(matchIdx, { align: 'start' });
      setGoToNum('');
    } else {
      showToast(`Track #${n} not found`);
    }
  };

  const handleShare = async () => {
    const summary = `${book.title}${showAuthor ? ` by ${book.author}` : ''} — ${Math.round(pct)}% complete (${formatHumanDuration(book.duration)})`;
    try {
      if (navigator.share) {
        await navigator.share({ title: book.title, text: summary });
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(summary);
        showToast('Copied book summary');
      }
    } catch {
      // user cancelled share
    }
  };

  const handleSaveSkipMargins = async () => {
    await updateBookSkipMargins(book.id, introSec, outroSec);
    setSkipPopoverOpen(false);
    showToast(`Skip margins set: intro ${introSec}s · outro ${outroSec}s`);
  };

  return (
    <div className="h-full overflow-y-auto folio-scroll pb-28">
      {/* Top Action Bar */}
      <header
        className="sticky top-0 z-20 px-4 sm:px-6 h-16 flex items-center justify-between border-b"
        style={{
          backgroundColor: 'var(--md-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <button
          type="button"
          onClick={goToLibrary}
          className="min-h-[48px] px-3 -ml-2 rounded-2xl inline-flex items-center gap-2 text-sm font-medium cursor-pointer"
          style={{ color: 'var(--md-on-surface)' }}
        >
          <ArrowLeft className="w-5 h-5" />
          <span>Back</span>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void toggleFavorite(book.id)}
            aria-label={book.isFavorite ? 'Remove favorite' : 'Favorite'}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
          >
            <Heart className={`w-5 h-5 ${book.isFavorite ? 'fill-current' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => void handleShare()}
            aria-label="Share book info"
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
          >
            <Share2 className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => void removeBook(book.id)}
            aria-label={`Remove ${book.title}`}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
          >
            <Trash2 className="w-5 h-5 opacity-75" />
          </button>
        </div>
      </header>

      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* LEFT COLUMN: Cover, Metadata, Primary CTA, Description */}
        <div className="lg:col-span-5 space-y-5">
          <div
            className="w-[240px] h-[240px] mx-auto lg:mx-0 rounded-[24px] overflow-hidden"
            style={{ backgroundColor: 'var(--md-surface-container-high)' }}
          >
            {coverUrl ? (
              <img
                src={coverUrl}
                alt={book.title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center p-6 text-center">
                <span
                  className="text-xl font-semibold"
                  style={{ fontFamily: 'var(--font-lyrics)' }}
                >
                  {book.title}
                </span>
              </div>
            )}
          </div>

          <div className="space-y-1.5 text-center lg:text-left">
            <h1
              className="text-2xl sm:text-3xl font-semibold tracking-tight leading-tight"
              style={{ fontFamily: 'var(--font-lyrics)', textWrap: 'balance' }}
            >
              {book.title}
            </h1>
            {showAuthor && (
              <p className="text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
                {book.author}
              </p>
            )}
            <div
              className="text-xs tabular-nums flex flex-wrap items-center justify-center lg:justify-start gap-x-2 gap-y-1 pt-1"
              style={{ color: 'var(--text-dim)' }}
            >
              {metaParts.map((part, idx) => (
                <React.Fragment key={idx}>
                  {idx > 0 && <span aria-hidden="true">·</span>}
                  <span>{part}</span>
                </React.Fragment>
              ))}
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1">
                {book.sourceType === 'google-drive' ? (
                  <Cloud className="w-3.5 h-3.5" />
                ) : (
                  <Smartphone className="w-3.5 h-3.5" />
                )}
                <span>{book.sourceType === 'google-drive' ? 'Google Drive' : 'Device'}</span>
              </span>
            </div>
          </div>

          {/* Progress Bar */}
          <div className="space-y-1.5">
            <div
              className="h-1.5 w-full rounded-full overflow-hidden"
              style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
            >
              <div
                className="h-full rounded-full transition-[width] duration-300"
                style={{ width: `${pct}%`, backgroundColor: 'var(--md-primary)' }}
              />
            </div>
            <div
              className="flex items-center justify-between text-xs tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>{finished ? 'Finished' : `${Math.round(pct)}% complete`}</span>
              <span>
                {finished ? formatHumanDuration(book.duration) : `${formatHumanDuration(remainingMs)} left`}
              </span>
            </div>
          </div>

          {/* Primary Action Row: Continue / Listen again + Speed + Skip intro/outro */}
          <div className="flex flex-wrap items-center justify-center lg:justify-start gap-2.5">
            <button
              type="button"
              onClick={() => void openBook(book.id, true, finished ? 0 : undefined)}
              className="min-h-[48px] px-6 rounded-2xl inline-flex items-center gap-2 text-sm font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--md-primary)',
                color: 'var(--md-on-primary)',
              }}
            >
              {finished ? (
                <>
                  <RotateCcw className="w-4 h-4" />
                  <span>Listen again</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" />
                  <span>{posMs > 0 ? 'Continue' : 'Start listening'}</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => void openBook(book.id, false)}
              className="min-h-[48px] px-4 rounded-2xl inline-flex items-center gap-1.5 text-xs font-medium tabular-nums cursor-pointer"
              style={{
                backgroundColor: 'var(--md-surface-container-high)',
                color: 'var(--md-on-surface)',
              }}
            >
              <Gauge className="w-4 h-4" />
              <span>{rate.toFixed(2).replace(/\.00$/, '')}x</span>
            </button>

            <button
              type="button"
              onClick={() => setSkipPopoverOpen((v) => !v)}
              className="min-h-[48px] px-4 rounded-2xl inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: skipPopoverOpen
                  ? 'var(--md-secondary-container)'
                  : 'var(--md-surface-container-high)',
                color: skipPopoverOpen
                  ? 'var(--md-on-secondary-container)'
                  : 'var(--md-on-surface)',
              }}
            >
              <FastForward className="w-4 h-4" />
              <span>
                Skip intro
                {(book.skipIntroSec || book.skipOutroSec)
                  ? ` (${book.skipIntroSec ?? 0}s/${book.skipOutroSec ?? 0}s)`
                  : ''}
              </span>
            </button>
          </div>

          {/* Per-book Skip Intro / Outro inline panel (Plan §9) */}
          {skipPopoverOpen && (
            <div
              className="rounded-2xl p-4 space-y-3"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="text-xs font-semibold">Per-book chapter skip margins</div>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <label className="space-y-1">
                  <span style={{ color: 'var(--text-muted)' }}>Skip intro (sec)</span>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    value={introSec}
                    onChange={(e) => setIntroSec(Number(e.target.value) || 0)}
                    className="w-full h-11 rounded-xl px-3 tabular-nums border"
                    style={{
                      backgroundColor: 'var(--md-surface)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </label>
                <label className="space-y-1">
                  <span style={{ color: 'var(--text-muted)' }}>Skip ending (sec)</span>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    value={outroSec}
                    onChange={(e) => setOutroSec(Number(e.target.value) || 0)}
                    className="w-full h-11 rounded-xl px-3 tabular-nums border"
                    style={{
                      backgroundColor: 'var(--md-surface)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </label>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSkipPopoverOpen(false)}
                  className="min-h-[40px] px-3 rounded-xl text-xs font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveSkipMargins()}
                  className="min-h-[40px] px-4 rounded-xl text-xs font-semibold cursor-pointer"
                  style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                >
                  Save margins
                </button>
              </div>
            </div>
          )}

          {/* Missing tracks notice for partial multi-track sets */}
          {book.isPartial && book.missingTrackRanges && book.missingTrackRanges.length > 0 && (
            <div
              className="rounded-2xl p-3.5 text-xs"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                color: 'var(--text-muted)',
              }}
            >
              Partial set ({chapters.length} of {book.trackTotal} tracks found):{' '}
              {book.missingTrackRanges.slice(0, 3).join(', ')}
            </div>
          )}

          {/* 2-line clamped description with expand toggle */}
          {book.description && (
            <div className="space-y-1 text-left">
              <p
                className={`text-sm leading-relaxed ${descExpanded ? '' : 'line-clamp-2'}`}
                style={{ color: 'var(--text-muted)' }}
              >
                {book.description}
              </p>
              {book.description.length > 110 && (
                <button
                  type="button"
                  onClick={() => setDescExpanded((v) => !v)}
                  className="text-xs font-medium underline cursor-pointer"
                  style={{ color: 'var(--md-primary)' }}
                >
                  {descExpanded ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* RIGHT COLUMN: Virtualized Contents & Bookmarks Tabs */}
        <div
          className="lg:col-span-7 rounded-[24px] p-4 sm:p-5 flex flex-col min-h-[460px] max-h-[75vh]"
          style={{
            backgroundColor: 'var(--md-surface-container)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          {/* Tabs */}
          <div className="flex items-center justify-between gap-3 pb-3 border-b shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setTab('contents')}
                className="min-h-[42px] px-4 rounded-xl text-xs font-semibold cursor-pointer transition-colors"
                style={{
                  backgroundColor:
                    tab === 'contents' ? 'var(--md-secondary-container)' : 'transparent',
                  color:
                    tab === 'contents'
                      ? 'var(--md-on-secondary-container)'
                      : 'var(--text-muted)',
                }}
              >
                Contents ({chapters.length})
              </button>
              <button
                type="button"
                onClick={() => setTab('bookmarks')}
                className="min-h-[42px] px-4 rounded-xl text-xs font-semibold cursor-pointer transition-colors"
                style={{
                  backgroundColor:
                    tab === 'bookmarks' ? 'var(--md-secondary-container)' : 'transparent',
                  color:
                    tab === 'bookmarks'
                      ? 'var(--md-on-secondary-container)'
                      : 'var(--text-muted)',
                }}
              >
                Bookmarks ({bookmarks.length})
              </button>
            </div>

            {tab === 'contents' && chapters.length > 0 && (
              <button
                type="button"
                onClick={jumpToCurrentRow}
                className="min-h-[40px] px-3 rounded-xl inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                style={{
                  backgroundColor: 'var(--md-surface-container-high)',
                  color: 'var(--md-on-surface)',
                }}
              >
                <CornerDownRight className="w-3.5 h-3.5" />
                <span>Jump to current</span>
              </button>
            )}
          </div>

          {tab === 'contents' && (
            <>
              {/* Search & Go to track number bar */}
              <div className="py-3 flex items-center gap-2 shrink-0">
                <div className="relative flex-1 min-w-0">
                  <Search
                    className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    style={{ color: 'var(--text-dim)' }}
                  />
                  <input
                    type="search"
                    value={searchTrack}
                    onChange={(e) => setSearchTrack(e.target.value)}
                    placeholder="Search tracks..."
                    aria-label="Search tracks"
                    className="w-full h-11 rounded-xl pl-9 pr-3 text-xs border focus:outline-none"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
                <form onSubmit={handleGoToNumber} className="flex items-center gap-1.5 shrink-0">
                  <input
                    type="number"
                    min={1}
                    value={goToNum}
                    onChange={(e) => setGoToNum(e.target.value)}
                    placeholder="Go to no."
                    aria-label="Go to track number"
                    className="w-24 h-11 rounded-xl px-3 text-xs tabular-nums border focus:outline-none"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </form>
              </div>

              {/* Virtualized track list (handles 1,461+ tracks smoothly) */}
              <div
                ref={listParentRef}
                className="flex-1 min-h-0 overflow-y-auto folio-scroll relative"
              >
                <div
                  style={{
                    height: `${rowVirtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative',
                  }}
                >
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const chap = filteredChapters[vRow.index];
                    if (!chap) return null;
                    const tr = tracks[chap.index];
                    const isCurrent = chap.index === currentChapterIndex;
                    const isDone = completedSet.has(chap.index);
                    const dur = Math.max(1, chap.endMs - chap.startMs);
                    const inTrackMs = isCurrent ? Math.max(0, Math.min(dur, posMs - chap.startMs)) : 0;
                    const trackLeftMs = Math.max(0, dur - inTrackMs);
                    const cleaned = formatChapterDisplay(
                      chap.title,
                      settings.displayCleanChapterTitles
                    );
                    const displayNum = chap.trackNo ?? chap.index + 1;

                    return (
                      <button
                        key={vRow.key}
                        type="button"
                        disabled={chap.missing}
                        onClick={() => void openBook(book.id, true, chap.startMs)}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: `${vRow.size}px`,
                          transform: `translateY(${vRow.start}px)`,
                          backgroundColor: isCurrent
                            ? 'var(--md-secondary-container)'
                            : 'transparent',
                          color: isCurrent
                            ? 'var(--md-on-secondary-container)'
                            : 'var(--md-on-surface)',
                        }}
                        className="px-3 rounded-2xl flex items-center gap-3 text-left transition-colors cursor-pointer disabled:opacity-45"
                      >
                        <span
                          className="w-10 text-xs font-semibold tabular-nums text-right shrink-0"
                          style={{ opacity: isCurrent ? 1 : 0.65 }}
                        >
                          {displayNum}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium truncate">
                            {cleaned.prefix ? (
                              <>
                                <span className="opacity-65 mr-1.5">{cleaned.prefix}</span>
                                <span>{cleaned.title}</span>
                              </>
                            ) : (
                              cleaned.title
                            )}
                          </div>
                          <div
                            className="text-xs tabular-nums truncate mt-0.5"
                            style={{ opacity: 0.72 }}
                          >
                            {chap.missing ? (
                              'File missing from folder'
                            ) : isCurrent ? (
                              `At ${formatTimecode(inTrackMs)} · ${formatHumanDuration(trackLeftMs)} left`
                            ) : (
                              <>
                                {formatHumanDuration(dur)}
                                {tr?.lyrics ? ' · Lyrics' : ''}
                              </>
                            )}
                          </div>
                        </div>
                        <div className="shrink-0 flex items-center">
                          {isCurrent ? (
                            <SmallProgressRing fraction={inTrackMs / dur} />
                          ) : isDone ? (
                            <Check className="w-4 h-4 opacity-60" aria-label="Finished" />
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {tab === 'bookmarks' && (
            <div className="flex-1 min-h-0 overflow-y-auto folio-scroll pt-3 space-y-2.5">
              {bookmarks.length === 0 ? (
                <div className="text-center py-12 text-xs" style={{ color: 'var(--text-muted)' }}>
                  No bookmarks saved in this book yet.
                </div>
              ) : (
                bookmarks.map((bm) => (
                  <button
                    key={bm.id}
                    type="button"
                    onClick={() => void openBook(book.id, true, bm.startMs)}
                    className="w-full text-left rounded-2xl p-3.5 space-y-1.5 cursor-pointer"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div className="text-xs font-semibold tabular-nums" style={{ color: 'var(--md-primary)' }}>
                      {formatTimecode(bm.startMs, true)}
                    </div>
                    <div className="text-sm leading-relaxed">&ldquo;{bm.quote}&rdquo;</div>
                    {bm.note && (
                      <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {bm.note}
                      </div>
                    )}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
