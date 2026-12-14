import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  FileText,
  Folder,
  Cloud,
} from 'lucide-react';
import type { GroupedBookDraft } from '../import/grouping';
import type { ScanReviewResult } from '../import/folderScan';
import { formatHumanDuration } from '../utils/format';

interface ScanReviewProps {
  result: ScanReviewResult;
  saving: boolean;
  saveProgressLabel?: string;
  onCancel: () => void;
  onConfirm: (selectedBooks: GroupedBookDraft[]) => void;
}

/**
 * Scan Review Screen (Plan §6):
 * Shows grouped books, track counts (found vs total), paired lyrics count,
 * missing track range warnings, duplicate warnings, cover source, inline Rename,
 * and expandable Details showing which tags grouped each book.
 */
export const ScanReview: React.FC<ScanReviewProps> = ({
  result,
  saving,
  saveProgressLabel,
  onCancel,
  onConfirm,
}) => {
  const [drafts, setDrafts] = useState<GroupedBookDraft[]>(() => result.books);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');

  const selectedBooks = drafts.filter((b) => b.selected);
  const selectedTrackCount = selectedBooks.reduce((sum, b) => sum + b.tracks.length, 0);

  const toggleBook = (bookId: string) => {
    setDrafts((prev) =>
      prev.map((b) => (b.bookId === bookId ? { ...b, selected: !b.selected } : b))
    );
  };

  const startRename = (b: GroupedBookDraft) => {
    setEditingId(b.bookId);
    setEditTitle(b.title);
    setEditAuthor(b.author);
  };

  const commitRename = (bookId: string) => {
    setDrafts((prev) =>
      prev.map((b) =>
        b.bookId === bookId
          ? {
              ...b,
              title: editTitle.trim() || b.title,
              author: editAuthor.trim(),
            }
          : b
      )
    );
    setEditingId(null);
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Summary Header */}
      <div className="space-y-1.5 pb-4 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
          {result.sourceKind === 'google-drive' ? (
            <Cloud className="w-4 h-4 shrink-0" />
          ) : (
            <Folder className="w-4 h-4 shrink-0" />
          )}
          <span className="truncate">{result.sourceName}</span>
          {result.cacheHits > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{result.cacheHits} cached</span>
            </>
          )}
        </div>
        <h3
          className="text-xl font-semibold tracking-tight"
          style={{ fontFamily: 'var(--font-lyrics)' }}
        >
          Found {drafts.length} book{drafts.length === 1 ? '' : 's'} ({result.totalAudioFiles}{' '}
          track{result.totalAudioFiles === 1 ? '' : 's'})
        </h3>
        <p className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {result.pairedLyricsCount} lyrics paired
          {result.unmatchedLyrics.length > 0 && ` · ${result.unmatchedLyrics.length} unmatched lyrics`}
          {result.unreadableFiles.length > 0 && ` · ${result.unreadableFiles.length} unreadable`}
          {' · Audio files stay in place (no copy)'}
        </p>
      </div>

      {/* Book list */}
      <div className="flex-1 min-h-0 overflow-y-auto folio-scroll py-4 space-y-3">
        {drafts.length === 0 ? (
          <div
            className="rounded-2xl p-6 text-center text-sm"
            style={{ backgroundColor: 'var(--md-surface-container-high)', color: 'var(--text-muted)' }}
          >
            No audio tracks (.m4b, .m4a, .mp3) were found in this folder.
          </div>
        ) : (
          drafts.map((book) => {
            const pairedCount = book.tracks.filter((t) => !!t.lyricsPointer).length;
            const isExpanded = expandedId === book.bookId;
            const isEditing = editingId === book.bookId;

            return (
              <div
                key={book.bookId}
                className="rounded-2xl p-4 space-y-3 transition-colors"
                style={{
                  backgroundColor: book.selected
                    ? 'var(--md-surface-container-high)'
                    : 'var(--md-surface-container-low)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex items-start gap-3">
                  {/* Selection checkbox */}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={book.selected}
                    aria-label={`Select ${book.title}`}
                    onClick={() => toggleBook(book.bookId)}
                    className="mt-0.5 w-6 h-6 rounded-lg flex items-center justify-center shrink-0 cursor-pointer"
                    style={{
                      backgroundColor: book.selected ? 'var(--md-primary)' : 'transparent',
                      color: book.selected ? 'var(--md-on-primary)' : 'var(--text-muted)',
                      border: book.selected ? 'none' : '2px solid var(--md-outline)',
                    }}
                  >
                    {book.selected && <Check className="w-4 h-4" strokeWidth={2.5} />}
                  </button>

                  <div className="min-w-0 flex-1 space-y-1">
                    {isEditing ? (
                      <div className="space-y-2">
                        <input
                          type="text"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          placeholder="Book title"
                          className="w-full h-10 rounded-xl px-3 text-sm border focus:outline-none"
                          style={{
                            backgroundColor: 'var(--md-surface)',
                            borderColor: 'var(--md-outline)',
                            color: 'var(--text-primary)',
                          }}
                        />
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={editAuthor}
                            onChange={(e) => setEditAuthor(e.target.value)}
                            placeholder="Author (optional)"
                            className="flex-1 h-10 rounded-xl px-3 text-xs border focus:outline-none"
                            style={{
                              backgroundColor: 'var(--md-surface)',
                              borderColor: 'var(--md-outline)',
                              color: 'var(--text-primary)',
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => commitRename(book.bookId)}
                            className="min-h-[40px] px-4 rounded-xl text-xs font-medium cursor-pointer"
                            style={{
                              backgroundColor: 'var(--md-primary)',
                              color: 'var(--md-on-primary)',
                            }}
                          >
                            Done
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div
                          className="text-base font-semibold leading-snug"
                          style={{ fontFamily: 'var(--font-lyrics)' }}
                        >
                          {book.title}
                        </div>
                        <div
                          className="text-xs flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {book.author && (
                            <>
                              <span>{book.author}</span>
                              <span aria-hidden="true">·</span>
                            </>
                          )}
                          <span>
                            {book.foundCount}
                            {book.trackTotal > book.foundCount
                              ? ` of ${book.trackTotal}`
                              : ''}{' '}
                            track{book.foundCount === 1 ? '' : 's'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{pairedCount} lyrics</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatHumanDuration(book.totalDurationMs)}</span>
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--text-dim)' }}>
                          Cover:{' '}
                          {book.coverSource === 'embedded'
                            ? 'embedded artwork'
                            : book.coverSource === 'folder'
                            ? `folder (${book.folderCover?.fileName})`
                            : 'generated tile'}
                        </div>
                      </>
                    )}

                    {/* Missing / duplicate / untagged warnings */}
                    {(book.missingTrackRanges.length > 0 ||
                      book.duplicateTrackWarnings.length > 0 ||
                      book.untaggedBucket) && (
                      <div className="pt-1.5 space-y-1 text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                        {book.untaggedBucket && (
                          <div className="flex items-start gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                            <span>No album tag found — rename before adding if desired.</span>
                          </div>
                        )}
                        {book.missingTrackRanges.length > 0 && (
                          <div className="flex items-start gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                            <span>
                              Partial set: {book.missingTrackRanges.slice(0, 3).join(', ')}
                              {book.missingTrackRanges.length > 3
                                ? ` (+${book.missingTrackRanges.length - 3} more)`
                                : ''}
                            </span>
                          </div>
                        )}
                        {book.duplicateTrackWarnings.length > 0 && (
                          <div className="flex items-start gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                            <span>{book.duplicateTrackWarnings[0]}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Action row */}
                <div className="flex items-center gap-2 pl-9">
                  <button
                    type="button"
                    onClick={() => startRename(book)}
                    className="min-h-[38px] px-3 rounded-xl inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--md-surface-container)',
                      color: 'var(--md-on-surface)',
                    }}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>Rename</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : book.bookId)}
                    className="min-h-[38px] px-3 rounded-xl inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--md-surface-container)',
                      color: 'var(--md-on-surface)',
                    }}
                  >
                    {isExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                    <span>Details</span>
                  </button>
                </div>

                {/* Expandable tag-grouping & track preview */}
                {isExpanded && (
                  <div
                    className="ml-9 rounded-xl p-3 space-y-2 text-xs"
                    style={{ backgroundColor: 'var(--md-surface-container-low)' }}
                  >
                    <div style={{ color: 'var(--text-muted)' }}>
                      Grouped by: <strong style={{ color: 'var(--text-primary)' }}>{book.groupingReason}</strong>
                    </div>
                    <div className="max-h-44 overflow-y-auto folio-scroll space-y-1">
                      {book.tracks.slice(0, 60).map((t, i) => (
                        <div
                          key={`${t.trackNo}-${i}`}
                          className="flex items-center justify-between gap-2 py-1 border-b last:border-b-0"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <span className="w-9 text-right tabular-nums shrink-0" style={{ color: 'var(--text-dim)' }}>
                              #{t.trackNo}
                            </span>
                            <span className="truncate">{t.title}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0 tabular-nums" style={{ color: 'var(--text-dim)' }}>
                            {t.lyricsFileName && (
                              <span title={t.lyricsFileName}>
                                <FileText className="w-3.5 h-3.5 inline" />
                              </span>
                            )}
                            <span>{formatHumanDuration(t.durationMs)}</span>
                          </div>
                        </div>
                      ))}
                      {book.tracks.length > 60 && (
                        <div className="pt-1 text-center" style={{ color: 'var(--text-dim)' }}>
                          Showing first 60 of {book.tracks.length} tracks
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}

        {/* Unmatched lyrics & unreadable summary */}
        {result.unreadableFiles.length > 0 && (
          <div
            className="rounded-2xl p-3.5 text-xs space-y-1"
            style={{ backgroundColor: 'var(--md-surface-container-low)', color: 'var(--text-muted)' }}
          >
            <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              Unreadable files ({result.unreadableFiles.length})
            </div>
            {result.unreadableFiles.slice(0, 5).map((u, idx) => (
              <div key={idx} className="truncate">
                {u.fileName}: {u.reason}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Footer buttons */}
      <div
        className="pt-4 border-t flex items-center justify-between gap-3 shrink-0"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="min-h-[48px] px-5 rounded-2xl text-sm font-medium cursor-pointer disabled:opacity-40"
          style={{
            backgroundColor: 'var(--md-surface-container-high)',
            color: 'var(--md-on-surface)',
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={saving || selectedBooks.length === 0}
          onClick={() => onConfirm(selectedBooks)}
          className="min-h-[48px] px-6 rounded-2xl text-sm font-semibold cursor-pointer disabled:opacity-40"
          style={{
            backgroundColor: 'var(--md-primary)',
            color: 'var(--md-on-primary)',
          }}
        >
          {saving
            ? saveProgressLabel || 'Adding to library...'
            : `Add ${selectedBooks.length} book${selectedBooks.length === 1 ? '' : 's'} (${selectedTrackCount} tracks)`}
        </button>
      </div>
    </div>
  );
};
