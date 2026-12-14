import type { ImportValidationReport, ValidationWarning } from '../types/models';

export interface MatchedImportFiles {
  audio?: File;
  lrc?: File;
  srt?: File;
  chapters?: File;
  cover?: File;
  plainText?: File;
  unrecognized: File[];
}

const AUDIO_EXTS = new Set(['m4b', 'm4a', 'mp3', 'aac', 'ogg', 'opus', 'wav', 'flac']);
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif']);

export function matchImportedFiles(files: File[]): MatchedImportFiles {
  const result: MatchedImportFiles = { unrecognized: [] };

  for (const file of files) {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (AUDIO_EXTS.has(ext) || file.type.startsWith('audio/')) {
      if (!result.audio) result.audio = file;
    } else if (ext === 'lrc') {
      if (!result.lrc) result.lrc = file;
    } else if (ext === 'srt') {
      if (!result.srt) result.srt = file;
    } else if (ext === 'json') {
      if (!result.chapters) result.chapters = file;
    } else if (IMAGE_EXTS.has(ext) || file.type.startsWith('image/')) {
      if (!result.cover) result.cover = file;
    } else if (ext === 'txt' || ext === 'md') {
      if (!result.plainText) result.plainText = file;
    } else {
      result.unrecognized.push(file);
    }
  }

  return result;
}

export function deriveTitleFromFilename(filename: string): string {
  return filename
    .replace(/\.[^/.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function mergeValidationWarnings(
  report: ImportValidationReport,
  extra: ValidationWarning[]
): ImportValidationReport {
  return {
    ...report,
    warnings: [...report.warnings, ...extra],
  };
}
