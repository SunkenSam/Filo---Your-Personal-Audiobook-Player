import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { syncClock } from '../sync/SyncClock';
import { wordIndex } from '../sync/wordIndex';
import { useAppStore } from '../store/useAppStore';
import { computeTimeMetrics, formatHumanDuration, formatTimecode } from '../utils/format';

interface ScrubPreview {
  ms: number;
  ratio: number;
  fineFactor: number;
  chapterTitle: string;
  wordsSnippet: string;
}

export const Timeline: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeChapterIndex = useAppStore((s) => s.activeChapterIndex);
  const activeBookmarks = useAppStore((s) => s.activeBookmarks);
  const rate = useAppStore((s) => s.rate);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const controlsLocked = useAppStore((s) => s.controlsLocked);
  const undoSeek = useAppStore((s) => s.undoSeek);
  const showToast = useAppStore((s) => s.showToast);

  const [positionMs, setPositionMs] = useState(() => audioEngine.getCurrentMs());
  const [scrubPreview, setScrubPreview] = useState<ScrubPreview | null>(null);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    currentMs: number;
    originMs: number;
    rangeStart: number;
    rangeEnd: number;
    rectWidth: number;
  } | null>(null);

  useEffect(() => {
    setPositionMs(audioEngine.getCurrentMs());
    return syncClock.subscribeTime((rawMs) => {
      if (!dragStateRef.current) {
        setPositionMs(rawMs);
      }
    });
  }, [activeBook?.id]);

  const durationMs = activeBook?.duration || audioEngine.getDurationMs() || 1;
  const currentChapter = activeChapters[activeChapterIndex] ?? {
    index: 0,
    title: activeBook?.title || 'Chapter 1',
    startMs: 0,
    endMs: durationMs,
  };

  const isChapterScale = settings.timelineScale === 'chapter' && activeChapters.length > 1;
  const rangeStart = isChapterScale ? currentChapter.startMs : 0;
  const rangeEnd = isChapterScale ? Math.max(currentChapter.startMs + 1000, currentChapter.endMs) : durationMs;
  const rangeSpan = Math.max(1000, rangeEnd - rangeStart);

  const displayMs = scrubPreview ? scrubPreview.ms : positionMs;
  const progressRatio = Math.max(0, Math.min(1, (displayMs - rangeStart) / rangeSpan));

  const metrics = useMemo(
    () =>
      computeTimeMetrics(
        displayMs,
        durationMs,
        currentChapter.startMs,
        currentChapter.endMs,
        rate,
        settings.showSpeedAdjustedTime
      ),
    [
      displayMs,
      durationMs,
      currentChapter.startMs,
      currentChapter.endMs,
      rate,
      settings.showSpeedAdjustedTime,
    ]
  );

  // Clustered tick marks for bookmarks & chapters (PDF p.1)
  const ticks = useMemo(() => {
    const out: Array<{ key: string; pct: number; kind: 'chapter' | 'bookmark' }> = [];

    if (!isChapterScale && activeChapters.length > 1) {
      // Cluster dense chapter ticks if > 60 chapters
      const step = Math.max(1, Math.floor(activeChapters.length / 60));
      for (let i = 1; i < activeChapters.length; i += step) {
        const pct = ((activeChapters[i].startMs - rangeStart) / rangeSpan) * 100;
        if (pct > 0.5 && pct < 99.5) {
          out.push({ key: `ch-${i}`, pct, kind: 'chapter' });
        }
      }
    }

    for (const bm of activeBookmarks) {
      if (bm.startMs >= rangeStart && bm.startMs <= rangeEnd) {
        const pct = ((bm.startMs - rangeStart) / rangeSpan) * 100;
        out.push({ key: `bm-${bm.id}`, pct, kind: 'bookmark' });
      }
    }
    return out;
  }, [activeBookmarks, activeChapters, isChapterScale, rangeEnd, rangeSpan, rangeStart]);

  const buildPreview = (ms: number, fineFactor: number): ScrubPreview => {
    const chIdx = wordIndex.getChapterIndexAt(ms);
    const ch = activeChapters[chIdx];
    const syncedMs = syncClock.getSyncedTimeMs(ms);
    const wIdx = wordIndex.locate(syncedMs);
    let snippet = '';
    if (wIdx >= 0) {
      const words: string[] = [];
      for (let i = Math.max(0, wIdx - 2); i <= wIdx + 4; i++) {
        const w = wordIndex.getWord(i);
        if (w) words.push(w.text);
      }
      snippet = words.join(' ');
    }
    return {
      ms,
      ratio: Math.max(0, Math.min(1, (ms - rangeStart) / rangeSpan)),
      fineFactor,
      chapterTitle: ch ? `Ch ${ch.index + 1}: ${ch.title}` : '',
      wordsSnippet: snippet,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (controlsLocked || !trackRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = trackRef.current.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetMs = Math.round(rangeStart + ratio * rangeSpan);

    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      currentMs: targetMs,
      originMs: positionMs,
      rangeStart,
      rangeEnd,
      rectWidth: Math.max(1, rect.width),
    };
    setScrubPreview(buildPreview(targetMs, 1));
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    // Fine scrubbing: dragging vertically away from the bar slows speed (PDF p.8)
    const verticalDist = Math.abs(e.clientY - drag.startY);
    let fineFactor = 1;
    if (verticalDist > 160) fineFactor = 0.05;
    else if (verticalDist > 95) fineFactor = 0.2;
    else if (verticalDist > 45) fineFactor = 0.5;

    const dx = e.clientX - drag.lastX;
    drag.lastX = e.clientX;
    const span = Math.max(1000, drag.rangeEnd - drag.rangeStart);
    const deltaMs = (dx / drag.rectWidth) * span * fineFactor;
    drag.currentMs = Math.max(
      drag.rangeStart,
      Math.min(drag.rangeEnd, Math.round(drag.currentMs + deltaMs))
    );

    setScrubPreview(buildPreview(drag.currentMs, fineFactor));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const finalMs = drag.currentMs;
    dragStateRef.current = null;
    setScrubPreview(null);
    setPositionMs(finalMs);
    audioEngine.seekMs(finalMs, true);
  };

  const handleKeyboardScrub = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (controlsLocked) return;
    const step = e.shiftKey ? 60_000 : 15_000;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      audioEngine.seekMs(positionMs + step, false);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      audioEngine.seekMs(positionMs - step, false);
    }
  };

  const toggleTimeMode = () => {
    const next = !settings.showSpeedAdjustedTime;
    updateSettings({ showSpeedAdjustedTime: next });
    showToast(next ? 'Showing speed-adjusted time left' : 'Showing real audio time left');
  };

  const toggleScale = () => {
    const next = settings.timelineScale === 'chapter' ? 'book' : 'chapter';
    updateSettings({ timelineScale: next });
  };

  return (
    <div className="relative select-none w-full">
      {/* Live fine-scrubbing preview tooltip (PDF p.8) */}
      {scrubPreview && (
        <div
          className="pointer-events-none absolute -top-20 left-1/2 -translate-x-1/2 z-30 w-64 rounded-xl px-3.5 py-2.5 shadow-2xl backdrop-blur-md text-center"
          style={{
            backgroundColor: 'var(--bg-primary)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex items-center justify-center gap-2 text-xs font-semibold tabular-nums">
            <span>{formatTimecode(scrubPreview.ms, durationMs >= 3600_000)}</span>
            {scrubPreview.fineFactor < 1 && (
              <span style={{ color: 'var(--text-muted)' }}>
                · {Math.round(scrubPreview.fineFactor * 100)}% speed
              </span>
            )}
          </div>
          {scrubPreview.chapterTitle && (
            <div className="text-[11px] truncate mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {scrubPreview.chapterTitle}
            </div>
          )}
          {scrubPreview.wordsSnippet && (
            <div className="text-[11px] truncate mt-0.5 italic" style={{ color: 'var(--text-dim)' }}>
              &ldquo;{scrubPreview.wordsSnippet}&rdquo;
            </div>
          )}
        </div>
      )}

      {/* Undo seek bar after an accidental drag/jump (PDF p.9) */}
      {undoSeek && !scrubPreview && (
        <div className="mb-2 flex justify-center">
          <button
            type="button"
            onClick={() => audioEngine.undoLastSeek()}
            className="min-h-[36px] inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-medium shadow-md transition-transform active:scale-95 cursor-pointer"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="tabular-nums">
              Return to {formatTimecode(undoSeek.previousMs, durationMs >= 3600_000)}
            </span>
          </button>
        </div>
      )}

      {/* Scale switcher label (Chapter vs Whole book) */}
      {activeChapters.length > 1 && !compact && (
        <div className="flex items-center justify-between text-[11px] mb-1" style={{ color: 'var(--text-dim)' }}>
          <button
            type="button"
            onClick={toggleScale}
            className="hover:underline cursor-pointer text-left"
          >
            {isChapterScale ? 'Chapter timeline' : 'Whole-book timeline'} · tap to switch
          </button>
          <span className="tabular-nums">{metrics.percent.toFixed(0)}% of book</span>
        </div>
      )}

      {/* Interactive pill slider track with 48px vertical touch hitbox */}
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="Audio playback timeline"
        aria-valuemin={rangeStart}
        aria-valuemax={rangeEnd}
        aria-valuenow={displayMs}
        aria-valuetext={formatTimecode(displayMs, true)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={handleKeyboardScrub}
        className={`relative h-10 flex items-center touch-none focus-visible:outline-2 focus-visible:outline-white/70 rounded-lg ${
          controlsLocked ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
        }`}
      >
        {/* Base rail */}
        <div
          className="relative w-full h-1.5 rounded-full overflow-visible"
          style={{ backgroundColor: 'var(--border-subtle)' }}
        >
          {/* Clustered chapter & bookmark ticks */}
          {ticks.map((tick) => (
            <span
              key={tick.key}
              aria-hidden="true"
              className="absolute top-1/2 -translate-y-1/2 rounded-full pointer-events-none"
              style={{
                left: `${tick.pct}%`,
                width: tick.kind === 'bookmark' ? '3px' : '1.5px',
                height: tick.kind === 'bookmark' ? '10px' : '7px',
                backgroundColor:
                  tick.kind === 'bookmark' ? '#fbbf24' : 'color-mix(in srgb, var(--text-primary) 35%, transparent)',
              }}
            />
          ))}

          {/* Filled progress */}
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{
              width: `${progressRatio * 100}%`,
              backgroundColor: 'var(--text-primary)',
            }}
          />

          {/* Thumb handle */}
          <div
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full shadow-md transition-transform"
            style={{
              left: `${progressRatio * 100}%`,
              backgroundColor: 'var(--text-primary)',
              transform: scrubPreview ? 'translate(-50%, -50%) scale(1.35)' : 'translate(-50%, -50%)',
            }}
          />
        </div>
      </div>

      {/* Time labels: elapsed | left in chapter | remaining (tap to toggle real vs speed-adjusted, PDF p.1 & p.9) */}
      <div
        className="flex items-center justify-between gap-2 text-xs tabular-nums -mt-1"
        style={{ color: 'var(--text-muted)' }}
      >
        <button
          type="button"
          onClick={toggleScale}
          title="Switch chapter vs book scale"
          className="text-left hover:underline cursor-pointer"
        >
          {formatTimecode(
            isChapterScale ? metrics.chapterElapsedMs : metrics.elapsedMs,
            !isChapterScale && durationMs >= 3600_000
          )}
        </button>

        <button
          type="button"
          onClick={toggleTimeMode}
          title="Tap to switch between speed-adjusted and real time"
          className="text-center hover:underline cursor-pointer truncate"
          style={{ color: 'var(--text-dim)' }}
        >
          {formatHumanDuration(metrics.chapterRemainingMs)} left
          {settings.showSpeedAdjustedTime && Math.abs(rate - 1) > 0.01 ? ` (${rate.toFixed(2).replace(/\.?0+$/, '')}×)` : ''}
        </button>

        <button
          type="button"
          onClick={toggleTimeMode}
          title="Tap to switch between speed-adjusted and real time"
          className="text-right hover:underline cursor-pointer"
        >
          -{formatTimecode(metrics.bookRemainingMs, durationMs >= 3600_000)}
        </button>
      </div>
    </div>
  );
};
