import { wordIndex } from './wordIndex';

export interface SyncMediaSource {
  currentTime: number;
  paused: boolean;
}

export interface SyncViewTarget {
  setActive: (prevWordIndex: number, nextWordIndex: number, timeMs: number) => void;
  setFill: (wordIndex: number, progress: number) => void;
}

export interface LoopRange {
  startMs: number;
  endMs: number;
}

/**
 * SyncClock kept outside React (Plan §4):
 * Attaches to TimelineMedia (virtual whole-book timeline) so LyricsView and BookView
 * work seamlessly across both single-file and multi-track books.
 */
export class SyncClock {
  private media: SyncMediaSource | null = null;
  private rafId: number | null = null;
  private offsetMs = 0;
  private driftSlope = 1;
  private lastWordIndex = -1;
  private viewTargets = new Set<SyncViewTarget>();
  private timeSubscribers = new Set<(rawMs: number, syncedMs: number) => void>();
  private lastUiEmitTime = 0;
  private loopRange: LoopRange | null = null;
  private silenceSkipEnabled = false;
  private silenceSkipThresholdMs = 1400;
  private lastSilenceJumpAt = 0;

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility);
    }
  }

  public attachAudio(media: SyncMediaSource) {
    this.media = media;
  }

  public setCalibration(offsetMs: number, driftSlope = 1) {
    this.offsetMs = offsetMs;
    this.driftSlope = Number.isFinite(driftSlope) && driftSlope > 0 ? driftSlope : 1;
    this.syncOnce(true);
  }

  public setLoopRange(range: LoopRange | null) {
    this.loopRange = range;
  }

  public getLoopRange(): LoopRange | null {
    return this.loopRange;
  }

  public setSilenceSkip(enabled: boolean, thresholdMs: number) {
    this.silenceSkipEnabled = enabled;
    this.silenceSkipThresholdMs = thresholdMs;
  }

  public registerView(target: SyncViewTarget): () => void {
    this.viewTargets.add(target);
    this.syncOnce(true);
    return () => {
      this.viewTargets.delete(target);
    };
  }

  public subscribeTime(cb: (rawMs: number, syncedMs: number) => void): () => void {
    this.timeSubscribers.add(cb);
    return () => {
      this.timeSubscribers.delete(cb);
    };
  }

  public getCurrentRawMs(): number {
    if (!this.media) return 0;
    return Math.round((this.media.currentTime || 0) * 1000);
  }

  public getSyncedTimeMs(rawMs?: number): number {
    const base = rawMs ?? this.getCurrentRawMs();
    return Math.max(0, Math.round(this.driftSlope * base + this.offsetMs));
  }

  public getLastWordIndex(): number {
    return this.lastWordIndex;
  }

  public start() {
    if (this.rafId !== null) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this.rafId = requestAnimationFrame(this.frame);
  }

  public stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public syncOnce(forceNotify = false) {
    if (!this.media) return;
    const rawMs = (this.media.currentTime || 0) * 1000;
    const syncedMs = this.getSyncedTimeMs(rawMs);

    const chapIdx = wordIndex.getChapterIndexAt(syncedMs);
    if (!wordIndex.getChunk(chapIdx)) {
      void wordIndex.ensureWindowLoaded(chapIdx).then(() => {
        this.syncOnce(true);
      });
    }

    const idx = wordIndex.locate(syncedMs);
    if (idx !== this.lastWordIndex || forceNotify) {
      const prev = this.lastWordIndex;
      this.lastWordIndex = idx;
      for (const view of this.viewTargets) {
        view.setActive(prev, idx, syncedMs);
      }
    }

    if (idx >= 0) {
      const p = wordIndex.getWordProgress(idx, syncedMs);
      for (const view of this.viewTargets) {
        view.setFill(idx, p);
      }
    }

    for (const sub of this.timeSubscribers) {
      sub(rawMs, syncedMs);
    }
  }

  private frame = () => {
    this.rafId = null;
    if (!this.media) return;

    const rawMs = (this.media.currentTime || 0) * 1000;
    const syncedMs = this.getSyncedTimeMs(rawMs);

    if (this.loopRange && rawMs >= this.loopRange.endMs) {
      this.media.currentTime = Math.max(0, this.loopRange.startMs / 1000);
    }

    if (
      this.silenceSkipEnabled &&
      !this.media.paused &&
      performance.now() - this.lastSilenceJumpAt > 650
    ) {
      const jumpTarget = wordIndex.getSilenceGapJumpTarget(
        syncedMs,
        this.silenceSkipThresholdMs
      );
      if (jumpTarget !== null) {
        this.lastSilenceJumpAt = performance.now();
        const rawTarget = Math.max(0, (jumpTarget - this.offsetMs) / this.driftSlope);
        this.media.currentTime = rawTarget / 1000;
      }
    }

    const chapIdx = wordIndex.getChapterIndexAt(syncedMs);
    if (!wordIndex.getChunk(chapIdx) || !wordIndex.getChunk(chapIdx + 1)) {
      const missingCurrent = !wordIndex.getChunk(chapIdx);
      void wordIndex.ensureWindowLoaded(chapIdx).then(() => {
        if (missingCurrent) {
          this.syncOnce(true);
        }
      });
    }

    const idx = wordIndex.locate(syncedMs);
    if (idx !== this.lastWordIndex) {
      const prev = this.lastWordIndex;
      this.lastWordIndex = idx;
      for (const view of this.viewTargets) {
        view.setActive(prev, idx, syncedMs);
      }
    }

    if (idx >= 0) {
      const p = wordIndex.getWordProgress(idx, syncedMs);
      for (const view of this.viewTargets) {
        view.setFill(idx, p);
      }
    }

    const now = performance.now();
    if (now - this.lastUiEmitTime >= 160) {
      this.lastUiEmitTime = now;
      for (const sub of this.timeSubscribers) {
        sub(rawMs, syncedMs);
      }
    }

    if (!this.media.paused && !document.hidden) {
      this.rafId = requestAnimationFrame(this.frame);
    }
  };

  private handleVisibility = () => {
    if (document.hidden) {
      this.stop();
    } else {
      this.syncOnce(true);
      if (this.media && !this.media.paused) {
        this.start();
      }
    }
  };
}

export const syncClock = new SyncClock();
