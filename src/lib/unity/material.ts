// Parser for Unity Material assets (class id 21, YAML form). Only the
// properties that map onto glTF/VRM materials are read; shader-specific ones
// (lilToon, MToon, URP Lit…) are ignored.

import { splitUnityYaml, unityBlock, unityInlineMap, unityScalar, unityRef, type UnityDocument } from './yaml';

export interface UnityMaterial {
  name: string;
  /** GUID of the albedo texture, if any. */
  mainTexture: string | null;
  color: [number, number, number, number];
  emissive: [number, number, number];
  emissionMap: string | null;
  cutoff: number;
  doubleSided: boolean;
  alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
}

// Common albedo property names across Unity shaders, in priority order.
const MAIN_TEXTURE_KEYS = [
  '_MainTex',
  '_BaseMap',
  '_BaseColorMap',
  '_MainColorTex',
  '_Albedo',
  '_Diffuse',
  '_Texture',
];
const COLOR_KEYS = ['_Color', '_BaseColor', '_MainColor'];
const EMISSION_COLOR_KEYS = ['_EmissionColor', '_EmissiveColor'];
const EMISSION_TEXTURE_KEYS = ['_EmissionMap', '_EmissiveMap'];

function parseList(lines: string[], onEntry: (name: string, lines: string[]) => void): void {
  let name: string | null = null;
  let entryLines: string[] = [];
  const flush = () => {
    if (name !== null) onEntry(name, entryLines);
  };
  for (const line of lines) {
    const text = line.trim();
    if (text.startsWith('- ')) {
      flush();
      const match = /^-\s*([^:]+):\s*(.*)$/.exec(text);
      name = match ? match[1].trim() : null;
      entryLines = match && match[2] ? [match[2]] : [];
    } else if (name !== null) {
      entryLines.push(text);
    }
  }
  flush();
}

function color4(text: string | null): [number, number, number, number] | null {
  if (!text) return null;
  const map = unityInlineMap(text);
  if (map.r === undefined) return null;
  return [Number(map.r), Number(map.g ?? 0), Number(map.b ?? 0), Number(map.a ?? 1)];
}

export function parseUnityMaterial(text: string, doc?: UnityDocument): UnityMaterial {
  const document = doc ?? splitUnityYaml(text).find((d) => d.classId === 21);
  if (!document) throw new Error('Not a Unity Material asset');
  const body = document.body;

  const textures = new Map<string, string>();
  parseList(unityBlock(body, 'm_TexEnvs'), (name, lines) => {
    for (const line of lines) {
      if (!line.startsWith('m_Texture:')) continue;
      const guid = unityRef(line.slice('m_Texture:'.length))?.guid;
      if (guid) textures.set(name, guid);
    }
  });

  const colors = new Map<string, [number, number, number, number]>();
  parseList(unityBlock(body, 'm_Colors'), (name, lines) => {
    const value = color4(lines[0] ?? null);
    if (value) colors.set(name, value);
  });

  const floats = new Map<string, number>();
  parseList(unityBlock(body, 'm_Floats'), (name, lines) => {
    const value = Number(lines[0]);
    if (Number.isFinite(value)) floats.set(name, value);
  });

  const firstOf = <T>(map: Map<string, T>, keys: string[]): T | undefined => {
    for (const key of keys) {
      const value = map.get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  };

  const renderQueue = Number(unityScalar(body, 'm_CustomRenderQueue') ?? 2000);
  const renderType = unityScalar(body, 'RenderType') ?? '';
  const cull = floats.get('_Cull') ?? floats.get('_CullMode');
  const cutoff = floats.get('_Cutoff') ?? 0.5;
  const color = firstOf(colors, COLOR_KEYS) ?? [1, 1, 1, 1];

  let alphaMode: UnityMaterial['alphaMode'] = 'OPAQUE';
  if (renderType === 'Transparent' || renderQueue >= 3000) alphaMode = 'BLEND';
  else if (renderType === 'TransparentCutout' || (floats.get('_AlphaClip') ?? 0) > 0) alphaMode = 'MASK';

  const emission = firstOf(colors, EMISSION_COLOR_KEYS);

  return {
    name: unityScalar(body, 'm_Name') ?? 'Material',
    mainTexture: firstOf(textures, MAIN_TEXTURE_KEYS) ?? null,
    color,
    emissive: emission ? [emission[0], emission[1], emission[2]] : [0, 0, 0],
    emissionMap: firstOf(textures, EMISSION_TEXTURE_KEYS) ?? null,
    cutoff,
    doubleSided: cull === 0,
    alphaMode,
  };
}
