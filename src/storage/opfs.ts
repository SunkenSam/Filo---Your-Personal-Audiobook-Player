import { db } from './db';

const OPFS_DIR = 'folio-media';

export interface CopyProgress {
  bytesWritten: number;
  totalBytes: number;
  percent: number;
}

export interface StorageEstimateInfo {
  usage: number;
  quota: number;
  persisted: boolean;
}

let activeObjectUrls = new Map<string, string>();

export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'storage' in navigator &&
    typeof navigator.storage.getDirectory === 'function'
  );
}

async function getMediaDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIR, { create: true });
}

/**
 * Copy a potentially multi-GB audio file into OPFS in 4 MB chunks
 * without ever calling file.arrayBuffer() on the whole file (PDF p.9).
 * Falls back cleanly to IndexedDB Blob storage if OPFS is restricted.
 */
export async function saveFileToStorage(
  key: string,
  file: Blob,
  onProgress?: (p: CopyProgress) => void,
  signal?: AbortSignal
): Promise<{ storage: 'opfs' | 'idb'; size: number }> {
  const totalBytes = file.size;

  if (isOpfsSupported()) {
    try {
      const dir = await getMediaDir();
      const handle = await dir.getFileHandle(key, { create: true });
      const writable = await handle.createWritable();

      const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks
      let offset = 0;

      try {
        while (offset < totalBytes) {
          if (signal?.aborted) {
            await writable.abort();
            await dir.removeEntry(key).catch(() => {});
            throw new DOMException('Import cancelled', 'AbortError');
          }
          const end = Math.min(offset + CHUNK_SIZE, totalBytes);
          const slice = file.slice(offset, end);
          const chunkBuf = await slice.arrayBuffer();
          await writable.write(chunkBuf);
          offset = end;
          onProgress?.({
            bytesWritten: offset,
            totalBytes,
            percent: totalBytes > 0 ? Math.round((offset / totalBytes) * 100) : 100,
          });
        }
        await writable.close();
      } catch (err) {
        try {
          await writable.abort();
        } catch {
          // ignore
        }
        throw err;
      }

      // Size verification at end (PDF p.9)
      const savedFile = await handle.getFile();
      if (savedFile.size !== totalBytes) {
        await dir.removeEntry(key).catch(() => {});
        throw new Error(
          `OPFS size mismatch: expected ${totalBytes} bytes, wrote ${savedFile.size} bytes`
        );
      }

      return { storage: 'opfs', size: savedFile.size };
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // Fallback to IndexedDB blob if OPFS write is blocked in iframe sandbox
    }
  }

  if (signal?.aborted) {
    throw new DOMException('Import cancelled', 'AbortError');
  }
  await db.blobs.put({
    key,
    blob: file,
    size: file.size,
    mimeType: file.type || 'application/octet-stream',
    createdAt: Date.now(),
  });
  onProgress?.({ bytesWritten: totalBytes, totalBytes, percent: 100 });
  return { storage: 'idb', size: file.size };
}

export async function getStoredFile(key: string): Promise<File | Blob | null> {
  if (isOpfsSupported()) {
    try {
      const dir = await getMediaDir();
      const handle = await dir.getFileHandle(key);
      return await handle.getFile();
    } catch {
      // Try IDB fallback
    }
  }
  const rec = await db.blobs.get(key);
  return rec ? rec.blob : null;
}

export async function getStoredFileUrl(key: string): Promise<string | null> {
  const existing = activeObjectUrls.get(key);
  if (existing) return existing;

  const file = await getStoredFile(key);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  activeObjectUrls.set(key, url);
  return url;
}

export function revokeStoredFileUrl(key: string): void {
  const url = activeObjectUrls.get(key);
  if (url) {
    URL.revokeObjectURL(url);
    activeObjectUrls.delete(key);
  }
}

export function revokeAllObjectUrls(): void {
  for (const url of activeObjectUrls.values()) {
    URL.revokeObjectURL(url);
  }
  activeObjectUrls.clear();
}

export async function deleteStoredFile(key: string): Promise<void> {
  revokeStoredFileUrl(key);
  if (isOpfsSupported()) {
    try {
      const dir = await getMediaDir();
      await dir.removeEntry(key);
    } catch {
      // ignore if absent
    }
  }
  await db.blobs.delete(key).catch(() => {});
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    try {
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
}

export async function getStorageEstimate(): Promise<StorageEstimateInfo> {
  let usage = 0;
  let quota = 0;
  let persisted = false;
  if (typeof navigator !== 'undefined' && navigator.storage) {
    try {
      const est = await navigator.storage.estimate();
      usage = est.usage ?? 0;
      quota = est.quota ?? 0;
    } catch {
      // ignore
    }
    try {
      if (navigator.storage.persisted) {
        persisted = await navigator.storage.persisted();
      }
    } catch {
      // ignore
    }
  }
  return { usage, quota, persisted };
}
