// PMX → VRM 1.0 converter.
//
// Compiles a parsed PMX model into a VRM 1.0 .vrm (glTF 2.0 Binary + the
// VRMC_vrm / VRMC_materials_mtoon / VRMC_springBone extensions):
//
//   1. coordinate conversion (left-handed PMX → right-handed glTF, 0.08 m units)
//   2. A-pose → T-pose baking (arms rotated to ±X, skinned geometry and
//      skeleton updated with linear blend skinning)
//   3. one glTF mesh with one primitive per PMX material, sharing attributes
//   4. MToon materials, textures, humanoid bone mapping
//   5. vertex morphs → glTF morph targets → VRM expressions
//   6. PMX rigid bodies/joints → spring bone colliders and springs
//
// The converter is pure (no DOM): texture PNG bytes are supplied by the caller
// (textures.ts decodes them in the browser). It returns the complete VRM bytes.

import { writeGlb } from '../vrmedit/glb';
import {
  parsePmx,
  type PmxBone,
  type PmxModel,
  type PmxMorph,
  type PmxRigidBody,
  type PmxVertex,
  type Quat,
  type Vec3,
} from './parse';

const DEFAULT_SCALE = 0.08;

/** A texture referenced by the PMX, already re-encoded to PNG by the caller. */
/** Color profile of a toon ramp (the 1D gradient MMD shades with). */
export interface PmxTextureRamp {
  /** Average color at the dark end of the ramp. */
  dark: [number, number, number];
  /** Average color at the light end of the ramp. */
  light: [number, number, number];
  /** How sharp the dark→light transition is (1 = hard step, 0 = gradient). */
  toony: number;
}

export interface PmxTexture {
  png: Uint8Array;
  /** True when the image has non-opaque pixels (used to pick an alpha mode). */
  hasAlpha?: boolean;
  /** True when the non-opaque pixels are mostly semi-transparent rather than
   *  a hard cutout. Such materials need blended transparency; cutouts render
   *  better with alpha test (no sorting artifacts). */
  softAlpha?: boolean;
  /** Fraction of the image that is fully opaque (0..1). Blended materials on
   *  mostly-opaque textures should keep writing depth. */
  opaqueFraction?: number;
  /** Toon-ramp profile, when the image looks like a ramp. */
  ramp?: PmxTextureRamp;
}

export interface ConvertOptions {
  /** PMX texture path (as stored in the file) → PNG bytes. Missing entries
   *  simply leave the material untextured. */
  textures?: Map<string, PmxTexture>;
  /** Meta fields merged over the defaults (name/authors/license…). */
  meta?: Record<string, unknown>;
  /** PMX units → meters. MMD's default is ~8 cm per unit. */
  scale?: number;
}

// ---------------------------------------------------------------------------
// Small vector / quaternion helpers (kept dependency-free)
// ---------------------------------------------------------------------------

const IDENTITY_QUAT: Quat = [0, 0, 0, 1];

function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function mul(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function len(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function normalize(a: Vec3): Vec3 {
  const l = len(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}

function quatNormalize(q: Quat): Quat {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

function quatMultiply(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function quatRotate(q: Quat, v: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const qv: Vec3 = [x, y, z];
  const t = mul(cross(qv, v), 2);
  return add(add(v, mul(t, w)), cross(qv, t));
}

/** Shortest-arc rotation taking unit vector `a` onto unit vector `b`. */
function quatFromUnitVectors(a: Vec3, b: Vec3): Quat {
  const d = dot(a, b);
  if (d < -0.999999) {
    // Opposite vectors: any perpendicular axis gives a 180° rotation.
    let axis = cross(a, [0, 1, 0]);
    if (len(axis) < 1e-6) axis = cross(a, [1, 0, 0]);
    axis = normalize(axis);
    return [axis[0], axis[1], axis[2], 0];
  }
  const c = cross(a, b);
  return quatNormalize([c[0], c[1], c[2], 1 + d]);
}

// ---------------------------------------------------------------------------
// Humanoid bone mapping
// ---------------------------------------------------------------------------

/** Normalize a PMX bone/morph name for matching (NFKC folds full-width digits
 *  and half-width katakana, which vary between models). */
function normalizeName(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, '');
}

const FINGERS: { jp: string; vrm: string; segments: [string, string, string] }[] = [
  { jp: '親指', vrm: 'Thumb', segments: ['Metacarpal', 'Proximal', 'Distal'] },
  { jp: '人指', vrm: 'Index', segments: ['Proximal', 'Intermediate', 'Distal'] },
  { jp: '中指', vrm: 'Middle', segments: ['Proximal', 'Intermediate', 'Distal'] },
  { jp: '薬指', vrm: 'Ring', segments: ['Proximal', 'Intermediate', 'Distal'] },
  { jp: '小指', vrm: 'Little', segments: ['Proximal', 'Intermediate', 'Distal'] },
];

/** VRM 1.0 humanoid bone → PMX Japanese bone name candidates (first match wins). */
function humanoidCandidates(): Record<string, string[]> {
  const map: Record<string, string[]> = {
    hips: ['下半身', 'センター'],
    spine: ['上半身', '上半身2'],
    chest: ['上半身2'],
    upperChest: ['上半身3'],
    neck: ['首'],
    head: ['頭'],
    jaw: ['あご', '顎'],
    leftEye: ['左目'],
    rightEye: ['右目'],
  };
  const sided: Record<string, [string[], string[]]> = {
    Shoulder: [['左肩'], ['右肩']],
    UpperArm: [['左腕'], ['右腕']],
    LowerArm: [['左ひじ', '左肘'], ['右ひじ', '右肘']],
    Hand: [['左手首'], ['右手首']],
    UpperLeg: [['左足'], ['右足']],
    LowerLeg: [['左ひざ', '左膝'], ['右ひざ', '右膝']],
    Foot: [['左足首'], ['右足首']],
    Toes: [['左つま先'], ['右つま先']],
  };
  for (const [suffix, [left, right]] of Object.entries(sided)) {
    map[`left${suffix}`] = left;
    map[`right${suffix}`] = right;
  }
  for (const finger of FINGERS) {
    for (let seg = 0; seg < 3; seg++) {
      const vrmSeg = finger.segments[seg];
      // MMD numbers fingers from 1 (thumb from 0); the 3rd segment is 3 (2 for thumb).
      const jpNum = finger.jp === '親指' ? String(seg) : String(seg + 1);
      map[`left${finger.vrm}${vrmSeg}`] = [`左${finger.jp}${jpNum}`];
      map[`right${finger.vrm}${vrmSeg}`] = [`右${finger.jp}${jpNum}`];
    }
  }
  return map;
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

interface SkeletonNames {
  /** Normalized PMX bone name → bone index (first occurrence). */
  byName: Map<string, number>;
  /** Effective node parent per bone (see {@link effectiveParents}). */
  parents: number[];
  children: number[][];
}

/**
 * Node parent for every bone, honoring PMX inherit-parent bones (`付与親`,
 * flags 0x0100/0x0200). A full-weight inherit bone rigidly follows its source:
 * MMD deform bones such as 足D / ひざD / 足首D live in a parallel chain but
 * carry most of the skin weights. Keeping them under their nominal parent
 * would leave the humanoid bones (足 / ひざ / 足首) moving nothing, so they are
 * reparented under the source. Partial inherits (twist bones) and cancelling
 * inherits (腰キャンセル, negative weight) are left alone.
 */
function effectiveParents(bones: PmxBone[]): number[] {
  const parents = bones.map((bone) => bone.parentIndex);
  const count = bones.length;
  const follows = (node: number, ancestor: number): boolean => {
    let current = node;
    for (let guard = 0; current >= 0 && current < count && guard <= count; guard++) {
      if (current === ancestor) return true;
      current = parents[current];
    }
    return false;
  };
  bones.forEach((bone, i) => {
    const source = bone.appendParentIndex ?? -1;
    if (source < 0 || source >= count || source === i) return;
    if (!(bone.flags & 0x0100)) return; // rotation inherit
    if (Math.abs((bone.appendWeight ?? 0) - 1) > 1e-6) return;
    if (follows(i, source)) return; // already in the source's subtree
    if (follows(source, i)) return; // reparenting would create a cycle
    // Exact duplicates share the rest position; otherwise the rotation pivot
    // of the inherited bone would change.
    if (len(sub(bone.position, bones[source].position)) > 1e-4) return;
    parents[i] = source;
  });
  return parents;
}

function buildSkeletonNames(bones: PmxBone[]): SkeletonNames {
  const byName = new Map<string, number>();
  const parents = effectiveParents(bones);
  const children: number[][] = bones.map(() => []);
  bones.forEach((bone, i) => {
    const name = normalizeName(bone.nameJp || bone.nameEn);
    if (name && !byName.has(name)) byName.set(name, i);
    if (parents[i] >= 0 && parents[i] < bones.length) {
      children[parents[i]].push(i);
    }
  });
  return { byName, parents, children };
}

function findBone(skel: SkeletonNames, candidates: string[], used: Set<number> = new Set()): number {
  for (const candidate of candidates) {
    const index = skel.byName.get(normalizeName(candidate));
    if (index !== undefined && !used.has(index)) return index;
  }
  return -1;
}

function isDescendantOf(node: number, ancestor: number, parents: number[]): boolean {
  let current = node;
  for (let guard = 0; current >= 0 && current < parents.length && guard <= parents.length; guard++) {
    if (current === ancestor) return true;
    current = parents[current];
  }
  return false;
}

function mapHumanoid(bones: PmxBone[], skel: SkeletonNames): Map<string, number> {
  const mapped = new Map<string, number>();
  const describe = (index: number) => {
    const bone = bones[index];
    return `"${bone?.nameJp || bone?.nameEn || index}"`;
  };
  // One PMX node per humanoid bone. three-vrm's normalized rig assumes the
  // canonical hierarchy, and writes poses back in canonical order, so a node
  // shared by e.g. spine and chest would silently lose the spine pose.
  const used = new Set<number>();
  for (const [vrmName, candidates] of Object.entries(humanoidCandidates())) {
    const index = findBone(skel, candidates, used);
    if (index >= 0) {
      mapped.set(vrmName, index);
      used.add(index);
    } else {
      const collided = findBone(skel, candidates);
      if (collided >= 0) {
        console.warn(
          `PMX humanoid mapping: dropping ${vrmName} (${describe(collided)}) because it is already mapped to another humanoid bone`,
        );
      }
    }
  }
  // The chest chain must nest inside the spine chain; a stray accessory or
  // physics bone with the same name would otherwise become the chest node.
  const strictDescendant = (node: number, ancestor: number): boolean =>
    node !== ancestor && isDescendantOf(node, ancestor, skel.parents);
  const spine = mapped.get('spine');
  const chest = mapped.get('chest');
  if (chest !== undefined && (spine === undefined || !strictDescendant(chest, spine))) {
    console.warn(
      `PMX humanoid mapping: dropping chest (${describe(chest)}) because it is not a descendant of spine` +
        (spine !== undefined ? ` (${describe(spine)})` : ''),
    );
    mapped.delete('chest');
  }
  const upperChest = mapped.get('upperChest');
  const keptChest = mapped.get('chest');
  if (upperChest !== undefined && (keptChest === undefined || !strictDescendant(upperChest, keptChest))) {
    console.warn(
      `PMX humanoid mapping: dropping upperChest (${describe(upperChest)}) because it is not a descendant of chest` +
        (keptChest !== undefined ? ` (${describe(keptChest)})` : ''),
    );
    mapped.delete('upperChest');
  }
  // VRMA drives the hips node's position, and three-vrm only propagates that
  // translation to raw descendants. MMD's 下半身 is usually a sibling of
  // 上半身 (both children of 腰), so lift hips to the nearest ancestor shared
  // with the spine and legs; otherwise the upper body ignores root motion.
  const hips = mapped.get('hips');
  const legs = ['leftUpperLeg', 'rightUpperLeg']
    .map((name) => mapped.get(name))
    .filter((index): index is number => index !== undefined);
  if (hips !== undefined && spine !== undefined && legs.length > 0) {
    let candidate = hips;
    for (let guard = 0; guard <= skel.parents.length; guard++) {
      if (
        isDescendantOf(spine, candidate, skel.parents) &&
        legs.every((leg) => isDescendantOf(leg, candidate, skel.parents))
      ) {
        break;
      }
      const parent = skel.parents[candidate];
      if (parent < 0 || parent >= skel.parents.length) break;
      candidate = parent;
    }
    mapped.set('hips', candidate);
  }
  const missing = REQUIRED_HUMANOID.filter((name) => !mapped.has(name));
  if (missing.length > 0) {
    throw new Error(
      `PMX is missing required humanoid bone(s): ${missing.join(', ')}. ` +
        'The model must be a standard MMD humanoid rig to convert to VRM.',
    );
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// A-pose → T-pose baking
// ---------------------------------------------------------------------------

interface BoneCorrection {
  pivot: Vec3;
  pivotNew: Vec3;
  rot: Quat;
}

function subtree(root: number, children: number[][]): number[] {
  const out: number[] = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    out.push(node);
    for (const child of children[node]) stack.push(child);
  }
  return out;
}

/** Rotate the arm chains to a T-pose and return the per-bone correction
 *  transforms (identity for bones outside the arms). */
function computeArmCorrections(
  bonePos: Vec3[],
  skel: SkeletonNames,
): Map<number, BoneCorrection> {
  const corrections = new Map<number, BoneCorrection>();
  const arms: { prefix: string; target: Vec3 }[] = [
    { prefix: '左', target: [1, 0, 0] },
    { prefix: '右', target: [-1, 0, 0] },
  ];
  for (const { prefix, target } of arms) {
    const upper = findBone(skel, [`${prefix}腕`]);
    const lower = findBone(skel, [`${prefix}ひじ`, `${prefix}肘`]);
    const hand = findBone(skel, [`${prefix}手首`]);
    if (upper < 0 || lower < 0 || hand < 0) continue;

    const pUpper = bonePos[upper];
    const pLower = bonePos[lower];
    const pHand = bonePos[hand];
    const dirUpper = normalize(sub(pLower, pUpper));
    const dirLower = normalize(sub(pHand, pLower));
    if (len(dirUpper) < 1e-9 || len(dirLower) < 1e-9) continue;

    const qUpper = quatFromUnitVectors(dirUpper, target);
    const qLower = quatFromUnitVectors(quatRotate(qUpper, dirLower), target);
    const qLowerTotal = quatMultiply(qLower, qUpper);
    const pLowerNew = add(pUpper, quatRotate(qUpper, sub(pLower, pUpper)));

    // Forearm, hand and fingers rotate around the elbow; anything else below
    // the shoulder (twist bones…) follows the upper-arm rotation.
    const lowerSet = new Set(subtree(lower, skel.children));
    // The hand is normally under the elbow, but a few rigs reparent it.
    for (const node of subtree(hand, skel.children)) lowerSet.add(node);

    for (const node of lowerSet) {
      corrections.set(node, { pivot: pLower, pivotNew: pLowerNew, rot: qLowerTotal });
    }
    for (const node of subtree(upper, skel.children)) {
      if (!lowerSet.has(node)) corrections.set(node, { pivot: pUpper, pivotNew: pUpper, rot: qUpper });
    }
  }
  return corrections;
}

function pointThrough(correction: BoneCorrection | undefined, p: Vec3): Vec3 {
  if (!correction) return p;
  return add(correction.pivotNew, quatRotate(correction.rot, sub(p, correction.pivot)));
}

function vectorThrough(correction: BoneCorrection | undefined, v: Vec3): Vec3 {
  return correction ? quatRotate(correction.rot, v) : v;
}

// ---------------------------------------------------------------------------
// Vertex skinning
// ---------------------------------------------------------------------------

interface Influence {
  bone: number;
  weight: number;
}

/** Normalized (at most 4) bone influences for a PMX vertex. SDEF is treated
 *  as BDEF2 because glTF has no SDEF. */
function influencesOf(vertex: PmxVertex, boneCount: number): Influence[] {
  const raw: Influence[] = [];
  const push = (bone: number, weight: number) => {
    if (weight <= 0) return;
    raw.push({ bone: Math.min(boneCount - 1, Math.max(0, bone)), weight });
  };
  switch (vertex.weightType) {
    case 0:
      push(vertex.boneIndices[0] ?? 0, 1);
      break;
    case 1:
    case 3: {
      const w = vertex.weights[0] ?? 0;
      push(vertex.boneIndices[0] ?? 0, w);
      push(vertex.boneIndices[1] ?? 0, 1 - w);
      break;
    }
    case 2:
    case 4:
      for (let i = 0; i < 4; i++) push(vertex.boneIndices[i] ?? 0, vertex.weights[i] ?? 0);
      break;
    default:
      push(vertex.boneIndices[0] ?? 0, 1);
  }
  let sum = raw.reduce((s, inf) => s + inf.weight, 0);
  if (sum <= 1e-9) {
    return [{ bone: Math.min(boneCount - 1, Math.max(0, vertex.boneIndices[0] ?? 0)), weight: 1 }];
  }
  // BDEF4 weights can be unnormalized; keep the strongest four.
  raw.sort((a, b) => b.weight - a.weight);
  const top = raw.slice(0, 4);
  sum = top.reduce((s, inf) => s + inf.weight, 0);
  return top.map((inf) => ({ bone: inf.bone, weight: inf.weight / sum }));
}

// ---------------------------------------------------------------------------
// Binary buffer builder
// ---------------------------------------------------------------------------

const COMPONENT = {
  UNSIGNED_SHORT: 5123,
  UNSIGNED_INT: 5125,
  FLOAT: 5126,
} as const;

const ATTR = 34962; // ARRAY_BUFFER
const ELEMENT = 34963; // ELEMENT_ARRAY_BUFFER

class GltfBuilder {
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

// ---------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------

function convertVec(v: Vec3, scale: number): Vec3 {
  return [v[0] * scale, v[1] * scale, -v[2] * scale];
}

function convertNormal(v: Vec3): Vec3 {
  return normalize([v[0], v[1], -v[2]]);
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** PMX stores colors as display (sRGB) values; glTF color factors are linear. */
function srgbToLinear(c: number): number {
  const v = clamp01(c);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function srgb3(v: Vec3): Vec3 {
  return [srgbToLinear(v[0]), srgbToLinear(v[1]), srgbToLinear(v[2])];
}

function normalizeTexturePath(path: string): string {
  // NFC so macOS's decomposed file names still match composed PMX paths.
  return path.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
}

function findTexture(textures: Map<string, PmxTexture> | undefined, path: string): PmxTexture | undefined {
  if (!textures || textures.size === 0) return undefined;
  const norm = normalizeTexturePath(path);
  const direct = textures.get(norm) ?? textures.get(norm.toLowerCase());
  if (direct) return direct;
  const base = norm.split('/').pop()?.toLowerCase();
  if (!base) return undefined;
  const stem = base.replace(/\.[^.]+$/, '');
  const stemMatches: PmxTexture[] = [];
  for (const [key, value] of textures) {
    const keyBase = normalizeTexturePath(key).split('/').pop()?.toLowerCase() ?? '';
    if (keyBase === base) return value;
    if (keyBase.replace(/\.[^.]+$/, '') === stem) stemMatches.push(value);
  }
  return stemMatches.length === 1 ? stemMatches[0] : undefined;
}

export function convertPmxToVrm(input: ArrayBuffer | Uint8Array, options: ConvertOptions = {}): ArrayBuffer {
  const pmx: PmxModel = parsePmx(input);
  const scale = options.scale ?? DEFAULT_SCALE;
  const boneCount = pmx.bones.length;
  const vertexCount = pmx.vertices.length;

  const json: Record<string, any> = {
    asset: { version: '2.0', generator: 'vrm-editor pmx-to-vrm' },
    extensionsUsed: [],
  };
  const builder = new GltfBuilder(json);

  // --- 1. Coordinate conversion + skeleton names ---
  const bonePosPmx = pmx.bones.map((bone) => bone.position);
  const bonePos = bonePosPmx.map((p) => convertVec(p, scale));
  const skel = buildSkeletonNames(pmx.bones);
  const humanoid = mapHumanoid(pmx.bones, skel);

  // --- 2. A-pose → T-pose ---
  const corrections = computeArmCorrections(bonePos, skel);
  const bonePosT = bonePos.map((p, i) => pointThrough(corrections.get(i), p));

  // Per-vertex influences are needed for geometry, T-pose baking and morphs.
  const vertexInfluences = pmx.vertices.map((v) => influencesOf(v, boneCount));

  // --- 3. Vertex attributes ---
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const joints = new Uint16Array(vertexCount * 4);
  const weights = new Float32Array(vertexCount * 4);
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];

  for (let i = 0; i < vertexCount; i++) {
    const vertex = pmx.vertices[i];
    const influences = vertexInfluences[i];
    const pmxPos = convertVec(vertex.position, scale);
    const pmxNormal = convertNormal(vertex.normal);

    let pos: Vec3 = [0, 0, 0];
    let normal: Vec3 = [0, 0, 0];
    for (const { bone, weight } of influences) {
      const correction = corrections.get(bone);
      const transformed = pointThrough(correction, pmxPos);
      const transformedNormal = vectorThrough(correction, pmxNormal);
      pos = add(pos, mul(transformed, weight));
      normal = add(normal, mul(transformedNormal, weight));
    }
    normal = normalize(normal);
    if (len(normal) < 1e-9) normal = [0, 1, 0];

    positions[i * 3] = pos[0];
    positions[i * 3 + 1] = pos[1];
    positions[i * 3 + 2] = pos[2];
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], pos[k]);
      max[k] = Math.max(max[k], pos[k]);
    }
    normals[i * 3] = normal[0];
    normals[i * 3 + 1] = normal[1];
    normals[i * 3 + 2] = normal[2];
    uvs[i * 2] = vertex.uv[0];
    uvs[i * 2 + 1] = vertex.uv[1];

    for (let k = 0; k < 4; k++) {
      const inf = influences[k];
      joints[i * 4 + k] = inf ? inf.bone : 0;
      weights[i * 4 + k] = inf ? inf.weight : 0;
    }
  }
  if (vertexCount === 0) {
    min[0] = min[1] = min[2] = 0;
    max[0] = max[1] = max[2] = 0;
  }

  const positionAccessor = builder.addAccessor(
    positions,
    COMPONENT.FLOAT,
    'VEC3',
    vertexCount,
    { min, max },
    ATTR,
  );
  const normalAccessor = builder.addAccessor(normals, COMPONENT.FLOAT, 'VEC3', vertexCount, {}, ATTR);
  const uvAccessor = builder.addAccessor(uvs, COMPONENT.FLOAT, 'VEC2', vertexCount, {}, ATTR);
  const jointsAccessor = builder.addAccessor(
    joints,
    COMPONENT.UNSIGNED_SHORT,
    'VEC4',
    vertexCount,
    {},
    ATTR,
  );
  const weightsAccessor = builder.addAccessor(weights, COMPONENT.FLOAT, 'VEC4', vertexCount, {}, ATTR);

  // --- 4. Skeletons: nodes, skin ---
  const children: number[][] = pmx.bones.map(() => []);
  const roots: number[] = [];
  skel.parents.forEach((parent, i) => {
    if (parent >= 0 && parent < boneCount) children[parent].push(i);
    else roots.push(i);
  });

  const usedNames = new Set<string>();
  const nodeName = (base: string, index: number): string => {
    let name = base.trim() || `bone_${index}`;
    if (usedNames.has(name)) name = `${name}_${index}`;
    usedNames.add(name);
    return name;
  };

  const nodes: any[] = pmx.bones.map((bone, i) => {
    const parent = skel.parents[i] >= 0 && skel.parents[i] < boneCount ? skel.parents[i] : -1;
    const translation = parent >= 0 ? sub(bonePosT[i], bonePosT[parent]) : bonePosT[i];
    const node: Record<string, any> = {
      name: nodeName(bone.nameJp || bone.nameEn, i),
      translation,
    };
    if (children[i].length > 0) node.children = children[i];
    return node;
  });

  const meshNodeIndex = boneCount;
  nodes.push({ name: 'PMX_Mesh', mesh: 0, skin: 0 });

  // Column-major inverse bind matrices: rest rotations are identity, so each
  // is a pure translation by -world position.
  const ibm = new Float32Array(boneCount * 16);
  for (let i = 0; i < boneCount; i++) {
    ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -bonePosT[i][0], -bonePosT[i][1], -bonePosT[i][2], 1], i * 16);
  }
  const ibmAccessor = builder.addAccessor(ibm, COMPONENT.FLOAT, 'MAT4', boneCount);

  // The skeleton root is the topmost ancestor of the hips bone.
  let skeletonRoot = humanoid.get('hips') ?? 0;
  for (let guard = 0; guard < boneCount; guard++) {
    const parent = skel.parents[skeletonRoot] ?? -1;
    if (parent < 0 || parent >= boneCount) break;
    skeletonRoot = parent;
  }

  json.nodes = nodes;
  json.scenes = [{ nodes: [...roots, meshNodeIndex] }];
  json.scene = 0;
  json.skins = [
    {
      inverseBindMatrices: ibmAccessor,
      skeleton: skeletonRoot,
      joints: Array.from({ length: boneCount }, (_, i) => i),
    },
  ];

  // --- 5. Indices (reverse winding for the handedness conversion) ---
  const indexCount = pmx.indices.length - (pmx.indices.length % 3);
  const reversed = new Array<number>(indexCount);
  for (let i = 0; i < indexCount; i += 3) {
    reversed[i] = pmx.indices[i];
    reversed[i + 1] = pmx.indices[i + 2];
    reversed[i + 2] = pmx.indices[i + 1];
  }
  const useU32 = vertexCount > 0xffff;
  const indicesTyped = useU32 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  for (let i = 0; i < indexCount; i++) indicesTyped[i] = reversed[i];
  const indexComponent = useU32 ? COMPONENT.UNSIGNED_INT : COMPONENT.UNSIGNED_SHORT;

  // --- 6. Textures / images / sampler ---
  json.samplers = [
    { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
  ];
  const textureCache = new Map<number, number | undefined>();
  const gltfTextureFor = (pmxIndex: number): number | undefined => {
    if (pmxIndex < 0 || pmxIndex >= pmx.textures.length) return undefined;
    if (textureCache.has(pmxIndex)) return textureCache.get(pmxIndex);
    const tex = findTexture(options.textures, pmx.textures[pmxIndex]);
    let result: number | undefined;
    if (tex) {
      const image = builder.addImage(tex.png);
      const textures: any[] = (json.textures ??= []);
      textures.push({ sampler: 0, source: image });
      result = textures.length - 1;
    }
    textureCache.set(pmxIndex, result);
    return result;
  };

  // Material alpha modes depend on whether the base texture has transparency.
  const textureHasAlpha = (pmxIndex: number): boolean => {
    if (pmxIndex < 0 || pmxIndex >= pmx.textures.length) return false;
    return findTexture(options.textures, pmx.textures[pmxIndex])?.hasAlpha === true;
  };
  // Soft (gradient) alpha needs blending; a hard cutout is better served by
  // alpha test, which keeps depth writes and avoids the popping of sorted,
  // double-sided transparent surfaces.
  const textureIsSoft = (pmxIndex: number): boolean => {
    if (pmxIndex < 0 || pmxIndex >= pmx.textures.length) return false;
    return findTexture(options.textures, pmx.textures[pmxIndex])?.softAlpha === true;
  };
  const textureRamp = (pmxIndex: number): PmxTextureRamp | undefined => {
    if (pmxIndex < 0 || pmxIndex >= pmx.textures.length) return undefined;
    return findTexture(options.textures, pmx.textures[pmxIndex])?.ramp;
  };
  const textureOpaqueFraction = (pmxIndex: number): number | undefined => {
    if (pmxIndex < 0 || pmxIndex >= pmx.textures.length) return undefined;
    return findTexture(options.textures, pmx.textures[pmxIndex])?.opaqueFraction;
  };

  // --- 7. Materials (MToon) ---
  const mtoonMaterials: any[] = [];
  for (const material of pmx.materials) {
    const baseTexture = gltfTextureFor(material.textureIndex);
    const sphereTexture = gltfTextureFor(material.sphereTextureIndex);
    const hasEdge = (material.flags & 0x10) !== 0;
    const alphaBlend = material.diffuse[3] < 0.999 || textureIsSoft(material.textureIndex);
    const alphaMask = !alphaBlend && textureHasAlpha(material.textureIndex);

    // MMD shades with a 1D toon ramp indexed by the light term. MToon cannot
    // index a texture by lighting, so use the ramp's dark color as the shade
    // color (the ambient is the floor) and its sharpness as the toony factor.
    // Feeding the ramp to shadeMultiplyTexture would sample it at the mesh UVs
    // instead, tinting the model with an unrelated part of the gradient.
    // toonFlag 1 means toonIndex is one of MMD's built-in shared toon ramps,
    // not an entry in this file's texture list.
    const ramp =
      material.toonFlag === 0 && material.toonIndex >= 0
        ? textureRamp(material.toonIndex)
        : undefined;
    // Without a ramp MMD uses its default (near-white) toon, so the diffuse
    // color is what the ramp would have contributed.
    const rampDark = ramp?.dark ?? [
      clamp01(material.diffuse[0]),
      clamp01(material.diffuse[1]),
      clamp01(material.diffuse[2]),
    ];
    const shadeColor: Vec3 = [
      material.ambient[0] + rampDark[0] * (1 - material.ambient[0]),
      material.ambient[1] + rampDark[1] * (1 - material.ambient[1]),
      material.ambient[2] + rampDark[2] * (1 - material.ambient[2]),
    ];

    const mtoon: Record<string, any> = {
      specVersion: '1.0',
      shadeColorFactor: srgb3(shadeColor),
      ...(ramp ? { shadingToonyFactor: ramp.toony } : {}),
      outlineWidthMode: hasEdge ? 'worldCoordinates' : 'none',
    };
    // The shade color is not multiplied by the base texture on its own: MToon
    // only samples shadeMultiplyTexture. Without it the shaded side renders as
    // a flat color, so point it at the same texture the lit side uses (what
    // MMD's toon shading multiplies too).
    if (baseTexture !== undefined) mtoon.shadeMultiplyTexture = { index: baseTexture };
    // A blended material whose texture is mostly opaque (a sheer overlay on a
    // solid garment) looks see-through and unstable without depth writes: the
    // lining behind it wins the sort depending on the camera. Writing depth
    // keeps the garment on top while its soft edges still blend.
    const opaqueFraction = textureOpaqueFraction(material.textureIndex);
    if (alphaBlend && opaqueFraction !== undefined && opaqueFraction >= 0.5) {
      mtoon.transparentWithZWrite = true;
    }
    if (hasEdge) {
      mtoon.outlineWidthFactor = Math.max(0.0001, material.edgeSize * 0.002);
      mtoon.outlineColorFactor = srgb3([material.edgeColor[0], material.edgeColor[1], material.edgeColor[2]]);
    }
    if (sphereTexture !== undefined && material.sphereMode !== 0) {
      mtoon.matcapTexture = { index: sphereTexture };
      mtoon.matcapFactor = [1, 1, 1];
    }

    mtoonMaterials.push({
      name: material.nameJp || material.nameEn || `material_${mtoonMaterials.length}`,
      doubleSided: (material.flags & 0x01) !== 0,
      alphaMode: alphaBlend ? 'BLEND' : alphaMask ? 'MASK' : 'OPAQUE',
      ...(alphaMask ? { alphaCutoff: 0.5 } : {}),
      pbrMetallicRoughness: {
        baseColorFactor: [
          srgbToLinear(material.diffuse[0]),
          srgbToLinear(material.diffuse[1]),
          srgbToLinear(material.diffuse[2]),
          clamp01(material.diffuse[3]),
        ],
        metallicFactor: 0,
        roughnessFactor: 1,
        ...(baseTexture !== undefined ? { baseColorTexture: { index: baseTexture } } : {}),
      },
      extensions: { VRMC_materials_mtoon: mtoon },
    });
  }
  json.materials = mtoonMaterials;
  if (mtoonMaterials.length > 0) json.extensionsUsed.push('VRMC_materials_mtoon');

  // --- 8. Morph targets (vertex morphs) ---
  const vertexMorphs: { morph: PmxMorph; targetIndex: number }[] = [];
  const targetNames: string[] = [];
  const targetAccessors: number[] = [];
  for (const morph of pmx.morphs) {
    if (morph.kind !== 'vertex') continue;
    const deltas = new Float32Array(vertexCount * 3);
    for (const { vertexIndex, offset } of morph.offsets) {
      if (vertexIndex < 0 || vertexIndex >= vertexCount) continue;
      // Convert to VRM space, then follow the vertex's T-pose arm rotation.
      const converted: Vec3 = [offset[0] * scale, offset[1] * scale, -offset[2] * scale];
      let rotated: Vec3 = [0, 0, 0];
      for (const { bone, weight } of vertexInfluences[vertexIndex]) {
        rotated = add(rotated, mul(vectorThrough(corrections.get(bone), converted), weight));
      }
      deltas[vertexIndex * 3] += rotated[0];
      deltas[vertexIndex * 3 + 1] += rotated[1];
      deltas[vertexIndex * 3 + 2] += rotated[2];
    }
    const dMin: Vec3 = [Infinity, Infinity, Infinity];
    const dMax: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < vertexCount; i++) {
      for (let k = 0; k < 3; k++) {
        const value = deltas[i * 3 + k];
        dMin[k] = Math.min(dMin[k], value);
        dMax[k] = Math.max(dMax[k], value);
      }
    }
    if (vertexCount === 0) {
      dMin[0] = dMin[1] = dMin[2] = 0;
      dMax[0] = dMax[1] = dMax[2] = 0;
    }
    const accessor = builder.addAccessor(
      deltas,
      COMPONENT.FLOAT,
      'VEC3',
      vertexCount,
      { min: dMin, max: dMax },
      ATTR,
    );
    const targetIndex = targetAccessors.length;
    targetAccessors.push(accessor);
    targetNames.push(morph.nameJp || morph.nameEn || `morph_${targetIndex}`);
    vertexMorphs.push({ morph, targetIndex });
  }

  // --- 9. Primitives (one per material) ---
  const attributes = {
    POSITION: positionAccessor,
    NORMAL: normalAccessor,
    TEXCOORD_0: uvAccessor,
    JOINTS_0: jointsAccessor,
    WEIGHTS_0: weightsAccessor,
  };
  const morphTargets =
    targetAccessors.length > 0
      ? { targets: targetAccessors.map((accessor) => ({ POSITION: accessor })) }
      : {};
  const primitives: any[] = [];
  let surfaceStart = 0;
  for (let m = 0; m < pmx.materials.length; m++) {
    const material = pmx.materials[m];
    const count = Math.max(0, material.surfaceCount);
    const start = surfaceStart;
    surfaceStart += count;
    if (count === 0 || start + count > indexCount) continue;
    const slice = indicesTyped.subarray(start, start + count);
    const indexAccessor = builder.addAccessor(slice, indexComponent, 'SCALAR', count, {}, ELEMENT);
    primitives.push({ attributes, indices: indexAccessor, material: m, ...morphTargets });
  }
  // A PMX whose materials are missing or all zero-sized still has surfaces;
  // draw them all as one untextured primitive rather than emitting no mesh.
  if (primitives.length === 0 && indexCount > 0) {
    const indexAccessor = builder.addAccessor(
      indicesTyped,
      indexComponent,
      'SCALAR',
      indexCount,
      {},
      ELEMENT,
    );
    primitives.push({ attributes, indices: indexAccessor, ...morphTargets });
  }
  if (primitives.length === 0) throw new Error('PMX has no mesh surfaces to convert');

  json.meshes = [
    {
      primitives,
      ...(targetAccessors.length > 0
        ? {
            weights: targetAccessors.map(() => 0),
            extras: { targetNames },
          }
        : {}),
    },
  ];

  // --- 10. VRM expressions ---
  const expressions = buildExpressions(pmx, vertexMorphs);

  // --- 11. Spring bones from rigid bodies / joints ---
  const springBone = buildSpringBone(pmx, bonePosT, scale, skel.parents, corrections);

  // --- 12. VRM extension + meta ---
  const humanBones: Record<string, { node: number }> = {};
  for (const [name, boneIndex] of humanoid) humanBones[name] = { node: boneIndex };

  const meta: Record<string, any> = {
    name: (pmx.nameEn || pmx.nameJp || 'PMX Model').trim(),
    version: '1.0',
    authors: ['Unknown'],
    licenseUrl: 'https://vrm.dev/licenses/1.0/',
    avatarPermission: 'onlyAuthor',
    commercialUsage: 'personalNonProfit',
    creditNotation: 'required',
    allowRedistribution: false,
    modification: 'prohibited',
    ...(options.meta ?? {}),
  };

  const vrm: Record<string, any> = {
    specVersion: '1.0',
    meta,
    humanoid: { humanBones },
  };
  if (expressions) vrm.expressions = expressions;

  json.extensions = { VRMC_vrm: vrm };
  json.extensionsUsed.push('VRMC_vrm');
  if (springBone) {
    json.extensions.VRMC_springBone = springBone;
    json.extensionsUsed.push('VRMC_springBone');
  }

  // --- 13. Pack the BIN chunk and wrap in GLB ---
  const bin = builder.finish();
  json.buffers = [{ byteLength: bin.length }];
  return writeGlb(json, bin);
}

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

const PRESET_BY_MORPH_NAME: Record<string, string> = {
  あ: 'aa',
  あ2: 'aa',
  い: 'ih',
  う: 'ou',
  え: 'ee',
  お: 'oh',
  まばたき: 'blink',
  ウィンク: 'blinkLeft',
  ウィンク2: 'blinkLeft',
  ウィンク右: 'blinkRight',
  ウィンク2右: 'blinkRight',
  ウインク: 'blinkLeft',
  ウインク右: 'blinkRight',
  笑い: 'happy',
  にこり: 'happy',
  怒り: 'angry',
  困る: 'sad',
  悲しみ: 'sad',
  じと目: 'relaxed',
  びっくり: 'surprised',
};

const VRM_PRESETS = new Set([
  'happy', 'angry', 'sad', 'relaxed', 'surprised',
  'aa', 'ih', 'ou', 'ee', 'oh',
  'blink', 'blinkLeft', 'blinkRight', 'neutral',
]);

function buildExpressions(
  pmx: PmxModel,
  vertexMorphs: { morph: PmxMorph; targetIndex: number }[],
): Record<string, any> | null {
  if (vertexMorphs.length === 0) return null;
  const targetIndexByMorph = new Map<PmxMorph, number>();
  for (const entry of vertexMorphs) targetIndexByMorph.set(entry.morph, entry.targetIndex);

  const preset: Record<string, any[]> = {};
  const custom: Record<string, any[]> = {};
  const usedCustomNames = new Set<string>();

  const resolve = (morph: PmxMorph, weight: number, out: { index: number; weight: number }[], depth: number) => {
    if (depth > 8 || weight <= 1e-6) return;
    if (morph.kind === 'vertex') {
      const index = targetIndexByMorph.get(morph);
      if (index !== undefined) out.push({ index, weight });
      return;
    }
    if (morph.kind === 'group' || morph.kind === 'flip') {
      for (const offset of morph.offsets) {
        const child = pmx.morphs[offset.morphIndex];
        if (child) resolve(child, weight * offset.weight, out, depth + 1);
      }
    }
  };

  for (const morph of pmx.morphs) {
    if (morph.kind !== 'vertex' && morph.kind !== 'group' && morph.kind !== 'flip') continue;
    const binds: { index: number; weight: number }[] = [];
    resolve(morph, 1, binds, 0);
    if (binds.length === 0) continue;

    const normalized = normalizeName(morph.nameJp || morph.nameEn);
    const presetName = PRESET_BY_MORPH_NAME[normalized];
    if (presetName) {
      const bucket = preset[presetName] ?? (preset[presetName] = []);
      for (const bind of binds) bucket.push({ node: pmx.bones.length, index: bind.index, weight: bind.weight });
    } else {
      let base = (morph.nameJp || morph.nameEn || `morph`).trim() || 'morph';
      if (VRM_PRESETS.has(base)) base = `${base}_morph`;
      let name = base;
      for (let n = 2; usedCustomNames.has(name); n++) name = `${base}_${n}`;
      usedCustomNames.add(name);
      custom[name] = binds.map((bind) => ({ node: pmx.bones.length, index: bind.index, weight: bind.weight }));
    }
  }

  const expression = (binds: any[]) => ({
    morphTargetBinds: binds,
    materialColorBinds: [],
    textureTransformBinds: [],
    isBinary: false,
    overrideBlink: 'none',
    overrideLookAt: 'none',
    overrideMouth: 'none',
  });

  const presetOut: Record<string, any> = {};
  for (const [name, binds] of Object.entries(preset)) presetOut[name] = expression(binds);
  const customOut: Record<string, any> = {};
  for (const [name, binds] of Object.entries(custom)) customOut[name] = expression(binds);

  return { preset: presetOut, custom: customOut };
}

// ---------------------------------------------------------------------------
// Spring bones
// ---------------------------------------------------------------------------

/** Collision radius of a rigid body: sphere/capsule radius, or the
 *  circumscribed sphere of a box (VRM has no box collider). */
function hitRadiusOf(body: PmxRigidBody, scale: number): number {
  const s = body.size;
  const radius =
    body.shape === 2
      ? Math.abs(s[0])
      : body.shape === 1
        ? Math.hypot(s[0], s[1], s[2]) / 2
        : Math.abs(s[0]);
  return Math.max(0.001, radius * scale);
}

function quatFromAxisAngle(axis: Vec3, angle: number): Quat {
  const half = angle / 2;
  const s = Math.sin(half);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

/** PMX body rotation (Euler radians) applied to the capsule's local +Y axis.
 *  MMD/Bullet compose the rotation as Rz·Ry·Rx. */
function eulerYAxis(euler: Vec3): Vec3 {
  const q = quatMultiply(
    quatMultiply(
      quatFromAxisAngle([0, 0, 1], euler[2]),
      quatFromAxisAngle([0, 1, 0], euler[1]),
    ),
    quatFromAxisAngle([1, 0, 0], euler[0]),
  );
  return quatRotate(q, [0, 1, 0]);
}

// MMD gravity in m/s². PMX masses are not kilograms, but the value only has to
// be consistent while comparing chains inside one model.
const MMD_GRAVITY = 9.8;
// Calibration against hand-authored VRM0 physics: an MMD hair joint with
// springRot ≈ 80 feels like VRM stiffness ≈ 3.
const STIFFNESS_REF = 80;
const STIFFNESS_AT_REF = 3;
const MIN_STIFFNESS = 0.05;
const MAX_STIFFNESS = 4;
const MAX_GRAVITY = 0.5;

/** The part of a PMX joint that decides how stiff a spring joint feels. */
interface JointSpring {
  /** Largest rotational spring constant of the joint (MMD units). */
  k: number;
  /** Largest rotational half-range allowed by the joint limits (radians). */
  limit: number;
  /** Distance from the joint pivot to the rigid body center, in meters. */
  lever: number;
  /** Stiffness this joint implies, used to pick between several joints on
   *  the same body. */
  score: number;
  /** True when the joint's other end is a static/kinematic body, i.e. this is
   *  the dynamic body's anchor/suspension joint (breast -> chest). */
  anchored?: boolean;
}

/** Rotational half-range (rad) below which a joint with no spring is treated
 *  as a locked/fixed constraint rather than a flexible spring. */
const LOCKED_LIMIT_EPS = 1e-4;

/**
 * Per dynamic rigid body, the joint spring that drives it. Joints are the only
 * place where MMD stores how much a hair strand resists bending; joint limits
 * stand in for the spring when it is zero (a tightly limited tail is stiff even
 * though its spring constant is 0).
 */
function collectJointSprings(pmx: PmxModel, scale: number): Map<number, JointSpring> {
  const out = new Map<number, JointSpring>();
  for (const joint of pmx.joints) {
    const k = Math.max(...joint.springRot.map(Math.abs), 0);
    const half = [0, 1, 2].map(
      (axis) => Math.abs(joint.rotLimitMax[axis] - joint.rotLimitMin[axis]) / 2,
    );
    const rawLimit = Math.max(...half);
    // A joint whose every rotational DOF is locked (zero allowed range) and
    // which has no spring is a rigid fixed/coupling constraint. MMD soft-body
    // rigs use whole webs of these between helper masses (e.g. 左胸_回転2 or the
    // 固定 left-right link); the 1e-3 limit floor below must not turn their zero
    // range into a huge fake stiffness, so skip locked constraints entirely.
    const isLockedConstraint = rawLimit <= LOCKED_LIMIT_EPS && k <= LOCKED_LIMIT_EPS;
    if (isLockedConstraint) continue;
    const limit = Math.max(rawLimit, 1e-3);

    for (const bodyIndex of [joint.rigidBodyA, joint.rigidBodyB]) {
      if (bodyIndex < 0 || bodyIndex >= pmx.rigidBodies.length) continue;
      const body = pmx.rigidBodies[bodyIndex];
      if (body.physicsMode === 0) continue;
      if (body.boneIndex < 0 || body.boneIndex >= pmx.bones.length) continue;

      // The joint's other end. A static/kinematic body marks this joint as the
      // dynamic body's anchor/suspension (breast -> chest). Prefer that over a
      // joint between two dynamic bodies, which in soft-body rigs is often a
      // tight coupling between helper masses rather than the visible spring.
      const otherIndex = bodyIndex === joint.rigidBodyA ? joint.rigidBodyB : joint.rigidBodyA;
      const otherBody =
        otherIndex >= 0 && otherIndex < pmx.rigidBodies.length
          ? pmx.rigidBodies[otherIndex]
          : undefined;
      const anchored = otherBody?.physicsMode === 0;

      const lever = Math.max(len(sub(body.position, joint.position)) * scale, 0.01);
      const torque = Math.max(body.mass, 1e-4) * MMD_GRAVITY * lever;
      const score = Math.max(k, torque / Math.max(limit, 1e-3));
      const existing = out.get(bodyIndex);
      const better =
        !existing ||
        (anchored && !existing.anchored) ||
        (anchored === existing.anchored && score > existing.score);
      if (better) out.set(bodyIndex, { k, limit, lever, score, anchored });
    }
  }
  return out;
}

function buildSpringBone(
  pmx: PmxModel,
  bonePosT: Vec3[],
  scale: number,
  boneParents: number[],
  corrections: Map<number, BoneCorrection>,
): Record<string, any> | null {
  const boneCount = pmx.bones.length;
  const parentOf = (n: number): number => {
    const parent = boneParents[n] ?? -1;
    return parent >= 0 && parent < boneCount ? parent : -1;
  };

  // Colliders from static rigid bodies attached to bones, bucketed by the
  // MMD collision group they belong to (the group a spring collides with is
  // decided by the PMX collision masks below).
  const colliders: any[] = [];
  const colliderIndicesByGroup = new Map<number, number[]>();
  const staticMaskByGroup = new Map<number, number>();
  for (const body of pmx.rigidBodies) {
    if (body.physicsMode !== 0) continue;
    if (body.boneIndex < 0 || body.boneIndex >= boneCount) continue;
    const node = body.boneIndex;
    const correction = corrections.get(node);
    // Rigid-body transforms are in model space; bring the collider through the
    // arm T-pose baking and then express it in the node's local space.
    const center = pointThrough(correction, convertVec(body.position, scale));
    const offset = sub(center, bonePosT[node]);
    const axis = normalize(
      quatRotate(correction?.rot ?? IDENTITY_QUAT, convertVec(eulerYAxis(body.rotation), 1)),
    );
    if (body.shape === 2) {
      // Capsule: size = (radius, height, radius), centered on the body
      // position and lying along the body's local Y axis.
      const height = Math.abs(body.size[1]) * scale;
      const head = sub(offset, mul(axis, height / 2));
      colliders.push({
        node,
        shape: {
          capsule: {
            offset: head,
            radius: Math.max(0.001, Math.abs(body.size[0]) * scale),
            tail: add(head, mul(axis, height)),
          },
        },
      });
    } else {
      colliders.push({
        node,
        shape: { sphere: { offset, radius: hitRadiusOf(body, scale) } },
      });
    }
    const group = body.group & 0x0f;
    const list = colliderIndicesByGroup.get(group) ?? [];
    list.push(colliders.length - 1);
    colliderIndicesByGroup.set(group, list);
    staticMaskByGroup.set(group, (staticMaskByGroup.get(group) ?? 0) | body.collisionMask);
  }

  const colliderGroups: any[] = [];
  const colliderGroupByMmdGroup = new Map<number, number>();
  for (const [group, indices] of [...colliderIndicesByGroup.entries()].sort((a, b) => a[0] - b[0])) {
    colliderGroupByMmdGroup.set(group, colliderGroups.length);
    colliderGroups.push({ name: `PMX_Collider_Group_${group}`, colliders: indices });
  }

  // Springs from the bone hierarchy of bones carrying dynamic rigid bodies.
  // Rigid-body joint graphs are only a proxy for those bones: they may branch,
  // repeat a bone, skip bones or be missing links entirely, which used to drop
  // whole hair strands. Walking the bones keeps every strand in root → tip
  // order, which is what a VRM spring requires.
  const bodyByBone = new Map<number, number>();
  for (let i = 0; i < pmx.rigidBodies.length; i++) {
    const body = pmx.rigidBodies[i];
    if (body.physicsMode === 0) continue;
    if (body.boneIndex < 0 || body.boneIndex >= boneCount) continue;
    const existing = bodyByBone.get(body.boneIndex);
    if (existing === undefined || hitRadiusOf(body, scale) > hitRadiusOf(pmx.rigidBodies[existing], scale)) {
      bodyByBone.set(body.boneIndex, i);
    }
  }
  const jointSprings = collectJointSprings(pmx, scale);

  const children: number[][] = pmx.bones.map(() => []);
  for (let i = 0; i < boneCount; i++) {
    const parent = parentOf(i);
    if (parent >= 0) children[parent].push(i);
  }

  // Does a subtree contain a bone with a dynamic body? Prunes the walk and
  // distinguishes branch points from ordinary children. Malformed parent
  // cycles are cut by the `visiting` guard.
  const hasPhysics = new Array<boolean | undefined>(boneCount).fill(undefined);
  const visiting = new Set<number>();
  const subtreeHasPhysics = (node: number): boolean => {
    const cached = hasPhysics[node];
    if (cached !== undefined) return cached;
    if (visiting.has(node)) return false;
    visiting.add(node);
    let found = bodyByBone.has(node);
    for (const child of children[node]) {
      if (subtreeHasPhysics(child)) found = true;
    }
    visiting.delete(node);
    hasPhysics[node] = found;
    return found;
  };

  const springs: any[] = [];
  const emitSpring = (run: number[]): void => {
    if (run.length === 0) return;
    let ownMask = 0;
    let ownGroups = 0;
    for (const boneIndex of run) {
      const body = pmx.rigidBodies[bodyByBone.get(boneIndex)!];
      ownMask |= body.collisionMask;
      ownGroups |= 1 << (body.group & 0x0f);
    }
    // MMD collides a body with a group when either side's mask names the
    // other's group; mirror that onto VRM collider groups.
    const groups: number[] = [];
    for (const [mmdGroup, groupIndex] of colliderGroupByMmdGroup) {
      if (
        (ownMask & (1 << mmdGroup)) !== 0 ||
        ((staticMaskByGroup.get(mmdGroup) ?? 0) & ownGroups) !== 0
      ) {
        groups.push(groupIndex);
      }
    }
    const joints: any[] = run.map((boneIndex) => {
      const body = pmx.rigidBodies[bodyByBone.get(boneIndex)!];
      const joint = jointSprings.get(bodyByBone.get(boneIndex)!);
      const mass = Math.max(body.mass, 1e-4);
      const lever = joint?.lever ?? 0.05;
      const limit = joint?.limit ?? 0.5;
      // Gravity torque the joint has to hold, and the spring constant that
      // actually resists it (the joint limits add stiffness when there is no
      // explicit spring).
      const torque = mass * MMD_GRAVITY * lever;
      const k = Math.max(joint?.k ?? 0, torque / Math.max(limit, 1e-3));
      const stiffness = Math.min(
        MAX_STIFFNESS,
        Math.max(MIN_STIFFNESS, (k * STIFFNESS_AT_REF) / STIFFNESS_REF),
      );
      // Equilibrium sag angle: sin θ = torque / k, capped by the joint limit.
      const sag = Math.min(limit, Math.atan2(torque, k));
      return {
        node: boneIndex,
        hitRadius: hitRadiusOf(body, scale),
        stiffness,
        gravityPower: Math.min(MAX_GRAVITY, Math.max(0, Math.sin(sag) * stiffness)),
        gravityDir: [0, -1, 0],
        // MMD damping is the velocity retention per step, like VRM drag.
        dragForce: Math.min(0.95, Math.max(0.05, body.linearDamping)),
      };
    });

    // VRMC_springBone chains are segments: the loader instantiates a runtime
    // joint only for each consecutive (node, child) pair, and the final entry is
    // the terminal tail/end node (its own settings are ignored). A lone physics
    // bone such as a breast would otherwise be emitted as a one-joint spring,
    // which three-vrm turns into zero runtime joints. Append the last bone's
    // first child — the modeled tip (左胸先 / 右胸先, the next hair bone, …) — as
    // that tail, mirroring the `..._end` nodes in hand-authored VRM1 springs.
    // Leaf tip bones have no child; their chain already pairs via the preceding
    // joint, and isolated leaf accessories simply stay without a tail node.
    const lastBone = run[run.length - 1];
    const tailNode = children[lastBone]?.[0];
    if (tailNode !== undefined && tailNode !== lastBone) {
      joints.push({ node: tailNode });
    }

    springs.push({
      name: `spring_${springs.length}`,
      joints,
      colliderGroups: groups,
    });
  };

  // Collect physics bones down one path. At a branch, finish the shared prefix
  // as its own spring and continue each branch as a fresh linear chain; the
  // prefix spring is emitted first so consumers update it before its branches.
  const walked = new Set<number>();
  const walk = (node: number, run: number[]): void => {
    if (walked.has(node)) return; // guards malformed parent cycles
    walked.add(node);
    if (bodyByBone.has(node)) run.push(node);
    const branches = children[node].filter((child) => subtreeHasPhysics(child));
    if (branches.length === 0) {
      emitSpring(run);
    } else if (branches.length === 1) {
      walk(branches[0], run);
    } else {
      emitSpring(run);
      for (const branch of branches) walk(branch, []);
    }
  };

  const hasPhysicsAncestor = (bone: number): boolean => {
    let current = parentOf(bone);
    for (let guard = 0; current >= 0 && guard <= boneCount; guard++) {
      if (bodyByBone.has(current)) return true;
      current = parentOf(current);
    }
    return false;
  };
  for (const bone of bodyByBone.keys()) {
    if (!hasPhysicsAncestor(bone)) walk(bone, []);
  }

  if (colliders.length === 0 && springs.length === 0) return null;

  return { specVersion: '1.0', colliders, colliderGroups, springs };
}
