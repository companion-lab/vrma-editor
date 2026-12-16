// Save the edited model as MMD PMX: applies the edits to the GLB (the same
// pipeline as the .vrm save) and converts the result to PMX, packaged as a ZIP
// with its textures.

import type { ModelEdits } from '../../store';
import type { WornRef } from '../wardrobe/wear';
import { exportGlbToPmx, type PmxExportOptions, type PmxExportStats } from '../pmx/export';
import { exportEditedModel, type ModelAssociations } from './exportModel';

export interface PmxSaveResult {
  /** ZIP containing the .pmx and its textures. */
  zip: Uint8Array;
  filename: string;
  stats: PmxExportStats;
}

export async function exportEditedModelAsPmxZip(
  bytes: ArrayBuffer,
  edits: ModelEdits,
  associations?: ModelAssociations | null,
  worn?: WornRef[],
  options: PmxExportOptions = {},
): Promise<PmxSaveResult> {
  const glb = await exportEditedModel(bytes, edits, associations, worn);
  const result = await exportGlbToPmx(glb, options);
  return { zip: result.zip, filename: `${result.name}-pmx.zip`, stats: result.stats };
}
