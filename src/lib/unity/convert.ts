// Unity avatar (prefab + serialized meshes) → VRM 1.0.
//
// The unitypackage importer produces an "avatar source": the prefab hierarchy,
// the meshes its renderers use, materials and decoded textures. This module
// compiles that into a VRM 1.0 GLB:
//
//   1. node hierarchy from the prefab transforms (Unity left-handed → glTF)
//   2. humanoid bone mapping from the Unity/VRM-conventional bone names
//   3. skinned meshes baked to world space (bind pose + weights), one skin each
//   4. materials with their albedo/emission textures
//   5. VRMC_vrm extension with humanoid + meta
//
// Skinning is baked at import time: vertices are transformed by
// boneWorld * bindPose into world space, so the inverse bind matrices are just
// the inverse of each joint's world matrix and the rest pose is exact.

import { writeGlb } from '../vrmedit/glb';
import { ATTR, COMPONENT, ELEMENT, GltfBuilder } from '../vrmedit/gltfBuilder';
import {
  compose,
  fromUnityMatrix,
  invert,
  multiply,
  transformNormal,
  transformPoint,
  type Mat4,
  type Vec3,
} from './math';
import type { UnityMesh } from './mesh';
import type { UnityMaterial } from './material';
import type { UnityPrefab } from './prefab';

/** Texture already decoded to PNG bytes (the importer decodes Unity images). */
export interface UnityTexture {
  png: Uint8Array;
  hasAlpha?: boolean;
  softAlpha?: boolean;
  opaqueFraction?: number;
}

export interface UnityAvatarSource {
  name: string;
  prefab: UnityPrefab;
  meshByGuid: Map<string, UnityMesh>;
  materialByGuid: Map<string, UnityMaterial>;
  textureByGuid: Map<string, UnityTexture>;
}

const REQUIRED_HUMANOID = [
  'hips',
  'spine',
  'head',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
];

function normalizeBoneName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_.\-()]+/g, '');
}

const FINGERS: { unity: string; vrm: string }[] = [
  { unity: 'thumb', vrm: 'Thumb' },
  { unity: 'index', vrm: 'Index' },
  { unity: 'middle', vrm: 'Middle' },
  { unity: 'ring', vrm: 'Ring' },
  { unity: 'pinky', vrm: 'Little' },
];

function humanoidCandidates(): Record<string, string[]> {
  const map: Record<string, string[]> = {
    hips: ['hips', 'hip', 'pelvis', 'lowerbody', '下半身', '腰'],
    spine: ['spine', '上半身'],
    chest: ['spine1', 'chest', '上半身2'],
    upperChest: ['spine2', 'upperchest', '上半身3'],
    neck: ['neck', '首'],
    head: ['head', '頭'],
    jaw: ['jaw', 'あご', '顎'],
    leftEye: ['lefteye', '左目'],
    rightEye: ['righteye', '右目'],
  };
  const sided: Record<string, [string[], string[]]> = {
    Shoulder: [['leftshoulder', 'shoulder_l', 'l_shoulder', '左肩'], ['rightshoulder', 'shoulder_r', 'r_shoulder', '右肩']],
    UpperArm: [['leftarm', 'leftupperarm', 'upperarm_l', 'l_arm', '左腕'], ['rightarm', 'rightupperarm', 'upperarm_r', 'r_arm', '右腕']],
    LowerArm: [['leftforearm', 'leftlowerarm', 'lowerarm_l', 'l_forearm', '左ひじ', '左肘'], ['rightforearm', 'rightlowerarm', 'lowerarm_r', 'r_forearm', '右ひじ', '右肘']],
    Hand: [['lefthand', 'hand_l', 'l_hand', '左手首'], ['righthand', 'hand_r', 'r_hand', '右手首']],
    UpperLeg: [['leftupleg', 'leftupperleg', 'leftthigh', 'upperleg_l', 'l_thigh', '左足'], ['rightupleg', 'rightupperleg', 'rightthigh', 'upperleg_r', 'r_thigh', '右足']],
    LowerLeg: [['leftleg', 'leftlowerleg', 'leftshin', 'leftknee', 'lowerleg_l', 'l_shin', '左ひざ', '左膝'], ['rightleg', 'rightlowerleg', 'rightshin', 'rightknee', 'lowerleg_r', 'r_shin', '右ひざ', '右膝']],
    Foot: [['leftfoot', 'foot_l', 'l_foot', '左足首'], ['rightfoot', 'foot_r', 'r_foot', '右足首']],
    Toes: [['lefttoebase', 'lefttoes', 'lefttoe', 'toe_l', '左つま先'], ['righttoebase', 'righttoes', 'righttoe', 'toe_r', '右つま先']],
  };
  for (const [suffix, [left, right]] of Object.entries(sided)) {
    map[`left${suffix}`] = left;
    map[`right${suffix}`] = right;
  }
  for (const side of ['Left', 'Right']) {
    const prefix = side.toLowerCase();
    const jpSide = side === 'Left' ? '左' : '右';
    for (const finger of FINGERS) {
      // Unity numbers fingers from 1; the thumb's first bone is the
      // metacarpal (wrist → knuckle), then proximal and distal.
      const segments =
        finger.unity === 'thumb'
          ? ['Metacarpal', 'Proximal', 'Distal']
          : ['Proximal', 'Intermediate', 'Distal'];
      segments.forEach((segment, i) => {
        map[`${prefix}${finger.vrm}${segment}`] = [
          `${prefix}hand${finger.unity}${i + 1}`,
          `${jpSide}${finger.vrm === 'Little' ? '小指' : finger.vrm === 'Ring' ? '薬指' : finger.vrm === 'Middle' ? '中指' : finger.vrm === 'Index' ? '人指' : '親指'}${i + 1}`,
        ];
      });
    }
  }
  return map;
}

interface BuiltNode {
  fileId: string;
  parent: string | null;
  children: string[];
  name: string;
  nodeIndex: number;
  /** Converted local TRS for the glTF node. */
  position: Vec3;
  rotation: [number, number, number, number];
  scale: Vec3;
  unityWorld: Mat4;
  gltfWorld: Mat4;
}

interface Tree {
  nodes: Map<string, BuiltNode>;
  roots: string[];
}

function buildTree(prefab: UnityPrefab): Tree {
  const nodes = new Map<string, BuiltNode>();
  const usedNames = new Set<string>();
  let nodeIndex = 0;

  for (const transform of prefab.transforms.values()) {
    const base = transform.name.trim() || `node_${transform.fileId}`;
    let name = base;
    for (let n = 2; usedNames.has(name); n++) name = `${base}_${n}`;
    usedNames.add(name);
    const parent = transform.father && prefab.transforms.has(transform.father) ? transform.father : null;
    // Unity (left-handed) → glTF (right-handed): mirror Z. A rotation
    // quaternion becomes (-x, -y, z, w) under that conjugation.
    let position: Vec3 = [transform.position[0], transform.position[1], -transform.position[2]];
    let rotation: [number, number, number, number] = [
      -transform.rotation[0],
      -transform.rotation[1],
      transform.rotation[2],
      transform.rotation[3],
    ];
    if (!parent) {
      // The mirror leaves the avatar facing -Z; VRM 1.0 requires +Z, so the
      // roots get an extra 180° turn around Y: (x, y, -z) → (-x, y, z), and
      // q → (0, 1, 0, 0) * q = (qz, -qy, qx, qw).
      position = [-position[0], position[1], position[2]];
      rotation = [rotation[2], -rotation[1], rotation[0], rotation[3]];
    }
    nodes.set(transform.fileId, {
      fileId: transform.fileId,
      parent,
      children: [],
      name,
      nodeIndex: nodeIndex++,
      position,
      rotation,
      scale: transform.scale,
      unityWorld: [],
      gltfWorld: [],
    });
  }

  const roots: string[] = [];
  for (const node of nodes.values()) {
    if (node.parent && nodes.has(node.parent)) nodes.get(node.parent)!.children.push(node.fileId);
    else roots.push(node.fileId);
  }

  // Iterative DFS so malformed parent cycles cannot hang the import.
  const visited = new Set<string>();
  for (const root of roots) {
    const stack: { id: string; unityWorld: Mat4; gltfWorld: Mat4 }[] = [
      { id: root, unityWorld: [], gltfWorld: [] },
    ];
    while (stack.length) {
      const { id, unityWorld: parentUnity, gltfWorld: parentGltf } = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const transform = prefab.transforms.get(id)!;
      const local = compose(transform.position, transform.rotation, transform.scale);
      const unityWorld = parentUnity.length ? multiply(parentUnity, local) : local;
      const node = nodes.get(id)!;
      const gltfLocal = compose(node.position, node.rotation, node.scale);
      const gltfWorld = parentGltf.length ? multiply(parentGltf, gltfLocal) : gltfLocal;
      node.unityWorld = unityWorld;
      node.gltfWorld = gltfWorld;
      for (const child of node.children) stack.push({ id: child, unityWorld, gltfWorld });
    }
  }
  return { nodes, roots };
}

function mapHumanoid(tree: Tree): Map<string, string> {
  const byName = new Map<string, string>();
  for (const node of tree.nodes.values()) {
    const key = normalizeBoneName(node.name);
    if (key && !byName.has(key)) byName.set(key, node.fileId);
  }

  const mapped = new Map<string, string>();
  const used = new Set<string>();
  for (const [vrmName, candidates] of Object.entries(humanoidCandidates())) {
    for (const candidate of candidates) {
      const fileId = byName.get(normalizeBoneName(candidate));
      if (!fileId || used.has(fileId)) continue;
      mapped.set(vrmName, fileId);
      used.add(fileId);
      break;
    }
  }

  const isDescendant = (node: string, ancestor: string): boolean => {
    let current: string | null = node;
    for (let guard = 0; current && guard <= tree.nodes.size; guard++) {
      if (current === ancestor) return true;
      current = tree.nodes.get(current)?.parent ?? null;
    }
    return false;
  };
  const nameOf = (id: string) => tree.nodes.get(id)?.name ?? id;
  for (const [child, parent] of [
    ['chest', 'spine'],
    ['upperChest', 'chest'],
  ] as const) {
    const childId = mapped.get(child);
    const parentId = mapped.get(parent);
    if (childId && (!parentId || childId === parentId || !isDescendant(childId, parentId))) {
      console.warn(
        `Unity humanoid mapping: dropping ${child} ("${nameOf(childId)}") because it is not a descendant of ${parent}` +
          (parentId ? ` ("${nameOf(parentId)}")` : ''),
      );
      mapped.delete(child);
    }
  }

  const missing = REQUIRED_HUMANOID.filter((name) => !mapped.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Unity avatar is missing required humanoid bone(s): ${missing.join(', ')}. ` +
        'The model must be a humanoid rig (Hips / Spine / Head / arms / legs) to convert to VRM.',
    );
  }
  return mapped;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function srgbToLinear(value: number): number {
  const v = clamp01(value);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

// Unity blend shape → VRM expression presets. ARKit face shapes are what VRChat
// avatars ship; MMD-named channels and VRChat visemes are also recognized.
const SHAPE_PRESETS: Record<string, string[]> = {
  jawOpen: ['aa', 'surprised'],
  mouthStretchLeft: ['ih'],
  mouthStretchRight: ['ih'],
  mouthPucker: ['ou'],
  mouthFunnel: ['oh'],
  mouthSmileLeft: ['happy', 'ee'],
  mouthSmileRight: ['happy', 'ee'],
  cheekSquintLeft: ['happy'],
  cheekSquintRight: ['happy'],
  eyeBlinkLeft: ['blink', 'blinkLeft'],
  eyeBlinkRight: ['blink', 'blinkRight'],
  browDownLeft: ['angry'],
  browDownRight: ['angry'],
  browInnerUp: ['sad', 'surprised'],
  browOuterUpLeft: ['surprised'],
  browOuterUpRight: ['surprised'],
  mouthFrownLeft: ['sad'],
  mouthFrownRight: ['sad'],
  mouthPressLeft: ['angry'],
  mouthPressRight: ['angry'],
  eyeSquintLeft: ['relaxed'],
  eyeSquintRight: ['relaxed'],
  まぶたき: ['blink'],
  笑い: ['happy'],
  笑い下: ['happy'],
  じと目: ['relaxed'],
  なごみ: ['relaxed'],
  びっくり: ['surprised'],
};

function shapePresets(rawName: string): string[] {
  const name = rawName.normalize('NFKC').trim();
  const direct = SHAPE_PRESETS[name];
  if (direct) return direct;
  const lower = name.toLowerCase();
  const viseme = /^vrc[._]v[._]?(aa|ih|ou|ee|oh)$/.exec(lower);
  if (viseme) return [viseme[1]];
  if (/^vrc[._]blink[._]?left$/.test(lower)) return ['blinkLeft'];
  if (/^vrc[._]blink[._]?right$/.test(lower)) return ['blinkRight'];
  return [];
}

export function convertUnityAvatarToVrm(source: UnityAvatarSource): ArrayBuffer {
  const { prefab } = source;
  const tree = buildTree(prefab);
  const humanoid = mapHumanoid(tree);

  const json: Record<string, any> = {
    asset: { version: '2.0', generator: 'vrm-editor unitypackage-to-vrm' },
    extensionsUsed: [],
  };
  const builder = new GltfBuilder(json);

  // --- Nodes (all prefab transforms, hierarchy preserved) ---
  const nodes: any[] = [];
  for (const node of tree.nodes.values()) {
    const entry: Record<string, any> = { name: node.name };
    if (node.children.length) entry.children = node.children.map((id) => tree.nodes.get(id)!.nodeIndex);
    if (Math.hypot(...node.position) > 1e-9) entry.translation = node.position;
    if (node.rotation.some((value, i) => Math.abs(value - (i === 3 ? 1 : 0)) > 1e-9)) entry.rotation = node.rotation;
    if (node.scale.some((value) => Math.abs(value - 1) > 1e-9)) entry.scale = node.scale;
    nodes[node.nodeIndex] = entry;
  }

  // --- Materials & textures ---
  json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
  const textureCache = new Map<string, number | undefined>();
  const gltfTexture = (guid: string | null): number | undefined => {
    if (!guid) return undefined;
    if (textureCache.has(guid)) return textureCache.get(guid);
    const texture = source.textureByGuid.get(guid);
    let result: number | undefined;
    if (texture) {
      const image = builder.addImage(texture.png);
      const textures: any[] = (json.textures ??= []);
      textures.push({ sampler: 0, source: image });
      result = textures.length - 1;
    }
    textureCache.set(guid, result);
    return result;
  };

  const materialIndexByGuid = new Map<string, number>();
  const materials: any[] = [];
  const gltfMaterial = (guid: string | undefined): number => {
    if (!guid) guid = '';
    const cached = materialIndexByGuid.get(guid);
    if (cached !== undefined) return cached;
    const unity = guid ? source.materialByGuid.get(guid) : undefined;
    const baseTexture = gltfTexture(unity?.mainTexture ?? null);
    const emissiveTexture = gltfTexture(unity?.emissionMap ?? null);
    const color = unity?.color ?? [1, 1, 1, 1];
    const emissive = unity?.emissive ?? [0, 0, 0];
    const material: Record<string, any> = {
      name: unity?.name ?? 'UnityMaterial',
      doubleSided: unity?.doubleSided ?? false,
      alphaMode: unity?.alphaMode ?? 'OPAQUE',
      ...(unity && unity.alphaMode === 'MASK' ? { alphaCutoff: unity.cutoff } : {}),
      pbrMetallicRoughness: {
        baseColorFactor: [
          srgbToLinear(color[0]),
          srgbToLinear(color[1]),
          srgbToLinear(color[2]),
          clamp01(color[3]),
        ],
        metallicFactor: 0,
        roughnessFactor: 1,
        ...(baseTexture !== undefined ? { baseColorTexture: { index: baseTexture } } : {}),
      },
      ...(emissive.some((c) => c > 1e-4) || emissiveTexture !== undefined
        ? {
            emissiveFactor: [emissive[0], emissive[1], emissive[2]],
            ...(emissiveTexture !== undefined ? { emissiveTexture: { index: emissiveTexture } } : {}),
          }
        : {}),
    };
    materials.push(material);
    const index = materials.length - 1;
    materialIndexByGuid.set(guid, index);
    return index;
  };

  // --- Skinned meshes ---
  const meshNodes: number[] = [];
  /** VRM preset expression → morph target binds (filled per mesh node). */
  const expressionBinds = new Map<string, { node: number; index: number; weight: number }[]>();
  const hipsNode = tree.nodes.get(humanoid.get('hips')!)!;
  for (const renderer of prefab.renderers) {
    const meshGuid = renderer.mesh?.guid;
    const mesh = meshGuid ? source.meshByGuid.get(meshGuid) : undefined;
    if (!mesh || mesh.vertexCount === 0) continue;

    const bones = renderer.bones;
    const jointNodes: number[] = [];
    const jointWorld: Mat4[] = [];
    const bindPoses: Mat4[] = [];
    for (let slot = 0; slot < bones.length; slot++) {
      const transform = tree.nodes.get(bones[slot]);
      const node = transform ?? hipsNode;
      jointNodes.push(node.nodeIndex);
      jointWorld.push(node.gltfWorld);
      const offset = Math.min(slot, Math.max(0, mesh.boneCount - 1));
      bindPoses.push(
        mesh.boneCount > 0
          ? fromUnityMatrix(Array.from(mesh.bindPoses.subarray(offset * 16, offset * 16 + 16)))
          : [],
      );
    }
    if (jointNodes.length === 0) {
      jointNodes.push(hipsNode.nodeIndex);
      jointWorld.push(hipsNode.gltfWorld);
      bindPoses.push([]);
    }

    const positions = new Float32Array(mesh.vertexCount * 3);
    const normals = new Float32Array(mesh.vertexCount * 3);
    const uvs = new Float32Array(mesh.vertexCount * 2);
    const joints = new Uint16Array(mesh.vertexCount * 4);
    const weights = new Float32Array(mesh.vertexCount * 4);
    // Linear part of each vertex's skin matrix, reused to transform morph deltas.
    const skinLinear = new Float32Array(mesh.vertexCount * 9);
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];

    for (let v = 0; v < mesh.vertexCount; v++) {
      // Merge repeated bone slots, keep the strongest four and renormalize:
      // glTF requires four unique joint indices whose weights sum to one.
      const merged = new Map<number, number>();
      for (let k = 0; k < 4; k++) {
        const weight = mesh.weights[v * 4 + k];
        if (!(weight > 0) || !Number.isFinite(weight)) continue;
        const slot = Math.min(Math.max(0, mesh.boneIndices[v * 4 + k]), jointNodes.length - 1);
        merged.set(slot, (merged.get(slot) ?? 0) + weight);
      }
      let influences = [...merged.entries()]
        .map(([slot, weight]) => ({ slot, weight }))
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 4);
      if (influences.length === 0) influences = [{ slot: 0, weight: 1 }];
      const total = influences.reduce((sum, influence) => sum + influence.weight, 0) || 1;

      // Blended skin matrix: Σ w · boneWorld · bindPose (Unity space).
      const skin: Mat4 = new Array(16).fill(0);
      for (const { slot, weight } of influences) {
        const boneWorld = tree.nodes.get(bones[slot] ?? '')?.unityWorld ?? hipsNode.unityWorld;
        const bind = bindPoses[slot] ?? bindPoses[0] ?? [];
        const matrix = bind.length ? multiply(boneWorld, bind) : boneWorld;
        const w = weight / total;
        for (let i = 0; i < 16; i++) skin[i] += matrix[i] * w;
      }

      const local: Vec3 = [mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]];
      const world = transformPoint(skin, local);
      const position: Vec3 =
        Number.isFinite(world[0]) && Number.isFinite(world[1]) && Number.isFinite(world[2])
          ? [-world[0], world[1], world[2]]
          : [0, 0, 0];
      positions.set(position, v * 3);
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], position[k]);
        max[k] = Math.max(max[k], position[k]);
      }

      let normal = transformNormal(skin, [
        mesh.normals[v * 3],
        mesh.normals[v * 3 + 1],
        mesh.normals[v * 3 + 2],
      ]);
      if (!Number.isFinite(normal[0]) || !Number.isFinite(normal[1]) || !Number.isFinite(normal[2]) || Math.hypot(...normal) < 1e-6) {
        normal = [0, 1, 0];
      }
      normals[v * 3] = -normal[0];
      normals[v * 3 + 1] = normal[1];
      normals[v * 3 + 2] = normal[2];

      // Unity's UV origin is bottom-left, glTF's is top-left.
      uvs[v * 2] = mesh.uvs[v * 2];
      uvs[v * 2 + 1] = 1 - mesh.uvs[v * 2 + 1];

      for (let k = 0; k < influences.length; k++) {
        joints[v * 4 + k] = influences[k].slot;
        weights[v * 4 + k] = influences[k].weight / total;
      }
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) skinLinear[v * 9 + row * 3 + col] = skin[col * 4 + row];
      }
    }
    if (!Number.isFinite(min[0])) {
      min[0] = min[1] = min[2] = 0;
      max[0] = max[1] = max[2] = 0;
    }

    const positionAccessor = builder.addAccessor(positions, COMPONENT.FLOAT, 'VEC3', mesh.vertexCount, { min, max }, ATTR);
    const normalAccessor = builder.addAccessor(normals, COMPONENT.FLOAT, 'VEC3', mesh.vertexCount, {}, ATTR);
    const uvAccessor = builder.addAccessor(uvs, COMPONENT.FLOAT, 'VEC2', mesh.vertexCount, {}, ATTR);
    const jointsAccessor = builder.addAccessor(joints, COMPONENT.UNSIGNED_SHORT, 'VEC4', mesh.vertexCount, {}, ATTR);
    const weightsAccessor = builder.addAccessor(weights, COMPONENT.FLOAT, 'VEC4', mesh.vertexCount, {}, ATTR);
    const attributes = {
      POSITION: positionAccessor,
      NORMAL: normalAccessor,
      TEXCOORD_0: uvAccessor,
      JOINTS_0: jointsAccessor,
      WEIGHTS_0: weightsAccessor,
    };

    // Morph targets for the blend shapes that map to a VRM expression preset.
    const shapeTargets: { name: string; accessor: number; presets: string[] }[] = [];
    for (const shape of mesh.shapes) {
      const presets = shapePresets(shape.name);
      if (presets.length === 0) continue;
      const deltas = new Float32Array(mesh.vertexCount * 3);
      const dMin: Vec3 = [Infinity, Infinity, Infinity];
      const dMax: Vec3 = [-Infinity, -Infinity, -Infinity];
      for (let entry = 0; entry < shape.vertexIndices.length; entry++) {
        const v = shape.vertexIndices[entry];
        if (v >= mesh.vertexCount) continue;
        const dx = shape.positionDeltas[entry * 3];
        const dy = shape.positionDeltas[entry * 3 + 1];
        const dz = shape.positionDeltas[entry * 3 + 2];
        const l = v * 9;
        const ox = skinLinear[l] * dx + skinLinear[l + 1] * dy + skinLinear[l + 2] * dz;
        const oy = skinLinear[l + 3] * dx + skinLinear[l + 4] * dy + skinLinear[l + 5] * dz;
        const oz = skinLinear[l + 6] * dx + skinLinear[l + 7] * dy + skinLinear[l + 8] * dz;
        if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) continue;
        deltas[v * 3] -= ox;
        deltas[v * 3 + 1] += oy;
        deltas[v * 3 + 2] += oz;
      }
      for (let v = 0; v < mesh.vertexCount; v++) {
        for (let k = 0; k < 3; k++) {
          dMin[k] = Math.min(dMin[k], deltas[v * 3 + k]);
          dMax[k] = Math.max(dMax[k], deltas[v * 3 + k]);
        }
      }
      if (!Number.isFinite(dMin[0])) {
        dMin[0] = dMin[1] = dMin[2] = 0;
        dMax[0] = dMax[1] = dMax[2] = 0;
      }
      const accessor = builder.addAccessor(deltas, COMPONENT.FLOAT, 'VEC3', mesh.vertexCount, { min: dMin, max: dMax }, ATTR);
      shapeTargets.push({ name: shape.name, accessor, presets });
    }
    const morphTargets = shapeTargets.length
      ? { targets: shapeTargets.map((target) => ({ POSITION: target.accessor })) }
      : {};

    const ibm = new Float32Array(jointWorld.length * 16);
    jointWorld.forEach((world, i) => ibm.set(invert(world), i * 16));
    const ibmAccessor = builder.addAccessor(ibm, COMPONENT.FLOAT, 'MAT4', jointWorld.length);

    const skinIndex = (json.skins ??= []).length;
    json.skins.push({
      inverseBindMatrices: ibmAccessor,
      skeleton: renderer.rootBone ? (tree.nodes.get(renderer.rootBone)?.nodeIndex ?? hipsNode.nodeIndex) : hipsNode.nodeIndex,
      joints: jointNodes,
    });

    const useU32 = mesh.vertexCount > 0xffff;
    const indexComponent = useU32 ? COMPONENT.UNSIGNED_INT : COMPONENT.UNSIGNED_SHORT;
    const indexSize = useU32 ? 4 : 2;
    const primitives: any[] = [];
    const subMeshes = mesh.subMeshes.length
      ? mesh.subMeshes
      : [{ firstByte: 0, indexCount: mesh.indices.length, topology: 0, baseVertex: 0, firstVertex: 0, vertexCount: mesh.vertexCount }];

    subMeshes.forEach((subMesh, subIndex) => {
      if (subMesh.topology !== 0) return; // triangles only
      const start = Math.floor(subMesh.firstByte / indexSize);
      const available = Math.max(0, Math.min(subMesh.indexCount, mesh.indices.length - start));
      const triangles = Math.floor(available / 3) * 3;
      if (triangles <= 0) return;
      const out = useU32 ? new Uint32Array(triangles) : new Uint16Array(triangles);
      for (let i = 0; i < triangles; i += 3) {
        const a = mesh.indices[start + i] + subMesh.baseVertex;
        const b = mesh.indices[start + i + 1] + subMesh.baseVertex;
        const c = mesh.indices[start + i + 2] + subMesh.baseVertex;
        // The coordinate conversion mirrors the model, which flips the
        // winding: reverse it so front faces stay front.
        out[i] = Math.max(0, Math.min(mesh.vertexCount - 1, a));
        out[i + 1] = Math.max(0, Math.min(mesh.vertexCount - 1, c));
        out[i + 2] = Math.max(0, Math.min(mesh.vertexCount - 1, b));
      }
      const indexAccessor = builder.addAccessor(out, indexComponent, 'SCALAR', triangles, {}, ELEMENT);
      primitives.push({
        attributes,
        indices: indexAccessor,
        material: gltfMaterial(renderer.materials[subIndex]?.guid),
        ...morphTargets,
      });
    });
    if (primitives.length === 0) continue;

    const meshIndex = (json.meshes ??= []).length;
    json.meshes.push({
      name: mesh.name,
      primitives,
      ...(shapeTargets.length
        ? {
            weights: shapeTargets.map(() => 0),
            extras: { targetNames: shapeTargets.map((target) => target.name) },
          }
        : {}),
    });
    const nodeIndex = nodes.length;
    nodes.push({ name: `Mesh_${mesh.name}`, mesh: meshIndex, skin: skinIndex });
    meshNodes.push(nodeIndex);
    shapeTargets.forEach((target, index) => {
      for (const preset of target.presets) {
        const binds = expressionBinds.get(preset) ?? [];
        binds.push({ node: nodeIndex, index, weight: 1 });
        expressionBinds.set(preset, binds);
      }
    });
  }

  if (meshNodes.length === 0) {
    throw new Error('The Unity package contains no usable skinned meshes');
  }

  json.materials = materials;
  json.nodes = nodes;
  json.scenes = [{ nodes: [...tree.roots.map((id) => tree.nodes.get(id)!.nodeIndex), ...meshNodes] }];
  json.scene = 0;

  // --- VRM extension ---
  const humanBones: Record<string, { node: number }> = {};
  for (const [name, fileId] of humanoid) humanBones[name] = { node: tree.nodes.get(fileId)!.nodeIndex };
  const vrm: Record<string, any> = {
    specVersion: '1.0',
    meta: {
      name: source.name.replace(/\.[^.]+$/, ''),
      version: '1.0',
      authors: ['Unknown'],
      licenseUrl: 'https://vrm.dev/licenses/1.0/',
      avatarPermission: 'onlyAuthor',
      commercialUsage: 'personalNonProfit',
      creditNotation: 'required',
      allowRedistribution: false,
      modification: 'prohibited',
    },
    humanoid: { humanBones },
  };
  if (expressionBinds.size > 0) {
    const preset: Record<string, any> = {};
    for (const [name, binds] of expressionBinds) {
      preset[name] = {
        morphTargetBinds: binds,
        materialColorBinds: [],
        textureTransformBinds: [],
        isBinary: false,
        overrideBlink: 'none',
        overrideLookAt: 'none',
        overrideMouth: 'none',
      };
    }
    vrm.expressions = { preset, custom: {} };
  }
  json.extensions = { VRMC_vrm: vrm };
  json.extensionsUsed.push('VRMC_vrm');

  const bin = builder.finish();
  json.buffers = [{ byteLength: bin.length }];
  return writeGlb(json, bin);
}
