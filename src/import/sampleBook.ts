import { db } from '../storage/db';
import { extractCoverGradient } from '../storage/colorExtract';
import { saveBookCoverFromBlob } from '../storage/covers';
import { saveFileToStorage } from '../storage/opfs';
import { buildChapterChunks, parseChaptersJson, parseLrc } from './parsers';
import type { Book } from '../types/models';

const DEMO_BOOK_ID = 'demo-meridian-river';

/**
 * Generates a calm, warm 108-second ambient harmonic WAV track synchronized to word cadence
 * so the built-in sample audiobook plays immediately with real <audio> controls, seeking,
 * speed changes, sleep fades, and word-by-word highlighting before the user imports their own files.
 */
function generateAmbientDemoWav(durationSec: number, sampleRate = 22050): Blob {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  // Subtle evolving warm ambient chord bed + soft rhythmic pulse matching spoken cadence
  const chords = [
    [130.81, 196.0, 246.94, 293.66], // Cmaj9
    [110.0, 164.81, 220.0, 261.63],  // Am7
    [146.83, 220.0, 261.63, 329.63], // Dm9
    [98.0, 146.83, 196.0, 246.94],   // G6
  ];

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const chordIdx = Math.floor(t / 12) % chords.length;
    const chord = chords[chordIdx];
    const barPos = (t % 12) / 12;
    const barEnv = Math.sin(Math.PI * Math.min(1, barPos * 6)) * Math.sin(Math.PI * Math.min(1, (1 - barPos) * 6));
    const cadencePulse = 0.72 + 0.28 * Math.sin(2 * Math.PI * 0.42 * t);

    let sample = 0;
    for (let k = 0; k < chord.length; k++) {
      const freq = chord[k];
      sample += Math.sin(2 * Math.PI * freq * t) * (0.28 / (k + 1));
    }
    // Gentle soft fade in & out at edges
    const edgeEnv = Math.min(1, t / 1.5, (durationSec - t) / 2);
    const val = sample * 0.28 * (0.4 + 0.6 * barEnv) * cadencePulse * Math.max(0, edgeEnv);
    const pcm = Math.max(-32767, Math.min(32767, Math.round(val * 32767)));
    view.setInt16(offset, pcm, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Procedurally renders a refined editorial book cover PNG so the demo book has crisp cover artwork
 * and real extracted cover-tint gradient colors.
 */
async function generateDemoCoverBlob(): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 600;
  const ctx = canvas.getContext('2d')!;

  // Deep atmospheric slate-teal to charcoal gradient
  const bg = ctx.createLinearGradient(0, 0, 600, 600);
  bg.addColorStop(0, '#2A3835');
  bg.addColorStop(0.55, '#1D2528');
  bg.addColorStop(1, '#121518');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 600, 600);

  // Subtle mist arcs representing a great river at dawn
  ctx.strokeStyle = 'rgba(197, 211, 192, 0.14)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 7; i++) {
    ctx.beginPath();
    ctx.arc(300, 360 + i * 26, 150 + i * 32, Math.PI * 1.15, Math.PI * 1.85);
    ctx.stroke();
  }

  // Luminous pale moon / compass disc
  const glow = ctx.createRadialGradient(300, 215, 10, 300, 215, 145);
  glow.addColorStop(0, 'rgba(229, 236, 224, 0.34)');
  glow.addColorStop(1, 'rgba(229, 236, 224, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(140, 60, 320, 320);

  ctx.beginPath();
  ctx.arc(300, 215, 42, 0, Math.PI * 2);
  ctx.fillStyle = '#D7E2D3';
  ctx.fill();

  // Hairline editorial frame
  ctx.strokeStyle = 'rgba(229, 236, 224, 0.24)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(32, 32, 536, 536);

  // Typography
  ctx.fillStyle = '#F0F4EE';
  ctx.textAlign = 'center';
  ctx.font = '500 44px Georgia, serif';
  ctx.fillText('THE GREAT', 300, 412);
  ctx.fillText('MERIDIAN', 300, 464);

  ctx.fillStyle = 'rgba(215, 226, 211, 0.68)';
  ctx.font = '400 18px system-ui, sans-serif';
  ctx.fillText('CLARA VANCE  ·  SAMPLE EDITION', 300, 514);

  return new Promise<Blob>((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? new Blob()), 'image/png');
  });
}

function buildDemoEnhancedLrc(): string {
  const scriptLines: Array<{ startSec: number; words: string[]; blankBefore?: boolean }> = [
    // Chapter 1: Waking Adrift in the Mist (0..36s)
    {
      startSec: 0.4,
      words: ['He', 'woke', 'to', 'the', 'hush', 'of', 'pale', 'water', 'beneath', 'the', 'timber', 'hull.'],
    },
    {
      startSec: 4.8,
      words: ['Lantern', 'light', 'filtered', 'through', 'drifting', 'fog,', 'soft', 'as', 'linen', 'over', 'still', 'glass.'],
    },
    {
      startSec: 9.6,
      words: ['The', 'current', 'had', 'carried', 'them', 'far', 'past', 'the', 'harbor', 'bells', 'while', 'they', 'slept.'],
    },
    {
      startSec: 15.2,
      blankBefore: true,
      words: ['For', 'a', 'long', 'moment', 'nothing', 'moved', 'except', 'a', 'single', 'reed', 'tapping', 'the', 'bow.'],
    },
    {
      startSec: 20.6,
      words: ['Sunny', 'braced', 'his', 'palms', 'against', 'the', 'wet', 'rail', 'and', 'listened', 'to', 'the', 'vast', 'river.'],
    },
    {
      startSec: 26.4,
      words: ['Even', 'the', 'oldest', 'stone', 'bridges', 'had', 'withstood', 'less', 'weight', 'than', 'this', 'endless', 'tide.'],
    },
    {
      startSec: 32.0,
      words: ['Ahead,', 'the', 'mist', 'thinned', 'into', 'a', 'silver', 'seam.'],
    },

    // Chapter 2: The Sparkling Great River Revealed (36..72s)
    {
      startSec: 36.2,
      blankBefore: true,
      words: ['When', 'the', 'wind', 'turned', 'east,', 'the', 'curtain', 'of', 'vapor', 'parted', 'all', 'at', 'once.'],
    },
    {
      startSec: 41.4,
      words: ['Mile', 'after', 'mile', 'of', 'sunlit', 'water', 'stretched', 'toward', 'a', 'distant', 'horizon', 'without', 'a', 'shore.'],
    },
    {
      startSec: 47.2,
      words: ['Bright', 'eddies', 'spun', 'across', 'the', 'surface', 'like', 'coins', 'scattered', 'from', 'an', 'unseen', 'vault.'],
    },
    {
      startSec: 53.6,
      blankBefore: true,
      words: ['Nephis', 'stepped', 'beside', 'him,', 'shading', 'her', 'eyes', 'from', 'the', 'sharp', 'morning', 'glare.'],
    },
    {
      startSec: 59.0,
      words: ['Every', 'map', 'in', 'the', 'citadel', 'called', 'this', 'basin', 'uncharted,', 'yet', 'a', 'tower', 'gleamed', 'far', 'ahead.'],
    },
    {
      startSec: 65.4,
      words: ['Its', 'spire', 'rose', 'clean', 'and', 'dark', 'above', 'the', 'glittering', 'reach', 'of', 'the', 'great', 'river.'],
    },

    // Chapter 3: The Lantern Keepers of the Reach (72..108s)
    {
      startSec: 72.3,
      blankBefore: true,
      words: ['By', 'noon', 'their', 'skiff', 'glided', 'into', 'the', 'cool', 'shadow', 'of', 'the', 'outer', 'pier.'],
    },
    {
      startSec: 77.8,
      words: ['Brass', 'chimes', 'hung', 'from', 'cedar', 'beams,', 'ringing', 'softly', 'whenever', 'a', 'swell', 'lifted', 'the', 'dock.'],
    },
    {
      startSec: 83.8,
      words: ['An', 'archivist', 'in', 'a', 'slate', 'coat', 'waited', 'by', 'the', 'stairs', 'with', 'a', 'bound', 'ledger.'],
    },
    {
      startSec: 90.0,
      blankBefore: true,
      words: ['Every', 'voyager', 'leaves', 'a', 'page', 'here,', 'she', 'said,', 'before', 'crossing', 'into', 'the', 'quiet', 'years.'],
    },
    {
      startSec: 96.4,
      words: ['He', 'traced', 'the', 'ink', 'along', 'the', 'margin,', 'hearing', 'the', 'river', 'answer', 'from', 'below.'],
    },
    {
      startSec: 102.2,
      words: ['Then', 'he', 'untied', 'the', 'line', 'and', 'steered', 'back', 'into', 'the', 'bright', 'current.'],
    },
  ];

  const fmt = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const rem = (sec % 60).toFixed(3).padStart(6, '0');
    return `${String(mins).padStart(2, '0')}:${rem}`;
  };

  const out: string[] = [
    '[ti:The Great Meridian]',
    '[ar:Clara Vance]',
    '',
  ];

  for (let i = 0; i < scriptLines.length; i++) {
    const line = scriptLines[i];
    if (line.blankBefore) out.push('');
    const nextStart =
      i < scriptLines.length - 1 ? scriptLines[i + 1].startSec - 0.35 : 107.4;
    const span = Math.max(2.2, nextStart - line.startSec);
    const step = span / line.words.length;
    let cursor = line.startSec;
    let row = `[${fmt(cursor)}]`;
    for (const w of line.words) {
      row += `<${fmt(cursor)}>${w} `;
      cursor += step;
    }
    row += `<${fmt(cursor)}>`;
    out.push(row.trimEnd());
  }

  return out.join('\n');
}

const DEMO_CHAPTERS_JSON = JSON.stringify({
  version: '1.2.0',
  chapters: [
    { startTime: 0, title: 'Waking Adrift in the Mist', volume: 'Volume I — The Great River' },
    { startTime: 36, title: 'The Sparkling Great River Revealed', volume: 'Volume I — The Great River' },
    { startTime: 72, title: 'The Lantern Keepers of the Reach', volume: 'Volume I — The Great River' },
  ],
});

/**
 * Ensures the sample audiobook exists on a fresh install so the user can test
 * Lyrics mode, Book mode, sync engine, chapters, search, and bookmarks immediately.
 */
export async function ensureDemoBookSeeded(): Promise<Book | null> {
  const existingCount = await db.books.count();
  if (existingCount > 0) {
    return (await db.books.get(DEMO_BOOK_ID)) ?? null;
  }

  const durationSec = 108;
  const durationMs = durationSec * 1000;
  const wavBlob = generateAmbientDemoWav(durationSec);
  const coverBlob = await generateDemoCoverBlob();
  const coverGradient = await extractCoverGradient(coverBlob);

  const audioKey = `${DEMO_BOOK_ID}-audio.wav`;
  const coverKey = `${DEMO_BOOK_ID}-cover.png`;

  await saveFileToStorage(audioKey, wavBlob);
  await saveFileToStorage(coverKey, coverBlob);

  const transcript = parseLrc(buildDemoEnhancedLrc());
  const { chapters } = parseChaptersJson(DEMO_CHAPTERS_JSON, durationMs);
  const built = buildChapterChunks({
    bookId: DEMO_BOOK_ID,
    transcript,
    chapters,
    durationMs,
  });

  const book: Book = {
    id: DEMO_BOOK_ID,
    kind: 'single',
    sourceType: 'local-copy',
    title: 'The Great Meridian (Sample)',
    author: 'Clara Vance',
    year: '2025',
    genre: 'Fantasy Fiction',
    description:
      'A short word-timed sample voyage along an uncharted river, built into Folio so you can test Lyrics mode, Book mode, bookmarks, and Material cover colors right away.',
    duration: durationMs,
    audioName: 'The_Great_Meridian_Sample.wav',
    audioSize: wavBlob.size,
    audioKey,
    coverKey,
    offsetMs: 0,
    driftSlope: 1,
    audioCodec: 'PCM WAV',
    sampleRate: 22050,
    sourceLabel: 'Device',
    isEstimatedTiming: false,
    isFavorite: true,
    coverGradient,
    totalWords: built.totalWords,
    totalCues: built.totalCues,
    totalChapters: chapters.length,
    volumeGroup: 'Volume I — The Great River',
    queueOrder: 0,
    addedAt: Date.now(),
    isDemo: true,
  };

  await db.transaction(
    'rw',
    [db.books, db.chapters, db.chunks, db.progress, db.bookmarks, db.characterNotes],
    async () => {
      await db.books.put(book);
      await db.chapters.put({ bookId: DEMO_BOOK_ID, chapters });
      await db.chunks.bulkPut(built.chunks);
      await db.progress.put({
        bookId: DEMO_BOOK_ID,
        positionMs: 26400, // Start right near "Even the oldest stone bridges had withstood..."
        rate: 1.0,
        updatedAt: Date.now(),
        completedChapters: [],
      });
      await db.bookmarks.put({
        id: 'demo-bm-1',
        bookId: DEMO_BOOK_ID,
        startMs: 26400,
        quote: 'Even the oldest stone bridges had withstood less weight than this endless tide.',
        note: 'Great opening cadence for testing word fill.',
        colour: 'amber',
        createdAt: Date.now() - 3600_000,
      });
      await db.characterNotes.put({
        id: 'demo-char-1',
        bookId: DEMO_BOOK_ID,
        name: 'Sunny',
        note: 'Navigator aboard the wooden skiff crossing the Great River.',
        updatedAt: Date.now(),
      });
    }
  );

  // Store 512/1024 WebP covers and Material seed color
  const coverInfo = await saveBookCoverFromBlob(DEMO_BOOK_ID, coverBlob, 'embedded');
  book.coverSeed = coverInfo.seedColor;

  return book;
}
