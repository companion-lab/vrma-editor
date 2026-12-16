// VRM spring bones / colliders → PMX rigid bodies and joints (best effort).
//
// This is the lossy half of the round trip: MMD physics is Bullet rigid bodies
// with 6DOF spring joints, while VRM describes chains of spring joints plus
// shape colliders. The mapping keeps the essentials:
//   - every VRM collider becomes a static PMX body on its bone,
//   - every spring-chain joint becomes a dynamic body,
//   - consecutive joints are linked by 6DOF spring joints whose rotational
//     stiffness is the VRM stiffness converted with the importer's calibration
//     (STIFFNESS_REF / STIFFNESS_AT_REF in convert.ts),
//   - collision groups/masks mirror the VRM collider groups so strands collide
//     with the body but not with each other.

import type { ArmCorrection } from './exportRig';
import { pointThrough } from './exportRig';
import { clamp, len, normalize, sub } from './math';
import type { PmxJoint, PmxRigidBody, Vec3 } from './parse';

export interface PhysicsContext {
  json: Record<string, any>;
  nodeToBone: Map<number, number>;
  /** World rest point of a node-local point, in PMX space (pre A-pose). */
  nodePointPmx: (node: number, local: Vec3) => Vec3;
  /** World rest direction of a node-local direction, in PMX space. */
  nodeDirectionPmx: (node: number, local: Vec3) => Vec3;
  /** A-pose-corrected PMX bone positions. */
  bonePositions: Vec3[];
  corrections: Map<number, ArmCorrection>;
  /** Meters per PMX unit (0.08 for MMD). */
  scale: number;
  centerBone: number;
}

export interface PhysicsResult {
  rigidBodies: PmxRigidBody[];
  joints: PmxJoint[];
}

// The importer maps PMX joint stiffness k to VRM stiffness with
// k * STIFFNESS_AT_REF / STIFFNESS_REF; invert it here.
const STIFFNESS_REF = 80;
const STIFFNESS_AT_REF = 3;
const MAX_SPRING = 200;
/** Rotational freedom of an exported physics joint, radians. */
const JOINT_LIMIT = 0.5;

/** Euler angles (Rz·Ry·Rx convention, matching MMD/Bullet) whose rotation
 *  maps the local +Y axis to `d`. */
function eulerForYAxis(d: Vec3): Vec3 {
  const z = clamp(d[2], -1, 1);
  return [Math.asin(z), 0, Math.atan2(-d[0], d[1])];
}

function midpoint(a: Vec3, b: Vec3): Vec3 {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
}

/** VRM 0.x files in the wild store vectors as {x,y,z} objects while VRM 1.0
 *  uses arrays; accept both. */
function toVec3(v: unknown): Vec3 {
  if (Array.isArray(v)) return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  if (v && typeof v === 'object') {
    const o = v as { x?: number; y?: number; z?: number };
    return [o.x ?? 0, o.y ?? 0, o.z ?? 0];
  }
  return [0, 0, 0];
}

function defaultBody(partial: Partial<PmxRigidBody> & { nameJp: string; nameEn: string }): PmxRigidBody {
  return {
    boneIndex: -1,
    group: 0,
    collisionMask: 0,
    shape: 0,
    size: [0, 0, 0],
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    mass: 1,
    linearDamping: 0.5,
    angularDamping: 0.5,
    restitution: 0,
    friction: 0,
    physicsMode: 1,
    ...partial,
  };
}

export function exportPhysics(ctx: PhysicsContext): PhysicsResult {
  const { json, nodeToBone, corrections, scale } = ctx;
  const toUnits = (meters: number) => meters / scale;
  const rigidBodies: PmxRigidBody[] = [];
  const joints: PmxJoint[] = [];

  const boneOf = (node: number): number => nodeToBone.get(node) ?? ctx.centerBone;
  const correctedPoint = (node: number, local: Vec3): Vec3 =>
    pointThrough(corrections.get(boneOf(node)), ctx.nodePointPmx(node, local));

  // PMX group 0 is reserved for the dynamic strands; collider groups start at 1.
  const pmxGroup = (groupIndex: number) => 1 + (groupIndex % 15);
  const groupBit = (groupIndex: number) => 1 << pmxGroup(groupIndex);

  const addSpringChain = (
    chainNodes: { node: number; stiffness: number; dragForce: number; hitRadius: number }[],
    colliderGroups: number[],
    namePrefix: string,
  ): void => {
    if (chainNodes.length === 0) return;
    let mask = 0;
    for (const group of colliderGroups) mask |= groupBit(group);
    const chain: number[] = [];

    // Static anchor at the chain root so the first dynamic body has a parent.
    const firstBone = boneOf(chainNodes[0].node);
    const anchor = rigidBodies.length;
    rigidBodies.push(
      defaultBody({
        nameJp: `${namePrefix}_anchor`,
        nameEn: `${namePrefix}_anchor`,
        boneIndex: firstBone,
        group: 0,
        collisionMask: mask,
        shape: 0,
        size: [0.2, 0, 0],
        position: ctx.bonePositions[firstBone],
        mass: 0,
        physicsMode: 0,
      }),
    );

    for (const joint of chainNodes) {
      const bone = boneOf(joint.node);
      const radius = Math.max(0.2, toUnits(joint.hitRadius || 0.01));
      rigidBodies.push(
        defaultBody({
          nameJp: `${namePrefix}_${chain.length}`,
          nameEn: `${namePrefix}_${chain.length}`,
          boneIndex: bone,
          group: 0,
          collisionMask: mask,
          shape: 0,
          size: [radius, 0, 0],
          position: ctx.bonePositions[bone],
          mass: 1,
          linearDamping: clamp(joint.dragForce, 0.05, 0.95),
          angularDamping: clamp(joint.dragForce, 0.05, 0.95),
          physicsMode: 1,
        }),
      );
      chain.push(rigidBodies.length - 1);
    }

    chain.forEach((bodyIndex, i) => {
      const joint = chainNodes[i];
      const k = clamp((joint.stiffness * STIFFNESS_REF) / STIFFNESS_AT_REF, 0, MAX_SPRING);
      joints.push({
        nameJp: `${namePrefix}_joint_${i}`,
        nameEn: `${namePrefix}_joint_${i}`,
        type: 0,
        rigidBodyA: i === 0 ? anchor : chain[i - 1],
        rigidBodyB: bodyIndex,
        position: rigidBodies[bodyIndex].position,
        rotation: [0, 0, 0],
        moveLimitMin: [0, 0, 0],
        moveLimitMax: [0, 0, 0],
        rotLimitMin: [-JOINT_LIMIT, -JOINT_LIMIT, -JOINT_LIMIT],
        rotLimitMax: [JOINT_LIMIT, JOINT_LIMIT, JOINT_LIMIT],
        springMove: [0, 0, 0],
        springRot: [k, k, k],
      });
    });
  };

  // --- VRM 1.0 ------------------------------------------------------------
  const spring = json.extensions?.VRMC_springBone;
  if (spring) {
    const colliderGroupOfCollider = new Map<number, number>();
    (spring.colliderGroups ?? []).forEach((group: any, gi: number) => {
      for (const ci of group?.colliders ?? []) {
        if (!colliderGroupOfCollider.has(ci)) colliderGroupOfCollider.set(ci, gi);
      }
    });

    (spring.colliders ?? []).forEach((collider: any, ci: number) => {
      if (collider?.node == null) return;
      const node = collider.node;
      const groupIndex = colliderGroupOfCollider.get(ci);
      const group = groupIndex != null ? pmxGroup(groupIndex) : 0;
      const shape = collider.shape ?? {};
      if (shape.capsule) {
        const head = correctedPoint(node, toVec3(shape.capsule.offset));
        const tail = correctedPoint(node, toVec3(shape.capsule.tail));
        const axis = normalize(sub(tail, head));
        rigidBodies.push(
          defaultBody({
            nameJp: `collider_${ci}`,
            nameEn: `collider_${ci}`,
            boneIndex: boneOf(node),
            group,
            collisionMask: 0,
            shape: 2,
            size: [toUnits(shape.capsule.radius ?? 0.05), toUnits(len(sub(tail, head))), 0],
            position: midpoint(head, tail),
            rotation: eulerForYAxis(axis),
            mass: 0,
            physicsMode: 0,
          }),
        );
      } else if (shape.sphere) {
        rigidBodies.push(
          defaultBody({
            nameJp: `collider_${ci}`,
            nameEn: `collider_${ci}`,
            boneIndex: boneOf(node),
            group,
            collisionMask: 0,
            shape: 0,
            size: [toUnits(shape.sphere.radius ?? 0.05), 0, 0],
            position: correctedPoint(node, toVec3(shape.sphere.offset)),
            mass: 0,
            physicsMode: 0,
          }),
        );
      }
    });

    (spring.springs ?? []).forEach((s: any, si: number) => {
      const chainNodes = (s?.joints ?? [])
        .filter((j: any) => j?.node != null && nodeToBone.has(j.node))
        .map((j: any) => ({
          node: j.node,
          stiffness: j.stiffness ?? 1,
          dragForce: j.dragForce ?? 0.5,
          hitRadius: j.hitRadius ?? 0.01,
        }));
      addSpringChain(chainNodes, s?.colliderGroups ?? [], s?.name || `spring_${si}`);
    });
  }

  // --- VRM 0.x ------------------------------------------------------------
  const secondary = json.extensions?.VRM?.secondaryAnimation;
  if (secondary) {
    (secondary.colliderGroups ?? []).forEach((group: any, gi: number) => {
      if (group?.node == null) return;
      for (const collider of group.colliders ?? []) {
        rigidBodies.push(
          defaultBody({
            nameJp: `collider_${gi}`,
            nameEn: `collider_${gi}`,
            boneIndex: boneOf(group.node),
            group: pmxGroup(gi),
            collisionMask: 0,
            shape: 0,
            size: [toUnits(collider.radius ?? 0.05), 0, 0],
            position: correctedPoint(group.node, toVec3(collider.offset)),
            mass: 0,
            physicsMode: 0,
          }),
        );
      }
    });

    (secondary.boneGroups ?? []).forEach((group: any, gi: number) => {
      const chainNodes = (group?.bones ?? [])
        .filter((node: number) => nodeToBone.has(node))
        .map((node: number) => ({
          node,
          stiffness: group.stiffiness ?? 1,
          dragForce: group.dragForce ?? 0.5,
          hitRadius: group.hitRadius ?? 0.01,
        }));
      addSpringChain(chainNodes, group?.colliderGroups ?? [], group?.comment || `spring_${gi}`);
    });
  }

  return { rigidBodies, joints };
}
