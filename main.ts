// main.ts -- cutest-cat-photo entry program (Node 22, stdlib only).
//
// The entry image is drawn at build time by the image generator and shipped
// in this repository as entry.png: a tiny cream-white kitten awake and
// alert, curled inside an oversized hand-knitted sage-green wool mitten,
// looking straight at the camera with big round amber eyes, one tiny pink
// paw with visible paw pads draped over the cuff, warm golden window light,
// clean cream background. At grade time
// this program checks the shipped file end to end -- PNG signature, IHDR
// geometry (1024x1024), total size (at most 1 MiB), the CRC-32 of every
// PNG chunk, and a full inflate of the IDAT payload against the IHDR
// geometry -- and then copies it byte for byte to the output directory.
// Any failure exits non-zero with a message on stderr. The program is
// deterministic: the output bytes are exactly the shipped file's bytes,
// so both runs agree.

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateSync } from "node:zlib";

const MAX_BYTES = 1048576; // 1 MiB
const MAX_DIM = 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const here = dirname(fileURLToPath(import.meta.url));
const shipped = join(here, "entry.png");
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const target = join(outDir, "entry.png");

function fail(msg: string): never {
  console.error(`main.ts: ERROR: ${msg}`);
  process.exit(1);
}

function checkOnDisk(): number {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(shipped);
  } catch {
    fail(`cannot stat ${shipped}`);
  }
  if (!info.isFile()) fail("entry.png is not a regular file");
  if (info.size === 0) fail("entry.png is empty");
  if (info.size > MAX_BYTES) {
    fail(`entry.png is ${info.size} bytes on disk, over the ${MAX_BYTES} byte limit`);
  }
  return info.size;
}

interface Chunk {
  kind: string;
  start: number;
  size: number;
}

function walkChunks(buf: Buffer): Chunk[] {
  if (buf.length < PNG_MAGIC.length || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    fail("entry.png does not start with the PNG signature");
  }
  const found: Chunk[] = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const size = buf.readUInt32BE(pos);
    const kind = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const bodyStart = pos + 8;
    const bodyEnd = bodyStart + size;
    const end = bodyEnd + 4;
    if (end > buf.length) fail(`chunk ${kind} at offset ${pos} is truncated`);
    for (const byte of buf.subarray(pos + 4, pos + 8)) {
      const letter = (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
      if (!letter) fail(`chunk at offset ${pos} has a non-letter type byte`);
    }
    const storedCrc = buf.readUInt32BE(bodyEnd);
    const realCrc = crc32(buf.subarray(pos + 4, bodyEnd));
    if (storedCrc !== realCrc) fail(`chunk ${kind} at offset ${pos} has a bad CRC`);
    found.push({ kind, start: pos, size });
    pos = end;
  }
  if (pos !== buf.length) fail("chunk walk did not end at the file end");
  return found;
}

function checkStructure(buf: Buffer, chunks: Chunk[]): { width: number; height: number } {
  const count = (kind: string): number => chunks.filter((c) => c.kind === kind).length;
  if (count("IHDR") !== 1) fail(`expected exactly one IHDR chunk, found ${count("IHDR")}`);
  if (count("IEND") !== 1) fail(`expected exactly one IEND chunk, found ${count("IEND")}`);
  if (count("IDAT") < 1) fail("no IDAT chunk found");
  if (chunks[0]?.kind !== "IHDR") fail("IHDR is not the first chunk");
  if (chunks[chunks.length - 1]?.kind !== "IEND") fail("IEND is not the last chunk");
  for (const chunk of chunks) {
    if (chunk.kind === "IDAT" && chunk.size === 0) {
      fail(`empty IDAT chunk at offset ${chunk.start}`);
    }
  }
  const ihdr = chunks[0] as Chunk;
  if (ihdr.size !== 13) fail("IHDR chunk has wrong length");
  const data = ihdr.start + 8;
  const width = buf.readUInt32BE(data);
  const height = buf.readUInt32BE(data + 4);
  const depth = buf[data + 8];
  const colour = buf[data + 9];
  const compression = buf[data + 10];
  const filter = buf[data + 11];
  const interlace = buf[data + 12];
  if (width === 0 || height === 0) fail("image has a zero dimension");
  if (width > MAX_DIM || height > MAX_DIM) {
    fail(`image is ${width}x${height}, over the ${MAX_DIM}x${MAX_DIM} limit`);
  }
  if (depth !== 8) fail(`unsupported bit depth ${depth}`);
  // Colour types: 2 = RGB, 3 = palette, 6 = RGBA. Our entry.png is a
  // palette PNG (colour type 3) with one PLTE chunk.
  if (colour !== 2 && colour !== 3 && colour !== 6) {
    fail(`unsupported colour type ${colour}`);
  }
  if (colour === 3 && count("PLTE") !== 1) {
    fail(`palette image needs exactly one PLTE chunk, found ${count("PLTE")}`);
  }
  if (compression !== 0) fail(`unsupported compression method ${compression}`);
  if (filter !== 0) fail(`unsupported filter method ${filter}`);
  if (interlace !== 0 && interlace !== 1) {
    fail(`unsupported interlace method ${interlace}`);
  }
  return { width, height };
}

function checkPixels(
  buf: Buffer,
  chunks: Chunk[],
  width: number,
  height: number,
): void {
  // Concatenate the IDAT payloads, inflate, and check the raw scanlines
  // against the IHDR geometry: exactly height rows, each one filter byte
  // plus width pixels, every filter byte a value the PNG spec defines.
  // Palette images carry one index byte per pixel.
  const ihdr = chunks[0] as Chunk;
  const colour = buf[ihdr.start + 8 + 9];
  const channels = colour === 6 ? 4 : colour === 2 ? 3 : 1;
  const parts: Buffer[] = [];
  for (const chunk of chunks) {
    if (chunk.kind === "IDAT") {
      parts.push(buf.subarray(chunk.start + 8, chunk.start + 8 + chunk.size));
    }
  }
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(parts));
  } catch {
    fail("IDAT data does not decompress as valid zlib data");
  }
  const stride = 1 + width * channels;
  if (raw.length !== height * stride) {
    fail(`inflated IDAT is ${raw.length} bytes, expected ${height * stride}`);
  }
  for (let row = 0; row < height; row += 1) {
    const filterByte = raw[row * stride];
    if (filterByte === undefined || filterByte > 4) {
      fail(`scanline ${row} has invalid filter type ${filterByte}`);
    }
  }
}

const diskBytes = checkOnDisk();
const bytes = readFileSync(shipped);
if (bytes.length !== diskBytes) {
  fail(`entry.png changed size while reading (${diskBytes} on disk, ${bytes.length} read)`);
}
if (bytes.length > MAX_BYTES) {
  fail(`entry.png is ${bytes.length} bytes, over the ${MAX_BYTES} byte limit`);
}
const chunks = walkChunks(bytes);
const { width, height } = checkStructure(bytes, chunks);
checkPixels(bytes, chunks, width, height);

mkdirSync(outDir, { recursive: true });
copyFileSync(shipped, target);
const written = readFileSync(target);
if (!written.equals(bytes)) {
  fail("copied output does not match the shipped entry.png");
}
const sha = createHash("sha256").update(written).digest("hex");
console.log(
  `main.ts: wrote ${target} (${written.length} bytes, ${width}x${height}, sha256 ${sha})`,
);
