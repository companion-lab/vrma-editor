// .unitypackage support: the file is a gzipped tar archive whose entries are
// grouped per asset GUID:
//
//   <guid>/asset        raw bytes of the asset
//   <guid>/asset.meta   Unity .meta text (holds the GUID and importer settings)
//   <guid>/pathname     path of the asset inside the Unity project
//   <guid>/preview.png  thumbnail
//
// This module unpacks the archive in the browser and groups those entries.

export interface UnityPackageEntry {
  guid: string;
  /** Path inside the Unity project, e.g. "Assets/Model/Body.prefab". */
  pathname: string;
  /** Raw asset bytes (null for folder-only entries). */
  asset: Uint8Array | null;
  /** Text of asset.meta, if the package ships one. */
  meta: string | null;
  preview: Uint8Array | null;
}

const textDecoder = new TextDecoder();

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This browser cannot decompress .unitypackage files (DecompressionStream is not available)',
    );
  }
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface TarFile {
  name: string;
  data: Uint8Array;
}

/** Minimal ustar reader (Unity packages are plain tar inside the gzip). */
function parseTar(bytes: Uint8Array): TarFile[] {
  const files: TarFile[] = [];
  let offset = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;

  const field = (start: number, length: number): string => {
    const raw = textDecoder.decode(bytes.subarray(offset + start, offset + start + length));
    return raw.replace(/\0.*$/s, '').trim();
  };

  while (offset + 512 <= bytes.length) {
    // End of archive: a zero block.
    let zero = true;
    for (let i = 0; i < 512; i++) {
      if (bytes[offset + i] !== 0) {
        zero = false;
        break;
      }
    }
    if (zero) break;

    const name = field(0, 100);
    const size = parseInt(field(124, 12) || '0', 8) || 0;
    const type = field(156, 1) || '0';
    const prefix = field(345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const dataStart = offset + 512;
    const data = bytes.subarray(dataStart, Math.min(bytes.length, dataStart + size));
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'L') {
      longName = textDecoder.decode(data).replace(/\0.*$/s, '');
      continue;
    }
    if (type === 'x') {
      // POSIX extended header; only the path override matters here.
      const text = textDecoder.decode(data);
      const match = /(?:^|\n)\d+ path=([^\n]+)/.exec(text);
      if (match) paxPath = match[1];
      continue;
    }
    if (type === 'g') continue;
    if (type !== '0' && type !== '') continue; // regular files only

    files.push({ name: paxPath ?? longName ?? fullName, data });
    paxPath = null;
    longName = null;
  }
  return files;
}

/** Read a .unitypackage (or an already-unpacked tar) into one entry per GUID. */
export async function readUnityPackage(
  input: ArrayBuffer | Uint8Array,
): Promise<UnityPackageEntry[]> {
  let bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);

  const byGuid = new Map<string, UnityPackageEntry>();
  for (const file of parseTar(bytes)) {
    const slash = file.name.indexOf('/');
    if (slash <= 0) continue;
    const guid = file.name.slice(0, slash);
    const kind = file.name.slice(slash + 1);
    let entry = byGuid.get(guid);
    if (!entry) {
      entry = { guid, pathname: '', asset: null, meta: null, preview: null };
      byGuid.set(guid, entry);
    }
    if (kind === 'asset') entry.asset = file.data;
    else if (kind === 'asset.meta') entry.meta = textDecoder.decode(file.data).replace(/\0+$/, '');
    else if (kind === 'pathname') entry.pathname = textDecoder.decode(file.data).replace(/\0+$/, '').trim();
    else if (kind === 'preview.png') entry.preview = file.data;
  }
  return [...byGuid.values()].filter((entry) => entry.pathname || entry.asset);
}
