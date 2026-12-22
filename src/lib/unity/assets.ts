// Index of the assets inside a .unitypackage, keyed by GUID (what Unity
// references use) and by project path (what users see).

import type { UnityPackageEntry } from './package';

export interface UnityAsset {
  guid: string;
  pathname: string;
  /** Lowercase extension without the dot ('' for folders). */
  ext: string;
  data: Uint8Array | null;
  meta: string | null;
}

export interface UnityAssetIndex {
  byGuid: Map<string, UnityAsset>;
  byPath: Map<string, UnityAsset>;
  all: UnityAsset[];
}

export function indexUnityPackage(entries: UnityPackageEntry[]): UnityAssetIndex {
  const byGuid = new Map<string, UnityAsset>();
  const byPath = new Map<string, UnityAsset>();
  const all: UnityAsset[] = [];
  for (const entry of entries) {
    const ext = /\.([^./\\]+)$/.exec(entry.pathname)?.[1]?.toLowerCase() ?? '';
    const asset: UnityAsset = {
      guid: entry.guid,
      pathname: entry.pathname,
      ext,
      data: entry.asset,
      meta: entry.meta,
    };
    // The directory name is the GUID in practice, but the meta file is the
    // authoritative source when present.
    const metaGuid = entry.meta ? /^guid:\s*([0-9a-fA-F]+)/m.exec(entry.meta)?.[1] : undefined;
    for (const guid of new Set([entry.guid, metaGuid].filter((g): g is string => !!g))) {
      byGuid.set(guid.toLowerCase(), asset);
    }
    if (entry.pathname) byPath.set(entry.pathname, asset);
    all.push(asset);
  }
  return { byGuid, byPath, all };
}

export function assetText(asset: UnityAsset): string {
  if (!asset.data) throw new Error(`Unity asset "${asset.pathname}" has no data`);
  return new TextDecoder().decode(asset.data);
}

/** Unity class id of a serialized asset (first YAML document header). */
export function assetClassId(asset: UnityAsset): number | null {
  if (!asset.data) return null;
  const head = new TextDecoder().decode(asset.data.subarray(0, 256));
  const match = /^--- !u!(\d+) &/m.exec(head);
  return match ? Number(match[1]) : null;
}
