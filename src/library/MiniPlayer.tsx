import React, { useEffect, useState } from 'react';
import { Pause, Play, RotateCcw, RotateCw } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { syncClock } from '../sync/SyncClock';
import { formatChapterDisplay } from '../import/grouping';
import { useAppStore } from '../store/useAppStore';
import { formatHumanDuration } from '../utils/format';

/**
 * Refreshed Material 3 Docked MiniPlayer (Plan §7):
 * Flat tonal surface (no glass/blur), thin top progress line, cover thumbnail,
 * track title, time left, -15s, Play/Pause, +30s with 48px touch targets.
 */
export const MiniPlayer: React.FC = () => {
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeChapterIndex = useAppStore((s) => s.activeChapterIndex);
  const coverUrls = useAppStore((s) => s.coverUrls);
  const isPlaying = useAppStore((s) => s.isPlaying);
  const rate = useAppStore((s) => s.rate);
  const settings = useAppStore((s) => s.settings);
  const setScreen = useAppStore((s) => s.setScreen);

  const [posMs, setPosMs] = useState(() => audioEngine.getCurrentMs());

  useEffect(() => {
    setPosMs(audioEngine.getCurrentMs());
    return syncClock.subscribeTime((rawMs) => setPosMs(rawMs));
  }, [activeBook?.id]);

  if (!activeBook) return null;

  const coverUrl = coverUrls[activeBook.id];
  const chapter = activeChapters[activeChapterIndex];
  const pct = activeBook.duration > 0 ? Math.min(100, (posMs / activeBook.duration) * 100) : 0;
  const remainingMs =
    Math.max(0, activeBook.duration - posMs) /
    Math.max(0.25, settings.showSpeedAdjustedTime ? rate : 1);

  const cleaned = chapter
    ? formatChapterDisplay(chapter.title, settings.displayCleanChapterTitles)
    : null;
  const trackSubtitle = chapter
    ? `${cleaned?.prefix || `Ch ${chapter.trackNo ?? chapter.index + 1}`} · ${cleaned?.title ?? chapter.title}`
    : activeBook.author;

  return (
    <div
      className="fixed bottom-16 min-[600px]:bottom-0 inset-x-0 min-[600px]:left-[84px] z-30 border-t"
      style={{
        backgroundColor: 'var(--md-surface-container-high)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      {/* Thin top progress hairline */}
      <div
        className="h-[3px] w-full"
        style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
      >
        <div
          className="h-full transition-[width] duration-200"
          style={{ width: `${pct}%`, backgroundColor: 'var(--md-primary)' }}
        />
      </div>

      <div className="max-w-6xl mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-2 sm:gap-3">
        <button
          type="button"
          onClick={() => setScreen('player')}
          className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
        >
          <div
            className="w-11 h-11 rounded-xl overflow-hidden shrink-0"
            style={{ backgroundColor: 'var(--md-surface-container)' }}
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
              className="text-sm font-semibold truncate"
              style={{ fontFamily: 'var(--font-lyrics)' }}
            >
              {activeBook.title}
            </div>
            <div
              className="text-xs truncate tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              {trackSubtitle} · {formatHumanDuration(remainingMs)} left
            </div>
          </div>
        </button>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label={`Skip back ${settings.skipBackSec} seconds`}
            onClick={() => audioEngine.skipBySeconds(-settings.skipBackSec)}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
            style={{ color: 'var(--md-on-surface)' }}
          >
            <RotateCcw className="w-4 h-4" />
          </button>
          <button
            type="button"
            aria-label={isPlaying ? 'Pause' : 'Play'}
            onClick={() => void audioEngine.togglePlay()}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
            style={{
              backgroundColor: 'var(--md-primary)',
              color: 'var(--md-on-primary)',
            }}
          >
            {isPlaying ? (
              <Pause className="w-4 h-4 fill-current" />
            ) : (
              <Play className="w-4 h-4 fill-current ml-0.5" />
            )}
          </button>
          <button
            type="button"
            aria-label={`Skip forward ${settings.skipForwardSec} seconds`}
            onClick={() => audioEngine.skipBySeconds(settings.skipForwardSec)}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
            style={{ color: 'var(--md-on-surface)' }}
          >
            <RotateCw className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
