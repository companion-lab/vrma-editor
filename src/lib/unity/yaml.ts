// Minimal Unity YAML helpers.
//
// Unity serializes assets as a stream of YAML documents:
//
//   --- !u!43 &4300000
//   Mesh:
//     m_Name: Body
//     ...
//
// The `!u!43` is the class id and `&4300000` the local file id. File ids are
// 64-bit and routinely exceed Number.MAX_SAFE_INTEGER, so they are kept as
// strings everywhere. Only the handful of fields the converter needs are read;
// this is not a general YAML parser.

export interface UnityDocument {
  classId: number;
  fileId: string;
  typeName: string;
  body: string;
}

const DOC_HEADER = /^--- !u!(\d+) &(-?\d+)(?: stripped)?[ \t]*$/gm;

export function splitUnityYaml(text: string): UnityDocument[] {
  const matches = [...text.matchAll(DOC_HEADER)];
  const docs: UnityDocument[] = [];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const body = text.slice(start, end).replace(/^\r?\n/, '');
    const typeName = /^([A-Za-z_][\w.]*):/.exec(body)?.[1] ?? '';
    docs.push({ classId: Number(match[1]), fileId: match[2], typeName, body });
  }
  return docs;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** First scalar value of `key`, at any indentation. */
export function unityScalar(body: string, key: string): string | null {
  const match = new RegExp(`^[ \\t]*${escapeRegExp(key)}:[ \\t]*(.*)$`, 'm').exec(body);
  if (!match) return null;
  const value = match[1].trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    // YAML double-quoted strings share JSON's escape syntax (\uXXXX…), which
    // Unity uses for non-ASCII names.
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

/**
 * Lines belonging to `key`'s block value: the inline remainder plus following
 * lines that are indented deeper, or list items at the key's own indentation
 * (`  m_SubMeshes:` / `  - serializedVersion: 2`).
 */
export function unityBlock(body: string, key: string): string[] {
  const lines = body.split(/\r?\n/);
  const header = new RegExp(`^([ \\t]*)${escapeRegExp(key)}:(?:[ \\t]+(.*))?$`);
  let baseIndent = -1;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (baseIndent < 0) {
      const match = header.exec(line);
      if (!match) continue;
      baseIndent = match[1].length;
      const rest = (match[2] ?? '').trim();
      if (rest) out.push(rest);
      continue;
    }
    if (line.trim() === '') continue;
    const indent = line.match(/^[ \t]*/)![0].length;
    if (indent > baseIndent) {
      out.push(line);
      continue;
    }
    if (indent === baseIndent && line.trimStart().startsWith('- ')) {
      out.push(line);
      continue;
    }
    break;
  }
  return out;
}

/** Parse `{x: 1, y: 2, z: 3}`-style inline maps. */
export function unityInlineMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const inner = text.trim().replace(/^\{/, '').replace(/\}$/, '');
  for (const part of inner.split(',')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    out[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
  }
  return out;
}

export interface UnityRef {
  fileId: string;
  guid?: string;
  type?: number;
}

/** Parse `{fileID: 123, guid: abc, type: 2}` references. */
export function unityRef(text: string | null | undefined): UnityRef | null {
  if (!text) return null;
  const match = /\{fileID:\s*(-?\d+)(?:,\s*guid:\s*([0-9a-fA-F]+))?(?:,\s*type:\s*(\d+))?\}/.exec(text);
  if (!match) return null;
  return {
    fileId: match[1],
    guid: match[2],
    type: match[3] !== undefined ? Number(match[3]) : undefined,
  };
}

export function hexBytes(text: string): Uint8Array {
  const hex = text.replace(/\s+/g, '');
  const out = new Uint8Array(Math.floor(hex.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Numbers packed as whitespace-separated YAML scalars. */
export function unityNumbers(text: string): number[] {
  return text
    .split(/[\s,]+/)
    .filter((token) => token.length > 0)
    .map(Number);
}
