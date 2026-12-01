// Copia / sposta file tra le root autorizzate di Improve.
// Backend: POST /api/improve/transfer (gateway.py). Le regole vere stanno
// lì (root, estensioni, no overwrite): qui la UI le rispecchia soltanto.
import { useEffect, useMemo, useState } from "react";

const MOVE_FROM = ["incoming"]; // allineato a _IMPROVE_MOVE_FROM in gateway.py
const MAX_LIST = 200;

export default function FileTransfer({ api, idToken, roots, rootLabels = {} }) {
  const [files, setFiles] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [srcRoot, setSrcRoot] = useState(roots.includes("incoming") ? "incoming" : roots[0] || "");
  const [filter, setFilter] = useState("");
  const [srcPath, setSrcPath] = useState("");
  const [dstRoot, setDstRoot] = useState("");
  const [dstPath, setDstPath] = useState("");
  const [mode, setMode] = useState("copy");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const label = (r) => rootLabels[r] || r;
  const canMove = MOVE_FROM.includes(srcRoot);
  const effMode = mode === "move" && !canMove ? "copy" : mode;
  const effDstRoot = dstRoot || roots.find((r) => r !== srcRoot) || srcRoot;

  async function loadFiles() {
    try {
      const r = await fetch(api + "/api/improve/files", {
        headers: { Authorization: "Bearer " + idToken },
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      setFiles(d.files || []);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    if (idToken) loadFiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idToken]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return files
      .filter((f) => (f.root || "leles") === srcRoot)
      .filter((f) => !q || f.path.toLowerCase().includes(q))
      .slice(0, MAX_LIST);
  }, [files, srcRoot, filter]);

  function pick(path) {
    setSrcPath(path);
    setDstPath(path.split("/").pop());
    setError("");
    setNote("");
  }

  async function submit() {
    if (!srcPath || !dstPath.trim()) return;
    if (
      effMode === "move" &&
      !window.confirm("Spostare " + srcPath + " in " + label(effDstRoot) + "/" + dstPath + "?")
    ) {
      return;
    }
    setBusy(true);
    setError("");
    setNote("");
    try {
      const r = await fetch(api + "/api/improve/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
        body: JSON.stringify({
          mode: effMode,
          src_root: srcRoot,
          src_path: srcPath,
          dst_root: effDstRoot,
          dst_path: dstPath.trim(),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || "HTTP " + r.status);
      setNote((effMode === "move" ? "Spostato" : "Copiato") + " in " + label(d.dst.root) + "/" + d.dst.path + " ✔");
      if (effMode === "move") setSrcPath("");
      await loadFiles();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="imp-diff-workspace">
      <div className="imp-diff-intro">
        <h2>Copia / sposta file</h2>
        <p>Solo tra le root autorizzate. Non sovrascrive mai; sposta solo da: {MOVE_FROM.map(label).join(", ")}.</p>
      </div>

      <label className="imp-label">Da</label>
      <div className="imp-roots">
        {roots.map((r) => (
          <button
            key={r}
            className={"imp-btn " + (srcRoot === r ? "imp-tab-active" : "")}
            onClick={() => { setSrcRoot(r); setSrcPath(""); setDstRoot(""); }}
          >
            {label(r)}
          </button>
        ))}
      </div>
      <input
        className="imp-input"
        placeholder="Filtra file…"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {!loaded && <p className="imp-empty">Caricamento…</p>}
      {loaded && !visible.length && <p className="imp-empty">Nessun file.</p>}
      <div style={{ maxHeight: 260, overflowY: "auto", marginBottom: 12 }}>
        {visible.map((f) => (
          <button
            key={f.path}
            className={"imp-btn " + (srcPath === f.path ? "imp-tab-active" : "")}
            style={{ display: "block", width: "100%", textAlign: "left", marginBottom: 4 }}
            onClick={() => pick(f.path)}
          >
            {f.path}
          </button>
        ))}
      </div>

      <label className="imp-label">A</label>
      <div className="imp-roots">
        {roots.map((r) => (
          <button
            key={r}
            className={"imp-btn " + (effDstRoot === r ? "imp-tab-active" : "")}
            onClick={() => setDstRoot(r)}
          >
            {label(r)}
          </button>
        ))}
      </div>
      <input
        className="imp-input"
        placeholder="Percorso di destinazione (es. sub/nome.py)"
        value={dstPath}
        onChange={(e) => setDstPath(e.target.value)}
      />

      <div className="imp-roots">
        <button className={"imp-btn " + (effMode === "copy" ? "imp-tab-active" : "")} onClick={() => setMode("copy")}>
          Copia
        </button>
        <button
          className={"imp-btn " + (effMode === "move" ? "imp-tab-active" : "")}
          disabled={!canMove}
          title={canMove ? "" : "Sposta è ammesso solo da " + MOVE_FROM.map(label).join(", ")}
          onClick={() => setMode("move")}
        >
          Sposta
        </button>
        <button className="imp-btn" disabled={busy || !srcPath || !dstPath.trim()} onClick={submit}>
          {busy ? "…" : effMode === "move" ? "Sposta ora" : "Copia ora"}
        </button>
      </div>

      {error && <p className="imp-error">! {error}</p>}
      {note && <p className="imp-hint">{note}</p>}
    </div>
  );
}
