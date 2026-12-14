import { ensureTrackLyricsLoaded, resolveTrackAudioUrl, startBackgroundLyricsQueue, stopBackgroundLyricsQueue } from './trackSource';
import type { TrackRef } from '../types/models';

type MediaEventName =
  | 'play'
  | 'pause'
  | 'seeked'
  | 'timeupdate'
  | 'ended'
  | 'error'
  | 'loadedmetadata'
  | 'trackchange';

interface AudioSlot {
  el: HTMLAudioElement;
  trackIndex: number;
  objectUrl: string | null;
  revokeOnRelease: boolean;
  abortController: AbortController | null;
}

/**
 * Virtual TimelineMedia (Plan §4):
 * Exposes HTMLAudioElement-compatible properties (currentTime, duration, paused, playbackRate, volume,
 * play(), pause(), events) in whole-book seconds across either a single audio file OR N multi-track files.
 * Uses two <audio> elements to preload the next track and swap seamlessly on `ended`.
 */
export class TimelineMedia {
  private slotA: AudioSlot;
  private slotB: AudioSlot;
  private activeSlot: AudioSlot;
  private standbySlot: AudioSlot;

  private mode: 'single' | 'tracks' = 'single';
  private tracks: TrackRef[] = [];
  private activeTrackIndex = 0;
  private totalDurationSec = 0;
  private skipIntroSec = 0;
  private skipOutroSec = 0;
  private desiredRate = 1;
  private desiredVolume = 1;
  private isPlayingState = false;
  private listeners = new Map<MediaEventName, Set<() => void>>();
  private lastErrorMessage = '';

  // Optional Web Audio boost chain attached lazily across both slots
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private boostAttached = false;

  constructor() {
    this.slotA = this.createSlot();
    this.slotB = this.createSlot();
    this.activeSlot = this.slotA;
    this.standbySlot = this.slotB;
  }

  private createSlot(): AudioSlot {
    const el = document.createElement('audio');
    el.preload = 'metadata';
    el.crossOrigin = 'anonymous';
    this.applyPreservePitch(el);

    const slot: AudioSlot = {
      el,
      trackIndex: -1,
      objectUrl: null,
      revokeOnRelease: false,
      abortController: null,
    };

    el.addEventListener('play', () => {
      if (this.activeSlot === slot) {
        this.isPlayingState = true;
        this.emit('play');
      }
    });
    el.addEventListener('pause', () => {
      if (this.activeSlot === slot && !el.ended) {
        this.isPlayingState = false;
        this.emit('pause');
      }
    });
    el.addEventListener('seeked', () => {
      if (this.activeSlot === slot) {
        this.emit('seeked');
      }
    });
    el.addEventListener('timeupdate', () => {
      if (this.activeSlot === slot) {
        this.handleActiveTimeUpdate();
      }
    });
    el.addEventListener('ended', () => {
      if (this.activeSlot === slot) {
        void this.handleActiveEnded();
      }
    });
    el.addEventListener('loadedmetadata', () => {
      if (this.activeSlot === slot) {
        if (this.mode === 'single' && Number.isFinite(el.duration) && el.duration > 0) {
          this.totalDurationSec = el.duration;
        }
        this.emit('loadedmetadata');
      }
    });
    el.addEventListener('error', () => {
      if (this.activeSlot === slot) {
        this.lastErrorMessage = 'Unable to decode or stream audio track.';
        this.emit('error');
      }
    });

    return slot;
  }

  private applyPreservePitch(el: HTMLAudioElement) {
    const ext = el as HTMLAudioElement & {
      preservesPitch?: boolean;
      mozPreservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    ext.preservesPitch = true;
    ext.mozPreservesPitch = true;
    ext.webkitPreservesPitch = true;
  }

  public addEventListener(event: MediaEventName, cb: () => void) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
  }

  public removeEventListener(event: MediaEventName, cb: () => void) {
    this.listeners.get(event)?.delete(cb);
  }

  private emit(event: MediaEventName) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) cb();
  }

  public getLastErrorMessage(): string {
    return this.lastErrorMessage;
  }

  public getMode(): 'single' | 'tracks' {
    return this.mode;
  }

  public getTracks(): TrackRef[] {
    return this.tracks;
  }

  public getActiveTrackIndex(): number {
    return this.activeTrackIndex;
  }

  public getActiveTrack(): TrackRef | null {
    if (this.mode !== 'tracks') return null;
    return this.tracks[this.activeTrackIndex] ?? null;
  }

  public getLocalTrackPositionMs(): number {
    return Math.round((this.activeSlot.el.currentTime || 0) * 1000);
  }

  public setSkipMargins(introSec: number, outroSec: number) {
    this.skipIntroSec = Math.max(0, introSec || 0);
    this.skipOutroSec = Math.max(0, outroSec || 0);
  }

  // Whole-book virtual getters & setters
  public get currentTime(): number {
    const local = this.activeSlot.el.currentTime || 0;
    if (this.mode === 'single') return local;
    const track = this.tracks[this.activeTrackIndex];
    if (!track) return local;
    return track.startMs / 1000 + local;
  }

  public set currentTime(globalSec: number) {
    const clamped = Math.max(0, this.totalDurationSec > 0 ? Math.min(this.totalDurationSec - 0.05, globalSec) : globalSec);
    if (this.mode === 'single') {
      try {
        this.activeSlot.el.currentTime = clamped;
      } catch {
        // ignore
      }
      return;
    }
    void this.seekGlobalTrackTime(clamped, this.isPlayingState);
  }

  public get duration(): number {
    if (this.mode === 'single') {
      const d = this.activeSlot.el.duration;
      return Number.isFinite(d) && d > 0 ? d : this.totalDurationSec;
    }
    return this.totalDurationSec;
  }

  public get paused(): boolean {
    return this.activeSlot.el.paused;
  }

  public get ended(): boolean {
    if (this.mode === 'single') return this.activeSlot.el.ended;
    return (
      this.activeTrackIndex >= this.tracks.length - 1 &&
      this.activeSlot.el.ended
    );
  }

  public get readyState(): number {
    return this.activeSlot.el.readyState;
  }

  public get playbackRate(): number {
    return this.desiredRate;
  }

  public set playbackRate(rate: number) {
    this.desiredRate = Math.max(0.5, Math.min(3.5, rate || 1));
    this.slotA.el.playbackRate = this.desiredRate;
    this.slotB.el.playbackRate = this.desiredRate;
    this.applyPreservePitch(this.slotA.el);
    this.applyPreservePitch(this.slotB.el);
  }

  public get volume(): number {
    return this.desiredVolume;
  }

  public set volume(v: number) {
    this.desiredVolume = Math.max(0, Math.min(1, v));
    this.slotA.el.volume = this.desiredVolume;
    this.slotB.el.volume = this.desiredVolume;
  }

  public setBoostDb(dbValue: number) {
    const clampedDb = Math.max(0, Math.min(12, dbValue || 0));
    if (clampedDb === 0 && !this.boostAttached) return;
    try {
      if (!this.audioCtx) {
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return;
        this.audioCtx = new Ctx();
        this.gainNode = this.audioCtx.createGain();
        const srcA = this.audioCtx.createMediaElementSource(this.slotA.el);
        const srcB = this.audioCtx.createMediaElementSource(this.slotB.el);
        srcA.connect(this.gainNode);
        srcB.connect(this.gainNode);
        this.gainNode.connect(this.audioCtx.destination);
        this.boostAttached = true;
      }
      if (this.gainNode) {
        this.gainNode.gain.value = Math.pow(10, clampedDb / 20);
      }
    } catch {
      // ignore if MediaElementSource cannot attach
    }
  }

  private clearSlot(slot: AudioSlot) {
    slot.abortController?.abort();
    slot.abortController = null;
    slot.el.pause();
    slot.el.removeAttribute('src');
    slot.el.load();
    if (slot.objectUrl && slot.revokeOnRelease) {
      URL.revokeObjectURL(slot.objectUrl);
    }
    slot.objectUrl = null;
    slot.revokeOnRelease = false;
    slot.trackIndex = -1;
  }

  public loadSingle(url: string, durationSec: number, initialSec = 0) {
    stopBackgroundLyricsQueue();
    this.mode = 'single';
    this.tracks = [];
    this.activeTrackIndex = 0;
    this.totalDurationSec = durationSec;
    this.isPlayingState = false;

    this.clearSlot(this.standbySlot);
    if (this.activeSlot.objectUrl && this.activeSlot.revokeOnRelease) {
      URL.revokeObjectURL(this.activeSlot.objectUrl);
    }
    this.activeSlot.objectUrl = url;
    this.activeSlot.revokeOnRelease = false; // OPFS cache owns single-file URLs
    this.activeSlot.trackIndex = 0;

    if (this.activeSlot.el.src !== url) {
      this.activeSlot.el.src = url;
      this.activeSlot.el.load();
    }
    this.activeSlot.el.playbackRate = this.desiredRate;
    this.activeSlot.el.volume = this.desiredVolume;
    this.applyPreservePitch(this.activeSlot.el);

    const applySeek = () => {
      try {
        this.activeSlot.el.currentTime = Math.max(0, initialSec);
      } catch {
        // ignore
      }
    };
    if (this.activeSlot.el.readyState >= 1) {
      applySeek();
    } else {
      this.activeSlot.el.addEventListener('loadedmetadata', applySeek, { once: true });
    }
  }

  public async loadTracks(
    tracks: TrackRef[],
    initialGlobalSec: number,
    skipIntroSec = 0,
    skipOutroSec = 0
  ): Promise<void> {
    stopBackgroundLyricsQueue();
    this.mode = 'tracks';
    this.tracks = tracks;
    this.skipIntroSec = Math.max(0, skipIntroSec);
    this.skipOutroSec = Math.max(0, skipOutroSec);
    this.isPlayingState = false;

    const last = tracks[tracks.length - 1];
    this.totalDurationSec = last ? (last.startMs + last.durationMs) / 1000 : 0;

    this.clearSlot(this.activeSlot);
    this.clearSlot(this.standbySlot);

    if (tracks.length === 0) return;

    await this.seekGlobalTrackTime(Math.max(0, initialGlobalSec), false);
    startBackgroundLyricsQueue(tracks, this.activeTrackIndex);
  }

  public findTrackIndexForGlobalSec(globalSec: number): number {
    const ms = Math.max(0, globalSec * 1000);
    let lo = 0;
    let hi = this.tracks.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.tracks[mid].startMs <= ms) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  private async loadTrackIntoSlot(slot: AudioSlot, trackIdx: number, localSec: number): Promise<boolean> {
    const track = this.tracks[trackIdx];
    if (!track || track.missing) return false;

    this.clearSlot(slot);
    const controller = new AbortController();
    slot.abortController = controller;
    slot.trackIndex = trackIdx;

    try {
      const url = await resolveTrackAudioUrl(track, controller.signal);
      if (controller.signal.aborted) {
        URL.revokeObjectURL(url);
        return false;
      }
      slot.objectUrl = url;
      slot.revokeOnRelease = true;
      slot.el.src = url;
      slot.el.playbackRate = this.desiredRate;
      slot.el.volume = this.desiredVolume;
      this.applyPreservePitch(slot.el);
      slot.el.load();

      await new Promise<void>((resolve) => {
        const done = () => {
          slot.el.removeEventListener('loadedmetadata', done);
          slot.el.removeEventListener('error', done);
          resolve();
        };
        if (slot.el.readyState >= 1) {
          resolve();
        } else {
          slot.el.addEventListener('loadedmetadata', done, { once: true });
          slot.el.addEventListener('error', done, { once: true });
        }
      });

      const dur = Number.isFinite(slot.el.duration) && slot.el.duration > 0 ? slot.el.duration : track.durationMs / 1000;
      const safeLocal = Math.max(0, Math.min(Math.max(0, dur - 0.05), localSec));
      try {
        slot.el.currentTime = safeLocal;
      } catch {
        // ignore
      }
      return true;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return false;
      const msg = err instanceof Error ? err.message : 'Unable to load audio track.';
      this.lastErrorMessage = msg;
      this.emit('error');
      return false;
    }
  }

  private preloadNextTrack(nextIdx: number) {
    if (this.mode !== 'tracks') return;
    if (nextIdx < 0 || nextIdx >= this.tracks.length) {
      this.clearSlot(this.standbySlot);
      return;
    }
    if (this.standbySlot.trackIndex === nextIdx && this.standbySlot.objectUrl) return;
    const nextTrack = this.tracks[nextIdx];
    if (nextTrack?.lyrics) {
      void ensureTrackLyricsLoaded(nextTrack);
    }
    // Avoid holding two giant Drive audio blobs in memory simultaneously (>80 MB)
    if (nextTrack?.file.kind === 'drive' && nextTrack.size > 80 * 1024 * 1024) {
      this.clearSlot(this.standbySlot);
      return;
    }
    void this.loadTrackIntoSlot(this.standbySlot, nextIdx, this.skipIntroSec);
  }

  public async seekGlobalTrackTime(globalSec: number, autoPlay: boolean): Promise<void> {
    if (this.mode !== 'tracks' || this.tracks.length === 0) return;
    const targetIdx = this.findTrackIndexForGlobalSec(globalSec);
    const track = this.tracks[targetIdx];
    const localSec = Math.max(0, globalSec - track.startMs / 1000);

    // Same track already loaded -> instant seek
    if (this.activeSlot.trackIndex === targetIdx && this.activeSlot.objectUrl) {
      try {
        this.activeSlot.el.currentTime = localSec;
      } catch {
        // ignore
      }
      this.emit('seeked');
      if (autoPlay && this.activeSlot.el.paused) {
        await this.play();
      }
      return;
    }

    // Check if standby slot already preloaded this exact track!
    if (this.standbySlot.trackIndex === targetIdx && this.standbySlot.objectUrl) {
      this.activeSlot.el.pause();
      const prev = this.activeSlot;
      this.activeSlot = this.standbySlot;
      this.standbySlot = prev;
      this.clearSlot(this.standbySlot);
      this.activeTrackIndex = targetIdx;
      try {
        this.activeSlot.el.currentTime = localSec;
      } catch {
        // ignore
      }
      this.activeSlot.el.playbackRate = this.desiredRate;
      this.activeSlot.el.volume = this.desiredVolume;
      if (track.lyrics) void ensureTrackLyricsLoaded(track);
      this.preloadNextTrack(targetIdx + 1);
      this.emit('trackchange');
      this.emit('seeked');
      if (autoPlay) await this.play();
      return;
    }

    // Load fresh track into active slot
    this.activeSlot.el.pause();
    this.activeTrackIndex = targetIdx;
    if (track.lyrics) void ensureTrackLyricsLoaded(track);
    const ok = await this.loadTrackIntoSlot(this.activeSlot, targetIdx, localSec);
    if (!ok) return;
    this.preloadNextTrack(targetIdx + 1);
    this.emit('trackchange');
    this.emit('seeked');
    if (autoPlay) await this.play();
  }

  public async play(): Promise<void> {
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => {});
    }
    // If multi-track book has not loaded its active track yet (e.g. after permission reconnect)
    if (this.mode === 'tracks' && !this.activeSlot.objectUrl && this.tracks[this.activeTrackIndex]) {
      const ok = await this.loadTrackIntoSlot(
        this.activeSlot,
        this.activeTrackIndex,
        this.skipIntroSec
      );
      if (!ok) return;
      this.preloadNextTrack(this.activeTrackIndex + 1);
    }
    await this.activeSlot.el.play();
  }

  public pause(): void {
    this.isPlayingState = false;
    this.activeSlot.el.pause();
    this.standbySlot.el.pause();
  }

  private handleActiveTimeUpdate() {
    if (this.mode === 'tracks' && this.skipOutroSec > 0 && !this.activeSlot.el.paused) {
      const dur = this.activeSlot.el.duration;
      const cur = this.activeSlot.el.currentTime;
      if (
        Number.isFinite(dur) &&
        dur > this.skipIntroSec + this.skipOutroSec + 3 &&
        cur >= dur - this.skipOutroSec &&
        this.activeTrackIndex < this.tracks.length - 1
      ) {
        void this.handleActiveEnded();
        return;
      }
    }
    this.emit('timeupdate');
  }

  private async handleActiveEnded() {
    if (this.mode === 'single') {
      this.isPlayingState = false;
      this.emit('ended');
      return;
    }

    const nextIdx = this.activeTrackIndex + 1;
    if (nextIdx >= this.tracks.length) {
      this.isPlayingState = false;
      this.emit('ended');
      return;
    }

    const nextTrack = this.tracks[nextIdx];
    const startSec = this.skipIntroSec;

    // Instant swap if standby slot already preloaded nextIdx!
    if (this.standbySlot.trackIndex === nextIdx && this.standbySlot.objectUrl) {
      const finishedSlot = this.activeSlot;
      this.activeSlot = this.standbySlot;
      this.standbySlot = finishedSlot;
      this.activeTrackIndex = nextIdx;

      this.activeSlot.el.playbackRate = this.desiredRate;
      this.activeSlot.el.volume = this.desiredVolume;
      if (startSec > 0 && this.activeSlot.el.currentTime < startSec) {
        try {
          this.activeSlot.el.currentTime = startSec;
        } catch {
          // ignore
        }
      }
      this.clearSlot(this.standbySlot);
      if (nextTrack.lyrics) void ensureTrackLyricsLoaded(nextTrack);
      this.emit('trackchange');
      try {
        await this.activeSlot.el.play();
      } catch {
        this.isPlayingState = false;
        this.emit('pause');
      }
      this.preloadNextTrack(nextIdx + 1);
      return;
    }

    await this.seekGlobalTrackTime(nextTrack.startMs / 1000 + startSec, true);
  }
}
