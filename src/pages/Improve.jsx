// ============================================================
// IMPROVE - miglioramento file via Agent Arena (root multiple)
// ============================================================
// Scegli la root (Leles, Airflow DAGs, dv-site, Incoming), un file,
// da 1 a 6 bot (ruoli Emergence + Super-Leles) e fino a 3 iterazioni.
// Il file diventa il topic dell'Arena, i bot discutono, e a run
// COMPLETED si puo salvare <file>.improved<ext> (mai l'originale,
// stessa regola di improver_agent.py).
//
// Dipende dal gateway (https://api.danielevillanova.com):
//   GET  /api/improve/files                     -> { files: [{root, path, size}], roots }
//   GET  /api/improve/file?root=...&path=...    -> { content }
//   POST /api/improve/save {root, path, code}   -> { saved_path }
//   + Agent Arena: start / GET {run_id} / stop
//
// Contratto del gateway (verificato su gateway.py):
//   - stato SEMPRE MAIUSCOLO: STARTING | RUNNING | PAUSED | COMPLETED | STOPPED | ERROR
//   - ogni turno ha il campo "text" (non "message")
//   - GET {run_id} restituisce anche "error"
//   - start accetta "improve": true (topic fisso su ogni turno + chat isolate)
//
// AUTH: login Google, stesso client del gateway (come Test4.jsx).
// Diff: upload e copia/incolla, elaborati solo nel browser; stessa Google auth.
// ============================================================

import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import FileTransfer from "../components/FileTransfer.jsx";
import improveBackground from "../assets/Improve.svg";

const API = "https://api.danielevillanova.com";
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;
const TOKEN_STORAGE_KEY = "dv_google_id_token";
const SITE_PREVIEW_KEY = "dv_site_layout_preview";
const SITE_PREVIEW_ADMINS = ["dannybydanny@hotmail.com", "salatinodenise@gmail.com"];

// Ruoli Emergence (stessi di Test4.jsx / core/db_init_exp.py).
const QE_ROLES = [
  "Planner",
  "Scientist",
  "Builder",
  "Critic",
  "Observer",
  "Architect",
  "Developer",
  "Tester",
  "Reviewer",
  "Sheriff",
  "Outlaw",
  "Explorer",
];

// Modelli ammessi dal gateway: ruoli normali = 5 base;
// Super-Leles anche qwen-coder e gpt-oss.
const ROLE_MODELS = ["gemma4", "llama3", "mistral", "qwen2.5", "deepseek-r1"];
const SL_MODELS = [
  "gemma4",
  "llama3",
  "mistral",
  "qwen2.5",
  "deepseek-r1",
  "qwen2.5-coder:7b",
  "gpt-oss:20b",
];

const MAX_BOTS = 6;
const MAX_ITERATIONS = 3;

// Il gateway rifiuta file oltre 40.000 caratteri (_IMPROVE_MAX_CHARS)
// per l'Arena improve (il file diventa il topic di OGNI turno).
const MAX_FILE_BYTES = 40000;
// Per il tab Diff il confronto avviene nel browser: si possono caricare
// anche file piu' grandi (il gateway potra' leggerli con purpose=diff).
const MAX_DIFF_BYTES = 120000;

const ACTIVE_STATUSES = ["STARTING", "RUNNING", "PAUSED"];
const FINISHED_STATUSES = ["COMPLETED", "STOPPED", "ERROR"];

// Root esposte dal gateway (whitelist lato server, qui solo le etichette).
const ROOT_LABELS = {
  leles: "Leles",
  airflow: "Airflow DAGs",
  dv_site: "dv-site",
  incoming: "Incoming",
};

// Tab Git: progetti gestibili dal git_agent di Leles (chiave = parola
// riconosciuta da extract_project del Timoniere).
const GIT_PROJECTS = [
  { key: "leles", label: "Leles" },
  { key: "gateway", label: "Gateway (dv-site)" },
  { key: "bar_ai", label: "Bar AI" },
  { key: "lele", label: "Lelé" },
  { key: "story whisper", label: "Story Whisper" },
  { key: "night story", label: "Night Story" },
];
const ADMIN_CHAT_ID = 8733881519;

const LOG_SERVICES = [
  { key: "leles", label: "Leles", files: [{ key: "api", label: "API — uvicorn_restart.log" }, { key: "telegram", label: "Telegram — leles_bot_restart.log" }] },
  { key: "bar_ai", label: "Bar AI", files: [{ key: "api", label: "API — uvicorn_restart.log" }, { key: "telegram", label: "Telegram — telegram_bot_restart.log" }] },
  { key: "story_whisper", label: "Story Whisper", files: [{ key: "api", label: "API — uvicorn_whisper.log" }, { key: "telegram", label: "Telegram — story_whisper_run.log" }] },
  { key: "night_story", label: "Night Story", files: [{ key: "api", label: "API — uvicorn_ns.log" }, { key: "telegram", label: "Telegram — lele_ns_bot.log" }] },
  { key: "lele", label: "Lelé", files: [{ key: "api", label: "API — uvicorn_lele.log" }, { key: "telegram", label: "Telegram — lele_bot_run.log" }] },
  { key: "dv_site", label: "Gateway / dv-site", files: [{ key: "gateway", label: "Gateway — gateway_restart.log" }] },
  { key: "bn2_v2", label: "BN2 v2", files: [{ key: "server", label: "Server — bn2_v2_restart.log" }] },
];


const LANG_BY_EXT = {
  py: "python",
  jsx: "jsx",
  js: "javascript",
  css: "css",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  md: "markdown",
  txt: "text",
};

function langOf(path) {
  const ext = (path.split(".").pop() || "").toLowerCase();
  return LANG_BY_EXT[ext] || "text";
}

// Regola di grounding condivisa. Nel gateway, con improve=true, il topic
// viene rimandato a OGNI bot: queste regole valgono per tutti i turni.
const IMPROVE_GROUNDING =
  "REGOLE FERREE:\n" +
  "- Usa SOLO nomi (funzioni, variabili, classi, import) che esistono gia nel file.\n" +
  "- Se proponi qualcosa di NUOVO marcalo esplicitamente come NUOVO e spiega perche serve.\n" +
  "- NON aggiungere funzioni, main(), esempi, path di prova o codice eseguito a livello di modulo " +
  "se non esistono gia nel file o non sono richiesti.\n" +
  "- Mantieni invariati firme pubbliche, import e comportamento, salvo bug dimostrabile.\n" +
  "- Se un fix richiede un altro file, dillo invece di indovinare cosa contiene.\n" +
  "- Rispondi in modo tecnico e neutro, senza dialetto o personaggi.\n";

function buildTopic(filePath, content, request, root) {
  const lang = langOf(filePath);
  const req =
    (request || "").trim() ||
    "Migliora il file: correggi bug, migliora leggibilita e prestazioni dove chiaramente giustificato.";
  return (
    "Sei un ingegnere software. Il tuo compito e migliorare il file seguente (" +
    (ROOT_LABELS[root] || root) +
    ", linguaggio: " +
    lang +
    ").\n\n" +
    IMPROVE_GROUNDING +
    "\n=== RICHIESTA UTENTE ===\n" +
    req +
    "\n\n=== FILE: " +
    filePath +
    " ===\n" +
    "```" +
    lang +
    "\n" +
    content +
    "\n" +
    "```" +
    "\n\n" +
    "Spiega in poche righe cosa cambi e perche. " +
    "Poi chiudi SEMPRE la risposta con la versione MIGLIORATA COMPLETA del file in un unico " +
    "blocco ```" +
    lang +
    " (file intero, non un diff o un estratto). " +
    "Se ricevi la proposta di un altro bot, correggila e riproponi il file completo."
  );
}

// Estrae il blocco di codice piu grande da un messaggio, qualunque sia il
// linguaggio del fence (il file completo e quasi sempre il blocco piu
// lungo, anche se c'e uno snippet dopo).
function extractLastCode(text) {
  if (!text) return null;
  const rx = /```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)```/g;
  let best = null;
  let m;
  while ((m = rx.exec(text)) !== null) {
    const code = m[1].trim();
    if (code && (!best || code.length >= best.length)) best = code;
  }
  return best;
}

// Il gateway usa "text"; "message" resta come fallback difensivo.
function turnText(t) {
  return (t && (t.text ?? t.message)) || "";
}


// ============================================================
// LOCAL DIFF - confronto nel browser, senza endpoint aggiuntivi
// ============================================================

function calculateLineDiff(leftText, rightText) {
  const left = leftText.replace(/\r\n/g, "\n").split("\n");
  const right = rightText.replace(/\r\n/g, "\n").split("\n");
  const n = left.length;
  const m = right.length;
  const MAX_CELLS = 4_000_000;
  let rows = [];

  // Per file molto grandi evitiamo una matrice LCS enorme: mostriamo
  // il prefisso/suffisso comune e il blocco centrale come modificato.
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    let start = 0;
    while (start < n && start < m && left[start] === right[start]) {
      rows.push({ type: "same", left: left[start], right: right[start] });
      start++;
    }
    let endL = n - 1;
    let endR = m - 1;
    while (endL >= start && endR >= start && left[endL] === right[endR]) {
      endL--;
      endR--;
    }
    for (let i = start; i <= endL; i++) rows.push({ type: "remove", left: left[i] });
    for (let j = start; j <= endR; j++) rows.push({ type: "add", right: right[j] });
    const suffix = [];
    while (endL + 1 < n && endR + 1 < m) {
      endL++;
      endR++;
      suffix.push({ type: "same", left: left[endL], right: right[endR] });
    }
    return { rows: addDiffLineNumbers(rows.concat(suffix)), coarse: true };
  }

  // LCS per allineare righe uguali e mostrare aggiunte/rimozioni.
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] = left[i] === right[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      rows.push({ type: "same", left: left[i], right: right[j] });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      rows.push({ type: "remove", left: left[i++] });
    } else {
      rows.push({ type: "add", right: right[j++] });
    }
  }
  while (i < n) rows.push({ type: "remove", left: left[i++] });
  while (j < m) rows.push({ type: "add", right: right[j++] });
  return { rows: addDiffLineNumbers(rows), coarse: false };
}

function addDiffLineNumbers(rows) {
  let leftLine = 1;
  let rightLine = 1;
  return rows.map((row) => {
    if (row.type === "same") {
      return { ...row, leftLine: leftLine++, rightLine: rightLine++ };
    }
    if (row.type === "remove") {
      return { ...row, leftLine: leftLine++, rightLine: null };
    }
    return { ...row, leftLine: null, rightLine: rightLine++ };
  });
}

function downloadTextFile(filename, text) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ============================================================
// GOOGLE AUTH
// ============================================================

function parseJwt(token) {
  try {
    const base64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = decodeURIComponent(
      atob(base64)
        .split("")
        .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
        .join("")
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isTokenValid(token) {
  const payload = token ? parseJwt(token) : null;
  return !!payload?.exp && payload.exp * 1000 > Date.now() + 5000;
}

function readStoredToken() {
  try {
    const stored = localStorage.getItem(TOKEN_STORAGE_KEY);
    return isTokenValid(stored) ? stored : null;
  } catch {
    return null;
  }
}

function useGoogleAuth() {
  const [idToken, setIdToken] = useState(readStoredToken);

  // Sync login tra pagine/tab: se un'altra pagina fa login/logout,
  // l'evento "storage" ci arriva subito e aggiorniamo lo stato.
  useEffect(() => {
    function onStorage(e) {
      if (e.key !== TOKEN_STORAGE_KEY) return;
      setIdToken(e.newValue && isTokenValid(e.newValue) ? e.newValue : null);
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const buttonRef = useRef(null);

  function onCredential(resp) {
    const token = resp?.credential;
    if (!token) return;
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } catch {
      /* ignore */
    }
    setIdToken(token);
  }

  useEffect(() => {
    if (idToken) return;
    let cancelled = false;
    let attempts = 0;

    function tryInit() {
      if (cancelled) return;
      if (!window.google?.accounts?.id) {
        if (++attempts > 80) return;
        setTimeout(tryInit, 150);
        return;
      }
      if (!GOOGLE_CLIENT_ID) return;
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: onCredential,
      });
      if (buttonRef.current) {
        window.google.accounts.id.renderButton(buttonRef.current, {
          theme: "filled_black",
          size: "medium",
          shape: "pill",
        });
      }
    }

    tryInit();
    return () => {
      cancelled = true;
    };
  }, [idToken]);

  const email = idToken ? parseJwt(idToken)?.email || "" : "";

  const logout = () => {
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      sessionStorage.removeItem("dv_site_layout_preview");
      window.google?.accounts?.id?.disableAutoSelect?.();
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event("dv-site-preview-change"));
    setIdToken(null);
  };

  return { idToken, email, buttonRef, logout };
}

// ============================================================
// PAGINA
// ============================================================

export default function Improve() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { idToken, email, buttonRef, logout } = useGoogleAuth();
  const isLayoutAdmin = SITE_PREVIEW_ADMINS.includes(String(email || "").toLowerCase());
  const [sitePreview, setSitePreview] = useState(() => {
    try {
      return sessionStorage.getItem(SITE_PREVIEW_KEY) || "auto";
    } catch {
      return "auto";
    }
  });

  function changeSitePreview(nextMode) {
    setSitePreview(nextMode);
    try {
      if (nextMode === "auto") sessionStorage.removeItem(SITE_PREVIEW_KEY);
      else sessionStorage.setItem(SITE_PREVIEW_KEY, nextMode);
    } catch {
      // Preview limitata alla pagina corrente se lo storage non e' disponibile.
    }
    window.dispatchEvent(new Event("dv-site-preview-change"));
  }

  const [files, setFiles] = useState([]);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [rootSel, setRootSel] = useState("leles");
  const [roots, setRoots] = useState(["leles"]);
  const [cfg, setCfg] = useState({
    file: "",
    request: "",
    saveImproved: true,
    iterations: 3,
    participants: [
      { id: 0, kind: "role", role: "Developer", model: "gemma4" },
    ],
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [runId, setRunId] = useState(null);
  const [status, setStatus] = useState("");
  const [runError, setRunError] = useState("");
  const [turns, setTurns] = useState([]);
  const [savedPath, setSavedPath] = useState("");
  const [saveNote, setSaveNote] = useState("");
  const [finalCode, setFinalCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState("improve");
  const [diffLeft, setDiffLeft] = useState("");
  const [diffRight, setDiffRight] = useState("");
  const [diffLeftName, setDiffLeftName] = useState("originale.txt");
  const [diffRightName, setDiffRightName] = useState("modificato.txt");
  const [diffRows, setDiffRows] = useState(null);
  const [diffOnly, setDiffOnly] = useState(false);
  const [diffCoarse, setDiffCoarse] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [diffCopied, setDiffCopied] = useState(false);
  const [gitProject, setGitProject] = useState("leles");
  const [gitBusy, setGitBusy] = useState(false);
  const [gitOutput, setGitOutput] = useState("");
  const [gitError, setGitError] = useState("");
  const [gitCopied, setGitCopied] = useState(false);
  const [diffRootSel, setDiffRootSel] = useState("leles");
  const [diffFileFilter, setDiffFileFilter] = useState("");
  // Tab Utenti: registro demo users.json (via gateway, admin only)
  const [users, setUsers] = useState([]);
  const [usersLoaded, setUsersLoaded] = useState(false);
  const [usersBusy, setUsersBusy] = useState(false);
  const [usersError, setUsersError] = useState("");
  const [userForm, setUserForm] = useState({ name: "", email: "", chat_id: "", note: "" });
  const [userChatIdEdits, setUserChatIdEdits] = useState({});
  const [logsService, setLogsService] = useState("leles");
  const [logsFile, setLogsFile] = useState("api");
  const [logsLines, setLogsLines] = useState("300");
  const [logsData, setLogsData] = useState(null);
  const [logsBusy, setLogsBusy] = useState(false);
  const [logsError, setLogsError] = useState("");
  const [logsCopied, setLogsCopied] = useState(false);
  const leftUploadRef = useRef(null);
  const rightUploadRef = useRef(null);

  const savedRef = useRef(false);
  const pollRef = useRef(null);
  // Snapshot di cio che e stato lanciato: se cambi file, root o checkbox
  // mentre il run gira, il salvataggio resta coerente con il run.
  const runFileRef = useRef("");
  const runRootRef = useRef("leles");
  const runSaveRef = useRef(true);

  const isRunning = ACTIVE_STATUSES.includes(status);

  // Carica la lista file quando c'e il token.
  useEffect(() => {
    if (!idToken) return;
    fetch(API + "/api/improve/files", {
      headers: { Authorization: "Bearer " + idToken },
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(r)))
      .then((d) => {
        setFiles(d.files || []);
        if (d.roots?.length) setRoots(d.roots);
        setFilesLoaded(true);
      })
      .catch(() => {
        setFiles([]);
        setFilesLoaded(true);
      });
  }, [idToken]);

  // Polling del run (si ferma da solo a run finito).
  useEffect(() => {
    if (!runId || !idToken) return;

    async function tick() {
      try {
        const r = await fetch(API + "/api/agent-arena/" + runId, {
          headers: { Authorization: "Bearer " + idToken },
        });
        if (r.status === 404) {
          // ARENA_RUNS vive in memoria: un riavvio del gateway lo azzera.
          setRunError(
            t("imp.runNotFound")
          );
          setStatus("ERROR");
          clearInterval(pollRef.current);
          return;
        }
        if (!r.ok) return;
        const d = await r.json();
        const st = String(d.status || "").toUpperCase();
        setTurns(d.turns || []);
        setRunError(d.error || "");
        setStatus(st);
        if (FINISHED_STATUSES.includes(st)) clearInterval(pollRef.current);
      } catch {
        /* transient */
      }
    }

    tick();
    pollRef.current = setInterval(tick, 2500);
    return () => clearInterval(pollRef.current);
  }, [runId, idToken]);

  // Run COMPLETED: prende il codice dall'ultimo bot che ne ha prodotto
  // uno e lo salva (se richiesto). Con ERROR/STOPPED non salva niente.
  useEffect(() => {
    if (!runId || status !== "COMPLETED" || savedRef.current) return;
    savedRef.current = true;

    const code = [...turns]
      .reverse()
      .filter((t) => t.agent !== "human")
      .map((t) => extractLastCode(turnText(t)))
      .find(Boolean);

    if (!code) {
      setSaveNote(
        t("imp.noCodeBlock")
      );
      return;
    }

    setFinalCode(code);

    if (!runSaveRef.current || !runFileRef.current) return;

    fetch(API + "/api/improve/save", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + idToken,
      },
      body: JSON.stringify({
        root: runRootRef.current,
        path: runFileRef.current,
        code,
      }),
    })
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || "HTTP " + r.status);
        return d;
      })
      .then((d) => setSavedPath(d.saved_path || ""))
      .catch((e) => setSaveNote(t("imp.saveFailed", { message: e.message })));
  }, [status, turns, runId, idToken]);

  function setField(name, value) {
    setCfg((c) => ({ ...c, [name]: value }));
  }

  function updateParticipant(idx, patch) {
    setCfg((c) => ({
      ...c,
      participants: c.participants.map((p, i) =>
        i === idx ? { ...p, ...patch } : p
      ),
    }));
  }

  function addBot() {
    setCfg((c) =>
      c.participants.length >= MAX_BOTS
        ? c
        : {
            ...c,
            participants: [
              ...c.participants,
              {
                id: Date.now(),
                kind: "role",
                role: "Reviewer",
                model: "mistral",
              },
            ],
          }
    );
  }

  function removeBot(idx) {
    setCfg((c) => ({
      ...c,
      participants: c.participants.filter((_, i) => i !== idx),
    }));
  }

  async function startRun() {
    setError("");
    setRunError("");
    setSavedPath("");
    setSaveNote("");
    setFinalCode("");
    setCopied(false);
    savedRef.current = false;

    if (!cfg.file) {
      setError(t("imp.chooseFile"));
      return;
    }
    if (!cfg.participants.length) {
      setError(t("imp.chooseBot"));
      return;
    }

    setBusy(true);
    try {
      const fr = await fetch(
        API +
          "/api/improve/file?root=" +
          encodeURIComponent(rootSel) +
          "&path=" +
          encodeURIComponent(cfg.file),
        { headers: { Authorization: "Bearer " + idToken } }
      );
      if (!fr.ok) {
        const d = await fr.json().catch(() => ({}));
        throw new Error(d.detail || t("imp.cantReadFile"));
      }
      const fd = await fr.json();

      const participants = cfg.participants.map((p) =>
        p.kind === "sl"
          ? { agent: "super_leles", model: p.model }
          : { agent: "qe", role: p.role, model: p.model }
      );
      const body = {
        participants,
        topic: buildTopic(cfg.file, fd.content, cfg.request, rootSel),
        max_turns: cfg.iterations,
        world_source: "free",
        improve: true,
      };

      const r = await fetch(API + "/api/agent-arena/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + idToken,
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        const detail =
          typeof d.detail === "string"
            ? d.detail
            : d.detail
            ? JSON.stringify(d.detail)
            : "";
        throw new Error(detail || t("imp.startFailed", { status: r.status }));
      }
      const d = await r.json();

      runFileRef.current = cfg.file;
      runRootRef.current = rootSel;
      runSaveRef.current = cfg.saveImproved;

      setTurns([]);
      setStatus("STARTING");
      setRunId(d.run_id);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  async function stopRun() {
    if (!runId) return;
    try {
      await fetch(API + "/api/agent-arena/" + runId + "/stop", {
        method: "POST",
        headers: { Authorization: "Bearer " + idToken },
      });
    } catch {
      /* ignore */
    }
  }

  async function copyFinalCode() {
    try {
      await navigator.clipboard.writeText(finalCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* ignore */
    }
  }


  async function loadDiffFile(side, file) {
    if (!file) return;
    try {
      const content = await file.text();
      if (side === "left") {
        setDiffLeft(content);
        setDiffLeftName(file.name || "originale.txt");
      } else {
        setDiffRight(content);
        setDiffRightName(file.name || "modificato.txt");
      }
      setDiffRows(null);
      setDiffError("");
    } catch {
      setDiffError(t("imp.cantReadSelected"));
    }
  }

  // Carica un file esistente dal Mac (stesso elenco/file API del tab Improve).
  async function loadDiffFromServer(side, path) {
    if (!path) return;
    try {
      const r = await fetch(
        API +
          "/api/improve/file?root=" +
          encodeURIComponent(diffRootSel) +
          "&path=" +
          encodeURIComponent(path) +
          "&purpose=diff",
        { headers: { Authorization: "Bearer " + idToken } }
      );
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.detail || t("imp.cantReadFile"));
      }
      const d = await r.json();
      if (side === "left") {
        setDiffLeft(d.content || "");
        setDiffLeftName(path);
      } else {
        setDiffRight(d.content || "");
        setDiffRightName(path);
      }
      setDiffRows(null);
      setDiffError("");
    } catch (e) {
      setDiffError(e.message || String(e));
    }
  }

  function runDiff() {
    setDiffError("");
    setDiffOnly(false);
    if (!diffLeft && !diffRight) {
      setDiffError(t("imp.diffNeedContent"));
      return;
    }
    const result = calculateLineDiff(diffLeft, diffRight);
    setDiffRows(result.rows);
    setDiffCoarse(result.coarse);
  }

  function diffAsText() {
    if (!diffRows) return "";
    const rows = diffOnly ? diffRows.filter((row) => row.type !== "same") : diffRows;
    return rows.map((row) => {
      if (row.type === "same") return "  " + (row.left ?? "");
      if (row.type === "remove") return "- " + (row.left ?? "");
      return "+ " + (row.right ?? "");
    }).join("\n");
  }

  async function copyDiff() {
    try {
      await navigator.clipboard.writeText(diffAsText());
      setDiffCopied(true);
      setTimeout(() => setDiffCopied(false), 2000);
    } catch {
      setDiffError(t("imp.copyFailedClipboard"));
    }
  }

  async function runGit(command, confirmText) {
    if (confirmText && !window.confirm(confirmText)) return;
    setGitBusy(true);
    setGitError("");
    setGitCopied(false);
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 120000);
    try {
      const r = await fetch(API + "/api/admin/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + idToken,
        },
        signal: controller.signal,
        body: JSON.stringify({
          prompt: command,
          language: "en",
          chat_id: ADMIN_CHAT_ID,
        }),
      });
      clearTimeout(tid);
      if (r.status === 401 || r.status === 403) {
        setGitError(t("imp.gitUnauthorized", { status: r.status }));
        return;
      }
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      setGitOutput(d.answer || t("imp.noAnswer"));
    } catch (e) {
      clearTimeout(tid);
      setGitError(e.name === "AbortError" ? t("imp.gitTimeout") : (e.message || String(e)));
    } finally {
      setGitBusy(false);
    }
  }

  async function copyGitOutput() {
    try {
      await navigator.clipboard.writeText(gitOutput);
      setGitCopied(true);
      setTimeout(() => setGitCopied(false), 2000);
    } catch {
      setGitError(t("imp.copyFailed"));
    }
  }

  // Solo i file della root scelta; nasconde i .improved.* gia generati
  // (non sono sorgenti da migliorare).
  const visibleFiles = files
    .filter((f) => (f.root || "leles") === rootSel)
    .filter((f) => !f.path.includes(".improved."))
    .filter(
      (f) =>
        !fileFilter ||
        f.path.toLowerCase().includes(fileFilter.toLowerCase())
    );

  // File per il selettore del tab Diff (root separata da quella del tab Improve).
  const visibleDiffFiles = files
    .filter((f) => (f.root || "leles") === diffRootSel)
    .filter((f) => !f.path.includes(".improved."))
    .filter(
      (f) =>
        !diffFileFilter ||
        f.path.toLowerCase().includes(diffFileFilter.toLowerCase())
    );


  async function loadLogs() {
    setLogsBusy(true);
    setLogsError("");
    try {
      const params = new URLSearchParams({ service: logsService, log: logsFile, lines: logsLines });
      const r = await fetch(API + "/api/improve/logs?" + params.toString(), {
        headers: { Authorization: "Bearer " + idToken },
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : "HTTP " + r.status);
      setLogsData(d);
    } catch (e) {
      setLogsError(e.message || String(e));
      setLogsData(null);
    } finally {
      setLogsBusy(false);
    }
  }

  async function copyLogs() {
    if (!logsData?.content) return;
    try {
      await navigator.clipboard.writeText(logsData.content);
      setLogsCopied(true);
      setTimeout(() => setLogsCopied(false), 1800);
    } catch {
      setLogsError("Copia negli appunti non riuscita.");
    }
  }

  async function loadUsers() {
    setUsersBusy(true);
    setUsersError("");
    try {
      const r = await fetch(API + "/api/users", {
        headers: { Authorization: "Bearer " + idToken },
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      const loadedUsers = d.users || [];
      setUsers(loadedUsers);
      setUserChatIdEdits(Object.fromEntries(loadedUsers.map((item) => [item.id, String(item.chat_id ?? "")])));
      setUsersLoaded(true);
    } catch (e) {
      setUsersError(e.message || String(e));
    } finally {
      setUsersBusy(false);
    }
  }

  async function addUser() {
    if (!/^[1-9]\d*$/.test(userForm.chat_id.trim())) {
      setUsersError("Inserisci un chat_id numerico positivo e univoco.");
      return;
    }
    setUsersBusy(true);
    setUsersError("");
    try {
      const r = await fetch(API + "/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
        body: JSON.stringify({
          name: userForm.name.trim(),
          email: userForm.email.trim(),
          chat_id: parseInt(userForm.chat_id, 10),
          note: userForm.note.trim(),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : "HTTP " + r.status);
      setUserForm({ name: "", email: "", chat_id: "", note: "" });
      await loadUsers();
    } catch (e) {
      setUsersError(e.message || String(e));
    } finally {
      setUsersBusy(false);
    }
  }

  async function updateUserChatId(u) {
    const raw = String(userChatIdEdits[u.id] ?? "").trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      setUsersError("chat_id deve essere un numero intero positivo.");
      return;
    }
    setUsersBusy(true);
    setUsersError("");
    try {
      const r = await fetch(API + "/api/users/" + u.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
        body: JSON.stringify({ chat_id: parseInt(raw, 10) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : "HTTP " + r.status);
      await loadUsers();
    } catch (e) {
      setUsersError(e.message || String(e));
    } finally {
      setUsersBusy(false);
    }
  }

  async function toggleUser(u) {
    setUsersBusy(true);
    setUsersError("");
    try {
      const r = await fetch(API + "/api/users/" + u.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
        body: JSON.stringify({ active: !u.active }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await loadUsers();
    } catch (e) {
      setUsersError(e.message || String(e));
    } finally {
      setUsersBusy(false);
    }
  }

  async function toggleSuper(u) {
    setUsersBusy(true);
    setUsersError("");
    try {
      const r = await fetch(API + "/api/users/" + u.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
        body: JSON.stringify({ super: !u.super }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await loadUsers();
    } catch (e) {
      setUsersError(e.message || String(e));
    } finally {
      setUsersBusy(false);
    }
  }

  async function removeUser(u) {
    if (!window.confirm("Eliminare " + u.name + "?")) return;
    setUsersBusy(true);
    setUsersError("");
    try {
      const r = await fetch(API + "/api/users/" + u.id, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + idToken },
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await loadUsers();
    } catch (e) {
      setUsersError(e.message || String(e));
    } finally {
      setUsersBusy(false);
    }
  }

  // Carica gli utenti quando si apre il tab Utenti.
  useEffect(() => {
    if (mode === "users" && idToken && !usersLoaded && !usersBusy) loadUsers();
  }, [mode, idToken]);

  // Aggiorna i log quando cambia servizio/file o si apre il tab. DAG esclusi.
  useEffect(() => {
    if (mode === "logs" && idToken) loadLogs();
  }, [mode, idToken, logsService, logsFile, logsLines]);

  if (!idToken) {
    return (
      <div className="imp-page imp-login-page">
        <style>{`
          .imp-page { position: relative; isolation: isolate; box-sizing: border-box; max-width: 1200px; margin: 0 auto; padding: 24px; color: #e5e7eb; min-height: 100vh; background: transparent; }
          .imp-page::before { content: ""; position: fixed; inset: 0; z-index: -1; background-image: linear-gradient(rgba(3,8,16,.48), rgba(3,8,16,.66)), url("${improveBackground}"); background-size: cover; background-position: center; background-repeat: no-repeat; }
          .imp-login-page { display: flex; flex-direction: column; align-items: flex-start; justify-content: center; }
          .imp-login-page h1, .imp-login-page p, .imp-login-page > div { background: rgba(8,15,25,.48); border: 1px solid rgba(255,255,255,.13); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); border-radius: 12px; padding: 14px 18px; }
          .imp-login-page h1 { margin: 0; border-radius: 12px 12px 0 0; }
          .imp-login-page p { margin: 0; border-radius: 0; border-top: 0; }
          .imp-login-page > div { border-radius: 0 0 12px 12px; border-top: 0; }
        `}</style>
        <h1>Improve</h1>
        <p>{t("imp.loginHint")}</p>
        <div ref={buttonRef} />
      </div>
    );
  }

  return (
    <div className="imp-page">
      <div className="imp-head">
        <h1>Improve</h1>
        <div className="imp-session">
          <span className="imp-session-email">{email}</span>
          <button type="button" onClick={logout} className="imp-session-logout">{t("imp.logout")}</button>
        </div>
      </div>

      <div className="imp-mode-tabs" role="tablist" aria-label={t("imp.modeAria")}>
        <button
          className={"imp-btn " + (mode === "improve" ? "imp-tab-active" : "")}
          onClick={() => setMode("improve")}
          role="tab"
          aria-selected={mode === "improve"}
        >
          Improve
        </button>
        <button
          className={"imp-btn " + (mode === "diff" ? "imp-tab-active" : "")}
          onClick={() => setMode("diff")}
          role="tab"
          aria-selected={mode === "diff"}
        >
          Diff file
        </button>
        <button
          className={"imp-btn " + (mode === "users" ? "imp-tab-active" : "")}
          onClick={() => setMode("users")}
          role="tab"
          aria-selected={mode === "users"}
        >
          Utenti demo
        </button>
        <button
          className={"imp-btn " + (mode === "logs" ? "imp-tab-active" : "")}
          onClick={() => setMode("logs")}
          role="tab"
          aria-selected={mode === "logs"}
        >
          Logs
        </button>
        <button
          className={"imp-btn " + (mode === "transfer" ? "imp-tab-active" : "")}
          onClick={() => setMode("transfer")}
          role="tab"
          aria-selected={mode === "transfer"}
        >
          File
        </button>
      </div>

      {mode === "git" ? (
        <div className="imp-diff-workspace">
          <div className="imp-diff-intro">
            <h2>Git admin</h2>
            <p>{t("imp.gitIntro")}</p>
          </div>

          <div className="imp-git-projects">
            {GIT_PROJECTS.map((p) => (
              <button
                key={p.key}
                className={"imp-btn " + (gitProject === p.key ? "imp-tab-active" : "")}
                onClick={() => setGitProject(p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="imp-diff-actions">
            <button className="imp-btn" disabled={gitBusy} onClick={() => runGit("status " + gitProject)}>Status</button>
            <button className="imp-btn" disabled={gitBusy} onClick={() => runGit("diff " + gitProject)}>{t("imp.gitDiffLocal")}</button>
            <button className="imp-btn" disabled={gitBusy} onClick={() => runGit("commit " + gitProject)}>{t("imp.gitLastCommit")}</button>
            <button className="imp-btn" disabled={gitBusy} onClick={() => runGit("pull report " + gitProject)}>Pull</button>
            <button
              className="imp-btn imp-danger"
              disabled={gitBusy}
              onClick={() => runGit("pull force " + gitProject, t("imp.pullForceConfirm", { project: gitProject }))}
            >
              Pull force
            </button>
            <button
              className="imp-btn imp-primary"
              disabled={gitBusy}
              onClick={() => runGit("pull rebase " + gitProject, t("imp.pullRebaseConfirm", { project: gitProject }))}
            >
              Pull rebase
            </button>
          </div>

          {gitError && <div className="imp-error">! {gitError}</div>}
          {gitBusy && <p className="imp-empty">{t("imp.gitBusy")}</p>}

          {gitOutput && (
            <section className="imp-col">
              <div className="imp-diff-result-head">
                <h3>{t("imp.result")}</h3>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="imp-btn" onClick={copyGitOutput}>{gitCopied ? t("imp.copiedF") : t("imp.copy")}</button>
                  <button className="imp-btn" onClick={() => downloadTextFile("git_" + gitProject.replace(/\s+/g, "_") + ".txt", gitOutput)}>{t("imp.download")}</button>
                  <button className="imp-btn" onClick={() => setGitOutput("")}>{t("imp.close")}</button>
                </div>
              </div>
              <pre className="imp-msg imp-git-out">{gitOutput}</pre>
            </section>
          )}
        </div>
      ) : mode === "transfer" ? (
        <FileTransfer api={API} idToken={idToken} roots={roots} rootLabels={ROOT_LABELS} />
      ) : mode === "diff" ? (
        <div className="imp-diff-workspace">
          <div className="imp-diff-intro">
            <h2>{t("imp.diffTitle")}</h2>
            <p>{t("imp.diffIntro")}</p>
          </div>

          <div className="imp-diff-projectpick">
            <div className="imp-roots">
              {roots.map((r) => (
                <button
                  key={r}
                  className={"imp-btn " + (diffRootSel === r ? "imp-tab-active" : "")}
                  onClick={() => setDiffRootSel(r)}
                >
                  {ROOT_LABELS[r] || r}
                </button>
              ))}
            </div>
            <input
              className="imp-input"
              placeholder={t("imp.filterFilesPh")}
              value={diffFileFilter}
              onChange={(e) => setDiffFileFilter(e.target.value)}
            />
            <p className="imp-hint">
              {t("imp.diffPickHint")}
            </p>
          </div>
          <div className="imp-diff-inputs">
            <section className="imp-col">
              <div className="imp-diff-title">
                <label className="imp-label">{t("imp.colA")}</label>
                <select
                  className="imp-select imp-diff-pick"
                  value=""
                  onChange={(e) => { loadDiffFromServer("left", e.target.value); e.target.value = ""; }}
                  aria-label={t("imp.pickAriaA")}
                >
                  <option value="">{t("imp.fromProject")}</option>
                  {visibleDiffFiles.map((f) => (
                    <option key={f.path} value={f.path} disabled={f.size > MAX_DIFF_BYTES}>
                      {f.path}{f.size > MAX_DIFF_BYTES ? t("imp.tooBig") : ""}
                    </option>
                  ))}
                </select>
                <button className="imp-btn" onClick={() => leftUploadRef.current?.click()}>{t("imp.upload")}</button>
                <input
                  ref={leftUploadRef}
                  className="imp-file-input"
                  type="file"
                  onChange={(e) => loadDiffFile("left", e.target.files?.[0])}
                />
              </div>
              <p className="imp-diff-filename">{diffLeftName}</p>
              <textarea
                className="imp-input imp-diff-editor"
                aria-label="Contenuto del file originale"
                placeholder={t("imp.pasteLeftPh")}
                value={diffLeft}
                onChange={(e) => { setDiffLeft(e.target.value); setDiffRows(null); }}
                spellCheck={false}
              />
            </section>
            <section className="imp-col">
              <div className="imp-diff-title">
                <label className="imp-label">{t("imp.colB")}</label>
                <select
                  className="imp-select imp-diff-pick"
                  value=""
                  onChange={(e) => { loadDiffFromServer("right", e.target.value); e.target.value = ""; }}
                  aria-label={t("imp.pickAriaB")}
                >
                  <option value="">{t("imp.fromProject")}</option>
                  {visibleDiffFiles.map((f) => (
                    <option key={f.path} value={f.path} disabled={f.size > MAX_DIFF_BYTES}>
                      {f.path}{f.size > MAX_DIFF_BYTES ? t("imp.tooBig") : ""}
                    </option>
                  ))}
                </select>
                <button className="imp-btn" onClick={() => rightUploadRef.current?.click()}>{t("imp.upload")}</button>
                <input
                  ref={rightUploadRef}
                  className="imp-file-input"
                  type="file"
                  onChange={(e) => loadDiffFile("right", e.target.files?.[0])}
                />
              </div>
              <p className="imp-diff-filename">{diffRightName}</p>
              <textarea
                className="imp-input imp-diff-editor"
                aria-label="Contenuto del file modificato"
                placeholder={t("imp.pasteRightPh")}
                value={diffRight}
                onChange={(e) => { setDiffRight(e.target.value); setDiffRows(null); }}
                spellCheck={false}
              />
            </section>
          </div>
          <div className="imp-diff-actions">
            <button className="imp-btn imp-primary" onClick={runDiff}>{t("imp.compare")}</button>
            <button className="imp-btn" onClick={() => {
              setDiffLeft(""); setDiffRight(""); setDiffRows(null); setDiffOnly(false); setDiffError("");
              setDiffLeftName("originale.txt"); setDiffRightName("modificato.txt");
              if (leftUploadRef.current) leftUploadRef.current.value = "";
              if (rightUploadRef.current) rightUploadRef.current.value = "";
            }}>{t("imp.clear")}</button>
            {diffRows && (
              <>
                <button
                  className={"imp-btn " + (diffOnly ? "imp-tab-active" : "")}
                  onClick={() => setDiffOnly((current) => !current)}
                  aria-pressed={diffOnly}
                >
                  {diffOnly ? t("imp.showAll") : "Diff only"}
                </button>
                <button className="imp-btn" onClick={copyDiff}>{diffCopied ? t("imp.copiedF") : diffOnly ? t("imp.copyDiffOnly") : t("imp.copyDiff")}</button>
                <button className="imp-btn" onClick={() => downloadTextFile("diff.txt", diffAsText())}>{diffOnly ? t("imp.downloadDiffOnly") : t("imp.downloadDiff")}</button>
                <button className="imp-btn" onClick={() => downloadTextFile(diffRightName || "modificato.txt", diffRight)}>{t("imp.downloadB")}</button>
              </>
            )}
          </div>
          {diffError && <div className="imp-error">! {diffError}</div>}
          {diffRows && (
            <section className="imp-col imp-diff-result">
              <div className="imp-diff-result-head">
                <h3>{t("imp.result")}</h3>
                <div className="imp-diff-legend">
                  <span className="imp-diff-add-label">{t("imp.added")}</span>
                  <span className="imp-diff-remove-label">{t("imp.removed")}</span>
                  <span className="imp-diff-same-label">{t("imp.unchanged")}</span>
                </div>
              </div>
              {diffCoarse && <p className="imp-note">{t("imp.diffCoarseNote")}</p>}
              {diffOnly && !diffRows.some((row) => row.type !== "same") ? (
                <p className="imp-empty">{t("imp.noDiff")}</p>
              ) : (
              <div className="imp-diff-lines">
                {(diffOnly ? diffRows.filter((row) => row.type !== "same") : diffRows).map((row, i) => (
                  <div key={i} className={"imp-diff-line imp-diff-" + row.type}>
                    <span className="imp-diff-mark">{row.type === "add" ? "+" : row.type === "remove" ? "−" : " "}</span>
                    <span className="imp-diff-line-number">{row.leftLine ?? ""}</span>
                    <span className="imp-diff-line-number">{row.rightLine ?? ""}</span>
                    <pre>{row.type === "add" ? row.right : row.left}</pre>
                  </div>
                ))}
              </div>
              )}
            </section>
          )}
        </div>
      ) : mode === "logs" ? (
        <div className="imp-diff-workspace">
          <div className="imp-diff-intro">
            <h2>Logs</h2>
            <p>Log applicativi e dei processi gestiti da Process Agent. Solo lettura; i log Airflow/DAG restano in DAG Admin. Le credenziali riconosciute vengono oscurate prima della visualizzazione.</p>
          </div>
          <section className="imp-col">
            <div className="imp-actions" style={{ flexWrap: "wrap", alignItems: "center" }}>
              <label className="imp-label" htmlFor="imp-log-service">Servizio</label>
              <select id="imp-log-service" className="imp-select" value={logsService}
                onChange={(e) => {
                  const next = LOG_SERVICES.find((s) => s.key === e.target.value);
                  setLogsService(e.target.value);
                  setLogsFile(next?.files?.[0]?.key || "");
                }}>
                {LOG_SERVICES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
              <label className="imp-label" htmlFor="imp-log-file">File</label>
              <select id="imp-log-file" className="imp-select" value={logsFile} onChange={(e) => setLogsFile(e.target.value)}>
                {(LOG_SERVICES.find((s) => s.key === logsService)?.files || []).map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
              </select>
              <label className="imp-label" htmlFor="imp-log-lines">Righe</label>
              <select id="imp-log-lines" className="imp-select" value={logsLines} onChange={(e) => setLogsLines(e.target.value)}>
                <option value="100">100</option><option value="300">300</option>
                <option value="600">600</option><option value="1000">1000</option>
              </select>
              <button className="imp-btn imp-primary" disabled={logsBusy} onClick={loadLogs}>{logsBusy ? "Caricamento…" : "Aggiorna"}</button>
              <button className="imp-btn" disabled={!logsData?.content} onClick={copyLogs}>{logsCopied ? "Copiato" : "Copia log"}</button>
            </div>
            {logsError && <div className="imp-error">! {logsError}</div>}
            {logsData && <>
              <div className="imp-diff-result-head">
                <strong>{logsData.label}</strong>
                <span className="imp-dim">{logsData.exists ? logsData.lines + " righe" : "File non presente"} · {logsData.filename}</span>
              </div>
              {logsData.truncated && <p className="imp-note">Visualizzata la coda del file (limite 512 KB / numero righe selezionato).</p>}
              <pre className="imp-msg" style={{ maxHeight: "65vh", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}>{logsData.content}</pre>
            </>}
          </section>
        </div>
      ) : mode === "users" ? (
        <div className="imp-diff-workspace">
          <div className="imp-diff-intro">
            <h2>Utenti demo</h2>
            <p>Registro users.json sul Mac: utenti Google autorizzati fuori dagli admin (che restano in env). Editabile da qui, a distanza.</p>
          </div>

          <section className="imp-col">
            <label className="imp-label">Nuovo utente demo</label>
            <input className="imp-input" placeholder="Nome" value={userForm.name} onChange={(e) => setUserForm((f) => ({ ...f, name: e.target.value }))} />
            <input className="imp-input" placeholder="email@gmail.com" value={userForm.email} onChange={(e) => setUserForm((f) => ({ ...f, email: e.target.value }))} />
            <input className="imp-input" type="number" min="1" step="1" placeholder="chat_id Telegram (obbligatorio)" value={userForm.chat_id} onChange={(e) => setUserForm((f) => ({ ...f, chat_id: e.target.value }))} />
            <input className="imp-input" placeholder="Nota (opzionale)" value={userForm.note} onChange={(e) => setUserForm((f) => ({ ...f, note: e.target.value }))} />
            <div className="imp-actions">
              <button className="imp-btn imp-primary" disabled={usersBusy || !userForm.name.trim() || !userForm.email.trim() || !/^[1-9]\d*$/.test(userForm.chat_id.trim())} onClick={addUser}>Aggiungi</button>
            </div>
          </section>

          {usersError && <div className="imp-error">! {usersError}</div>}
          {usersBusy && <p className="imp-empty">Attendi…</p>}
          {usersLoaded && !users.length && <p className="imp-empty">Nessun utente demo in users.json.</p>}

          {users.length > 0 && (
            <section className="imp-col">
              {users.map((u) => (
                <div key={u.id} className="imp-user-row">
                  <div className="imp-user-info">
                    <b>{u.name}</b> <span className="imp-dim">{u.email}</span>
                    {u.note && <span className="imp-dim"> · {u.note}</span>}
                  </div>
                  <div className="imp-user-actions">
                    <label className="imp-check" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      chat_id
                      <input
                        className="imp-input"
                        type="number"
                        min="1"
                        step="1"
                        value={userChatIdEdits[u.id] ?? ""}
                        disabled={usersBusy}
                        onChange={(e) => setUserChatIdEdits((prev) => ({ ...prev, [u.id]: e.target.value }))}
                        style={{ width: 140, padding: "6px 8px" }}
                      />
                    </label>
                    <button
                      className="imp-btn"
                      disabled={usersBusy || !/^[1-9]\d*$/.test(String(userChatIdEdits[u.id] ?? "").trim()) || String(userChatIdEdits[u.id] ?? "") === String(u.chat_id ?? "")}
                      onClick={() => updateUserChatId(u)}
                    >
                      Salva ID
                    </button>
                    <label className="imp-check">
                      <input type="checkbox" checked={!!u.active} disabled={usersBusy} onChange={() => toggleUser(u)} />
                      attivo
                    </label>
                    <label className="imp-check">
                      <input type="checkbox" checked={!!u.super} disabled={usersBusy} onChange={() => toggleSuper(u)} />
                      super
                    </label>
                    <button className="imp-btn imp-danger" disabled={usersBusy} onClick={() => removeUser(u)}>Elimina</button>
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>
      ) : (
      <div className="imp-cols">
        {/* ---------- CONFIG ---------- */}
        <div className="imp-col">
          <label className="imp-label">{t("imp.fileLabel")}</label>

          <div className="imp-roots">
            {roots.map((r) => (
              <button
                key={r}
                className={"imp-btn " + (rootSel === r ? "imp-tab-active" : "")}
                onClick={() => {
                  setRootSel(r);
                  setField("file", "");
                }}
              >
                {ROOT_LABELS[r] || r}
              </button>
            ))}
          </div>

          <input
            className="imp-input"
            placeholder={t("imp.filterPh")}
            value={fileFilter}
            onChange={(e) => setFileFilter(e.target.value)}
          />
          {!filesLoaded && (
            <p className="imp-empty">{t("imp.loadingFiles")}</p>
          )}
          {filesLoaded && !files.length && (
            <p className="imp-error">
              {t("imp.noFiles")}
            </p>
          )}
          {filesLoaded && files.length > 0 && !visibleFiles.length && (
            <p className="imp-empty">{t("imp.noFilesFiltered")}</p>
          )}
          <select
            className="imp-select"
            value={cfg.file}
            onChange={(e) => setField("file", e.target.value)}
            size={8}
          >
            {!cfg.file && <option value="">{t("imp.chooseFilePh")}</option>}
            {visibleFiles.map((f) => (
              <option
                key={f.root + ":" + f.path}
                value={f.path}
                disabled={f.size > MAX_FILE_BYTES}
              >
                {f.path} ({Math.round(f.size / 1024)} KB)
                {f.size > MAX_FILE_BYTES ? t("imp.tooBigDash") : ""}
              </option>
            ))}
          </select>
          {cfg.file && (
            <p className="imp-file-chosen">
              {t("imp.fileChosen")} <code>{cfg.file}</code>
            </p>
          )}

          <label className="imp-label">{t("imp.requestLabel")}</label>
          <textarea
            className="imp-input"
            rows={3}
            placeholder={t("imp.requestPh")}
            value={cfg.request}
            onChange={(e) => setField("request", e.target.value)}
          />

          <label className="imp-label">
            {t("imp.botLabel", { max: MAX_BOTS })}
          </label>
          <p className="imp-hint">
            {t("imp.lastBotHint")}
          </p>
          {cfg.participants.map((p, idx) => (
            <div key={p.id} className="imp-bot-row">
              <select
                className="imp-select"
                value={p.kind === "sl" ? "__sl__" : p.role}
                onChange={(e) =>
                  e.target.value === "__sl__"
                    ? updateParticipant(idx, {
                        kind: "sl",
                        model: "gemma4",
                      })
                    : updateParticipant(idx, {
                        kind: "role",
                        role: e.target.value,
                        model: ROLE_MODELS.includes(p.model)
                          ? p.model
                          : "gemma4",
                      })
                }
              >
                {QE_ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
                <option value="__sl__">Super-Leles</option>
              </select>
              <select
                className="imp-select"
                value={p.model}
                onChange={(e) => updateParticipant(idx, { model: e.target.value })}
              >
                {(p.kind === "sl" ? SL_MODELS : ROLE_MODELS).map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
              <button className="imp-btn imp-x" onClick={() => removeBot(idx)}>
                X
              </button>
            </div>
          ))}
          {cfg.participants.length < MAX_BOTS && (
            <button className="imp-btn" onClick={addBot}>
              {t("imp.addBot")}
            </button>
          )}

          <label className="imp-label">{t("imp.iterations", { max: MAX_ITERATIONS })}</label>
          <select
            className="imp-select"
            value={cfg.iterations}
            onChange={(e) => setField("iterations", parseInt(e.target.value, 10))}
          >
            {[1, 2, 3].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>

          <label className="imp-check">
            <input
              type="checkbox"
              checked={cfg.saveImproved}
              onChange={(e) => setField("saveImproved", e.target.checked)}
            />
            {t("imp.saveA")} <code>{"{file}.improved.<ext>"}</code> {t("imp.saveB")}
          </label>

          <div className="imp-actions">
            <button
              className="imp-btn imp-primary"
              disabled={busy || isRunning}
              onClick={startRun}
            >
              {busy ? "..." : t("imp.start")}
            </button>
            {isRunning && (
              <button className="imp-btn imp-danger" onClick={stopRun}>
                Stop
              </button>
            )}
          </div>

          {error && <div className="imp-error">! {error}</div>}
          {runId && (
            <div className="imp-runinfo">
              Run: <code>{String(runId).slice(0, 8)}</code> · {t("imp.statusLabel")}{" "}
              <b>{status || "..."}</b>
              {runError && <div className="imp-error">! {runError}</div>}
              {savedPath && (
                <div className="imp-saved">
                  {t("imp.saved")} <code>{savedPath}</code>
                </div>
              )}
              {saveNote && <div className="imp-note">{saveNote}</div>}
              {finalCode && (
                <button className="imp-btn imp-copy" onClick={copyFinalCode}>
                  {copied ? t("imp.copiedM") : t("imp.copyFinal")}
                </button>
              )}
            </div>
          )}
        </div>

        {/* ---------- TRANSCRIPT ---------- */}
        <div className="imp-col imp-transcript">
          <h2>{t("imp.discussion")}</h2>
          {!turns.length && (
            <p className="imp-empty">
              {isRunning
                ? t("imp.waitingFirst")
                : t("imp.noRun")}
            </p>
          )}
          {turns.map((msg, i) => (
            <div key={msg.id ?? i} className="imp-turn">
              <div className="imp-turn-head">
                <b>
                  {msg.agent === "super_leles"
                    ? "Super-Leles"
                    : msg.agent === "human"
                    ? t("imp.you")
                    : msg.role || msg.agent}
                </b>
                {msg.model && <span className="imp-dim"> · {msg.model}</span>}
                {msg.turn && <span className="imp-dim"> · {t("imp.round")} {msg.turn}</span>}
              </div>
              <pre className="imp-msg">{turnText(msg) || t("imp.emptyMsg")}</pre>
            </div>
          ))}
        </div>
      </div>

      )}
      {isLayoutAdmin && (
        <section className="imp-site-preview imp-site-preview-bottom" aria-label="Site layout preview">
          <div>
            <strong>Site layout preview</strong>
            <span> · Solo anteprima admin su questo dispositivo</span>
          </div>
          <div className="imp-site-preview-options" role="group" aria-label="Modalita layout sito">
            {[
              ["auto", "Auto"],
              ["mobile", "Mobile"],
              ["desktop", "Desktop ↔"],
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={"imp-btn " + (sitePreview === value ? "imp-tab-active" : "")}
                aria-pressed={sitePreview === value}
                onClick={() => changeSitePreview(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {sitePreview === "desktop" && (
            <small>Ruota il telefono in orizzontale per controllare il layout desktop.</small>
          )}
        </section>
      )}
      <style>{`
        .imp-page { position: relative; isolation: isolate; box-sizing: border-box; max-width: 1200px; margin: 0 auto; padding: 24px; color: #e5e7eb; min-height: 100vh; background: transparent; }
        .imp-page::before { content: ""; position: fixed; inset: 0; z-index: -1; background-image: linear-gradient(rgba(3,8,16,.48), rgba(3,8,16,.66)), url("${improveBackground}"); background-size: cover; background-position: center; background-repeat: no-repeat; }
        .imp-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; }
        .imp-site-preview { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin: 0 0 18px; padding: 12px 14px; border: 1px solid rgba(63,208,201,.28); border-radius: 10px; background: rgba(63,208,201,.06); font-size: 13px; }
        .imp-site-preview > div:first-child span, .imp-site-preview small { color: #9ca3af; }
        .imp-site-preview-options { display: flex; gap: 6px; flex-wrap: wrap; }
        .imp-site-preview small { flex-basis: 100%; }
        .imp-site-preview-bottom { justify-content: flex-end; gap: 6px 10px; margin: 18px 0 0; padding: 6px 0 0; border: 0; border-top: 1px solid rgba(156,163,175,.18); border-radius: 0; background: transparent; font-size: 10px; opacity: .78; }
        .imp-site-preview-bottom .imp-site-preview-options { gap: 4px; }
        .imp-site-preview-bottom .imp-btn { padding: 4px 7px; font-size: 10px; line-height: 1.2; }
        .imp-site-preview-bottom small { font-size: 10px; }
        .imp-mode-tabs { display: flex; justify-content: flex-start; align-items: flex-start; flex-wrap: wrap; gap: 6px; width: 100%; max-width: 100%; margin: 0 0 18px; }
        @media (max-width: 600px) {
          .imp-page { padding-left: 12px; padding-right: 12px; }
          .imp-head { flex-wrap: nowrap; gap: 8px; align-items: center; }
          .imp-head > h1 { font-size: 18px; white-space: nowrap; flex: none; }
          .imp-session { gap: 6px; padding: 3px 3px 3px 10px; font-size: 11px; min-width: 0; flex: 0 1 auto; max-width: 60%; }
          .imp-session-logout { padding: 3px 8px; font-size: 10px; }
          .imp-mode-tabs { justify-content: flex-start; gap: 5px; }
          .imp-mode-tabs .imp-btn { padding: 5px 8px; font-size: 11px; line-height: 1.25; white-space: nowrap; }
          .imp-roots { flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden; -webkit-overflow-scrolling: touch; scrollbar-width: none; gap: 5px; }
          .imp-roots::-webkit-scrollbar { display: none; }
          .imp-roots .imp-btn { flex: 0 0 auto; padding: 5px 8px; font-size: 11px; line-height: 1.25; white-space: nowrap; }
        }
        .imp-roots { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
        .imp-tab-active { border-color: #10b981; background: rgba(16,185,129,.16); color: #6ee7b7; }
        .imp-diff-workspace { display: flex; flex-direction: column; gap: 16px; }
        .imp-diff-intro h2 { margin: 0 0 6px; font-size: 20px; }
        .imp-diff-intro p { margin: 0; color: #9ca3af; font-size: 13px; line-height: 1.5; }
        .imp-diff-inputs { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
        @media (max-width: 800px) { .imp-diff-inputs { grid-template-columns: 1fr; } }
        .imp-diff-title { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
        .imp-diff-projectpick { display: flex; flex-direction: column; gap: 6px; }
        .imp-diff-projectpick .imp-input { margin-bottom: 0; }
        .imp-diff-pick { max-width: 200px; margin-bottom: 0; font-size: 12px; padding: 6px 8px; }
        .imp-diff-title .imp-label { margin-top: 0; }
        .imp-file-input { display: none; }
        .imp-diff-filename { margin: 0 0 8px; color: #6ee7b7; font-size: 12px; overflow-wrap: anywhere; }
        .imp-diff-editor { min-height: 260px; resize: vertical; font-family: ui-monospace, monospace; line-height: 1.5; white-space: pre; tab-size: 2; }
        .imp-diff-actions { display: flex; flex-wrap: wrap; gap: 8px; }
        .imp-diff-result { min-width: 0; }
        .imp-diff-result-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
        .imp-diff-result-head h3 { margin: 0; }
        .imp-diff-legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; }
        .imp-diff-add-label { color: #6ee7b7; }
        .imp-diff-remove-label { color: #fca5a5; }
        .imp-diff-same-label { color: #9ca3af; }
        .imp-diff-lines { margin-top: 12px; overflow: auto; max-height: 70vh; border-radius: 8px; background: rgba(0,0,0,.42); backdrop-filter: blur(8px); }
        .imp-diff-line { display: flex; min-width: max-content; border-bottom: 1px solid rgba(255,255,255,.025); }
        .imp-diff-mark { width: 28px; flex: 0 0 28px; text-align: center; padding: 3px 0; font-family: ui-monospace, monospace; color: #9ca3af; user-select: none; }
        .imp-diff-line-number { width: 38px; flex: 0 0 38px; box-sizing: border-box; text-align: right; padding: 3px 6px 3px 0; border-right: 1px solid rgba(255,255,255,.07); font: 12px/1.5 ui-monospace, monospace; color: #6b7280; user-select: none; }
        .imp-diff-line pre { margin: 0; padding: 3px 10px 3px 0; white-space: pre; font-family: ui-monospace, monospace; font-size: 12px; line-height: 1.5; color: #d1d5db; }
        .imp-diff-add { background: rgba(16,185,129,.12); }
        .imp-diff-add .imp-diff-mark, .imp-diff-add pre { color: #6ee7b7; }
        .imp-diff-remove { background: rgba(239,68,68,.12); }
        .imp-diff-remove .imp-diff-mark, .imp-diff-remove pre { color: #fca5a5; }

        .imp-session { display: flex; align-items: center; gap: 10px; padding: 5px 5px 5px 14px; border: 1px solid rgba(255,255,255,.1); border-radius: 999px; background: rgba(16,23,30,.74); font-size: 12px; color: #9ca3af; max-width: 100%; min-width: 0; }
        .imp-session-email { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
        .imp-session-logout { flex: none; border: 1px solid rgba(255,255,255,.14); border-radius: 999px; padding: 5px 10px; background: rgba(255,255,255,.08); color: #e5e7eb; font-size: 11px; cursor: pointer; }
        .imp-session-logout:hover { background: rgba(255,255,255,.14); }
        .imp-cols { display: grid; grid-template-columns: 380px 1fr; gap: 20px; }
        @media (max-width: 900px) { .imp-cols { grid-template-columns: 1fr; } }
        .imp-col { background: rgba(8,15,25,.58); border: 1px solid rgba(255,255,255,.14); border-radius: 14px; padding: 16px; box-shadow: 0 12px 36px rgba(0,0,0,.18); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); }
        .imp-diff-workspace > section, .imp-diff-workspace > .imp-diff-intro, .imp-diff-intro { background: rgba(8,15,25,.42); border: 1px solid rgba(255,255,255,.1); border-radius: 12px; padding: 14px; backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }
        .imp-label { display: block; margin: 14px 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: #9ca3af; }
        .imp-hint { margin: 0 0 8px; font-size: 12px; color: #6b7280; }
        .imp-input, .imp-select { width: 100%; background: rgba(0,0,0,.35); border: 1px solid rgba(255,255,255,.12); border-radius: 8px; color: #e5e7eb; padding: 8px 10px; font-size: 13px; margin-bottom: 4px; }
        .imp-bot-row { display: flex; gap: 6px; margin-bottom: 6px; }
        .imp-bot-row .imp-select { margin-bottom: 0; flex: 1; }
        .imp-x { flex: 0; }
        .imp-btn { background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.14); color: #e5e7eb; border-radius: 8px; padding: 7px 14px; font-size: 13px; cursor: pointer; }
        .imp-btn:hover { background: rgba(255,255,255,.14); }
        .imp-btn:disabled { opacity: .5; cursor: not-allowed; }
        .imp-primary { background: #10b981; border-color: #10b981; color: #06281d; font-weight: 700; }
        .imp-danger { background: #ef4444; border-color: #ef4444; color: #fff; }
        .imp-copy { margin-top: 10px; }
        .imp-check { display: flex; gap: 8px; align-items: center; margin: 12px 0; font-size: 13px; }
        .imp-actions { display: flex; gap: 10px; margin-top: 10px; }
        .imp-error { margin-top: 12px; color: #f87171; font-size: 13px; }
        .imp-note { margin-top: 8px; color: #fbbf24; font-size: 13px; }
        .imp-runinfo { margin-top: 12px; font-size: 13px; color: #9ca3af; }
        .imp-saved { margin-top: 6px; color: #34d399; }
        .imp-transcript { max-height: 80vh; overflow-y: auto; }
        .imp-turn { margin-bottom: 14px; border-left: 2px solid #10b981; padding-left: 12px; }
        .imp-turn-head { font-size: 12px; color: #9ca3af; margin-bottom: 4px; }
        .imp-dim { color: #6b7280; }
        .imp-msg { white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px; background: rgba(0,0,0,.3); border-radius: 8px; padding: 10px; margin: 0; line-height: 1.5; }
        .imp-empty { color: #6b7280; font-size: 13px; }
        .imp-file-chosen { color: #34d399; font-size: 13px; margin-top: 6px; }
        .imp-page code { color: #34d399; }
        .imp-git-projects { display: flex; flex-wrap: wrap; gap: 6px; }
        .imp-git-out { max-height: 65vh; overflow: auto; white-space: pre-wrap; }
        .imp-user-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,.06); flex-wrap: wrap; }
        .imp-user-row:last-child { border-bottom: 0; }
        .imp-user-info { font-size: 13px; overflow-wrap: anywhere; }
        .imp-user-actions { display: flex; gap: 6px; }
        .imp-diff-result-head h3 { margin: 0; }
      `}</style>
    </div>
  );
}
