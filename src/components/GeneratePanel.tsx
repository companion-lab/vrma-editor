// Right-panel tab: describe an object in words → the AI writes Sculta-Pipe →
// the WASM engine builds it → preview, then add it to the scene, attach it to
// a bone, or load it as the current model.

import { useState, useSyncExternalStore } from 'react';
import { Box, Eye, EyeOff, Sparkles, Trash2 } from 'lucide-react';
import { useEditor } from '../store';
import { loadSettings } from '../lib/ai/provider';
import { generateObject } from '../lib/sculta/generate';
import { runSculta } from '../lib/sculta/client';
import {
  addGeneratedObject,
  clearGeneratedObjects,
  getGeneratedObjects,
  removeGeneratedObject,
  setGeneratedObjectBone,
  setGeneratedObjectVisible,
  subscribeGeneratedObjects,
} from '../lib/sculta/objects';
import { BONE_ORDER } from '../lib/humanoid';

/** Copy the bytes into a plain ArrayBuffer-backed Blob (GLB bytes may be a view). */
function glbBlob(glb: Uint8Array): Blob {
  const copy = new Uint8Array(glb.length);
  copy.set(glb);
  return new Blob([copy.buffer], { type: 'model/gltf-binary' });
}

export function GeneratePanel() {
  const vrm = useEditor((s) => s.vrm);
  const objects = useSyncExternalStore(subscribeGeneratedObjects, getGeneratedObjects);

  const [prompt, setPrompt] = useState('');
  const [name, setName] = useState('Generated object');
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [glb, setGlb] = useState<Uint8Array | null>(null);
  const [busy, setBusy] = useState<'generate' | 'run' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const settings = loadSettings();
  const aiReady = !!settings.baseUrl && (!!settings.apiKey || /localhost|127\.0\.0\.1|\[::1\]/.test(settings.baseUrl));

  const generate = async () => {
    if (!prompt.trim() || busy) return;
    setBusy('generate');
    setError(null);
    try {
      const result = await generateObject(prompt.trim());
      setCode(result.code);
      setPreview(result.preview);
      setGlb(result.glb);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // Re-evaluate the (possibly hand-edited) script without calling the LLM.
  const runCode = async () => {
    if (!code.trim() || busy) return;
    setBusy('run');
    setError(null);
    try {
      const result = await runSculta(code);
      setPreview(result.preview);
      setGlb(result.glb);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addToScene = async () => {
    if (!glb) return;
    try {
      const entry = await addGeneratedObject(glb, name.trim() || 'Generated object', code);
      useEditor.getState().setStatus('ok', `Added "${entry.name}" to the scene`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const useAsModel = () => {
    if (!glb) return;
    const st = useEditor.getState();
    const url = URL.createObjectURL(glbBlob(glb));
    if (st.modelUrl?.startsWith('blob:')) URL.revokeObjectURL(st.modelUrl);
    st.setModelUrl(url, `${name.trim() || 'Generated'}.glb`);
  };

  return (
    <div className="gen-panel">
      <div className="gen-head">
        <Sparkles size={14} />
        <span>Generate 3D</span>
        {objects.length > 0 && (
          <button className="title-btn" title="Remove every generated object" onClick={clearGeneratedObjects}>
            <Trash2 size={13} />
          </button>
        )}
      </div>

      {!aiReady && (
        <div className="gen-hint">
          Configure an AI provider in the AI tab (gear icon) first.
        </div>
      )}

      <textarea
        className="gen-prompt"
        placeholder="Describe an object, e.g. “a low-poly wooden crate with a lid”"
        value={prompt}
        rows={3}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) generate();
        }}
      />
      <button className="gen-primary" disabled={!prompt.trim() || !!busy || !aiReady} onClick={generate}>
        {busy === 'generate' ? 'Generating…' : 'Generate'}
      </button>

      {error && <div className="gen-error">{error}</div>}

      {preview && (
        <div className="gen-preview">
          <img src={preview} alt="generated preview" />
        </div>
      )}

      {code && (
        <>
          <div className="gen-row">
            <span className="section-label">Sculta-Pipe</span>
            <button className="gen-small" disabled={!!busy} onClick={runCode}>
              {busy === 'run' ? 'Running…' : 'Run code'}
            </button>
          </div>
          <textarea
            className="gen-code"
            value={code}
            rows={6}
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </>
      )}

      {glb && (
        <>
          <input
            className="gen-name"
            value={name}
            placeholder="Object name"
            onChange={(e) => setName(e.target.value)}
          />
          <div className="gen-actions">
            <button onClick={addToScene}>
              <Box size={13} /> Add to scene
            </button>
            <button onClick={useAsModel}>Use as model</button>
          </div>
        </>
      )}

      {objects.length > 0 && (
        <div className="gen-objects">
          <span className="section-label">In scene ({objects.length})</span>
          {objects.map((o) => (
            <div className="gen-object" key={o.id}>
              <button
                className="gen-small"
                title={o.visible ? 'Hide' : 'Show'}
                onClick={() => setGeneratedObjectVisible(o.id, !o.visible)}
              >
                {o.visible ? <Eye size={13} /> : <EyeOff size={13} />}
              </button>
              <span className="gen-object-name" title={o.name}>
                {o.name}
              </span>
              <select
                className="gen-bone"
                value={o.bone ?? ''}
                title="Attach to a bone"
                onChange={(e) => setGeneratedObjectBone(o.id, e.target.value || null, vrm)}
              >
                <option value="">Scene root</option>
                {vrm &&
                  BONE_ORDER.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
              </select>
              <button className="gen-small" title="Remove" onClick={() => removeGeneratedObject(o.id)}>
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
