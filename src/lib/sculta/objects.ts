// Generated props live in their own scene group, next to (not under) the VRM
// root, so a model reload never discards them. Object3Ds stay in this
// module-level registry (like the wardrobe donors) while the Generate panel
// subscribes for the list UI.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { VRM } from '@pixiv/three-vrm';

export interface GeneratedObjectInfo {
  id: string;
  name: string;
  visible: boolean;
  /** Humanoid bone the object is parented to, or null for the scene root. */
  bone: string | null;
}

export interface GeneratedObjectEntry extends GeneratedObjectInfo {
  object: THREE.Object3D;
  code: string;
}

let root: THREE.Group | null = null;
const entries = new Map<string, GeneratedObjectEntry>();
let seq = 0;
let snapshot: GeneratedObjectInfo[] = [];
const listeners = new Set<() => void>();

/** The group generated objects live in. The Viewport adds it to the scene once. */
export function generatedGroup(): THREE.Group {
  if (!root) root = new THREE.Group();
  root.name = 'generatedRoot';
  return root;
}

function publish(): void {
  snapshot = [...entries.values()].map(({ id, name, visible, bone }) => ({ id, name, visible, bone }));
  for (const fn of listeners) fn();
}

export function subscribeGeneratedObjects(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getGeneratedObjects(): GeneratedObjectInfo[] {
  return snapshot;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Parse a GLB and add it to the scene. Returns the registry entry. */
export async function addGeneratedObject(
  glb: Uint8Array,
  name: string,
  code = '',
): Promise<GeneratedObjectEntry> {
  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(toArrayBuffer(glb), '');
  const object = gltf.scene;
  object.name = name;
  generatedGroup().add(object);
  const entry: GeneratedObjectEntry = { id: `gen-${++seq}`, name, visible: true, bone: null, object, code };
  entries.set(entry.id, entry);
  publish();
  return entry;
}

function disposeObject(object: THREE.Object3D): void {
  object.traverse((child) => {
    const mesh = child as THREE.Mesh;
    mesh.geometry?.dispose();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else material?.dispose();
  });
}

export function removeGeneratedObject(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  entry.object.removeFromParent();
  disposeObject(entry.object);
  entries.delete(id);
  publish();
}

export function clearGeneratedObjects(): void {
  for (const entry of entries.values()) {
    entry.object.removeFromParent();
    disposeObject(entry.object);
  }
  entries.clear();
  publish();
}

export function setGeneratedObjectVisible(id: string, visible: boolean): void {
  const entry = entries.get(id);
  if (!entry) return;
  entry.visible = visible;
  entry.object.visible = visible;
  publish();
}

/** Parent the object to a humanoid bone (or back to the scene root). */
export function setGeneratedObjectBone(id: string, bone: string | null, vrm: VRM | null): void {
  const entry = entries.get(id);
  if (!entry) return;
  const boneNode = bone && vrm ? (vrm.humanoid?.getRawBoneNode(bone as never) as THREE.Object3D | undefined) : undefined;
  const target = boneNode ?? generatedGroup();
  entry.object.removeFromParent();
  target.add(entry.object);
  entry.bone = boneNode ? bone : null;
  publish();
}

/** Re-parent every bone-attached object to the scene root (model unloading). */
export function detachGeneratedFromBones(): void {
  for (const entry of entries.values()) {
    if (!entry.bone) continue;
    entry.object.removeFromParent();
    generatedGroup().add(entry.object);
    entry.bone = null;
  }
  publish();
}
