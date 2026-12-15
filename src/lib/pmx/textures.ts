// Browser-side texture decoding for PMX imports.
//
// PMX files reference textures by relative path; real MMD models ship them as
// PNG/JPG/TGA/BMP (and occasionally DDS, or .sph/.spa sphere maps that are
// really BMP/TGA data with a renamed extension). This module decodes the
// common formats to RGBA and re-encodes them as PNG for embedding in the VRM.
// It needs a DOM (canvas), so it is only imported by UI code.

import type { PmxTexture, PmxTextureRamp } from './convert';

interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

type CanvasLike = HTMLCanvasElement | OffscreenCanvas;

function makeCanvas(width: number, height: number): CanvasLike {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function context2d(canvas: CanvasLike): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('2D canvas context is not available');
  return ctx;
}

async function encodePng(image: RgbaImage): Promise<Uint8Array | null> {
  const canvas = makeCanvas(image.width, image.height);
  const ctx = context2d(canvas);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0);
  let blob: Blob | null = null;
  if ('convertToBlob' in canvas) {
    blob = await canvas.convertToBlob({ type: 'image/png' });
  } else {
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  }
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

/** Alpha summary used to choose the glTF alpha mode: whether the image is
 *  transparent at all, and whether that transparency is a soft gradient
 *  (needs blending) or a hard cutout (alpha test renders it without the
 *  sorting artifacts of blended, double-sided geometry). */
function alphaStats(image: RgbaImage): {
  hasAlpha: boolean;
  softAlpha: boolean;
  opaqueFraction: number;
} {
  let nonOpaque = 0;
  let intermediate = 0;
  let opaque = 0;
  const pixels = image.data.length / 4;
  for (let i = 3; i < image.data.length; i += 4) {
    const alpha = image.data[i];
    if (alpha >= 250) {
      opaque++;
      continue;
    }
    nonOpaque++;
    if (alpha > 8 && alpha < 247) intermediate++;
  }
  return {
    hasAlpha: nonOpaque > 0,
    softAlpha: nonOpaque > 0 && intermediate / nonOpaque >= 0.75,
    opaqueFraction: pixels > 0 ? opaque / pixels : 1,
  };
}

const luminance = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * Profile the middle row of an image as if it were a toon ramp: the colors at
 * both ends and how sharply it steps between them. MMD toon textures are 1D
 * gradients indexed by the light term, so MToon (which cannot index a texture
 * by lighting) approximates them with a shade color plus a toony factor.
 * Regular color textures produce values that are simply never used.
 */
function rampStats(image: RgbaImage): PmxTextureRamp | undefined {
  const { width, height, data } = image;
  if (width < 2 || height < 1) return undefined;
  const row = Math.floor(height / 2);
  const sample = (x: number): [number, number, number] => {
    const i = (row * width + x) * 4;
    return [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
  };
  const average = (from: number, to: number): [number, number, number] => {
    const sum = [0, 0, 0];
    const count = Math.max(1, to - from);
    for (let x = from; x < to; x++) {
      const c = sample(x);
      sum[0] += c[0];
      sum[1] += c[1];
      sum[2] += c[2];
    }
    return [sum[0] / count, sum[1] / count, sum[2] / count];
  };
  const span = Math.max(1, Math.round(width * 0.08));
  const dark = average(0, span);
  const light = average(width - span, width);
  const darkLum = luminance(...dark);
  const lightLum = luminance(...light);
  let toony = 0.9;
  if (Math.abs(lightLum - darkLum) > 0.05) {
    let transition = 0;
    for (let x = 0; x < width; x++) {
      const t = (luminance(...sample(x)) - darkLum) / (lightLum - darkLum);
      if (t > 0.15 && t < 0.85) transition++;
    }
    toony = Math.min(1, Math.max(0.1, 1 - transition / width));
  }
  return { dark, light, toony };
}

// ---------------------------------------------------------------------------
// BMP
// ---------------------------------------------------------------------------

function decodeBmp(bytes: Uint8Array): RgbaImage | null {
  if (bytes.length < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null; // 'BM'
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  const dibSize = view.getUint32(14, true);
  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);
  if (width <= 0 || rawHeight === 0) return null;
  if (compression !== 0 && compression !== 3) return null;
  if (bpp !== 8 && bpp !== 24 && bpp !== 32) return null;

  const height = Math.abs(rawHeight);
  const bottomUp = rawHeight > 0;
  const stride = Math.floor((width * bpp + 31) / 32) * 4;
  const out = new Uint8ClampedArray(width * height * 4);
  const paletteOffset = 14 + dibSize;
  const paletteCount = bpp === 8 ? 256 : 0;

  for (let y = 0; y < height; y++) {
    const srcRow = pixelOffset + (bottomUp ? height - 1 - y : y) * stride;
    for (let x = 0; x < width; x++) {
      const outIndex = (y * width + x) * 4;
      if (bpp === 8) {
        const paletteIndex = bytes[srcRow + x];
        const p = paletteOffset + paletteIndex * 4;
        out[outIndex] = bytes[p + 2];
        out[outIndex + 1] = bytes[p + 1];
        out[outIndex + 2] = bytes[p];
        out[outIndex + 3] = 255;
      } else if (bpp === 24) {
        const p = srcRow + x * 3;
        out[outIndex] = bytes[p + 2];
        out[outIndex + 1] = bytes[p + 1];
        out[outIndex + 2] = bytes[p];
        out[outIndex + 3] = 255;
      } else {
        const p = srcRow + x * 4;
        out[outIndex] = bytes[p + 2];
        out[outIndex + 1] = bytes[p + 1];
        out[outIndex + 2] = bytes[p];
        out[outIndex + 3] = bytes[p + 3];
      }
    }
  }
  return { width, height, data: out };
}

// ---------------------------------------------------------------------------
// TGA
// ---------------------------------------------------------------------------

function decodeTga(bytes: Uint8Array): RgbaImage | null {
  if (bytes.length < 18) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idLength = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  const cmapFirst = view.getUint16(3, true);
  const cmapLength = view.getUint16(5, true);
  const cmapDepth = bytes[7];
  const width = view.getUint16(12, true);
  const height = view.getUint16(14, true);
  const bpp = bytes[16];
  const descriptor = bytes[17];
  if (width === 0 || height === 0) return null;
  const baseType = imageType & 0x07;
  const rle = (imageType & 0x08) !== 0;
  if (baseType !== 1 && baseType !== 2 && baseType !== 3) return null;
  if (bpp !== 8 && bpp !== 15 && bpp !== 16 && bpp !== 24 && bpp !== 32) return null;

  let offset = 18 + idLength;
  let palette: Uint8Array | null = null;
  if (colorMapType === 1 && cmapLength > 0) {
    const entryBytes = Math.ceil(cmapDepth / 8);
    palette = bytes.subarray(offset, offset + cmapLength * entryBytes);
    offset += cmapLength * entryBytes;
  }

  const pixelBytes = Math.ceil(bpp / 8);
  const total = width * height;
  const pixels = new Uint8Array(total * pixelBytes);
  if (rle) {
    let written = 0;
    while (written < total && offset < bytes.length) {
      const header = bytes[offset++];
      const count = (header & 0x7f) + 1;
      if (header & 0x80) {
        const pixel = bytes.subarray(offset, offset + pixelBytes);
        offset += pixelBytes;
        for (let i = 0; i < count && written < total; i++, written++) {
          pixels.set(pixel, written * pixelBytes);
        }
      } else {
        const chunk = count * pixelBytes;
        if (offset + chunk > bytes.length) break;
        pixels.set(bytes.subarray(offset, offset + chunk), written * pixelBytes);
        offset += chunk;
        written += count;
      }
    }
  } else {
    const chunk = Math.min(total * pixelBytes, bytes.length - offset);
    pixels.set(bytes.subarray(offset, offset + chunk));
  }

  const topOrigin = (descriptor & 0x20) !== 0;
  const out = new Uint8ClampedArray(total * 4);
  const readPixel = (index: number): [number, number, number, number] => {
    const p = index * pixelBytes;
    if (baseType === 3) return [pixels[p], pixels[p], pixels[p], 255];
    if (baseType === 1) {
      const entry = pixels[p];
      if (!palette) return [0, 0, 0, 255];
      const entryBytes = Math.ceil(cmapDepth / 8);
      const q = (entry - cmapFirst) * entryBytes;
      if (cmapDepth === 24) return [palette[q + 2], palette[q + 1], palette[q], 255];
      return [palette[q + 2], palette[q + 1], palette[q], palette[q + 3] ?? 255];
    }
    if (bpp === 24) return [pixels[p + 2], pixels[p + 1], pixels[p], 255];
    if (bpp === 32) return [pixels[p + 2], pixels[p + 1], pixels[p], pixels[p + 3]];
    // 15/16-bit ARGB1555
    const value = pixels[p] | (pixels[p + 1] << 8);
    const r = (value >> 10) & 0x1f;
    const g = (value >> 5) & 0x1f;
    const b = value & 0x1f;
    const a = bpp === 16 && value & 0x8000 ? 255 : 255;
    return [(r * 255) / 31, (g * 255) / 31, (b * 255) / 31, a];
  };

  for (let y = 0; y < height; y++) {
    const srcY = topOrigin ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = readPixel(srcY * width + x);
      const o = (y * width + x) * 4;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = a;
    }
  }
  return { width, height, data: out };
}

// ---------------------------------------------------------------------------
// DDS (uncompressed + DXT1/3/5)
// ---------------------------------------------------------------------------

function dxtColorBlock(
  bytes: Uint8Array,
  offset: number,
  out: Uint8ClampedArray,
  width: number,
  height: number,
  bx: number,
  by: number,
  forceFourColors: boolean,
): void {
  const c0 = bytes[offset] | (bytes[offset + 1] << 8);
  const c1 = bytes[offset + 2] | (bytes[offset + 3] << 8);
  const colors: [number, number, number, number][] = [];
  const expand = (c: number): [number, number, number, number] => [
    ((c >> 11) & 0x1f) * (255 / 31),
    ((c >> 5) & 0x3f) * (255 / 63),
    (c & 0x1f) * (255 / 31),
    255,
  ];
  colors.push(expand(c0));
  colors.push(expand(c1));
  if (c0 > c1 || forceFourColors) {
    colors.push([
      (2 * colors[0][0] + colors[1][0]) / 3,
      (2 * colors[0][1] + colors[1][1]) / 3,
      (2 * colors[0][2] + colors[1][2]) / 3,
      255,
    ]);
    colors.push([
      (colors[0][0] + 2 * colors[1][0]) / 3,
      (colors[0][1] + 2 * colors[1][1]) / 3,
      (colors[0][2] + 2 * colors[1][2]) / 3,
      255,
    ]);
  } else {
    colors.push([
      (colors[0][0] + colors[1][0]) / 2,
      (colors[0][1] + colors[1][1]) / 2,
      (colors[0][2] + colors[1][2]) / 2,
      255,
    ]);
    colors.push([0, 0, 0, 0]);
  }
  const bits = bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
  for (let py = 0; py < 4; py++) {
    for (let px = 0; px < 4; px++) {
      const x = bx + px;
      const y = by + py;
      if (x >= width || y >= height) continue;
      const code = (bits >> (2 * (py * 4 + px))) & 0x3;
      const color = colors[code];
      const o = (y * width + x) * 4;
      out[o] = color[0];
      out[o + 1] = color[1];
      out[o + 2] = color[2];
      out[o + 3] = color[3];
    }
  }
}

function decodeDds(bytes: Uint8Array): RgbaImage | null {
  if (bytes.length < 128) return null;
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'DDS ') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const height = view.getUint32(12, true);
  const width = view.getUint32(16, true);
  const fourCC = String.fromCharCode(bytes[84], bytes[85], bytes[86], bytes[87]);
  const rgbBitCount = view.getUint32(88, true);
  const rMask = view.getUint32(92, true);
  const gMask = view.getUint32(96, true);
  const bMask = view.getUint32(100, true);
  const aMask = view.getUint32(104, true);
  if (width === 0 || height === 0) return null;
  const out = new Uint8ClampedArray(width * height * 4);
  const data = 128;

  if (fourCC === 'DXT1' || fourCC === 'DXT3' || fourCC === 'DXT5') {
    const blockBytes = fourCC === 'DXT1' ? 8 : 16;
    const blocksX = Math.ceil(width / 4);
    const blocksY = Math.ceil(height / 4);
    let offset = data;
    for (let by = 0; by < blocksY; by++) {
      for (let bx = 0; bx < blocksX; bx++) {
        if (offset + blockBytes > bytes.length) return { width, height, data: out };
        if (fourCC === 'DXT1') {
          dxtColorBlock(bytes, offset, out, width, height, bx * 4, by * 4, false);
        } else if (fourCC === 'DXT3') {
          // 64-bit explicit alpha, then the color block.
          for (let py = 0; py < 4; py++) {
            const row = bytes[offset + py * 2] | (bytes[offset + py * 2 + 1] << 8);
            for (let px = 0; px < 4; px++) {
              const x = bx * 4 + px;
              const y = by * 4 + py;
              if (x >= width || y >= height) continue;
              const a = ((row >> (px * 4)) & 0xf) * 17;
              out[(y * width + x) * 4 + 3] = a;
            }
          }
          dxtColorBlock(bytes, offset + 8, out, width, height, bx * 4, by * 4, true);
        } else {
          // 64-bit interpolated alpha, then the color block.
          const a0 = bytes[offset];
          const a1 = bytes[offset + 1];
          const alphas = [a0, a1];
          if (a0 > a1) {
            for (let i = 1; i < 7; i++) alphas.push(((7 - i) * a0 + i * a1) / 7);
          } else {
            for (let i = 1; i < 5; i++) alphas.push(((5 - i) * a0 + i * a1) / 5);
            alphas.push(0, 255);
          }
          let alphaBits = 0n;
          for (let i = 0; i < 6; i++) alphaBits |= BigInt(bytes[offset + 2 + i]) << BigInt(8 * i);
          for (let py = 0; py < 4; py++) {
            for (let px = 0; px < 4; px++) {
              const x = bx * 4 + px;
              const y = by * 4 + py;
              if (x >= width || y >= height) continue;
              const code = Number((alphaBits >> BigInt(3 * (py * 4 + px))) & 7n);
              out[(y * width + x) * 4 + 3] = alphas[code];
            }
          }
          dxtColorBlock(bytes, offset + 8, out, width, height, bx * 4, by * 4, true);
        }
        offset += blockBytes;
      }
    }
    return { width, height, data: out };
  }

  if (fourCC === '\0\0\0\0' && rgbBitCount === 32) {
    const shift = (mask: number) => {
      if (mask === 0) return { shift: 0, bits: 0 };
      let s = 0;
      while (((mask >> s) & 1) === 0) s++;
      let bits = 0;
      while (((mask >> (s + bits)) & 1) === 1) bits++;
      return { shift: s, bits };
    };
    const r = shift(rMask);
    const g = shift(gMask);
    const b = shift(bMask);
    const a = shift(aMask);
    for (let i = 0; i < width * height; i++) {
      const value = view.getUint32(data + i * 4, true);
      const component = (c: { shift: number; bits: number }, fallback: number) =>
        c.bits === 0 ? fallback : ((value >> c.shift) & ((1 << c.bits) - 1)) * (255 / ((1 << c.bits) - 1));
      out[i * 4] = component(r, 0);
      out[i * 4 + 1] = component(g, 0);
      out[i * 4 + 2] = component(b, 0);
      out[i * 4 + 3] = component(a, 255);
    }
    return { width, height, data: out };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function sniffFormat(bytes: Uint8Array, nameHint: string): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 3)) === 'GIF') return 'gif';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes.length >= 4 && String.fromCharCode(...bytes.subarray(0, 4)) === 'DDS ') return 'dds';
  const ext = nameHint.toLowerCase().split('.').pop() ?? '';
  if (ext === 'tga' || ext === 'sph' || ext === 'spa') return 'tga';
  if (ext === 'bmp') return 'bmp';
  if (ext === 'dds') return 'dds';
  if (ext === 'png') return 'png';
  if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
  return null;
}

async function decodeViaBitmap(bytes: Uint8Array, mime: string): Promise<RgbaImage | null> {
  if (typeof createImageBitmap !== 'function') return null;
  try {
    const blob = new Blob([new Uint8Array(bytes)], { type: mime });
    const bitmap = await createImageBitmap(blob);
    // Read the dimensions before closing: a closed ImageBitmap reports 0×0.
    const width = bitmap.width;
    const height = bitmap.height;
    const canvas = makeCanvas(width, height);
    const ctx = context2d(canvas);
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    bitmap.close?.();
    return { width, height, data: imageData.data };
  } catch {
    return null;
  }
}

/** Decode one texture file to PNG bytes, or null if the format is unsupported. */
export async function decodeTextureToPng(
  bytes: Uint8Array,
  nameHint = '',
): Promise<PmxTexture | null> {
  const format = sniffFormat(bytes, nameHint);
  let image: RgbaImage | null = null;
  switch (format) {
    case 'bmp':
      image = decodeBmp(bytes);
      break;
    case 'tga':
      image = decodeTga(bytes);
      break;
    case 'dds':
      image = decodeDds(bytes);
      break;
    case 'png':
    case 'jpeg':
    case 'gif':
    case 'webp':
      image = await decodeViaBitmap(bytes, `image/${format}`);
      break;
    default:
      image = await decodeViaBitmap(bytes, 'image/png');
  }
  // A .sph/.spa or mislabelled file may still be a bitmap format underneath.
  if (!image) image = decodeBmp(bytes) ?? decodeTga(bytes) ?? decodeDds(bytes);
  if (!image) return null;
  const png = await encodePng(image);
  if (!png) return null;
  return { png, ...alphaStats(image), ramp: rampStats(image) };
}

export async function decodeTextureFile(file: File): Promise<PmxTexture | null> {
  return decodeTextureToPng(new Uint8Array(await file.arrayBuffer()), file.name);
}
