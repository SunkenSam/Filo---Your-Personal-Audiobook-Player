/**
 * File & Directory picking helpers using File System Access API (Chrome Android 132+)
 * with clean fallbacks (Plan §6).
 */
interface PickerWindow extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    excludeAcceptAllOption?: boolean;
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }) => Promise<FileSystemFileHandle[]>;
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
    startIn?: string;
  }) => Promise<FileSystemDirectoryHandle>;
}

export function isDirectoryPickerSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as PickerWindow).showDirectoryPicker === 'function'
  );
}

/**
 * Pick a device folder with read-only permission (Plan §6).
 * Returns null if cancelled; throws if unsupported or blocked (e.g. cross-origin iframe).
 */
export async function pickDirectory(): Promise<FileSystemDirectoryHandle | null> {
  const win = window as PickerWindow;
  if (typeof win.showDirectoryPicker !== 'function') {
    throw new Error('Folder picker is not available in this browser context.');
  }
  try {
    return await win.showDirectoryPicker({ mode: 'read' });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return null;
    throw err;
  }
}

export async function pickFiles(options?: {
  multiple?: boolean;
  accept?: string;
  webkitdirectory?: boolean;
}): Promise<File[]> {
  const multiple = options?.multiple ?? true;
  const win = window as PickerWindow;

  if (!options?.webkitdirectory && typeof win.showOpenFilePicker === 'function') {
    try {
      const handles = await win.showOpenFilePicker({
        multiple,
        excludeAcceptAllOption: false,
      });
      const files: File[] = [];
      for (const h of handles) {
        files.push(await h.getFile());
      }
      return files;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return [];
      // Fall through to standard file input on security/iframe errors
    }
  }

  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    if (options?.accept) {
      input.accept = options.accept;
    }
    if (options?.webkitdirectory) {
      (input as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true;
    }
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener('change', () => {
      const files = input.files ? Array.from(input.files) : [];
      cleanup();
      resolve(files);
    });

    input.addEventListener('cancel', () => {
      cleanup();
      resolve([]);
    });

    input.click();
  });
}

/**
 * Probe exact audio duration via temporary <audio> + ObjectURL without loading file into RAM.
 */
export function probeAudioDurationMs(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    audio.preload = 'metadata';

    const finish = (ms: number) => {
      audio.src = '';
      URL.revokeObjectURL(url);
      resolve(ms);
    };

    const timer = window.setTimeout(() => finish(0), 10000);

    audio.onloadedmetadata = () => {
      window.clearTimeout(timer);
      const dur = Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : 0;
      finish(dur);
    };

    audio.onerror = () => {
      window.clearTimeout(timer);
      finish(0);
    };

    audio.src = url;
  });
}
