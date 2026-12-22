// Builds a canonical MMD skeleton (センター / 上半身 / 下半身 layout) from a
// glTF/VRM humanoid, rebakes the rest pose from T-pose to MMD's A-pose and
// adds the leg IK chains MMD motions expect.
//
// All positions are already in PMX space (MMD units, left-handed) when they
// reach this module; the caller converts them. Corrections are returned so
// the caller can bake the same A-pose rotation into skinned vertices and
// morph deltas.

import { humanoidCandidates } from './convert';
import {
  angleBetween,
  normalize,
  quatFromUnitVectors,
  quatMultiply,
  quatRotate,
  sub,
  add,
  len,
} from './math';
import type { PmxBone, PmxIk, Quat, Vec3 } from './parse';

/** Rigid rotation of a bone's subtree around a pivot (A-pose rebake). */
export interface ArmCorrection {
  pivot: Vec3;
  pivotNew: Vec3;
  rot: Quat;
}

export interface RigResult {
  bones: PmxBone[];
  /** glTF node index → PMX bone index. */
  nodeToBone: Map<number, number>;
  /** PMX bone index → A-pose correction (absent = untouched). */
  corrections: Map<number, ArmCorrection>;
  /** Normalized Japanese bone name → PMX bone index (first occurrence). */
  byName: Map<string, number>;
  centerBone: number;
}

export interface RigOptions {
  /** Target arm angle below horizontal for the A-pose rebake. Defaults come
   *  from a stock MMD model (upper arm ≈44°, forearm ≈39°). */
  upperArmAngleDeg?: number;
  lowerArmAngleDeg?: number;
}

const FINGERS: { jp: string; segs: string[] }[] = [
  { jp: '親指', segs: ['0', '1', '2'] },
  { jp: '人指', segs: ['1', '2', '3'] },
  { jp: '中指', segs: ['1', '2', '3'] },
  { jp: '薬指', segs: ['1', '2', '3'] },
  { jp: '小指', segs: ['1', '2', '3'] },
];

/** Canonical MMD hierarchy, parents first. */
const MMD_HIERARCHY: { name: string; parent: string | null }[] = (() => {
  const list: { name: string; parent: string | null }[] = [];
  const push = (name: string, parent: string | null) => list.push({ name, parent });
  push('全ての親', null);
  push('センター', '全ての親');
  push('上半身', 'センター');
  push('上半身2', '上半身');
  push('上半身3', '上半身2');
  push('首', '上半身3');
  push('頭', '首');
  push('あご', '頭');
  push('左目', '頭');
  push('右目', '頭');
  for (const side of ['左', '右']) {
    push(`${side}肩`, '上半身3');
    push(`${side}腕`, `${side}肩`);
    push(`${side}ひじ`, `${side}腕`);
    push(`${side}手首`, `${side}ひじ`);
    for (const finger of FINGERS) {
      finger.segs.forEach((seg, i) => {
        push(
          `${side}${finger.jp}${seg}`,
          i === 0 ? `${side}手首` : `${side}${finger.jp}${finger.segs[i - 1]}`,
        );
      });
    }
  }
  push('下半身', 'センター');
  for (const side of ['左', '右']) {
    push(`${side}足`, '下半身');
    push(`${side}ひざ`, `${side}足`);
    push(`${side}足首`, `${side}ひざ`);
    push(`${side}つま先`, `${side}足首`);
  }
  return list;
})();

const MMD_PARENT: Record<string, string | null> = Object.fromEntries(
  MMD_HIERARCHY.map((b) => [b.name, b.parent]),
);

/** English labels for bones that have no glTF node name of their own. */
const MMD_ENGLISH: Record<string, string> = {
  全ての親: 'AllParent',
  センター: 'center',
  上半身: 'upper body',
  上半身2: 'upper body 2',
  上半身3: 'upper body 3',
  下半身: 'lower body',
  首: 'neck',
  頭: 'head',
  あご: 'jaw',
  左目: 'eye L',
  右目: 'eye R',
};

function normalizeBoneName(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, '');
}

/** VRM humanoid bone name → glTF node index (VRM 1.0 object or 0.x array). */
function humanoidNodes(json: Record<string, any>): Map<string, number> {
  const out = new Map<string, number>();
  const hb =
    json.extensions?.VRMC_vrm?.humanoid?.humanBones ??
    json.extensions?.VRM?.humanoid?.humanBones;
  if (!hb) return out;
  if (Array.isArray(hb)) {
    for (const entry of hb) {
      if (entry && entry.node != null && entry.bone) out.set(entry.bone, entry.node);
    }
  } else {
    for (const [name, entry] of Object.entries<any>(hb)) {
      if (entry?.node != null) out.set(name, entry.node);
    }
  }
  return out;
}

/** MMD Japanese name → VRM bone name (first candidate wins). */
let MMD_TO_VRM: Map<string, string> | null = null;
function mmdToVrm(): Map<string, string> {
  if (MMD_TO_VRM) return MMD_TO_VRM;
  const map = new Map<string, string>();
  for (const [vrm, candidates] of Object.entries(humanoidCandidates())) {
    for (const jp of candidates) {
      if (!map.has(jp)) map.set(jp, vrm);
    }
  }
  MMD_TO_VRM = map;
  return map;
}

function vrmToMmdName(vrmName: string): string | undefined {
  return humanoidCandidates()[vrmName]?.[0];
}

function subtree(root: number, children: number[][]): number[] {
  const out: number[] = [];
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    out.push(node);
    for (const child of children[node]) stack.push(child);
  }
  return out;
}

export function pointThrough(correction: ArmCorrection | undefined, p: Vec3): Vec3 {
  if (!correction) return p;
  return add(correction.pivotNew, quatRotate(correction.rot, sub(p, correction.pivot)));
}

export function vectorThrough(correction: ArmCorrection | undefined, v: Vec3): Vec3 {
  return correction ? quatRotate(correction.rot, v) : v;
}

function resolveParent(name: string, existing: Set<string>): string | null {
  let parent = MMD_PARENT[name] ?? null;
  while (parent) {
    if (existing.has(parent)) return parent;
    parent = MMD_PARENT[parent] ?? null;
  }
  return null;
}

function makeBone(
  nameJp: string,
  nameEn: string,
  position: Vec3,
  parent: number,
  ik?: PmxIk,
): PmxBone {
  return {
    nameJp,
    nameEn,
    position,
    parentIndex: parent,
    transformLayer: 0,
    flags: 0x001e | (ik ? 0x0020 : 0),
    connectionOffset: [0, 1, 0],
    ...(ik ? { ik } : {}),
  };
}

/**
 * @param json              the glTF JSON
 * @param nodePositionPmx   world rest position of a node, converted to PMX space
 * @param extraNodes        nodes that must exist as bones even when no skin
 *                          weights touch them (spring bones, colliders,
 *                          expression bone binds)
 */
export function buildRig(
  json: Record<string, any>,
  nodePositionPmx: (node: number) => Vec3,
  extraNodes: Iterable<number> = [],
  options: RigOptions = {},
): RigResult {
  const bones: PmxBone[] = [];
  const nodeToBone = new Map<number, number>();
  const byName = new Map<string, number>();
  const boneNode = new Map<number, number>(); // PMX bone index → glTF node

  const addBone = (nameJp: string, nameEn: string, position: Vec3, parent: number, ik?: PmxIk) => {
    const index = bones.length;
    bones.push(makeBone(nameJp, nameEn, position, parent, ik));
    const normalized = normalizeBoneName(nameJp);
    if (normalized && !byName.has(normalized)) byName.set(normalized, index);
    return index;
  };

  // --- 1. Humanoid map -----------------------------------------------------
  const humanoid = humanoidNodes(json);
  const sourceNode = new Map<string, number>(); // MMD name → glTF node
  for (const [vrmName, node] of humanoid) {
    const mmdName = vrmToMmdName(vrmName);
    if (mmdName && !sourceNode.has(mmdName)) sourceNode.set(mmdName, node);
  }
  const hipsNode = humanoid.get('hips');

  // --- 2. Canonical bones --------------------------------------------------
  const created = new Map<string, number>();
  for (const { name } of MMD_HIERARCHY) {
    const node = sourceNode.get(name);
    const always = name === '全ての親' || name === 'センター';
    if (!always && node == null) continue;

    let position: Vec3;
    if (name === '全ての親') {
      position = [0, 0, 0];
    } else if (name === 'センター') {
      position = hipsNode != null ? nodePositionPmx(hipsNode) : [0, 0, 0];
    } else {
      position = nodePositionPmx(node!);
    }

    const parentName = resolveParent(name, new Set(created.keys()));
    const parent = parentName != null ? created.get(parentName)! : -1;
    const nodeName = node != null ? json.nodes?.[node]?.name : undefined;
    const nameEn = nodeName || MMD_ENGLISH[name] || name;
    const index = addBone(name, nameEn, position, parent);
    created.set(name, index);
    if (node != null) {
      nodeToBone.set(node, index);
      boneNode.set(index, node);
    }
  }
  const centerBone = created.get('センター') ?? 0;

  // --- 3. Leg IK -----------------------------------------------------------
  for (const side of ['左', '右'] as const) {
    const upper = created.get(`${side}足`);
    const knee = created.get(`${side}ひざ`);
    const ankle = created.get(`${side}足首`);
    if (upper == null || knee == null || ankle == null) continue;

    const legIk: PmxIk = {
      targetIndex: ankle,
      loopCount: 40,
      angleLimit: 2.0,
      links: [
        { boneIndex: knee, hasLimit: true, limitMin: [-Math.PI, 0, 0], limitMax: [0, 0, 0] },
        { boneIndex: upper, hasLimit: false, limitMin: [0, 0, 0], limitMax: [0, 0, 0] },
      ],
    };
    const ikIndex = addBone(
      `${side}足ＩＫ`,
      `leg IK ${side === '左' ? 'L' : 'R'}`,
      bones[ankle].position,
      created.get('全ての親') ?? -1,
      legIk,
    );

    const toe = created.get(`${side}つま先`);
    if (toe != null) {
      addBone(
        `${side}つま先ＩＫ`,
        `toe IK ${side === '左' ? 'L' : 'R'}`,
        bones[toe].position,
        ikIndex,
        {
          targetIndex: toe,
          loopCount: 3,
          angleLimit: 4.0,
          links: [{ boneIndex: ankle, hasLimit: false, limitMin: [0, 0, 0], limitMax: [0, 0, 0] }],
        },
      );
    }
  }

  // --- 4. Extra (non-humanoid) bones --------------------------------------
  // Candidates: skin joints, spring joints, colliders, expression bone binds.
  const candidates = new Set<number>();
  for (const skin of json.skins ?? []) {
    for (const joint of skin.joints ?? []) candidates.add(joint);
  }
  for (const node of extraNodes) candidates.add(node);

  // Process parents before children so each extra bone can find its parent.
  const depth = new Map<number, number>();
  const parentOf = new Map<number, number>();
  (json.nodes ?? []).forEach((node: any, i: number) => {
    for (const child of node.children ?? []) parentOf.set(child, i);
  });
  const depthOf = (node: number): number => {
    if (depth.has(node)) return depth.get(node)!;
    let d = 0;
    let cur = node;
    while (parentOf.has(cur)) {
      cur = parentOf.get(cur)!;
      d++;
    }
    depth.set(node, d);
    return d;
  };
  const ordered = [...candidates].sort((a, b) => depthOf(a) - depthOf(b));

  const nearestMappedAncestor = (node: number): number | null => {
    let cur = parentOf.get(node);
    while (cur != null) {
      const bone = nodeToBone.get(cur);
      if (bone != null) return bone;
      cur = parentOf.get(cur);
    }
    return null;
  };

  const usedNames = new Map<string, number>();
  // Reserve canonical/IK names so an extra bone can never shadow them (MMD
  // motions match bones by name).
  for (const bone of bones) usedNames.set(bone.nameJp, (usedNames.get(bone.nameJp) ?? 0) + 1);
  for (const node of ordered) {
    if (nodeToBone.has(node)) continue;
    const parent = nearestMappedAncestor(node) ?? centerBone;
    const rawName = (json.nodes?.[node]?.name ?? '').trim() || `bone_${node}`;
    const seen = usedNames.get(rawName) ?? 0;
    usedNames.set(rawName, seen + 1);
    const name = seen === 0 ? rawName : `${rawName}_${node}`;
    const index = addBone(name, name, nodePositionPmx(node), parent);
    nodeToBone.set(node, index);
    boneNode.set(index, node);
  }

  // --- 5. A-pose rebake ----------------------------------------------------
  const children: number[][] = bones.map(() => []);
  bones.forEach((bone, i) => {
    if (bone.parentIndex >= 0 && bone.parentIndex < bones.length) {
      children[bone.parentIndex].push(i);
    }
  });

  const corrections = new Map<number, ArmCorrection>();
  const upperDeg = options.upperArmAngleDeg ?? 44;
  const lowerDeg = options.lowerArmAngleDeg ?? 39;

  for (const side of ['左', '右'] as const) {
    const upper = created.get(`${side}腕`);
    const lower = created.get(`${side}ひじ`);
    const hand = created.get(`${side}手首`);
    if (upper == null || lower == null || hand == null) continue;

    const sign = side === '左' ? 1 : -1;
    const targetUpper = normalize([
      sign * Math.cos((upperDeg * Math.PI) / 180),
      -Math.sin((upperDeg * Math.PI) / 180),
      0,
    ]);
    const targetLower = normalize([
      sign * Math.cos((lowerDeg * Math.PI) / 180),
      -Math.sin((lowerDeg * Math.PI) / 180),
      0,
    ]);

    const pUpper = bones[upper].position;
    const pLower = bones[lower].position;
    const pHand = bones[hand].position;
    const dirUpper = normalize(sub(pLower, pUpper));
    const dirLower = normalize(sub(pHand, pLower));
    if (len(dirUpper) < 1e-9 || len(dirLower) < 1e-9) continue;
    // Already in A-pose (e.g. an MMD-derived model): leave it alone.
    if (angleBetween(dirUpper, targetUpper) < 0.09 && angleBetween(dirLower, targetLower) < 0.09) {
      continue;
    }

    const qUpper = quatFromUnitVectors(dirUpper, targetUpper);
    const qLower = quatFromUnitVectors(quatRotate(qUpper, dirLower), targetLower);
    const qLowerTotal = quatMultiply(qLower, qUpper);
    const pLowerNew = add(pUpper, quatRotate(qUpper, sub(pLower, pUpper)));

    const lowerSet = new Set([...subtree(lower, children), ...subtree(hand, children)]);
    for (const node of lowerSet) {
      corrections.set(node, { pivot: pLower, pivotNew: pLowerNew, rot: qLowerTotal });
    }
    for (const node of subtree(upper, children)) {
      if (!lowerSet.has(node)) {
        corrections.set(node, { pivot: pUpper, pivotNew: pUpper, rot: qUpper });
      }
    }
  }

  for (const [index, correction] of corrections) {
    bones[index].position = pointThrough(correction, bones[index].position);
  }

  return { bones, nodeToBone, corrections, byName, centerBone };
}
