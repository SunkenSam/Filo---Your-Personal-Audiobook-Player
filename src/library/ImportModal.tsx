import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Cloud,
  FileAudio,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  LogOut,
  Minus,
  Pause,
  Play,
  Plus,
  Upload,
  X,
} from 'lucide-react';
import {
  isDirectoryPickerSupported,
  pickDirectory,
  pickFiles,
  probeAudioDurationMs,
} from '../import/pickers';
import {
  deriveTitleFromFilename,
  matchImportedFiles,
  type MatchedImportFiles,
} from '../import/validators';
import {
  commitDeviceScanToLibrary,
  scanDeviceDirectory,
  scanFileBatch,
  type ScanProgress,
  type ScanReviewResult,
} from '../import/folderScan';
import {
  commitDriveScanToLibrary,
  listDriveSubfolders,
  parseDriveFolderId,
  scanDriveFolder,
  type DriveFolderItem,
} from '../drive/driveScan';
import {
  disconnectGoogleDrive,
  getDriveAuthSnapshot,
  signInGoogleDrive,
  subscribeDriveAuth,
  type DriveAuthSnapshot,
} from '../drive/auth';
import type { GroupedBookDraft } from '../import/grouping';
import type { ParseWorkerRequest, ParseWorkerResponse } from '../import/parsers.worker';
import { db } from '../storage/db';
import { extractCoverGradient } from '../storage/colorExtract';
import { saveBookCoverFromBlob, saveGeneratedBookCover } from '../storage/covers';
import { saveFileToStorage, type CopyProgress } from '../storage/opfs';
import { useAppStore } from '../store/useAppStore';
import { formatBytes, formatHumanDuration, formatTimecode, probeAudioFileInfo } from '../utils/format';
import { ScanReview } from './ScanReview';
import type { Book, Chapter, ImportValidationReport, TranscriptChunk } from '../types/models';

type ImportMode = 'folder' | 'drive' | 'single';
type SingleStep = 'select' | 'processing' | 'report' | 'sync-check';

interface PreparedImport {
  bookId: string;
  chunks: TranscriptChunk[];
  chapters: Chapter[];
  report: ImportValidationReport;
  totalWords: number;
  totalCues: number;
  audioCodec?: string;
  sampleRate?: number;
  durationMs: number;
  metadataTitle?: string;
  metadataAuthor?: string;
  metadataOffsetMs?: number;
}

export const ImportModal: React.FC<{ onClose: () => void; initialMode?: ImportMode }> = ({
  onClose,
  initialMode = 'folder',
}) => {
  const refreshLibrary = useAppStore((s) => s.refreshLibrary);
  const openBook = useAppStore((s) => s.openBook);
  const openBookDetail = useAppStore((s) => s.openBookDetail);
  const settings = useAppStore((s) => s.settings);
  const showToast = useAppStore((s) => s.showToast);

  const [mode, setMode] = useState<ImportMode>(initialMode);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Shared Scan Review state (Device Folder & Google Drive)
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [scanResult, setScanResult] = useState<ScanReviewResult | null>(null);
  const [committingScan, setCommittingScan] = useState(false);
  const scanAbortRef = useRef<AbortController | null>(null);

  // Google Drive state
  const [driveAuth, setDriveAuth] = useState<DriveAuthSnapshot>(() => getDriveAuthSnapshot());
  const [driveConnecting, setDriveConnecting] = useState(false);
  const [driveLinkInput, setDriveLinkInput] = useState('');
  const [driveFastMode, setDriveFastMode] = useState(false);
  const [driveBreadcrumbs, setDriveBreadcrumbs] = useState<Array<{ id: string; name: string }>>([
    { id: 'root', name: 'My Drive' },
  ]);
  const [driveFolders, setDriveFolders] = useState<DriveFolderItem[]>([]);
  const [driveLoadingFolders, setDriveLoadingFolders] = useState(false);

  // Legacy single-file import state (preserved intact)
  const [step, setStep] = useState<SingleStep>('select');
  const [files, setFiles] = useState<MatchedImportFiles>({ unrecognized: [] });
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [volumeGroup, setVolumeGroup] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [copyProgress, setCopyProgress] = useState<CopyProgress | null>(null);
  const [statusLabel, setStatusLabel] = useState('');
  const [prepared, setPrepared] = useState<PreparedImport | null>(null);
  const [offsetMs, setOffsetMs] = useState(0);
  const [samplePoint, setSamplePoint] = useState<'start' | 'middle' | 'end'>('start');
  const [samplePlaying, setSamplePlaying] = useState(false);
  const [samplePreviewText, setSamplePreviewText] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const previewRafRef = useRef<number | null>(null);
  const folderFallbackInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return subscribeDriveAuth(setDriveAuth);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      scanAbortRef.current?.abort();
      if (previewRafRef.current !== null) cancelAnimationFrame(previewRafRef.current);
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current.src = '';
      }
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    };
  }, []);

  // Load Drive root subfolders whenever user switches to Drive mode while signed in
  useEffect(() => {
    if (mode === 'drive' && driveAuth.connected && driveFolders.length === 0 && !driveLoadingFolders) {
      void loadDriveFolderChildren(driveBreadcrumbs[driveBreadcrumbs.length - 1].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, driveAuth.connected]);

  const loadDriveFolderChildren = async (parentId: string) => {
    setDriveLoadingFolders(true);
    setErrorMsg(null);
    try {
      const items = await listDriveSubfolders(parentId);
      setDriveFolders(items);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to list Google Drive folders.');
    } finally {
      setDriveLoadingFolders(false);
    }
  };

  // ======================== DEVICE FOLDER SCAN ========================
  const handlePickDeviceFolder = async () => {
    setErrorMsg(null);
    if (!isDirectoryPickerSupported()) {
      folderFallbackInputRef.current?.click();
      return;
    }

    try {
      const handle = await pickDirectory();
      if (!handle) return;

      const controller = new AbortController();
      scanAbortRef.current = controller;
      setScanning(true);
      setScanProgress({ phase: 'listing', scanned: 0, total: 0, currentFile: handle.name });

      const result = await scanDeviceDirectory(handle, {
        onProgress: (p) => setScanProgress(p),
        signal: controller.signal,
      });
      setScanResult(result);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setErrorMsg(err instanceof Error ? err.message : 'Folder scan failed.');
      }
    } finally {
      setScanning(false);
      scanAbortRef.current = null;
    }
  };

  const handleFallbackFolderFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setErrorMsg(null);
    const arr = Array.from(fileList);
    const firstRel = (arr[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const folderName = firstRel.split('/')[0] || 'Selected folder';

    const controller = new AbortController();
    scanAbortRef.current = controller;
    setScanning(true);
    setScanProgress({ phase: 'listing', scanned: 0, total: arr.length, currentFile: folderName });

    try {
      const result = await scanFileBatch(arr, folderName, {
        onProgress: (p) => setScanProgress(p),
        signal: controller.signal,
      });
      setScanResult(result);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setErrorMsg(err instanceof Error ? err.message : 'Scan failed.');
      }
    } finally {
      setScanning(false);
      scanAbortRef.current = null;
    }
  };

  // ======================== GOOGLE DRIVE SCAN ========================
  const handleDriveSignIn = async () => {
    setDriveConnecting(true);
    setErrorMsg(null);
    try {
      await signInGoogleDrive();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Google Drive sign-in failed.');
      setDriveConnecting(false);
    }
  };

  const handleDriveDisconnect = async () => {
    await disconnectGoogleDrive();
    setDriveFolders([]);
    setDriveBreadcrumbs([{ id: 'root', name: 'My Drive' }]);
    showToast('Disconnected Google Drive');
  };

  const handleStartDriveScan = async (folderId: string, folderName?: string) => {
    setErrorMsg(null);
    const controller = new AbortController();
    scanAbortRef.current = controller;
    setScanning(true);
    setScanProgress({ phase: 'listing', scanned: 0, total: 0, currentFile: folderName || 'Google Drive' });

    try {
      const result = await scanDriveFolder(folderId, folderName, {
        fastFilenameMode: driveFastMode,
        onProgress: (p) => setScanProgress(p),
        signal: controller.signal,
      });
      setScanResult(result);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : 'Google Drive scan failed.';
        setErrorMsg(
          msg === 'DRIVE_AUTH_REQUIRED'
            ? 'Google Drive session expired. Please sign in again.'
            : msg
        );
      }
    } finally {
      setScanning(false);
      scanAbortRef.current = null;
    }
  };

  const handleScanPastedDriveLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = parseDriveFolderId(driveLinkInput);
    if (!id) {
      setErrorMsg('Please paste a valid Google Drive folder link or folder ID.');
      return;
    }
    await handleStartDriveScan(id);
  };

  // ======================== COMMIT SCAN REVIEW ========================
  const handleConfirmScanReview = async (selectedBooks: GroupedBookDraft[]) => {
    if (!scanResult) return;
    setCommittingScan(true);
    setErrorMsg(null);
    try {
      const res =
        scanResult.sourceKind === 'google-drive'
          ? await commitDriveScanToLibrary(scanResult, selectedBooks, (p) => setScanProgress(p))
          : await commitDeviceScanToLibrary(scanResult, selectedBooks, (p) => setScanProgress(p));

      await refreshLibrary();
      showToast(
        `Added ${res.addedBooks} book${res.addedBooks === 1 ? '' : 's'} (${res.totalTracks} tracks)`
      );
      const firstAddedId = selectedBooks[0]?.bookId;
      onClose();
      if (firstAddedId && selectedBooks.length === 1) {
        openBookDetail(firstAddedId);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save scanned books.');
    } finally {
      setCommittingScan(false);
    }
  };

  // ======================== LEGACY SINGLE-FILE IMPORT ========================
  const addSelectedFiles = (incoming: File[]) => {
    if (incoming.length === 0) return;
    const matched = matchImportedFiles(incoming);
    setFiles((prev) => {
      const next: MatchedImportFiles = {
        audio: matched.audio ?? prev.audio,
        lrc: matched.lrc ?? prev.lrc,
        srt: matched.srt ?? prev.srt,
        chapters: matched.chapters ?? prev.chapters,
        cover: matched.cover ?? prev.cover,
        plainText: matched.plainText ?? prev.plainText,
        unrecognized: [...prev.unrecognized, ...matched.unrecognized],
      };
      if (!title && (next.audio || next.lrc || next.srt)) {
        const baseFile = next.audio ?? next.lrc ?? next.srt!;
        setTitle(deriveTitleFromFilename(baseFile.name));
      }
      return next;
    });
    setErrorMsg(null);
  };

  const handleBrowseSingle = async () => {
    const picked = await pickFiles({ multiple: true });
    addSelectedFiles(picked);
  };

  const handleDropSingle = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    addSelectedFiles(Array.from(e.dataTransfer.files || []));
  };

  const runParseInWorker = (req: ParseWorkerRequest): Promise<ParseWorkerResponse> => {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../import/parsers.worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent<ParseWorkerResponse>) => {
        worker.terminate();
        resolve(ev.data);
      };
      worker.onerror = (err) => {
        worker.terminate();
        reject(new Error(err.message || 'Parser worker failed'));
      };
      worker.postMessage(req);
    });
  };

  const handleValidateAndParseSingle = async () => {
    if (!files.audio) {
      setErrorMsg('Please select an audiobook file (M4B, M4A, MP3, WAV, or OGG).');
      return;
    }

    setStep('processing');
    setErrorMsg(null);
    setCopyProgress(null);

    try {
      const bookId = `book-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setStatusLabel('Inspecting audio metadata...');
      const [durationMs, audioInfo] = await Promise.all([
        probeAudioDurationMs(files.audio),
        probeAudioFileInfo(files.audio),
      ]);

      setStatusLabel('Reading transcript & chapters...');
      const [lrcText, srtText, chaptersText, plainText] = await Promise.all([
        files.lrc ? files.lrc.text() : Promise.resolve(undefined),
        files.srt ? files.srt.text() : Promise.resolve(undefined),
        files.chapters ? files.chapters.text() : Promise.resolve(undefined),
        files.plainText ? files.plainText.text() : Promise.resolve(undefined),
      ]);

      setStatusLabel('Parsing word timings and chapter chunks...');
      const workerRes = await runParseInWorker({
        kind: 'book-import',
        id: bookId,
        bookId,
        title: title.trim() || deriveTitleFromFilename(files.audio.name),
        durationMs,
        lrcText,
        srtText,
        chaptersText,
        plainText,
      });

      if (!workerRes.ok || !workerRes.report || !workerRes.chunks || !workerRes.chapters) {
        throw new Error(workerRes.error || 'Failed to parse files');
      }

      if (!title.trim() && workerRes.metadata?.title) setTitle(workerRes.metadata.title);
      if (!author.trim() && workerRes.metadata?.author) setAuthor(workerRes.metadata.author);

      setPrepared({
        bookId,
        chunks: workerRes.chunks,
        chapters: workerRes.chapters,
        report: workerRes.report,
        totalWords: workerRes.totalWords ?? 0,
        totalCues: workerRes.totalCues ?? 0,
        audioCodec: audioInfo.codec,
        sampleRate: audioInfo.sampleRate,
        durationMs: Math.max(durationMs, workerRes.report.durationMs),
        metadataTitle: workerRes.metadata?.title,
        metadataAuthor: workerRes.metadata?.author,
        metadataOffsetMs: workerRes.metadata?.offsetMs,
      });
      setOffsetMs(workerRes.metadata?.offsetMs ?? 0);
      setStep('report');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Import failed');
      setStep('select');
    }
  };

  const locateWordsInPrepared = (chunks: TranscriptChunk[], targetMs: number): string => {
    for (const chunk of chunks) {
      if (chunk.wordCount === 0) continue;
      if (
        targetMs >= chunk.startMs[0] - 500 &&
        targetMs <= chunk.endMs[chunk.wordCount - 1] + 500
      ) {
        let lo = 0;
        let hi = chunk.wordCount - 1;
        let ans = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (chunk.startMs[mid] <= targetMs) {
            ans = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        const from = Math.max(0, ans - 3);
        const to = Math.min(chunk.wordCount, ans + 6);
        return chunk.text
          .slice(from, to)
          .map((w, idx) => (from + idx === ans ? `[${w}]` : w))
          .join(' ');
      }
    }
    return '';
  };

  const startSamplePoint = (point: 'start' | 'middle' | 'end') => {
    if (!files.audio || !prepared) return;
    setSamplePoint(point);

    if (!previewUrlRef.current) previewUrlRef.current = URL.createObjectURL(files.audio);
    if (!previewAudioRef.current) {
      const el = document.createElement('audio');
      el.src = previewUrlRef.current;
      previewAudioRef.current = el;
    }

    const audio = previewAudioRef.current;
    const dur = Math.max(10_000, prepared.durationMs);
    const targetMs =
      point === 'start'
        ? Math.min(5000, Math.round(dur * 0.05))
        : point === 'middle'
        ? Math.round(dur * 0.5)
        : Math.max(0, dur - Math.min(20_000, Math.round(dur * 0.1)));

    audio.currentTime = targetMs / 1000;
    void audio.play();
    setSamplePlaying(true);

    const tick = () => {
      if (!previewAudioRef.current || previewAudioRef.current.paused) {
        setSamplePlaying(false);
        return;
      }
      const nowMs = Math.round(previewAudioRef.current.currentTime * 1000) + offsetMs;
      setSamplePreviewText(locateWordsInPrepared(prepared.chunks, nowMs));
      previewRafRef.current = requestAnimationFrame(tick);
    };
    if (previewRafRef.current !== null) cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = requestAnimationFrame(tick);
  };

  const stopSamplePreview = () => {
    if (previewAudioRef.current) previewAudioRef.current.pause();
    if (previewRafRef.current !== null) {
      cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = null;
    }
    setSamplePlaying(false);
  };

  const handleFinishSingleImport = async () => {
    if (!files.audio || !prepared) return;
    stopSamplePreview();

    setStep('processing');
    setStatusLabel('Copying single-file audiobook to local OPFS storage...');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const audioKey = `${prepared.bookId}-audio-${files.audio.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      await saveFileToStorage(audioKey, files.audio, (prog) => setCopyProgress(prog), controller.signal);

      const finalTitle = title.trim() || deriveTitleFromFilename(files.audio.name);
      const finalAuthor = author.trim();

      let coverKey: string | undefined;
      let coverGradient: [string, string] | undefined;
      let coverSeed: number | undefined;

      if (files.cover) {
        setStatusLabel('Saving cover artwork...');
        coverKey = `${prepared.bookId}-cover`;
        await saveFileToStorage(coverKey, files.cover, undefined, controller.signal);
        coverGradient = await extractCoverGradient(files.cover);
        const savedCover = await saveBookCoverFromBlob(prepared.bookId, files.cover, 'folder');
        coverSeed = savedCover.seedColor;
      } else {
        const gen = await saveGeneratedBookCover(prepared.bookId, finalTitle, finalAuthor);
        coverSeed = gen.seedColor;
      }

      setStatusLabel('Indexing chapter chunks in local database...');
      const book: Book = {
        id: prepared.bookId,
        kind: 'single',
        sourceType: 'local-copy',
        title: finalTitle,
        author: finalAuthor,
        duration: prepared.durationMs,
        audioName: files.audio.name,
        audioSize: files.audio.size,
        audioKey,
        coverKey,
        coverSeed,
        offsetMs,
        driftSlope: 1,
        audioCodec: prepared.audioCodec,
        sampleRate: prepared.sampleRate,
        sourceLabel: 'Device',
        isEstimatedTiming: prepared.report.isEstimated,
        coverGradient,
        totalWords: prepared.totalWords,
        totalCues: prepared.totalCues,
        totalChapters: prepared.chapters.length,
        volumeGroup: volumeGroup.trim() || undefined,
        addedAt: Date.now(),
      };

      await db.transaction('rw', [db.books, db.chapters, db.chunks, db.progress], async () => {
        await db.books.put(book);
        await db.chapters.put({ bookId: book.id, chapters: prepared.chapters });
        await db.chunks.bulkPut(prepared.chunks);
        await db.progress.put({
          bookId: book.id,
          positionMs: 0,
          rate: 1.0,
          updatedAt: Date.now(),
          completedChapters: [],
        });
      });

      await refreshLibrary();
      showToast(`Imported "${book.title}"`);
      onClose();
      await openBook(book.id, false);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setErrorMsg('Import cancelled.');
        setStep('report');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Storage write failed.');
        setStep('report');
      }
    } finally {
      abortRef.current = null;
    }
  };

  const isBusy = scanning || committingScan || (mode === 'single' && step === 'processing');

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 p-0 sm:p-4"
      onClick={() => {
        if (!isBusy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="Add audiobooks"
        className="w-full sm:max-w-2xl max-h-[92vh] flex flex-col rounded-t-[28px] sm:rounded-[24px] overflow-hidden"
        style={{
          backgroundColor: 'var(--md-surface-container)',
          color: 'var(--md-on-surface)',
          border: '1px solid var(--border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-6 py-4 border-b shrink-0"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            <h2
              className="text-lg font-semibold"
              style={{ fontFamily: 'var(--font-lyrics)' }}
            >
              {scanResult ? 'Review scanned books' : 'Add audiobooks'}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {scanResult
                ? 'Confirm grouped books before adding them to your library'
                : 'Scan a device folder, connect Google Drive, or import a single file'}
            </p>
          </div>
          {!isBusy && (
            <button
              type="button"
              aria-label="Close dialog"
              onClick={onClose}
              className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-2xl cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Mode Selector Tabs (hidden during ScanReview or active copy) */}
        {!scanResult && !scanning && step === 'select' && (
          <div className="px-6 pt-4 shrink-0">
            <div
              className="grid grid-cols-3 gap-1.5 p-1 rounded-2xl"
              style={{ backgroundColor: 'var(--md-surface-container-low)' }}
            >
              {(
                [
                  { id: 'folder', label: 'Device folder', icon: FolderOpen },
                  { id: 'drive', label: 'Google Drive', icon: Cloud },
                  { id: 'single', label: 'Single file', icon: FileAudio },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = mode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setMode(tab.id);
                      setErrorMsg(null);
                    }}
                    className="min-h-[44px] px-2 rounded-xl inline-flex items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--md-secondary-container)' : 'transparent',
                      color: active ? 'var(--md-on-secondary-container)' : 'var(--text-muted)',
                    }}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto folio-scroll p-6 space-y-5">
          {errorMsg && (
            <div
              className="rounded-2xl p-3.5 text-xs flex items-start gap-2.5"
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.14)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                color: '#fecaca',
              }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* SCAN REVIEW SCREEN */}
          {scanResult ? (
            <ScanReview
              result={scanResult}
              saving={committingScan}
              saveProgressLabel={
                scanProgress?.phase === 'saving'
                  ? `Saving ${scanProgress.scanned} of ${scanProgress.total}...`
                  : undefined
              }
              onCancel={() => {
                setScanResult(null);
                setScanProgress(null);
              }}
              onConfirm={(selected) => void handleConfirmScanReview(selected)}
            />
          ) : scanning ? (
            /* ACTIVE SCANNING PROGRESS */
            <div className="py-10 space-y-5 text-center">
              <div
                className="text-base font-semibold"
                style={{ fontFamily: 'var(--font-lyrics)' }}
              >
                {scanProgress?.phase === 'listing'
                  ? 'Listing audio and lyrics files...'
                  : scanProgress?.phase === 'grouping'
                  ? 'Grouping tracks into books...'
                  : `Reading embedded tags (${scanProgress?.scanned ?? 0} of ${scanProgress?.total ?? 0})`}
              </div>
              {scanProgress && scanProgress.total > 0 && (
                <div className="max-w-sm mx-auto space-y-2">
                  <div
                    className="h-2 rounded-full overflow-hidden"
                    style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
                  >
                    <div
                      className="h-full rounded-full transition-[width] duration-150"
                      style={{
                        width: `${Math.min(100, Math.round((scanProgress.scanned / scanProgress.total) * 100))}%`,
                        backgroundColor: 'var(--md-primary)',
                      }}
                    />
                  </div>
                  <div className="text-xs truncate tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {scanProgress.currentFile || ''}
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={() => scanAbortRef.current?.abort()}
                className="min-h-[44px] px-5 rounded-2xl text-xs font-medium cursor-pointer"
                style={{
                  backgroundColor: 'var(--md-surface-container-high)',
                  color: 'var(--md-on-surface)',
                }}
              >
                Cancel scan
              </button>
            </div>
          ) : mode === 'folder' ? (
            /* MODE 1: DEVICE FOLDER SCAN */
            <div className="space-y-4">
              <div
                className="rounded-3xl p-6 text-center space-y-3"
                style={{
                  backgroundColor: 'var(--md-surface-container-low)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <FolderOpen className="w-9 h-9 mx-auto opacity-80" />
                <div className="space-y-1">
                  <h3 className="text-base font-semibold">Scan an audiobooks folder</h3>
                  <p className="text-xs max-w-md mx-auto leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    Folio reads embedded album, author, and track tags directly from your M4B, M4A, or MP3 files, pairs matching .elrc/.lrc/.srt lyrics, and extracts cover art once per book. Audio files stay in your folder without copying.
                  </p>
                </div>

                <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => void handlePickDeviceFolder()}
                    className="min-h-[48px] px-6 rounded-2xl text-sm font-semibold cursor-pointer inline-flex items-center gap-2"
                    style={{
                      backgroundColor: 'var(--md-primary)',
                      color: 'var(--md-on-primary)',
                    }}
                  >
                    <Folder className="w-4 h-4" />
                    <span>
                      {isDirectoryPickerSupported() ? 'Choose folder' : 'Pick folder files'}
                    </span>
                  </button>
                  {isDirectoryPickerSupported() && (
                    <button
                      type="button"
                      onClick={() => folderFallbackInputRef.current?.click()}
                      className="min-h-[48px] px-4 rounded-2xl text-xs font-medium cursor-pointer"
                      style={{
                        backgroundColor: 'var(--md-surface-container-high)',
                        color: 'var(--md-on-surface)',
                      }}
                    >
                      Multi-file fallback
                    </button>
                  )}
                </div>

                <input
                  ref={folderFallbackInputRef}
                  type="file"
                  multiple
                  {...({ webkitdirectory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                  onChange={(e) => {
                    void handleFallbackFolderFiles(e.target.files);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
              </div>

              <div className="text-xs leading-relaxed space-y-1" style={{ color: 'var(--text-dim)' }}>
                <p>Supports multi-track books with hundreds or thousands of chapters (no .cue or chapters.json needed).</p>
                <p>Re-scanning skips unchanged files automatically using a lightweight tag cache.</p>
              </div>
            </div>
          ) : mode === 'drive' ? (
            /* MODE 2: GOOGLE DRIVE SCAN */
            <div className="space-y-4">
              {!driveAuth.connected ? (
                <div
                  className="rounded-3xl p-6 text-center space-y-4"
                  style={{
                    backgroundColor: 'var(--md-surface-container-low)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <Cloud className="w-9 h-9 mx-auto opacity-80" />
                  {!driveAuth.loading && !driveAuth.configured ? (
                    <div className="space-y-2">
                      <h3 className="text-base font-semibold">
                        Google Drive authentication has not been configured yet.
                      </h3>
                      <p className="text-xs max-w-md mx-auto leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                        Once your Cloudflare Pages deployment, D1 database, and Google OAuth credentials are connected, you can sign in here to scan and stream audiobooks directly from Google Drive. Local device folders and single-file imports are ready to use right now.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="space-y-1">
                        <h3 className="text-base font-semibold">
                          {driveAuth.needsReauth
                            ? 'Reconnect Google Drive'
                            : 'Connect Google Drive (read-only)'}
                        </h3>
                        <p className="text-xs max-w-md mx-auto leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                          {driveAuth.needsReauth
                            ? 'Google Drive authorization expired (Google Testing-mode authorizations expire every 7 days). Reconnect to resume Drive playback — your local library, bookmarks, and playback progress remain intact.'
                            : 'Stream multi-track audiobooks directly from Google Drive to your browser. Folio reads only tiny header ranges during scanning and never routes audio through any proxy server.'}
                        </p>
                      </div>

                      {/* Official Google Sign-In Button */}
                      <div className="pt-1 flex justify-center">
                        <button
                          type="button"
                          disabled={driveConnecting || driveAuth.loading}
                          onClick={() => void handleDriveSignIn()}
                          className="gsi-material-button"
                        >
                          <div className="gsi-material-button-content-wrapper">
                            <div className="gsi-material-button-icon">
                              <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" style={{ display: 'block' }}>
                                <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
                                <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
                                <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
                                <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98-6.19C6.51 42.62 14.62 48 24 48z" />
                              </svg>
                            </div>
                            <span className="gsi-material-button-contents">
                              {driveConnecting
                                ? 'Redirecting...'
                                : driveAuth.needsReauth
                                ? 'Reconnect with Google'
                                : 'Sign in with Google'}
                            </span>
                          </div>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Connected account bar */}
                  <div
                    className="rounded-2xl px-4 py-3 flex items-center justify-between gap-3"
                    style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold truncate">
                        {driveAuth.displayName || 'Google Drive Connected'}
                      </div>
                      <div className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                        {driveAuth.email || 'Read-only access active in memory'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDriveDisconnect()}
                      className="min-h-[40px] px-3 rounded-xl inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer shrink-0"
                      style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Disconnect</span>
                    </button>
                  </div>

                  {/* Paste Drive Folder Link or ID */}
                  <form onSubmit={(e) => void handleScanPastedDriveLink(e)} className="space-y-2">
                    <label className="text-xs font-medium block" style={{ color: 'var(--text-muted)' }}>
                      Paste a Google Drive folder link or folder ID
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={driveLinkInput}
                        onChange={(e) => setDriveLinkInput(e.target.value)}
                        placeholder="https://drive.google.com/drive/folders/..."
                        className="flex-1 min-w-0 h-11 rounded-xl px-3 text-xs border focus:outline-none"
                        style={{
                          backgroundColor: 'var(--md-surface-container-low)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      <button
                        type="submit"
                        disabled={!driveLinkInput.trim()}
                        className="min-h-[44px] px-4 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-40 shrink-0"
                        style={{
                          backgroundColor: 'var(--md-primary)',
                          color: 'var(--md-on-primary)',
                        }}
                      >
                        Scan link
                      </button>
                    </div>
                  </form>

                  {/* Fast scan option for huge Drive folders */}
                  <label
                    className="flex items-center justify-between gap-3 rounded-2xl px-4 py-3 text-xs cursor-pointer"
                    style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                  >
                    <div>
                      <div className="font-medium">Fast scan for large folders (1,000+ tracks)</div>
                      <div style={{ color: 'var(--text-dim)' }}>
                        Reads full tags from the first file per folder and uses filename numbers for the rest
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={driveFastMode}
                      onChange={(e) => setDriveFastMode(e.target.checked)}
                      className="w-5 h-5 accent-current cursor-pointer shrink-0"
                    />
                  </label>

                  {/* Interactive Drive Folder Browser */}
                  <div
                    className="rounded-2xl overflow-hidden"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    {/* Breadcrumbs */}
                    <div
                      className="px-4 py-2.5 border-b flex items-center justify-between gap-2"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <div className="flex items-center gap-1 flex-wrap text-xs min-w-0">
                        {driveBreadcrumbs.map((bc, idx) => (
                          <React.Fragment key={bc.id}>
                            {idx > 0 && <ChevronRight className="w-3.5 h-3.5 opacity-50" />}
                            <button
                              type="button"
                              onClick={() => {
                                const next = driveBreadcrumbs.slice(0, idx + 1);
                                setDriveBreadcrumbs(next);
                                void loadDriveFolderChildren(bc.id);
                              }}
                              className="hover:underline cursor-pointer font-medium truncate max-w-[140px]"
                            >
                              {bc.name}
                            </button>
                          </React.Fragment>
                        ))}
                      </div>
                      {driveBreadcrumbs.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            const cur = driveBreadcrumbs[driveBreadcrumbs.length - 1];
                            void handleStartDriveScan(cur.id, cur.name);
                          }}
                          className="min-h-[36px] px-3 rounded-xl text-xs font-semibold cursor-pointer shrink-0"
                          style={{
                            backgroundColor: 'var(--md-primary)',
                            color: 'var(--md-on-primary)',
                          }}
                        >
                          Scan this folder
                        </button>
                      )}
                    </div>

                    <div className="max-h-56 overflow-y-auto folio-scroll divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                      {driveLoadingFolders ? (
                        <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                          Loading Google Drive folders...
                        </div>
                      ) : driveFolders.length === 0 ? (
                        <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                          No subfolders here. Tap &ldquo;Scan this folder&rdquo; above if your audio files are inside.
                        </div>
                      ) : (
                        driveFolders.map((folder) => (
                          <div
                            key={folder.id}
                            className="px-4 py-2.5 flex items-center justify-between gap-2"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setDriveBreadcrumbs((prev) => [
                                  ...prev,
                                  { id: folder.id, name: folder.name },
                                ]);
                                void loadDriveFolderChildren(folder.id);
                              }}
                              className="flex items-center gap-2.5 min-w-0 flex-1 text-left min-h-[40px] cursor-pointer"
                            >
                              <Folder className="w-4 h-4 shrink-0 opacity-75" />
                              <span className="text-sm truncate">{folder.name}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleStartDriveScan(folder.id, folder.name)}
                              className="min-h-[36px] px-3 rounded-xl text-xs font-medium cursor-pointer shrink-0"
                              style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                            >
                              Scan
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* MODE 3: LEGACY SINGLE-FILE IMPORT (COPIES TO OPFS) */
            <>
              {step === 'select' && (
                <>
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={handleDropSingle}
                    className="rounded-3xl border-2 border-dashed p-6 text-center transition-colors"
                    style={{
                      borderColor: dragOver ? 'var(--md-primary)' : 'var(--border-subtle)',
                      backgroundColor: dragOver ? 'var(--md-surface-container-high)' : 'var(--md-surface-container-low)',
                    }}
                  >
                    <Upload className="w-7 h-7 mx-auto opacity-75 mb-2.5" />
                    <p className="text-sm font-medium">
                      Drop single audio file + optional LRC/SRT, chapters.json, cover &amp; TXT
                    </p>
                    <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                      Copies a standalone book into local offline OPFS storage
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleBrowseSingle()}
                      className="mt-4 min-h-[48px] px-5 rounded-2xl text-sm font-semibold cursor-pointer"
                      style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                    >
                      Choose files
                    </button>
                  </div>

                  <div className="space-y-2 text-xs">
                    {[
                      {
                        icon: FileAudio,
                        label: 'Audio (M4B / M4A / MP3 / WAV)',
                        file: files.audio,
                        required: true,
                        clear: () => setFiles((f) => ({ ...f, audio: undefined })),
                      },
                      {
                        icon: FileText,
                        label: 'Transcript — Enhanced LRC (preferred)',
                        file: files.lrc,
                        required: false,
                        clear: () => setFiles((f) => ({ ...f, lrc: undefined })),
                      },
                      {
                        icon: FileText,
                        label: 'Transcript fallback — SRT',
                        file: files.srt,
                        required: false,
                        clear: () => setFiles((f) => ({ ...f, srt: undefined })),
                      },
                      {
                        icon: FileJson,
                        label: 'Chapters (chapters.json)',
                        file: files.chapters,
                        required: false,
                        clear: () => setFiles((f) => ({ ...f, chapters: undefined })),
                      },
                      {
                        icon: ImageIcon,
                        label: 'Cover image (optional)',
                        file: files.cover,
                        required: false,
                        clear: () => setFiles((f) => ({ ...f, cover: undefined })),
                      },
                    ].map((slot) => {
                      const Icon = slot.icon;
                      return (
                        <div
                          key={slot.label}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl"
                          style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <Icon className="w-4 h-4 shrink-0 opacity-75" />
                            <div className="min-w-0">
                              <div className="font-medium truncate">
                                {slot.file ? slot.file.name : slot.label}
                              </div>
                              {slot.file && (
                                <div className="tabular-nums" style={{ color: 'var(--text-dim)' }}>
                                  {formatBytes(slot.file.size)}
                                </div>
                              )}
                            </div>
                          </div>
                          {slot.file ? (
                            <button
                              type="button"
                              onClick={slot.clear}
                              className="text-xs underline shrink-0 cursor-pointer"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              Remove
                            </button>
                          ) : (
                            <span style={{ color: 'var(--text-dim)' }}>
                              {slot.required ? 'Required' : 'Optional'}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <label className="text-xs space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>Title</span>
                      <input
                        type="text"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder="Book title"
                        className="w-full h-11 rounded-xl px-3 border text-sm"
                        style={{
                          backgroundColor: 'var(--md-surface-container-low)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                    <label className="text-xs space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>Author (optional)</span>
                      <input
                        type="text"
                        value={author}
                        onChange={(e) => setAuthor(e.target.value)}
                        placeholder="Author name"
                        className="w-full h-11 rounded-xl px-3 border text-sm"
                        style={{
                          backgroundColor: 'var(--md-surface-container-low)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                  </div>

                  <label className="block text-xs space-y-1">
                    <span style={{ color: 'var(--text-muted)' }}>Series / volume queue group (optional)</span>
                    <input
                      type="text"
                      value={volumeGroup}
                      onChange={(e) => setVolumeGroup(e.target.value)}
                      placeholder="e.g. Shadow Slave"
                      className="w-full h-11 rounded-xl px-3 border text-sm"
                      style={{
                        backgroundColor: 'var(--md-surface-container-low)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </label>
                </>
              )}

              {step === 'processing' && (
                <div className="py-10 space-y-5 text-center">
                  <div className="text-sm font-medium">{statusLabel}</div>
                  {copyProgress && (
                    <div className="space-y-2 max-w-sm mx-auto">
                      <div
                        className="h-2 rounded-full overflow-hidden"
                        style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
                      >
                        <div
                          className="h-full rounded-full transition-[width] duration-150"
                          style={{
                            width: `${copyProgress.percent}%`,
                            backgroundColor: 'var(--md-primary)',
                          }}
                        />
                      </div>
                      <div className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        {formatBytes(copyProgress.bytesWritten)} / {formatBytes(copyProgress.totalBytes)} (
                        {copyProgress.percent}%)
                      </div>
                      <button
                        type="button"
                        onClick={() => abortRef.current?.abort()}
                        className="mt-2 min-h-[44px] px-4 rounded-xl text-xs font-medium cursor-pointer"
                        style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                      >
                        Cancel copy
                      </button>
                    </div>
                  )}
                </div>
              )}

              {step === 'report' && prepared && (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
                    {[
                      { label: 'Duration', val: formatHumanDuration(prepared.report.durationMs) },
                      { label: 'Words', val: prepared.report.wordCount.toLocaleString() },
                      { label: 'Chapters', val: String(prepared.report.chapterCount) },
                      { label: 'Cues', val: prepared.report.cueCount.toLocaleString() },
                      { label: 'First timestamp', val: formatTimecode(prepared.report.firstTimestampMs, true) },
                      { label: 'Last timestamp', val: formatTimecode(prepared.report.lastTimestampMs, true) },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="rounded-2xl p-3"
                        style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                      >
                        <div style={{ color: 'var(--text-muted)' }}>{stat.label}</div>
                        <div className="text-sm font-semibold tabular-nums mt-0.5">{stat.val}</div>
                      </div>
                    ))}
                  </div>

                  {prepared.report.warnings.length === 0 ? (
                    <div
                      className="rounded-2xl p-3.5 text-xs flex items-center gap-2"
                      style={{
                        backgroundColor: 'var(--md-primary-container)',
                        color: 'var(--md-on-primary-container)',
                      }}
                    >
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>All timing checks passed — zero overlaps or backwards timestamps.</span>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {prepared.report.warnings.map((w, i) => (
                        <div
                          key={`${w.code}-${i}`}
                          className="rounded-2xl p-3 text-xs flex items-start gap-2.5"
                          style={{
                            backgroundColor: 'var(--md-surface-container-low)',
                            border: '1px solid var(--border-subtle)',
                          }}
                        >
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 opacity-80" />
                          <span>{w.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {step === 'sync-check' && prepared && (
                <div className="space-y-5">
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    Listen to three sample points (start, middle, end) and nudge the offset if highlights lead or trail the narrator.
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    {(['start', 'middle', 'end'] as const).map((pt) => {
                      const active = samplePoint === pt && samplePlaying;
                      return (
                        <button
                          key={pt}
                          type="button"
                          onClick={() => (active ? stopSamplePreview() : startSamplePoint(pt))}
                          className="min-h-[48px] px-3 rounded-2xl inline-flex items-center justify-center gap-2 text-xs font-semibold capitalize cursor-pointer"
                          style={{
                            backgroundColor: active
                              ? 'var(--md-primary)'
                              : 'var(--md-surface-container-high)',
                            color: active ? 'var(--md-on-primary)' : 'var(--md-on-surface)',
                          }}
                        >
                          {active ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                          <span>{pt}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div
                    className="rounded-2xl p-4 min-h-[76px] flex items-center justify-center text-center text-base leading-relaxed"
                    style={{
                      backgroundColor: 'var(--md-surface-container-low)',
                      fontFamily: 'var(--font-lyrics)',
                    }}
                  >
                    {samplePreviewText || 'Tap Start, Middle, or End to check word timing'}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setOffsetMs((v) => v - 50)}
                      className="min-h-[44px] px-3.5 rounded-xl inline-flex items-center gap-1 text-xs font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                    >
                      <Minus className="w-3.5 h-3.5" /> 50 ms
                    </button>
                    <div className="text-sm font-semibold tabular-nums">
                      Offset: {offsetMs >= 0 ? '+' : ''}
                      {offsetMs} ms
                    </div>
                    <button
                      type="button"
                      onClick={() => setOffsetMs((v) => v + 50)}
                      className="min-h-[44px] px-3.5 rounded-xl inline-flex items-center gap-1 text-xs font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                    >
                      <Plus className="w-3.5 h-3.5" /> 50 ms
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer for Single-File mode */}
        {mode === 'single' && !scanResult && !scanning && step !== 'processing' && (
          <div
            className="px-6 py-4 border-t flex items-center justify-between gap-3 shrink-0"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {step === 'select' && (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[48px] px-4 rounded-2xl text-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!files.audio}
                  onClick={() => void handleValidateAndParseSingle()}
                  className="min-h-[48px] px-6 rounded-2xl text-sm font-semibold disabled:opacity-40 cursor-pointer"
                  style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                >
                  Validate &amp; parse
                </button>
              </>
            )}

            {step === 'report' && (
              <>
                <button
                  type="button"
                  onClick={() => setStep('select')}
                  className="min-h-[48px] px-4 rounded-2xl text-sm cursor-pointer"
                >
                  Back
                </button>
                <div className="flex items-center gap-2">
                  {prepared && prepared.totalWords > 0 && (
                    <button
                      type="button"
                      onClick={() => setStep('sync-check')}
                      className="min-h-[48px] px-4 rounded-2xl text-sm font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--md-surface-container-high)' }}
                    >
                      Sync check
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleFinishSingleImport()}
                    className="min-h-[48px] px-6 rounded-2xl text-sm font-semibold cursor-pointer"
                    style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                  >
                    Import to library
                  </button>
                </div>
              </>
            )}

            {step === 'sync-check' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    stopSamplePreview();
                    setStep('report');
                  }}
                  className="min-h-[48px] px-4 rounded-2xl text-sm cursor-pointer"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => void handleFinishSingleImport()}
                  className="min-h-[48px] px-6 rounded-2xl text-sm font-semibold cursor-pointer"
                  style={{ backgroundColor: 'var(--md-primary)', color: 'var(--md-on-primary)' }}
                >
                  Save &amp; start reading
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
