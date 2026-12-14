import React, { useEffect, useRef } from 'react';
import { Download, X } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { formatTimecode } from '../utils/format';

/**
 * Share a saved quote as a crisp personal-use image card rendered via HTML Canvas (PDF p.9).
 */
export const QuoteCardModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const bookmark = useAppStore((s) => s.quoteCardBookmark);
  const activeBook = useAppStore((s) => s.activeBook);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !bookmark || !activeBook) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = 1080;
    const h = 1080;
    canvas.width = w;
    canvas.height = h;

    const [c1, c2] = activeBook.coverGradient ?? ['#1F2622', '#2E3933'];
    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle hairline editorial border
    ctx.strokeStyle = 'rgba(245, 245, 245, 0.2)';
    ctx.lineWidth = 2;
    ctx.strokeRect(64, 64, w - 128, h - 128);

    // Opening quotation mark
    ctx.fillStyle = 'rgba(245, 245, 245, 0.25)';
    ctx.font = '400 140px Georgia, serif';
    ctx.fillText('“', 110, 250);

    // Wrapped quote text
    ctx.fillStyle = '#F5F5F5';
    ctx.font = '400 46px "EB Garamond", Georgia, serif';
    const maxWidth = w - 240;
    const words = bookmark.quote.split(/\s+/);
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      const test = current ? `${current} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && current) {
        lines.push(current);
        current = word;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);

    let y = 320;
    const lineHeight = 68;
    for (const line of lines.slice(0, 8)) {
      ctx.fillText(line, 120, y);
      y += lineHeight;
    }

    if (bookmark.note) {
      ctx.fillStyle = 'rgba(245, 245, 245, 0.65)';
      ctx.font = 'italic 30px system-ui, sans-serif';
      ctx.fillText(bookmark.note.slice(0, 80), 120, Math.min(840, y + 40));
    }

    // Footer attribution
    ctx.fillStyle = 'rgba(245, 245, 245, 0.85)';
    ctx.font = '600 30px system-ui, sans-serif';
    ctx.fillText(activeBook.title, 120, h - 155);

    ctx.fillStyle = 'rgba(245, 245, 245, 0.55)';
    ctx.font = '400 24px system-ui, sans-serif';
    ctx.fillText(
      `${activeBook.author}  ·  ${formatTimecode(bookmark.startMs, true)}`,
      120,
      h - 115
    );
  }, [activeBook, bookmark]);

  if (!bookmark || !activeBook) return null;

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeBook.title.replace(/\s+/g, '_')}_quote.png`;
    a.click();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Share quote card"
        className="w-full max-w-md rounded-2xl p-5 shadow-2xl space-y-4"
        style={{
          backgroundColor: 'var(--bg-primary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">Quote card</h3>
          <button
            type="button"
            aria-label="Close quote card"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <canvas
          ref={canvasRef}
          className="w-full aspect-square rounded-xl shadow-lg"
        />

        <button
          type="button"
          onClick={handleDownload}
          className="w-full min-h-[48px] rounded-xl inline-flex items-center justify-center gap-2 text-sm font-medium cursor-pointer"
          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
        >
          <Download className="w-4 h-4" />
          <span>Save PNG image</span>
        </button>
      </div>
    </div>
  );
};
