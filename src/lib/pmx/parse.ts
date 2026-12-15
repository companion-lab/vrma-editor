// PMX 2.0 / 2.1 binary parser (MikuMikuDance model format).
//
// PMX is a little-endian binary stream: a header with per-file "globals"
// (text encoding and index widths), then model info, vertices, triangle
// indices, textures, materials, bones, morphs, display frames, rigid bodies
// and joints. Index widths differ per file, so every reference is read with
// the size declared in the header.
//
// This module only parses; coordinate/VRM conversion lives in convert.ts.

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];
export type Quat = [number, number, number, number];

export interface PmxHeader {
  version: number;
  /** 0 = UTF-16LE, 1 = UTF-8 (PMX "text encoding" global). */
  encoding: 0 | 1;
  additionalUvCount: number;
  vertexIndexSize: number;
  textureIndexSize: number;
  materialIndexSize: number;
  boneIndexSize: number;
  morphIndexSize: number;
  rigidBodyIndexSize: number;
}

export interface PmxVertex {
  position: Vec3;
  normal: Vec3;
  uv: Vec2;
  additionalUvs: Vec4[];
  /** 0 = BDEF1, 1 = BDEF2, 2 = BDEF4, 3 = SDEF, 4 = QDEF. */
  weightType: number;
  boneIndices: number[];
  weights: number[];
  /** SDEF only (C, R0, R1); the converter falls back to BDEF2. */
  sdef?: { c: Vec3; r0: Vec3; r1: Vec3 };
  edgeScale: number;
}

export interface PmxMaterial {
  nameJp: string;
  nameEn: string;
  diffuse: Vec4;
  specular: Vec3;
  specularPower: number;
  ambient: Vec3;
  flags: number;
  edgeColor: Vec4;
  edgeSize: number;
  textureIndex: number;
  sphereTextureIndex: number;
  /** 0 = disabled, 1 = multiply, 2 = additive, 3 = sub-texture. */
  sphereMode: number;
  /** 0 = toonIndex references a texture, 1 = shared toon index (0..9). */
  toonFlag: number;
  toonIndex: number;
  memo: string;
  /** Number of indices (not triangles) drawn with this material. */
  surfaceCount: number;
}

export interface PmxIkLink {
  boneIndex: number;
  hasLimit: boolean;
  limitMin: Vec3;
  limitMax: Vec3;
}

export interface PmxIk {
  targetIndex: number;
  loopCount: number;
  angleLimit: number;
  links: PmxIkLink[];
}

export interface PmxBone {
  nameJp: string;
  nameEn: string;
  position: Vec3;
  parentIndex: number;
  transformLayer: number;
  flags: number;
  connectionBoneIndex?: number;
  connectionOffset?: Vec3;
  appendParentIndex?: number;
  appendWeight?: number;
  fixedAxis?: Vec3;
  localAxisX?: Vec3;
  localAxisZ?: Vec3;
  externalParentKey?: number;
  ik?: PmxIk;
}

export interface PmxMorphOffsetBase {
  nameJp: string;
  nameEn: string;
  panel: number;
}

export type PmxMorph =
  | (PmxMorphOffsetBase & { kind: 'group'; offsets: { morphIndex: number; weight: number }[] })
  | (PmxMorphOffsetBase & { kind: 'vertex'; offsets: { vertexIndex: number; offset: Vec3 }[] })
  | (PmxMorphOffsetBase & {
      kind: 'bone';
      offsets: { boneIndex: number; translation: Vec3; rotation: Quat }[];
    })
  | (PmxMorphOffsetBase & {
      kind: 'uv';
      /** 0 = base UV, 1..4 = additional UV layers. */
      uvIndex: number;
      offsets: { vertexIndex: number; offset: Vec4 }[];
    })
  | (PmxMorphOffsetBase & {
      kind: 'material';
      offsets: {
        materialIndex: number;
        calcMode: number;
        diffuse: Vec4;
        specular: Vec3;
        specularPower: number;
        ambient: Vec3;
        edgeColor: Vec4;
        edgeSize: number;
        textureTint: Vec4;
        sphereTint: Vec4;
        toonTint: Vec4;
      }[];
    })
  | (PmxMorphOffsetBase & { kind: 'flip'; offsets: { morphIndex: number; weight: number }[] })
  | (PmxMorphOffsetBase & {
      kind: 'impulse';
      offsets: { rigidBodyIndex: number; isLocal: boolean; velocity: Vec3; torque: Vec3 }[];
    })
  | (PmxMorphOffsetBase & { kind: 'unknown'; offsetType: number });

export interface PmxDisplayFrame {
  nameJp: string;
  nameEn: string;
  special: boolean;
  elements: { kind: 'bone' | 'morph'; index: number }[];
}

export interface PmxRigidBody {
  nameJp: string;
  nameEn: string;
  boneIndex: number;
  group: number;
  collisionMask: number;
  /** 0 = sphere, 1 = box, 2 = capsule. */
  shape: number;
  size: Vec3;
  position: Vec3;
  rotation: Vec3;
  mass: number;
  linearDamping: number;
  angularDamping: number;
  restitution: number;
  friction: number;
  /** 0 = static, 1 = dynamic, 2 = dynamic with bone matching. */
  physicsMode: number;
}

export interface PmxJoint {
  nameJp: string;
  nameEn: string;
  type: number;
  rigidBodyA: number;
  rigidBodyB: number;
  position: Vec3;
  rotation: Vec3;
  moveLimitMin: Vec3;
  moveLimitMax: Vec3;
  rotLimitMin: Vec3;
  rotLimitMax: Vec3;
  springMove: Vec3;
  springRot: Vec3;
}

export interface PmxModel {
  header: PmxHeader;
  nameJp: string;
  nameEn: string;
  commentJp: string;
  commentEn: string;
  vertices: PmxVertex[];
  /** Triangle list (3 indices per face), in PMX winding order. */
  indices: number[];
  textures: string[];
  materials: PmxMaterial[];
  bones: PmxBone[];
  morphs: PmxMorph[];
  displayFrames: PmxDisplayFrame[];
  rigidBodies: PmxRigidBody[];
  joints: PmxJoint[];
}

function decodeString(bytes: Uint8Array, encoding: 0 | 1): string {
  // TextDecoder('utf-16le') handles lone surrogates as replacement chars,
  // which is fine for bone/morph names.
  const decoder = new TextDecoder(encoding === 0 ? 'utf-16le' : 'utf-8');
  return decoder.decode(bytes).replace(/\0+$/, '');
}

class Reader {
  private view: DataView;
  private bytes: Uint8Array;
  offset = 0;
  /** Current top-level section, used to make parse errors locatable. */
  section = 'header';

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  private need(n: number): void {
    if (this.offset + n > this.bytes.byteLength) {
      throw new Error(
        `PMX is truncated: needed ${n} byte(s) at offset ${this.offset}, only ${this.remaining} left`,
      );
    }
  }

  u8(): number {
    this.need(1);
    return this.view.getUint8(this.offset++);
  }

  i8(): number {
    this.need(1);
    return this.view.getInt8(this.offset++);
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f32(): number {
    this.need(4);
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  vec2(): Vec2 {
    return [this.f32(), this.f32()];
  }

  vec3(): Vec3 {
    return [this.f32(), this.f32(), this.f32()];
  }

  vec4(): Vec4 {
    return [this.f32(), this.f32(), this.f32(), this.f32()];
  }

  /** Read a PMX index of `size` bytes (1, 2 or 4), signed for reference indices. */
  index(size: number, signed: boolean): number {
    if (size === 1) return signed ? this.i8() : this.u8();
    if (size === 2) return signed ? this.i16() : this.u16();
    if (size === 4) return signed ? this.i32() : this.u32();
    throw new Error(`Unsupported PMX index size ${size}`);
  }

  string(encoding: 0 | 1): string {
    const len = this.i32();
    if (len < 0) {
      throw new Error(
        `Invalid PMX string length ${len} at offset ${this.offset - 4} while reading ${this.section}`,
      );
    }
    this.need(len);
    const out = decodeString(this.bytes.subarray(this.offset, this.offset + len), encoding);
    this.offset += len;
    return out;
  }

  /** Non-negative element count, with a sanity check against the bytes left. */
  count(elementMinBytes: number, what: string): number {
    const n = this.i32();
    if (n < 0) throw new Error(`Invalid PMX ${what} count ${n}`);
    if (elementMinBytes > 0 && n * elementMinBytes > this.remaining) {
      throw new Error(
        `PMX ${what} count ${n} is larger than the remaining data (${this.remaining} bytes)`,
      );
    }
    return n;
  }
}

export function parsePmx(input: ArrayBuffer | Uint8Array): PmxModel {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const r = new Reader(bytes);

  // --- Header ---
  r.section = 'header';
  const magic = String.fromCharCode(r.u8(), r.u8(), r.u8(), r.u8());
  if (magic !== 'PMX ') throw new Error('Not a PMX file (bad magic)');
  const version = r.f32();
  if (version < 2 || version >= 2.2) throw new Error(`Unsupported PMX version ${version}`);
  const globalsCount = r.u8();
  const globals: number[] = [];
  for (let i = 0; i < globalsCount; i++) globals.push(r.u8());
  if (globalsCount < 8) throw new Error(`PMX header has only ${globalsCount} global(s), expected 8`);

  const encoding = (globals[0] === 1 ? 1 : 0) as 0 | 1;
  const header: PmxHeader = {
    version,
    encoding,
    additionalUvCount: globals[1],
    vertexIndexSize: globals[2],
    textureIndexSize: globals[3],
    materialIndexSize: globals[4],
    boneIndexSize: globals[5],
    morphIndexSize: globals[6],
    rigidBodyIndexSize: globals[7],
  };
  if (header.additionalUvCount > 4) {
    throw new Error(`Unsupported PMX additional UV count ${header.additionalUvCount}`);
  }

  const nameJp = r.string(encoding);
  const nameEn = r.string(encoding);
  const commentJp = r.string(encoding);
  const commentEn = r.string(encoding);

  // --- Vertices ---
  r.section = 'vertices';
  const vertexCount = r.count(1, 'vertex');
  const vertices: PmxVertex[] = new Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const position = r.vec3();
    const normal = r.vec3();
    const uv = r.vec2();
    const additionalUvs: Vec4[] = [];
    for (let u = 0; u < header.additionalUvCount; u++) additionalUvs.push(r.vec4());
    const weightType = r.u8();
    const boneIndices: number[] = [];
    const weights: number[] = [];
    let sdef: PmxVertex['sdef'];
    switch (weightType) {
      case 0: // BDEF1
        boneIndices.push(r.index(header.boneIndexSize, true));
        weights.push(1);
        break;
      case 1: // BDEF2
        boneIndices.push(r.index(header.boneIndexSize, true));
        boneIndices.push(r.index(header.boneIndexSize, true));
        weights.push(r.f32());
        break;
      case 2: // BDEF4
      case 4: // QDEF (same layout as BDEF4)
        for (let k = 0; k < 4; k++) boneIndices.push(r.index(header.boneIndexSize, true));
        for (let k = 0; k < 4; k++) weights.push(r.f32());
        break;
      case 3: {
        // SDEF: two bones + one weight, then C / R0 / R1. The converter
        // treats it as BDEF2 (VRM has no SDEF).
        boneIndices.push(r.index(header.boneIndexSize, true));
        boneIndices.push(r.index(header.boneIndexSize, true));
        weights.push(r.f32());
        sdef = { c: r.vec3(), r0: r.vec3(), r1: r.vec3() };
        break;
      }
      default:
        throw new Error(`Unsupported PMX vertex weight type ${weightType} (vertex ${i})`);
    }
    const edgeScale = r.f32();
    vertices[i] = { position, normal, uv, additionalUvs, weightType, boneIndices, weights, sdef, edgeScale };
  }

  // --- Surfaces (triangle indices) ---
  r.section = 'surfaces';
  const indexCount = r.count(header.vertexIndexSize, 'surface');
  if (indexCount % 3 !== 0) throw new Error(`PMX surface count ${indexCount} is not a multiple of 3`);
  const indices: number[] = new Array(indexCount);
  for (let i = 0; i < indexCount; i++) indices[i] = r.index(header.vertexIndexSize, false);

  // --- Textures ---
  r.section = 'textures';
  const textureCount = r.count(4, 'texture');
  const textures: string[] = [];
  for (let i = 0; i < textureCount; i++) textures.push(r.string(encoding));

  // --- Materials ---
  r.section = 'materials';
  const materialCount = r.count(1, 'material');
  const materials: PmxMaterial[] = [];
  for (let i = 0; i < materialCount; i++) {
    const material: PmxMaterial = {
      nameJp: r.string(encoding),
      nameEn: r.string(encoding),
      diffuse: r.vec4(),
      specular: r.vec3(),
      specularPower: r.f32(),
      ambient: r.vec3(),
      flags: r.u8(),
      edgeColor: r.vec4(),
      edgeSize: r.f32(),
      textureIndex: r.index(header.textureIndexSize, true),
      sphereTextureIndex: r.index(header.textureIndexSize, true),
      sphereMode: r.u8(),
      toonFlag: r.u8(),
      toonIndex: 0,
      memo: '',
      surfaceCount: 0,
    };
    // toonFlag 0: toonIndex is a texture index; 1: shared toon index (u8).
    material.toonIndex =
      material.toonFlag === 1
        ? r.u8()
        : r.index(header.textureIndexSize, true);
    material.memo = r.string(encoding);
    material.surfaceCount = r.i32();
    materials.push(material);
  }

  // --- Bones ---
  r.section = 'bones';
  const boneCount = r.count(1, 'bone');
  const bones: PmxBone[] = [];
  for (let i = 0; i < boneCount; i++) {
    const bone: PmxBone = {
      nameJp: r.string(encoding),
      nameEn: r.string(encoding),
      position: r.vec3(),
      parentIndex: r.index(header.boneIndexSize, true),
      transformLayer: r.i32(),
      flags: r.u16(),
    };
    // Bone flags (PMX 2.0 spec):
    //   0x0001 tail is a bone       0x0002 rotatable      0x0004 movable
    //   0x0008 visible              0x0010 operable       0x0020 IK
    //   0x0080 inherit local        0x0100 grant rotation 0x0200 grant translation
    //   0x0400 fixed axis           0x0800 local axis     0x1000 after physics
    //   0x2000 external parent
    if (bone.flags & 0x0001) bone.connectionBoneIndex = r.index(header.boneIndexSize, true);
    else bone.connectionOffset = r.vec3();
    if (bone.flags & (0x0100 | 0x0200)) {
      bone.appendParentIndex = r.index(header.boneIndexSize, true);
      bone.appendWeight = r.f32();
    }
    if (bone.flags & 0x0400) bone.fixedAxis = r.vec3();
    if (bone.flags & 0x0800) {
      bone.localAxisX = r.vec3();
      bone.localAxisZ = r.vec3();
    }
    if (bone.flags & 0x2000) bone.externalParentKey = r.i32();
    if (bone.flags & 0x0020) {
      const ik: PmxIk = {
        targetIndex: r.index(header.boneIndexSize, true),
        loopCount: r.i32(),
        angleLimit: r.f32(),
        links: [],
      };
      const linkCount = r.count(1, 'IK link');
      for (let l = 0; l < linkCount; l++) {
        const boneIndex = r.index(header.boneIndexSize, true);
        const hasLimit = r.u8() !== 0;
        ik.links.push({
          boneIndex,
          hasLimit,
          limitMin: hasLimit ? r.vec3() : [0, 0, 0],
          limitMax: hasLimit ? r.vec3() : [0, 0, 0],
        });
      }
      bone.ik = ik;
    }
    bones.push(bone);
  }

  // --- Morphs ---
  r.section = 'morphs';
  const morphCount = r.count(1, 'morph');
  const morphs: PmxMorph[] = [];
  for (let i = 0; i < morphCount; i++) {
    const nameJp = r.string(encoding);
    const nameEn = r.string(encoding);
    const panel = r.u8();
    const type = r.u8();
    const offsetCount = r.count(1, `morph ${i} offset`);
    const base = { nameJp, nameEn, panel };
    switch (type) {
      case 0:
      case 9: {
        const offsets = [];
        for (let o = 0; o < offsetCount; o++) {
          offsets.push({ morphIndex: r.index(header.morphIndexSize, true), weight: r.f32() });
        }
        morphs.push({ ...base, kind: type === 0 ? 'group' : 'flip', offsets });
        break;
      }
      case 1: {
        const offsets = [];
        for (let o = 0; o < offsetCount; o++) {
          offsets.push({ vertexIndex: r.index(header.vertexIndexSize, false), offset: r.vec3() });
        }
        morphs.push({ ...base, kind: 'vertex', offsets });
        break;
      }
      case 2: {
        const offsets = [];
        for (let o = 0; o < offsetCount; o++) {
          offsets.push({
            boneIndex: r.index(header.boneIndexSize, true),
            translation: r.vec3(),
            rotation: r.vec4(),
          });
        }
        morphs.push({ ...base, kind: 'bone', offsets });
        break;
      }
      case 3:
      case 4:
      case 5:
      case 6:
      case 7: {
        const offsets = [];
        for (let o = 0; o < offsetCount; o++) {
          offsets.push({ vertexIndex: r.index(header.vertexIndexSize, false), offset: r.vec4() });
        }
        morphs.push({ ...base, kind: 'uv', uvIndex: type - 3, offsets });
        break;
      }
      case 8: {
        const offsets = [];
        for (let o = 0; o < offsetCount; o++) {
          offsets.push({
            materialIndex: r.index(header.materialIndexSize, true),
            calcMode: r.u8(),
            diffuse: r.vec4(),
            specular: r.vec3(),
            specularPower: r.f32(),
            ambient: r.vec3(),
            edgeColor: r.vec4(),
            edgeSize: r.f32(),
            textureTint: r.vec4(),
            sphereTint: r.vec4(),
            toonTint: r.vec4(),
          });
        }
        morphs.push({ ...base, kind: 'material', offsets });
        break;
      }
      case 10: {
        const offsets = [];
        for (let o = 0; o < offsetCount; o++) {
          offsets.push({
            rigidBodyIndex: r.index(header.rigidBodyIndexSize, true),
            isLocal: r.u8() !== 0,
            velocity: r.vec3(),
            torque: r.vec3(),
          });
        }
        morphs.push({ ...base, kind: 'impulse', offsets });
        break;
      }
      default: {
        // Unknown morph type: its offset layout is unknown, so the rest of
        // the file can no longer be located reliably.
        throw new Error(`Unsupported PMX morph type ${type} (morph ${i}, "${nameJp}")`);
      }
    }
  }

  // --- Display frames ---
  r.section = 'display frames';
  const displayCount = r.count(1, 'display frame');
  const displayFrames: PmxDisplayFrame[] = [];
  for (let i = 0; i < displayCount; i++) {
    const frame: PmxDisplayFrame = {
      nameJp: r.string(encoding),
      nameEn: r.string(encoding),
      special: r.u8() !== 0,
      elements: [],
    };
    const elementCount = r.count(1, 'display element');
    for (let e = 0; e < elementCount; e++) {
      const kind = r.u8() === 0 ? 'bone' : 'morph';
      const index =
        kind === 'bone'
          ? r.index(header.boneIndexSize, true)
          : r.index(header.morphIndexSize, true);
      frame.elements.push({ kind, index });
    }
    displayFrames.push(frame);
  }

  // --- Rigid bodies ---
  r.section = 'rigid bodies';
  const rigidBodyCount = r.count(1, 'rigid body');
  const rigidBodies: PmxRigidBody[] = [];
  for (let i = 0; i < rigidBodyCount; i++) {
    rigidBodies.push({
      nameJp: r.string(encoding),
      nameEn: r.string(encoding),
      boneIndex: r.index(header.boneIndexSize, true),
      group: r.u8(),
      collisionMask: r.u16(),
      shape: r.u8(),
      size: r.vec3(),
      position: r.vec3(),
      rotation: r.vec3(),
      mass: r.f32(),
      linearDamping: r.f32(),
      angularDamping: r.f32(),
      restitution: r.f32(),
      friction: r.f32(),
      physicsMode: r.u8(),
    });
  }

  // --- Joints ---
  r.section = 'joints';
  const jointCount = r.count(1, 'joint');
  const joints: PmxJoint[] = [];
  for (let i = 0; i < jointCount; i++) {
    joints.push({
      nameJp: r.string(encoding),
      nameEn: r.string(encoding),
      type: r.u8(),
      rigidBodyA: r.index(header.rigidBodyIndexSize, true),
      rigidBodyB: r.index(header.rigidBodyIndexSize, true),
      position: r.vec3(),
      rotation: r.vec3(),
      moveLimitMin: r.vec3(),
      moveLimitMax: r.vec3(),
      rotLimitMin: r.vec3(),
      rotLimitMax: r.vec3(),
      springMove: r.vec3(),
      springRot: r.vec3(),
    });
  }

  // PMX 2.1 may append soft bodies here; the editor does not need them, so
  // the remaining bytes are deliberately ignored.

  return {
    header,
    nameJp,
    nameEn,
    commentJp,
    commentEn,
    vertices,
    indices,
    textures,
    materials,
    bones,
    morphs,
    displayFrames,
    rigidBodies,
    joints,
  };
}
