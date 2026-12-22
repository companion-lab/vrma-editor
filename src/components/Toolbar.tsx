import { useEffect, useRef, useState } from 'react';
import {
  Bone,
  Bot,
  ChevronDown,
  Check,
  Download,
  FilePlus2,
  FileInput,
  Film,
  FolderOpen,
  FolderSearch,
  PanelLeft,
  PanelRight,
  Redo2,
  Save,
  Sparkles,
  Sun,
  Moon,
  Undo2,
  X,
} from 'lucide-react';
import { useEditor, makeSampleData, countModelEdits } from '../store';
import { parseVRMA } from '../lib/vrma/parse';
import type { VrmaData } from '../lib/vrma/parse';
import { buildVRMA } from '../lib/vrma/build';
import { exportEditedModel } from '../lib/vrmedit/exportModel';
import { exportEditedModelAsPmxZip } from '../lib/vrmedit/exportPmx';
import { importPmxFiles, importPmxFromUrl } from '../lib/pmx/import';
import { importUnityPackageFiles } from '../lib/unity/import';

export function Toolbar() {
  const modelName = useEditor((s) => s.modelName);
  const status = useEditor((s) => s.status);
  const animName = useEditor((s) => s.animName);
  const leftOpen = useEditor((s) => s.leftOpen);
  const rightOpen = useEditor((s) => s.rightOpen);
  const showSkeleton = useEditor((s) => s.showSkeleton);
  const modelLibrary = useEditor((s) => s.modelLibrary);
  const modelUrl = useEditor((s) => s.modelUrl);
  const motionVideoName = useEditor((s) => s.motionVideoName);
  const theme = useEditor((s) => s.theme);
  const editCount = useEditor((s) => countModelEdits(s.modelEdits));
  const modelInputRef = useRef<HTMLInputElement>(null);
  const modelDirInputRef = useRef<HTMLInputElement>(null);
  const vrmaInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const [exporting, setExporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exportingPmx, setExportingPmx] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const modelsWrapRef = useRef<HTMLDivElement>(null);

  // Auto-clear status messages.
  useEffect(() => {
    if (!status) return;
    const t = setTimeout(() => useEditor.setState({ status: null }), 5000);
    return () => clearTimeout(t);
  }, [status]);

  // Load the model library listing once.
  useEffect(() => {
    useEditor.getState().fetchModelLibrary();
  }, []);

  // Directory selection is non-standard JSX, so set it imperatively. Picking a
  // folder brings the .pmx AND its texture tree in one go (webkitRelativePath).
  useEffect(() => {
    const input = modelDirInputRef.current;
    if (!input) return;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
  }, []);

  // Close the models dropdown on outside click.
  useEffect(() => {
    if (!modelsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!modelsWrapRef.current?.contains(e.target as Node)) setModelsOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [modelsOpen]);

  const isPmxName = (name: string) => /\.pmx$/i.test(name);
  const isUnityPackageName = (name: string) => /\.unitypackage$/i.test(name);

  /** Common shape of the converters' output (PMX and UnityPackage). */
  interface ConvertedModel {
    buffer: ArrayBuffer;
    name: string;
    texturesFound: number;
    texturesReferenced: number;
    missingTextures: string[];
  }

  // PMX and .unitypackage are not VRM/glTF containers, so they go through a
  // converter first and the resulting VRM bytes are loaded like any other
  // model (blob URL).
  const openConvertedModel = (result: ConvertedModel, sourceName: string, missingHint?: string) => {
    const st = useEditor.getState();
    const url = URL.createObjectURL(new Blob([result.buffer], { type: 'model/gltf-binary' }));
    if (st.modelUrl?.startsWith('blob:')) URL.revokeObjectURL(st.modelUrl);
    st.setModelUrl(url, result.name);
    const missing = result.missingTextures;
    if (missing.length > 0) {
      console.warn('Textures not embedded:', missing);
      const shown = missing.slice(0, 3).join(', ');
      const more = missing.length > 3 ? ` and ${missing.length - 3} more` : '';
      st.setStatus(
        'info',
        `Converted ${sourceName} → ${result.name}, but ${missing.length} texture(s) were not found or could not be decoded (${shown}${more}).` +
          (missingHint ? ` ${missingHint}` : ''),
      );
    } else {
      st.setStatus(
        'ok',
        `Converted ${sourceName} → ${result.name} (${result.texturesFound}/${result.texturesReferenced} textures embedded)`,
      );
    }
  };

  const openModel = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    if (list.some((file) => isUnityPackageName(file.name))) {
      const st = useEditor.getState();
      const pkg = list.find((file) => isUnityPackageName(file.name))!;
      st.setStatus('info', `Importing ${pkg.name} (UnityPackage → VRM)…`);
      try {
        openConvertedModel(
          await importUnityPackageFiles(list),
          pkg.name,
          'Some materials reference textures that are not included in the package.',
        );
      } catch (err) {
        console.error(err);
        st.setStatus('error', `UnityPackage import failed: ${(err as Error).message}`);
      }
      return;
    }
    if (list.some((file) => isPmxName(file.name))) {
      const st = useEditor.getState();
      const pmx = list.find((file) => isPmxName(file.name))!;
      st.setStatus('info', `Converting ${pmx.name} (PMX → VRM)…`);
      try {
        openConvertedModel(
          await importPmxFiles(list),
          pmx.name,
          'Use "Open folder…" or select the .pmx together with its texture files.',
        );
      } catch (err) {
        console.error(err);
        st.setStatus('error', `PMX conversion failed: ${(err as Error).message}`);
      }
      return;
    }
    const file = list[0];
    const url = URL.createObjectURL(file);
    const prev = useEditor.getState().modelUrl;
    if (prev?.startsWith('blob:')) URL.revokeObjectURL(prev);
    useEditor.getState().setModelUrl(url, file.name);
  };

  const openLibraryEntry = async (name: string) => {
    if (!isPmxName(name)) {
      useEditor.getState().openLibraryModel(name);
      return;
    }
    const st = useEditor.getState();
    st.setStatus('info', `Converting ${name} (PMX → VRM)…`);
    try {
      openConvertedModel(await importPmxFromUrl(`/models/${name}`, name), name);
    } catch (err) {
      console.error(err);
      st.setStatus('error', `PMX conversion failed: ${(err as Error).message}`);
    }
  };

  const openMotionVideo = (file: File) => {
    const url = URL.createObjectURL(file);
    const prev = useEditor.getState().motionVideoUrl;
    if (prev) URL.revokeObjectURL(prev);
    useEditor.getState().setMotionVideo(url, file.name);
    useEditor
      .getState()
      .setStatus('ok', `Motion video "${file.name}" loaded — open the Motion tab to track it into an animation`);
  };

  const clearMotionVideo = () => {
    const prev = useEditor.getState().motionVideoUrl;
    if (prev) URL.revokeObjectURL(prev);
    useEditor.getState().setMotionVideo(null, null);
  };

  // Import one or more .vrma files. Every parsed file lands in the Clips
  // shelf (below the timeline) so it can be combined later; the first one
  // also loads as the current animation, like a single import always did.
  const importVRMAFiles = async (files: FileList) => {
    const st = useEditor.getState();
    const loaded: VrmaData[] = [];
    let firstError: string | null = null;
    for (const file of Array.from(files)) {
      try {
        const data = parseVRMA(await file.arrayBuffer());
        // The file name beats the generic fallback in the shelf.
        if (data.name === 'Imported animation') data.name = file.name.replace(/\.[^.]+$/, '');
        loaded.push(data);
      } catch (err) {
        console.error(err);
        if (!firstError) firstError = `${file.name}: ${(err as Error).message}`;
      }
    }
    if (loaded.length === 0) {
      st.setStatus('error', `VRMA import failed: ${firstError}`);
      return;
    }
    st.addClips(loaded);
    st.importAnim(structuredClone(loaded[0]));
    const extra = loaded.length - 1;
    const failed = firstError ? ` — 1 file failed: ${firstError}` : '';
    st.setStatus(
      'ok',
      extra > 0
        ? `Imported ${loaded.length} animations — "${loaded[0].name}" loaded, ${extra} more in the Clips shelf below the timeline${failed}`
        : `Imported "${loaded[0].name}" (${loaded[0].duration.toFixed(2)}s)${failed}`,
    );
  };

  const exportVRMA = () => {
    const st = useEditor.getState();
    const keyCount =
      Object.values(st.rotTracks).reduce((n, k) => n + (k?.length ?? 0), 0) +
      st.hipsTrack.length +
      Object.values(st.exprTracks).reduce((n, k) => n + k.length, 0);
    if (keyCount === 0) {
      st.setStatus('info', 'Nothing to export — add some keyframes first');
      return;
    }
    setExporting(true);
    try {
      const buffer = buildVRMA(st.getAnimData());
      const blob = new Blob([buffer], { type: 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(animName || 'animation').replace(/[^\w\-]+/g, '_')}.vrma`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      st.setStatus('ok', `Exported ${(buffer.byteLength / 1024).toFixed(1)} KB VRMA`);
    } catch (err) {
      console.error(err);
      st.setStatus('error', `Export failed: ${(err as Error).message}`);
    } finally {
      setExporting(false);
    }
  };

  const saveModel = async () => {
    const st = useEditor.getState();
    if (!st.modelUrl || !st.vrm) return;
    setSaving(true);
    try {
      const bytes = st.originalModelBytes ?? (await (await fetch(st.modelUrl)).arrayBuffer());
      // Re-read after the (possible) fetch so the newest edits go out.
      const cur = useEditor.getState();
      const out = await exportEditedModel(bytes, cur.modelEdits, cur.modelAssociations, cur.worn);
      const blob = new Blob([out], { type: 'model/gltf-binary' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      const suffix = countModelEdits(cur.modelEdits) > 0 ? '-edited' : '';
      a.download = `${st.modelName.replace(/\.(vrm|glb|gltf)$/i, '')}${suffix}.vrm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      st.setStatus('ok', `Saved model (${(out.byteLength / 1024 / 1024).toFixed(1)} MB)`);
    } catch (err) {
      console.error(err);
      st.setStatus('error', `Save model failed: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const exportPmx = async () => {
    const st = useEditor.getState();
    if (!st.modelUrl || !st.vrm) return;
    setExportingPmx(true);
    st.setStatus('info', 'Exporting PMX…');
    try {
      const bytes = st.originalModelBytes ?? (await (await fetch(st.modelUrl)).arrayBuffer());
      // Re-read after the (possible) fetch so the newest edits go out.
      const cur = useEditor.getState();
      const result = await exportEditedModelAsPmxZip(bytes, cur.modelEdits, cur.modelAssociations, cur.worn);
      const blob = new Blob([result.zip.buffer as ArrayBuffer], { type: 'application/zip' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = result.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      const s = result.stats;
      st.setStatus(
        'ok',
        `Exported PMX (${s.vertices} vertices, ${s.materials} materials, ${s.bones} bones, ${s.morphs} morphs, ${s.textures} textures) + ZIP`,
      );
    } catch (err) {
      console.error(err);
      st.setStatus('error', `PMX export failed: ${(err as Error).message}`);
    } finally {
      setExportingPmx(false);
    }
  };

  const currentLibraryName = modelLibrary.find((m) => m.url === modelUrl)?.name;

  return (
    <div className="toolbar">
      <div className="brand">
        VRMA <span>Editor</span>
      </div>

      <div className="vsep" />

      <div className="dropdown-wrap" ref={modelsWrapRef}>
        <button
          className={`btn ${modelsOpen ? 'active' : ''}`}
          onClick={() => setModelsOpen((v) => !v)}
          title="Choose a model from the library (assets/models) or open a file"
        >
          <FolderSearch size={14} /> Models <ChevronDown size={12} />
        </button>
        {modelsOpen && (
          <div className="dropdown">
            {modelLibrary.length === 0 && <div className="dropdown-empty">Library is empty</div>}
            {modelLibrary.map((m) => (
              <button
                key={m.url}
                className={`dropdown-item ${m.url === modelUrl ? 'current' : ''}`}
                title={m.name}
                onClick={() => {
                  setModelsOpen(false);
                  if (m.url !== modelUrl) void openLibraryEntry(m.name);
                }}
              >
                <span className="dropdown-item-name">{m.name}</span>
                {m.url === modelUrl && <Check size={13} />}
              </button>
            ))}
            <div className="dropdown-sep" />
            <button
              className="dropdown-item"
              onClick={() => {
                setModelsOpen(false);
                modelInputRef.current?.click();
              }}
            >
              <FolderOpen size={13} /> Open file…
            </button>
            <button
              className="dropdown-item"
              onClick={() => {
                setModelsOpen(false);
                modelDirInputRef.current?.click();
              }}
            >
              <FolderSearch size={13} /> Open folder… <span className="dropdown-hint">(PMX / UnityPackage + textures)</span>
            </button>
          </div>
        )}
      </div>
      <input
        ref={modelInputRef}
        type="file"
        accept=".vrm,.glb,.gltf,.pmx,.unitypackage,.png,.jpg,.jpeg,.tga,.bmp,.dds,.sph,.spa"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void openModel(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={modelDirInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void openModel(e.target.files);
          e.target.value = '';
        }}
      />
      <span className="model-name" title={modelName}>
        {currentLibraryName ?? modelName}
      </span>

      <div className="vsep" />

      <button
        className="btn"
        onClick={() => vrmaInputRef.current?.click()}
        title="Import one or more .vrma animations — extras land in the Clips shelf under the timeline to combine"
      >
        <FileInput size={14} /> Import
      </button>
      <input
        ref={vrmaInputRef}
        type="file"
        accept=".vrma,.glb,.gltf"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) importVRMAFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <button className="btn" onClick={exportVRMA} disabled={exporting} title="Export the animation as .vrma">
        <Download size={14} /> Export VRMA
      </button>

      <div className="vsep" />

      <button className="btn" onClick={() => useEditor.getState().newAnim()} title="Clear the animation">
        <FilePlus2 size={14} /> New
      </button>
      <button
        className="btn"
        onClick={() => useEditor.getState().importAnim(makeSampleData())}
        title="Load a built-in sample animation (a wave)"
      >
        <Sparkles size={14} /> Sample
      </button>

      <div className="vsep" />

      <button
        className={`btn ${motionVideoName ? 'active' : ''}`}
        onClick={() => videoInputRef.current?.click()}
        title={
          motionVideoName
            ? `Motion reference video: ${motionVideoName} — click to replace`
            : 'Load a motion-reference video — the AI can extract the person\u2019s motion from it'
        }
      >
        <Film size={14} /> Motion video
      </button>
      <input
        ref={videoInputRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov"
        hidden
        onChange={(e) => e.target.files?.[0] && openMotionVideo(e.target.files[0])}
      />
      {motionVideoName && (
        <>
          <span className="model-name" title={motionVideoName}>
            {motionVideoName}
          </span>
          <button className="btn icon" onClick={clearMotionVideo} title="Remove the motion reference video">
            <X size={13} />
          </button>
        </>
      )}

      <div className="vsep" />

      <button
        className={`btn ${editCount > 0 ? 'accent' : ''}`}
        onClick={saveModel}
        disabled={saving || !modelUrl}
        title={
          editCount === 0
            ? 'Download the model as .vrm (no edits applied)'
            : 'Download the model with your edits baked in (.vrm)'
        }
      >
        <Save size={14} /> Save model{editCount > 0 ? ` (${editCount})` : ''}
      </button>

      <button
        className="btn"
        onClick={exportPmx}
        disabled={exportingPmx || saving || !modelUrl}
        title="Export as MMD PMX (a .zip with the .pmx and its textures)"
      >
        <Download size={14} /> {exportingPmx ? 'Exporting…' : 'PMX'}
      </button>

      <div className="spacer" />

      {status && <div className={`status ${status.kind}`}>{status.msg}</div>}

      <button
        className="btn icon"
        title="Open the AI assistant panel"
        onClick={() => {
          const st = useEditor.getState();
          st.setRightTab('ai');
          st.setRightOpen(true);
        }}
      >
        <Bot size={15} />
      </button>

      <button
        className={`btn icon ${showSkeleton ? 'active' : ''}`}
        title={showSkeleton ? 'Hide skeleton (x-ray)' : 'Show skeleton (x-ray) — click bones to select'}
        onClick={() => useEditor.getState().setShowSkeleton(!showSkeleton)}
      >
        <Bone size={15} />
      </button>

      <button
        className={`btn icon ${leftOpen ? 'active' : ''}`}
        title={leftOpen ? 'Hide bone tree panel' : 'Show bone tree panel'}
        onClick={() => useEditor.getState().setLeftOpen(!leftOpen)}
      >
        <PanelLeft size={15} />
      </button>
      <button
        className={`btn icon ${rightOpen ? 'active' : ''}`}
        title={rightOpen ? 'Hide inspector panel' : 'Show inspector panel'}
        onClick={() => useEditor.getState().setRightOpen(!rightOpen)}
      >
        <PanelRight size={15} />
      </button>

      <button
        className="btn icon"
        title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        onClick={() => useEditor.getState().setTheme(theme === 'dark' ? 'light' : 'dark')}
      >
        {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
      </button>

      <button
        className="btn icon"
        title="Undo (Ctrl+Z)"
        onClick={() => useEditor.getState().undo()}
      >
        <Undo2 size={15} />
      </button>
      <button
        className="btn icon"
        title="Redo (Ctrl+Shift+Z)"
        onClick={() => useEditor.getState().redo()}
      >
        <Redo2 size={15} />
      </button>
    </div>
  );
}
