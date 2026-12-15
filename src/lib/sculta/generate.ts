// Prompt → Sculta-Pipe → mesh pipeline: the configured LLM writes the script,
// the WASM engine evaluates it, and one repair round fixes syntax errors.

import { chatCompletion, type WireMessage } from '../ai/provider';
import { getScultaEngine, runSculta, type ScultaResult } from './client';
import { buildSystemPrompt } from './spec';

export interface GenerationResult extends ScultaResult {
  /** The Sculta-Pipe script that produced the mesh. */
  code: string;
}

/** Pull the script out of a fenced block (or accept a bare code reply). */
function extractCode(text: string): string {
  const fenced = text.match(/```(?:sculta(?:-pipe)?|pipe|text|txt)?\s*\n([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const trimmed = text.trim();
  return /[=|]/.test(trimmed) ? trimmed : '';
}

export async function generateObject(
  prompt: string,
  opts: { signal?: AbortSignal } = {},
): Promise<GenerationResult> {
  const engine = await getScultaEngine();
  const messages: WireMessage[] = [
    { role: 'system', content: buildSystemPrompt(engine.spec()) },
    { role: 'user', content: prompt },
  ];

  // No tool calling here: we want plain code back, not editor tool calls.
  const first = await chatCompletion(messages, { signal: opts.signal, tools: false });
  const code = extractCode(first.content ?? '');
  if (!code) throw new Error('The AI returned no Sculta-Pipe code.');

  try {
    return { code, ...(await runSculta(code)) };
  } catch (err) {
    // One repair round: hand the evaluator's error back to the model.
    messages.push({ role: 'assistant', content: first.content ?? code });
    messages.push({
      role: 'user',
      content: `${(err as Error).message}\n\nFix the script and reply with only the corrected Sculta-Pipe code in a fenced block.`,
    });
    const second = await chatCompletion(messages, { signal: opts.signal, tools: false });
    const fixed = extractCode(second.content ?? '');
    if (!fixed) throw err;
    return { code: fixed, ...(await runSculta(fixed)) };
  }
}
