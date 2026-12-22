// Small glTF JSON + binary buffer builder shared by the model converters
// (PMX and UnityPackage). Accessors are appended to a growing BIN payload with
// 4-byte alignment, mirroring how the glTF spec lays out buffer views.

export const COMPONENT = {
  UNSIGNED_SHORT: 5123,
  UNSIGNED_INT: 5125,
  FLOAT: 5126,
} as const;

export const ATTR = 34962; // ARRAY_BUFFER
export const ELEMENT = 34963; // ELEMENT_ARRAY_BUFFER

export class GltfBuilder {
  json: Record<string, any>;
  private chunks: Uint8Array[] = [];
  private length = 0;

  constructor(json: Record<string, any>) {
    this.json = json;
  }

  get byteLength(): number {
    return this.length;
  }

  addView(bytes: Uint8Array, target?: number): number {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad > 0) {
      this.chunks.push(new Uint8Array(pad));
      this.length += pad;
    }
    const offset = this.length;
    this.chunks.push(bytes);
    this.length += bytes.length;
    const views: any[] = (this.json.bufferViews ??= []);
    views.push({
      buffer: 0,
      byteOffset: offset,
      byteLength: bytes.length,
      ...(target !== undefined ? { target } : {}),
    });
    return views.length - 1;
  }

  addAccessor(
    data: Float32Array | Uint16Array | Uint32Array,
    componentType: number,
    type: string,
    count: number,
    extra: Record<string, any> = {},
    target?: number,
  ): number {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const view = this.addView(bytes, target);
    const accessors: any[] = (this.json.accessors ??= []);
    accessors.push({ bufferView: view, componentType, count, type, ...extra });
    return accessors.length - 1;
  }

  addImage(png: Uint8Array): number {
    const view = this.addView(png);
    const images: any[] = (this.json.images ??= []);
    images.push({ bufferView: view, mimeType: 'image/png' });
    return images.length - 1;
  }

  finish(): Uint8Array {
    const pad = (4 - (this.length % 4)) % 4;
    const out = new Uint8Array(this.length + pad);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}
