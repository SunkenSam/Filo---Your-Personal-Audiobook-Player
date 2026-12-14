import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  BookmarkPlus,
  Check,
  Download,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Search as SearchIcon,
  Trash2,
} from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { syncClock } from '../sync/SyncClock';
import { wordIndex, type SearchHit } from '../sync/wordIndex';
import { formatChapterDisplay } from '../import/grouping';
import {
  exportBookmarksToCsv,
  exportBookmarksToMarkdown,
  triggerDownload,
} from '../storage/backup';
import { useAppStore, type RightPanelTab } from '../store/useAppStore';
import { formatHumanDuration, formatTimecode } from '../utils/format';

const TrackProgressRing: React.FC<{ fraction: number }> = ({ fraction }) => {
  const r = 8;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, fraction));
  return (
    <svg className="w-5 h-5 -rotate-90 shrink-0" viewBox="0 0 22 22" aria-hidden="true">
      <circle cx="11" cy="11" r={r} fill="none" stroke="var(--border-subtle)" strokeWidth="2.4" />
      <circle
        cx="11"
        cy="11"
        r={r}
        fill="none"
        stroke="var(--md-primary)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - clamped)}
      />
    </svg>
  );
};

export const SidePanel: React.FC<{ onSelectItem?: () => void }> = ({ onSelectItem }) => {
  const rightPanelTab = useAppStore((s) => s.rightPanelTab);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeChapterIndex = useAppStore((s) => s.activeChapterIndex);
  const activeBookmarks = useAppStore((s) => s.activeBookmarks);
  const progressMap = useAppStore((s) => s.progressMap);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const addBookmark = useAppStore((s) => s.addBookmark);
  const deleteBookmark = useAppStore((s) => s.deleteBookmark);
  const openQuoteCard = useAppStore((s) => s.openQuoteCard);
  const setActiveSearchQuery = useAppStore((s) => s.setActiveSearchQuery);
  const showToast = useAppStore((s) => s.showToast);

  const [chapterFilter, setChapterFilter] = useState('');
  const [jumpNum, setJumpNum] = useState('');
  const [livePosMs, setLivePosMs] = useState(() => audioEngine.getCurrentMs());

  const [searchInput, setSearchInput] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [hiddenSpoilers, setHiddenSpoilers] = useState(0);

  const chaptersParentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return syncClock.subscribeTime((rawMs) => setLivePosMs(rawMs));
  }, []);

  const completedSet = useMemo(() => {
    const prog = activeBook ? progressMap[activeBook.id] : undefined;
    return new Set(prog?.completedChapters ?? []);
  }, [activeBook, progressMap]);

  const filteredChapters = useMemo(() => {
    const q = chapterFilter.trim().toLowerCase();
    if (!q) return activeChapters;
    return activeChapters.filter((c) => {
      const num = String(c.trackNo ?? c.index + 1);
      return (
        c.title.toLowerCase().includes(q) ||
        num.includes(q) ||
        (c.volume?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [activeChapters, chapterFilter]);

  // Virtualized chapter list handles 1,461+ tracks at 60fps (Plan §7 & §8)
  const rowVirtualizer = useVirtualizer({
    count: filteredChapters.length,
    getScrollElement: () => chaptersParentRef.current,
    estimateSize: () => 60,
    overscan: 10,
  });

  // Scroll active chapter into view when opening tab
  useEffect(() => {
    if (rightPanelTab === 'chapters' && !chapterFilter && filteredChapters.length > 0) {
      const idx = filteredChapters.findIndex((c) => c.index === activeChapterIndex);
      if (idx >= 0) {
        rowVirtualizer.scrollToIndex(idx, { align: 'center' });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightPanelTab, activeBook?.id]);

  useEffect(() => {
    const q = searchInput.trim();
    setActiveSearchQuery(q);
    if (q.length < 2) {
      setSearchHits([]);
      setHiddenSpoilers(0);
      return;
    }
    let cancelled = false;
    const handle = window.setTimeout(async () => {
      setSearching(true);
      const res = await wordIndex.searchAllChunks(q, {
        spoilerGuard: settings.spoilerGuard,
        currentPosMs: audioEngine.getCurrentMs(),
      });
      if (!cancelled) {
        setSearchHits(res.hits);
        setHiddenSpoilers(res.hiddenSpoilerCount);
        setSearching(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [searchInput, settings.spoilerGuard, setActiveSearchQuery]);

  const handleBookmarkLastSentence = async () => {
    if (!activeBook) return;
    const syncedMs = syncClock.getSyncedTimeMs();
    const curIdx = wordIndex.locate(syncedMs);
    if (curIdx < 0) {
      await addBookmark({
        bookId: activeBook.id,
        startMs: audioEngine.getCurrentMs(),
        quote: `Bookmark at ${formatTimecode(audioEngine.getCurrentMs(), true)}`,
        colour: 'amber',
      });
      showToast('Saved bookmark');
      return;
    }
    const curSent = wordIndex.getSentenceBounds(curIdx);
    const prevSent =
      curSent && curSent.firstWord > 0
        ? wordIndex.getSentenceBounds(curSent.firstWord - 1)
        : curSent;
    const chosen = prevSent ?? curSent;
    if (chosen) {
      await addBookmark({
        bookId: activeBook.id,
        startMs: chosen.startMs,
        quote: chosen.text,
        colour: 'amber',
      });
      showToast('Bookmarked last sentence');
    }
  };

  const handleJumpNumber = (e: React.FormEvent) => {
    e.preventDefault();
    const n = parseInt(jumpNum, 10);
    if (!Number.isFinite(n)) return;
    const matchIdx = activeChapters.findIndex(
      (c) => (c.trackNo ?? c.index + 1) === n || c.index + 1 === n
    );
    if (matchIdx >= 0) {
      void audioEngine.jumpToChapter(matchIdx);
      setJumpNum('');
      onSelectItem?.();
    } else {
      showToast(`Chapter #${n} not found`);
    }
  };

  const tabs: Array<{ id: RightPanelTab; label: string }> = [
    { id: 'chapters', label: `Chapters (${activeChapters.length})` },
    { id: 'bookmarks', label: `Marks (${activeBookmarks.length})` },
    { id: 'search', label: 'Search' },
  ];

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Segmented tab selector */}
      <div
        className="flex items-center gap-1 p-1 rounded-2xl mx-4 mt-3 mb-3 shrink-0"
        style={{ backgroundColor: 'var(--md-surface-container-low)' }}
      >
        {tabs.map((tab) => {
          const active = rightPanelTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setRightPanelTab(tab.id)}
              className="flex-1 min-h-[38px] px-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
              style={{
                backgroundColor: active ? 'var(--md-secondary-container)' : 'transparent',
                color: active ? 'var(--md-on-secondary-container)' : 'var(--text-muted)',
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* VIRTUALIZED CHAPTERS TAB */}
      {rightPanelTab === 'chapters' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-4 pb-3 space-y-2 shrink-0">
            <div className="flex items-center gap-2">
              <input
                type="search"
                value={chapterFilter}
                onChange={(e) => setChapterFilter(e.target.value)}
                placeholder="Filter chapters..."
                aria-label="Filter chapters"
                className="flex-1 min-w-0 h-10 rounded-xl px-3 text-xs border focus:outline-none"
                style={{
                  backgroundColor: 'var(--md-surface-container-low)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
              <form onSubmit={handleJumpNumber} className="flex items-center shrink-0">
                <input
                  type="number"
                  min={1}
                  value={jumpNum}
                  onChange={(e) => setJumpNum(e.target.value)}
                  placeholder="#"
                  aria-label="Jump to chapter number"
                  className="w-16 h-10 rounded-xl px-2 text-xs text-center tabular-nums border focus:outline-none"
                  style={{
                    backgroundColor: 'var(--md-surface-container-low)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                />
              </form>
            </div>
            <label
              className="flex items-center justify-between text-xs cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>Snap chapter start to sentence</span>
              <input
                type="checkbox"
                checked={settings.snapChapterToSentence}
                onChange={(e) => updateSettings({ snapChapterToSentence: e.target.checked })}
                className="w-4 h-4 accent-current cursor-pointer"
              />
            </label>
          </div>

          <div
            ref={chaptersParentRef}
            className="flex-1 min-h-0 overflow-y-auto folio-scroll px-2 pb-6 relative"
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
                const isCurrent = chap.index === activeChapterIndex;
                const isDone = completedSet.has(chap.index);
                const dur = Math.max(1, chap.endMs - chap.startMs);
                const inTrackMs = isCurrent ? Math.max(0, Math.min(dur, livePosMs - chap.startMs)) : 0;
                const leftMs = Math.max(0, dur - inTrackMs);
                const cleaned = formatChapterDisplay(
                  chap.title,
                  settings.displayCleanChapterTitles
                );
                const numLabel = chap.trackNo ?? chap.index + 1;

                return (
                  <button
                    key={vRow.key}
                    type="button"
                    disabled={chap.missing}
                    onClick={() => {
                      void audioEngine.jumpToChapter(chap.index);
                      onSelectItem?.();
                    }}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                      backgroundColor: isCurrent ? 'var(--md-secondary-container)' : 'transparent',
                      color: isCurrent
                        ? 'var(--md-on-secondary-container)'
                        : 'var(--md-on-surface)',
                    }}
                    className="px-3 rounded-xl flex items-center gap-3 text-left transition-colors cursor-pointer disabled:opacity-45"
                  >
                    <span
                      className="w-8 text-xs font-medium tabular-nums shrink-0 text-right"
                      style={{ opacity: isCurrent ? 1 : 0.6 }}
                    >
                      {numLabel}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className={`text-sm truncate ${isCurrent ? 'font-semibold' : 'font-normal'}`}>
                        {cleaned.prefix ? (
                          <>
                            <span className="opacity-65 mr-1">{cleaned.prefix}</span>
                            <span>{cleaned.title}</span>
                          </>
                        ) : (
                          cleaned.title
                        )}
                      </div>
                      <div
                        className="text-[11px] tabular-nums truncate mt-0.5"
                        style={{ opacity: 0.7 }}
                      >
                        {chap.missing
                          ? 'Missing file'
                          : isCurrent
                          ? `At ${formatTimecode(inTrackMs)} · ${formatHumanDuration(leftMs)} left`
                          : `${formatTimecode(chap.startMs, true)} · ${formatHumanDuration(dur)}`}
                      </div>
                    </div>
                    <div className="shrink-0">
                      {isCurrent ? (
                        <TrackProgressRing fraction={inTrackMs / dur} />
                      ) : isDone ? (
                        <Check className="w-4 h-4 opacity-55" aria-label="Completed" />
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* BOOKMARKS TAB */}
      {rightPanelTab === 'bookmarks' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-4 pb-3 flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleBookmarkLastSentence()}
              className="flex-1 min-h-[42px] px-3 rounded-xl inline-flex items-center justify-center gap-2 text-xs font-semibold cursor-pointer"
              style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
            >
              <BookmarkPlus className="w-4 h-4 shrink-0" />
              <span>Last sentence</span>
            </button>

            {activeBookmarks.length > 0 && activeBook && (
              <>
                <button
                  type="button"
                  title="Export highlights as Markdown"
                  aria-label="Export highlights as Markdown"
                  onClick={() => {
                    const md = exportBookmarksToMarkdown(activeBook.title, activeBookmarks);
                    triggerDownload(`${activeBook.title}-highlights.md`, md, 'text/markdown');
                  }}
                  className="min-h-[42px] px-2.5 rounded-xl inline-flex items-center gap-1 text-xs cursor-pointer"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>MD</span>
                </button>
                <button
                  type="button"
                  title="Export highlights as CSV"
                  aria-label="Export highlights as CSV"
                  onClick={() => {
                    const csv = exportBookmarksToCsv(activeBookmarks);
                    triggerDownload(`${activeBook.title}-highlights.csv`, csv, 'text/csv');
                  }}
                  className="min-h-[42px] px-2.5 rounded-xl inline-flex items-center gap-1 text-xs cursor-pointer"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  <span>CSV</span>
                </button>
              </>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto folio-scroll px-3 pb-6 space-y-2">
            {activeBookmarks.length === 0 ? (
              <div className="text-center py-10 px-4">
                <p className="text-sm font-medium">No bookmarks yet</p>
                <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                  Tap &ldquo;Last sentence&rdquo;, press B, or long-press any word in Book mode to save a quote.
                </p>
              </div>
            ) : (
              activeBookmarks.map((bm) => {
                const colourHex =
                  bm.colour === 'amber'
                    ? '#f59e0b'
                    : bm.colour === 'emerald'
                    ? '#34d399'
                    : bm.colour === 'sky'
                    ? '#38bdf8'
                    : bm.colour === 'rose'
                    ? '#fb7185'
                    : 'var(--border-subtle)';
                return (
                  <div
                    key={bm.id}
                    className="rounded-2xl p-3 space-y-2"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          audioEngine.seekMs(bm.startMs, true);
                          onSelectItem?.();
                        }}
                        className="inline-flex items-center gap-2 text-xs font-semibold tabular-nums hover:underline cursor-pointer"
                      >
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: colourHex }}
                        />
                        <span>{formatTimecode(bm.startMs, true)}</span>
                      </button>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          aria-label="Create quote image card"
                          title="Share quote card"
                          onClick={() => openQuoteCard(bm)}
                          className="w-8 h-8 flex items-center justify-center rounded-lg cursor-pointer"
                        >
                          <ImageIcon className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label="Delete bookmark"
                          onClick={() => void deleteBookmark(bm.id)}
                          className="w-8 h-8 flex items-center justify-center rounded-lg opacity-70 hover:opacity-100 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        audioEngine.seekMs(bm.startMs, true);
                        onSelectItem?.();
                      }}
                      className="block w-full text-left text-xs leading-relaxed cursor-pointer"
                    >
                      &ldquo;{bm.quote}&rdquo;
                    </button>

                    {bm.note && (
                      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {bm.note}
                      </p>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* SEARCH TAB */}
      {rightPanelTab === 'search' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-4 pb-3 space-y-2.5 shrink-0">
            <div className="relative">
              <SearchIcon
                className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--text-dim)' }}
              />
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search loaded transcripts..."
                aria-label="Search transcript"
                className="w-full h-10 rounded-xl pl-9 pr-3 text-xs border focus:outline-none"
                style={{
                  backgroundColor: 'var(--md-surface-container-low)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <button
              type="button"
              onClick={() => updateSettings({ spoilerGuard: !settings.spoilerGuard })}
              className="w-full min-h-[38px] px-3 rounded-xl flex items-center justify-between text-xs cursor-pointer"
              style={{ backgroundColor: 'var(--md-surface-container-low)' }}
            >
              <span className="inline-flex items-center gap-2">
                {settings.spoilerGuard ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                <span>Spoiler guard</span>
              </span>
              <span style={{ color: 'var(--text-muted)' }}>
                {settings.spoilerGuard ? 'Hiding ahead' : 'Showing all'}
              </span>
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto folio-scroll px-3 pb-6 space-y-2">
            {searching && (
              <p className="text-xs text-center py-6" style={{ color: 'var(--text-muted)' }}>
                Searching across chapters...
              </p>
            )}

            {!searching && searchInput.trim().length >= 2 && searchHits.length === 0 && (
              <div className="text-center py-8 px-4 space-y-2">
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  No matches found{settings.spoilerGuard ? ' before your current position' : ''}.
                </p>
                {hiddenSpoilers > 0 && (
                  <button
                    type="button"
                    onClick={() => updateSettings({ spoilerGuard: false })}
                    className="text-xs underline cursor-pointer"
                  >
                    Reveal {hiddenSpoilers} result{hiddenSpoilers === 1 ? '' : 's'} ahead
                  </button>
                )}
              </div>
            )}

            {!searching && hiddenSpoilers > 0 && searchHits.length > 0 && (
              <div
                className="rounded-xl px-3 py-2 text-xs flex items-center justify-between"
                style={{ backgroundColor: 'var(--md-surface-container-low)', color: 'var(--text-muted)' }}
              >
                <span>{hiddenSpoilers} ahead hidden</span>
                <button
                  type="button"
                  onClick={() => updateSettings({ spoilerGuard: false })}
                  className="underline cursor-pointer"
                >
                  Show
                </button>
              </div>
            )}

            {searchHits.map((hit) => (
              <button
                key={`${hit.globalWordIndex}-${hit.startMs}`}
                type="button"
                onClick={() => {
                  const offset = activeBook?.offsetMs || 0;
                  audioEngine.seekMs(Math.max(0, hit.startMs - offset), true);
                  onSelectItem?.();
                }}
                className="w-full text-left rounded-2xl p-3 cursor-pointer"
                style={{ backgroundColor: 'var(--md-surface-container-low)' }}
              >
                <div className="flex items-center justify-between text-[11px] mb-1" style={{ color: 'var(--text-dim)' }}>
                  <span className="truncate pr-2">
                    Ch {hit.chapterIndex + 1} · {hit.chapterTitle}
                  </span>
                  <span className="tabular-nums shrink-0">
                    {formatTimecode(hit.startMs, true)}
                  </span>
                </div>
                <p className="text-xs leading-relaxed">{hit.snippet}</p>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
