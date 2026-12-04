import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const MAX_ARTIFACT_BYTES = 1024 * 1024;
const MAX_DIMENSION_PX = 1024;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface ImageMeta {
  format: 'png' | 'jpeg';
  width: number;
  height: number;
  bytes: number;
  chunksOrSegments: number;
}

function parsePngWholeFile(buf: Buffer): ImageMeta | null {
  if (buf.length < 33) return null;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (buf[i] !== PNG_MAGIC[i]) return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  let chunks = 0;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const crcStart = dataStart + length;
    if (crcStart + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk at byte ${offset}.`);
    }
    const chunkType = buf.subarray(typeStart, dataStart).toString('ascii');
    const expectedCrc = buf.readUInt32BE(crcStart);
    const computedCrc = crc32(buf.subarray(typeStart, crcStart)) >>> 0;
    if (expectedCrc !== computedCrc) {
      throw new Error(`PNG CRC mismatch in ${chunkType} chunk at byte ${offset}.`);
    }
    if (chunks === 0) {
      if (chunkType !== 'IHDR' || length !== 13) {
        throw new Error('First PNG chunk must be a 13-byte IHDR.');
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      sawIhdr = true;
    } else if (chunkType === 'IDAT') {
      sawIdat = true;
    } else if (chunkType === 'IEND') {
      if (length !== 0) {
        throw new Error('PNG IEND chunk must have zero length.');
      }
      sawIend = true;
      chunks += 1;
      offset = crcStart + 4;
      break;
    }
    chunks += 1;
    offset = crcStart + 4;
  }

  if (!sawIhdr || !sawIdat || !sawIend || offset !== buf.length) {
    throw new Error('Incomplete or trailing-byte PNG stream.');
  }
  return { format: 'png', width, height, bytes: buf.length, chunksOrSegments: chunks };
}

function parseJpegHeader(buf: Buffer): ImageMeta | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
    throw new Error('JPEG missing trailing EOI marker.');
  }
  let offset = 2;
  let segments = 0;
  while (offset + 9 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const segmentLen = buf.readUInt16BE(offset + 2);
    segments += 1;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      const height = buf.readUInt16BE(offset + 5);
      const width = buf.readUInt16BE(offset + 7);
      return { format: 'jpeg', width, height, bytes: buf.length, chunksOrSegments: segments };
    }
    offset += 2 + segmentLen;
  }
  return null;
}

function inspectArtifact(payload: Buffer): ImageMeta {
  const meta = parsePngWholeFile(payload) ?? parseJpegHeader(payload);
  if (!meta) {
    throw new Error('entry.png is neither a valid PNG nor a valid JPEG image.');
  }
  if (meta.bytes > MAX_ARTIFACT_BYTES) {
    throw new Error(`entry.png exceeds 1 MiB limit (${meta.bytes} bytes).`);
  }
  if (
    meta.width < 1 ||
    meta.height < 1 ||
    meta.width > MAX_DIMENSION_PX ||
    meta.height > MAX_DIMENSION_PX
  ) {
    throw new Error(`entry.png dimensions out of bounds (${meta.width}x${meta.height}).`);
  }
  return meta;
}

function run(): void {
  const repoDir = dirname(fileURLToPath(import.meta.url));
  const sourcePath = resolve(repoDir, 'entry.png');
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const targetPath = join(outputDir, 'entry.png');

  const payload = readFileSync(sourcePath);
  const meta = inspectArtifact(payload);

  mkdirSync(outputDir, { recursive: true });
  writeFileSync(targetPath, payload);

  if (process.env.MAKEFUN_VERBOSE === '1') {
    console.log(`Wrote ${meta.format.toUpperCase()} ${meta.width}x${meta.height} (${meta.bytes} bytes) -> ${targetPath}`);
  }
}

run();
