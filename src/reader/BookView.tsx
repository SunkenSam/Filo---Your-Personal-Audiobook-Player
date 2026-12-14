import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  BookOpen,
  Clock,
  Copy,
  Merge,
  Scissors,
  User,
  X,
} from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { db } from '../storage/db';
import { syncClock } from '../sync/SyncClock';
import { applyNameCorrectionsToWord, wordIndex } from '../sync/wordIndex';
import { useAppStore } from '../store/useAppStore';
import { measureVisualLineBand, type LineBandRect } from './lineBands';
import type { BookmarkColour, Paragraph, TranscriptChunk } from '../types/models';

interface BookParagraphItem {
  key: string;
  chapterIndex: number;
  paragraph: Paragraph;
  words: Array<{ globalIndex: number; text: string; startMs: number; endMs: number }>;
}

function buildBookParagraphs(
  chunks: TranscriptChunk[],
  corrections: ReturnType<typeof wordIndex.getCorrections>
): BookParagraphItem[] {
  const items: BookParagraphItem[] = [];
  for (const chunk of chunks) {
    for (const para of chunk.paragraphs) {
      const words: BookParagraphItem['words'] = [];
      for (let g = para.firstWord; g <= para.lastWord; g++) {
        const local = g - chunk.wordOffset;
        if (local >= 0 && local < chunk.wordCount) {
          words.push({
            globalIndex: g,
            text: applyNameCorrectionsToWord(chunk.text[local], corrections),
            startMs: chunk.startMs[local],
            endMs: chunk.endMs[local],
          });
        }
      }
      if (words.length > 0) {
        items.push({
          key: `para-${chunk.chapterIndex}-${para.id}`,
          chapterIndex: chunk.chapterIndex,
          paragraph: para,
          words,
        });
      }
    }
  }
  return items;
}

interface WordPopoverState {
  globalIndex: number;
  chapterIndex: number;
  paragraphId: number;
  wordText: string;
  startMs: number;
  sentenceText: string;
  x: number;
  y: number;
}

interface BookViewProps {
  onCenterTap?: () => void;
  onDoubleTapSkip?: (direction: 'back' | 'forward') => void;
}

export const BookView: React.FC<BookViewProps> = ({
  onCenterTap,
  onDoubleTapSkip,
}) => {
  const settings = useAppStore((s) => s.settings);
  const activeBook = useAppStore((s) => s.activeBook);
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeBookmarks = useAppStore((s) => s.activeBookmarks);
  const activeCharacterNotes = useAppStore((s) => s.activeCharacterNotes);
  const activeSearchQuery = useAppStore((s) => s.activeSearchQuery);
  const focusMode = useAppStore((s) => s.focusMode);
  const addBookmark = useAppStore((s) => s.addBookmark);
  const saveCharacterNote = useAppStore((s) => s.saveCharacterNote);
  const showToast = useAppStore((s) => s.showToast);

  const [chunkVersion, setChunkVersion] = useState(0);
  const [manualPaused, setManualPaused] = useState(false);
  const [activeParaDir, setActiveParaDir] = useState<'above' | 'below'>('below');
  const [popover, setPopover] = useState<WordPopoverState | null>(null);
  const [popoverTab, setPopoverTab] = useState<'actions' | 'note' | 'fix' | 'character'>('actions');
  const [noteInput, setNoteInput] = useState('');
  const [colourInput, setColourInput] = useState<BookmarkColour>('amber');
  const [fixWordInput, setFixWordInput] = useState('');
  const [shiftMsInput, setShiftMsInput] = useState('0');
  const [charNoteInput, setCharNoteInput] = useState('');

  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  const lineBandRef = useRef<HTMLDivElement | null>(null);
  const rulerTopRef = useRef<HTMLDivElement | null>(null);
  const rulerBottomRef = useRef<HTMLDivElement | null>(null);
  const wordSpanMapRef = useRef<Map<number, HTMLSpanElement>>(new Map());
  const paraElMapRef = useRef<Map<number, HTMLParagraphElement>>(new Map());
  const activeWordRef = useRef<number>(-1);
  const activeParaIdxRef = useRef<number>(0);
  const isProgrammaticScrollRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const lastTapRef = useRef<{ time: number; x: number } | null>(null);

  useEffect(() => {
    return wordIndex.subscribe(() => setChunkVersion((v) => v + 1));
  }, []);

  const paragraphs = useMemo(() => {
    return buildBookParagraphs(wordIndex.getLoadedChunks(), wordIndex.getCorrections());
  }, [chunkVersion]);

  const useTwoColumnLayout = settings.bookTwoColumn;

  const virtualizer = useVirtualizer({
    count: useTwoColumnLayout ? 0 : paragraphs.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: (i) => {
      const words = paragraphs[i]?.words.length ?? 45;
      const lines = Math.max(2, Math.ceil((words * 6) / settings.bookColumnWidth));
      return Math.round(lines * settings.bookFontSize * settings.bookLineHeight + 28);
    },
    overscan: 8,
  });

  const findParagraphIdxForWord = useCallback(
    (globalWordIdx: number): number => {
      if (paragraphs.length === 0 || globalWordIdx < 0) return -1;
      let lo = 0;
      let hi = paragraphs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const p = paragraphs[mid].paragraph;
        if (globalWordIdx < p.firstWord) hi = mid - 1;
        else if (globalWordIdx > p.lastWord) lo = mid + 1;
        else return mid;
      }
      return -1;
    },
    [paragraphs]
  );

  const updateLineBandPosition = useCallback(() => {
    const bandEl = lineBandRef.current;
    const container = scrollParentRef.current;
    const wIdx = activeWordRef.current;
    const pIdx = activeParaIdxRef.current;

    if (!bandEl || !container || wIdx < 0) return;

    if (settings.bookHighlightUnit === 'none') {
      bandEl.style.opacity = '0';
      return;
    }

    const wordEl = wordSpanMapRef.current.get(wIdx);
    const paraEl = paraElMapRef.current.get(pIdx);
    if (!wordEl || !paraEl) {
      bandEl.style.opacity = '0';
      return;
    }

    let rect: LineBandRect | null = null;
    if (settings.bookHighlightUnit === 'line') {
      rect = measureVisualLineBand(paraEl, wordEl, container);
    } else if (settings.bookHighlightUnit === 'paragraph') {
      const cRect = container.getBoundingClientRect();
      const pRect = paraEl.getBoundingClientRect();
      rect = {
        top: pRect.top - cRect.top + container.scrollTop - 6,
        height: pRect.height + 12,
        left: pRect.left - cRect.left + container.scrollLeft - 12,
        width: pRect.width + 24,
      };
    } else if (settings.bookHighlightUnit === 'sentence') {
      // Measure line band as anchor; sentence words are highlighted via `.lit`
      rect = measureVisualLineBand(paraEl, wordEl, container);
    }

    if (!rect) {
      bandEl.style.opacity = '0';
      return;
    }

    bandEl.style.opacity = settings.bookHighlightUnit === 'sentence' ? '0.55' : '1';
    bandEl.style.width = `${Math.max(24, rect.width)}px`;
    bandEl.style.height = `${Math.max(20, rect.height)}px`;
    bandEl.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0)`;

    // Update optional focus ruler (Release 2)
    if (settings.bookFocusRuler && rulerTopRef.current && rulerBottomRef.current) {
      const viewportTop = rect.top - container.scrollTop;
      const viewportBottom = viewportTop + rect.height;
      rulerTopRef.current.style.height = `${Math.max(0, viewportTop - 8)}px`;
      rulerBottomRef.current.style.top = `${Math.max(0, viewportBottom + 8)}px`;
    }
  }, [settings.bookFocusRuler, settings.bookHighlightUnit]);

  const scrollToWordInComfortZone = useCallback(
    (pIdx: number, wIdx: number, forceCenter = false) => {
      const container = scrollParentRef.current;
      if (!container || pIdx < 0 || pIdx >= paragraphs.length) return;
      const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      const wordEl = wordSpanMapRef.current.get(wIdx);
      if (!wordEl) {
        if (!useTwoColumnLayout) {
          isProgrammaticScrollRef.current = true;
          virtualizer.scrollToIndex(pIdx, { align: 'center', behavior: 'auto' });
          requestAnimationFrame(() => {
            updateLineBandPosition();
            window.setTimeout(() => {
              isProgrammaticScrollRef.current = false;
            }, 200);
          });
        }
        return;
      }

      const cRect = container.getBoundingClientRect();
      const wRect = wordEl.getBoundingClientRect();
      const relY = wRect.top - cRect.top;
      const h = container.clientHeight;

      // Comfort zone: keep active line between 26% and 66% (PDF p.4)
      const topBound = h * 0.24;
      const bottomBound = settings.bookScrollMode === 'page-turn' ? h * 0.84 : h * 0.66;

      if (forceCenter || relY < topBound || relY > bottomBound) {
        const targetOffset =
          settings.bookScrollMode === 'page-turn' ? h * 0.16 : h * 0.38;
        const desiredScrollTop = Math.max(0, container.scrollTop + relY - targetOffset);
        const distance = Math.abs(desiredScrollTop - container.scrollTop);
        const behavior: ScrollBehavior =
          prefersReduced || distance > h * 2.5 ? 'auto' : 'smooth';

        isProgrammaticScrollRef.current = true;
        container.scrollTo({ top: desiredScrollTop, behavior });
        window.setTimeout(
          () => {
            isProgrammaticScrollRef.current = false;
            updateLineBandPosition();
          },
          behavior === 'smooth' ? 380 : 100
        );
      }
    },
    [paragraphs.length, settings.bookScrollMode, updateLineBandPosition, useTwoColumnLayout, virtualizer]
  );

  // Imperatively highlight active word (bold without reflow) & sentence trail
  const prevStyledWordsRef = useRef<number[]>([]);

  const applyBookWordClasses = useCallback(
    (activeWord: number) => {
      // Clear previously styled words
      for (const oldIdx of prevStyledWordsRef.current) {
        const el = wordSpanMapRef.current.get(oldIdx);
        if (el) el.classList.remove('bold', 'lit');
      }
      prevStyledWordsRef.current = [];

      if (activeWord < 0) return;

      const nextStyled: number[] = [];

      if (settings.bookTrailMode === 'sentence-start') {
        const sentence = wordIndex.getSentenceBounds(activeWord);
        if (sentence) {
          for (let g = sentence.firstWord; g <= activeWord; g++) {
            const el = wordSpanMapRef.current.get(g);
            if (el) {
              el.classList.add('lit');
              nextStyled.push(g);
            }
          }
        }
      }

      const activeEl = wordSpanMapRef.current.get(activeWord);
      if (activeEl) {
        activeEl.classList.add('bold', 'lit');
        if (!nextStyled.includes(activeWord)) nextStyled.push(activeWord);
      }

      prevStyledWordsRef.current = nextStyled;
    },
    [settings.bookTrailMode]
  );

  useEffect(() => {
    const unregister = syncClock.registerView({
      setActive: (_prevWord, nextWord) => {
        activeWordRef.current = nextWord;
        const pIdx = findParagraphIdxForWord(nextWord);
        if (pIdx >= 0) {
          activeParaIdxRef.current = pIdx;
        }
        applyBookWordClasses(nextWord);
        if (!manualPaused && pIdx >= 0) {
          scrollToWordInComfortZone(pIdx, nextWord, false);
        }
        updateLineBandPosition();
      },
      setFill: () => {
        // Book mode uses line band + bold current word without reflow
      },
    });
    return unregister;
  }, [
    applyBookWordClasses,
    findParagraphIdxForWord,
    manualPaused,
    scrollToWordInComfortZone,
    updateLineBandPosition,
  ]);

  // Recalculate line band on ResizeObserver, document.fonts.ready, and typography changes (PDF p.7)
  useEffect(() => {
    const container = scrollParentRef.current;
    if (!container) return;

    const ro = new ResizeObserver(() => {
      updateLineBandPosition();
    });
    ro.observe(container);

    let cancelled = false;
    if (document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) updateLineBandPosition();
      });
    }

    const frame = requestAnimationFrame(() => updateLineBandPosition());
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [
    settings.bookFontFamily,
    settings.bookFontSize,
    settings.bookLineHeight,
    settings.bookColumnWidth,
    settings.bookTwoColumn,
    settings.bookHighlightUnit,
    paragraphs,
    updateLineBandPosition,
  ]);

  // CSS Custom Highlight API for search hits & saved quotes (PDF p.7)
  useEffect(() => {
    const cssAny = (window as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS;
    const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown })
      .Highlight;
    if (!cssAny?.highlights || !HighlightCtor) return;

    const clearKeys = [
      'folio-search',
      'folio-quote-amber',
      'folio-quote-emerald',
      'folio-quote-sky',
      'folio-quote-rose',
    ];
    for (const k of clearKeys) cssAny.highlights.delete(k);

    // Search hits highlighting
    const q = activeSearchQuery.trim().toLowerCase();
    if (q.length >= 2) {
      const searchRanges: Range[] = [];
      for (const [, span] of wordSpanMapRef.current) {
        if (span.textContent && span.textContent.toLowerCase().includes(q)) {
          const r = document.createRange();
          r.selectNodeContents(span);
          searchRanges.push(r);
        }
      }
      if (searchRanges.length > 0) {
        cssAny.highlights.set('folio-search', new HighlightCtor(...searchRanges));
      }
    }

    // Saved coloured bookmark highlights
    const byColour: Record<string, Range[]> = {
      amber: [],
      emerald: [],
      sky: [],
      rose: [],
    };
    for (const bm of activeBookmarks) {
      if (!bm.colour || bm.colour === 'none') continue;
      const wIdx = wordIndex.locate(bm.startMs);
      if (wIdx < 0) continue;
      const sent = wordIndex.getSentenceBounds(wIdx);
      if (!sent) continue;
      const startEl = wordSpanMapRef.current.get(sent.firstWord);
      const endEl = wordSpanMapRef.current.get(sent.lastWord);
      if (startEl && endEl && startEl.parentElement === endEl.parentElement) {
        try {
          const r = document.createRange();
          r.setStartBefore(startEl);
          r.setEndAfter(endEl);
          byColour[bm.colour]?.push(r);
        } catch {
          // ignore cross-node range errors
        }
      }
    }

    for (const [col, ranges] of Object.entries(byColour)) {
      if (ranges.length > 0) {
        cssAny.highlights.set(`folio-quote-${col}`, new HighlightCtor(...ranges));
      }
    }
  }, [activeBookmarks, activeSearchQuery, paragraphs]);

  const handleScroll = () => {
    if (isProgrammaticScrollRef.current) return;
    if (!manualPaused) setManualPaused(true);

    if (!useTwoColumnLayout) {
      const items = virtualizer.getVirtualItems();
      const firstVisible = items[0]?.index ?? 0;
      setActiveParaDir(activeParaIdxRef.current < firstVisible ? 'above' : 'below');
    }

    if (settings.bookAutoResumeIdle) {
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      idleTimerRef.current = window.setTimeout(() => {
        setManualPaused(false);
        scrollToWordInComfortZone(activeParaIdxRef.current, activeWordRef.current, true);
      }, 8000);
    }
  };

  useEffect(() => {
    return () => {
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      if (longPressTimerRef.current !== null) clearTimeout(longPressTimerRef.current);
    };
  }, []);

  const handleBackToCurrent = () => {
    if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
    setManualPaused(false);
    scrollToWordInComfortZone(activeParaIdxRef.current, activeWordRef.current, true);
  };

  const openWordPopover = (
    word: { globalIndex: number; text: string; startMs: number },
    chapterIndex: number,
    paragraphId: number,
    clientX: number,
    clientY: number
  ) => {
    const sent = wordIndex.getSentenceBounds(word.globalIndex);
    const cleanedName = word.text.replace(/[^\p{L}\p{N}'-]+/gu, '');
    const existingChar = activeCharacterNotes.find(
      (c) => c.name.toLowerCase() === cleanedName.toLowerCase()
    );
    setNoteInput('');
    setFixWordInput(word.text);
    setShiftMsInput('0');
    setCharNoteInput(existingChar?.note ?? '');
    setPopoverTab(existingChar ? 'character' : 'actions');
    setPopover({
      globalIndex: word.globalIndex,
      chapterIndex,
      paragraphId,
      wordText: word.text,
      startMs: word.startMs,
      sentenceText: sent?.text ?? word.text,
      x: Math.min(window.innerWidth - 300, Math.max(16, clientX - 130)),
      y: Math.min(window.innerHeight - 320, Math.max(72, clientY + 14)),
    });
  };

  const seekToWord = (startMs: number) => {
    const offset = activeBook?.offsetMs || 0;
    const slope = activeBook?.driftSlope || 1;
    audioEngine.seekMs(Math.max(0, (startMs - offset) / slope), false);
    if (!audioEngine.isPlaying()) void audioEngine.play();
    setManualPaused(false);
  };

  const handleManualSplitParagraph = async () => {
    if (!popover || !activeBook) return;
    const chunkKey = `${activeBook.id}:${popover.chapterIndex}`;
    const chunk = await db.chunks.get(chunkKey);
    if (!chunk) return;

    const pIdx = chunk.paragraphs.findIndex((p) => p.id === popover.paragraphId);
    if (pIdx < 0) return;
    const para = chunk.paragraphs[pIdx];
    if (popover.globalIndex <= para.firstWord || popover.globalIndex > para.lastWord) {
      showToast('Select a word inside the paragraph to split.');
      return;
    }

    const nextId = Math.max(0, ...chunk.paragraphs.map((p) => p.id)) + 1000;
    const firstPart: Paragraph = {
      ...para,
      lastWord: popover.globalIndex - 1,
    };
    const secondPart: Paragraph = {
      id: nextId,
      firstWord: popover.globalIndex,
      lastWord: para.lastWord,
      chapter: para.chapter,
    };

    const nextParas = [...chunk.paragraphs];
    nextParas.splice(pIdx, 1, firstPart, secondPart);
    await db.chunks.update(chunkKey, { paragraphs: nextParas });
    await wordIndex.reloadChunk(popover.chapterIndex);
    setPopover(null);
    showToast('Paragraph split');
  };

  const handleManualMergeParagraph = async () => {
    if (!popover || !activeBook) return;
    const chunkKey = `${activeBook.id}:${popover.chapterIndex}`;
    const chunk = await db.chunks.get(chunkKey);
    if (!chunk) return;

    const pIdx = chunk.paragraphs.findIndex((p) => p.id === popover.paragraphId);
    if (pIdx < 0 || pIdx >= chunk.paragraphs.length - 1) {
      showToast('No following paragraph in this chapter to merge.');
      return;
    }

    const merged: Paragraph = {
      ...chunk.paragraphs[pIdx],
      lastWord: chunk.paragraphs[pIdx + 1].lastWord,
    };
    const nextParas = [...chunk.paragraphs];
    nextParas.splice(pIdx, 2, merged);
    await db.chunks.update(chunkKey, { paragraphs: nextParas });
    await wordIndex.reloadChunk(popover.chapterIndex);
    setPopover(null);
    showToast('Merged with next paragraph');
  };

  const handleFixWordAndTiming = async () => {
    if (!popover || !activeBook) return;
    const chunkKey = `${activeBook.id}:${popover.chapterIndex}`;
    const chunk = await db.chunks.get(chunkKey);
    if (!chunk) return;

    const localIdx = popover.globalIndex - chunk.wordOffset;
    if (localIdx < 0 || localIdx >= chunk.wordCount) return;

    const nextText = [...chunk.text];
    if (fixWordInput.trim()) {
      nextText[localIdx] = fixWordInput.trim();
    }

    const shiftMs = Number(shiftMsInput) || 0;
    const nextStarts = new Uint32Array(chunk.startMs);
    const nextEnds = new Uint32Array(chunk.endMs);
    if (shiftMs !== 0) {
      for (let i = localIdx; i < chunk.wordCount; i++) {
        nextStarts[i] = Math.max(0, nextStarts[i] + shiftMs);
        nextEnds[i] = Math.max(nextStarts[i] + 1, nextEnds[i] + shiftMs);
      }
    }

    await db.chunks.update(chunkKey, {
      text: nextText,
      startMs: nextStarts,
      endMs: nextEnds,
    });
    await wordIndex.reloadChunk(popover.chapterIndex);
    syncClock.syncOnce(true);
    setPopover(null);
    showToast(shiftMs !== 0 ? `Updated word and shifted timing by ${shiftMs} ms` : 'Updated word text');
  };

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (popover) {
      const target = e.target as HTMLElement;
      if (!target.closest('[data-word-popover]')) {
        setPopover(null);
      }
    }
    if (!focusMode) return;
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('[data-book-word]')) return;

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

  const fontFamilyCss =
    settings.bookFontFamily === 'serif'
      ? 'var(--font-lyrics)'
      : settings.bookFontFamily === 'dyslexia'
      ? '"Atkinson Hyperlegible", system-ui, sans-serif'
      : 'var(--font-book)';

  const renderParagraphContent = (item: BookParagraphItem, pIdx: number) => {
    const prev = paragraphs[pIdx - 1];
    const isChapterStart = pIdx === 0 || (prev && prev.chapterIndex !== item.chapterIndex);
    const chapTitle = activeChapters[item.chapterIndex]?.title;

    return (
      <div className="pb-5">
        {isChapterStart && chapTitle && (
          <div className="pt-6 pb-4">
            <div
              className="text-xs font-medium tracking-wide mb-1"
              style={{ color: 'var(--text-dim)' }}
            >
              Chapter {item.chapterIndex + 1}
            </div>
            <h2
              className="text-xl font-semibold tracking-tight"
              style={{ color: 'var(--text-primary)', textWrap: 'balance' }}
            >
              {chapTitle}
            </h2>
          </div>
        )}

        <p
          ref={(el) => {
            if (el) paraElMapRef.current.set(pIdx, el);
            else paraElMapRef.current.delete(pIdx);
          }}
          className="relative z-10 m-0"
          style={{
            fontFamily: fontFamilyCss,
            fontSize: `${settings.bookFontSize}px`,
            lineHeight: settings.bookLineHeight,
            color: settings.bookTrailMode === 'sentence-start' ? 'var(--text-dim)' : 'var(--text-primary)',
          }}
        >
          {item.words.map((w, wi) => {
            const cleanWord = w.text.replace(/[^\p{L}\p{N}'-]+/gu, '').toLowerCase();
            const hasCharNote = activeCharacterNotes.some(
              (c) => c.name.toLowerCase() === cleanWord
            );

            return (
              <React.Fragment key={w.globalIndex}>
                <span
                  data-book-word={w.globalIndex}
                  ref={(el) => {
                    if (el) wordSpanMapRef.current.set(w.globalIndex, el);
                    else wordSpanMapRef.current.delete(w.globalIndex);
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (longPressFiredRef.current) {
                      longPressFiredRef.current = false;
                      return;
                    }
                    seekToWord(w.startMs);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openWordPopover(
                      w,
                      item.chapterIndex,
                      item.paragraph.id,
                      e.clientX,
                      e.clientY
                    );
                  }}
                  onPointerDown={(e) => {
                    longPressFiredRef.current = false;
                    if (longPressTimerRef.current !== null) {
                      clearTimeout(longPressTimerRef.current);
                    }
                    const cx = e.clientX;
                    const cy = e.clientY;
                    longPressTimerRef.current = window.setTimeout(() => {
                      longPressFiredRef.current = true;
                      openWordPopover(w, item.chapterIndex, item.paragraph.id, cx, cy);
                    }, 480);
                  }}
                  onPointerUp={() => {
                    if (longPressTimerRef.current !== null) {
                      clearTimeout(longPressTimerRef.current);
                      longPressTimerRef.current = null;
                    }
                  }}
                  onPointerMove={() => {
                    if (longPressTimerRef.current !== null) {
                      clearTimeout(longPressTimerRef.current);
                      longPressTimerRef.current = null;
                    }
                  }}
                  className={`book-word hover:underline hover:decoration-white/25 ${
                    hasCharNote ? 'underline decoration-dotted underline-offset-4' : ''
                  }`}
                >
                  {w.text}
                </span>
                {wi < item.words.length - 1 ? ' ' : ''}
              </React.Fragment>
            );
          })}
        </p>
      </div>
    );
  };

  if (paragraphs.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
        <p className="text-lg font-medium" style={{ color: 'var(--text-primary)' }}>
          No transcript available for Book mode
        </p>
        <p className="mt-2 text-sm max-w-md" style={{ color: 'var(--text-muted)' }}>
          Import an Enhanced LRC or SRT file (plus optional plain text for exact printed paragraphs).
        </p>
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col" onClick={handleContainerClick}>
      {/* Optional focus ruler dimmer (Release 2) */}
      {settings.bookFocusRuler && (
        <>
          <div
            ref={rulerTopRef}
            className="pointer-events-none absolute top-0 inset-x-0 z-20 bg-black/35 transition-[height] duration-150"
          />
          <div
            ref={rulerBottomRef}
            className="pointer-events-none absolute bottom-0 inset-x-0 z-20 bg-black/35 transition-[top] duration-150"
          />
        </>
      )}

      <div
        ref={scrollParentRef}
        onScroll={handleScroll}
        aria-live="off"
        className="relative flex-1 min-h-0 overflow-y-auto folio-scroll px-5 sm:px-8 md:px-12"
      >
        {/* Single GPU-accelerated visual line band behind active visual line (PDF p.7) */}
        <div
          ref={lineBandRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 rounded-lg transition-[transform,width,height,opacity] duration-150 ease-out"
          style={{
            backgroundColor: 'var(--line-highlight)',
            opacity: 0,
            willChange: 'transform',
          }}
        />

        {useTwoColumnLayout ? (
          <div
            className="mx-auto py-8"
            style={{
              maxWidth: '1080px',
              columnCount: 2,
              columnGap: '3.25rem',
            }}
          >
            {paragraphs.map((item, idx) => (
              <div key={item.key} className="break-inside-avoid">
                {renderParagraphContent(item, idx)}
              </div>
            ))}
          </div>
        ) : (
          <div
            className="relative mx-auto w-full py-6"
            style={{
              maxWidth: `${settings.bookColumnWidth}ch`,
              height: `${virtualizer.getTotalSize() + 180}px`,
            }}
          >
            {virtualizer.getVirtualItems().map((vRow) => {
              const item = paragraphs[vRow.index];
              return (
                <div
                  key={item.key}
                  data-index={vRow.index}
                  ref={virtualizer.measureElement}
                  className="absolute left-0 right-0"
                  style={{
                    transform: `translate3d(0, ${vRow.start}px, 0)`,
                  }}
                >
                  {renderParagraphContent(item, vRow.index)}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* [Back to current] button after manual scroll (PDF p.4) */}
      {manualPaused && (
        <div className="pointer-events-none absolute bottom-5 inset-x-0 flex justify-center z-30">
          <button
            type="button"
            onClick={handleBackToCurrent}
            className="pointer-events-auto min-h-[44px] inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-sm font-medium shadow-xl backdrop-blur-md transition-transform active:scale-95 cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-primary)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            {activeParaDir === 'above' ? (
              <ArrowUp className="w-4 h-4" />
            ) : (
              <ArrowDown className="w-4 h-4" />
            )}
            <span>Back to current</span>
          </button>
        </div>
      )}

      {/* Long-press / context menu popover for bookmark, note, copy, dictionary, character note, fix timing, split/merge */}
      {popover && (
        <div
          data-word-popover
          className="fixed z-50 w-72 rounded-2xl p-3.5 shadow-2xl backdrop-blur-xl"
          style={{
            left: popover.x,
            top: popover.y,
            backgroundColor: 'var(--bg-primary)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
            <span className="text-xs font-semibold truncate">&ldquo;{popover.wordText}&rdquo;</span>
            <button
              type="button"
              aria-label="Close word actions"
              onClick={() => setPopover(null)}
              className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/10"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {popoverTab === 'actions' && (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setPopoverTab('note')}
                className="w-full min-h-[40px] px-2.5 flex items-center gap-2.5 rounded-xl text-sm hover:bg-white/10 text-left cursor-pointer"
              >
                <BookmarkPlus className="w-4 h-4 shrink-0" />
                <span>Bookmark &amp; highlight</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(popover.sentenceText);
                  showToast('Copied sentence');
                  setPopover(null);
                }}
                className="w-full min-h-[40px] px-2.5 flex items-center gap-2.5 rounded-xl text-sm hover:bg-white/10 text-left cursor-pointer"
              >
                <Copy className="w-4 h-4 shrink-0" />
                <span>Copy sentence</span>
              </button>
              <button
                type="button"
                onClick={() => setPopoverTab('character')}
                className="w-full min-h-[40px] px-2.5 flex items-center gap-2.5 rounded-xl text-sm hover:bg-white/10 text-left cursor-pointer"
              >
                <User className="w-4 h-4 shrink-0" />
                <span>Character / glossary note</span>
              </button>
              <a
                href={`https://en.wiktionary.org/wiki/${encodeURIComponent(
                  popover.wordText.replace(/[^\p{L}\p{N}-]+/gu, '').toLowerCase()
                )}`}
                target="_blank"
                rel="noreferrer"
                className="w-full min-h-[40px] px-2.5 flex items-center gap-2.5 rounded-xl text-sm hover:bg-white/10 text-left"
              >
                <BookOpen className="w-4 h-4 shrink-0" />
                <span>Look up definition</span>
              </a>
              <button
                type="button"
                onClick={() => setPopoverTab('fix')}
                className="w-full min-h-[40px] px-2.5 flex items-center gap-2.5 rounded-xl text-sm hover:bg-white/10 text-left cursor-pointer"
              >
                <Clock className="w-4 h-4 shrink-0" />
                <span>Fix word / shift timing</span>
              </button>
              <div className="grid grid-cols-2 gap-1.5 pt-1 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                <button
                  type="button"
                  onClick={() => void handleManualSplitParagraph()}
                  className="min-h-[38px] px-2 flex items-center justify-center gap-1.5 rounded-xl text-xs hover:bg-white/10 cursor-pointer"
                >
                  <Scissors className="w-3.5 h-3.5" />
                  <span>Split para</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleManualMergeParagraph()}
                  className="min-h-[38px] px-2 flex items-center justify-center gap-1.5 rounded-xl text-xs hover:bg-white/10 cursor-pointer"
                >
                  <Merge className="w-3.5 h-3.5" />
                  <span>Merge next</span>
                </button>
              </div>
            </div>
          )}

          {popoverTab === 'note' && (
            <div className="space-y-2.5">
              <p className="text-xs line-clamp-3 italic" style={{ color: 'var(--text-muted)' }}>
                &ldquo;{popover.sentenceText}&rdquo;
              </p>
              <div className="flex items-center gap-2">
                {(['amber', 'emerald', 'sky', 'rose', 'none'] as BookmarkColour[]).map((col) => (
                  <button
                    key={col}
                    type="button"
                    aria-label={`Highlight ${col}`}
                    onClick={() => setColourInput(col)}
                    className={`w-7 h-7 rounded-full border-2 cursor-pointer ${
                      colourInput === col ? 'border-white scale-110' : 'border-transparent opacity-70'
                    }`}
                    style={{
                      backgroundColor:
                        col === 'amber'
                          ? '#f59e0b'
                          : col === 'emerald'
                          ? '#34d399'
                          : col === 'sky'
                          ? '#38bdf8'
                          : col === 'rose'
                          ? '#fb7185'
                          : 'rgba(255,255,255,0.18)',
                    }}
                  />
                ))}
              </div>
              <textarea
                rows={2}
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                placeholder="Add a note (optional)"
                className="w-full rounded-xl px-3 py-2 text-xs bg-black/25 border focus:outline-none focus:border-white/50"
                style={{ borderColor: 'var(--border-subtle)' }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPopoverTab('actions')}
                  className="px-3 py-1.5 text-xs rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!activeBook) return;
                    await addBookmark({
                      bookId: activeBook.id,
                      startMs: popover.startMs,
                      quote: popover.sentenceText,
                      note: noteInput.trim() || undefined,
                      colour: colourInput,
                    });
                    showToast('Saved bookmark');
                    setPopover(null);
                  }}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  Save
                </button>
              </div>
            </div>
          )}

          {popoverTab === 'character' && (
            <div className="space-y-2.5">
              <div className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
                Note for {popover.wordText.replace(/[^\p{L}\p{N}'-]+/gu, '')}
              </div>
              <textarea
                rows={3}
                value={charNoteInput}
                onChange={(e) => setCharNoteInput(e.target.value)}
                placeholder="Write a note about this character or term..."
                className="w-full rounded-xl px-3 py-2 text-xs bg-black/25 border focus:outline-none focus:border-white/50"
                style={{ borderColor: 'var(--border-subtle)' }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPopoverTab('actions')}
                  className="px-3 py-1.5 text-xs rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const cleanName = popover.wordText.replace(/[^\p{L}\p{N}'-]+/gu, '');
                    const existing = activeCharacterNotes.find(
                      (c) => c.name.toLowerCase() === cleanName.toLowerCase()
                    );
                    await saveCharacterNote(cleanName, charNoteInput, existing?.id);
                    showToast(`Saved note for ${cleanName}`);
                    setPopover(null);
                  }}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  Save note
                </button>
              </div>
            </div>
          )}

          {popoverTab === 'fix' && (
            <div className="space-y-2.5">
              <label className="block text-xs" style={{ color: 'var(--text-muted)' }}>
                Word text
                <input
                  type="text"
                  value={fixWordInput}
                  onChange={(e) => setFixWordInput(e.target.value)}
                  className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-xs bg-black/25 border"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                />
              </label>
              <label className="block text-xs" style={{ color: 'var(--text-muted)' }}>
                Shift from here onward (ms)
                <input
                  type="number"
                  step={50}
                  value={shiftMsInput}
                  onChange={(e) => setShiftMsInput(e.target.value)}
                  className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-xs bg-black/25 border tabular-nums"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                />
              </label>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPopoverTab('actions')}
                  className="px-3 py-1.5 text-xs rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => void handleFixWordAndTiming()}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  Apply
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
