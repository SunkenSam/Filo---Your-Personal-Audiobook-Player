import { db } from '../storage/db';
import { getStoredFileUrl } from '../storage/opfs';
import { syncClock } from '../sync/SyncClock';
import { wordIndex } from '../sync/wordIndex';
import { TimelineMedia } from './TimelineMedia';
import { ensureTrackLyricsLoaded } from './trackSource';
import {
  bindMediaSessionHandlers,
  setMediaSessionPlaybackState,
  updateMediaSessionMetadata,
  updateMediaSessionPosition,
} from './mediaSession';
import { sleepTimer } from './sleepTimer';
import { wakeLockController } from './wakeLock';
import { getDateKey } from '../utils/format';
import type { Book, Chapter, Progress, ReaderSettings, TrackRef } from '../types/models';

export interface UndoSeekState {
  previousMs: number;
  createdAt: number;
}

export interface AudioEngineEvents {
  onPlaybackChange?: (isPlaying: boolean) => void;
  onRateChange?: (rate: number) => void;
  onVolumeChange?: (volume: number) => void;
  onChapterChange?: (chapterIndex: number) => void;
  onUndoSeekChange?: (undo: UndoSeekState | null) => void;
  onChapterCompleted?: (chapterIndex: number) => void;
  onBookEnded?: (bookId: string) => void;
  onAuthOrPermissionNeeded?: (kind: 'device-folder' | 'google-drive') => void;
  onError?: (message: string) => void;
}

/**
 * AudioEngine backed by TimelineMedia (Plan §4 & §9):
 * - Works identically across single-file OPFS books and multi-track device/Drive books
 * - Saves progress by track number + track position AND whole-book time
 * - Marks a track finished at ~98% completion
 * - Supports per-book skip intro / skip ending margins
 */
export class AudioEngine {
  private media: TimelineMedia;
  private book: Book | null = null;
  private chapters: Chapter[] = [];
  private tracks: TrackRef[] = [];
  private coverUrl: string | null = null;
  private currentChapterIndex = 0;
  private lastPausedAt = 0;
  private lastSavedAt = 0;
  private lastSessionTickAt = 0;
  private pendingSessionMs = 0;
  private undoSeek: UndoSeekState | null = null;
  private undoTimer: number | null = null;
  private settings: ReaderSettings | null = null;
  private events: AudioEngineEvents = {};
  private completedChapters = new Set<number>();
  private userVolume = 1;

  constructor() {
    this.media = new TimelineMedia();
    syncClock.attachAudio(this.media);

    sleepTimer.configure({
      onFadeVolume: (vol) => {
        this.media.volume = Math.max(0, Math.min(1, vol));
      },
      onExpire: () => {
        this.pause();
      },
    });

    this.media.addEventListener('play', this.handlePlay);
    this.media.addEventListener('pause', this.handlePause);
    this.media.addEventListener('seeked', this.handleSeeked);
    this.media.addEventListener('timeupdate', this.handleTimeUpdate);
    this.media.addEventListener('ended', this.handleEnded);
    this.media.addEventListener('error', this.handleError);
    this.media.addEventListener('trackchange', this.handleTrackChange);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility);
    }
  }

  public setEventHandlers(events: AudioEngineEvents) {
    this.events = events;
  }

  public updateSettings(settings: ReaderSettings) {
    this.settings = settings;
    syncClock.setSilenceSkip(settings.silenceSkipEnabled, settings.silenceSkipThresholdMs);
    this.setBoostDb(settings.boostDb);
    void wakeLockController.setWanted(settings.keepScreenOn && !this.media.paused);

    bindMediaSessionHandlers(
      {
        onPlay: () => void this.play(),
        onPause: () => this.pause(),
        onSeekTo: (sec) => this.seekMs(sec * 1000, true),
        onSeekBackward: () => this.skipBySeconds(-(settings.skipBackSec || 15)),
        onSeekForward: () => this.skipBySeconds(settings.skipForwardSec || 30),
        onPrevChapter: () => this.previousChapter(),
        onNextChapter: () => this.nextChapter(),
      },
      settings.headsetButtonsMode
    );
  }

  public updateBookSkipMargins(introSec: number, outroSec: number) {
    this.media.setSkipMargins(introSec, outroSec);
  }

  public isPlaying(): boolean {
    return !this.media.paused && !this.media.ended;
  }

  public getCurrentMs(): number {
    return Math.round((this.media.currentTime || 0) * 1000);
  }

  public getDurationMs(): number {
    const d = this.media.duration;
    if (Number.isFinite(d) && d > 0) return Math.round(d * 1000);
    return this.book?.duration ?? 0;
  }

  public getRate(): number {
    return this.media.playbackRate || 1;
  }

  public getVolume(): number {
    return this.userVolume;
  }

  public getCompletedChapters(): number[] {
    return Array.from(this.completedChapters).sort((a, b) => a - b);
  }

  public async loadBook(
    book: Book,
    chapters: Chapter[],
    tracks: TrackRef[],
    savedProgress: Progress | undefined,
    coverUrl: string | null
  ): Promise<void> {
    if (this.book && this.book.id !== book.id) {
      await this.persistProgress(true);
    }

    this.pause();
    syncClock.setLoopRange(null);

    this.book = book;
    this.chapters = chapters;
    this.tracks = tracks;
    this.coverUrl = coverUrl;
    this.completedChapters = new Set(savedProgress?.completedChapters ?? []);
    this.lastPausedAt = 0;
    this.clearUndoSeek();

    const safeRate = Math.max(0.5, Math.min(3.5, savedProgress?.rate || 1));
    this.media.playbackRate = safeRate;
    this.events.onRateChange?.(safeRate);
    syncClock.setCalibration(book.offsetMs || 0, book.driftSlope || 1);

    // Resolve starting global position: prefer trackNo + trackPositionMs so rescans adding earlier tracks stay accurate (Plan §4)
    let startPosMs = savedProgress?.positionMs ?? 0;
    if (book.kind === 'tracks' && tracks.length > 0 && savedProgress?.trackNo !== undefined) {
      const matched = tracks.find((t) => t.trackNo === savedProgress.trackNo);
      if (matched) {
        startPosMs = matched.startMs + Math.max(0, savedProgress.trackPositionMs ?? 0);
      }
    }
    const safePos = Math.max(0, Math.min(startPosMs, book.duration || startPosMs));

    if (book.kind === 'tracks' && tracks.length > 0) {
      await this.media.loadTracks(
        tracks,
        safePos / 1000,
        book.skipIntroSec ?? 0,
        book.skipOutroSec ?? 0
      );
      const chIdx = this.media.getActiveTrackIndex();
      this.currentChapterIndex = chIdx;
      this.events.onChapterChange?.(chIdx);
      const activeTrack = tracks[chIdx];
      if (activeTrack?.lyrics) {
        void ensureTrackLyricsLoaded(activeTrack).then(() => {
          void wordIndex.ensureWindowLoaded(chIdx).then(() => syncClock.syncOnce(true));
        });
      }
      await wordIndex.ensureWindowLoaded(chIdx);
      syncClock.syncOnce(true);
      updateMediaSessionMetadata(book, chapters[chIdx] ?? null, coverUrl);
      updateMediaSessionPosition(this.getDurationMs() / 1000, safePos / 1000, safeRate);
      return;
    }

    // Legacy single-file book (OPFS / IDB)
    const url = await getStoredFileUrl(book.audioKey);
    if (!url) {
      this.events.onError?.('Audio file not found in local storage. Re-import the audio file.');
      return;
    }

    this.media.loadSingle(url, (book.duration || 0) / 1000, safePos / 1000);
    const chIdx = this.findChapterIndex(safePos);
    this.currentChapterIndex = chIdx;
    this.events.onChapterChange?.(chIdx);
    await wordIndex.ensureWindowLoaded(chIdx);
    syncClock.syncOnce(true);
    updateMediaSessionMetadata(book, chapters[chIdx] ?? null, coverUrl);
    updateMediaSessionPosition(this.getDurationMs() / 1000, safePos / 1000, safeRate);
  }

  public async play(): Promise<void> {
    if (!this.book) return;

    if (sleepTimer.consumeResumeRewind()) {
      const cur = this.getCurrentMs();
      this.media.currentTime = Math.max(0, (cur - 8000) / 1000);
    } else if (this.settings?.smartRewindEnabled && this.lastPausedAt > 0) {
      const rewindMs = this.computeSmartRewindMs(Date.now() - this.lastPausedAt);
      if (rewindMs > 0) {
        const cur = this.getCurrentMs();
        this.media.currentTime = Math.max(0, (cur - rewindMs) / 1000);
      }
    }

    try {
      await this.media.play();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Tap Play again to start audio playback.';
      if (msg === 'FOLDER_PERMISSION_REQUIRED') {
        this.events.onAuthOrPermissionNeeded?.('device-folder');
      } else if (msg === 'DRIVE_AUTH_REQUIRED') {
        this.events.onAuthOrPermissionNeeded?.('google-drive');
      } else {
        this.events.onError?.(msg);
      }
    }
  }

  public pause(): void {
    if (!this.media.paused) {
      this.media.pause();
    }
  }

  public async togglePlay(): Promise<void> {
    if (this.isPlaying()) this.pause();
    else await this.play();
  }

  public seekMs(targetMs: number, recordUndo = false): void {
    const dur = this.getDurationMs();
    const prevMs = this.getCurrentMs();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur - 50, targetMs) : targetMs);

    if (recordUndo && Math.abs(clamped - prevMs) >= 8000) {
      this.setUndoSeek(prevMs);
    }

    this.media.currentTime = clamped / 1000;

    const chIdx = this.findChapterIndex(clamped);
    if (chIdx !== this.currentChapterIndex) {
      this.currentChapterIndex = chIdx;
      this.events.onChapterChange?.(chIdx);
      updateMediaSessionMetadata(this.book, this.chapters[chIdx] ?? null, this.coverUrl);
      const track = this.tracks[chIdx];
      if (track?.lyrics) void ensureTrackLyricsLoaded(track);
    }

    void wordIndex.ensureWindowLoaded(chIdx).then(() => {
      syncClock.syncOnce(true);
    });
    updateMediaSessionPosition(dur / 1000, clamped / 1000, this.media.playbackRate);
    void this.persistProgress(true);
  }

  public skipBySeconds(deltaSec: number): void {
    const nextMs = this.getCurrentMs() + deltaSec * 1000;
    this.seekMs(nextMs, false);
  }

  public undoLastSeek(): void {
    if (!this.undoSeek) return;
    const prev = this.undoSeek.previousMs;
    this.clearUndoSeek();
    this.seekMs(prev, false);
  }

  public setUndoSeek(previousMs: number): void {
    if (this.undoTimer !== null) clearTimeout(this.undoTimer);
    this.undoSeek = { previousMs, createdAt: Date.now() };
    this.events.onUndoSeekChange?.(this.undoSeek);
    this.undoTimer = window.setTimeout(() => {
      this.clearUndoSeek();
    }, 10000);
  }

  public clearUndoSeek(): void {
    if (this.undoTimer !== null) {
      clearTimeout(this.undoTimer);
      this.undoTimer = null;
    }
    if (this.undoSeek) {
      this.undoSeek = null;
      this.events.onUndoSeekChange?.(null);
    }
  }

  public previousChapter(): void {
    if (this.chapters.length === 0) {
      this.seekMs(0, true);
      return;
    }
    const curMs = this.getCurrentMs();
    const curChap = this.chapters[this.currentChapterIndex];
    if (curChap && curMs - curChap.startMs > 3000) {
      void this.jumpToChapter(this.currentChapterIndex);
    } else if (this.currentChapterIndex > 0) {
      void this.jumpToChapter(this.currentChapterIndex - 1);
    } else {
      void this.jumpToChapter(0);
    }
  }

  public nextChapter(): void {
    if (this.currentChapterIndex < this.chapters.length - 1) {
      void this.jumpToChapter(this.currentChapterIndex + 1);
    }
  }

  public async jumpToChapter(chapterIndex: number, autoPlay?: boolean): Promise<void> {
    const chap = this.chapters[chapterIndex];
    if (!chap) return;
    let targetMs = chap.startMs + (this.book?.skipIntroSec ?? 0) * 1000;

    if (this.book?.kind === 'tracks' && this.tracks[chapterIndex]?.lyrics) {
      await ensureTrackLyricsLoaded(this.tracks[chapterIndex]);
    }

    if (this.settings?.snapChapterToSentence) {
      await wordIndex.ensureWindowLoaded(chapterIndex);
      targetMs = wordIndex.findNearestSentenceStartMs(chap.startMs);
    }

    this.seekMs(targetMs, true);
    if (autoPlay) {
      await this.play();
    }
  }

  public replayCurrentSentence(): void {
    const curWord = syncClock.getLastWordIndex();
    const idx = curWord >= 0 ? curWord : wordIndex.locate(syncClock.getSyncedTimeMs());
    if (idx < 0) {
      this.skipBySeconds(-5);
      return;
    }
    const sentence = wordIndex.getSentenceBounds(idx);
    if (sentence) {
      this.seekMs(Math.max(0, sentence.startMs - (this.book?.offsetMs || 0)), false);
      void this.play();
    }
  }

  public toggleSentenceLoop(): { startMs: number; endMs: number } | null {
    if (syncClock.getLoopRange()) {
      syncClock.setLoopRange(null);
      return null;
    }
    const curWord = syncClock.getLastWordIndex();
    const idx = curWord >= 0 ? curWord : wordIndex.locate(syncClock.getSyncedTimeMs());
    if (idx < 0) return null;
    const sentence = wordIndex.getSentenceBounds(idx);
    if (!sentence) return null;
    const offset = this.book?.offsetMs || 0;
    const range = {
      startMs: Math.max(0, sentence.startMs - offset),
      endMs: Math.max(sentence.startMs + 250, sentence.endMs - offset + 120),
    };
    syncClock.setLoopRange(range);
    this.seekMs(range.startMs, false);
    void this.play();
    return range;
  }

  public setRate(rate: number): void {
    const clamped = Math.round(Math.max(0.5, Math.min(3.5, rate)) * 20) / 20;
    this.media.playbackRate = clamped;
    this.events.onRateChange?.(clamped);
    updateMediaSessionPosition(
      this.getDurationMs() / 1000,
      this.getCurrentMs() / 1000,
      clamped
    );
    void this.persistProgress(true);
  }

  public setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.userVolume = clamped;
    this.media.volume = clamped;
    sleepTimer.setBaseVolume(clamped);
    this.events.onVolumeChange?.(clamped);
  }

  public setBoostDb(dbValue: number): void {
    this.media.setBoostDb(dbValue);
  }

  private computeSmartRewindMs(pausedMs: number): number {
    const maxSec = this.settings?.smartRewindMaxSec ?? 15;
    if (pausedMs < 15_000 || maxSec <= 0) return 0;
    const minPause = 15_000;
    const dayMs = 86_400_000;
    const ratio =
      Math.log(Math.min(pausedMs, dayMs) / minPause) / Math.log(dayMs / minPause);
    return Math.round(Math.max(0, Math.min(1, ratio)) * maxSec * 1000);
  }

  private findChapterIndex(posMs: number): number {
    if (this.chapters.length === 0) return 0;
    let lo = 0;
    let hi = this.chapters.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.chapters[mid].startMs <= posMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  public async persistProgress(force = false): Promise<void> {
    if (!this.book) return;
    const now = Date.now();
    if (!force && now - this.lastSavedAt < 4800) return;
    this.lastSavedAt = now;

    const posMs = this.getCurrentMs();
    const activeTrack = this.media.getActiveTrack();
    await db.progress.put({
      bookId: this.book.id,
      positionMs: posMs,
      trackNo: activeTrack?.trackNo,
      trackOrderIndex: activeTrack?.orderIndex,
      trackPositionMs: activeTrack ? this.media.getLocalTrackPositionMs() : undefined,
      rate: this.getRate(),
      updatedAt: now,
      completedChapters: this.getCompletedChapters(),
    });

    if (this.pendingSessionMs >= 2000) {
      const addMs = this.pendingSessionMs;
      this.pendingSessionMs = 0;
      const dateKey = getDateKey();
      const existing = await db.listeningSessions
        .where('[bookId+dateKey]')
        .equals([this.book.id, dateKey])
        .first();
      if (existing && existing.id !== undefined) {
        await db.listeningSessions.update(existing.id, {
          durationMs: existing.durationMs + addMs,
          updatedAt: now,
        });
      } else {
        await db.listeningSessions.add({
          bookId: this.book.id,
          dateKey,
          durationMs: addMs,
          updatedAt: now,
        });
      }
    }
  }

  private handlePlay = () => {
    this.lastSessionTickAt = Date.now();
    syncClock.start();
    setMediaSessionPlaybackState('playing');
    this.events.onPlaybackChange?.(true);
    if (this.settings?.keepScreenOn) {
      void wakeLockController.setWanted(true);
    }
  };

  private handlePause = () => {
    this.lastPausedAt = Date.now();
    syncClock.stop();
    setMediaSessionPlaybackState('paused');
    this.events.onPlaybackChange?.(false);
    void wakeLockController.setWanted(false);
    void this.persistProgress(true);
  };

  private handleSeeked = () => {
    syncClock.syncOnce(true);
    void this.persistProgress(true);
  };

  private handleTrackChange = () => {
    if (!this.book) return;
    const prevIdx = this.currentChapterIndex;
    const chIdx = this.media.getActiveTrackIndex();
    if (chIdx !== prevIdx) {
      if (chIdx === prevIdx + 1) {
        this.completedChapters.add(prevIdx);
        this.events.onChapterCompleted?.(prevIdx);
        if (this.settings?.pauseAtChapterEnd && this.isPlaying()) {
          this.pause();
        }
      }
      this.currentChapterIndex = chIdx;
      this.events.onChapterChange?.(chIdx);
      updateMediaSessionMetadata(this.book, this.chapters[chIdx] ?? null, this.coverUrl);
      void wordIndex.ensureWindowLoaded(chIdx).then(() => syncClock.syncOnce(true));
      void this.persistProgress(true);
    }
  };

  private handleTimeUpdate = () => {
    if (!this.book) return;
    const posMs = this.getCurrentMs();
    const now = Date.now();

    if (this.isPlaying()) {
      if (this.lastSessionTickAt > 0) {
        const dt = now - this.lastSessionTickAt;
        if (dt > 0 && dt < 5000) {
          this.pendingSessionMs += dt;
        }
      }
      this.lastSessionTickAt = now;
    }

    sleepTimer.check(posMs, this.getRate(), this.isPlaying());

    const chIdx =
      this.media.getMode() === 'tracks'
        ? this.media.getActiveTrackIndex()
        : this.findChapterIndex(posMs);

    // Mark current track/chapter finished at ~98% completion (Plan §9)
    const curChap = this.chapters[chIdx];
    if (curChap && !this.completedChapters.has(chIdx)) {
      const chapLen = Math.max(1000, curChap.endMs - curChap.startMs);
      const chapPos = posMs - curChap.startMs;
      if (chapPos / chapLen >= 0.98) {
        this.completedChapters.add(chIdx);
        this.events.onChapterCompleted?.(chIdx);
      }
    }

    if (chIdx !== this.currentChapterIndex) {
      const prevIdx = this.currentChapterIndex;
      if (chIdx === prevIdx + 1 && !this.completedChapters.has(prevIdx)) {
        this.completedChapters.add(prevIdx);
        this.events.onChapterCompleted?.(prevIdx);
        if (this.settings?.pauseAtChapterEnd && this.isPlaying()) {
          this.pause();
        }
      }
      this.currentChapterIndex = chIdx;
      this.events.onChapterChange?.(chIdx);
      updateMediaSessionMetadata(this.book, this.chapters[chIdx] ?? null, this.coverUrl);
      void wordIndex.ensureWindowLoaded(chIdx);
    }

    if (this.isPlaying()) {
      void this.persistProgress(false);
    }
  };

  private handleEnded = () => {
    if (this.chapters.length > 0) {
      this.completedChapters.add(this.chapters.length - 1);
      this.events.onChapterCompleted?.(this.chapters.length - 1);
    }
    syncClock.stop();
    setMediaSessionPlaybackState('paused');
    this.events.onPlaybackChange?.(false);
    void wakeLockController.setWanted(false);
    void this.persistProgress(true);
    if (this.book) {
      this.events.onBookEnded?.(this.book.id);
    }
  };

  private handleError = () => {
    const msg = this.media.getLastErrorMessage();
    if (msg === 'FOLDER_PERMISSION_REQUIRED') {
      this.events.onAuthOrPermissionNeeded?.('device-folder');
    } else if (msg === 'DRIVE_AUTH_REQUIRED') {
      this.events.onAuthOrPermissionNeeded?.('google-drive');
    } else {
      this.events.onError?.(msg || 'Unable to decode or stream this audio file.');
    }
  };

  private handleVisibility = () => {
    if (document.hidden) {
      void this.persistProgress(true);
    }
  };
}

export const audioEngine = new AudioEngine();
