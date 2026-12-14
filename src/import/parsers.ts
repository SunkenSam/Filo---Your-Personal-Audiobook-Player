import type {
  Chapter,
  CueRange,
  ImportValidationReport,
  Paragraph,
  TranscriptChunk,
  ValidationWarning,
} from '../types/models';

export interface ParsedWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface ParsedCue {
  startMs: number;
  endMs: number;
  words: ParsedWord[];
  precededByBlank?: boolean;
}

export interface ParsedTranscriptResult {
  format: 'lrc-enhanced' | 'lrc-simple' | 'srt';
  isEstimated: boolean;
  cues: ParsedCue[];
  metadata: {
    title?: string;
    author?: string;
    album?: string;
    offsetMs?: number;
  };
  blankBreakCount: number;
  overlapCount: number;
  backwardsCount: number;
  zeroLengthCount: number;
}

const ENHANCED_TAG_RE = /<(\d+):(\d{2}(?:\.\d+)?)(?::(\d{2}(?:\.\d+)?))?>([^<]*)/g;
const LRC_LINE_TIME_RE = /^\[(\d+):(\d{2}(?:\.\d+)?)(?::(\d{2}(?:\.\d+)?))?\]/;
const LRC_META_RE = /^\[([a-zA-Z]+):([^\]]*)\]$/;
const SRT_TIME_RE =
  /(\d{1,4}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,4}):(\d{2}):(\d{2})[,.](\d{1,3})/;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Strip HTML tags while preserving Enhanced LRC time tags like <12:34.567>.
 */
function stripHtmlKeepTimeTags(text: string): string {
  return text.replace(/<(?!\d+:\d{2})\/?[a-zA-Z][^>]*>/g, '');
}

/**
 * Count grapheme clusters safely across Latin, Devanagari, CJK, etc. using Intl.Segmenter.
 */
function countGraphemes(word: string): number {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let count = 0;
    for (const _ of seg.segment(word)) count++;
    return Math.max(1, count);
  }
  return Math.max(1, [...word].length);
}

/**
 * Split a line of text into whitespace-delimited word tokens while preserving punctuation
 * attached to each word and supporting Devanagari / international scripts via Intl.Segmenter.
 */
export function tokenizeText(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  // Keep punctuation attached to words for natural reading display; split on whitespace
  const rawTokens = cleaned.split(' ').filter(Boolean);
  if (rawTokens.length > 1) return rawTokens;

  // For unspaced scripts (e.g. CJK/Thai) fall back to Intl.Segmenter word boundaries
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl && cleaned.length > 24) {
    const seg = new Intl.Segmenter(undefined, { granularity: 'word' });
    const out: string[] = [];
    for (const part of seg.segment(cleaned)) {
      const t = part.segment.trim();
      if (t) out.push(t);
    }
    if (out.length > 1) return out;
  }
  return rawTokens;
}

function parseTagTimeMs(g1: string, g2: string, g3?: string): number {
  if (g3 !== undefined) {
    // hh:mm:ss.xxx
    const h = Number(g1);
    const m = Number(g2);
    const s = Number(g3);
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }
  // mmmm:ss.xxx (supports 2 to 4+ digit minutes up to 2911+ per PDF p.4)
  const m = Number(g1);
  const s = Number(g2);
  return Math.round((m * 60 + s) * 1000);
}

/**
 * Weight a word's relative duration for SRT or Simple LRC estimation (PDF p.4):
 * weighted by letter/grapheme count and trailing punctuation.
 */
function wordWeight(word: string): number {
  const base = Math.max(2, countGraphemes(word));
  if (/[.!?।…]["'”’)]?$/.test(word)) return base + 4.5;
  if (/[,;:—–]["'”’)]?$/.test(word)) return base + 2.2;
  return base;
}

export function estimateWordsInSpan(
  rawText: string,
  startMs: number,
  endMs: number
): ParsedWord[] {
  const tokens = tokenizeText(rawText);
  if (tokens.length === 0) return [];
  const totalDur = Math.max(1, endMs - startMs);
  const weights = tokens.map(wordWeight);
  const sumW = weights.reduce((a, b) => a + b, 0);

  let cursor = startMs;
  const words: ParsedWord[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const wStart = Math.round(cursor);
    const frac = weights[i] / sumW;
    cursor += totalDur * frac;
    const wEnd = i === tokens.length - 1 ? endMs : Math.max(wStart + 1, Math.round(cursor));
    words.push({ text: tokens[i], startMs: wStart, endMs: wEnd });
  }
  return words;
}

/**
 * Parse Enhanced LRC (`[start]<start>word ...` with or without closing `<lineEnd>`)
 * or Simple LRC (`[mm:ss.xx]text`).
 * Includes Folio v2 fixes (§10):
 * 1. Lines with 1 inline `<mm:ss.xx>` tag (single-word lines like `[00:28.08]<00:28.08>Ouch!`)
 *    are parsed as enhanced words rather than falling back to plain LRC.
 * 2. Last word of an unclosed line ends at `min(nextLineStartMs, wordStart + 1000)` (or track length)
 *    instead of a fixed 450 ms that caused false overlaps.
 */
export function parseLrc(
  rawInput: string,
  options?: { trackDurationMs?: number; shiftMs?: number }
): ParsedTranscriptResult {
  const text = stripBom(rawInput).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  const shiftMs = options?.shiftMs ?? 0;
  const trackDurationMs = options?.trackDurationMs;

  const metadata: ParsedTranscriptResult['metadata'] = {};
  let offsetMs = 0;
  let enhancedLineCount = 0;
  let simpleLineCount = 0;
  let blankBreakCount = 0;
  let overlapCount = 0;
  let backwardsCount = 0;
  let zeroLengthCount = 0;

  interface TempSimpleLine {
    startMs: number;
    text: string;
    precededByBlank: boolean;
  }

  interface PendingEnhancedCue {
    words: ParsedWord[];
    hasUnclosedTail: boolean;
    precededByBlank: boolean;
  }

  const pendingEnhanced: PendingEnhancedCue[] = [];
  const simpleLines: TempSimpleLine[] = [];
  let sawBlank = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx].trim();
    if (!rawLine) {
      sawBlank = true;
      continue;
    }

    // Metadata tag check
    const metaMatch = rawLine.match(LRC_META_RE);
    if (metaMatch && !LRC_LINE_TIME_RE.test(rawLine)) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === 'ti') metadata.title = val;
      else if (key === 'ar') metadata.author = val;
      else if (key === 'al') metadata.album = val;
      else if (key === 'offset') {
        const parsedOff = Number(val);
        if (Number.isFinite(parsedOff)) {
          offsetMs = parsedOff;
          metadata.offsetMs = parsedOff;
        }
      }
      continue;
    }

    const lineTimeMatch = rawLine.match(LRC_LINE_TIME_RE);
    if (!lineTimeMatch) continue;

    const lineStartMs = Math.max(
      0,
      parseTagTimeMs(lineTimeMatch[1], lineTimeMatch[2], lineTimeMatch[3]) + offsetMs
    );
    const body = stripHtmlKeepTimeTags(rawLine.slice(lineTimeMatch[0].length)).trim();

    if (!body) {
      // Empty timed line indicates a paragraph break in many LRC files
      sawBlank = true;
      continue;
    }

    // Check for Enhanced LRC inline word tags `<mm:ss.xxx>` — 1 or more tags qualifies (Plan §10 fix 1)
    ENHANCED_TAG_RE.lastIndex = 0;
    const tagMatches = [...body.matchAll(ENHANCED_TAG_RE)];

    if (tagMatches.length >= 1) {
      enhancedLineCount++;
      const tags = tagMatches.map((m) => ({
        ms: Math.max(0, parseTagTimeMs(m[1], m[2], m[3]) + offsetMs),
        text: m[4].trim(),
      }));

      const words: ParsedWord[] = [];
      for (let i = 0; i < tags.length - 1; i++) {
        const w = tags[i];
        const nextMs = tags[i + 1].ms;
        if (!w.text) continue;
        const subTokens = tokenizeText(w.text);
        if (subTokens.length === 1) {
          if (nextMs < w.ms) backwardsCount++;
          else if (nextMs === w.ms) zeroLengthCount++;
          words.push({
            text: subTokens[0],
            startMs: w.ms,
            endMs: Math.max(w.ms + 1, nextMs),
          });
        } else if (subTokens.length > 1) {
          words.push(...estimateWordsInSpan(w.text, w.ms, Math.max(w.ms + 1, nextMs)));
        }
      }

      // Final tag: if it carries trailing text (no closing empty `<end>` tag), mark unclosed tail
      // so we can cap its end cleanly against the next line's start (Plan §10 fix 2)
      const lastTag = tags[tags.length - 1];
      let hasUnclosedTail = false;
      if (lastTag.text) {
        const subTokens = tokenizeText(lastTag.text);
        if (subTokens.length === 1) {
          words.push({
            text: subTokens[0],
            startMs: lastTag.ms,
            endMs: lastTag.ms + 1000, // finalized below against next line start / track duration
          });
          hasUnclosedTail = true;
        } else if (subTokens.length > 1) {
          words.push(...estimateWordsInSpan(lastTag.text, lastTag.ms, lastTag.ms + 1000));
          hasUnclosedTail = true;
        }
      }

      if (words.length > 0) {
        const precededByBlank = sawBlank && pendingEnhanced.length > 0;
        if (precededByBlank) blankBreakCount++;
        pendingEnhanced.push({ words, hasUnclosedTail, precededByBlank });
        sawBlank = false;
      }
    } else {
      simpleLineCount++;
      simpleLines.push({
        startMs: lineStartMs,
        text: body,
        precededByBlank: sawBlank && (simpleLines.length > 0 || pendingEnhanced.length > 0),
      });
      if (sawBlank && simpleLines.length > 1) blankBreakCount++;
      sawBlank = false;
    }
  }

  // Finalize enhanced cues: resolve unclosed trailing word end times without overlaps (Plan §10 fix 2)
  const parsedCues: ParsedCue[] = [];
  let prevLineStart = -1;
  let prevCueEnd = -1;

  for (let i = 0; i < pendingEnhanced.length; i++) {
    const item = pendingEnhanced[i];
    const nextCue = pendingEnhanced[i + 1];
    const nextStartMs = nextCue?.words[0]?.startMs;

    if (item.hasUnclosedTail && item.words.length > 0) {
      const lastWord = item.words[item.words.length - 1];
      const maxCap = lastWord.startMs + 1000;
      let resolvedEnd: number;
      if (nextStartMs !== undefined && nextStartMs > lastWord.startMs) {
        resolvedEnd = Math.min(nextStartMs, maxCap);
      } else if (trackDurationMs && trackDurationMs > lastWord.startMs) {
        resolvedEnd = Math.min(trackDurationMs, maxCap);
      } else {
        resolvedEnd = maxCap;
      }
      lastWord.endMs = Math.max(lastWord.startMs + 1, resolvedEnd);
    }

    // Apply track-level shiftMs if building a whole-book chunk from a per-track .elrc
    const finalWords =
      shiftMs > 0
        ? item.words.map((w) => ({
            text: w.text,
            startMs: w.startMs + shiftMs,
            endMs: w.endMs + shiftMs,
          }))
        : item.words;

    const cueStart = finalWords[0].startMs;
    const cueEnd = finalWords[finalWords.length - 1].endMs;

    if (prevLineStart >= 0 && cueStart < prevLineStart) backwardsCount++;
    if (prevCueEnd >= 0 && cueStart < prevCueEnd - 5) overlapCount++;

    parsedCues.push({
      startMs: cueStart,
      endMs: cueEnd,
      words: finalWords,
      precededByBlank: item.precededByBlank,
    });
    prevLineStart = cueStart;
    prevCueEnd = cueEnd;
  }

  // Convert any simple LRC lines into estimated word cues
  if (simpleLines.length > 0) {
    for (let i = 0; i < simpleLines.length; i++) {
      const cur = simpleLines[i];
      const next = simpleLines[i + 1];
      const endMs =
        next && next.startMs > cur.startMs
          ? Math.min(next.startMs, cur.startMs + 12000)
          : cur.startMs + Math.max(1500, tokenizeText(cur.text).length * 360);
      if (next && next.startMs < cur.startMs) backwardsCount++;
      const words = estimateWordsInSpan(cur.text, cur.startMs + shiftMs, endMs + shiftMs);
      if (words.length > 0) {
        parsedCues.push({
          startMs: cur.startMs + shiftMs,
          endMs: endMs + shiftMs,
          words,
          precededByBlank: cur.precededByBlank,
        });
      }
    }
  }

  // Ensure monotonic sort if mixed
  if (enhancedLineCount > 0 && simpleLineCount > 0) {
    parsedCues.sort((a, b) => a.startMs - b.startMs);
  }

  const isEnhanced = enhancedLineCount >= simpleLineCount && enhancedLineCount > 0;
  return {
    format: isEnhanced ? 'lrc-enhanced' : 'lrc-simple',
    isEstimated: !isEnhanced,
    cues: parsedCues,
    metadata,
    blankBreakCount,
    overlapCount,
    backwardsCount,
    zeroLengthCount,
  };
}

/**
 * Parse SRT subtitle transcript with duration-weighted per-word estimation (PDF p.4).
 */
export function parseSrt(
  rawInput: string,
  options?: { shiftMs?: number }
): ParsedTranscriptResult {
  const shiftMs = options?.shiftMs ?? 0;
  const text = stripBom(rawInput).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = text.split(/\n{2,}/);
  const cues: ParsedCue[] = [];
  let overlapCount = 0;
  let backwardsCount = 0;
  let zeroLengthCount = 0;
  let prevStart = -1;
  let prevEnd = -1;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;

    let timeIdx = lines.findIndex((l) => SRT_TIME_RE.test(l));
    if (timeIdx === -1) continue;

    const m = lines[timeIdx].match(SRT_TIME_RE);
    if (!m) continue;

    const msPad = (s: string) => Number(s.padEnd(3, '0').slice(0, 3));
    const startMs =
      (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + msPad(m[4]);
    const endMs =
      (Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7])) * 1000 + msPad(m[8]);

    const bodyLines = lines.slice(timeIdx + 1);
    const rawText = stripHtmlKeepTimeTags(bodyLines.join(' ')).trim();
    if (!rawText) continue;

    if (endMs <= startMs) zeroLengthCount++;
    if (prevStart >= 0 && startMs < prevStart) backwardsCount++;
    if (prevEnd >= 0 && startMs < prevEnd - 5) overlapCount++;

    const safeEnd = Math.max(startMs + 60, endMs);
    const words = estimateWordsInSpan(rawText, startMs + shiftMs, safeEnd + shiftMs);
    if (words.length > 0) {
      cues.push({ startMs: startMs + shiftMs, endMs: safeEnd + shiftMs, words });
      prevStart = startMs;
      prevEnd = safeEnd;
    }
  }

  return {
    format: 'srt',
    isEstimated: true,
    cues,
    metadata: {},
    blankBreakCount: 0,
    overlapCount,
    backwardsCount,
    zeroLengthCount,
  };
}

/**
 * Parse a single track's .elrc/.lrc/.srt file into a TranscriptChunk shifted by track.startMs (Plan §4 & §10).
 * Uses deterministic per-chapter word offsets (`chapterIndex * 100000`) so tracks can be parsed
 * lazily in any order without renumbering earlier or later chapters!
 */
export const TRACK_WORD_STRIDE = 100_000;

export function buildSingleTrackChunk(params: {
  bookId: string;
  chapterIndex: number;
  trackStartMs: number;
  trackDurationMs: number;
  rawText: string;
  ext: 'elrc' | 'lrc' | 'srt';
}): {
  chunk: TranscriptChunk;
  lastLocalWordStartMs: number;
  isEstimated: boolean;
  overlapCount: number;
} {
  const { bookId, chapterIndex, trackStartMs, trackDurationMs, rawText, ext } = params;
  const parsed =
    ext === 'srt'
      ? parseSrt(rawText, { shiftMs: trackStartMs })
      : parseLrc(rawText, { trackDurationMs, shiftMs: trackStartMs });

  const wordOffset = chapterIndex * TRACK_WORD_STRIDE;
  let totalWords = 0;
  for (const c of parsed.cues) totalWords += c.words.length;

  const startMsArr = new Uint32Array(totalWords);
  const endMsArr = new Uint32Array(totalWords);
  const textArr: string[] = new Array(totalWords);
  const cueRanges: CueRange[] = [];
  const paragraphs: Paragraph[] = [];

  const useBlanks = parsed.blankBreakCount >= 2;
  let localCursor = 0;
  let globalIdx = wordOffset;
  let cueId = chapterIndex * 10_000;
  let paraId = chapterIndex * 1000;
  let paraFirst = wordOffset;
  let paraLen = 0;
  let prevEnd = -1;
  let prevText = '';
  let lastWordStartMs = 0;

  for (const cue of parsed.cues) {
    const cueFirst = globalIdx;
    if (useBlanks && cue.precededByBlank && paraLen > 0) {
      paragraphs.push({
        id: paraId++,
        firstWord: paraFirst,
        lastWord: globalIdx - 1,
        chapter: chapterIndex,
      });
      paraFirst = globalIdx;
      paraLen = 0;
    }

    for (const w of cue.words) {
      if (!useBlanks && paraLen > 0 && prevEnd >= 0) {
        const prevEndedSentence = /[.!?।…]["'”’)]?$/.test(prevText);
        const gapMs = w.startMs - prevEnd;
        if (prevEndedSentence && ((gapMs >= 1500 && paraLen >= 12) || paraLen >= 90)) {
          paragraphs.push({
            id: paraId++,
            firstWord: paraFirst,
            lastWord: globalIdx - 1,
            chapter: chapterIndex,
          });
          paraFirst = globalIdx;
          paraLen = 0;
        }
      }

      startMsArr[localCursor] = Math.max(0, Math.min(0xffffffff, w.startMs));
      endMsArr[localCursor] = Math.max(startMsArr[localCursor], Math.min(0xffffffff, w.endMs));
      textArr[localCursor] = w.text;
      lastWordStartMs = Math.max(0, w.startMs - trackStartMs);

      localCursor++;
      globalIdx++;
      paraLen++;
      prevEnd = w.endMs;
      prevText = w.text;
    }

    cueRanges.push({
      id: cueId++,
      firstWord: cueFirst,
      lastWord: globalIdx - 1,
      startMs: cue.startMs,
      endMs: cue.endMs,
    });
  }

  if (paraLen > 0 && paraFirst <= globalIdx - 1) {
    paragraphs.push({
      id: paraId++,
      firstWord: paraFirst,
      lastWord: globalIdx - 1,
      chapter: chapterIndex,
    });
  }

  return {
    chunk: {
      id: `${bookId}:${chapterIndex}`,
      bookId,
      chapterIndex,
      wordOffset,
      wordCount: totalWords,
      startMs: startMsArr,
      endMs: endMsArr,
      text: textArr,
      cues: cueRanges,
      paragraphs,
    },
    lastLocalWordStartMs: lastWordStartMs,
    isEstimated: parsed.isEstimated,
    overlapCount: parsed.overlapCount,
  };
}

/**
 * Parse Podcasting 2.0 chapters.json (version 1.2.0) per PDF Page 5.
 */
export function parseChaptersJson(
  rawInput: string,
  fallbackDurationMs: number
): { chapters: Chapter[]; warnings: ValidationWarning[] } {
  const warnings: ValidationWarning[] = [];
  const cleaned = stripBom(rawInput).trim();
  const parsed = JSON.parse(cleaned);
  const rawList: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.chapters)
    ? parsed.chapters
    : [];

  const normalized = rawList
    .map((item, idx) => {
      const startSec =
        typeof item.startTime === 'number'
          ? item.startTime
          : typeof item.start === 'number'
          ? item.start
          : typeof item.startMs === 'number'
          ? item.startMs / 1000
          : 0;
      return {
        index: idx,
        title:
          typeof item.title === 'string' && item.title.trim()
            ? item.title.trim()
            : `Chapter ${idx + 1}`,
        startMs: Math.max(0, Math.round(startSec * 1000)),
        endMs: 0,
        volume: typeof item.volume === 'string' ? item.volume : undefined,
      };
    })
    .sort((a, b) => a.startMs - b.startMs);

  const totalEnd = Math.max(
    fallbackDurationMs,
    normalized.length > 0 ? normalized[normalized.length - 1].startMs + 1000 : 1000
  );

  for (let i = 0; i < normalized.length; i++) {
    normalized[i].index = i;
    normalized[i].endMs =
      i < normalized.length - 1 ? normalized[i + 1].startMs : totalEnd;

    if (fallbackDurationMs > 0 && normalized[i].startMs > fallbackDurationMs + 1000) {
      warnings.push({
        severity: 'warning',
        code: 'CHAPTER_PAST_END',
        message: `Chapter ${i + 1} ("${normalized[i].title}") starts past the audio duration.`,
      });
    }
  }

  return { chapters: normalized, warnings };
}

/**
 * Generate default chapters if no chapters.json is supplied (30-min intervals for long books,
 * or 1 single chapter for shorter recordings).
 */
export function generateFallbackChapters(durationMs: number, title: string): Chapter[] {
  const safeDur = Math.max(1000, durationMs);
  if (safeDur <= 45 * 60 * 1000) {
    return [{ index: 0, title: title || 'Full Recording', startMs: 0, endMs: safeDur }];
  }
  const interval = 30 * 60 * 1000;
  const count = Math.ceil(safeDur / interval);
  const chapters: Chapter[] = [];
  for (let i = 0; i < count; i++) {
    const startMs = i * interval;
    const endMs = Math.min(safeDur, (i + 1) * interval);
    chapters.push({
      index: i,
      title: `Part ${i + 1}`,
      startMs,
      endMs,
    });
  }
  return chapters;
}

function normalizeWordForMatch(w: string): string {
  return w
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

/**
 * Priority 1 paragraph alignment: align an optional TXT file's paragraphs to transcript words
 * via windowed sequence matching on normalized words (PDF p.5).
 */
export function alignPlainTextParagraphs(
  plainText: string,
  allWords: string[]
): { breakIndices: Set<number>; matchPercent: number } {
  const cleaned = stripBom(plainText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawParagraphs = cleaned
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const txtWords: string[] = [];
  const txtParaEndPositions = new Set<number>();

  for (const para of rawParagraphs) {
    const tokens = tokenizeText(para);
    for (const tok of tokens) {
      const norm = normalizeWordForMatch(tok);
      if (norm) txtWords.push(norm);
    }
    if (txtWords.length > 0) {
      txtParaEndPositions.add(txtWords.length - 1);
    }
  }

  if (txtWords.length === 0 || allWords.length === 0) {
    return { breakIndices: new Set(), matchPercent: 0 };
  }

  const normTranscript = allWords.map(normalizeWordForMatch);
  const breakIndices = new Set<number>();
  let matched = 0;
  let txtCursor = 0;
  const WINDOW = 28;

  for (let i = 0; i < normTranscript.length; i++) {
    const tw = normTranscript[i];
    if (!tw) continue;

    let foundOffset = -1;
    const maxLook = Math.min(WINDOW, txtWords.length - txtCursor);
    for (let off = 0; off < maxLook; off++) {
      if (txtWords[txtCursor + off] === tw) {
        foundOffset = off;
        break;
      }
    }

    if (foundOffset >= 0) {
      const matchedTxtPos = txtCursor + foundOffset;
      matched++;
      // If any paragraph boundary fell between previous cursor and this matched word, mark break
      for (let p = txtCursor; p <= matchedTxtPos; p++) {
        if (txtParaEndPositions.has(p)) {
          breakIndices.add(i);
          break;
        }
      }
      txtCursor = matchedTxtPos + 1;
    } else if (txtCursor < txtWords.length) {
      // Gently advance if transcript has an extra word vs txt missing one
      const nextLook = normTranscript[i + 1];
      if (nextLook && txtCursor + 1 < txtWords.length && txtWords[txtCursor + 1] === nextLook) {
        txtCursor++;
      }
    }
  }

  const matchPercent = Math.round((matched / Math.max(1, normTranscript.length)) * 100);
  return { breakIndices, matchPercent };
}

/**
 * Build chapter chunks, cues, paragraphs, and full validation report (PDF p.3-6).
 * Stores transcript in chapter chunks by assigning each cue by its start time.
 */
export function buildChapterChunks(params: {
  bookId: string;
  transcript: ParsedTranscriptResult | null;
  chapters: Chapter[];
  durationMs: number;
  optionalPlainText?: string;
}): {
  chunks: TranscriptChunk[];
  report: ImportValidationReport;
  totalWords: number;
  totalCues: number;
} {
  const { bookId, transcript, chapters, durationMs, optionalPlainText } = params;
  const warnings: ValidationWarning[] = [];

  if (!transcript || transcript.cues.length === 0) {
    return {
      chunks: [],
      totalWords: 0,
      totalCues: 0,
      report: {
        durationMs,
        wordCount: 0,
        cueCount: 0,
        chapterCount: chapters.length,
        firstTimestampMs: 0,
        lastTimestampMs: 0,
        transcriptFormat: 'none',
        isEstimated: false,
        paragraphSource: 'heuristic',
        warnings: [
          {
            severity: 'info',
            code: 'NO_TRANSCRIPT',
            message: 'No LRC or SRT transcript attached. Audio will play without synced text.',
          },
        ],
      },
    };
  }

  // Flatten all words for optional TXT alignment if provided
  const allWordTexts: string[] = [];
  for (const cue of transcript.cues) {
    for (const w of cue.words) allWordTexts.push(w.text);
  }

  let txtBreakIndices: Set<number> | null = null;
  let txtMatchPercent: number | undefined;
  let paragraphSource: ImportValidationReport['paragraphSource'] = 'heuristic';

  if (optionalPlainText && optionalPlainText.trim().length > 0) {
    const aligned = alignPlainTextParagraphs(optionalPlainText, allWordTexts);
    txtMatchPercent = aligned.matchPercent;
    if (aligned.matchPercent >= 45 && aligned.breakIndices.size > 0) {
      txtBreakIndices = aligned.breakIndices;
      paragraphSource = 'txt-aligned';
    } else {
      warnings.push({
        severity: 'warning',
        code: 'TXT_LOW_MATCH',
        message: `Plain text matched only ${aligned.matchPercent}% of transcript words; falling back to heuristic paragraphs.`,
      });
    }
  } else if (transcript.blankBreakCount >= 3) {
    paragraphSource = 'blank-lines';
  }

  // Bucket cues into chapters by cue startMs (PDF p.6)
  const chapterCueBuckets: ParsedCue[][] = chapters.map(() => []);
  let chapIdx = 0;

  for (const cue of transcript.cues) {
    while (
      chapIdx < chapters.length - 1 &&
      cue.startMs >= chapters[chapIdx + 1].startMs
    ) {
      chapIdx++;
    }
    while (chapIdx > 0 && cue.startMs < chapters[chapIdx].startMs) {
      chapIdx--;
    }
    chapterCueBuckets[chapIdx].push(cue);
  }

  const chunks: TranscriptChunk[] = [];
  let globalWordIndex = 0;
  let globalCueId = 0;
  let globalParagraphId = 0;

  for (let c = 0; c < chapters.length; c++) {
    const bucket = chapterCueBuckets[c];
    let chunkWordCount = 0;
    for (const cue of bucket) chunkWordCount += cue.words.length;

    const startMsArr = new Uint32Array(chunkWordCount);
    const endMsArr = new Uint32Array(chunkWordCount);
    const textArr: string[] = new Array(chunkWordCount);
    const cueRanges: CueRange[] = [];
    const paragraphs: Paragraph[] = [];

    const chunkWordOffset = globalWordIndex;
    let localCursor = 0;

    // Paragraph segmentation within this chapter chunk
    let paraFirstGlobal = chunkWordOffset;
    let paraWordLen = 0;
    let prevWordEndMs = -1;
    let prevWordText = '';

    for (let b = 0; b < bucket.length; b++) {
      const cue = bucket[b];
      const cueFirstGlobal = globalWordIndex;

      // Blank-line paragraph break (Priority 2)
      if (
        paragraphSource === 'blank-lines' &&
        cue.precededByBlank &&
        paraWordLen > 0
      ) {
        paragraphs.push({
          id: globalParagraphId++,
          firstWord: paraFirstGlobal,
          lastWord: globalWordIndex - 1,
          chapter: c,
        });
        paraFirstGlobal = globalWordIndex;
        paraWordLen = 0;
      }

      for (let wi = 0; wi < cue.words.length; wi++) {
        const w = cue.words[wi];
        const wGlobal = globalWordIndex;

        // Heuristic break check BEFORE appending current word (Priority 3, PDF p.6):
        // New paragraph after sentence punctuation + pause > 1.5s, or after ~90 words at next sentence end.
        if (paragraphSource === 'heuristic' && paraWordLen > 0 && prevWordEndMs >= 0) {
          const prevEndedSentence = /[.!?।…]["'”’)]?$/.test(prevWordText);
          const gapMs = w.startMs - prevWordEndMs;
          if (
            prevEndedSentence &&
            ((gapMs >= 1500 && paraWordLen >= 12) || paraWordLen >= 90)
          ) {
            paragraphs.push({
              id: globalParagraphId++,
              firstWord: paraFirstGlobal,
              lastWord: wGlobal - 1,
              chapter: c,
            });
            paraFirstGlobal = wGlobal;
            paraWordLen = 0;
          }
        }

        startMsArr[localCursor] = Math.max(0, Math.min(0xffffffff, w.startMs));
        endMsArr[localCursor] = Math.max(startMsArr[localCursor], Math.min(0xffffffff, w.endMs));
        textArr[localCursor] = w.text;

        localCursor++;
        globalWordIndex++;
        paraWordLen++;
        prevWordEndMs = w.endMs;
        prevWordText = w.text;

        // TXT-aligned break AFTER current word (Priority 1)
        if (txtBreakIndices && txtBreakIndices.has(wGlobal)) {
          paragraphs.push({
            id: globalParagraphId++,
            firstWord: paraFirstGlobal,
            lastWord: wGlobal,
            chapter: c,
          });
          paraFirstGlobal = wGlobal + 1;
          paraWordLen = 0;
        }
      }

      cueRanges.push({
        id: globalCueId++,
        firstWord: cueFirstGlobal,
        lastWord: globalWordIndex - 1,
        startMs: cue.startMs,
        endMs: cue.endMs,
      });
    }

    if (paraWordLen > 0 && paraFirstGlobal <= globalWordIndex - 1) {
      paragraphs.push({
        id: globalParagraphId++,
        firstWord: paraFirstGlobal,
        lastWord: globalWordIndex - 1,
        chapter: c,
      });
    }

    chunks.push({
      id: `${bookId}:${c}`,
      bookId,
      chapterIndex: c,
      wordOffset: chunkWordOffset,
      wordCount: chunkWordCount,
      startMs: startMsArr,
      endMs: endMsArr,
      text: textArr,
      cues: cueRanges,
      paragraphs,
    });
  }

  const firstTimestampMs = transcript.cues[0]?.startMs ?? 0;
  const lastCue = transcript.cues[transcript.cues.length - 1];
  const lastTimestampMs = lastCue?.endMs ?? 0;

  if (transcript.isEstimated) {
    warnings.push({
      severity: 'info',
      code: 'ESTIMATED_TIMING',
      message:
        transcript.format === 'srt'
          ? 'SRT has no per-word times — word timings are estimated from cue durations weighted by letters and punctuation.'
          : 'Simple LRC has line-level times — per-word timings are estimated.',
    });
  }
  if (transcript.overlapCount > 0) {
    warnings.push({
      severity: 'warning',
      code: 'OVERLAPS',
      message: `${transcript.overlapCount} overlapping cues detected in transcript.`,
    });
  }
  if (transcript.backwardsCount > 0) {
    warnings.push({
      severity: 'warning',
      code: 'BACKWARDS_TIMES',
      message: `${transcript.backwardsCount} backwards timestamps detected.`,
    });
  }
  if (transcript.zeroLengthCount > 0) {
    warnings.push({
      severity: 'warning',
      code: 'ZERO_LENGTH',
      message: `${transcript.zeroLengthCount} zero-length words or cues adjusted.`,
    });
  }
  if (durationMs > 0 && lastTimestampMs > 0 && lastTimestampMs < durationMs * 0.88) {
    warnings.push({
      severity: 'warning',
      code: 'TRANSCRIPT_SHORTER',
      message: `Transcript ends noticeably earlier than the audio (${Math.round(
        (lastTimestampMs / durationMs) * 100
      )}% of audio length).`,
    });
  }
  if (durationMs > 0 && lastTimestampMs > durationMs + 5000) {
    warnings.push({
      severity: 'warning',
      code: 'TRANSCRIPT_LONGER',
      message: 'Transcript extends past the detected audio duration.',
    });
  }

  return {
    chunks,
    totalWords: globalWordIndex,
    totalCues: globalCueId,
    report: {
      durationMs: Math.max(durationMs, lastTimestampMs),
      wordCount: globalWordIndex,
      cueCount: globalCueId,
      chapterCount: chapters.length,
      firstTimestampMs,
      lastTimestampMs,
      transcriptFormat: transcript.format,
      isEstimated: transcript.isEstimated,
      txtMatchPercent,
      paragraphSource,
      warnings,
    },
  };
}
