import { promisify } from "node:util";
import { deflate, inflate } from "node:zlib";
import type { ReviewSession } from "@rip4/review";

const compress = promisify(deflate);
const decompress = promisify(inflate);
/**
 * Preview budgets, sized for game textures: a 4096 x 4096 RGBA PNG (16
 * megapixels) fits, as does a long strip up to 8192 pixels on a side. The
 * re-encoded PNG keeps the decoded scanlines, so its size follows the pixel
 * count, not the input's compression.
 */
export const MAX_IMAGE_INPUT = 32 * 1024 * 1024;
export const MAX_IMAGE_OUTPUT = 48 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8192;
export const MAX_IMAGE_PIXELS = 4096 * 4096;
/** What the preview accepts, in words, for the window to show beside it. */
export const IMAGE_PREVIEW_LIMITS =
  "Static 8-bit PNG or uncompressed 24/32-bit BMP, up to 8192 pixels a side, " +
  "16 megapixels and 32 MiB.";
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const table = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, payload: Buffer): Buffer {
  const result = Buffer.allocUnsafe(payload.length + 12);
  result.writeUInt32BE(payload.length);
  result.write(type, 4, "ascii");
  payload.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, 8 + payload.length)), 8 + payload.length);
  return result;
}

export interface RasterPreview {
  readonly mime: "image/png";
  readonly width: number;
  readonly height: number;
  readonly base64: string;
}

async function canonicalBitmap(file: Buffer, signal?: AbortSignal): Promise<RasterPreview> {
  const fail = () => {
    throw new Error(`Unsupported or malformed uncompressed BMP. ${IMAGE_PREVIEW_LIMITS}`);
  };
  if (
    file.length < 54 ||
    file.readUInt32LE(2) !== file.length ||
    file.readUInt16LE(6) !== 0 ||
    file.readUInt16LE(8) !== 0 ||
    file.readUInt32LE(14) !== 40 ||
    file.readUInt16LE(26) !== 1 ||
    file.readUInt32LE(30) !== 0
  )
    return fail();
  const width = file.readInt32LE(18),
    signedHeight = file.readInt32LE(22),
    height = Math.abs(signedHeight);
  const channels = file.readUInt16LE(28) / 8;
  const start = file.readUInt32LE(10),
    stride = Math.ceil((width * channels) / 4) * 4;
  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS ||
    ![3, 4].includes(channels) ||
    start !== 54 ||
    start + stride * height !== file.length
  )
    return fail();
  const output = Buffer.alloc((width * 3 + 1) * height);
  for (let row = 0; row < height; row++) {
    signal?.throwIfAborted();
    const from = start + stride * (signedHeight > 0 ? height - 1 - row : row),
      to = row * (width * 3 + 1) + 1;
    for (let col = 0; col < width; col++) {
      const offset = from + col * channels,
        dst = to + col * 3;
      output[dst] = file[offset + 2]!;
      output[dst + 1] = file[offset + 1]!;
      output[dst + 2] = file[offset]!;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return emitRaster(width, height, header, output, undefined, undefined, signal);
}
async function emitRaster(
  width: number,
  height: number,
  header: Buffer,
  decoded: Buffer,
  palette?: Buffer,
  transparency?: Buffer,
  signal?: AbortSignal,
): Promise<RasterPreview> {
  const image = await compress(decoded);
  signal?.throwIfAborted();
  const output = Buffer.concat([
    PNG,
    chunk("IHDR", header),
    ...(palette ? [chunk("PLTE", palette)] : []),
    ...(transparency ? [chunk("tRNS", transparency)] : []),
    chunk("IDAT", image),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  if (output.length > MAX_IMAGE_OUTPUT) throw new Error("Image exceeds the preview output budget");
  return { mime: "image/png", width, height, base64: output.toString("base64") };
}

/**
 * Verify PNG signature/checksums, validate bounded encoded scanlines, and rebuild
 * a single-frame PNG with only image-critical chunks. Never hand the renderer
 * original metadata, a file URL, arbitrary MIME, or an unbounded raster.
 */
export async function canonicalRaster(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<RasterPreview> {
  signal?.throwIfAborted();
  if (bytes.byteLength > MAX_IMAGE_INPUT)
    throw new Error(`Image exceeds the preview input budget. ${IMAGE_PREVIEW_LIMITS}`);
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file[0] === 0x42 && file[1] === 0x4d) return canonicalBitmap(file, signal);
  if (!file.subarray(0, PNG.length).equals(PNG))
    throw new Error("Only static PNG or uncompressed BMP previews are supported");
  let header: Buffer | undefined, palette: Buffer | undefined, transparency: Buffer | undefined;
  const idat: Buffer[] = [];
  let width = 0,
    height = 0,
    channels = 0,
    color = 0,
    end = false,
    passedData = false;
  let chunks = 0;
  for (let offset = PNG.length; offset < file.length;) {
    if (offset + 12 > file.length || ++chunks > 256 || end)
      throw new Error("Malformed PNG chunk layout");
    const length = file.readUInt32BE(offset);
    const next = offset + 12 + length;
    const name = file.toString("ascii", offset + 4, offset + 8);
    if (
      next > file.length ||
      !/^[A-Za-z]{4}$/.test(name) ||
      crc32(file.subarray(offset + 4, next - 4)) !== file.readUInt32BE(next - 4)
    )
      throw new Error("Invalid PNG chunk or checksum");
    const data = file.subarray(offset + 8, next - 4);
    if (!header && name !== "IHDR") throw new Error("Missing PNG header");
    if (idat.length && name !== "IDAT") passedData = true;
    switch (name) {
      case "IHDR":
        if (header || length !== 13) throw new Error("Invalid PNG header");
        header = data;
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        color = data[9]!;
        channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color] ?? 0;
        if (
          !width ||
          !height ||
          width > MAX_IMAGE_DIMENSION ||
          height > MAX_IMAGE_DIMENSION ||
          width * height > MAX_IMAGE_PIXELS ||
          !channels ||
          data[8] !== 8 ||
          data[10] !== 0 ||
          data[11] !== 0 ||
          data[12] !== 0
        )
          throw new Error(
            `Unsupported PNG dimensions, color depth, or interlace. ${IMAGE_PREVIEW_LIMITS}`,
          );
        break;
      case "PLTE":
        if (
          palette ||
          idat.length ||
          transparency ||
          color === 0 ||
          color === 4 ||
          !length ||
          length > 768 ||
          length % 3
        )
          throw new Error("Invalid PNG palette");
        palette = data;
        break;
      case "tRNS":
        if (
          transparency ||
          idat.length ||
          !(
            (color === 0 && length === 2) ||
            (color === 2 && length === 6) ||
            (color === 3 && palette && length > 0 && length <= palette.length / 3)
          )
        )
          throw new Error("Invalid PNG transparency");
        transparency = data;
        break;
      case "IDAT":
        if (passedData || (color === 3 && !palette))
          throw new Error("Invalid PNG image data layout");
        idat.push(data);
        break;
      case "IEND":
        if (length || !idat.length) throw new Error("Invalid PNG end marker");
        end = true;
        break;
      case "acTL":
      case "fcTL":
      case "fdAT":
        throw new Error("Animated PNG is not previewable");
      default:
        if (/^[A-Z]/.test(name)) throw new Error("Unknown critical PNG chunk");
    }
    offset = next;
  }
  if (!end || !header) throw new Error("Truncated PNG");
  const stride = 1 + width * channels;
  const expected = stride * height;
  const decoded = await decompress(Buffer.concat(idat), { maxOutputLength: expected });
  signal?.throwIfAborted();
  if (decoded.length !== expected) throw new Error("Invalid PNG image size");
  for (let i = 0; i < decoded.length; i += stride)
    if (decoded[i]! > 4) throw new Error("Unsupported PNG scanline filter");
  return emitRaster(width, height, header, decoded, palette, transparency, signal);
}

export async function loadReviewRaster(
  session: ReviewSession,
  key: string,
  signal: AbortSignal,
  approvedRoot?: string,
): Promise<{ before?: RasterPreview; after?: RasterPreview }> {
  const file = session.files.find((item) => item.identity.key === key);
  if (!file || !/\.(?:png|bmp)$/i.test(file.identity.path))
    throw new Error(`Only PNG and BMP files have an image preview. ${IMAGE_PREVIEW_LIMITS}`);
  const pair = await session.previewBytes(key, signal, MAX_IMAGE_INPUT, approvedRoot);
  const [before, after] = await Promise.all([
    pair.before && canonicalRaster(pair.before, signal),
    pair.after && canonicalRaster(pair.after, signal),
  ]);
  return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
}
