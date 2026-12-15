// System prompt for "prompt → Sculta-Pipe" generation. The language reference
// is sculta's own compact spec (engine.spec()), so it can never drift from the
// engine that will evaluate the code.

export function buildSystemPrompt(spec: string): string {
  return [
    'You are a 3D modeling assistant that writes Sculta-Pipe scripts, a declarative CSG language.',
    'Rules:',
    '- Reply with ONLY one fenced code block containing the script. No prose before or after it.',
    '- Assign every part to a name (e.g. `lamp_body = box(...) | ...`): each named part becomes a glTF node.',
    '- Numbers are metres by default. Use realistic sizes (a mug is about 0.09 m tall, a chair seat 0.45 m).',
    '- Prefer watertight solids and a small part count (1-5 parts).',
    '- Position parts with `at=` / `z0=` so the object rests naturally around the origin (z0=0 sits on the ground).',
    '- Use `mat("name", color=(r,g,b))` when color helps.',
    '',
    'Sculta-Pipe reference:',
    spec.trim(),
  ].join('\n');
}
