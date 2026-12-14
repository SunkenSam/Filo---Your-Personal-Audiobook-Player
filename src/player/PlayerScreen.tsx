import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  Cloud,
  Headphones,
  Heart,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RotateCcw,
  Smartphone,
  Type,
  X,
} from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { sleepTimer, type SleepTimerSnapshot } from '../audio/sleepTimer';
import { signInGoogleDrive } from '../drive/auth';
import { formatChapterDisplay } from '../import/grouping';
import { syncClock } from '../sync/SyncClock';
import { isBookFinished, useAppStore } from '../store/useAppStore';
import { LyricsView } from '../reader/LyricsView';
import { BookView } from '../reader/BookView';
import { Timeline } from './Timeline';
import { Transport } from './Transport';
import { SidePanel } from './SidePanel';
import { SpeedSheet } from './SpeedSheet';
import { SleepSheet } from './SleepSheet';
import { SettingsSheet } from './SettingsSheet';
import { QuoteCardModal } from './QuoteCardModal';
import { PWAInstallButton } from '../pwa/PWAInstallButton';
import { computeTimeMetrics, formatBytes, formatHumanDuration } from '../utils/format';

export const PlayerScreen: React.FC = () => {
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeChapterIndex = useAppStore((s) => s.activeChapterIndex);
  const books = useAppStore((s) => s.books);
  const progressMap = useAppStore((s) => s.progressMap);
  const coverUrls = useAppStore((s) => s.coverUrls);
  const coverFullUrls = useAppStore((s) => s.coverFullUrls);
  const rate = useAppStore((s) => s.rate);
  const settings = useAppStore((s) => s.settings);
  const permissionBanner = useAppStore((s) => s.permissionBanner);
  const bookEndedPromptBookId = useAppStore((s) => s.bookEndedPromptBookId);

  const updateSettings = useAppStore((s) => s.updateSettings);
  const goToLibrary = useAppStore((s) => s.goToLibrary);
  const openBook = useAppStore((s) => s.openBook);
  const openBookDetail = useAppStore((s) => s.openBookDetail);
  const toggleFavorite = useAppStore((s) => s.toggleFavorite);
  const reconnectSource = useAppStore((s) => s.reconnectSource);
  const clearPermissionBanner = useAppStore((s) => s.clearPermissionBanner);
  const dismissBookEndedPrompt = useAppStore((s) => s.dismissBookEndedPrompt);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const openSheet = useAppStore((s) => s.openSheet);
  const setOpenSheet = useAppStore((s) => s.setOpenSheet);
  const focusMode = useAppStore((s) => s.focusMode);
  const setFocusMode = useAppStore((s) => s.setFocusMode);
  const showToast = useAppStore((s) => s.showToast);

  const [containerWidth, setContainerWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1200
  );
  const [livePosMs, setLivePosMs] = useState(() => audioEngine.getCurrentMs());
  const [focusOverlayVisible, setFocusOverlayVisible] = useState(true);
  const [sleepSnap, setSleepSnap] = useState<SleepTimerSnapshot>(() =>
    sleepTimer.getSnapshot(audioEngine.getCurrentMs(), audioEngine.getRate())
  );
  const [focusSkipToast, setFocusSkipToast] = useState<string | null>(null);
  const [phoneShowCover, setPhoneShowCover] = useState(false);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const focusFadeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setContainerWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return syncClock.subscribeTime((rawMs) => {
      setLivePosMs(rawMs);
    });
  }, []);

  useEffect(() => {
    return sleepTimer.subscribe(setSleepSnap);
  }, []);

  const revealFocusOverlay = () => {
    setFocusOverlayVisible(true);
    if (focusFadeTimerRef.current !== null) clearTimeout(focusFadeTimerRef.current);
    focusFadeTimerRef.current = window.setTimeout(() => {
      setFocusOverlayVisible(false);
    }, 4000);
  };

  useEffect(() => {
    if (focusMode) {
      revealFocusOverlay();
    } else {
      if (focusFadeTimerRef.current !== null) clearTimeout(focusFadeTimerRef.current);
      setFocusOverlayVisible(true);
    }
    return () => {
      if (focusFadeTimerRef.current !== null) clearTimeout(focusFadeTimerRef.current);
    };
  }, [focusMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        void audioEngine.togglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) audioEngine.previousChapter();
        else audioEngine.skipBySeconds(-settings.skipBackSec);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) audioEngine.nextChapter();
        else audioEngine.skipBySeconds(settings.skipForwardSec);
      } else if (e.key === '[') {
        e.preventDefault();
        audioEngine.setRate(rate - 0.05);
      } else if (e.key === ']') {
        e.preventDefault();
        audioEngine.setRate(rate + 0.05);
      } else if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        if (activeBook) {
          void useAppStore.getState().addBookmark({
            bookId: activeBook.id,
            startMs: audioEngine.getCurrentMs(),
            quote: `Bookmark at Chapter ${activeChapterIndex + 1}`,
            colour: 'amber',
          });
          showToast('Saved bookmark');
        }
      } else if (e.key === '/') {
        e.preventDefault();
        setRightPanelTab('search');
        if (containerWidth >= 1000) setRightPanelOpen(true);
        else setOpenSheet('panel-sheet');
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setFocusMode(!focusMode);
      } else if (e.key === 'Escape') {
        if (openSheet) setOpenSheet(null);
        else if (focusMode) setFocusMode(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeBook,
    activeChapterIndex,
    containerWidth,
    focusMode,
    openSheet,
    rate,
    setFocusMode,
    setOpenSheet,
    setRightPanelOpen,
    setRightPanelTab,
    settings.skipBackSec,
    settings.skipForwardSec,
    showToast,
  ]);

  if (!activeBook) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-8 text-center">
        <p className="text-base font-medium">No audiobook selected</p>
        <button
          type="button"
          onClick={goToLibrary}
          className="mt-4 min-h-[48px] px-5 rounded-2xl text-sm font-semibold cursor-pointer"
          style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
        >
          Open Library
        </button>
      </div>
    );
  }

  const isLandscapeTablet = containerWidth >= 1000;
  const isPortraitTablet = containerWidth >= 600 && containerWidth < 1000;
  const isPhone = containerWidth < 600;

  const coverUrl = coverFullUrls[activeBook.id] || coverUrls[activeBook.id] || null;
  const currentChapter = activeChapters[activeChapterIndex] ?? {
    index: 0,
    title: activeBook.title,
    startMs: 0,
    endMs: activeBook.duration,
  };

  const cleanedChapter = formatChapterDisplay(
    currentChapter.title,
    settings.displayCleanChapterTitles
  );
  const displayTrackNum = currentChapter.trackNo ?? activeChapterIndex + 1;
  const displayTrackTotal = activeBook.trackTotal || activeChapters.length || 1;
  const showAuthor =
    !!activeBook.author &&
    activeBook.author.trim().length > 0 &&
    activeBook.author.toLowerCase() !== 'unknown author';

  const metrics = computeTimeMetrics(
    livePosMs,
    activeBook.duration || 1,
    currentChapter.startMs,
    currentChapter.endMs,
    rate,
    settings.showSpeedAdjustedTime
  );

  // Source footer parts with Drive cloud / Device icon (Plan §4 & §7)
  const fileInfoParts: string[] = [];
  if (activeBook.audioCodec) fileInfoParts.push(activeBook.audioCodec);
  if (activeBook.sampleRate) {
    fileInfoParts.push(`${(activeBook.sampleRate / 1000).toFixed(1).replace(/\.0$/, '')} kHz`);
  }
  if (activeBook.audioSize > 0) fileInfoParts.push(formatBytes(activeBook.audioSize));

  const isDriveSource = activeBook.sourceType === 'google-drive';

  const sourceFooter = (
    <div
      className="pt-2 border-t text-[11px] flex items-center justify-center gap-1.5 tabular-nums truncate"
      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-dim)' }}
    >
      {isDriveSource ? (
        <Cloud className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <Smartphone className="w-3.5 h-3.5 shrink-0" />
      )}
      <span className="truncate">
        {isDriveSource ? 'Google Drive' : activeBook.sourceLabel || 'Device'}
        {fileInfoParts.length > 0 ? ` · ${fileInfoParts.join(' · ')}` : ''}
        {activeBook.isEstimatedTiming ? ' · Estimated word times' : ''}
      </span>
    </div>
  );

  const handleToggleList = () => {
    if (isLandscapeTablet) setRightPanelOpen(!rightPanelOpen);
    else setOpenSheet('panel-sheet');
  };

  const handleFocusDoubleTapSkip = (dir: 'back' | 'forward') => {
    const sec = dir === 'back' ? -settings.skipBackSec : settings.skipForwardSec;
    audioEngine.skipBySeconds(sec);
    setFocusSkipToast(dir === 'back' ? `-${settings.skipBackSec} s` : `+${settings.skipForwardSec} s`);
    window.setTimeout(() => setFocusSkipToast(null), 700);
  };

  const handleReconnectInPlayer = async () => {
    if (!permissionBanner) return;
    if (permissionBanner.kind === 'device-folder' && permissionBanner.sourceId) {
      const ok = await reconnectSource(permissionBanner.sourceId);
      if (ok) void audioEngine.play();
    } else if (permissionBanner.kind === 'google-drive') {
      try {
        await signInGoogleDrive(settings.driveClientId);
        clearPermissionBanner();
        showToast('Reconnected Google Drive');
        void audioEngine.play();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Google Drive sign-in failed');
      }
    }
  };

  const nextSuggestedBook = books.find(
    (b) => b.id !== activeBook.id && !isBookFinished(b, progressMap[b.id])
  );

  const modeToggle = (
    <div
      className="inline-flex items-center p-0.5 rounded-xl shrink-0"
      style={{ backgroundColor: 'var(--md-surface-container-high)' }}
    >
      <button
        type="button"
        onClick={() => updateSettings({ readingMode: 'lyrics' })}
        className="min-h-[34px] px-3 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
        style={{
          backgroundColor:
            settings.readingMode === 'lyrics' ? 'var(--md-secondary-container)' : 'transparent',
          color:
            settings.readingMode === 'lyrics'
              ? 'var(--md-on-secondary-container)'
              : 'var(--text-muted)',
        }}
      >
        Lyrics
      </button>
      <button
        type="button"
        onClick={() => updateSettings({ readingMode: 'book' })}
        className="min-h-[34px] px-3 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
        style={{
          backgroundColor:
            settings.readingMode === 'book' ? 'var(--md-secondary-container)' : 'transparent',
          color:
            settings.readingMode === 'book'
              ? 'var(--md-on-secondary-container)'
              : 'var(--text-muted)',
        }}
      >
        Book
      </button>
    </div>
  );

  const readerBody =
    settings.readingMode === 'lyrics' ? (
      <LyricsView
        onCenterTap={focusMode ? revealFocusOverlay : undefined}
        onDoubleTapSkip={focusMode ? handleFocusDoubleTapSkip : undefined}
      />
    ) : (
      <BookView
        onCenterTap={focusMode ? revealFocusOverlay : undefined}
        onDoubleTapSkip={focusMode ? handleFocusDoubleTapSkip : undefined}
      />
    );

  // FOCUS MODE
  if (focusMode) {
    return (
      <div ref={shellRef} className="player-shell relative h-full w-full flex flex-col overflow-hidden">
        {readerBody}

        {focusSkipToast && (
          <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center">
            <div
              className="rounded-2xl px-5 py-3 text-lg font-semibold tabular-nums"
              style={{
                backgroundColor: 'var(--md-surface-container-high)',
                color: 'var(--md-on-surface)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {focusSkipToast}
            </div>
          </div>
        )}

        <div
          className={`fixed top-0 inset-x-0 z-30 flex items-center justify-between px-4 py-3 transition-opacity duration-300 ${
            focusOverlayVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          style={{ backgroundColor: 'var(--md-surface-container-low)' }}
        >
          <div className="min-w-0 pr-3">
            <div className="text-sm font-semibold truncate">{cleanedChapter.title}</div>
            <div className="text-xs truncate tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {activeBook.title} · Ch {displayTrackNum} / {displayTrackTotal}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {modeToggle}
            <button
              type="button"
              aria-label="Appearance settings"
              onClick={() => setOpenSheet('settings')}
              className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
            >
              <Type className="w-4 h-4" />
            </button>
            <button
              type="button"
              aria-label="Exit focus mode"
              onClick={() => setFocusMode(false)}
              className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
            >
              <Minimize2 className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div
          className={`fixed bottom-2 inset-x-0 z-30 px-5 pb-3 pt-4 border-t transition-opacity duration-300 ${
            focusOverlayVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          style={{
            backgroundColor: 'var(--md-surface-container-low)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <div className="max-w-lg mx-auto space-y-2">
            <Timeline compact />
            <Transport onToggleTranscriptList={() => setOpenSheet('panel-sheet')} showVolume={false} compact />
          </div>
        </div>

        <div
          className="fixed bottom-0 inset-x-0 h-[3px] z-30"
          style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
        >
          <div
            className="h-full transition-[width] duration-200"
            style={{ width: `${metrics.percent}%`, backgroundColor: 'var(--md-primary)' }}
          />
        </div>

        {openSheet === 'speed' && <SpeedSheet onClose={() => setOpenSheet(null)} />}
        {openSheet === 'sleep' && <SleepSheet onClose={() => setOpenSheet(null)} />}
        {openSheet === 'settings' && <SettingsSheet initialTab="display" onClose={() => setOpenSheet(null)} />}
        {openSheet === 'audio' && <SettingsSheet initialTab="audio" onClose={() => setOpenSheet(null)} />}
        {openSheet === 'quote-card' && <QuoteCardModal onClose={() => setOpenSheet(null)} />}
        {openSheet === 'panel-sheet' && (
          <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/60"
            onClick={() => setOpenSheet(null)}
          >
            <div
              className="w-full max-w-2xl h-[78vh] rounded-t-[28px] flex flex-col overflow-hidden"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                borderTop: '1px solid var(--border-subtle)',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-5 pt-3 pb-1">
                <div className="w-10 h-1 rounded-full opacity-30 bg-current mx-auto" />
                <button
                  type="button"
                  aria-label="Close panel"
                  onClick={() => setOpenSheet(null)}
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <SidePanel onSelectItem={() => setOpenSheet(null)} />
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={shellRef} className="player-shell relative h-full w-full overflow-hidden">
      {sleepSnap.mode !== 'off' && settings.dimDuringSleep && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-20 bg-black/45 transition-opacity duration-700"
        />
      )}

      {/* Permission / Drive Sign-in Banner inside Player */}
      {permissionBanner && (
        <div
          className="fixed top-4 left-1/2 -translate-x-1/2 z-40 w-[92%] max-w-lg rounded-2xl px-4 py-3 flex items-center justify-between gap-3"
          style={{
            backgroundColor: 'var(--md-primary-container)',
            color: 'var(--md-on-primary-container)',
          }}
        >
          <span className="text-xs font-medium">{permissionBanner.message}</span>
          <button
            type="button"
            onClick={() => void handleReconnectInPlayer()}
            className="min-h-[38px] px-3.5 rounded-xl text-xs font-semibold shrink-0 cursor-pointer"
            style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
          >
            {permissionBanner.kind === 'google-drive' ? 'Sign in' : 'Reconnect'}
          </button>
        </div>
      )}

      {/* LAYOUT 1: LANDSCAPE TABLET / DESKTOP (>= 1000px) */}
      {isLandscapeTablet && (
        <div
          className="h-full w-full grid transition-[grid-template-columns] duration-200"
          style={{
            gridTemplateColumns: rightPanelOpen
              ? 'minmax(320px, 352px) minmax(0, 1fr) minmax(280px, 320px)'
              : 'minmax(320px, 352px) minmax(0, 1fr) 0px',
          }}
        >
          {/* LEFT COLUMN */}
          <aside
            className="h-full min-h-0 flex flex-col justify-between px-5 py-3.5 border-r overflow-y-auto folio-scroll"
            style={{
              backgroundColor: 'var(--md-surface-container-low)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-1 shrink-0">
              <button
                type="button"
                onClick={goToLibrary}
                aria-label="Back to library"
                title="Back"
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
              >
                <ChevronDown className="w-5 h-5" strokeWidth={1.75} />
              </button>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setOpenSheet('audio')}
                  aria-label="Audio settings"
                  className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
                >
                  <Headphones className="w-5 h-5" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  onClick={() => void toggleFavorite(activeBook.id)}
                  aria-label={activeBook.isFavorite ? 'Remove favorite' : 'Favorite book'}
                  className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
                >
                  <Heart
                    className={`w-5 h-5 ${activeBook.isFavorite ? 'fill-current' : ''}`}
                    strokeWidth={1.75}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => setOpenSheet('settings')}
                  aria-label="More settings"
                  className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
                >
                  <MoreHorizontal className="w-5 h-5" strokeWidth={1.75} />
                </button>
              </div>
            </div>

            {/* Cover + Vertical Progress + Book Info */}
            <div className="my-3 flex flex-col items-center">
              <div className="flex items-stretch gap-3 w-full max-w-[260px]">
                <button
                  type="button"
                  onClick={() => openBookDetail(activeBook.id)}
                  className="relative flex-1 aspect-square rounded-[20px] overflow-hidden cursor-pointer"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  {coverUrl ? (
                    <img
                      src={coverUrl}
                      alt={activeBook.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center p-5 text-center">
                      <span
                        className="text-lg font-semibold leading-snug"
                        style={{ fontFamily: 'var(--font-lyrics)' }}
                      >
                        {activeBook.title}
                      </span>
                    </div>
                  )}
                </button>

                <div
                  className="w-1.5 rounded-full overflow-hidden flex flex-col justify-end"
                  style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
                  aria-hidden="true"
                >
                  <div
                    className="w-full rounded-full transition-[height] duration-300"
                    style={{
                      height: `${metrics.percent}%`,
                      backgroundColor: 'var(--md-primary)',
                    }}
                  />
                </div>
              </div>

              <div className="w-full mt-4 space-y-1">
                <h1
                  className="text-lg font-semibold leading-snug line-clamp-2"
                  style={{ fontFamily: 'var(--font-lyrics)' }}
                >
                  {activeBook.title}
                </h1>
                {showAuthor && (
                  <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                    {activeBook.author}
                  </p>
                )}
                <div
                  className="pt-1 flex items-center gap-2 text-xs tabular-nums"
                  style={{ color: 'var(--text-dim)' }}
                >
                  <span>
                    Ch {displayTrackNum} / {displayTrackTotal}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{Math.round(metrics.percent)}%</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{formatHumanDuration(metrics.bookRemainingMs)} left</span>
                </div>
              </div>
            </div>

            {/* Bottom Controls + Source Footer */}
            <div className="space-y-3 shrink-0">
              <Timeline />
              <Transport
                onToggleTranscriptList={handleToggleList}
                showChapterRow
                showVolume
              />
              {sourceFooter}
            </div>
          </aside>

          {/* CENTER COLUMN: Transcript */}
          <main className="h-full min-h-0 min-w-0 flex flex-col">
            <header
              className="flex items-center justify-between gap-3 px-6 py-3 border-b shrink-0"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold truncate">{cleanedChapter.title}</div>
                <div className="text-xs truncate tabular-nums" style={{ color: 'var(--text-dim)' }}>
                  {cleanedChapter.prefix || `Chapter ${displayTrackNum}`} of {displayTrackTotal}
                  {activeBook.offsetMs ? ` · Sync ${activeBook.offsetMs > 0 ? '+' : ''}${activeBook.offsetMs} ms` : ''}
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <PWAInstallButton compact onlyWhenPromptable />
                {modeToggle}
                <button
                  type="button"
                  onClick={() => audioEngine.replayCurrentSentence()}
                  aria-label="Replay current sentence"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  onClick={() => setOpenSheet('settings')}
                  aria-label="Typography and theme settings"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-sm font-semibold cursor-pointer"
                >
                  Aa
                </button>
                <button
                  type="button"
                  onClick={() => setFocusMode(true)}
                  aria-label="Enter focus mode"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
                >
                  <Maximize2 className="w-4 h-4" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  onClick={() => setRightPanelOpen(!rightPanelOpen)}
                  aria-label={rightPanelOpen ? 'Hide side panel' : 'Show side panel'}
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
                >
                  {rightPanelOpen ? (
                    <PanelRightClose className="w-4 h-4" strokeWidth={1.75} />
                  ) : (
                    <PanelRightOpen className="w-4 h-4" strokeWidth={1.75} />
                  )}
                </button>
              </div>
            </header>

            {readerBody}
          </main>

          {/* RIGHT COLUMN */}
          <aside
            className="h-full min-h-0 overflow-hidden border-l"
            style={{
              backgroundColor: 'var(--md-surface-container-low)',
              borderColor: rightPanelOpen ? 'var(--border-subtle)' : 'transparent',
            }}
          >
            {rightPanelOpen && <SidePanel />}
          </aside>
        </div>
      )}

      {/* LAYOUT 2: PORTRAIT TABLET & PHONE (< 1000px) */}
      {(isPortraitTablet || isPhone) && (
        <div className="h-full w-full flex flex-col">
          <header
            className="flex items-center justify-between gap-2 px-3 sm:px-5 py-2 border-b shrink-0"
            style={{
              backgroundColor: 'var(--md-surface-container-low)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <button
                type="button"
                onClick={goToLibrary}
                aria-label="Back to library"
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl shrink-0 cursor-pointer"
              >
                <ChevronDown className="w-5 h-5" strokeWidth={1.75} />
              </button>

              <button
                type="button"
                onClick={() => isPhone && setPhoneShowCover((v) => !v)}
                className="flex items-center gap-2.5 min-w-0 text-left cursor-pointer"
              >
                <div
                  className="w-9 h-9 rounded-xl overflow-hidden shrink-0"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  {coverUrl && (
                    <img
                      src={coverUrl}
                      alt={activeBook.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  )}
                </div>
                <div className="min-w-0">
                  <div
                    className="text-xs sm:text-sm font-semibold truncate"
                    style={{ fontFamily: 'var(--font-lyrics)' }}
                  >
                    {activeBook.title}
                  </div>
                  <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    Ch {displayTrackNum} / {displayTrackTotal}
                    {showAuthor ? ` · ${activeBook.author}` : ''}
                  </div>
                </div>
              </button>
            </div>

            <div className="flex items-center gap-0.5 shrink-0">
              <PWAInstallButton compact onlyWhenPromptable />
              {!isPhone && modeToggle}
              <button
                type="button"
                onClick={() => setOpenSheet('audio')}
                aria-label="Audio settings"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
              >
                <Headphones className="w-4 h-4" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                onClick={() => setOpenSheet('settings')}
                aria-label="Display settings"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-xs font-semibold cursor-pointer"
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => setFocusMode(true)}
                aria-label="Focus mode"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
              >
                <Maximize2 className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>
          </header>

          {isPhone && phoneShowCover ? (
            <div className="flex-1 min-h-0 flex flex-col items-center justify-center px-6 py-4">
              <div className="flex items-stretch gap-3 w-full max-w-[260px]">
                <div
                  className="flex-1 aspect-square rounded-[20px] overflow-hidden"
                  style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                >
                  {coverUrl && (
                    <img
                      src={coverUrl}
                      alt={activeBook.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  )}
                </div>
                <div
                  className="w-1.5 rounded-full overflow-hidden flex flex-col justify-end"
                  style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
                >
                  <div
                    className="w-full rounded-full"
                    style={{ height: `${metrics.percent}%`, backgroundColor: 'var(--md-primary)' }}
                  />
                </div>
              </div>
              <div className="mt-4 text-center space-y-1">
                <div className="text-xs font-medium tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  Ch {displayTrackNum} / {displayTrackTotal} · {Math.round(metrics.percent)}% ·{' '}
                  {formatHumanDuration(metrics.bookRemainingMs)} left
                </div>
                <button
                  type="button"
                  onClick={() => setPhoneShowCover(false)}
                  className="text-xs underline cursor-pointer"
                  style={{ color: 'var(--md-primary)' }}
                >
                  Back to transcript
                </button>
              </div>
            </div>
          ) : (
            <main className="flex-1 min-h-0 flex flex-col">{readerBody}</main>
          )}

          <footer
            className="px-4 sm:px-8 pt-2.5 pb-3 border-t shrink-0"
            style={{
              backgroundColor: 'var(--md-surface-container-low)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="max-w-xl mx-auto space-y-2">
              <Transport
                onToggleTranscriptList={handleToggleList}
                showChapterRow
                showVolume={!isPhone}
                compact={isPhone}
              />
              <Timeline compact={isPhone} />
              {sourceFooter}
            </div>
          </footer>
        </div>
      )}

      {/* NEXT-BOOK PROMPT AT END OF BOOK (Plan §9) */}
      {bookEndedPromptBookId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
          onClick={dismissBookEndedPrompt}
        >
          <div
            role="dialog"
            aria-label="Book finished"
            className="w-full max-w-md rounded-[24px] p-6 space-y-4"
            style={{
              backgroundColor: 'var(--md-surface-container)',
              color: 'var(--md-on-surface)',
              border: '1px solid var(--border-subtle)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1">
              <div className="text-xs font-semibold" style={{ color: 'var(--md-primary)' }}>
                Finished audiobook
              </div>
              <h3
                className="text-xl font-semibold"
                style={{ fontFamily: 'var(--font-lyrics)' }}
              >
                {activeBook.title}
              </h3>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                You reached the end of this audiobook.
              </p>
            </div>

            {nextSuggestedBook && (
              <div
                className="rounded-2xl p-3.5 flex items-center justify-between gap-3"
                style={{ backgroundColor: 'var(--md-surface-container-low)' }}
              >
                <div className="min-w-0">
                  <div className="text-[11px]" style={{ color: 'var(--text-dim)' }}>
                    Up next in your library
                  </div>
                  <div
                    className="text-sm font-semibold truncate"
                    style={{ fontFamily: 'var(--font-lyrics)' }}
                  >
                    {nextSuggestedBook.title}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    dismissBookEndedPrompt();
                    void openBook(nextSuggestedBook.id, true);
                  }}
                  className="min-h-[42px] px-4 rounded-xl inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0"
                  style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Play next</span>
                </button>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  dismissBookEndedPrompt();
                  void openBook(activeBook.id, true, 0);
                }}
                className="min-h-[44px] px-4 rounded-xl text-xs font-medium cursor-pointer"
                style={{ backgroundColor: 'var(--md-surface-container-high)' }}
              >
                Listen again
              </button>
              <button
                type="button"
                onClick={() => {
                  dismissBookEndedPrompt();
                  goToLibrary();
                }}
                className="min-h-[44px] px-4 rounded-xl text-xs font-semibold cursor-pointer"
                style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
              >
                Back to library
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SHEETS & MODALS */}
      {openSheet === 'speed' && <SpeedSheet onClose={() => setOpenSheet(null)} />}
      {openSheet === 'sleep' && <SleepSheet onClose={() => setOpenSheet(null)} />}
      {openSheet === 'settings' && (
        <SettingsSheet initialTab="display" onClose={() => setOpenSheet(null)} />
      )}
      {openSheet === 'audio' && (
        <SettingsSheet initialTab="audio" onClose={() => setOpenSheet(null)} />
      )}
      {openSheet === 'quote-card' && <QuoteCardModal onClose={() => setOpenSheet(null)} />}
      {openSheet === 'panel-sheet' && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60"
          onClick={() => setOpenSheet(null)}
        >
          <div
            role="dialog"
            aria-label="Chapters, bookmarks, and search"
            className="w-full max-w-2xl h-[78vh] rounded-t-[28px] flex flex-col overflow-hidden"
            style={{
              backgroundColor: 'var(--md-surface-container)',
              borderTop: '1px solid var(--border-subtle)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 pt-3 pb-1 shrink-0">
              <div className="w-10 h-1 rounded-full opacity-30 bg-current mx-auto" />
              <button
                type="button"
                aria-label="Close panel"
                onClick={() => setOpenSheet(null)}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <SidePanel onSelectItem={() => setOpenSheet(null)} />
          </div>
        </div>
      )}
    </div>
  );
};
