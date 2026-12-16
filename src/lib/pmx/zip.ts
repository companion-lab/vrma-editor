// Minimal ZIP archive writer (store method, no compression).
//
// PMX files reference textures by relative path, so a PMX export ships as a
// ZIP holding the .pmx plus its texture files. Compression is not worth a
// dependency here: textures are already compressed PNG/JPEG, and the PMX
// binary barely shrinks. File names are written as UTF-8 (flag bit 11).

export interface ZipEntry {
  /** Archive-relative path, forward slashes (e.g. "textures/face.png"). */
  path: string;
  bytes: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Fixed DOS timestamp (1980-01-01 00:00) keeps archives byte-for-byte
// reproducible; the date is not meaningful for exported files.
const DOS_TIME = 0;
const DOS_DATE = 0x0021;

export function createZip(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const prepared = entries.map((entry) => {
    const name = encoder.encode(entry.path.replace(/\\/g, '/'));
    return { name, bytes: entry.bytes, crc: crc32(entry.bytes) };
  });

  const localSize = prepared.reduce(
    (n, e) => n + 30 + e.name.length + e.bytes.length,
    0,
  );
  const centralSize = prepared.reduce((n, e) => n + 46 + e.name.length, 0);
  const total = localSize + centralSize + 22;

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;

  const u16 = (v: number) => {
    view.setUint16(offset, v, true);
    offset += 2;
  };
  const u32 = (v: number) => {
    view.setUint32(offset, v >>> 0, true);
    offset += 4;
  };
  const raw = (bytes: Uint8Array) => {
    out.set(bytes, offset);
    offset += bytes.length;
  };

  const localOffsets: number[] = [];
  for (const entry of prepared) {
    localOffsets.push(offset);
    u32(0x04034b50); // local file header
    u16(20); // version needed
    u16(0x0800); // UTF-8 names
    u16(0); // store
    u16(DOS_TIME);
    u16(DOS_DATE);
    u32(entry.crc);
    u32(entry.bytes.length);
    u32(entry.bytes.length);
    u16(entry.name.length);
    u16(0); // extra length
    raw(entry.name);
    raw(entry.bytes);
  }

  const centralOffset = offset;
  prepared.forEach((entry, i) => {
    u32(0x02014b50); // central directory header
    u16(20); // version made by
    u16(20); // version needed
    u16(0x0800);
    u16(0);
    u16(DOS_TIME);
    u16(DOS_DATE);
    u32(entry.crc);
    u32(entry.bytes.length);
    u32(entry.bytes.length);
    u16(entry.name.length);
    u16(0); // extra
    u16(0); // comment
    u16(0); // disk number
    u16(0); // internal attributes
    u32(0); // external attributes
    u32(localOffsets[i]);
    raw(entry.name);
  });

  const centralSizeActual = offset - centralOffset;
  u32(0x06054b50); // end of central directory
  u16(0);
  u16(0);
  u16(prepared.length);
  u16(prepared.length);
  u32(centralSizeActual);
  u32(centralOffset);
  u16(0); // comment length

  return out;
}
