// Cutest Cat Photo Contest — entry reproducer.
//
// The program finds the sealed entry image (entry.png) that sits next to
// this script, checks that it is a well-formed PNG, and copies it
// byte-for-byte into the output directory. Nothing about the picture is
// generated here: the entry is the image itself, and this script is only
// its validator and courier.
//
// Usage:
//   MAKEFUN_OUTPUT_DIR=/some/dir node main.ts
// If MAKEFUN_OUTPUT_DIR is not set, the output goes to /output.

import { crc32 } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

// The sealed entry must stay small enough to be a single photo.
const MAX_BYTES = 1_048_576;

// PNG files always start with these eight bytes.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Colour types this entry may use, mapped to bytes per pixel in the
// uncompressed scanlines.
const CHANNELS_BY_COLOUR_TYPE: Record<number, number> = {
  2: 3, // truecolour RGB
  3: 1, // indexed-colour (palette)
  6: 4, // truecolour with alpha
};

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function isAsciiLetters(value: string): boolean {
  return /^[A-Za-z]{4}$/.test(value);
}

function main(): void {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const sourcePath = join(scriptDir, "entry.png");

  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const outputPath = join(outputDir, "entry.png");

  // ---- 1. The source file must exist, be a regular file, and be sane. ----
  if (!existsSync(sourcePath)) {
    fail(`entry image not found: ${sourcePath}`);
  }
  let sourceStat;
  try {
    sourceStat = statSync(sourcePath);
  } catch {
    fail(`cannot stat entry image: ${sourcePath}`);
  }
  if (!sourceStat.isFile()) {
    fail(`entry image is not a regular file: ${sourcePath}`);
  }
  if (sourceStat.size === 0) {
    fail("entry image is empty");
  }
  if (sourceStat.size > MAX_BYTES) {
    fail(
      `entry image is ${sourceStat.size} bytes, larger than the ${MAX_BYTES} byte limit`,
    );
  }

  const bytes = readFileSync(sourcePath);

  // ---- 2. PNG signature. ----
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    fail("entry image does not start with the PNG signature");
  }

  // ---- 3. Walk the chunk list, checking structure and CRCs. ----
  interface Chunk {
    type: string;
    data: Buffer;
  }
  const chunks: Chunk[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) {
      fail(
        `truncated chunk header at byte offset ${offset}: only ${bytes.length - offset} ` +
          `byte(s) remain, a chunk header needs 8`,
      );
    }
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!isAsciiLetters(type)) {
      fail(`chunk type at offset ${offset} is not four ASCII letters: ${JSON.stringify(type)}`);
    }
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > bytes.length) {
      fail(`chunk ${type} at offset ${offset} runs past the end of the file`);
    }
    const storedCrc = bytes.readUInt32BE(dataEnd);
    const actualCrc = crc32(Buffer.concat([Buffer.from(type, "latin1"), bytes.subarray(dataStart, dataEnd)]));
    if (storedCrc !== actualCrc) {
      fail(`CRC mismatch in chunk ${type} at offset ${offset}`);
    }
    chunks.push({ type, data: Buffer.from(bytes.subarray(dataStart, dataEnd)) });
    offset = crcEnd;
  }
  if (chunks.length === 0) {
    fail("PNG contains no chunks");
  }

  // ---- 4. Chunk placement rules. ----
  const countOf = (type: string): number => chunks.filter((c) => c.type === type).length;
  if (chunks[0].type !== "IHDR") {
    fail(`first chunk must be IHDR, found ${chunks[0].type}`);
  }
  if (countOf("IHDR") !== 1) {
    fail(`expected exactly one IHDR chunk, found ${countOf("IHDR")}`);
  }
  if (chunks[chunks.length - 1].type !== "IEND") {
    fail(`last chunk must be IEND, found ${chunks[chunks.length - 1].type}`);
  }
  if (countOf("IEND") !== 1) {
    fail(`expected exactly one IEND chunk, found ${countOf("IEND")}`);
  }
  const idatChunks = chunks.filter((c) => c.type === "IDAT");
  if (idatChunks.length < 1) {
    fail("PNG contains no IDAT chunk");
  }
  for (const chunk of idatChunks) {
    if (chunk.data.length === 0) {
      fail("PNG contains an empty IDAT chunk");
    }
  }

  // ---- 5. IHDR contents. ----
  const ihdr = chunks[0].data;
  if (ihdr.length !== 13) {
    fail(`IHDR chunk must be 13 bytes, found ${ihdr.length}`);
  }
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr[8];
  const colourType = ihdr[9];
  const compressionMethod = ihdr[10];
  const filterMethod = ihdr[11];
  const interlaceMethod = ihdr[12];

  if (width === 0 || width > 1024) {
    fail(`image width ${width} is outside the allowed range 1..1024`);
  }
  if (height === 0 || height > 1024) {
    fail(`image height ${height} is outside the allowed range 1..1024`);
  }
  if (bitDepth !== 8) {
    fail(`bit depth must be 8, found ${bitDepth}`);
  }
  if (!(colourType in CHANNELS_BY_COLOUR_TYPE)) {
    fail(`unsupported colour type ${colourType} (expected 2, 3, or 6)`);
  }
  if (colourType === 3 && countOf("PLTE") !== 1) {
    fail(`palette image (colour type 3) must have exactly one PLTE chunk, found ${countOf("PLTE")}`);
  }
  if (colourType === 3) {
    const plte = chunks.find((c) => c.type === "PLTE")!.data;
    if (plte.length === 0 || plte.length % 3 !== 0) {
      fail(`PLTE chunk must hold whole RGB triples, found ${plte.length} bytes`);
    }
  }
  if (compressionMethod !== 0) {
    fail(`compression method must be 0, found ${compressionMethod}`);
  }
  if (filterMethod !== 0) {
    fail(`filter method must be 0, found ${filterMethod}`);
  }
  if (interlaceMethod !== 0 && interlaceMethod !== 1) {
    fail(`interlace method must be 0 or 1, found ${interlaceMethod}`);
  }

  // ---- 6. Decode the pixel data and check its shape. ----
  const channels = CHANNELS_BY_COLOUR_TYPE[colourType];
  const idatPayload = Buffer.concat(idatChunks.map((c) => c.data));
  let raw: Buffer;
  try {
    raw = inflateSync(idatPayload);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`IDAT data does not inflate: ${detail}`);
  }
  const rowBytes = 1 + width * channels;
  const expectedRawBytes = height * rowBytes;
  if (raw.length !== expectedRawBytes) {
    fail(
      `inflated image data is ${raw.length} bytes, expected ${expectedRawBytes} ` +
        `(${height} rows of ${rowBytes} bytes)`,
    );
  }
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * rowBytes];
    if (filter < 0 || filter > 4) {
      fail(`scanline ${row} has invalid filter byte ${filter} (expected 0..4)`);
    }
  }

  // ---- 7. Copy byte-for-byte and confirm the copy matches. ----
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputPath, bytes);
  const written = readFileSync(outputPath);
  if (!written.equals(bytes)) {
    fail(`output file ${outputPath} does not match the entry image`);
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(
    `${outputPath} ${bytes.length} bytes ${width}x${height} sha256=${sha256}`,
  );
}

main();
