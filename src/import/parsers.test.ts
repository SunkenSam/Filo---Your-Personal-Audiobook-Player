import assert from 'node:assert/strict';
import {
  alignPlainTextParagraphs,
  buildChapterChunks,
  parseChaptersJson,
  parseLrc,
  parseSrt,
} from './parsers';
import { wordAt } from '../sync/wordIndex';
import { readAudioTags, type ByteReader } from './mp4Tags';
import {
  formatChapterDisplay,
  groupAudioFilesIntoBooks,
  hashAlbumKey,
  type ScannedAudioFile,
  type ScannedLyricsFile,
} from './grouping';
import { pairLyricsToBookDrafts } from './lyricsPairing';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  view.setUint32(0, size, false);
  for (let i = 0; i < 4; i++) {
    header[4 + i] = type.charCodeAt(i) & 0xff;
  }
  return concatBytes(header, payload);
}

function makeDataAtom(typeIndicator: number, value: Uint8Array): Uint8Array {
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  view.setUint32(0, typeIndicator, false);
  view.setUint32(4, 0, false);
  return makeBox('data', concatBytes(header, value));
}

function makeTextIlstItem(fourcc: string, text: string): Uint8Array {
  return makeBox(fourcc, makeDataAtom(1, new TextEncoder().encode(text)));
}

async function runTests() {
  // 1. Enhanced LRC with 4-digit minutes (2911:31.860), UTF-8 BOM, CRLF, and HTML tags
  const enhancedSample =
    '\uFEFF[ti:Volume 7]\r\n[ar:Author]\r\n' +
    '[00:00.000]<00:00.000>Waking <00:00.420><i>adrift</i> <00:00.900>in <00:01.100>mist.<00:01.800>\r\n' +
    '[2911:30.000]<2911:30.000>Final <2911:30.900>word.<2911:31.860>\r\n';

  const lrcRes = parseLrc(enhancedSample);
  assert.equal(lrcRes.format, 'lrc-enhanced');
  assert.equal(lrcRes.isEstimated, false);
  assert.equal(lrcRes.cues.length, 2);
  assert.equal(lrcRes.cues[0].words[1].text, 'adrift');
  assert.equal(lrcRes.cues[1].words[1].endMs, Math.round((2911 * 60 + 31.86) * 1000));

  // 1b. Folio v2: Single-word enhanced LRC line with only 1 inline <mm:ss.xx> tag
  const singleWordEnhanced =
    '[00:28.08]<00:28.08>Ouch!\n' +
    '[00:40.00]<00:40.00>Next <00:40.40>line.\n';
  const singleWordRes = parseLrc(singleWordEnhanced, { trackDurationMs: 42000 });
  assert.equal(singleWordRes.format, 'lrc-enhanced');
  assert.equal(singleWordRes.cues[0].words.length, 1);
  assert.equal(singleWordRes.cues[0].words[0].text, 'Ouch!');
  assert.ok(!singleWordRes.cues[0].words[0].text.includes('<'), 'inline timestamp must not leak');
  assert.equal(singleWordRes.cues[0].words[0].startMs, 28080);
  // Must be capped to +1000ms rather than stretched across the 12s gap
  assert.equal(singleWordRes.cues[0].words[0].endMs, 29080);
  assert.equal(singleWordRes.overlapCount, 0);

  // 1c. Folio v2: Unclosed trailing words capped to min(nextLineStartMs, start + 1000) and trackDurationMs
  const unclosedTrailing =
    '[00:01.00]<00:01.00>Hello <00:01.40>world\n' +
    '[00:01.70]<00:01.70>Quick <00:02.10>ending\n';
  const unclosedRes = parseLrc(unclosedTrailing, { trackDurationMs: 2500 });
  assert.equal(unclosedRes.overlapCount, 0, 'unclosed trailing words must not overlap next line');
  assert.equal(unclosedRes.cues[0].words[1].endMs, 1700);
  assert.equal(unclosedRes.cues[1].words[1].endMs, 2500);

  // 2. Bad times (backwards, overlap, zero-length)
  const badLrc =
    '[00:10.000]<00:10.000>First <00:10.000>zero<00:12.000>\n' +
    '[00:08.000]<00:08.000>Backwards<00:11.000>\n';
  const badRes = parseLrc(badLrc);
  assert.ok(badRes.zeroLengthCount >= 1, 'should detect zero-length word');
  assert.ok(badRes.backwardsCount >= 1, 'should detect backwards cue');
  assert.ok(badRes.overlapCount >= 1, 'should detect overlap');

  // 3. Devanagari script handling via Intl.Segmenter (no corrupted code-point splits)
  const devanagariSrt =
    '1\n00:00:00,000 --> 00:00:03,000\nसूर्योदय के समय नदी शांत थी।\n';
  const srtRes = parseSrt(devanagariSrt);
  assert.equal(srtRes.format, 'srt');
  assert.equal(srtRes.isEstimated, true);
  assert.equal(srtRes.cues.length, 1);
  assert.equal(srtRes.cues[0].words.map((w) => w.text).join(' '), 'सूर्योदय के समय नदी शांत थी।');
  assert.equal(srtRes.cues[0].words[0].startMs, 0);
  assert.equal(srtRes.cues[0].words[srtRes.cues[0].words.length - 1].endMs, 3000);

  // 4. chapters.json Podcasting 2.0 v1.2.0 + chunking + wordAt binary search
  const chJson = JSON.stringify({
    version: '1.2.0',
    chapters: [
      { startTime: 0, title: 'Waking Adrift in the Mist' },
      { startTime: 1800, title: 'The Sparkling Great River Revealed' },
    ],
  });
  const { chapters } = parseChaptersJson(chJson, 174691860);
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].endMs, 1800000);

  const built = buildChapterChunks({
    bookId: 'test',
    transcript: lrcRes,
    chapters,
    durationMs: 174691860,
  });
  assert.equal(built.chunks.length, 2);
  assert.equal(built.chunks[0].wordCount, 4);
  assert.equal(built.chunks[1].wordCount, 2);
  assert.equal(wordAt(built.chunks[0].startMs, 450), 1);
  assert.equal(wordAt(built.chunks[0].startMs, 1100), 3);

  // 5. Plain text paragraph alignment
  const aligned = alignPlainTextParagraphs(
    'Waking adrift\n\nin mist. Final word.',
    ['Waking', 'adrift', 'in', 'mist.', 'Final', 'word.']
  );
  assert.equal(aligned.matchPercent, 100);
  assert.ok(aligned.breakIndices.has(1), 'should preserve paragraph break after "adrift"');

  // 6. Folio v2: Synthetic MP4/M4B tag walk over ByteReader
  const mvhdPayload = new Uint8Array(24);
  const mvhdView = new DataView(mvhdPayload.buffer);
  mvhdView.setUint32(12, 1000, false); // timescale = 1000
  mvhdView.setUint32(16, 487000, false); // duration = 487s

  const trknBytes = new Uint8Array(8);
  const trknView = new DataView(trknBytes.buffer);
  trknView.setUint16(2, 2, false);
  trknView.setUint16(4, 1461, false);

  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const ilst = makeBox(
    'ilst',
    concatBytes(
      makeTextIlstItem('\u00A9nam', 'Chapter 2 - The Awakening'),
      makeTextIlstItem('aART', 'Gu Zhen Ren'),
      makeTextIlstItem('\u00A9alb', 'Reverend Insanity'),
      makeTextIlstItem('\u00A9day', '2024'),
      makeTextIlstItem('\u00A9gen', 'Audiobook'),
      makeTextIlstItem('desc', 'A sprawling xianxia epic.'),
      makeBox('trkn', makeDataAtom(0, trknBytes)),
      makeBox('covr', makeDataAtom(13, fakeJpeg))
    )
  );
  // meta is a fullbox (4 zero bytes before child boxes)
  const meta = makeBox('meta', concatBytes(new Uint8Array(4), ilst));
  const udta = makeBox('udta', meta);
  const moov = makeBox('moov', concatBytes(makeBox('mvhd', mvhdPayload), udta));
  const ftyp = makeBox('ftyp', new TextEncoder().encode('M4B \x00\x00\x00\x00M4B '));
  const mdat = makeBox('mdat', new Uint8Array(1024));
  const mp4Bytes = concatBytes(ftyp, moov, mdat);

  const rangeReader: ByteReader = {
    size: mp4Bytes.length,
    async read(offset: number, length: number): Promise<Uint8Array> {
      const start = Math.max(0, Math.min(offset, mp4Bytes.length));
      const end = Math.max(start, Math.min(start + length, mp4Bytes.length));
      return mp4Bytes.subarray(start, end);
    },
  };

  const tagOnly = await readAudioTags(rangeReader, '0002 - Chapter 2.m4b', { readCover: false });
  assert.equal(tagOnly.tags.title, 'Chapter 2 - The Awakening');
  assert.equal(tagOnly.tags.albumArtist, 'Gu Zhen Ren');
  assert.equal(tagOnly.tags.album, 'Reverend Insanity');
  assert.equal(tagOnly.tags.trackNo, 2);
  assert.equal(tagOnly.tags.trackTotal, 1461);
  assert.equal(tagOnly.tags.durationMs, 487000);
  assert.equal(tagOnly.tags.hasEmbeddedCover, true);
  assert.equal(tagOnly.coverBlob, undefined, 'covr bytes should be skipped when readCover=false');

  const withCover = await readAudioTags(rangeReader, '0002 - Chapter 2.m4b', { readCover: true });
  assert.ok(withCover.coverBlob, 'covr blob should be extracted when readCover=true');
  assert.equal(withCover.coverBlob?.size, fakeJpeg.length);

  // 7. Folio v2: Multi-track book grouping, missing ranges, duplicates, and lyrics pairing
  const audioFiles: ScannedAudioFile[] = [
    {
      id: 'f1',
      fileName: '0001 - Prologue.m4b',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0001 - Prologue.m4b'],
      size: 1000,
      lastModified: 100,
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'd1' },
      tags: {
        album: 'Reverend Insanity',
        albumArtist: 'Gu Zhen Ren',
        title: 'Chapter 1 - Prologue',
        trackNo: 1,
        trackTotal: 1461,
        durationMs: 300_000,
        hasEmbeddedCover: true,
      },
    },
    {
      id: 'f2',
      fileName: '0002 - Awakening.m4b',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0002 - Awakening.m4b'],
      size: 1000,
      lastModified: 100,
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'd2' },
      tags: {
        album: 'Reverend Insanity',
        albumArtist: 'Gu Zhen Ren',
        title: 'Chapter 2 - Awakening',
        trackNo: 2,
        trackTotal: 1461,
        durationMs: 400_000,
        hasEmbeddedCover: true,
      },
    },
    {
      id: 'f2-dup',
      fileName: '0002 - Awakening copy.m4b',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0002 - Awakening copy.m4b'],
      size: 1000,
      lastModified: 100,
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'd2b' },
      tags: {
        album: 'Reverend Insanity',
        albumArtist: 'Gu Zhen Ren',
        title: 'Chapter 2 - Awakening',
        trackNo: 2,
        trackTotal: 1461,
        durationMs: 400_000,
      },
    },
    {
      id: 'f3',
      fileName: '0003 - Crossing.m4b',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0003 - Crossing.m4b'],
      size: 1000,
      lastModified: 100,
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'd3' },
      tags: {
        album: 'Reverend Insanity',
        albumArtist: 'Gu Zhen Ren',
        title: 'Chapter 3 - Crossing',
        trackNo: 3,
        trackTotal: 1461,
        durationMs: 350_000,
      },
    },
  ];

  const grouped = groupAudioFilesIntoBooks(audioFiles, []);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].bookId, hashAlbumKey('gu zhen ren::reverend insanity'));
  assert.equal(grouped[0].foundCount, 3);
  assert.equal(grouped[0].trackTotal, 1461);
  assert.equal(grouped[0].isPartial, true);
  assert.deepEqual(grouped[0].missingTrackRanges, ['tracks 4 to 1461 not found']);
  assert.equal(grouped[0].duplicateTrackWarnings.length, 1);
  assert.equal(grouped[0].coverSource, 'embedded');

  const lyricsFiles: ScannedLyricsFile[] = [
    {
      fileName: '0001 - Prologue.lrc',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0001 - Prologue.lrc'],
      ext: 'lrc',
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'l1' },
    },
    {
      fileName: '0001 - Prologue.elrc',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0001 - Prologue.elrc'],
      ext: 'elrc',
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'l1-elrc' },
    },
    {
      fileName: '0002_Awakening.lrc',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0002_Awakening.lrc'],
      ext: 'lrc',
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'l2' },
    },
    {
      fileName: '0003.srt',
      folderPath: 'Reverend Insanity',
      relativePath: ['Reverend Insanity', '0003.srt'],
      ext: 'srt',
      filePointer: { kind: 'drive', sourceId: 'src-1', driveId: 'l3' },
    },
  ];

  const pairing = pairLyricsToBookDrafts(grouped, lyricsFiles);
  assert.equal(pairing.pairedCount, 3);
  assert.equal(grouped[0].tracks[0].lyricsFileName, '0001 - Prologue.elrc', 'prefers .elrc over .lrc');
  assert.equal(grouped[0].tracks[1].lyricsFileName, '0002_Awakening.lrc', 'normalized stem match');
  assert.equal(grouped[0].tracks[2].lyricsFileName, '0003.srt', 'leading number match');

  // 8. Chapter display cleanup
  const cleaned = formatChapterDisplay('Chapter 12 - The Audience', true);
  assert.equal(cleaned.prefix, 'Ch 12');
  assert.equal(cleaned.title, 'The Audience');
  assert.equal(formatChapterDisplay('Chapter 12 - The Audience', false).prefix, undefined);

  console.log('All Folio v2 parser, MP4 tag reader, grouping, lyrics pairing, and wordAt tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
