import React, { useMemo } from 'react';
import { CheckCircle2, Cloud, Heart, Play, Smartphone, Trash2 } from 'lucide-react';
import { isBookFinished } from '../store/useAppStore';
import { formatHumanDuration } from '../utils/format';
import type { Book, Progress } from '../types/models';

interface BookGridProps {
  books: Book[];
  progressMap: Record<string, Progress>;
  coverUrls: Record<string, string>;
  activeBookId: string | null;
  viewMode: 'grid' | 'list';
  onOpenDetail: (bookId: string) => void;
  onQuickPlay: (bookId: string) => void;
  onToggleFavorite: (bookId: string) => void;
  onRemove: (bookId: string) => void;
}

function isKnownAuthor(author?: string): boolean {
  if (!author) return false;
  const trimmed = author.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'unknown author';
}

/**
 * Material 3 Book Grid & List (Plan §7):
 * - Real 512px covers with crisp rounded corners (no shadows or tiny cluttered progress rings).
 * - 4px tonal progress bar beneath cover; Finished indicator only when finished.
 * - Hides author line when unknown; disambiguates duplicate titles automatically.
 */
export const BookGrid: React.FC<BookGridProps> = ({
  books,
  progressMap,
  coverUrls,
  activeBookId,
  viewMode,
  onOpenDetail,
  onQuickPlay,
  onToggleFavorite,
  onRemove,
}) => {
  // Detect duplicate titles so we can show a subtle disambiguator (author/year/filename)
  const duplicateTitleSet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of books) {
      const k = b.title.trim().toLowerCase();
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [k, c] of counts.entries()) {
      if (c > 1) dups.add(k);
    }
    return dups;
  }, [books]);

  if (books.length === 0) {
    return (
      <div
        className="rounded-3xl p-10 text-center"
        style={{
          backgroundColor: 'var(--md-surface-container)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <p className="text-base font-medium">No audiobooks match this filter</p>
        <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
          Scan a device folder, connect Google Drive, or import a single audiobook file.
        </p>
      </div>
    );
  }

  if (viewMode === 'list') {
    return (
      <div className="space-y-2">
        {books.map((book) => {
          const prog = progressMap[book.id];
          const posMs = prog?.positionMs ?? 0;
          const rate = prog?.rate ?? 1;
          const finished = isBookFinished(book, prog);
          const pct = book.duration > 0 ? Math.min(100, (posMs / book.duration) * 100) : 0;
          const remainingMs = Math.max(0, book.duration - posMs) / Math.max(0.25, rate);
          const coverUrl = coverUrls[book.id];
          const isActive = book.id === activeBookId;
          const hasAuthor = isKnownAuthor(book.author);
          const isDup = duplicateTitleSet.has(book.title.trim().toLowerCase());
          const trackLabel = book.trackTotal && book.trackTotal > book.totalChapters
            ? `${book.totalChapters}/${book.trackTotal} tracks`
            : `${book.totalChapters} ch`;

          return (
            <article
              key={book.id}
              className="rounded-2xl p-3 flex items-center gap-3.5 transition-colors"
              style={{
                backgroundColor: isActive
                  ? 'var(--md-surface-container-high)'
                  : 'var(--md-surface-container)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <button
                type="button"
                onClick={() => onOpenDetail(book.id)}
                className="w-16 h-16 rounded-xl overflow-hidden shrink-0 cursor-pointer"
                style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
              >
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt={book.title}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center p-1.5 text-center text-[11px] font-semibold">
                    {book.title}
                  </div>
                )}
              </button>

              <button
                type="button"
                onClick={() => onOpenDetail(book.id)}
                className="min-w-0 flex-1 text-left space-y-1 cursor-pointer"
              >
                <div
                  className="text-base font-semibold leading-snug truncate"
                  style={{ fontFamily: 'var(--font-lyrics)' }}
                >
                  {book.title}
                </div>
                {hasAuthor && (
                  <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                    {book.author}
                  </div>
                )}
                {isDup && (
                  <div className="text-[11px] truncate" style={{ color: 'var(--text-dim)' }}>
                    {book.year || book.sourceLabel || book.audioName}
                  </div>
                )}
                <div
                  className="text-xs tabular-nums flex flex-wrap items-center gap-x-2 gap-y-0.5"
                  style={{ color: 'var(--text-dim)' }}
                >
                  {finished ? (
                    <span className="inline-flex items-center gap-1" style={{ color: 'var(--md-primary)' }}>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Finished</span>
                    </span>
                  ) : (
                    <span>{formatHumanDuration(remainingMs)} left</span>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{trackLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1">
                    {book.sourceType === 'google-drive' ? (
                      <Cloud className="w-3 h-3" />
                    ) : (
                      <Smartphone className="w-3 h-3" />
                    )}
                    <span>{book.sourceType === 'google-drive' ? 'Drive' : 'Device'}</span>
                  </span>
                </div>
                <div
                  className="h-1 w-full max-w-xs rounded-full overflow-hidden mt-1"
                  style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
                >
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${pct}%`, backgroundColor: 'var(--md-primary)' }}
                  />
                </div>
              </button>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  aria-label={`Play ${book.title}`}
                  onClick={() => onQuickPlay(book.id)}
                  className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center cursor-pointer"
                  style={{
                    backgroundColor: 'var(--md-primary-container)',
                    color: 'var(--md-on-primary-container)',
                  }}
                >
                  <Play className="w-4 h-4 fill-current ml-0.5" />
                </button>
                <button
                  type="button"
                  aria-label={book.isFavorite ? 'Remove favorite' : 'Favorite'}
                  onClick={() => onToggleFavorite(book.id)}
                  className="min-h-[44px] min-w-[44px] hidden sm:flex items-center justify-center rounded-xl cursor-pointer"
                >
                  <Heart className={`w-4 h-4 ${book.isFavorite ? 'fill-current' : ''}`} />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${book.title}`}
                  onClick={() => onRemove(book.id)}
                  className="min-h-[44px] min-w-[44px] hidden sm:flex items-center justify-center rounded-xl cursor-pointer opacity-70 hover:opacity-100"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </article>
          );
        })}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-5">
      {books.map((book) => {
        const prog = progressMap[book.id];
        const posMs = prog?.positionMs ?? 0;
        const rate = prog?.rate ?? 1;
        const finished = isBookFinished(book, prog);
        const pct = book.duration > 0 ? Math.min(100, (posMs / book.duration) * 100) : 0;
        const remainingMs = Math.max(0, book.duration - posMs) / Math.max(0.25, rate);
        const coverUrl = coverUrls[book.id];
        const isActive = book.id === activeBookId;
        const hasAuthor = isKnownAuthor(book.author);
        const isDup = duplicateTitleSet.has(book.title.trim().toLowerCase());
        const trackLabel = book.trackTotal && book.trackTotal > book.totalChapters
          ? `${book.totalChapters}/${book.trackTotal} tracks`
          : `${book.totalChapters} ch`;

        return (
          <article key={book.id} className="group flex flex-col">
            <div
              className="relative aspect-square rounded-[20px] overflow-hidden"
              style={{ backgroundColor: 'var(--md-surface-container-high)' }}
            >
              <button
                type="button"
                onClick={() => onOpenDetail(book.id)}
                className="w-full h-full block text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-white"
              >
                {coverUrl ? (
                  <img
                    src={coverUrl}
                    alt={book.title}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                ) : (
                  <div className="w-full h-full flex flex-col justify-between p-4">
                    <div className="text-xs opacity-65 truncate">
                      {hasAuthor ? book.author : ''}
                    </div>
                    <div
                      className="text-lg font-semibold leading-snug line-clamp-3"
                      style={{ fontFamily: 'var(--font-lyrics)' }}
                    >
                      {book.title}
                    </div>
                  </div>
                )}
              </button>

              {/* Finished indicator ONLY when finished (Plan §7) */}
              {finished && (
                <div
                  className="pointer-events-none absolute top-2.5 left-2.5 px-2.5 py-1 rounded-xl text-[11px] font-semibold inline-flex items-center gap-1"
                  style={{
                    backgroundColor: 'var(--md-primary-container)',
                    color: 'var(--md-on-primary-container)',
                  }}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Finished</span>
                </div>
              )}

              {/* Hover/touch quick actions */}
              <div className="absolute top-2 right-2 flex items-center gap-1 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <button
                  type="button"
                  aria-label={book.isFavorite ? 'Remove favorite' : 'Favorite'}
                  onClick={() => onToggleFavorite(book.id)}
                  className="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer"
                  style={{
                    backgroundColor: 'var(--md-surface-container-high)',
                    color: 'var(--md-on-surface)',
                  }}
                >
                  <Heart className={`w-4 h-4 ${book.isFavorite ? 'fill-current' : ''}`} />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${book.title}`}
                  onClick={() => onRemove(book.id)}
                  className="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer"
                  style={{
                    backgroundColor: 'var(--md-surface-container-high)',
                    color: 'var(--md-on-surface)',
                  }}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Clean 4px progress bar right beneath cover (replaces tiny ring clutter, Plan §7) */}
            <div
              className="mt-2 h-[4px] w-full rounded-full overflow-hidden"
              style={{ backgroundColor: 'var(--md-surface-container-highest)' }}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${pct}%`,
                  backgroundColor: 'var(--md-primary)',
                }}
              />
            </div>

            {/* Clean unboxed editorial metadata below cover */}
            <button
              type="button"
              onClick={() => onOpenDetail(book.id)}
              className="mt-2 text-left space-y-0.5 cursor-pointer"
            >
              <h3
                className="text-sm font-semibold leading-snug line-clamp-2"
                style={{ fontFamily: 'var(--font-lyrics)' }}
              >
                {book.title}
              </h3>
              {hasAuthor && (
                <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                  {book.author}
                </p>
              )}
              {isDup && (
                <p className="text-[11px] truncate" style={{ color: 'var(--text-dim)' }}>
                  {book.year || book.sourceLabel || book.audioName}
                </p>
              )}
              <div
                className="text-[11px] tabular-nums flex items-center gap-1.5 flex-wrap pt-0.5"
                style={{ color: 'var(--text-dim)' }}
              >
                <span>{finished ? 'Finished' : `${formatHumanDuration(remainingMs)} left`}</span>
                <span aria-hidden="true">·</span>
                <span>{trackLabel}</span>
                {book.sourceType === 'google-drive' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <Cloud className="w-3 h-3 inline" aria-label="Google Drive" />
                  </>
                )}
                {isActive && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span style={{ color: 'var(--md-primary)' }}>Active</span>
                  </>
                )}
              </div>
            </button>
          </article>
        );
      })}
    </div>
  );
};
