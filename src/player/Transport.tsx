import React, { useEffect, useRef, useState } from 'react';
import {
  AlignLeft,
  Bookmark,
  BookOpen,
  List,
  Lock,
  Moon,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Unlock,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { sleepTimer, type SleepTimerSnapshot } from '../audio/sleepTimer';
import { syncClock } from '../sync/SyncClock';
import { wordIndex } from '../sync/wordIndex';
import { useAppStore } from '../store/useAppStore';
import { formatTimecode } from '../utils/format';

interface TransportProps {
  onToggleTranscriptList: () => void;
  showVolume?: boolean;
  showChapterRow?: boolean;
  compact?: boolean;
}

export const Transport: React.FC<TransportProps> = ({
  onToggleTranscriptList,
  showVolume = true,
  showChapterRow = false,
  compact = false,
}) => {
  const isPlaying = useAppStore((s) => s.isPlaying);
  const rate = useAppStore((s) => s.rate);
  const volume = useAppStore((s) => s.volume);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeChapterIndex = useAppStore((s) => s.activeChapterIndex);
  const setOpenSheet = useAppStore((s) => s.setOpenSheet);
  const controlsLocked = useAppStore((s) => s.controlsLocked);
  const setControlsLocked = useAppStore((s) => s.setControlsLocked);
  const loopRange = useAppStore((s) => s.loopRange);
  const setLoopRange = useAppStore((s) => s.setLoopRange);
  const addBookmark = useAppStore((s) => s.addBookmark);
  const showToast = useAppStore((s) => s.showToast);

  const [sleepSnap, setSleepSnap] = useState<SleepTimerSnapshot>(() =>
    sleepTimer.getSnapshot(audioEngine.getCurrentMs(), audioEngine.getRate())
  );
  // Haptic-style repeated skip tap accumulator (+30, +60 / -15, -30, PDF p.9)
  const [skipBadge, setSkipBadge] = useState<{ dir: 'back' | 'forward'; total: number } | null>(null);
  const skipTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return sleepTimer.subscribe(setSleepSnap);
  }, []);

  useEffect(() => {
    return () => {
      if (skipTimerRef.current !== null) clearTimeout(skipTimerRef.current);
    };
  }, []);

  const triggerSkip = (dir: 'back' | 'forward') => {
    if (controlsLocked) return;
    const step = dir === 'back' ? settings.skipBackSec : settings.skipForwardSec;
    audioEngine.skipBySeconds(dir === 'back' ? -step : step);

    setSkipBadge((prev) => {
      const total = prev && prev.dir === dir ? prev.total + step : step;
      return { dir, total };
    });

    if (skipTimerRef.current !== null) clearTimeout(skipTimerRef.current);
    skipTimerRef.current = window.setTimeout(() => setSkipBadge(null), 900);
  };

  const handleQuickBookmark = async () => {
    if (controlsLocked || !activeBook) return;
    const syncedMs = syncClock.getSyncedTimeMs();
    const wIdx = wordIndex.locate(syncedMs);
    const sentence = wIdx >= 0 ? wordIndex.getSentenceBounds(wIdx) : null;
    await addBookmark({
      bookId: activeBook.id,
      startMs: sentence ? sentence.startMs : syncedMs,
      quote: sentence?.text || `Position ${formatTimecode(audioEngine.getCurrentMs(), true)}`,
      colour: 'amber',
    });
    showToast('Bookmarked current sentence');
  };

  const currentChapter = activeChapters[activeChapterIndex];
  const isLastChapter = activeChapterIndex >= activeChapters.length - 1;

  return (
    <div className="w-full space-y-2.5">
      {/* Track / Chapter row with previous and next chapter arrows (PDF p.1 & p.3) */}
      {showChapterRow && currentChapter && (
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div
              className="text-sm font-medium leading-snug line-clamp-2"
              style={{ color: 'var(--text-primary)' }}
            >
              {currentChapter.title}
            </div>
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              disabled={controlsLocked}
              onClick={() => audioEngine.previousChapter()}
              aria-label="Previous chapter"
              className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors disabled:opacity-40 cursor-pointer"
            >
              <SkipBack className="w-5 h-5" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              disabled={controlsLocked || isLastChapter}
              onClick={() => audioEngine.nextChapter()}
              aria-label="Next chapter"
              className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors disabled:opacity-30 cursor-pointer"
            >
              <SkipForward className="w-5 h-5" strokeWidth={1.75} />
            </button>
          </div>
        </div>
      )}

      {/* Primary Transport Row in EXACT PDF order: Transcript toggle, back 15, play, forward 30, list */}
      <div className="flex items-center justify-between gap-1">
        <button
          type="button"
          disabled={controlsLocked}
          onClick={() =>
            updateSettings({
              readingMode: settings.readingMode === 'lyrics' ? 'book' : 'lyrics',
            })
          }
          aria-label={
            settings.readingMode === 'lyrics'
              ? 'Switch to Book reading mode'
              : 'Switch to Lyrics reading mode'
          }
          title={settings.readingMode === 'lyrics' ? 'Lyrics mode (tap for Book)' : 'Book mode (tap for Lyrics)'}
          className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors disabled:opacity-40 cursor-pointer"
          style={{ color: 'var(--text-primary)' }}
        >
          {settings.readingMode === 'lyrics' ? (
            <AlignLeft className="w-5 h-5" strokeWidth={1.75} />
          ) : (
            <BookOpen className="w-5 h-5" strokeWidth={1.75} />
          )}
        </button>

        <button
          type="button"
          disabled={controlsLocked}
          onClick={() => triggerSkip('back')}
          aria-label={`Skip back ${settings.skipBackSec} seconds`}
          className="relative min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full hover:bg-white/10 active:scale-90 transition-transform disabled:opacity-40 cursor-pointer"
        >
          <RotateCcw className="w-6 h-6" strokeWidth={1.65} />
          <span className="absolute text-[9px] font-semibold tabular-nums mt-0.5">
            {settings.skipBackSec}
          </span>
          {skipBadge?.dir === 'back' && (
            <span
              className="absolute -top-6 text-xs font-semibold tabular-nums px-2 py-0.5 rounded-full shadow"
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              -{skipBadge.total}s
            </span>
          )}
        </button>

        <button
          type="button"
          disabled={controlsLocked}
          onClick={() => void audioEngine.togglePlay()}
          aria-label={isPlaying ? 'Pause' : 'Play'}
          className="min-h-[56px] min-w-[56px] flex items-center justify-center rounded-full shadow-lg active:scale-95 transition-transform disabled:opacity-40 cursor-pointer"
          style={{
            backgroundColor: 'var(--accent)',
            color: 'var(--accent-fg)',
          }}
        >
          {isPlaying ? (
            <Pause className="w-6 h-6 fill-current" />
          ) : (
            <Play className="w-6 h-6 fill-current ml-0.5" />
          )}
        </button>

        <button
          type="button"
          disabled={controlsLocked}
          onClick={() => triggerSkip('forward')}
          aria-label={`Skip forward ${settings.skipForwardSec} seconds`}
          className="relative min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full hover:bg-white/10 active:scale-90 transition-transform disabled:opacity-40 cursor-pointer"
        >
          <RotateCw className="w-6 h-6" strokeWidth={1.65} />
          <span className="absolute text-[9px] font-semibold tabular-nums mt-0.5">
            {settings.skipForwardSec}
          </span>
          {skipBadge?.dir === 'forward' && (
            <span
              className="absolute -top-6 text-xs font-semibold tabular-nums px-2 py-0.5 rounded-full shadow"
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              +{skipBadge.total}s
            </span>
          )}
        </button>

        <button
          type="button"
          disabled={controlsLocked}
          onClick={onToggleTranscriptList}
          aria-label="Open chapters and bookmarks"
          className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors disabled:opacity-40 cursor-pointer"
        >
          <List className="w-5 h-5" strokeWidth={1.75} />
        </button>
      </div>

      {/* Lower Row: Volume slider (optional), Speed 1.5x, Sleep, Bookmarks, Sentence Loop, Lock (PDF p.1 & p.9) */}
      <div className="flex items-center justify-between gap-1.5 pt-0.5">
        {showVolume && !compact && (
          <div className="flex items-center gap-1.5 min-w-0 flex-1 max-w-[124px]">
            <button
              type="button"
              disabled={controlsLocked}
              aria-label={volume === 0 ? 'Unmute volume' : 'Mute volume'}
              onClick={() => audioEngine.setVolume(volume === 0 ? 1 : 0)}
              className="min-h-[40px] min-w-[32px] flex items-center justify-center rounded-lg hover:bg-white/10 cursor-pointer"
            >
              {volume === 0 ? (
                <VolumeX className="w-4 h-4 opacity-70" />
              ) : (
                <Volume2 className="w-4 h-4 opacity-80" />
              )}
            </button>
            <input
              type="range"
              aria-label="Volume"
              min={0}
              max={1}
              step={0.02}
              value={volume}
              disabled={controlsLocked}
              onChange={(e) => audioEngine.setVolume(Number(e.target.value))}
              className="folio-slider w-full"
            />
          </div>
        )}

        <div className="flex items-center justify-between gap-1 flex-1">
          <button
            type="button"
            disabled={controlsLocked}
            onClick={() => setOpenSheet('speed')}
            aria-label={`Playback speed ${rate.toFixed(2)}x`}
            className="min-h-[44px] px-2.5 flex items-center justify-center rounded-xl text-xs font-semibold tabular-nums hover:bg-white/10 transition-colors disabled:opacity-40 whitespace-nowrap cursor-pointer"
          >
            {rate.toFixed(2).replace(/\.?0+$/, '')}×
          </button>

          <button
            type="button"
            disabled={controlsLocked}
            onClick={() => setOpenSheet('sleep')}
            aria-label="Sleep timer"
            className="min-h-[44px] px-2.5 flex items-center justify-center gap-1 rounded-xl text-xs font-medium hover:bg-white/10 transition-colors disabled:opacity-40 whitespace-nowrap cursor-pointer"
            style={{
              color: sleepSnap.mode !== 'off' ? '#fbbf24' : 'var(--text-primary)',
            }}
          >
            <Moon className="w-4 h-4 shrink-0" strokeWidth={1.75} />
            {sleepSnap.mode !== 'off' && (
              <span className="tabular-nums">
                {formatTimecode(sleepSnap.remainingMs)}
              </span>
            )}
          </button>

          <button
            type="button"
            disabled={controlsLocked}
            onClick={() => void handleQuickBookmark()}
            aria-label="Bookmark current sentence"
            title="Bookmark current sentence (B)"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 transition-colors disabled:opacity-40 cursor-pointer"
          >
            <Bookmark className="w-4 h-4" strokeWidth={1.75} />
          </button>

          <button
            type="button"
            disabled={controlsLocked}
            onClick={() => {
              if (loopRange) {
                setLoopRange(null);
                showToast('Loop off');
              } else {
                const created = audioEngine.toggleSentenceLoop();
                if (created) {
                  setLoopRange(created);
                  showToast('Looping current sentence');
                }
              }
            }}
            aria-label={loopRange ? 'Stop sentence loop' : 'Loop current sentence'}
            title={loopRange ? 'Looping sentence (tap to stop)' : 'Loop current sentence'}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 transition-colors disabled:opacity-40 cursor-pointer"
            style={{ color: loopRange ? '#34d399' : 'var(--text-primary)' }}
          >
            <Repeat className="w-4 h-4" strokeWidth={1.75} />
          </button>

          <button
            type="button"
            onClick={() => {
              const next = !controlsLocked;
              setControlsLocked(next);
              showToast(next ? 'Controls locked' : 'Controls unlocked');
            }}
            aria-label={controlsLocked ? 'Unlock playback controls' : 'Lock playback controls'}
            title={controlsLocked ? 'Controls locked — tap to unlock' : 'Lock controls against accidental taps'}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 transition-colors cursor-pointer"
            style={{ color: controlsLocked ? '#fbbf24' : 'var(--text-muted)' }}
          >
            {controlsLocked ? (
              <Lock className="w-4 h-4" strokeWidth={1.75} />
            ) : (
              <Unlock className="w-4 h-4" strokeWidth={1.75} />
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
