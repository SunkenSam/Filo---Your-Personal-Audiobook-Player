import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { syncClock } from '../sync/SyncClock';
import { applyNameCorrectionsToWord, wordIndex } from '../sync/wordIndex';
import { useAppStore } from '../store/useAppStore';
import type { TranscriptChunk } from '../types/models';

interface LyricsBlock {
  key: string;
  chapterIndex: number;
  firstWord: number;
  lastWord: number;
  startMs: number;
  endMs: number;
  words: Array<{ globalIndex: number; text: string; startMs: number }>;
}

function buildLyricsBlocks(
  chunks: TranscriptChunk[],
  regroupSentences: boolean,
  corrections: ReturnType<typeof wordIndex.getCorrections>
): LyricsBlock[] {
  const blocks: LyricsBlock[] = [];
  const isEndPunct = (s: string) => /[.!?।…]["'”’)]?$/.test(s);

  for (const chunk of chunks) {
    if (chunk.wordCount === 0) continue;

    if (!regroupSentences) {
      for (const cue of chunk.cues) {
        const words: LyricsBlock['words'] = [];
        for (let g = cue.firstWord; g <= cue.lastWord; g++) {
          const local = g - chunk.wordOffset;
          if (local >= 0 && local < chunk.wordCount) {
            words.push({
              globalIndex: g,
              text: applyNameCorrectionsToWord(chunk.text[local], corrections),
              startMs: chunk.startMs[local],
            });
          }
        }
        if (words.length > 0) {
          blocks.push({
            key: `cue-${chunk.chapterIndex}-${cue.id}`,
            chapterIndex: chunk.chapterIndex,
            firstWord: words[0].globalIndex,
            lastWord: words[words.length - 1].globalIndex,
            startMs: cue.startMs,
            endMs: cue.endMs,
            words,
          });
        }
      }
    } else {
      // Regroup by sentence punctuation (PDF p.3)
      let currentWords: LyricsBlock['words'] = [];
      let blockSeq = 0;
      for (let local = 0; local < chunk.wordCount; local++) {
        const g = chunk.wordOffset + local;
        const text = applyNameCorrectionsToWord(chunk.text[local], corrections);
        currentWords.push({
          globalIndex: g,
          text,
          startMs: chunk.startMs[local],
        });
        const shouldBreak =
          isEndPunct(text) || currentWords.length >= 18 || local === chunk.wordCount - 1;
        if (shouldBreak && currentWords.length > 0) {
          const lastLocal = currentWords[currentWords.length - 1].globalIndex - chunk.wordOffset;
          blocks.push({
            key: `sent-${chunk.chapterIndex}-${blockSeq++}`,
            chapterIndex: chunk.chapterIndex,
            firstWord: currentWords[0].globalIndex,
            lastWord: currentWords[currentWords.length - 1].globalIndex,
            startMs: currentWords[0].startMs,
            endMs: chunk.endMs[lastLocal] ?? currentWords[currentWords.length - 1].startMs + 300,
            words: currentWords,
          });
          currentWords = [];
        }
      }
    }
  }

  return blocks;
}

interface LyricsViewProps {
  onCenterTap?: () => void;
  onDoubleTapSkip?: (direction: 'back' | 'forward') => void;
}

export const LyricsView: React.FC<LyricsViewProps> = ({
  onCenterTap,
  onDoubleTapSkip,
}) => {
  const settings = useAppStore((s) => s.settings);
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const focusMode = useAppStore((s) => s.focusMode);

  const [chunkVersion, setChunkVersion] = useState(0);
  const [activeBlockIdx, setActiveBlockIdx] = useState(-1);
  const [manualPaused, setManualPaused] = useState(false);
  const [activeBlockDirection, setActiveBlockDirection] = useState<'above' | 'below'>('below');
  const [viewportHeight, setViewportHeight] = useState(600);

  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  const wordSpanMapRef = useRef<Map<number, HTMLSpanElement>>(new Map());
  const blockContentMapRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const blockToIdxRef = useRef<Array<{ first: number; last: number }>>([]);
  const activeWordRef = useRef<number>(-1);
  const activeBlockRef = useRef<number>(-1);
  const manualPausedRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const userScrollIntentRef = useRef(false);
  const programmaticTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; x: number } | null>(null);

  useEffect(() => {
    manualPausedRef.current = manualPaused;
  }, [manualPaused]);

  useEffect(() => {
    return wordIndex.subscribe(() => setChunkVersion((v) => v + 1));
  }, []);

  const blocks = useMemo(() => {
    const chunks = wordIndex.getLoadedChunks();
    const built = buildLyricsBlocks(
      chunks,
      settings.lyricsRegroupSentences,
      wordIndex.getCorrections()
    );
    blockToIdxRef.current = built.map((b) => ({ first: b.firstWord, last: b.lastWord }));
    return built;
  }, [chunkVersion, settings.lyricsRegroupSentences]);

  const edgePad = Math.max(160, Math.round(viewportHeight * 0.5));

  const virtualizer = useVirtualizer({
    count: blocks.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => Math.round(settings.lyricsFontSize * 3.1),
    paddingStart: edgePad,
    paddingEnd: edgePad,
    overscan: 8,
  });

  const markProgrammaticScroll = useCallback((durationMs: number) => {
    isProgrammaticScrollRef.current = true;
    userScrollIntentRef.current = false;
    if (programmaticTimerRef.current !== null) {
      clearTimeout(programmaticTimerRef.current);
    }
    programmaticTimerRef.current = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false;
      programmaticTimerRef.current = null;
    }, durationMs);
  }, []);

  const computeDesiredCenterTop = useCallback(
    (idx: number): number | null => {
      const container = scrollParentRef.current;
      if (!container) return null;

      const blockEl = blockContentMapRef.current.get(idx);
      if (blockEl) {
        const containerRect = container.getBoundingClientRect();
        const blockRect = blockEl.getBoundingClientRect();
        if (blockRect.height > 0) {
          // If a single block is unusually tall (>42% of viewport), center on the active word
          if (blockRect.height > container.clientHeight * 0.42 && activeWordRef.current >= 0) {
            const wordEl = wordSpanMapRef.current.get(activeWordRef.current);
            if (wordEl) {
              const wordRect = wordEl.getBoundingClientRect();
              const wordCenterInScroll =
                container.scrollTop + (wordRect.top - containerRect.top) + wordRect.height / 2;
              return Math.max(0, wordCenterInScroll - container.clientHeight / 2);
            }
          }
          const blockCenterInScroll =
            container.scrollTop + (blockRect.top - containerRect.top) + blockRect.height / 2;
          return Math.max(0, blockCenterInScroll - container.clientHeight / 2);
        }
      }

      const targetItem = virtualizer.getVirtualItems().find((it) => it.index === idx);
      if (targetItem) {
        return Math.max(0, targetItem.start + targetItem.size / 2 - container.clientHeight / 2);
      }
      return null;
    },
    [virtualizer]
  );

  const scrollToBlock = useCallback(
    (idx: number, smooth = true) => {
      const container = scrollParentRef.current;
      if (!container || idx < 0 || idx >= blocks.length) return;

      const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const desiredTop = computeDesiredCenterTop(idx);

      if (desiredTop === null) {
        // Distant jump: snap virtualizer into range first, then center precisely on measured DOM rect
        markProgrammaticScroll(300);
        virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'auto' });
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const c = scrollParentRef.current;
            const refined = computeDesiredCenterTop(idx);
            if (c && refined !== null) {
              markProgrammaticScroll(200);
              c.scrollTo({ top: refined, behavior: 'auto' });
            }
          });
        });
        return;
      }

      const distance = Math.abs(desiredTop - container.scrollTop);
      if (distance < 2) return;

      const behavior: ScrollBehavior =
        !smooth || prefersReduced || distance > container.clientHeight * 2.5 ? 'auto' : 'smooth';

      markProgrammaticScroll(behavior === 'smooth' ? 560 : 180);
      container.scrollTo({ top: desiredTop, behavior });
    },
    [blocks.length, computeDesiredCenterTop, markProgrammaticScroll, virtualizer]
  );

  const findBlockIndexForWord = useCallback((globalWordIdx: number): number => {
    const ranges = blockToIdxRef.current;
    if (ranges.length === 0 || globalWordIdx < 0) return -1;
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (globalWordIdx < ranges[mid].first) {
        hi = mid - 1;
      } else if (globalWordIdx > ranges[mid].last) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return -1;
  }, []);

  // Imperative word styling outside React render loop (PDF p.6-7)
  const applyWordDomState = useCallback(
    (blockIdx: number, activeWord: number) => {
      const block = blocks[blockIdx];
      if (!block) return;
      for (const w of block.words) {
        const el = wordSpanMapRef.current.get(w.globalIndex);
        if (!el) continue;
        if (w.globalIndex < activeWord) {
          el.classList.remove('active', 'word-pop', 'word-glow');
          el.classList.add('spoken');
          el.style.removeProperty('--p');
        } else if (w.globalIndex === activeWord) {
          el.classList.remove('spoken');
          el.classList.add('active');
          if (settings.lyricsWordPop) el.classList.add('word-pop');
          if (settings.lyricsWordGlow) el.classList.add('word-glow');
        } else {
          el.classList.remove('spoken', 'active', 'word-pop', 'word-glow');
          el.style.removeProperty('--p');
        }
      }
    },
    [blocks, settings.lyricsWordGlow, settings.lyricsWordPop]
  );

  const hasBlocks = blocks.length > 0;

  // Measure viewport height & re-center on layout/orientation changes
  useEffect(() => {
    const el = scrollParentRef.current;
    if (!el || !hasBlocks) return;

    const updateHeight = () => {
      const h = el.clientHeight;
      if (h > 0) {
        setViewportHeight((prev) => (Math.abs(prev - h) > 2 ? h : prev));
      }
    };

    updateHeight();
    const ro = new ResizeObserver(() => {
      updateHeight();
      if (!manualPausedRef.current && activeBlockRef.current >= 0) {
        requestAnimationFrame(() => scrollToBlock(activeBlockRef.current, false));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasBlocks, scrollToBlock]);

  // Clear programmatic flag promptly on native scrollend when supported
  useEffect(() => {
    const el = scrollParentRef.current;
    if (!el || !hasBlocks) return;
    const onScrollEnd = () => {
      if (isProgrammaticScrollRef.current && !userScrollIntentRef.current) {
        isProgrammaticScrollRef.current = false;
        if (programmaticTimerRef.current !== null) {
          clearTimeout(programmaticTimerRef.current);
          programmaticTimerRef.current = null;
        }
      }
    };
    el.addEventListener('scrollend', onScrollEnd);
    return () => el.removeEventListener('scrollend', onScrollEnd);
  }, [hasBlocks]);

  useEffect(() => {
    const unregister = syncClock.registerView({
      setActive: (prevWord, nextWord) => {
        // Clear previous word active class cleanly
        if (prevWord >= 0) {
          const prevEl = wordSpanMapRef.current.get(prevWord);
          if (prevEl) {
            prevEl.classList.remove('active', 'word-pop', 'word-glow');
            if (prevWord < nextWord) prevEl.classList.add('spoken');
            prevEl.style.removeProperty('--p');
          }
        }

        activeWordRef.current = nextWord;
        const bIdx = findBlockIndexForWord(nextWord);
        if (bIdx >= 0) {
          const prevBlock = activeBlockRef.current;
          if (bIdx !== prevBlock) {
            // Clear prior block's inline active states
            const oldBlock = blocks[prevBlock];
            if (oldBlock) {
              for (const w of oldBlock.words) {
                const el = wordSpanMapRef.current.get(w.globalIndex);
                if (el) {
                  el.classList.remove('active', 'word-pop', 'word-glow');
                  el.style.removeProperty('--p');
                }
              }
            }
            activeBlockRef.current = bIdx;
            setActiveBlockIdx(bIdx);
            if (!manualPausedRef.current) {
              // Smooth scroll during live playback; instant center on first mount
              scrollToBlock(bIdx, prevBlock >= 0);
            }
          }
          applyWordDomState(bIdx, nextWord);
        }
      },
      setFill: (wordIdx, progress) => {
        const el = wordSpanMapRef.current.get(wordIdx);
        if (el) {
          el.style.setProperty('--p', progress.toFixed(4));
        }
      },
    });

    return unregister;
  }, [applyWordDomState, blocks, findBlockIndexForWord, scrollToBlock]);

  // Re-sync active block index & re-center whenever blocks reload/shift (e.g. chapter chunk load/eviction)
  useEffect(() => {
    if (blocks.length === 0) return;
    const currentWord =
      activeWordRef.current >= 0 ? activeWordRef.current : syncClock.getLastWordIndex();
    const bIdx = currentWord >= 0 ? findBlockIndexForWord(currentWord) : 0;
    if (bIdx < 0) return;

    activeBlockRef.current = bIdx;
    setActiveBlockIdx(bIdx);

    const frame = requestAnimationFrame(() => {
      if (currentWord >= 0) {
        applyWordDomState(bIdx, currentWord);
      }
      if (!manualPausedRef.current) {
        scrollToBlock(bIdx, false);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [applyWordDomState, blocks, findBlockIndexForWord, scrollToBlock, settings.lyricsFontSize]);

  // Re-apply active word state when virtual rows remount
  useEffect(() => {
    if (activeWordRef.current >= 0 && activeBlockRef.current >= 0) {
      applyWordDomState(activeBlockRef.current, activeWordRef.current);
    }
  }, [activeBlockIdx, applyWordDomState, blocks]);

  // Mark genuine user scroll intent so programmatic smooth-scroll frames never pause auto-follow
  const markUserScrollIntent = () => {
    userScrollIntentRef.current = true;
    if (isProgrammaticScrollRef.current) {
      isProgrammaticScrollRef.current = false;
      if (programmaticTimerRef.current !== null) {
        clearTimeout(programmaticTimerRef.current);
        programmaticTimerRef.current = null;
      }
    }
  };

  // Detect manual user scrolling to pause auto-follow & show "Back to current"
  const handleScroll = () => {
    if (isProgrammaticScrollRef.current && !userScrollIntentRef.current) return;
    if (!manualPausedRef.current) {
      manualPausedRef.current = true;
      setManualPaused(true);
    }

    const container = scrollParentRef.current;
    if (container && activeBlockRef.current >= 0) {
      const desired = computeDesiredCenterTop(activeBlockRef.current);
      if (desired !== null) {
        setActiveBlockDirection(desired < container.scrollTop ? 'above' : 'below');
      } else {
        const items = virtualizer.getVirtualItems();
        const midItem = items[Math.floor(items.length / 2)]?.index ?? 0;
        setActiveBlockDirection(activeBlockRef.current < midItem ? 'above' : 'below');
      }
    }

    if (settings.bookAutoResumeIdle) {
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      idleTimerRef.current = window.setTimeout(() => {
        manualPausedRef.current = false;
        setManualPaused(false);
        if (activeBlockRef.current >= 0) {
          scrollToBlock(activeBlockRef.current, true);
        }
      }, 8000);
    }
  };

  useEffect(() => {
    return () => {
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      if (programmaticTimerRef.current !== null) clearTimeout(programmaticTimerRef.current);
    };
  }, []);

  const handleBackToCurrent = () => {
    if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
    manualPausedRef.current = false;
    setManualPaused(false);
    if (activeBlockRef.current >= 0) {
      scrollToBlock(activeBlockRef.current, true);
    }
  };

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!focusMode) return;
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('[data-word-seek]')) return;

    const now = Date.now();
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;

    if (
      lastTapRef.current &&
      now - lastTapRef.current.time < 320 &&
      Math.abs(lastTapRef.current.x - relX) < 0.25
    ) {
      lastTapRef.current = null;
      if (relX < 0.35) {
        onDoubleTapSkip?.('back');
        return;
      }
      if (relX > 0.65) {
        onDoubleTapSkip?.('forward');
        return;
      }
    }

    lastTapRef.current = { time: now, x: relX };
    window.setTimeout(() => {
      if (lastTapRef.current && Date.now() - lastTapRef.current.time >= 300) {
        lastTapRef.current = null;
        onCenterTap?.();
      }
    }, 310);
  };

  const seekToTime = (startMs: number) => {
    const offset = activeBook?.offsetMs || 0;
    const slope = activeBook?.driftSlope || 1;
    const rawMs = Math.max(0, (startMs - offset) / slope);
    if (manualPausedRef.current) {
      manualPausedRef.current = false;
      setManualPaused(false);
    }
    audioEngine.seekMs(rawMs, false);
    if (!audioEngine.isPlaying()) {
      void audioEngine.play();
    }
  };

  if (blocks.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
        <p className="text-lg font-medium" style={{ color: 'var(--text-primary)' }}>
          No synced transcript loaded for this chapter
        </p>
        <p className="mt-2 text-sm max-w-md" style={{ color: 'var(--text-muted)' }}>
          Import an Enhanced LRC or SRT transcript alongside your audio file to read in Lyrics or Book mode.
        </p>
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col" onClick={handleContainerClick}>
      <div
        ref={scrollParentRef}
        onScroll={handleScroll}
        onWheel={markUserScrollIntent}
        onTouchStart={markUserScrollIntent}
        onTouchMove={markUserScrollIntent}
        onPointerDown={(e) => {
          // Only mark scroll intent for scrollbar drag or touch/pen drag; regular clicks on words seek
          if (e.pointerType !== 'mouse' || e.target === scrollParentRef.current) {
            markUserScrollIntent();
          }
        }}
        aria-live="off"
        className="flex-1 min-h-0 overflow-y-auto folio-scroll px-6 sm:px-10 md:px-14"
        style={{
          maskImage:
            'linear-gradient(to bottom, transparent 0%, black 11%, black 85%, transparent 100%)',
          WebkitMaskImage:
            'linear-gradient(to bottom, transparent 0%, black 11%, black 85%, transparent 100%)',
        }}
      >
        {/* Virtualized list with exact paddingStart/paddingEnd so active line centers cleanly */}
        <div
          className="relative mx-auto w-full max-w-3xl"
          style={{
            height: `${virtualizer.getTotalSize()}px`,
          }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const block = blocks[vRow.index];
            const effectiveActiveIdx = activeBlockIdx >= 0 ? activeBlockIdx : 0;
            const delta = vRow.index - effectiveActiveIdx;
            const isCurrent = delta === 0;
            const isPast = delta < 0;

            // Blur limited to nearest 2–3 upcoming blocks for performance (PDF p.3)
            let blurPx = 0;
            let opacity = 1;
            if (isPast) {
              opacity = Math.max(0.18, 0.42 + delta * 0.08);
            } else if (delta > 0) {
              opacity = Math.max(0.22, 0.56 - delta * 0.1);
              if (delta === 1) blurPx = 1.2;
              else if (delta === 2) blurPx = 2.6;
              else if (delta === 3) blurPx = 3.8;
              else blurPx = 4;
            }

            const prevBlock = blocks[vRow.index - 1];
            const showChapterDivider =
              vRow.index === 0 || (prevBlock && prevBlock.chapterIndex !== block.chapterIndex);
            const chapTitle = activeChapters[block.chapterIndex]?.title;

            return (
              <div
                key={block.key}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 right-0"
                style={{
                  transform: `translate3d(0, ${vRow.start}px, 0)`,
                }}
              >
                {showChapterDivider && chapTitle && (
                  <div
                    className="mb-3 pt-4 text-xs font-medium tracking-wide"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    Chapter {block.chapterIndex + 1} · {chapTitle}
                  </div>
                )}

                <div
                  ref={(el) => {
                    if (el) blockContentMapRef.current.set(vRow.index, el);
                    else blockContentMapRef.current.delete(vRow.index);
                  }}
                  role="button"
                  tabIndex={0}
                  onClick={() => seekToTime(block.startMs)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      seekToTime(block.startMs);
                    }
                  }}
                  aria-label={`Seek to line: ${block.words.map((w) => w.text).join(' ')}`}
                  className="py-3.5 text-left rounded-2xl transition-[opacity,filter,transform] duration-300 ease-out cursor-pointer focus-visible:outline-2 focus-visible:outline-white/70"
                  style={{
                    fontFamily: 'var(--font-lyrics)',
                    fontSize: `clamp(26px, ${settings.lyricsFontSize * 0.082}vw + 16px, ${settings.lyricsFontSize}px)`,
                    lineHeight: 1.26,
                    fontWeight: isCurrent ? 500 : 400,
                    opacity,
                    filter: blurPx > 0 ? `blur(${blurPx}px)` : 'none',
                    transform: isCurrent ? 'scale(1)' : 'scale(0.975)',
                    transformOrigin: 'left center',
                  }}
                >
                  {block.words.map((w, idx) => (
                    <React.Fragment key={w.globalIndex}>
                      <span
                        data-word-seek={w.globalIndex}
                        ref={(el) => {
                          if (el) wordSpanMapRef.current.set(w.globalIndex, el);
                          else wordSpanMapRef.current.delete(w.globalIndex);
                        }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          seekToTime(w.startMs);
                        }}
                        className={`word-fill ${
                          isPast
                            ? 'spoken'
                            : isCurrent && w.globalIndex < activeWordRef.current
                            ? 'spoken'
                            : ''
                        }`}
                      >
                        {w.text}
                      </span>
                      {idx < block.words.length - 1 ? ' ' : ''}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* [Back to current] pill button when user scrolls manually */}
      {manualPaused && (
        <div className="pointer-events-none absolute bottom-5 inset-x-0 flex justify-center z-20">
          <button
            type="button"
            onClick={handleBackToCurrent}
            className="pointer-events-auto min-h-[44px] inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-sm font-medium shadow-lg transition-transform active:scale-95 cursor-pointer"
            style={{
              backgroundColor: 'var(--md-primary-container, var(--surface-elevated))',
              color: 'var(--md-on-primary-container, var(--text-primary))',
            }}
          >
            {activeBlockDirection === 'above' ? (
              <ArrowUp className="w-4 h-4" />
            ) : (
              <ArrowDown className="w-4 h-4" />
            )}
            <span>Back to current</span>
          </button>
        </div>
      )}
    </div>
  );
};
