// Parser for Unity's serialized Mesh assets (class id 43, YAML form).
//
// Unity writes vertex data as one BIN blob per vertex "stream" plus an explicit
// channel table (position, normal, tangent, color, UVs, blend weights and blend
// indices), and the triangle list as a hex string. This reads the channels the
// avatar converter needs and leaves the rest untouched.

import { hexBytes, splitUnityYaml, unityBlock, unityScalar, type UnityDocument } from './yaml';

export interface UnitySubMesh {
  firstByte: number;
  indexCount: number;
  topology: number;
  baseVertex: number;
  firstVertex: number;
  vertexCount: number;
}

export interface UnityBlendShape {
  name: string;
  /** Target vertex index for each delta entry. */
  vertexIndices: Uint32Array;
  /** 3 floats per entry, Unity space. */
  positionDeltas: Float32Array;
}

export interface UnityMesh {
  name: string;
  vertexCount: number;
  /** 3 floats per vertex, Unity space. */
  positions: Float32Array;
  /** 3 floats per vertex, Unity space. */
  normals: Float32Array;
  /** 2 floats per vertex. */
  uvs: Float32Array;
  /** 4 bone slots per vertex, indices into the renderer's bone list. */
  boneIndices: Uint16Array;
  /** 4 weights per vertex (unnormalized as stored). */
  weights: Float32Array;
  indices: Uint32Array;
  subMeshes: UnitySubMesh[];
  /** 16 values per bone, Unity row-major (e00..e33 order). */
  bindPoses: Float32Array;
  boneCount: number;
  /** Blend shape channels with their vertex deltas. */
  shapes: UnityBlendShape[];
}

interface Channel {
  stream: number;
  offset: number;
  format: number;
  dimension: number;
}

// Unity VertexAttributeFormat sizes in bytes.
const FORMAT_SIZE = [4, 2, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4];

function halfToFloat(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >> 10) & 0x1f;
  const mantissa = half & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa ? NaN : sign * Infinity;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

function readFloat(view: DataView, offset: number, format: number): number {
  switch (format) {
    case 0:
      return view.getFloat32(offset, true);
    case 1:
      return halfToFloat(view.getUint16(offset, true));
    case 2:
      return view.getUint8(offset) / 255;
    case 3:
      return Math.max(-1, view.getInt8(offset) / 127);
    case 4:
      return view.getUint16(offset, true) / 65535;
    case 5:
      return Math.max(-1, view.getInt16(offset, true) / 32767);
    case 6:
      return view.getUint8(offset);
    case 7:
      return view.getInt8(offset);
    case 8:
      return view.getUint16(offset, true);
    case 9:
      return view.getInt16(offset, true);
    case 10:
      return view.getUint32(offset, true);
    case 11:
      return view.getInt32(offset, true);
    default:
      return 0;
  }
}

function readInt(view: DataView, offset: number, format: number): number {
  switch (format) {
    case 2:
    case 6:
      return view.getUint8(offset);
    case 3:
    case 7:
      return view.getInt8(offset);
    case 4:
    case 8:
      return view.getUint16(offset, true);
    case 5:
    case 9:
      return view.getInt16(offset, true);
    case 10:
      return view.getUint32(offset, true);
    case 11:
      return view.getInt32(offset, true);
    default:
      return Math.round(readFloat(view, offset, format));
  }
}

function parseChannels(lines: string[]): Channel[] {
  const channels: Channel[] = [];
  let current: Channel | null = null;
  for (const line of lines) {
    const text = line.trim();
    const item = /^-?\s*(\w+):\s*(.*)$/.exec(text);
    if (!item) continue;
    const [, key, value] = item;
    if (key === 'stream') {
      current = { stream: Number(value), offset: 0, format: 0, dimension: 0 };
      channels.push(current);
    } else if (current) {
      if (key === 'offset') current.offset = Number(value);
      else if (key === 'format') current.format = Number(value);
      else if (key === 'dimension') current.dimension = Number(value);
    }
  }
  return channels;
}

function parseSubMeshes(lines: string[]): UnitySubMesh[] {
  const out: UnitySubMesh[] = [];
  let current: Record<string, number> | null = null;
  const flush = () => {
    if (current) {
      out.push({
        firstByte: current.firstByte ?? 0,
        indexCount: current.indexCount ?? 0,
        topology: current.topology ?? 0,
        baseVertex: current.baseVertex ?? 0,
        firstVertex: current.firstVertex ?? 0,
        vertexCount: current.vertexCount ?? 0,
      });
    }
  };
  for (const line of lines) {
    const text = line.trim();
    if (text.startsWith('- ')) {
      flush();
      current = {};
      const kv = /^-\s*(\w+):\s*(.*)$/.exec(text);
      if (kv) current[kv[1]] = Number(kv[2]);
    } else if (current) {
      const kv = /^(\w+):\s*(.*)$/.exec(text);
      if (kv) current[kv[1]] = Number(kv[2]);
    }
  }
  flush();
  return out;
}

function parseBindPoses(lines: string[]): { values: Float32Array; count: number } {  const matrices: number[][] = [];
  let current: number[] | null = null;
  for (const line of lines) {
    const text = line.trim();
    if (text.startsWith('- ')) {
      current = new Array(16).fill(0);
      matrices.push(current);
      const kv = /^-\s*e(\d)(\d):\s*(.*)$/.exec(text);
      if (kv) current[Number(kv[1]) * 4 + Number(kv[2])] = Number(kv[3]);
    } else {
      const kv = /^e(\d)(\d):\s*(.*)$/.exec(text);
      if (kv && current) current[Number(kv[1]) * 4 + Number(kv[2])] = Number(kv[3]);
    }
  }
  const values = new Float32Array(matrices.length * 16);
  matrices.forEach((matrix, i) => values.set(matrix, i * 16));
  return { values, count: matrices.length };
}

// One entry of m_Shapes.vertices: only the position delta and target index are
// kept (normals are dropped, glTF targets only carry POSITION here).
const SHAPE_VERTEX = /^ {4}- vertex: \{x: ([^,]+), y: ([^,]+), z: ([^}]+)\}\r?\n {6}normal: [^\n]*\r?\n {6}tangent: [^\n]*\r?\n {6}index: (\d+)/gm;

/**
 * Blend shape channels from the m_Shapes section. The serialization is
 * three parallel lists: `vertices` (all deltas, huge), `shapes` (frames,
 * each a range of `vertices`) and `channels` (named blend shapes, each a
 * range of frames). Channel geometry is assembled by walking the vertex
 * list once and copying entries into the range that claims them.
 */
function parseShapes(body: string): UnityBlendShape[] {
  const verticesStart = body.indexOf('\n    vertices:');
  const framesStart = body.indexOf('\n    shapes:');
  const channelsStart = body.indexOf('\n    channels:');
  const weightsStart = body.indexOf('\n    fullWeights:');
  if (verticesStart < 0 || framesStart < 0 || channelsStart < 0) return [];

  // Frames: each references [firstVertex, firstVertex + vertexCount).
  const frames: { first: number; count: number }[] = [];
  for (const match of body
    .slice(framesStart, channelsStart)
    .matchAll(/- firstVertex: (\d+)\s*\n\s*vertexCount: (\d+)/g)) {
    frames.push({ first: Number(match[1]), count: Number(match[2]) });
  }

  // Channels: a name plus a range of frames.
  const channels: { name: string; frames: number[] }[] = [];
  const channelEnd = weightsStart > channelsStart ? weightsStart : body.length;
  for (const match of body
    .slice(channelsStart, channelEnd)
    .matchAll(/- name: (.+)\s*\n\s*nameHash: -?\d+\s*\n\s*frameIndex: (\d+)\s*\n\s*frameCount: (\d+)/g)) {
    let name = match[1].trim();
    if (name.startsWith('"') && name.endsWith('"')) {
      try {
        name = JSON.parse(name) as string;
      } catch {
        name = name.slice(1, -1);
      }
    }
    const first = Number(match[2]);
    const list: number[] = [];
    for (let i = 0; i < Number(match[3]); i++) {
      if (frames[first + i]) list.push(first + i);
    }
    channels.push({ name, frames: list });
  }

  const wanted = channels.map((channel) => {
    const total = channel.frames.reduce((sum, frame) => sum + frames[frame].count, 0);
    return {
      name: channel.name,
      indices: new Uint32Array(total),
      deltas: new Float32Array(total * 3),
      cursor: 0,
    };
  });

  // Sorted vertex-range → channel table for the single scan below.
  const ranges: { start: number; end: number; channel: number }[] = [];
  channels.forEach((channel, index) => {
    for (const frame of channel.frames) {
      ranges.push({ start: frames[frame].first, end: frames[frame].first + frames[frame].count, channel: index });
    }
  });
  ranges.sort((a, b) => a.start - b.start);

  SHAPE_VERTEX.lastIndex = verticesStart;
  let ordinal = 0;
  let range = 0;
  for (let match = SHAPE_VERTEX.exec(body); match && match.index < framesStart; match = SHAPE_VERTEX.exec(body)) {
    while (range < ranges.length && ordinal >= ranges[range].end) range++;
    const current = ranges[range];
    if (current && ordinal >= current.start) {
      const target = wanted[current.channel];
      target.indices[target.cursor] = Number(match[4]);
      target.deltas[target.cursor * 3] = Number(match[1]);
      target.deltas[target.cursor * 3 + 1] = Number(match[2]);
      target.deltas[target.cursor * 3 + 2] = Number(match[3]);
      target.cursor++;
    }
    ordinal++;
  }

  return wanted
    .filter((shape) => shape.cursor > 0)
    .map((shape) => ({
      name: shape.name,
      vertexIndices: shape.indices.subarray(0, shape.cursor),
      positionDeltas: shape.deltas.subarray(0, shape.cursor * 3),
    }));
}

/** Parse the first Mesh document of a Mesh asset. */
export function parseUnityMesh(text: string, doc?: UnityDocument): UnityMesh {
  const document = doc ?? splitUnityYaml(text).find((d) => d.classId === 43);
  if (!document) throw new Error('Not a Unity Mesh asset');
  const body = document.body;

  const name = unityScalar(body, 'm_Name') ?? 'Mesh';
  const vertexCount = Number(unityScalar(body, 'm_VertexCount') ?? 0);

  const compressed = unityBlock(body, 'm_Vertices').join('\n');
  if (/m_NumItems:\s*[1-9]/.test(compressed)) {
    throw new Error(`Mesh "${name}" uses Unity's compressed mesh format, which is not supported yet`);
  }

  const channels = parseChannels(unityBlock(body, 'm_Channels'));
  const strides: number[] = [];
  for (const channel of channels) {
    if (channel.dimension <= 0) continue;
    const size = FORMAT_SIZE[channel.format] ?? 4;
    strides[channel.stream] = Math.max(strides[channel.stream] ?? 0, channel.offset + size * channel.dimension);
  }
  const streamBase: number[] = [];
  let total = 0;
  for (let s = 0; s < strides.length; s++) {
    streamBase[s] = total;
    total += (strides[s] ?? 0) * vertexCount;
  }

  // Unity serializes the vertex buffer as hex text (m_DataSize bytes).
  const vertexBytes = hexBytes(unityBlock(body, '_typelessdata').join(''));
  if (vertexBytes.length < total) {
    throw new Error(`Mesh "${name}" has truncated vertex data`);
  }
  const vertexView = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);

  const channel = (index: number): Channel => channels[index] ?? { stream: 0, offset: 0, format: 0, dimension: 0 };
  const positionCh = channel(0);
  const normalCh = channel(1);
  const uvCh = channel(4);
  const weightCh = channel(12);
  const boneCh = channel(13);

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const boneIndices = new Uint16Array(vertexCount * 4);
  const weights = new Float32Array(vertexCount * 4);

  const at = (ch: Channel, vertex: number): number =>
    streamBase[ch.stream] + vertex * (strides[ch.stream] ?? 0) + ch.offset;

  for (let v = 0; v < vertexCount; v++) {
    if (positionCh.dimension >= 3) {
      const o = at(positionCh, v);
      positions[v * 3] = readFloat(vertexView, o, positionCh.format);
      positions[v * 3 + 1] = readFloat(vertexView, o + FORMAT_SIZE[positionCh.format], positionCh.format);
      positions[v * 3 + 2] = readFloat(vertexView, o + 2 * FORMAT_SIZE[positionCh.format], positionCh.format);
    }
    if (normalCh.dimension >= 3) {
      const o = at(normalCh, v);
      normals[v * 3] = readFloat(vertexView, o, normalCh.format);
      normals[v * 3 + 1] = readFloat(vertexView, o + FORMAT_SIZE[normalCh.format], normalCh.format);
      normals[v * 3 + 2] = readFloat(vertexView, o + 2 * FORMAT_SIZE[normalCh.format], normalCh.format);
    }
    if (uvCh.dimension >= 2) {
      const o = at(uvCh, v);
      uvs[v * 2] = readFloat(vertexView, o, uvCh.format);
      uvs[v * 2 + 1] = readFloat(vertexView, o + FORMAT_SIZE[uvCh.format], uvCh.format);
    }
    if (weightCh.dimension >= 1) {
      const o = at(weightCh, v);
      for (let k = 0; k < 4 && k < weightCh.dimension; k++) {
        weights[v * 4 + k] = readFloat(vertexView, o + k * FORMAT_SIZE[weightCh.format], weightCh.format);
      }
    }
    if (boneCh.dimension >= 1) {
      const o = at(boneCh, v);
      for (let k = 0; k < 4 && k < boneCh.dimension; k++) {
        boneIndices[v * 4 + k] = readInt(vertexView, o + k * FORMAT_SIZE[boneCh.format], boneCh.format);
      }
    }
  }

  const indexBytes = hexBytes(unityBlock(body, 'm_IndexBuffer').join(''));
  const indexFormat = Number(unityScalar(body, 'm_IndexFormat') ?? 0);
  const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
  const indexSize = indexFormat === 1 ? 4 : 2;
  const indexCount = Math.floor(indexBytes.length / indexSize);
  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    indices[i] = indexFormat === 1 ? indexView.getUint32(i * 4, true) : indexView.getUint16(i * 2, true);
  }

  const bind = parseBindPoses(unityBlock(body, 'm_BindPose'));

  return {
    name,
    vertexCount,
    positions,
    normals,
    uvs,
    boneIndices,
    weights,
    indices,
    subMeshes: parseSubMeshes(unityBlock(body, 'm_SubMeshes')),
    bindPoses: bind.values,
    boneCount: bind.count,
    shapes: parseShapes(body),
  };
}
