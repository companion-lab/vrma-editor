// sculta-3d WASM engine: a pure-Rust CSG modeling kernel that evaluates
// Sculta-Pipe scripts to watertight meshes, GLB and PNG renders. Loaded
// lazily (the wasm asset is ~1 MB) and cached: instantiation is expensive,
// sessions are cheap.

import type { ScultaEngine, ScultaObservation } from 'sculta-3d';
import wasmUrl from 'sculta-3d/sculta.wasm?url';

let enginePromise: Promise<ScultaEngine> | null = null;

/** Load (once) and return the shared WASM engine. */
export function getScultaEngine(): Promise<ScultaEngine> {
  enginePromise ??= (async () => {
    const { loadSculta } = await import('sculta-3d/edge');
    return loadSculta(fetch(wasmUrl));
  })().catch((err) => {
    enginePromise = null; // let a later attempt retry after a transient failure
    throw err;
  });
  return enginePromise;
}

export interface ScultaResult {
  /** glTF 2.0 binary of the whole scene: every named part is a node. */
  glb: Uint8Array;
  /** PNG preview data URL (iso view, transparent background). */
  preview: string;
  /** Human-readable invariants / diff reported by the evaluator. */
  text: string;
  /** Names of the parts in the scene. */
  parts: string[];
}

/** PNG bytes → data URL without touching the DOM beyond btoa. */
export function pngDataUrl(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

/**
 * Evaluate a Sculta-Pipe script strictly (rolls back on non-manifold results),
 * then export the whole scene as GLB and render an iso preview.
 * Throws Error with the evaluator's message when the script is invalid.
 */
export async function runSculta(code: string, opts: { size?: number } = {}): Promise<ScultaResult> {
  const engine = await getScultaEngine();
  const session = engine.createSession();
  try {
    let obs: ScultaObservation;
    try {
      obs = session.eval(code, { strict: true });
    } catch (err) {
      throw new Error(`Sculta-Pipe error: ${(err as Error).message}`);
    }
    if (!obs.ok) {
      const detail = [obs.text, ...obs.warnings].filter(Boolean).join('\n').trim();
      throw new Error(`Sculta-Pipe error: ${detail || 'evaluation failed'}`);
    }
    const glb = session.exportSceneBytes('glb');
    const png = session.exportViewPngBytes({
      size: opts.size ?? 512,
      view: 'iso',
      scene: true,
      labels: false,
      transparent: true,
    });
    return { glb, preview: pngDataUrl(png), text: obs.text, parts: Object.keys(obs.parts) };
  } finally {
    session.free();
  }
}
