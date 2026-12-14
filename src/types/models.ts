export type ReadingMode = 'lyrics' | 'book';

export type ThemeId =
  | 'cover-tint'
  | 'reader-green'
  | 'sepia'
  | 'light'
  | 'oled'
  | 'auto';

export type ContrastLevel = 'standard' | 'medium' | 'high';

export type BookFontFamily = 'system' | 'serif' | 'dyslexia';

export type HighlightUnit = 'line' | 'sentence' | 'paragraph' | 'none';

export type TrailMode = 'word' | 'sentence-start';

export type ScrollMode = 'follow' | 'page-turn';

export type BookmarkColour = 'amber' | 'emerald' | 'sky' | 'rose' | 'none';

export type BookKind = 'single' | 'tracks';

export type BookSourceType = 'local-copy' | 'device-folder' | 'google-drive';

export interface ParsedAudioTags {
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  year?: string;
  genre?: string;
  description?: string;
  trackNo?: number;
  trackTotal?: number;
  durationMs?: number;
  codec?: string;
  sampleRate?: number;
  bitrateKbps?: number;
  hasEmbeddedCover?: boolean;
  coverMime?: string;
}

export interface Book {
  id: string;
  kind?: BookKind; // 'single' (legacy OPFS copy) or 'tracks' (multi-track referenced)
  title: string;
  author: string;
  albumKey?: string;
  albumArtist?: string;
  genre?: string;
  year?: string;
  description?: string;
  trackTotal?: number; // e.g., 1461 from trkn tag
  coverSeed?: number; // Material ARGB int seed
  sourceIds?: string[];
  sourceType?: BookSourceType;
  isPartial?: boolean;
  missingTrackRanges?: string[];
  skipIntroSec?: number;
  skipOutroSec?: number;
  duration: number; // milliseconds (sum of all track durations for multi-track)
  audioName: string;
  audioSize: number;
  audioKey: string; // OPFS or IDB blob key (for kind: 'single')
  coverKey?: string; // legacy cover key for kind: 'single'
  offsetMs: number;
  driftSlope?: number; // 'a' in t' = a*t + b (default 1)
  audioCodec?: string;
  sampleRate?: number;
  sourceLabel?: string;
  isEstimatedTiming?: boolean;
  isFavorite?: boolean;
  coverGradient?: [string, string];
  totalWords: number;
  totalCues: number;
  totalChapters: number;
  volumeGroup?: string;
  queueOrder?: number;
  addedAt: number;
  isDemo?: boolean;
}

export type TrackFilePointer =
  | { kind: 'device'; sourceId: string; path: string[] }
  | { kind: 'drive'; sourceId: string; driveId: string }
  | { kind: 'file-ref'; sourceId: string; name: string };

export interface TrackRef {
  id: string; // `${bookId}:${orderIndex}`
  bookId: string;
  trackNo: number; // from tag (1..N), or inferred order
  orderIndex: number; // 0-based chapter index in sorted book
  title: string;
  fileName: string;
  durationMs: number;
  startMs: number; // sum of earlier tracks' durations
  size: number;
  lastModified: number;
  file: TrackFilePointer;
  lyrics?: TrackFilePointer;
  lyricsStatus: 'none' | 'pending' | 'ready' | 'error';
  lyricsWarning?: string;
  missing?: boolean;
}

export interface SourceRecord {
  id: string;
  kind: 'device-folder' | 'google-drive' | 'file-batch';
  name: string;
  handle?: FileSystemDirectoryHandle;
  driveFolderId?: string;
  lastScanAt: number;
  permissionState: 'granted' | 'prompt' | 'denied';
  fileCount?: number;
  totalBytes?: number;
}

export interface CoverRecord {
  bookId: string;
  thumb512: Blob;
  full1024: Blob;
  seedColor: number; // Material ARGB int
  sourceKind: 'embedded' | 'folder' | 'generated';
  updatedAt: number;
}

export interface ScanCacheEntry {
  key: string; // `${sourceId}:${relativePath}` or `drive:${driveId}`
  sourceId: string;
  path: string;
  size: number;
  lastModified: number;
  tags: ParsedAudioTags;
  updatedAt: number;
}

export interface Words {
  startMs: Uint32Array;
  endMs: Uint32Array;
  text: string[];
}

export interface CueRange {
  id: number;
  firstWord: number; // global word index
  lastWord: number; // global word index (inclusive)
  startMs: number;
  endMs: number;
}

export interface Paragraph {
  id: number;
  firstWord: number; // global word index
  lastWord: number; // global word index (inclusive)
  chapter: number;
}

export interface Chapter {
  index: number;
  title: string;
  trackNo?: number;
  startMs: number;
  endMs: number;
  volume?: string;
  missing?: boolean;
}

export interface TranscriptChunk {
  id: string; // `${bookId}:${chapterIndex}`
  bookId: string;
  chapterIndex: number;
  wordOffset: number; // global index of chunk's first word
  wordCount: number;
  startMs: Uint32Array;
  endMs: Uint32Array;
  text: string[];
  cues: CueRange[];
  paragraphs: Paragraph[];
}

export interface BookChaptersRecord {
  bookId: string;
  chapters: Chapter[];
}

export interface Progress {
  bookId: string;
  positionMs: number;
  trackNo?: number;
  trackOrderIndex?: number;
  trackPositionMs?: number;
  rate: number;
  updatedAt: number;
  completedChapters?: number[];
}

export interface Bookmark {
  id: string;
  bookId: string;
  startMs: number;
  endMs?: number;
  trackNo?: number;
  quote: string;
  note?: string;
  colour?: BookmarkColour;
  createdAt: number;
}

export interface NameCorrection {
  id: string;
  bookId: string;
  from: string;
  to: string;
  caseSensitive?: boolean;
}

export interface CharacterNote {
  id: string;
  bookId: string;
  name: string;
  note: string;
  updatedAt: number;
}

export interface ListeningSession {
  id?: number;
  bookId: string;
  dateKey: string; // YYYY-MM-DD
  durationMs: number;
  updatedAt: number;
}

export interface ReaderSettings {
  theme: ThemeId;
  dynamicColorEnabled: boolean;
  contrastLevel: ContrastLevel;
  highContrast: boolean;
  readingMode: ReadingMode;
  libraryViewMode: 'grid' | 'list';
  displayCleanChapterTitles: boolean;
  autoRescanOnStart: boolean;
  driveClientId?: string;
  // Lyrics mode options
  lyricsFontSize: number; // 32..64
  lyricsRegroupSentences: boolean;
  lyricsWordPop: boolean;
  lyricsWordGlow: boolean;
  // Book mode options
  bookFontFamily: BookFontFamily;
  bookFontSize: number; // 15..28
  bookLineHeight: number; // 1.4..2.2
  bookColumnWidth: number; // 55..80 ch
  bookTwoColumn: boolean;
  bookHighlightUnit: HighlightUnit;
  bookTrailMode: TrailMode;
  bookScrollMode: ScrollMode;
  bookAutoResumeIdle: boolean;
  bookFocusRuler: boolean;
  // Playback options
  skipBackSec: number; // default 15
  skipForwardSec: number; // default 30
  smartRewindEnabled: boolean;
  smartRewindMaxSec: number; // default 15
  snapChapterToSentence: boolean;
  pauseAtChapterEnd: boolean;
  showSpeedAdjustedTime: boolean;
  timelineScale: 'chapter' | 'book';
  keepScreenOn: boolean;
  boostDb: number; // 0..12
  silenceSkipEnabled: boolean;
  silenceSkipThresholdMs: number; // default 1200
  headsetButtonsMode: 'skip' | 'chapter';
  dimDuringSleep: boolean;
  pauseFadeLastWord: boolean;
  spoilerGuard: boolean;
}

export interface ValidationWarning {
  severity: 'info' | 'warning' | 'error';
  code: string;
  message: string;
}

export interface ImportValidationReport {
  durationMs: number;
  wordCount: number;
  cueCount: number;
  chapterCount: number;
  firstTimestampMs: number;
  lastTimestampMs: number;
  transcriptFormat: 'lrc-enhanced' | 'lrc-simple' | 'srt' | 'none';
  isEstimated: boolean;
  txtMatchPercent?: number;
  paragraphSource: 'txt-aligned' | 'blank-lines' | 'heuristic';
  warnings: ValidationWarning[];
}
