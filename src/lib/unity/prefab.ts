// Parser for Unity prefabs: the GameObject/Transform hierarchy plus the
// SkinnedMeshRenderers that reference meshes, materials and bones.

import {
  splitUnityYaml,
  unityBlock,
  unityInlineMap,
  unityScalar,
  unityRef,
  type UnityRef,
} from './yaml';

export interface UnityTransform {
  fileId: string;
  gameObject: string;
  name: string;
  father: string | null;
  children: string[];
  position: [number, number, number];
  rotation: [number, number, number, number]; // x, y, z, w (Unity space)
  scale: [number, number, number];
}

export interface UnitySkinnedRenderer {
  fileId: string;
  gameObject: string;
  enabled: boolean;
  mesh: UnityRef | null;
  materials: UnityRef[];
  bones: string[];
  rootBone: string | null;
  blendShapeWeights: number[];
}

export interface UnityPrefab {
  name: string;
  transforms: Map<string, UnityTransform>;
  gameObjects: Map<string, { name: string; active: boolean }>;
  renderers: UnitySkinnedRenderer[];
  /** Transform file ids without a parent (or whose parent is missing). */
  roots: string[];
}

function vec3(text: string | null, fallback: [number, number, number]): [number, number, number] {
  if (!text) return fallback;
  const map = unityInlineMap(text);
  return [Number(map.x ?? fallback[0]), Number(map.y ?? fallback[1]), Number(map.z ?? fallback[2])];
}

function quat(text: string | null): [number, number, number, number] {
  if (!text) return [0, 0, 0, 1];
  const map = unityInlineMap(text);
  return [Number(map.x ?? 0), Number(map.y ?? 0), Number(map.z ?? 0), Number(map.w ?? 1)];
}

function refLines(lines: string[]): UnityRef[] {
  return lines
    .map((line) => unityRef(line.replace(/^-\s*/, '')))
    .filter((ref): ref is UnityRef => !!ref);
}

function numberLines(lines: string[]): number[] {
  return lines
    .map((line) => /^-\s*(.*)$/.exec(line.trim())?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
}

export function parseUnityPrefab(text: string): UnityPrefab {
  const docs = splitUnityYaml(text);
  const gameObjects = new Map<string, { name: string; active: boolean }>();
  const transforms = new Map<string, UnityTransform>();
  const renderers: UnitySkinnedRenderer[] = [];

  for (const doc of docs) {
    if (doc.classId === 1) {
      gameObjects.set(doc.fileId, {
        name: unityScalar(doc.body, 'm_Name') ?? `GameObject_${doc.fileId}`,
        active: unityScalar(doc.body, 'm_IsActive') !== '0',
      });
    } else if (doc.classId === 4 || doc.classId === 224) {
      const father = unityRef(unityScalar(doc.body, 'm_Father'))?.fileId ?? null;
      transforms.set(doc.fileId, {
        fileId: doc.fileId,
        gameObject: unityRef(unityScalar(doc.body, 'm_GameObject'))?.fileId ?? '',
        name: '',
        father: father && father !== '0' ? father : null,
        children: refLines(unityBlock(doc.body, 'm_Children')).map((ref) => ref.fileId),
        position: vec3(unityScalar(doc.body, 'm_LocalPosition'), [0, 0, 0]),
        rotation: quat(unityScalar(doc.body, 'm_LocalRotation')),
        scale: vec3(unityScalar(doc.body, 'm_LocalScale'), [1, 1, 1]),
      });
    } else if (doc.classId === 137) {
      renderers.push({
        fileId: doc.fileId,
        gameObject: unityRef(unityScalar(doc.body, 'm_GameObject'))?.fileId ?? '',
        enabled: unityScalar(doc.body, 'm_Enabled') !== '0',
        mesh: unityRef(unityScalar(doc.body, 'm_Mesh')),
        materials: refLines(unityBlock(doc.body, 'm_Materials')),
        bones: refLines(unityBlock(doc.body, 'm_Bones')).map((ref) => ref.fileId),
        rootBone: unityRef(unityScalar(doc.body, 'm_RootBone'))?.fileId ?? null,
        blendShapeWeights: numberLines(unityBlock(doc.body, 'm_BlendShapeWeights')),
      });
    }
  }

  for (const transform of transforms.values()) {
    transform.name =
      gameObjects.get(transform.gameObject)?.name ?? `Transform_${transform.fileId}`;
  }

  const roots = [...transforms.values()]
    .filter((t) => !t.father || !transforms.has(t.father))
    .map((t) => t.fileId);

  const rootTransform = roots
    .map((id) => transforms.get(id)!)
    .sort((a, b) => b.children.length - a.children.length)[0];

  return {
    name: rootTransform?.name ?? 'Unity Avatar',
    transforms,
    gameObjects,
    renderers,
    roots,
  };
}
