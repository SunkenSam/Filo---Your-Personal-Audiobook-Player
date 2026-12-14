import { db } from './db';
import { getStoredFileUrl } from './opfs';
import {
  computeMaterialPalette,
  extractSeedColorFromImage,
  seedColorFromTitle,
} from '../theme/dynamicColor';
import type { Book, CoverRecord } from '../types/models';

const thumbUrlCache = new Map<string, string>();
const fullUrlCache = new Map<string, string>();

async function resizeImageBlob(
  sourceBlob: Blob,
  maxSide: number,
  quality: number
): Promise<Blob> {
  const url = URL.createObjectURL(sourceBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });

    const srcW = img.naturalWidth || maxSide;
    const srcH = img.naturalHeight || maxSide;
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return sourceBlob;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, dstW, dstH);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(
        (b) => {
          if (b && b.size > 0) {
            resolve(b);
          } else {
            canvas.toBlob((jpg) => resolve(jpg), 'image/jpeg', quality);
          }
        },
        'image/webp',
        quality
      );
    });
    return blob ?? sourceBlob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Render a clean editorial typographic cover tile when a book has no embedded or folder cover (Plan §5).
 */
export async function generateCoverTileBlob(
  title: string,
  author: string,
  seedArgb: number,
  size: number
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new Blob([], { type: 'image/webp' });

  const palette = computeMaterialPalette(seedArgb, true, 'standard');

  // Tonal flat editorial background with subtle geometric accent band (no loud gradients)
  ctx.fillStyle = palette.primaryContainer;
  ctx.fillRect(0, 0, size, size);

  ctx.fillStyle = palette.surfaceContainerHigh;
  ctx.fillRect(0, size * 0.72, size, size * 0.28);

  // Subtle decorative spine line
  ctx.fillStyle = palette.primary;
  ctx.fillRect(Math.round(size * 0.08), Math.round(size * 0.1), Math.round(size * 0.14), Math.max(4, Math.round(size * 0.012)));

  // Book title wrapped cleanly in serif
  const padX = Math.round(size * 0.08);
  const maxWidth = size - padX * 2;
  const titleSize = Math.round(size * 0.092);
  ctx.fillStyle = palette.onPrimaryContainer;
  ctx.font = `700 ${titleSize}px "Literata", Georgia, serif`;
  ctx.textBaseline = 'top';

  const words = (title || 'Untitled').split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    const test = current ? `${current} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = w;
    } else {
      current = test;
    }
    if (lines.length >= 4) break;
  }
  if (current && lines.length < 4) lines.push(current);

  let y = Math.round(size * 0.17);
  for (const line of lines) {
    ctx.fillText(line, padX, y, maxWidth);
    y += Math.round(titleSize * 1.24);
  }

  // Author footer
  if (author && author.trim() && author.toLowerCase() !== 'unknown author') {
    const authorSize = Math.round(size * 0.048);
    ctx.fillStyle = palette.onSurfaceVariant;
    ctx.font = `500 ${authorSize}px "Inter", system-ui, sans-serif`;
    ctx.fillText(author.trim(), padX, Math.round(size * 0.81), maxWidth);
  }

  return await new Promise<Blob>((resolve) => {
    canvas.toBlob(
      (b) => {
        if (b && b.size > 0) resolve(b);
        else canvas.toBlob((jpg) => resolve(jpg ?? new Blob([])), 'image/jpeg', 0.86);
      },
      'image/webp',
      0.85
    );
  });
}

/**
 * Resize and save a cover image into `db.covers` as 512px WebP (thumb) and 1024px WebP (player),
 * extract its Material seed color, and update the book's `coverSeed`. Never keeps raw 2048px originals.
 */
export async function saveBookCoverFromBlob(
  bookId: string,
  sourceBlob: Blob,
  sourceKind: CoverRecord['sourceKind']
): Promise<{ seedColor: number; thumbUrl: string; fullUrl: string }> {
  const [thumb512, full1024, seedColor] = await Promise.all([
    resizeImageBlob(sourceBlob, 512, 0.8),
    resizeImageBlob(sourceBlob, 1024, 0.82),
    extractSeedColorFromImage(sourceBlob),
  ]);

  const record: CoverRecord = {
    bookId,
    thumb512,
    full1024,
    seedColor,
    sourceKind,
    updatedAt: Date.now(),
  };

  await db.covers.put(record);
  await db.books.update(bookId, { coverSeed: seedColor }).catch(() => {});

  // Replace cached URLs safely
  revokeBookCoverUrls(bookId);
  const thumbUrl = URL.createObjectURL(thumb512);
  const fullUrl = URL.createObjectURL(full1024);
  thumbUrlCache.set(bookId, thumbUrl);
  fullUrlCache.set(bookId, fullUrl);

  return { seedColor, thumbUrl, fullUrl };
}

/**
 * Generate and store a deterministic editorial cover tile when no embedded or folder art exists.
 */
export async function saveGeneratedBookCover(
  bookId: string,
  title: string,
  author: string
): Promise<{ seedColor: number; thumbUrl: string; fullUrl: string }> {
  const seedColor = seedColorFromTitle(title);
  const [thumb512, full1024] = await Promise.all([
    generateCoverTileBlob(title, author, seedColor, 512),
    generateCoverTileBlob(title, author, seedColor, 1024),
  ]);

  const record: CoverRecord = {
    bookId,
    thumb512,
    full1024,
    seedColor,
    sourceKind: 'generated',
    updatedAt: Date.now(),
  };
  await db.covers.put(record);
  await db.books.update(bookId, { coverSeed: seedColor }).catch(() => {});

  revokeBookCoverUrls(bookId);
  const thumbUrl = URL.createObjectURL(thumb512);
  const fullUrl = URL.createObjectURL(full1024);
  thumbUrlCache.set(bookId, thumbUrl);
  fullUrlCache.set(bookId, fullUrl);

  return { seedColor, thumbUrl, fullUrl };
}

export async function getBookCoverThumbUrl(book: Book): Promise<string | null> {
  const cached = thumbUrlCache.get(book.id);
  if (cached) return cached;

  const rec = await db.covers.get(book.id);
  if (rec?.thumb512) {
    const url = URL.createObjectURL(rec.thumb512);
    thumbUrlCache.set(book.id, url);
    return url;
  }

  // Fallback to legacy v1 OPFS coverKey
  if (book.coverKey) {
    const legacy = await getStoredFileUrl(book.coverKey);
    if (legacy) {
      thumbUrlCache.set(book.id, legacy);
      return legacy;
    }
  }
  return null;
}

export async function getBookCoverFullUrl(book: Book): Promise<string | null> {
  const cached = fullUrlCache.get(book.id);
  if (cached) return cached;

  const rec = await db.covers.get(book.id);
  if (rec?.full1024) {
    const url = URL.createObjectURL(rec.full1024);
    fullUrlCache.set(book.id, url);
    return url;
  }

  return getBookCoverThumbUrl(book);
}

export function revokeBookCoverUrls(bookId: string): void {
  const t = thumbUrlCache.get(bookId);
  if (t) {
    URL.revokeObjectURL(t);
    thumbUrlCache.delete(bookId);
  }
  const f = fullUrlCache.get(bookId);
  if (f) {
    URL.revokeObjectURL(f);
    fullUrlCache.delete(bookId);
  }
}
