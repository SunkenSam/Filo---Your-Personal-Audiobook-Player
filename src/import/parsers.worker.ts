/// <reference lib="webworker" />

import {
  buildChapterChunks,
  buildSingleTrackChunk,
  generateFallbackChapters,
  parseChaptersJson,
  parseLrc,
  parseSrt,
  type ParsedTranscriptResult,
} from './parsers';
import { createBlobReader, readAudioTags } from './mp4Tags';
import type {
  Chapter,
  ImportValidationReport,
  ParsedAudioTags,
  TranscriptChunk,
  ValidationWarning,
} from '../types/models';

export interface ParseWorkerBookRequest {
  kind?: 'book-import';
  id: string;
  bookId: string;
  title: string;
  durationMs: number;
  lrcText?: string;
  srtText?: string;
  chaptersText?: string;
  plainText?: string;
}

export interface ParseWorkerTagRequest {
  kind: 'read-tags';
  id: string;
  file: Blob;
  fileName: string;
  readCover?: boolean;
}

export interface ParseWorkerTrackLyricsRequest {
  kind: 'parse-track-lyrics';
  id: string;
  bookId: string;
  chapterIndex: number;
  trackStartMs: number;
  trackDurationMs: number;
  rawText: string;
  ext: 'elrc' | 'lrc' | 'srt';
}

export type ParseWorkerRequest =
  | ParseWorkerBookRequest
  | ParseWorkerTagRequest
  | ParseWorkerTrackLyricsRequest;

export interface ParseWorkerResponse {
  id: string;
  ok: boolean;
  error?: string;
  // book-import fields
  chunks?: TranscriptChunk[];
  chapters?: Chapter[];
  report?: ImportValidationReport;
  totalWords?: number;
  totalCues?: number;
  metadata?: {
    title?: string;
    author?: string;
    offsetMs?: number;
  };
  // read-tags fields
  tags?: ParsedAudioTags;
  coverBlob?: Blob;
  // parse-track-lyrics fields
  chunk?: TranscriptChunk;
  lastLocalWordStartMs?: number;
  isEstimated?: boolean;
  overlapCount?: number;
}

self.onmessage = async (event: MessageEvent<ParseWorkerRequest>) => {
  const req = event.data;
  try {
    if (req.kind === 'read-tags') {
      const reader = createBlobReader(req.file);
      const res = await readAudioTags(reader, req.fileName, {
        readCover: req.readCover,
      });
      const response: ParseWorkerResponse = {
        id: req.id,
        ok: true,
        tags: res.tags,
        coverBlob: res.coverBlob,
      };
      self.postMessage(response);
      return;
    }

    if (req.kind === 'parse-track-lyrics') {
      const built = buildSingleTrackChunk({
        bookId: req.bookId,
        chapterIndex: req.chapterIndex,
        trackStartMs: req.trackStartMs,
        trackDurationMs: req.trackDurationMs,
        rawText: req.rawText,
        ext: req.ext,
      });
      const response: ParseWorkerResponse = {
        id: req.id,
        ok: true,
        chunk: built.chunk,
        lastLocalWordStartMs: built.lastLocalWordStartMs,
        isEstimated: built.isEstimated,
        overlapCount: built.overlapCount,
      };
      self.postMessage(response, [
        built.chunk.startMs.buffer,
        built.chunk.endMs.buffer,
      ]);
      return;
    }

    // Legacy single-book import flow
    let transcript: ParsedTranscriptResult | null = null;
    const extraWarnings: ValidationWarning[] = [];

    if (req.lrcText && req.lrcText.trim().length > 0) {
      transcript = parseLrc(req.lrcText, { trackDurationMs: req.durationMs });
      if (req.srtText) {
        extraWarnings.push({
          severity: 'info',
          code: 'PREFER_LRC',
          message: 'Both LRC and SRT were provided — using word-timed LRC as primary transcript.',
        });
      }
    } else if (req.srtText && req.srtText.trim().length > 0) {
      transcript = parseSrt(req.srtText);
    }

    const lastTranscriptEnd =
      transcript && transcript.cues.length > 0
        ? transcript.cues[transcript.cues.length - 1].endMs
        : 0;
    const effectiveDuration = Math.max(req.durationMs || 0, lastTranscriptEnd);

    let chapters: Chapter[];
    if (req.chaptersText && req.chaptersText.trim().length > 0) {
      const chapRes = parseChaptersJson(req.chaptersText, effectiveDuration);
      chapters =
        chapRes.chapters.length > 0
          ? chapRes.chapters
          : generateFallbackChapters(effectiveDuration, req.title);
      extraWarnings.push(...chapRes.warnings);
    } else {
      chapters = generateFallbackChapters(effectiveDuration, req.title);
    }

    const built = buildChapterChunks({
      bookId: req.bookId,
      transcript,
      chapters,
      durationMs: effectiveDuration,
      optionalPlainText: req.plainText,
    });

    const report: ImportValidationReport = {
      ...built.report,
      warnings: [...extraWarnings, ...built.report.warnings],
    };

    const response: ParseWorkerResponse = {
      id: req.id,
      ok: true,
      chunks: built.chunks,
      chapters,
      report,
      totalWords: built.totalWords,
      totalCues: built.totalCues,
      metadata: transcript?.metadata,
    };

    const transferables: Transferable[] = [];
    for (const chunk of built.chunks) {
      transferables.push(chunk.startMs.buffer, chunk.endMs.buffer);
    }
    self.postMessage(response, transferables);
  } catch (err) {
    const response: ParseWorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to parse imported files.',
    };
    self.postMessage(response);
  }
};
