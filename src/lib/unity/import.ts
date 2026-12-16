// Glue between the UnityPackage parser/converter and the editor's model-loading
// flow: turns a picked .unitypackage into ready-to-load VRM bytes, decoding the
// textures its materials reference.

import { decodeTextureToPng } from '../pmx/textures';
import { assetClassId, assetText, indexUnityPackage, type UnityAsset } from './assets';
import { convertUnityAvatarToVrm, type UnityTexture } from './convert';
import { parseUnityMaterial, type UnityMaterial } from './material';
import { parseUnityMesh, type UnityMesh } from './mesh';
import { readUnityPackage } from './package';
import { parseUnityPrefab, type UnityPrefab } from './prefab';

export interface UnityImportResult {
  buffer: ArrayBuffer;
  /** Suggested model name for the editor (file name with .vrm). */
  name: string;
  texturesFound: number;
  texturesReferenced: number;
  /** Referenced textures that were not included or could not be decoded. */
  missingTextures: string[];
}

function baseName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '');
}

/** Pick the prefab that describes an avatar: the one with the most skinned
 *  renderers that reference a mesh. */
function findAvatarPrefab(assets: UnityAsset[]): { prefab: UnityPrefab; asset: UnityAsset } | null {
  let best: { prefab: UnityPrefab; asset: UnityAsset; score: number } | null = null;
  for (const asset of assets) {
    if (asset.ext !== 'prefab' || !asset.data) continue;
    try {
      const prefab = parseUnityPrefab(assetText(asset));
      const score = prefab.renderers.filter((renderer) => renderer.mesh?.guid).length;
      if (score > 0 && (!best || score > best.score)) best = { prefab, asset, score };
    } catch (err) {
      console.warn(`Unity prefab "${asset.pathname}" could not be parsed`, err);
    }
  }
  return best ? { prefab: best.prefab, asset: best.asset } : null;
}

/** Import a picked .unitypackage as a VRM. */
export async function importUnityPackageFiles(files: File[]): Promise<UnityImportResult> {
  const pkg = files.find((file) => /\.unitypackage$/i.test(file.name));
  if (!pkg) throw new Error('No .unitypackage file was selected');

  const entries = await readUnityPackage(await pkg.arrayBuffer());
  const index = indexUnityPackage(entries);
  const found = findAvatarPrefab(index.all);

  if (!found) {
    // Some packages ship an already-usable model next to the Unity assets.
    const ready = index.all.find((asset) => asset.data && /\.(vrm|glb)$/i.test(asset.pathname));
    if (ready?.data) {
      return {
        buffer: ready.data.slice().buffer as ArrayBuffer,
        name: `${baseName(pkg.name)}.vrm`,
        texturesFound: 0,
        texturesReferenced: 0,
        missingTextures: [],
      };
    }
    throw new Error('No avatar prefab or model was found in the .unitypackage');
  }

  const { prefab } = found;

  // Meshes referenced by the prefab's skinned renderers (parsed once each).
  const meshByGuid = new Map<string, UnityMesh>();
  for (const renderer of prefab.renderers) {
    const guid = renderer.mesh?.guid;
    if (!guid || meshByGuid.has(guid)) continue;
    const asset = index.byGuid.get(guid);
    if (!asset?.data || assetClassId(asset) !== 43) continue;
    try {
      meshByGuid.set(guid, parseUnityMesh(assetText(asset)));
    } catch (err) {
      console.warn(`Unity mesh "${asset.pathname}" could not be parsed`, err);
    }
  }

  // Materials used by those renderers, collecting the textures they point at.
  const materialByGuid = new Map<string, UnityMaterial>();
  const textureGuids = new Set<string>();
  for (const renderer of prefab.renderers) {
    for (const ref of renderer.materials) {
      const guid = ref.guid;
      if (!guid || materialByGuid.has(guid)) continue;
      const asset = index.byGuid.get(guid);
      if (!asset?.data || assetClassId(asset) !== 21) continue;
      const material = parseUnityMaterial(assetText(asset));
      materialByGuid.set(guid, material);
      if (material.mainTexture) textureGuids.add(material.mainTexture);
      if (material.emissionMap) textureGuids.add(material.emissionMap);
    }
  }

  // Decode the textures (needs a DOM: this module only runs in the browser).
  const textureByGuid = new Map<string, UnityTexture>();
  const missingTextures: string[] = [];
  for (const guid of textureGuids) {
    const asset = index.byGuid.get(guid);
    if (!asset?.data) {
      missingTextures.push(guid);
      continue;
    }
    try {
      const decoded = await decodeTextureToPng(asset.data, asset.pathname);
      if (decoded) textureByGuid.set(guid, decoded);
      else missingTextures.push(asset.pathname);
    } catch (err) {
      console.warn(`Unity texture "${asset.pathname}" could not be decoded`, err);
      missingTextures.push(asset.pathname);
    }
  }

  const buffer = convertUnityAvatarToVrm({
    name: pkg.name,
    prefab,
    meshByGuid,
    materialByGuid,
    textureByGuid,
  });

  return {
    buffer,
    name: `${baseName(pkg.name)}.vrm`,
    texturesFound: textureByGuid.size,
    texturesReferenced: textureGuids.size,
    missingTextures,
  };
}
