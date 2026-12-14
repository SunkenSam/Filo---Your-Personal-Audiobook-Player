import type { ParsedAudioTags } from '../types/models';

export interface ByteReader {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface TagReadResult {
  tags: ParsedAudioTags;
  coverBlob?: Blob;
}

export function createBlobReader(blob: Blob): ByteReader {
  return {
    size: blob.size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      const start = Math.max(0, Math.min(offset, blob.size));
      const end = Math.max(start, Math.min(start + length, blob.size));
      if (end <= start) return new Uint8Array(0);
      const buf = await blob.slice(start, end).arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

const utf8Decoder = new TextDecoder('utf-8');
const latin1Decoder = new TextDecoder('latin1');
const utf16BeDecoder = new TextDecoder('utf-16be');
const utf16LeDecoder = new TextDecoder('utf-16le');

const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop',
  'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock',
  'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack',
  'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance',
  'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'Alternative Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop',
  'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave', 'Techno-Industrial', 'Electronic',
  'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40',
  'Christian Rap', 'Pop/Funk', 'Jungle', 'Native US', 'Cabaret', 'New Wave', 'Psychadelic',
  'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka',
  'Retro', 'Musical', 'Rock & Roll', 'Hard Rock', 'Folk', 'Folk-Rock', 'National Folk',
  'Swing', 'Fast Fusion', 'Bebop', 'Latin', 'Revival', 'Celtic', 'Bluegrass', 'Avantgarde',
  'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock', 'Slow Rock',
  'Big Band', 'Chorus', 'Easy Listening', 'Acoustic', 'Humour', 'Speech', 'Chanson', 'Opera',
  'Chamber Music', 'Sonata', 'Symphony', 'Booty Bass', 'Primus', 'Porn Groove', 'Satire',
  'Slow Jam', 'Club', 'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul',
  'Freestyle', 'Duet', 'Punk Rock', 'Drum Solo', 'A capella', 'Euro-House', 'Dance Hall',
  'Goa', 'Drum & Bass', 'Club-House', 'Hardcore Techno', 'Terror', 'Indie', 'BritPop',
  'Negerpunk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap', 'Heavy Metal', 'Black Metal',
  'Crossover', 'Contemporary Christian', 'Christian Rock', 'Merengue', 'Salsa', 'Thrash Metal',
  'Anime', 'Jpop', 'Synthpop', 'Audiobook',
];

function readFourCC(bytes: Uint8Array, offset = 0): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0
  );
}

interface BoxHeader {
  start: number;
  size: number;
  headerSize: number;
  type: string;
  end: number;
}

async function readBoxHeader(
  reader: ByteReader,
  pos: number,
  limitEnd: number
): Promise<BoxHeader | null> {
  if (pos + 8 > limitEnd) return null;
  const bytes = await reader.read(pos, Math.min(16, limitEnd - pos));
  if (bytes.length < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = view.getUint32(0, false);
  const type = readFourCC(bytes, 4);
  let headerSize = 8;

  if (size === 1) {
    if (bytes.length < 16) return null;
    const bigSize = view.getBigUint64(8, false);
    size = Number(bigSize);
    headerSize = 16;
  } else if (size === 0) {
    size = limitEnd - pos;
  }

  if (size < headerSize || !Number.isFinite(size)) return null;
  const end = Math.min(limitEnd, pos + size);
  return { start: pos, size, headerSize, type, end };
}

/**
 * Walk MP4 / M4B / M4A container boxes without reading audio payloads or sample tables (plan §2).
 * Reads mvhd for duration and moov > udta > meta > ilst for tags.
 * Skips covr payload unless `readCover` is true.
 */
export async function readMp4Tags(
  reader: ByteReader,
  options?: { readCover?: boolean }
): Promise<TagReadResult> {
  const tags: ParsedAudioTags = { codec: 'AAC' };
  let coverBlob: Blob | undefined;
  const wantCover = options?.readCover ?? false;

  // Walk top-level atoms to locate moov (handles both fast-start and audio-first files)
  let pos = 0;
  let moovBox: BoxHeader | null = null;
  let guard = 0;

  while (pos + 8 <= reader.size && guard < 128) {
    guard++;
    const box = await readBoxHeader(reader, pos, reader.size);
    if (!box) break;
    if (box.type === 'moov') {
      moovBox = box;
      break;
    }
    if (box.end <= pos) break;
    pos = box.end;
  }

  if (!moovBox) {
    return { tags };
  }

  // Walk direct children of moov: mvhd, udta (skip trak entirely by size!)
  let mPos = moovBox.start + moovBox.headerSize;
  let udtaBox: BoxHeader | null = null;
  let mGuard = 0;

  while (mPos + 8 <= moovBox.end && mGuard < 128) {
    mGuard++;
    const child = await readBoxHeader(reader, mPos, moovBox.end);
    if (!child) break;

    if (child.type === 'mvhd') {
      const mvhdBytes = await reader.read(
        child.start + child.headerSize,
        Math.min(36, child.end - (child.start + child.headerSize))
      );
      if (mvhdBytes.length >= 20) {
        const view = new DataView(
          mvhdBytes.buffer,
          mvhdBytes.byteOffset,
          mvhdBytes.byteLength
        );
        const version = mvhdBytes[0];
        if (version === 1 && mvhdBytes.length >= 32) {
          const timescale = view.getUint32(20, false);
          const duration = Number(view.getBigUint64(24, false));
          if (timescale > 0 && duration > 0) {
            tags.durationMs = Math.round((duration / timescale) * 1000);
          }
        } else if (version === 0 && mvhdBytes.length >= 20) {
          const timescale = view.getUint32(12, false);
          const duration = view.getUint32(16, false);
          if (timescale > 0 && duration > 0) {
            tags.durationMs = Math.round((duration / timescale) * 1000);
          }
        }
      }
    } else if (child.type === 'udta') {
      udtaBox = child;
    } else if (child.type === 'meta') {
      // Some encoders put meta directly under moov
      udtaBox = child;
    }

    if (child.end <= mPos) break;
    mPos = child.end;
  }

  if (!udtaBox) {
    return { tags };
  }

  // Locate meta box inside udta (or use directly if meta was under moov)
  let metaBox: BoxHeader | null = udtaBox.type === 'meta' ? udtaBox : null;
  if (!metaBox) {
    let uPos = udtaBox.start + udtaBox.headerSize;
    let uGuard = 0;
    while (uPos + 8 <= udtaBox.end && uGuard < 64) {
      uGuard++;
      const child = await readBoxHeader(reader, uPos, udtaBox.end);
      if (!child) break;
      if (child.type === 'meta') {
        metaBox = child;
        break;
      }
      if (child.end <= uPos) break;
      uPos = child.end;
    }
  }

  if (!metaBox) {
    return { tags };
  }

  // Locate ilst inside meta (skip 4-byte FullBox version/flags!)
  let ilstBox: BoxHeader | null = null;
  let metaPos = metaBox.start + metaBox.headerSize + 4;
  let metaGuard = 0;
  while (metaPos + 8 <= metaBox.end && metaGuard < 64) {
    metaGuard++;
    const child = await readBoxHeader(reader, metaPos, metaBox.end);
    if (!child) break;
    if (child.type === 'ilst') {
      ilstBox = child;
      break;
    }
    if (child.end <= metaPos) break;
    metaPos = child.end;
  }

  if (!ilstBox) {
    return { tags };
  }

  // Walk each item inside ilst; skip large covr payloads unless wantCover is true
  let iPos = ilstBox.start + ilstBox.headerSize;
  let iGuard = 0;
  while (iPos + 8 <= ilstBox.end && iGuard < 128) {
    iGuard++;
    const item = await readBoxHeader(reader, iPos, ilstBox.end);
    if (!item) break;

    const itemContentStart = item.start + item.headerSize;
    if (itemContentStart + 16 <= item.end) {
      // Locate the `data` sub-box inside the item
      let dPos = itemContentStart;
      let dGuard = 0;
      while (dPos + 8 <= item.end && dGuard < 16) {
        dGuard++;
        const dataBox = await readBoxHeader(reader, dPos, item.end);
        if (!dataBox) break;

        if (dataBox.type === 'data') {
          const dataMetaOffset = dataBox.start + dataBox.headerSize;
          const payloadOffset = dataMetaOffset + 8; // 4 bytes flags + 4 bytes locale
          const payloadLen = Math.max(0, dataBox.end - payloadOffset);

          // Read 8-byte data header (flags + locale)
          const dataHdr = await reader.read(dataMetaOffset, 8);
          if (dataHdr.length >= 4) {
            const dataFlag =
              ((dataHdr[1] << 16) | (dataHdr[2] << 8) | dataHdr[3]) >>> 0;

            if (item.type === 'covr') {
              tags.hasEmbeddedCover = true;
              const mime =
                dataFlag === 14
                  ? 'image/png'
                  : dataFlag === 13
                  ? 'image/jpeg'
                  : 'image/jpeg';
              tags.coverMime = mime;
              if (wantCover && payloadLen > 0 && payloadLen <= 12 * 1024 * 1024 && !coverBlob) {
                const imgBytes = await reader.read(payloadOffset, payloadLen);
                const copy = new Uint8Array(imgBytes.byteLength);
                copy.set(imgBytes);
                coverBlob = new Blob([copy.buffer], { type: mime });
              }
            } else if (payloadLen > 0 && payloadLen <= 65536) {
              const payload = await reader.read(payloadOffset, payloadLen);
              const readText = () => {
                if (dataFlag === 1 || dataFlag === 0) {
                  return utf8Decoder.decode(payload).replace(/\0+$/g, '').trim();
                }
                if (dataFlag === 2) {
                  return utf16BeDecoder.decode(payload).replace(/\0+$/g, '').trim();
                }
                return utf8Decoder.decode(payload).replace(/\0+$/g, '').trim();
              };

              switch (item.type) {
                case '\u00a9nam':
                  tags.title = readText();
                  break;
                case '\u00a9ART':
                  tags.artist = readText();
                  break;
                case 'aART':
                  tags.albumArtist = readText();
                  break;
                case '\u00a9alb':
                  tags.album = readText();
                  break;
                case '\u00a9day': {
                  const rawYear = readText();
                  const m = rawYear.match(/\d{4}/);
                  tags.year = m ? m[0] : rawYear;
                  break;
                }
                case '\u00a9gen':
                  tags.genre = readText();
                  break;
                case 'gnre': {
                  if (payload.length >= 2) {
                    const idx = ((payload[0] << 8) | payload[1]) - 1;
                    if (idx >= 0 && idx < ID3V1_GENRES.length) {
                      tags.genre = ID3V1_GENRES[idx];
                    }
                  }
                  break;
                }
                case 'desc':
                case 'ldes':
                  tags.description = readText();
                  break;
                case '\u00a9cmt':
                  if (!tags.description) tags.description = readText();
                  break;
                case 'trkn': {
                  if (payload.length >= 4) {
                    const pView = new DataView(
                      payload.buffer,
                      payload.byteOffset,
                      payload.byteLength
                    );
                    const trk = pView.getUint16(2, false);
                    if (trk > 0) tags.trackNo = trk;
                    if (payload.length >= 6) {
                      const total = pView.getUint16(4, false);
                      if (total > 0) tags.trackTotal = total;
                    }
                  }
                  break;
                }
              }
            }
          }
          break;
        }

        if (dataBox.end <= dPos) break;
        dPos = dataBox.end;
      }
    }

    if (item.end <= iPos) break;
    iPos = item.end;
  }

  if (tags.durationMs && tags.durationMs > 0 && reader.size > 0) {
    tags.bitrateKbps = Math.round((reader.size * 8) / tags.durationMs);
  }

  return { tags, coverBlob };
}

function decodeId3Text(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const enc = bytes[0];
  const body = bytes.subarray(1);
  if (enc === 0) return latin1Decoder.decode(body).replace(/\0+$/g, '').trim();
  if (enc === 3) return utf8Decoder.decode(body).replace(/\0+$/g, '').trim();
  if (enc === 1 && body.length >= 2) {
    if (body[0] === 0xff && body[1] === 0xfe) {
      return utf16LeDecoder.decode(body.subarray(2)).replace(/\0+$/g, '').trim();
    }
    if (body[0] === 0xfe && body[1] === 0xff) {
      return utf16BeDecoder.decode(body.subarray(2)).replace(/\0+$/g, '').trim();
    }
    return utf16LeDecoder.decode(body).replace(/\0+$/g, '').trim();
  }
  if (enc === 2) return utf16BeDecoder.decode(body).replace(/\0+$/g, '').trim();
  return utf8Decoder.decode(body).replace(/\0+$/g, '').trim();
}

function parseSynchsafe(b0: number, b1: number, b2: number, b3: number): number {
  return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | (b3 & 0x7f);
}

/**
 * ID3v2.3 / ID3v2.4 MP3 fallback tag reader (plan §2).
 */
export async function readId3Tags(
  reader: ByteReader,
  options?: { readCover?: boolean }
): Promise<TagReadResult> {
  const tags: ParsedAudioTags = { codec: 'MP3' };
  let coverBlob: Blob | undefined;
  const wantCover = options?.readCover ?? false;

  const header = await reader.read(0, 10);
  if (header.length < 10 || header[0] !== 0x49 || header[1] !== 0x44 || header[2] !== 0x33) {
    return { tags };
  }

  const version = header[3];
  const tagSize = parseSynchsafe(header[6], header[7], header[8], header[9]);
  const tagEnd = Math.min(reader.size, 10 + tagSize);

  let pos = 10;
  let guard = 0;

  while (pos + 10 <= tagEnd && guard < 200) {
    guard++;
    const fh = await reader.read(pos, 10);
    if (fh.length < 10 || fh[0] === 0) break;

    const frameId = readFourCC(fh, 0);
    const fView = new DataView(fh.buffer, fh.byteOffset, fh.byteLength);
    const frameSize =
      version === 4
        ? parseSynchsafe(fh[4], fh[5], fh[6], fh[7])
        : fView.getUint32(4, false);

    if (frameSize <= 0 || pos + 10 + frameSize > tagEnd) break;
    const payloadStart = pos + 10;

    if (frameId === 'APIC') {
      tags.hasEmbeddedCover = true;
      if (wantCover && frameSize <= 12 * 1024 * 1024 && !coverBlob) {
        const data = await reader.read(payloadStart, frameSize);
        let idx = 1; // skip encoding byte
        const mimeStart = idx;
        while (idx < data.length && data[idx] !== 0) idx++;
        const mime = latin1Decoder.decode(data.subarray(mimeStart, idx)) || 'image/jpeg';
        idx += 2; // null + picture type
        // Skip description until null terminator
        const enc = data[0];
        if (enc === 1 || enc === 2) {
          while (idx + 1 < data.length && !(data[idx] === 0 && data[idx + 1] === 0)) idx += 2;
          idx += 2;
        } else {
          while (idx < data.length && data[idx] !== 0) idx++;
          idx += 1;
        }
        if (idx < data.length) {
          const img = data.subarray(idx);
          const copy = new Uint8Array(img.byteLength);
          copy.set(img);
          tags.coverMime = mime;
          coverBlob = new Blob([copy.buffer], { type: mime });
        }
      }
    } else if (frameSize <= 65536) {
      const interesting = new Set([
        'TIT2',
        'TALB',
        'TPE1',
        'TPE2',
        'TYER',
        'TDRC',
        'TCON',
        'TRCK',
        'TLEN',
        'COMM',
      ]);
      if (interesting.has(frameId)) {
        const data = await reader.read(payloadStart, frameSize);
        if (frameId === 'COMM' && data.length > 4) {
          // encoding (1) + lang (3) + short desc (null-terminated) + text
          let idx = 4;
          while (idx < data.length && data[idx] !== 0) idx++;
          const commentText = decodeId3Text(
            new Uint8Array([data[0], ...data.subarray(Math.min(data.length, idx + 1))])
          );
          if (commentText && !tags.description) tags.description = commentText;
        } else {
          const text = decodeId3Text(data);
          switch (frameId) {
            case 'TIT2':
              tags.title = text;
              break;
            case 'TALB':
              tags.album = text;
              break;
            case 'TPE1':
              tags.artist = text;
              break;
            case 'TPE2':
              tags.albumArtist = text;
              break;
            case 'TYER':
            case 'TDRC': {
              const m = text.match(/\d{4}/);
              tags.year = m ? m[0] : text;
              break;
            }
            case 'TCON':
              tags.genre = text.replace(/^\(\d+\)/, '').trim() || text;
              break;
            case 'TRCK': {
              const parts = text.split('/');
              const trk = parseInt(parts[0], 10);
              const tot = parts[1] ? parseInt(parts[1], 10) : undefined;
              if (Number.isFinite(trk) && trk > 0) tags.trackNo = trk;
              if (tot && Number.isFinite(tot) && tot > 0) tags.trackTotal = tot;
              break;
            }
            case 'TLEN': {
              const ms = parseInt(text, 10);
              if (Number.isFinite(ms) && ms > 0) tags.durationMs = ms;
              break;
            }
          }
        }
      }
    }

    pos = payloadStart + frameSize;
  }

  // Estimate MP3 duration from first MPEG frame bitrate if TLEN is absent
  if (!tags.durationMs) {
    const audioProbe = await reader.read(tagEnd, Math.min(4096, reader.size - tagEnd));
    const bitratesMpeg1L3 = [
      0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    const sampleRatesMpeg1 = [44100, 48000, 32000];
    for (let i = 0; i < audioProbe.length - 4; i++) {
      if (audioProbe[i] === 0xff && (audioProbe[i + 1] & 0xe0) === 0xe0) {
        const brIdx = (audioProbe[i + 2] >> 4) & 0x0f;
        const srIdx = (audioProbe[i + 2] >> 2) & 0x03;
        const kbps = bitratesMpeg1L3[brIdx];
        if (srIdx < 3) tags.sampleRate = sampleRatesMpeg1[srIdx];
        if (kbps > 0) {
          tags.bitrateKbps = kbps;
          const audioBytes = Math.max(0, reader.size - tagEnd);
          tags.durationMs = Math.round((audioBytes * 8) / kbps);
          break;
        }
      }
    }
  }

  return { tags, coverBlob };
}

/**
 * Auto-detect MP4/M4B/M4A vs MP3 ID3 and read tags via small ByteReader range slices.
 */
export async function readAudioTags(
  reader: ByteReader,
  fileName: string,
  options?: { readCover?: boolean }
): Promise<TagReadResult> {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  const head = await reader.read(0, 12);

  const isMp4Signature =
    head.length >= 8 &&
    (readFourCC(head, 4) === 'ftyp' ||
      readFourCC(head, 4) === 'moov' ||
      readFourCC(head, 4) === 'wide' ||
      readFourCC(head, 4) === 'free');

  if (isMp4Signature || ext === 'm4b' || ext === 'm4a' || ext === 'mp4') {
    return readMp4Tags(reader, options);
  }

  const isId3 = head.length >= 3 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
  if (isId3 || ext === 'mp3') {
    return readId3Tags(reader, options);
  }

  return {
    tags: {
      codec: ext.toUpperCase() || undefined,
    },
  };
}
