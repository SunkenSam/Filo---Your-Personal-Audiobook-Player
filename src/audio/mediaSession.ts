import type { Book, Chapter } from '../types/models';

export interface MediaSessionCallbacks {
  onPlay: () => void;
  onPause: () => void;
  onSeekTo: (timeSec: number) => void;
  onSeekBackward: () => void;
  onSeekForward: () => void;
  onPrevChapter: () => void;
  onNextChapter: () => void;
}

/**
 * Integrates Chrome/Android Media Session API for lock screen, headset, and media notification controls (PDF p.8).
 */
export function updateMediaSessionMetadata(
  book: Book | null,
  chapter: Chapter | null,
  coverUrl: string | null
) {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  if (!book) {
    navigator.mediaSession.metadata = null;
    return;
  }

  const artwork: MediaImage[] = coverUrl
    ? [{ src: coverUrl, sizes: '512x512', type: 'image/png' }]
    : [{ src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' }];

  navigator.mediaSession.metadata = new MediaMetadata({
    title: chapter?.title || book.title,
    artist: book.author || 'Unknown Author',
    album: book.title,
    artwork,
  });
}

export function bindMediaSessionHandlers(
  callbacks: MediaSessionCallbacks,
  headsetMode: 'skip' | 'chapter'
) {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;

  const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try {
      ms.setActionHandler(action, handler);
    } catch {
      // Unsupported action in this browser
    }
  };

  safeSet('play', () => callbacks.onPlay());
  safeSet('pause', () => callbacks.onPause());
  safeSet('seekbackward', () => callbacks.onSeekBackward());
  safeSet('seekforward', () => callbacks.onSeekForward());
  safeSet('seekto', (details) => {
    if (typeof details.seekTime === 'number') {
      callbacks.onSeekTo(details.seekTime);
    }
  });
  safeSet('previoustrack', () => {
    if (headsetMode === 'chapter') callbacks.onPrevChapter();
    else callbacks.onSeekBackward();
  });
  safeSet('nexttrack', () => {
    if (headsetMode === 'chapter') callbacks.onNextChapter();
    else callbacks.onSeekForward();
  });
}

export function updateMediaSessionPosition(
  durationSec: number,
  positionSec: number,
  playbackRate: number
) {
  if (
    typeof navigator === 'undefined' ||
    !('mediaSession' in navigator) ||
    typeof navigator.mediaSession.setPositionState !== 'function'
  ) {
    return;
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) return;

  try {
    navigator.mediaSession.setPositionState({
      duration: durationSec,
      playbackRate: Math.max(0.25, playbackRate || 1),
      position: Math.max(0, Math.min(durationSec, positionSec)),
    });
  } catch {
    // Ignore transient range errors during source swap
  }
}

export function setMediaSessionPlaybackState(state: 'playing' | 'paused' | 'none') {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = state;
  } catch {
    // ignore
  }
}
