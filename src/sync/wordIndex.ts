import { db } from '../storage/db';
import type { Chapter, CueRange, NameCorrection, Paragraph, TranscriptChunk } from '../types/models';

/**
 * Binary search for active word at timestamp t (exact algorithm from PDF p.7).
 */
export function wordAt(starts: Uint32Array, t: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export interface WordRecord {
  globalIndex: number;
  chapterIndex: number;
  localIndex: number;
  text: string;
  startMs: number;
  endMs: number;
}

export interface SearchHit {
  globalWordIndex: number;
  chapterIndex: number;
  chapterTitle: string;
  startMs: number;
  snippet: string;
  matchText: string;
}

export function applyNameCorrectionsToWord(
  raw: string,
  corrections: NameCorrection[]
): string {
  if (!corrections || corrections.length === 0) return raw;
  let out = raw;
  for (const rule of corrections) {
    if (!rule.from) continue;
    const escaped = rule.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flags = rule.caseSensitive ? 'g' : 'gi';
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`, `${flags}u`);
    out = out.replace(re, `$1${rule.to}`);
  }
  return out;
}

/**
 * Manages chapter-chunked word timelines (PDF p.6):
 * keeps only the current chapter and its immediate neighbours loaded in RAM
 * so 427k-word / 98-chapter books stay fast and light.
 */
export class WordIndex {
  private bookId = '';
  private chapters: Chapter[] = [];
  private loadedChunks = new Map<number, TranscriptChunk>();
  private orderedLoaded: TranscriptChunk[] = [];
  private lastGlobalIndex = -1;
  private corrections: NameCorrection[] = [];
  private listeners = new Set<() => void>();

  public subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  public setBook(bookId: string, chapters: Chapter[], corrections: NameCorrection[]) {
    if (this.bookId !== bookId) {
      this.loadedChunks.clear();
      this.orderedLoaded = [];
      this.lastGlobalIndex = -1;
    }
    this.bookId = bookId;
    this.chapters = chapters;
    this.corrections = corrections;
  }

  public setCorrections(corrections: NameCorrection[]) {
    this.corrections = corrections;
    this.emit();
  }

  public getCorrections(): NameCorrection[] {
    return this.corrections;
  }

  public getChapters(): Chapter[] {
    return this.chapters;
  }

  public getChapterIndexAt(timeMs: number): number {
    if (this.chapters.length === 0) return 0;
    let lo = 0;
    let hi = this.chapters.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.chapters[mid].startMs <= timeMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /**
   * Load the target chapter chunk and its neighbours (chapterIndex - 1 .. + 1),
   * evicting distant chunks beyond +/- 2 chapters.
   */
  public async ensureWindowLoaded(centerChapter: number): Promise<void> {
    if (!this.bookId || this.chapters.length === 0) return;
    const minC = Math.max(0, centerChapter - 1);
    const maxC = Math.min(this.chapters.length - 1, centerChapter + 1);

    const toFetch: number[] = [];
    for (let c = minC; c <= maxC; c++) {
      if (!this.loadedChunks.has(c)) toFetch.push(c);
    }

    let changed = false;

    if (toFetch.length > 0) {
      const keys = toFetch.map((c) => `${this.bookId}:${c}`);
      const fetched = await db.chunks.bulkGet(keys);
      for (const chunk of fetched) {
        if (chunk) {
          this.loadedChunks.set(chunk.chapterIndex, chunk);
          changed = true;
        }
      }
    }

    // Evict distant chunks (> 2 chapters away) to cap memory usage
    for (const key of Array.from(this.loadedChunks.keys())) {
      if (Math.abs(key - centerChapter) > 2) {
        this.loadedChunks.delete(key);
        changed = true;
      }
    }

    if (changed) {
      this.orderedLoaded = Array.from(this.loadedChunks.values()).sort(
        (a, b) => a.chapterIndex - b.chapterIndex
      );
      this.emit();
    }
  }

  public async reloadChunk(chapterIndex: number): Promise<void> {
    if (!this.bookId) return;
    const fresh = await db.chunks.get(`${this.bookId}:${chapterIndex}`);
    if (fresh) {
      this.loadedChunks.set(chapterIndex, fresh);
      this.orderedLoaded = Array.from(this.loadedChunks.values()).sort(
        (a, b) => a.chapterIndex - b.chapterIndex
      );
      this.emit();
    }
  }

  public getLoadedChunks(): TranscriptChunk[] {
    return this.orderedLoaded;
  }

  public getChunk(chapterIndex: number): TranscriptChunk | undefined {
    return this.loadedChunks.get(chapterIndex);
  }

  public getWord(globalIndex: number): WordRecord | null {
    if (globalIndex < 0) return null;
    for (const chunk of this.orderedLoaded) {
      if (
        globalIndex >= chunk.wordOffset &&
        globalIndex < chunk.wordOffset + chunk.wordCount
      ) {
        const localIndex = globalIndex - chunk.wordOffset;
        return {
          globalIndex,
          chapterIndex: chunk.chapterIndex,
          localIndex,
          text: applyNameCorrectionsToWord(chunk.text[localIndex], this.corrections),
          startMs: chunk.startMs[localIndex],
          endMs: chunk.endMs[localIndex],
        };
      }
    }
    return null;
  }

  /**
   * Fast path: check current & next word; binary search across loaded chunks after seek (PDF p.7).
   */
  public locate(tMs: number): number {
    if (this.orderedLoaded.length === 0) return -1;

    // Fast path check
    if (this.lastGlobalIndex >= 0) {
      const cur = this.getWord(this.lastGlobalIndex);
      if (cur) {
        const next = this.getWord(this.lastGlobalIndex + 1);
        if (tMs >= cur.startMs && (!next || tMs < next.startMs)) {
          return this.lastGlobalIndex;
        }
        if (next && tMs >= next.startMs) {
          const next2 = this.getWord(this.lastGlobalIndex + 2);
          if (!next2 || tMs < next2.startMs) {
            this.lastGlobalIndex = next.globalIndex;
            return next.globalIndex;
          }
        }
      }
    }

    // Binary search inside matching loaded chunk
    let bestGlobal = -1;
    for (const chunk of this.orderedLoaded) {
      if (chunk.wordCount === 0) continue;
      if (chunk.startMs[0] <= tMs) {
        const local = wordAt(chunk.startMs, tMs);
        if (local >= 0) {
          bestGlobal = chunk.wordOffset + local;
        }
      } else {
        break;
      }
    }

    this.lastGlobalIndex = bestGlobal;
    return bestGlobal;
  }

  /**
   * Word fill progress capped at 1.5s so pauses inside a line keep the word lit (PDF p.5).
   */
  public getWordProgress(globalIndex: number, tMs: number): number {
    const w = this.getWord(globalIndex);
    if (!w) return 0;
    const rawDur = Math.max(40, w.endMs - w.startMs);
    const cappedDur = Math.min(1500, rawDur);
    const p = (tMs - w.startMs) / cappedDur;
    return Math.max(0, Math.min(1, p));
  }

  /**
   * Returns next silence gap if current timestamp sits inside a long transcript gap (for silence skipping).
   */
  public getSilenceGapJumpTarget(
    tMs: number,
    thresholdMs: number
  ): number | null {
    const idx = this.locate(tMs);
    if (idx < 0) return null;
    const cur = this.getWord(idx);
    const next = this.getWord(idx + 1);
    if (!cur || !next) return null;
    const activeEnd = Math.min(cur.endMs, cur.startMs + 1500);
    const gap = next.startMs - activeEnd;
    if (gap >= thresholdMs && tMs > activeEnd + 220 && tMs < next.startMs - 160) {
      return next.startMs - 120;
    }
    return null;
  }

  /**
   * Find the sentence [firstGlobal, lastGlobal] containing `globalIndex`.
   */
  public getSentenceBounds(globalIndex: number): {
    firstWord: number;
    lastWord: number;
    startMs: number;
    endMs: number;
    text: string;
  } | null {
    const anchor = this.getWord(globalIndex);
    if (!anchor) return null;

    const isEndPunct = (s: string) => /[.!?।…]["'”’)]?$/.test(s);

    let first = globalIndex;
    let steps = 0;
    while (steps < 80) {
      const prev = this.getWord(first - 1);
      if (!prev || isEndPunct(prev.text)) break;
      first--;
      steps++;
    }

    let last = globalIndex;
    steps = 0;
    while (steps < 80) {
      const cur = this.getWord(last);
      if (!cur || isEndPunct(cur.text)) break;
      const nxt = this.getWord(last + 1);
      if (!nxt) break;
      last++;
      steps++;
    }

    const firstW = this.getWord(first);
    const lastW = this.getWord(last);
    if (!firstW || !lastW) return null;

    const parts: string[] = [];
    for (let i = first; i <= last; i++) {
      const w = this.getWord(i);
      if (w) parts.push(w.text);
    }

    return {
      firstWord: first,
      lastWord: last,
      startMs: firstW.startMs,
      endMs: lastW.endMs,
      text: parts.join(' '),
    };
  }

  /**
   * Find the nearest sentence start timestamp at or shortly before/after a target time
   * (used for "snap chapter start to sentence start", PDF p.5).
   */
  public findNearestSentenceStartMs(timeMs: number): number {
    const idx = this.locate(timeMs);
    if (idx < 0) return timeMs;
    const sentence = this.getSentenceBounds(idx);
    return sentence ? sentence.startMs : timeMs;
  }

  /**
   * Returns a few sentences around a timestamp (for "What did I miss" after sleep timer, PDF p.9).
   */
  public getSentencesAround(timeMs: number, count = 4): Array<{ startMs: number; text: string }> {
    const center = this.locate(timeMs);
    if (center < 0) return [];
    const results: Array<{ startMs: number; text: string }> = [];
    const seen = new Set<number>();

    // Walk backward 2 sentences, then forward
    let cursor = center;
    for (let back = 0; back < 2; back++) {
      const b = this.getSentenceBounds(cursor);
      if (!b || b.firstWord <= 0) break;
      cursor = b.firstWord - 1;
    }

    for (let n = 0; n < count; n++) {
      const s = this.getSentenceBounds(cursor);
      if (!s || seen.has(s.firstWord)) break;
      seen.add(s.firstWord);
      results.push({ startMs: s.startMs, text: s.text });
      cursor = s.lastWord + 1;
      if (!this.getWord(cursor)) break;
    }

    return results;
  }

  public getCueAtWord(globalIndex: number): CueRange | null {
    for (const chunk of this.orderedLoaded) {
      if (
        globalIndex >= chunk.wordOffset &&
        globalIndex < chunk.wordOffset + chunk.wordCount
      ) {
        for (const cue of chunk.cues) {
          if (globalIndex >= cue.firstWord && globalIndex <= cue.lastWord) {
            return cue;
          }
        }
      }
    }
    return null;
  }

  public getParagraphAtWord(globalIndex: number): Paragraph | null {
    for (const chunk of this.orderedLoaded) {
      if (
        globalIndex >= chunk.wordOffset &&
        globalIndex < chunk.wordOffset + chunk.wordCount
      ) {
        for (const p of chunk.paragraphs) {
          if (globalIndex >= p.firstWord && globalIndex <= p.lastWord) {
            return p;
          }
        }
      }
    }
    return null;
  }

  /**
   * Full-text search across ALL chapter chunks in IndexedDB (PDF p.7 & p.9),
   * with optional spoiler guard hiding hits ahead of `currentPosMs`.
   */
  public async searchAllChunks(
    query: string,
    options?: { spoilerGuard?: boolean; currentPosMs?: number; limit?: number }
  ): Promise<{ hits: SearchHit[]; hiddenSpoilerCount: number }> {
    const q = query.trim().toLowerCase();
    if (!q || !this.bookId) return { hits: [], hiddenSpoilerCount: 0 };

    const limit = options?.limit ?? 80;
    const spoilerGuard = options?.spoilerGuard ?? false;
    const currentPosMs = options?.currentPosMs ?? Number.MAX_SAFE_INTEGER;

    const hits: SearchHit[] = [];
    let hiddenSpoilerCount = 0;

    const allChunks = await db.chunks
      .where('bookId')
      .equals(this.bookId)
      .sortBy('chapterIndex');

    for (const chunk of allChunks) {
      const chapTitle = this.chapters[chunk.chapterIndex]?.title ?? `Chapter ${chunk.chapterIndex + 1}`;
      const words = chunk.text.map((t) => applyNameCorrectionsToWord(t, this.corrections));
      const joinedLower = words.join(' ').toLowerCase();
      if (!joinedLower.includes(q)) continue;

      // Locate individual occurrences via word scan
      const queryWords = q.split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i++) {
        let matched = false;
        if (queryWords.length === 1) {
          if (words[i].toLowerCase().includes(q)) matched = true;
        } else if (i + queryWords.length <= words.length) {
          const slice = words
            .slice(i, i + queryWords.length)
            .join(' ')
            .toLowerCase();
          if (slice.includes(q)) matched = true;
        }

        if (matched) {
          const startMs = chunk.startMs[i];
          if (spoilerGuard && startMs > currentPosMs + 2000) {
            hiddenSpoilerCount++;
          } else if (hits.length < limit) {
            const snippetStart = Math.max(0, i - 6);
            const snippetEnd = Math.min(words.length, i + queryWords.length + 10);
            const snippet =
              (snippetStart > 0 ? '…' : '') +
              words.slice(snippetStart, snippetEnd).join(' ') +
              (snippetEnd < words.length ? '…' : '');
            hits.push({
              globalWordIndex: chunk.wordOffset + i,
              chapterIndex: chunk.chapterIndex,
              chapterTitle: chapTitle,
              startMs,
              snippet,
              matchText: words.slice(i, i + queryWords.length).join(' '),
            });
          }
          // Skip ahead slightly to avoid duplicate hits in same phrase
          i += Math.max(1, queryWords.length - 1);
        }
      }
    }

    return { hits, hiddenSpoilerCount };
  }
}

export const wordIndex = new WordIndex();
