// PMX 2.0 binary writer (inverse of parse.ts).
//
// Writes a PmxModel back into the little-endian PMX stream: header globals,
// model info, vertices, surfaces, textures, materials, bones, morphs, display
// frames, rigid bodies and joints. Index widths come from the header, so the
// caller decides them with makeHeader() once every section is known.

import type { PmxHeader, PmxModel, PmxMorph } from './parse';

// ---------------------------------------------------------------------------
// Header sizing
// ---------------------------------------------------------------------------

/** Smallest index width that can hold every value in `[0, count)` (or
 *  `[-1, count)` when signed, since -1 marks "none"). */
export function indexSizeFor(count: number, signed: boolean): 1 | 2 | 4 {
  const max = signed ? 127 : 255;
  if (count <= max) return 1;
  if (count <= (signed ? 32767 : 65535)) return 2;
  return 4;
}

/** Build a PMX 2.0 header (UTF-16LE text) sized for the given section counts. */
export function makeHeader(counts: {
  vertices: number;
  textures: number;
  materials: number;
  bones: number;
  morphs: number;
  rigidBodies: number;
  additionalUvCount?: number;
}): PmxHeader {
  return {
    version: 2.0,
    encoding: 0,
    additionalUvCount: counts.additionalUvCount ?? 0,
    vertexIndexSize: indexSizeFor(counts.vertices, false),
    textureIndexSize: indexSizeFor(counts.textures, true),
    materialIndexSize: indexSizeFor(counts.materials, true),
    boneIndexSize: indexSizeFor(counts.bones, true),
    morphIndexSize: indexSizeFor(counts.morphs, true),
    rigidBodyIndexSize: indexSizeFor(counts.rigidBodies, true),
  };
}

// ---------------------------------------------------------------------------
// Growable byte writer
// ---------------------------------------------------------------------------

function utf16le(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >> 8;
  }
  return out;
}

class Writer {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 1 << 16) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.pos + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.view.setUint8(this.pos, v & 0xff);
    this.pos += 1;
  }

  i8(v: number): void {
    this.ensure(1);
    this.view.setInt8(this.pos, v);
    this.pos += 1;
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  i16(v: number): void {
    this.ensure(2);
    this.view.setInt16(this.pos, v, true);
    this.pos += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  f32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  vec2(v: readonly number[]): void {
    this.f32(v[0]);
    this.f32(v[1]);
  }

  vec3(v: readonly number[]): void {
    this.f32(v[0]);
    this.f32(v[1]);
    this.f32(v[2]);
  }

  vec4(v: readonly number[]): void {
    this.f32(v[0]);
    this.f32(v[1]);
    this.f32(v[2]);
    this.f32(v[3]);
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }

  string(s: string, encoding: 0 | 1): void {
    const bytes = encoding === 1 ? new TextEncoder().encode(s) : utf16le(s);
    this.i32(bytes.length);
    this.bytes(bytes);
  }

  /** PMX reference index: signed values may be -1, unsigned ones may not. */
  index(v: number, size: number, signed: boolean): void {
    if (size === 1) {
      if (signed) this.i8(v);
      else this.u8(v);
    } else if (size === 2) {
      if (signed) this.i16(v);
      else this.u16(v);
    } else {
      if (signed) this.i32(v);
      else this.u32(v);
    }
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// PMX writer
// ---------------------------------------------------------------------------

function writeMorph(w: Writer, morph: PmxMorph, h: PmxHeader): void {
  w.string(morph.nameJp, h.encoding);
  w.string(morph.nameEn, h.encoding);
  w.u8(morph.panel);

  if (morph.kind === 'unknown') {
    // The offset layout is unknown, so it cannot be written meaningfully.
    // Emit the recorded type with an empty offset list.
    w.u8(morph.offsetType);
    w.i32(0);
    return;
  }

  const type: number =
    morph.kind === 'group'
      ? 0
      : morph.kind === 'vertex'
        ? 1
        : morph.kind === 'bone'
          ? 2
          : morph.kind === 'uv'
            ? 3 + morph.uvIndex
            : morph.kind === 'material'
              ? 8
              : morph.kind === 'flip'
                ? 9
                : 10;
  w.u8(type);
  w.i32(morph.offsets.length);

  switch (morph.kind) {
    case 'group':
    case 'flip':
      for (const o of morph.offsets) {
        w.index(o.morphIndex, h.morphIndexSize, true);
        w.f32(o.weight);
      }
      break;
    case 'vertex':
      for (const o of morph.offsets) {
        w.index(o.vertexIndex, h.vertexIndexSize, false);
        w.vec3(o.offset);
      }
      break;
    case 'bone':
      for (const o of morph.offsets) {
        w.index(o.boneIndex, h.boneIndexSize, true);
        w.vec3(o.translation);
        w.vec4(o.rotation);
      }
      break;
    case 'uv':
      for (const o of morph.offsets) {
        w.index(o.vertexIndex, h.vertexIndexSize, false);
        w.vec4(o.offset);
      }
      break;
    case 'material':
      for (const o of morph.offsets) {
        w.index(o.materialIndex, h.materialIndexSize, true);
        w.u8(o.calcMode);
        w.vec4(o.diffuse);
        w.vec3(o.specular);
        w.f32(o.specularPower);
        w.vec3(o.ambient);
        w.vec4(o.edgeColor);
        w.f32(o.edgeSize);
        w.vec4(o.textureTint);
        w.vec4(o.sphereTint);
        w.vec4(o.toonTint);
      }
      break;
    case 'impulse':
      for (const o of morph.offsets) {
        w.index(o.rigidBodyIndex, h.rigidBodyIndexSize, true);
        w.u8(o.isLocal ? 1 : 0);
        w.vec3(o.velocity);
        w.vec3(o.torque);
      }
      break;
  }
}

export function writePmx(model: PmxModel): Uint8Array {
  const h = model.header;
  const w = new Writer();

  // --- Header ---
  w.bytes(new TextEncoder().encode('PMX '));
  w.f32(h.version);
  w.u8(8);
  w.u8(h.encoding);
  w.u8(h.additionalUvCount);
  w.u8(h.vertexIndexSize);
  w.u8(h.textureIndexSize);
  w.u8(h.materialIndexSize);
  w.u8(h.boneIndexSize);
  w.u8(h.morphIndexSize);
  w.u8(h.rigidBodyIndexSize);

  // --- Model info ---
  w.string(model.nameJp, h.encoding);
  w.string(model.nameEn, h.encoding);
  w.string(model.commentJp, h.encoding);
  w.string(model.commentEn, h.encoding);

  // --- Vertices ---
  w.i32(model.vertices.length);
  for (const v of model.vertices) {
    w.vec3(v.position);
    w.vec3(v.normal);
    w.vec2(v.uv);
    for (const uv of v.additionalUvs) w.vec4(uv);
    w.u8(v.weightType);
    switch (v.weightType) {
      case 0: // BDEF1
        w.index(v.boneIndices[0], h.boneIndexSize, true);
        break;
      case 1: // BDEF2
        w.index(v.boneIndices[0], h.boneIndexSize, true);
        w.index(v.boneIndices[1], h.boneIndexSize, true);
        w.f32(v.weights[0]);
        break;
      case 2: // BDEF4
      case 4: // QDEF
        for (let k = 0; k < 4; k++) w.index(v.boneIndices[k] ?? 0, h.boneIndexSize, true);
        for (let k = 0; k < 4; k++) w.f32(v.weights[k] ?? 0);
        break;
      case 3: {
        // SDEF
        w.index(v.boneIndices[0], h.boneIndexSize, true);
        w.index(v.boneIndices[1], h.boneIndexSize, true);
        w.f32(v.weights[0]);
        const sdef = v.sdef ?? { c: [0, 0, 0], r0: [0, 0, 0], r1: [0, 0, 0] };
        w.vec3(sdef.c);
        w.vec3(sdef.r0);
        w.vec3(sdef.r1);
        break;
      }
      default:
        throw new Error(`Cannot write PMX vertex weight type ${v.weightType}`);
    }
    w.f32(v.edgeScale);
  }

  // --- Surfaces ---
  w.i32(model.indices.length);
  for (const index of model.indices) w.index(index, h.vertexIndexSize, false);

  // --- Textures ---
  w.i32(model.textures.length);
  for (const texture of model.textures) w.string(texture, h.encoding);

  // --- Materials ---
  w.i32(model.materials.length);
  for (const m of model.materials) {
    w.string(m.nameJp, h.encoding);
    w.string(m.nameEn, h.encoding);
    w.vec4(m.diffuse);
    w.vec3(m.specular);
    w.f32(m.specularPower);
    w.vec3(m.ambient);
    w.u8(m.flags);
    w.vec4(m.edgeColor);
    w.f32(m.edgeSize);
    w.index(m.textureIndex, h.textureIndexSize, true);
    w.index(m.sphereTextureIndex, h.textureIndexSize, true);
    w.u8(m.sphereMode);
    w.u8(m.toonFlag);
    if (m.toonFlag === 1) w.u8(m.toonIndex);
    else w.index(m.toonIndex, h.textureIndexSize, true);
    w.string(m.memo, h.encoding);
    w.i32(m.surfaceCount);
  }

  // --- Bones ---
  w.i32(model.bones.length);
  for (const b of model.bones) {
    w.string(b.nameJp, h.encoding);
    w.string(b.nameEn, h.encoding);
    w.vec3(b.position);
    w.index(b.parentIndex, h.boneIndexSize, true);
    w.i32(b.transformLayer);
    w.u16(b.flags);
    if (b.flags & 0x0001) w.index(b.connectionBoneIndex ?? -1, h.boneIndexSize, true);
    else w.vec3(b.connectionOffset ?? [0, 1, 0]);
    if (b.flags & (0x0100 | 0x0200)) {
      w.index(b.appendParentIndex ?? -1, h.boneIndexSize, true);
      w.f32(b.appendWeight ?? 0);
    }
    if (b.flags & 0x0400) w.vec3(b.fixedAxis ?? [1, 0, 0]);
    if (b.flags & 0x0800) {
      w.vec3(b.localAxisX ?? [1, 0, 0]);
      w.vec3(b.localAxisZ ?? [0, 0, 1]);
    }
    if (b.flags & 0x2000) w.i32(b.externalParentKey ?? 0);
    if (b.flags & 0x0020) {
      const ik = b.ik;
      if (!ik) throw new Error(`Bone "${b.nameJp}" has the IK flag but no IK data`);
      w.index(ik.targetIndex, h.boneIndexSize, true);
      w.i32(ik.loopCount);
      w.f32(ik.angleLimit);
      w.i32(ik.links.length);
      for (const link of ik.links) {
        w.index(link.boneIndex, h.boneIndexSize, true);
        w.u8(link.hasLimit ? 1 : 0);
        if (link.hasLimit) {
          w.vec3(link.limitMin);
          w.vec3(link.limitMax);
        }
      }
    }
  }

  // --- Morphs ---
  w.i32(model.morphs.length);
  for (const morph of model.morphs) writeMorph(w, morph, h);

  // --- Display frames ---
  w.i32(model.displayFrames.length);
  for (const frame of model.displayFrames) {
    w.string(frame.nameJp, h.encoding);
    w.string(frame.nameEn, h.encoding);
    w.u8(frame.special ? 1 : 0);
    w.i32(frame.elements.length);
    for (const element of frame.elements) {
      w.u8(element.kind === 'bone' ? 0 : 1);
      w.index(
        element.index,
        element.kind === 'bone' ? h.boneIndexSize : h.morphIndexSize,
        true,
      );
    }
  }

  // --- Rigid bodies ---
  w.i32(model.rigidBodies.length);
  for (const body of model.rigidBodies) {
    w.string(body.nameJp, h.encoding);
    w.string(body.nameEn, h.encoding);
    w.index(body.boneIndex, h.boneIndexSize, true);
    w.u8(body.group);
    w.u16(body.collisionMask);
    w.u8(body.shape);
    w.vec3(body.size);
    w.vec3(body.position);
    w.vec3(body.rotation);
    w.f32(body.mass);
    w.f32(body.linearDamping);
    w.f32(body.angularDamping);
    w.f32(body.restitution);
    w.f32(body.friction);
    w.u8(body.physicsMode);
  }

  // --- Joints ---
  w.i32(model.joints.length);
  for (const joint of model.joints) {
    w.string(joint.nameJp, h.encoding);
    w.string(joint.nameEn, h.encoding);
    w.u8(joint.type);
    w.index(joint.rigidBodyA, h.rigidBodyIndexSize, true);
    w.index(joint.rigidBodyB, h.rigidBodyIndexSize, true);
    w.vec3(joint.position);
    w.vec3(joint.rotation);
    w.vec3(joint.moveLimitMin);
    w.vec3(joint.moveLimitMax);
    w.vec3(joint.rotLimitMin);
    w.vec3(joint.rotLimitMax);
    w.vec3(joint.springMove);
    w.vec3(joint.springRot);
  }

  return w.finish();
}
