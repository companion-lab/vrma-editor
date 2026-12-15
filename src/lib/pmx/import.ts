// Glue between the PMX converter and the editor's model-loading flow: turns a
// set of picked files (a .pmx plus its texture files) or a library URL into
// ready-to-load VRM bytes, decoding textures on the way.

import { convertPmxToVrm, type PmxTexture } from './convert';
import { parsePmx } from './parse';
import { decodeTextureFile, decodeTextureToPng } from './textures';

export interface PmxImportResult {
  buffer: ArrayBuffer;
  /** Suggested model name for the editor (file name with .vrm). */
  name: string;
  texturesFound: number;
  texturesReferenced: number;
  /** Referenced texture paths that were not provided or could not be decoded. */
  missingTextures: string[];
}

function baseName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '');
}

function isPmx(name: string): boolean {
  return /\.pmx$/i.test(name);
}

function normalizedPath(path: string): string {
  // NFC matters on macOS: file names are commonly stored decomposed (NFD)
  // while PMX stores composed Japanese characters (e.g. ボ vs ホ + ゙).
  return path.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC').toLowerCase();
}

/** Pick a texture file by full relative path first, then by file name. */
function findFile(files: File[], texturePath: string): File | undefined {
  const wanted = normalizedPath(texturePath);
  const wantedBase = wanted.split('/').pop() ?? wanted;
  const exact = files.find((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    return normalizedPath(rel) === wanted || normalizedPath(file.name) === wanted;
  });
  if (exact) return exact;
  const byBase = files.find((file) => normalizedPath(file.name) === wantedBase);
  if (byBase) return byBase;
  // Last resort: same stem with a different extension (.tga vs .png…), but
  // only when unambiguous.
  const wantedStem = wantedBase.replace(/\.[^.]+$/, '');
  const stemMatches = files.filter(
    (file) => normalizedPath(file.name).replace(/\.[^.]+$/, '') === wantedStem,
  );
  return stemMatches.length === 1 ? stemMatches[0] : undefined;
}

async function decodeTextures(
  paths: string[],
  getFile: (path: string) => File | undefined,
): Promise<Map<string, PmxTexture>> {
  const textures = new Map<string, PmxTexture>();
  for (const path of new Set(paths)) {
    const file = getFile(path);
    if (!file) continue;
    try {
      const decoded = await decodeTextureFile(file);
      if (decoded) textures.set(path, decoded);
    } catch (err) {
      console.warn(`PMX texture "${path}" could not be decoded`, err);
    }
  }
  return textures;
}

/** Convert a picked .pmx (plus any texture files picked with it) to VRM bytes. */
export async function importPmxFiles(files: File[]): Promise<PmxImportResult> {
  const pmxFile = files.find((file) => isPmx(file.name));
  if (!pmxFile) throw new Error('No .pmx file was selected');
  const bytes = await pmxFile.arrayBuffer();
  const pmx = parsePmx(bytes);
  const referenced = [...new Set(pmx.textures)];
  const textures = await decodeTextures(pmx.textures, (path) => findFile(files, path));
  const buffer = convertPmxToVrm(bytes, { textures });
  return {
    buffer,
    name: `${baseName(pmxFile.name)}.vrm`,
    texturesFound: textures.size,
    texturesReferenced: referenced.length,
    missingTextures: referenced.filter((path) => !textures.has(path)),
  };
}

/** Convert a .pmx served from a URL (model library), fetching textures
 *  relative to the PMX file. */
export async function importPmxFromUrl(url: string, name: string): Promise<PmxImportResult> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${name}`);
  const bytes = await res.arrayBuffer();
  const pmx = parsePmx(bytes);
  const base = new URL(url, window.location.href);
  const textures = new Map<string, PmxTexture>();
  const referenced = [...new Set(pmx.textures)];
  for (const path of referenced) {
    try {
      const texUrl = new URL(normalizedPath(path), base);
      const texRes = await fetch(texUrl);
      if (!texRes.ok) continue;
      const decoded = await decodeTextureToPng(new Uint8Array(await texRes.arrayBuffer()), path);
      if (decoded) textures.set(path, decoded);
    } catch (err) {
      console.warn(`PMX texture "${path}" could not be loaded`, err);
    }
  }
  const buffer = convertPmxToVrm(bytes, { textures });
  return {
    buffer,
    name: `${baseName(name)}.vrm`,
    texturesFound: textures.size,
    texturesReferenced: referenced.length,
    missingTextures: referenced.filter((path) => !textures.has(path)),
  };
}
