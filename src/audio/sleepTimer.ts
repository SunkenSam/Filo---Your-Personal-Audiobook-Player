export type SleepTimerMode = 'off' | 'minutes' | 'end-of-chapter' | 'end-of-sentence';

export interface SleepTimerSnapshot {
  mode: SleepTimerMode;
  targetWallMs: number | null;
  targetAudioMs: number | null;
  remainingMs: number;
  lastStoppedAtAudioMs: number | null;
  pendingResumeRewind: boolean;
}

/**
 * Timestamp-compared Sleep Timer (PDF p.8-9):
 * compares timestamps on media events rather than trusting a single long setTimeout,
 * fades audio volume smoothly during the last 15 seconds, supports +5 min extension,
 * records stop position for "What did I miss" and gentle rewind on next resume.
 */
export class SleepTimer {
  private mode: SleepTimerMode = 'off';
  private targetWallMs: number | null = null;
  private targetAudioMs: number | null = null;
  private lastStoppedAtAudioMs: number | null = null;
  private pendingResumeRewind = false;
  private baseVolume = 1;
  private tickHandle: number | null = null;
  private listeners = new Set<(snap: SleepTimerSnapshot) => void>();

  private onFadeVolume?: (vol: number) => void;
  private onExpire?: (stopAudioMs: number) => void;

  public configure(handlers: {
    onFadeVolume: (vol: number) => void;
    onExpire: (stopAudioMs: number) => void;
  }) {
    this.onFadeVolume = handlers.onFadeVolume;
    this.onExpire = handlers.onExpire;
  }

  public setBaseVolume(v: number) {
    this.baseVolume = Math.max(0, Math.min(1, v));
  }

  public subscribe(fn: (snap: SleepTimerSnapshot) => void): () => void {
    this.listeners.add(fn);
    fn(this.getSnapshot(0));
    return () => this.listeners.delete(fn);
  }

  public startMinutes(minutes: number) {
    this.mode = 'minutes';
    this.targetWallMs = Date.now() + minutes * 60_000;
    this.targetAudioMs = null;
    this.startTicker();
    this.emit(0);
  }

  public addFiveMinutes() {
    if (this.mode === 'minutes' && this.targetWallMs) {
      this.targetWallMs += 5 * 60_000;
    } else {
      this.startMinutes(5);
    }
    this.emit(0);
  }

  public startEndOfChapter(chapterEndMs: number) {
    this.mode = 'end-of-chapter';
    this.targetWallMs = null;
    this.targetAudioMs = chapterEndMs;
    this.startTicker();
    this.emit(0);
  }

  public startEndOfSentence(sentenceEndMs: number) {
    this.mode = 'end-of-sentence';
    this.targetWallMs = null;
    this.targetAudioMs = sentenceEndMs;
    this.startTicker();
    this.emit(0);
  }

  public cancel() {
    this.mode = 'off';
    this.targetWallMs = null;
    this.targetAudioMs = null;
    this.stopTicker();
    this.onFadeVolume?.(this.baseVolume);
    this.emit(0);
  }

  public consumeResumeRewind(): boolean {
    if (this.pendingResumeRewind) {
      this.pendingResumeRewind = false;
      this.emit(0);
      return true;
    }
    return false;
  }

  public getLastStoppedAudioMs(): number | null {
    return this.lastStoppedAtAudioMs;
  }

  public isActive(): boolean {
    return this.mode !== 'off';
  }

  /**
   * Called on audio timeupdate / media events AND periodic lightweight check (PDF p.8).
   */
  public check(currentAudioMs: number, playbackRate: number, isPlaying: boolean) {
    if (this.mode === 'off') return;

    const rem = this.computeRemainingMs(currentAudioMs, playbackRate);

    if (isPlaying && rem <= 15_000 && rem > 0) {
      const fadeFactor = Math.max(0.05, rem / 15_000);
      this.onFadeVolume?.(this.baseVolume * fadeFactor);
    } else if (rem > 15_000) {
      this.onFadeVolume?.(this.baseVolume);
    }

    if (rem <= 0) {
      this.mode = 'off';
      this.targetWallMs = null;
      this.targetAudioMs = null;
      this.lastStoppedAtAudioMs = currentAudioMs;
      this.pendingResumeRewind = true;
      this.stopTicker();
      this.onFadeVolume?.(this.baseVolume);
      this.onExpire?.(currentAudioMs);
    }

    this.emit(currentAudioMs, playbackRate);
  }

  private computeRemainingMs(currentAudioMs: number, playbackRate = 1): number {
    if (this.mode === 'minutes' && this.targetWallMs !== null) {
      return Math.max(0, this.targetWallMs - Date.now());
    }
    if (
      (this.mode === 'end-of-chapter' || this.mode === 'end-of-sentence') &&
      this.targetAudioMs !== null
    ) {
      return Math.max(0, (this.targetAudioMs - currentAudioMs) / Math.max(0.25, playbackRate));
    }
    return 0;
  }

  public getSnapshot(currentAudioMs: number, playbackRate = 1): SleepTimerSnapshot {
    return {
      mode: this.mode,
      targetWallMs: this.targetWallMs,
      targetAudioMs: this.targetAudioMs,
      remainingMs: this.computeRemainingMs(currentAudioMs, playbackRate),
      lastStoppedAtAudioMs: this.lastStoppedAtAudioMs,
      pendingResumeRewind: this.pendingResumeRewind,
    };
  }

  private emit(currentAudioMs: number, playbackRate = 1) {
    const snap = this.getSnapshot(currentAudioMs, playbackRate);
    for (const fn of this.listeners) fn(snap);
  }

  private startTicker() {
    this.stopTicker();
    this.tickHandle = window.setInterval(() => {
      if (this.mode === 'minutes') {
        this.emit(0);
      }
    }, 1000);
  }

  private stopTicker() {
    if (this.tickHandle !== null) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }
}

export const sleepTimer = new SleepTimer();
