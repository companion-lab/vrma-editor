// VRM/glTF (GLB) → PMX 2.0 exporter.
//
// Runs on the *edited* GLB produced by exportEditedModel, so materials,
// hidden parts, proportions, expressions and wardrobe edits are all included.
// The model is rebuilt as an MMD-ready PMX:
//
//   1. glTF accessors read straight out of the BIN chunk
//   2. a canonical MMD skeleton (exportRig) with A-pose rebake and leg IK
//   3. vertices skinned at rest (joint world matrices × inverse bind), then
//      mapped to PMX space (left-handed, MMD units) and A-pose-corrected
//   4. one PMX material per glTF primitive, textures extracted from the BIN
//   5. morph targets → PMX vertex morphs; VRM expressions → group morphs
//   6. spring bones → PMX rigid bodies/joints (exportPhysics)
//   7. PMX binary (write.ts) packed with its textures into a ZIP (zip.ts)

import { parseGlb } from '../vrmedit/glb';
import { buildRig, pointThrough, vectorThrough, type ArmCorrection } from './exportRig';
import { exportPhysics } from './exportPhysics';
import { add, clamp, normalize, sub } from './math';
import type {
  PmxBone,
  PmxDisplayFrame,
  PmxMaterial,
  PmxModel,
  PmxMorph,
  PmxVertex,
  Vec3,
} from './parse';
import { makeHeader, writePmx } from './write';
import { createZip } from './zip';

export interface PmxExportOptions {
  /** Model name; defaults to the VRM meta name. */
  name?: string;
  /** Meters per PMX unit (MMD's default is 0.08). */
  scale?: number;
  /** Export spring-bone physics (default true). */
  includePhysics?: boolean;
  /** Rebake the arms from T-pose to MMD's A-pose (default true). */
  aPose?: boolean;
  upperArmAngleDeg?: number;
  lowerArmAngleDeg?: number;
}

export interface PmxTextureFile {
  path: string;
  bytes: Uint8Array;
  mimeType: string;
}

export interface PmxExportStats {
  vertices: number;
  indices: number;
  materials: number;
  bones: number;
  morphs: number;
  textures: number;
  rigidBodies: number;
  joints: number;
}

export interface PmxExportResult {
  pmx: Uint8Array;
  textures: PmxTextureFile[];
  zip: Uint8Array;
  /** Suggested base file name (no extension). */
  name: string;
  stats: PmxExportStats;
}

// ---------------------------------------------------------------------------
// Matrices (column-major 4x4)
// ---------------------------------------------------------------------------

type Mat4 = number[];

function identity(): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiply(a: Mat4, b: Mat4): Mat4 {
  const out: Mat4 = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

function transformPoint(m: Mat4, v: Vec3): Vec3 {
  const [x, y, z] = v;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function transformDirection(m: Mat4, v: Vec3): Vec3 {
  const [x, y, z] = v;
  return [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];
}

function translationOf(m: Mat4): Vec3 {
  return [m[12], m[13], m[14]];
}

function fromNode(node: Record<string, any>): Mat4 {
  if (Array.isArray(node.matrix)) return [...node.matrix];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  return [
    (1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0,
    2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0,
    2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function readComponent(view: DataView, offset: number, type: number): number {
  switch (type) {
    case 5120: return view.getInt8(offset);
    case 5121: return view.getUint8(offset);
    case 5122: return view.getInt16(offset, true);
    case 5123: return view.getUint16(offset, true);
    case 5125: return view.getUint32(offset, true);
    case 5126: return view.getFloat32(offset, true);
    default: throw new Error(`Unsupported glTF component type ${type}`);
  }
}

function normalizeComponent(v: number, type: number): number {
  switch (type) {
    case 5120: return Math.max(v / 127, -1);
    case 5121: return v / 255;
    case 5122: return Math.max(v / 32767, -1);
    case 5123: return v / 65535;
    default: return v;
  }
}

type AccessorValues = Float32Array | Uint32Array;

interface AccessorData {
  values: AccessorValues;
  count: number;
  itemSize: number;
}

/** Read an accessor (including sparse overrides) from the GLB BIN chunk.
 *  Float and normalized accessors come back as Float32Array, plain integer
 *  accessors (indices, joints) as Uint32Array, to keep large models cheap. */
function readAccessor(json: Record<string, any>, bin: Uint8Array, index: number): AccessorData {
  const accessor = json.accessors?.[index];
  if (!accessor) throw new Error(`glTF accessor ${index} is missing`);
  const count: number = accessor.count ?? 0;
  const itemSize: number = accessor.type === 'SCALAR' ? 1 : accessor.type === 'VEC2' ? 2 : accessor.type === 'VEC3' ? 3 : accessor.type === 'VEC4' ? 4 : 16;
  const componentType: number = accessor.componentType;
  const componentSize = COMPONENT_SIZE[componentType];
  const normalized = accessor.normalized === true && componentType !== 5126;
  const asFloat = componentType === 5126 || normalized;
  const values: AccessorValues = asFloat
    ? new Float32Array(count * itemSize)
    : new Uint32Array(count * itemSize);
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);

  const write = (target: number, offset: number) => {
    const raw = readComponent(view, offset, componentType);
    values[target] = normalized ? normalizeComponent(raw, componentType) : raw;
  };

  if (accessor.bufferView != null) {
    const bv = json.bufferViews[accessor.bufferView];
    const stride = bv.byteStride ?? componentSize * itemSize;
    const base = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < itemSize; k++) write(i * itemSize + k, base + i * stride + k * componentSize);
    }
  }

  const sparse = accessor.sparse;
  if (sparse) {
    const idxBv = json.bufferViews[sparse.indices.bufferView];
    const valBv = json.bufferViews[sparse.values.bufferView];
    const idxType: number = sparse.indices.componentType;
    const idxSize = COMPONENT_SIZE[idxType];
    const idxBase = (idxBv.byteOffset ?? 0) + (sparse.indices.byteOffset ?? 0);
    const valBase = (valBv.byteOffset ?? 0) + (sparse.values.byteOffset ?? 0);
    for (let i = 0; i < sparse.count; i++) {
      const target = readComponent(view, idxBase + i * idxSize, idxType);
      for (let k = 0; k < itemSize; k++) write(target * itemSize + k, valBase + (i * itemSize + k) * componentSize);
    }
  }

  return { values, count, itemSize };
}

// ---------------------------------------------------------------------------
// Text / texture helpers
// ---------------------------------------------------------------------------

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64Decode(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = BASE64.indexOf(clean[i]);
    const b = BASE64.indexOf(clean[i + 1]);
    const c = BASE64.indexOf(clean[i + 2]);
    const d = BASE64.indexOf(clean[i + 3]);
    if (a < 0 || b < 0) break;
    out.push((a << 2) | (b >> 4));
    if (c >= 0) out.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) out.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(out);
}

function sniffMime(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return 'application/octet-stream';
}

function extensionFor(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/bmp') return 'bmp';
  return 'bin';
}

function sanitizeName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

/** MMD cannot display WebP; re-encode through a canvas when running in a browser. */
async function toMmdImage(bytes: Uint8Array, mime: string): Promise<{ bytes: Uint8Array; mime: string }> {
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/bmp') return { bytes, mime };
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return { bytes, mime };
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { bytes, mime };
    ctx.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) return { bytes, mime };
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/png' };
  } catch {
    return { bytes, mime };
  }
}

const LINEAR_TO_SRGB = (c: number) =>
  c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055;
const srgb = (c: number) => Math.min(1, Math.max(0, LINEAR_TO_SRGB(c)));

// ---------------------------------------------------------------------------
// Expressions (VRM 1.0 presets/custom or VRM 0.x blendShapeGroups)
// ---------------------------------------------------------------------------

const V0_PRESET_TO_V1: Record<string, string> = {
  joy: 'happy',
  angry: 'angry',
  sorrow: 'sad',
  fun: 'relaxed',
  blink: 'blink',
  blink_l: 'blinkLeft',
  blink_r: 'blinkRight',
  a: 'aa',
  i: 'ih',
  u: 'ou',
  e: 'ee',
  o: 'oh',
  look_up: 'lookUp',
  look_down: 'lookDown',
  look_left: 'lookLeft',
  look_right: 'lookRight',
};

function mmdExpressionName(name: string): string {
  const map: Record<string, string> = {
    blink: 'まばたき',
    blinkLeft: 'ウィンク',
    blinkRight: 'ウィンク右',
    aa: 'あ',
    ih: 'い',
    ou: 'う',
    ee: 'え',
    oh: 'お',
    happy: '笑い',
    angry: '怒り',
    sad: '困る',
    relaxed: 'にっこり',
    lookUp: '上',
    lookDown: '下',
    lookLeft: '左',
    lookRight: '右',
    neutral: '',
  };
  return map[name] ?? name;
}

function panelFor(name: string): number {
  if (/blink|eye|look|ウィンク|まばたき|^[上下左右]$/.test(name)) return 2;
  if (/^(あ|い|う|え|お)$/.test(name)) return 3;
  if (/笑|怒|困|にっこり/.test(name)) return 1;
  return 4;
}

interface ExpressionBind {
  key: string;
  weight: number;
}

interface ExpressionDef {
  name: string;
  mmdName: string;
  panel: number;
  binds: ExpressionBind[];
}

function collectExpressions(json: Record<string, any>): ExpressionDef[] {
  const out: ExpressionDef[] = [];
  const v1 = json.extensions?.VRMC_vrm?.expressions;
  if (v1) {
    const groups = { ...(v1.preset ?? {}), ...(v1.custom ?? {}) };
    for (const [name, expr] of Object.entries<any>(groups)) {
      const binds: ExpressionBind[] = [];
      for (const bind of expr?.morphTargetBinds ?? []) {
        const mesh = bind?.node != null ? json.nodes?.[bind.node]?.mesh : undefined;
        if (mesh == null || bind.index == null) continue;
        binds.push({ key: `${mesh}:${bind.index}`, weight: bind.weight ?? 1 });
      }
      if (binds.length > 0) {
        out.push({ name, mmdName: mmdExpressionName(name) || name, panel: panelFor(name), binds });
      }
    }
    return out;
  }

  for (const group of json.extensions?.VRM?.blendShapeMaster?.blendShapeGroups ?? []) {
    const name = (group.presetName && V0_PRESET_TO_V1[group.presetName]) || group.name || `group_${out.length}`;
    const binds: ExpressionBind[] = [];
    for (const bind of group.binds ?? []) {
      if (bind.mesh == null || bind.index == null) continue;
      binds.push({ key: `${bind.mesh}:${bind.index}`, weight: (bind.weight ?? 100) / 100 });
    }
    if (binds.length > 0) {
      out.push({ name, mmdName: mmdExpressionName(name) || name, panel: panelFor(name), binds });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Exporter
// ---------------------------------------------------------------------------

export async function exportGlbToPmx(glb: ArrayBuffer, options: PmxExportOptions = {}): Promise<PmxExportResult> {
  const { json, bin } = parseGlb(glb);
  if (!bin) throw new Error('The model has no BIN chunk to export from');
  const scale = options.scale ?? 0.08;
  const toPmx = (v: Vec3): Vec3 => [v[0] / scale, v[1] / scale, -v[2] / scale];
  const toPmxDir = (v: Vec3): Vec3 => normalize([v[0], v[1], -v[2]]);

  // --- Node world matrices -------------------------------------------------
  const nodes: any[] = json.nodes ?? [];
  const parentOf = new Map<number, number>();
  nodes.forEach((node, i) => {
    for (const child of node.children ?? []) parentOf.set(child, i);
  });
  const worldCache: (Mat4 | undefined)[] = new Array(nodes.length);
  const worldMatrix = (index: number): Mat4 => {
    const cached = worldCache[index];
    if (cached) return cached;
    const chain: number[] = [];
    let cur: number | undefined = index;
    while (cur != null && !worldCache[cur]) {
      chain.push(cur);
      cur = parentOf.get(cur);
    }
    let m: Mat4 = cur != null ? worldCache[cur]! : identity();
    for (let k = chain.length - 1; k >= 0; k--) {
      m = multiply(m, fromNode(nodes[chain[k]] ?? {}));
      worldCache[chain[k]] = m;
    }
    return worldCache[index]!;
  };
  const nodePositionPmx = (node: number): Vec3 => toPmx(translationOf(worldMatrix(node)));

  const nearestBone = (node: number, nodeToBone: Map<number, number>, fallback: number): number => {
    let cur: number | undefined = node;
    while (cur != null) {
      const bone = nodeToBone.get(cur);
      if (bone != null) return bone;
      cur = parentOf.get(cur);
    }
    return fallback;
  };

  // --- Spring / collider nodes must exist as bones -------------------------
  const extraNodes = new Set<number>();
  const springExt = json.extensions?.VRMC_springBone;
  if (springExt) {
    for (const spring of springExt.springs ?? []) {
      for (const joint of spring?.joints ?? []) if (joint?.node != null) extraNodes.add(joint.node);
    }
    for (const collider of springExt.colliders ?? []) if (collider?.node != null) extraNodes.add(collider.node);
  }
  const secondary = json.extensions?.VRM?.secondaryAnimation;
  if (secondary) {
    for (const group of secondary.boneGroups ?? []) {
      for (const node of group?.bones ?? []) extraNodes.add(node);
    }
    for (const group of secondary.colliderGroups ?? []) if (group?.node != null) extraNodes.add(group.node);
  }

  // --- Skeleton ------------------------------------------------------------
  const rig = buildRig(
    json,
    nodePositionPmx,
    extraNodes,
    options.aPose === false
      ? { upperArmAngleDeg: 0, lowerArmAngleDeg: 0 }
      : { upperArmAngleDeg: options.upperArmAngleDeg, lowerArmAngleDeg: options.lowerArmAngleDeg },
  );
  const corrections = rig.corrections;

  // --- Skinning matrices per skin -----------------------------------------
  const skinCache = new Map<number, Mat4[]>();
  const skinMatrices = (skinIndex: number): Mat4[] => {
    const cached = skinCache.get(skinIndex);
    if (cached) return cached;
    const skin = json.skins?.[skinIndex];
    if (!skin) return [];
    const ibm =
      skin.inverseBindMatrices != null ? readAccessor(json, bin, skin.inverseBindMatrices) : null;
    const out = (skin.joints ?? []).map((joint: number, j: number) => {
      const world = worldMatrix(joint);
      if (!ibm) return world;
      const inverse = Array.from(ibm.values.slice(j * 16, j * 16 + 16));
      return multiply(world, inverse);
    });
    skinCache.set(skinIndex, out);
    return out;
  };

  // --- Vertex / face / material / morph accumulation -----------------------
  const vertices: PmxVertex[] = [];  const indices: number[] = [];
  const materials: PmxMaterial[] = [];
  const textureFiles: PmxTextureFile[] = [];
  const textureIndexByImage = new Map<number, number>();
  const usedTexturePaths = new Set<string>();

  interface VertexMorphBuild {
    mesh: number;
    target: number;
    offsets: { vertexIndex: number; offset: Vec3 }[];
    /** Shared vertex blocks can be visited by several primitives. */
    seen: Set<number>;
  }
  const vertexMorphBuilds = new Map<string, VertexMorphBuild>();
  /** Attribute key → first PMX vertex index of that shared vertex block. */
  const vertexBlockCache = new Map<string, number>();

  const textureIndexForImage = async (imageIndex: number | null | undefined): Promise<number> => {
    if (imageIndex == null) return -1;
    const existing = textureIndexByImage.get(imageIndex);
    if (existing != null) return existing;

    const image = json.images?.[imageIndex];
    let bytes: Uint8Array | null = null;
    let mime = image?.mimeType ?? '';
    if (image?.bufferView != null) {
      const bv = json.bufferViews[image.bufferView];
      const start = bv?.byteOffset ?? 0;
      bytes = bin.subarray(start, start + (bv?.byteLength ?? 0));
    } else if (typeof image?.uri === 'string') {
      const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(image.uri);
      if (match) {
        bytes = match[2] ? base64Decode(match[3]) : new TextEncoder().encode(decodeURIComponent(match[3]));
        mime = mime || match[1] || '';
      }
    }
    if (!bytes || bytes.length === 0) return -1;
    if (!mime) mime = sniffMime(bytes);
    const converted = await toMmdImage(bytes, mime);
    mime = converted.mime;

    const base = sanitizeName(image?.name ?? '', `texture_${imageIndex}`);
    let path = `textures/${base}.${extensionFor(mime)}`;
    if (usedTexturePaths.has(path)) path = `textures/${base}_${imageIndex}.${extensionFor(mime)}`;
    usedTexturePaths.add(path);

    textureFiles.push({ path, bytes: converted.bytes, mimeType: mime });
    const index = textureFiles.length - 1;
    textureIndexByImage.set(imageIndex, index);
    return index;
  };

  const materialIndexByPrimitive: number[] = [];
  const surfaceCountByPrimitive: number[] = [];

  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
    const node = nodes[nodeIndex];
    if (node.mesh == null) continue;
    const mesh = json.meshes?.[node.mesh];
    if (!mesh) continue;
    const skinned = node.skin != null;
    const skinMats = skinned ? skinMatrices(node.skin) : null;
    const skinJoints: number[] = skinned ? json.skins[node.skin].joints ?? [] : [];
    const nodeWorld = worldMatrix(nodeIndex);

    for (const primitive of mesh.primitives ?? []) {
      if ((primitive.mode ?? 4) !== 4) continue; // triangles only
      const attributes = primitive.attributes ?? {};
      if (attributes.POSITION == null) continue;

      const position = readAccessor(json, bin, attributes.POSITION);
      const normal = attributes.NORMAL != null ? readAccessor(json, bin, attributes.NORMAL) : null;
      const uv = attributes.TEXCOORD_0 != null ? readAccessor(json, bin, attributes.TEXCOORD_0) : null;
      const joints = attributes.JOINTS_0 != null ? readAccessor(json, bin, attributes.JOINTS_0) : null;
      const weights = attributes.WEIGHTS_0 != null ? readAccessor(json, bin, attributes.WEIGHTS_0) : null;

      // Primitives of one mesh usually share the same attribute accessors
      // (the PMX importer emits one primitive per material over one vertex
      // buffer), so append each distinct vertex block only once.
      const attributeKey = [
        nodeIndex,
        skinned ? node.skin : -1,
        attributes.POSITION,
        attributes.NORMAL ?? -1,
        attributes.TEXCOORD_0 ?? -1,
        attributes.JOINTS_0 ?? -1,
        attributes.WEIGHTS_0 ?? -1,
      ].join(':');
      let vertexStart = vertexBlockCache.get(attributeKey);

      // Normalized (at most 4) bone influences for one vertex. Recomputed for
      // the morph pass instead of being stored, which matters for big models.
      const influencesAt = (i: number): { bone: number; weight: number; slot: number }[] => {
        const list: { bone: number; weight: number; slot: number }[] = [];
        if (skinned && joints && weights) {
          for (let k = 0; k < 4; k++) {
            const w = weights.values[i * weights.itemSize + k] ?? 0;
            if (w <= 1e-6) continue;
            const slot = Math.round(joints.values[i * joints.itemSize + k] ?? 0);
            const jointNode = skinJoints[slot];
            const bone = jointNode != null ? rig.nodeToBone.get(jointNode) : undefined;
            if (bone == null) continue;
            list.push({ bone, weight: w, slot });
          }
        }
        let total = list.reduce((n, inf) => n + inf.weight, 0);
        if (list.length === 0 || total <= 1e-9) {
          return [{ bone: nearestBone(nodeIndex, rig.nodeToBone, rig.centerBone), weight: 1, slot: -1 }];
        }
        list.sort((a, b) => b.weight - a.weight);
        const top = list.slice(0, 4);
        total = top.reduce((n, inf) => n + inf.weight, 0);
        return top.map((inf) => ({ bone: inf.bone, weight: inf.weight / total, slot: inf.slot }));
      };

      if (vertexStart == null) {
        vertexStart = vertices.length;
        for (let i = 0; i < position.count; i++) {
        const rawPos: Vec3 = [position.values[i * 3], position.values[i * 3 + 1], position.values[i * 3 + 2]];
        const rawNormal: Vec3 = normal
          ? [normal.values[i * 3], normal.values[i * 3 + 1], normal.values[i * 3 + 2]]
          : [0, 1, 0];

        const influences = influencesAt(i);

        // Rest world position (skinning bakes proportion/bone-scale edits).
        let worldPos: Vec3 = [0, 0, 0];
        let worldNormal: Vec3 = [0, 0, 0];
        for (const inf of influences) {
          const matrix = skinned && skinMats && inf.slot >= 0 ? skinMats[inf.slot] : nodeWorld;
          worldPos = add(worldPos, mulVec(transformPoint(matrix, rawPos), inf.weight));
          worldNormal = add(worldNormal, mulVec(transformDirection(matrix, rawNormal), inf.weight));
        }
        worldNormal = normalize(worldNormal);
        if (worldNormal[0] === 0 && worldNormal[1] === 0 && worldNormal[2] === 0) worldNormal = [0, 1, 0];

        // To PMX space, then A-pose correction blended per influence.
        const pmxPos = toPmx(worldPos);
        const pmxNormal = toPmxDir(worldNormal);
        let finalPos: Vec3 = [0, 0, 0];
        let finalNormal: Vec3 = [0, 0, 0];
        for (const inf of influences) {
          const correction = corrections.get(inf.bone);
          finalPos = add(finalPos, mulVec(pointThrough(correction, pmxPos), inf.weight));
          finalNormal = add(finalNormal, mulVec(vectorThrough(correction, pmxNormal), inf.weight));
        }
        finalNormal = normalize(finalNormal);
        if (finalNormal[0] === 0 && finalNormal[1] === 0 && finalNormal[2] === 0) finalNormal = [0, 1, 0];

        const weightType = influences.length <= 1 ? 0 : influences.length === 2 ? 1 : 2;
        const boneIndices = influences.map((inf) => inf.bone);
        const weightValues = influences.map((inf) => inf.weight);
        if (weightType === 2) {
          while (boneIndices.length < 4) boneIndices.push(boneIndices[0] ?? 0);
          while (weightValues.length < 4) weightValues.push(0);
        }

        vertices.push({
          position: finalPos,
          normal: finalNormal,
          uv: uv ? [uv.values[i * 2], uv.values[i * 2 + 1]] : [0, 0],
          additionalUvs: [],
          weightType,
          boneIndices,
          weights: weightValues,
          edgeScale: 1,
        });
        }
        vertexBlockCache.set(attributeKey, vertexStart);
      }

      // Faces: reverse winding back to PMX (the importer reversed it).
      const indexData = primitive.indices != null ? readAccessor(json, bin, primitive.indices) : null;
      const indexCount = indexData ? indexData.count : position.count;
      for (let i = 0; i + 2 < indexCount; i += 3) {
        const a = (indexData ? Math.round(indexData.values[i]) : i) + vertexStart;
        const b = (indexData ? Math.round(indexData.values[i + 1]) : i + 1) + vertexStart;
        const c = (indexData ? Math.round(indexData.values[i + 2]) : i + 2) + vertexStart;
        indices.push(a, c, b);
      }
      const surfaceCount = indexCount - (indexCount % 3);

      // Morph targets.
      for (let t = 0; t < (primitive.targets?.length ?? 0); t++) {
        const target = primitive.targets[t];
        if (target?.POSITION == null) continue;
        const deltas = readAccessor(json, bin, target.POSITION);
        const key = `${node.mesh}:${t}`;
        let build = vertexMorphBuilds.get(key);
        if (!build) {
          build = { mesh: node.mesh, target: t, offsets: [], seen: new Set() };
          vertexMorphBuilds.set(key, build);
        }
        for (let i = 0; i < deltas.count; i++) {
          const rawDelta: Vec3 = [deltas.values[i * 3], deltas.values[i * 3 + 1], deltas.values[i * 3 + 2]];
          const influences = influencesAt(i);
          let deltaWorld: Vec3 = [0, 0, 0];
          for (const inf of influences) {
            const matrix = skinned && skinMats && inf.slot >= 0 ? skinMats[inf.slot] : nodeWorld;
            deltaWorld = add(deltaWorld, mulVec(transformDirection(matrix, rawDelta), inf.weight));
          }
          const pmxDelta = toPmx(deltaWorld);
          let finalDelta: Vec3 = [0, 0, 0];
          for (const inf of influences) {
            finalDelta = add(finalDelta, mulVec(vectorThrough(corrections.get(inf.bone), pmxDelta), inf.weight));
          }
          if (Math.abs(finalDelta[0]) + Math.abs(finalDelta[1]) + Math.abs(finalDelta[2]) < 1e-9) continue;
          const vertexIndex = vertexStart + i;
          if (build.seen.has(vertexIndex)) continue;
          build.seen.add(vertexIndex);
          build.offsets.push({ vertexIndex, offset: finalDelta });
        }
      }

      // Material for this primitive.
      const materialIndex = primitive.material;
      const material = materialIndex != null ? json.materials?.[materialIndex] : undefined;
      const pbr = material?.pbrMetallicRoughness ?? {};
      const v0props = json.extensions?.VRM?.materialProperties?.[materialIndex];
      const v0Color: number[] | undefined = v0props?.vectorProperties?._Color;
      const mtoon = material?.extensions?.VRMC_materials_mtoon;

      let diffuse: [number, number, number, number];
      if (v0Color && json.extensions?.VRM) {
        diffuse = [v0Color[0], v0Color[1], v0Color[2], v0Color[3]];
      } else {
        const base = pbr.baseColorFactor ?? [1, 1, 1, 1];
        diffuse = [srgb(base[0]), srgb(base[1]), srgb(base[2]), base[3]];
      }
      if ((material?.alphaMode ?? 'OPAQUE') === 'OPAQUE') diffuse[3] = 1;

      let textureIndex = -1;
      const gltfTexture: number | undefined =
        pbr.baseColorTexture?.index ??
        mtoon?.baseColorTexture?.index ??
        v0props?.textureProperties?._MainTex;
      if (gltfTexture != null) {
        const source = json.textures?.[gltfTexture]?.source;
        textureIndex = await textureIndexForImage(source);
      }

      const metallic = pbr.metallicFactor ?? 0;
      const roughness = pbr.roughnessFactor ?? 0.5;
      const specularValue = 0.2 + metallic * 0.8;
      const emissive = material?.emissiveFactor ?? [0, 0, 0];
      const toony = mtoon?.shadingToonyFactor ?? 0.9;
      const doubleSided = material?.doubleSided === true;
      const hasOutline =
        mtoon != null ? (mtoon.outlineWidthMode ?? 'none') !== 'none' : false;

      materials.push({
        nameJp: material?.name ?? `material_${materials.length}`,
        nameEn: material?.name ?? `material_${materials.length}`,
        diffuse,
        specular: [specularValue, specularValue, specularValue],
        specularPower: 5 + (1 - roughness) * 95,
        ambient: [srgb(emissive[0]), srgb(emissive[1]), srgb(emissive[2])],
        flags: 0x02 | 0x04 | 0x08 | (doubleSided ? 0x01 : 0) | (hasOutline ? 0x10 : 0),
        edgeColor: [0, 0, 0, 1],
        edgeSize: hasOutline ? clamp((mtoon?.outlineWidthFactor ?? 0.001) / scale, 0, 10) : 0,
        textureIndex,
        sphereTextureIndex: -1,
        sphereMode: 0,
        toonFlag: 1,
        toonIndex: clamp(Math.round((1 - toony) * 9), 0, 9),
        memo: '',
        surfaceCount,
      });
    }
  }

  // --- Morphs --------------------------------------------------------------
  const expressions = collectExpressions(json);
  const owners = new Map<string, number>();
  for (const expression of expressions) {
    for (const bind of expression.binds) owners.set(bind.key, (owners.get(bind.key) ?? 0) + 1);
  }
  const ownerExpression = new Map<string, ExpressionDef>();
  for (const expression of expressions) {
    for (const bind of expression.binds) {
      if ((owners.get(bind.key) ?? 0) === 1) ownerExpression.set(bind.key, expression);
    }
  }

  const morphs: PmxMorph[] = [];
  const morphIndexByKey = new Map<string, number>();
  const claimed = new Set<ExpressionDef>();
  for (const [key, build] of vertexMorphBuilds) {
    if (build.offsets.length === 0) continue;
    const owner = ownerExpression.get(key);
    const claimable =
      owner != null &&
      owner.binds.length === 1 &&
      Math.abs((owner.binds[0].weight ?? 1) - 1) < 1e-3;
    const meshName = json.meshes?.[build.mesh]?.name ?? `mesh_${build.mesh}`;
    const nameJp = claimable ? owner.mmdName : `${meshName}_${build.target}`;
    const panel = claimable ? owner.panel : 4;
    morphs.push({
      kind: 'vertex',
      nameJp,
      nameEn: nameJp,
      panel,
      offsets: build.offsets,
    });
    morphIndexByKey.set(key, morphs.length - 1);
    if (claimable) claimed.add(owner);
  }

  const usedMorphNames = new Set(morphs.map((m) => m.nameJp));
  for (const expression of expressions) {
    if (claimed.has(expression)) continue;
    const offsets: { morphIndex: number; weight: number }[] = [];
    for (const bind of expression.binds) {
      const morphIndex = morphIndexByKey.get(bind.key);
      if (morphIndex != null) offsets.push({ morphIndex, weight: bind.weight });
    }
    if (offsets.length === 0) continue;
    let name = expression.mmdName;
    if (usedMorphNames.has(name)) name = `${name}_${expression.name}`;
    usedMorphNames.add(name);
    morphs.push({
      kind: 'group',
      nameJp: name,
      nameEn: name,
      panel: expression.panel,
      offsets,
    });
  }

  // --- Physics -------------------------------------------------------------
  const physics =
    options.includePhysics === false
      ? { rigidBodies: [], joints: [] }
      : exportPhysics({
          json,
          nodeToBone: rig.nodeToBone,
          nodePointPmx: (node, local) => toPmx(transformPoint(worldMatrix(node), local)),
          nodeDirectionPmx: (node, local) => toPmxDir(transformDirection(worldMatrix(node), local)),
          bonePositions: rig.bones.map((bone) => bone.position),
          corrections,
          scale,
          centerBone: rig.centerBone,
        });

  // --- Display frames ------------------------------------------------------
  const displayFrames: PmxDisplayFrame[] = [
    {
      nameJp: 'Root',
      nameEn: 'Root',
      special: true,
      elements: [{ kind: 'bone', index: rig.centerBone }],
    },
    {
      nameJp: '表情',
      nameEn: 'Expressions',
      special: true,
      elements: morphs.map((_, i) => ({ kind: 'morph' as const, index: i })),
    },
    {
      nameJp: 'Bones',
      nameEn: 'Bones',
      special: false,
      elements: rig.bones.map((_, i) => ({ kind: 'bone' as const, index: i })),
    },
  ];

  // --- Model metadata ------------------------------------------------------
  const meta = json.extensions?.VRMC_vrm?.meta ?? json.extensions?.VRM?.meta;
  const rawName: string = options.name ?? meta?.name ?? meta?.title ?? 'model';
  const baseName = sanitizeName(rawName.replace(/\.(vrm|glb|gltf|pmx)$/i, ''), 'model');
  const author: string =
    (Array.isArray(meta?.authors) ? meta?.authors?.[0] : meta?.authors) ?? meta?.author ?? '';
  const comment = `Exported from ${rawName} by VRMA Editor${author ? ` / ${author}` : ''}`;

  const header = makeHeader({
    vertices: vertices.length,
    textures: textureFiles.length,
    materials: materials.length,
    bones: rig.bones.length,
    morphs: morphs.length,
    rigidBodies: physics.rigidBodies.length,
  });

  const model: PmxModel = {
    header,
    nameJp: rawName,
    nameEn: rawName,
    commentJp: comment,
    commentEn: comment,
    vertices,
    indices,
    textures: textureFiles.map((t) => t.path),
    materials,
    bones: rig.bones,
    morphs,
    displayFrames,
    rigidBodies: physics.rigidBodies,
    joints: physics.joints,
  };
  const pmx = writePmx(model);
  const zip = createZip([
    { path: `${baseName}.pmx`, bytes: pmx },
    ...textureFiles.map((t) => ({ path: t.path, bytes: t.bytes })),
  ]);

  return {
    pmx,
    textures: textureFiles,
    zip,
    name: baseName,
    stats: {
      vertices: vertices.length,
      indices: indices.length,
      materials: materials.length,
      bones: rig.bones.length,
      morphs: morphs.length,
      textures: textureFiles.length,
      rigidBodies: physics.rigidBodies.length,
      joints: physics.joints.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Vertex influence helpers
// ---------------------------------------------------------------------------

function mulVec(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

// Keep exported types referenced for consumers.
export type { ArmCorrection, PmxBone };
