// ============================================================
// API CONTRACTS (contratti API del gateway)
// Pagina statica di documentazione: nessuna chiamata al backend
// oltre alla verifica del login Google. Nessuna modifica backend.
// Dati verificati su gateway.py e router registrati (4 dicembre 2026).
// ============================================================

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import bgTimoniere from "../assets/gradv-timoniere.png";

// Sfondo: timoniere con overlay scuro (i pannelli restano leggibili).
// Come LeleAdmin (.lc-bg + .lc-shade): immagine sotto e shade che
// scurisce dal 25% in alto all'85% in basso.
const API_BG = {
  backgroundImage:
    "linear-gradient(180deg, rgba(11,16,21,.25) 0%, rgba(11,16,21,.85) 100%), url(" + bgTimoniere + ")",
  backgroundSize: "cover",
  backgroundPosition: "center",
  backgroundAttachment: "fixed",
};

const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;
const TOKEN_STORAGE_KEY = "leles_admin_id_token";
const ALLOWED_EMAILS = ["dannybydanny@hotmail.com", "salatinodenise@gmail.com"];

function parseJwt(token) {
  try {
    const raw = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(atob(raw).split("").map((c) =>
      "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2)).join("")));
  } catch { return null; }
}
function validToken(token) {
  const p = token ? parseJwt(token) : null;
  return !!p?.exp && p.exp * 1000 > Date.now() + 5000;
}
function storedToken() {
  try {
    const token = localStorage.getItem(TOKEN_STORAGE_KEY);
    return validToken(token) ? token : null;
  } catch { return null; }
}
function useGoogleAuth() {
  const [token, setToken] = useState(storedToken);
  const buttonRef = useRef(null);
  const payload = token ? parseJwt(token) : null;
  const email = (payload?.email || "").toLowerCase();
  const allowed = ALLOWED_EMAILS.includes(email);

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === TOKEN_STORAGE_KEY) setToken(e.newValue && validToken(e.newValue) ? e.newValue : null);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (token) return;
    let cancelled = false;
    let attempts = 0;
    const init = () => {
      if (cancelled) return;
      if (!window.google?.accounts?.id) {
        if (++attempts < 80) window.setTimeout(init, 150);
        return;
      }
      if (!GOOGLE_CLIENT_ID) return;
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: (response) => {
          if (!response?.credential) return;
          try { localStorage.setItem(TOKEN_STORAGE_KEY, response.credential); } catch {}
          setToken(response.credential);
        },
      });
      if (buttonRef.current) {
        buttonRef.current.innerHTML = "";
        window.google.accounts.id.renderButton(buttonRef.current, {
          theme: "filled_black", size: "large", shape: "pill", text: "signin_with",
        });
      }
    };
    init();
    return () => { cancelled = true; };
  }, [token]);

  const logout = () => {
    try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch {}
    window.google?.accounts?.id?.disableAutoSelect?.();
    setToken(null);
  };
  return { token, email, allowed, buttonRef, logout };
}

// ------------------------------------------------------------
// DATI: contratti API (fonte: gateway.py + git_admin.py)
// ------------------------------------------------------------
const GROUPS = [
  {
    id: "chat", label: "Chat", icon: "◈",
    note: "api.note.chat",
    endpoints: [
      {
        method: "POST", path: "/api/chat", auth: "optional",
        summary: "Chat testuale verso un agente (Lele, Bar AI, Story Whisper, Night Story)",
        request: 'Content-Type: application/json\nAuthorization: Bearer <google_id_token>   // per memoria personale dei due agenti Story\n\n{\n  "agent": "Lele I | Bar_AI demo | Story Whisper | Night Story",\n  "prompt": "...",\n  "chat_id": 1010101010,          // ignorato per gli agenti Story se c\'è Bearer (risolto server-side)\n  "language": "en",\n  "fresh_context": false,         // true = crea una sessione isolata, restituisce chat_id da riusare\n  "use_memory": true,              // false = non legge turni precedenti, ma salva questo scambio\n  "model": "mistral",             // modello narratore (Story Whisper e Night Story)\n  "character": "random"           // opzionale (Night Story)\n}',
        response: "{ ...risposta JSON dell'agente... }",
        notes: "Story Whisper e Night Story: con Bearer il chat_id personale è risolto server-side; un chat_id Fresh Context viene creato e registrato per email+agente, poi riutilizzato (scadenza 30 giorni). La risposta include il chat_id effettivo. fresh_context=true crea la sessione e forza use_memory=false al primo turno. use_memory=false salta il recupero dei turni precedenti ma non il salvataggio del nuovo scambio. Senza Bearer restano le regole legacy e gli ID riservati sono vietati.",
      },
      {
        method: "POST", path: "/api/chat/audio", auth: "optional",
        summary: "api.ep.chatAudio",
        request: 'Content-Type: multipart/form-data\n\naudio:      <file webm/ogg>\nagent:      "Story Whisper" | "Night Story"\nchat_id:    1010101010\nlanguage:   "en"\nmodel:      "mistral" (opzionale)\nfresh_context: false (opzionale)\nuse_memory:   true (opzionale; false salta solo la lettura memoria)',
        response: '{ ...trascrizione + risposta... }',
        notes: "api.nt.chatAudio",
      },
      {
        method: "GET", path: "/api/chat/tts/{agent}/{filename}", auth: false,
        summary: "api.ep.chatTts",
        request: "—",
        response: "audio/ogg (stream)",
      },
    ],
  },
  {
    id: "barai", label: "Bar AI", icon: "◍",
    note: "api.note.barai",
    endpoints: [
      {
        method: "POST", path: "/api/bar-ai/ask", auth: false,
        summary: "api.ep.barAsk",
        request: '{\n  "question": "...",\n  "plan": "Basic",\n  "restaurant_id": 1,\n  "user_id": "default"\n}',
        response: '{ ...risposta Bar AI... }',
        notes: "api.nt.barAsk",
      },
      {
        method: "GET", path: "/api/bar-ai/summary", auth: false,
        summary: "api.ep.barSummary",
        request: "—",
        response: '{ ...summary... }',
      },
      {
        method: "ANY", path: "/api/bar-ai/admin/{path:path}", auth: true,
        summary: "api.ep.barAdmin",
        request: 'GET    /admin/tables/{table}          → righe\nPOST   /admin/tables/{table}          → { "fields": { ... } }\nPUT    /admin/tables/{table}          → { "pk": 1, "fields": { ... } }\nDELETE /admin/tables/{table}?pk=1\nGET    /admin/options\nGET    /admin/health\nGET    /admin/schema\n\ntable ∈ ingredients | recipes | inventory | suppliers | orders | orderitems',
        response: '{ "rows": [ ... ] }  |  { "ok": true, "pk": ... }',
        notes: "api.nt.barAdmin",
      },
    ],
  },
  {
    id: "admin", label: "Admin Chat", icon: "⌘",
    note: "api.note.admin",
    endpoints: [
      {
        method: "POST", path: "/api/admin/chat", auth: true,
        summary: "api.ep.adminChat",
        request: '{\n  "prompt": "...",\n  "chat_id": 1010101010,\n  "language": "en",\n  "use_memory": true,       // opzionale\n  "temperature": 0.2,      // opzionale\n  "wants_tts": false,      // genera audio Piper\n  "async_mode": false      // true = job + polling\n}',
        response: '{ risposta diretta: { ... }  |  async_mode: { "job_id": "...", "status": "running" } }',
        notes: "Richiede Google ID token admin. Con async_mode=true il lavoro continua anche se il browser si disconnette: leggere lo stato da GET /api/admin/chat/jobs/{job_id}. wants_tts aggiunge audio_filename alla risposta quando la sintesi riesce.",
      },
      {
        method: "GET", path: "/api/admin/chat/jobs/{job_id}", auth: true,
        summary: "Stato e risultato di una richiesta Admin asincrona",
        request: "—",
        response: '{ "job_id", "status": "running|completed|failed", "result"?: { ... }, "error"?: "...", "status_code"?: 500 }',
        notes: "Il job è visibile soltanto all'account admin che lo ha creato. ID esadecimale di 32 caratteri; i job terminati vengono mantenuti fino a 1 ora.",
      },
      {
        method: "GET", path: "/api/admin/chat/tts/{filename}", auth: true,
        summary: "Recupera l'audio Piper generato dalla chat Admin",
        request: "—",
        response: "audio/ogg (stream)",
        notes: "Filename validato; audio servito dal motore TTS locale Leles.",
      },
      {
        method: "POST", path: "/api/admin/transcribe", auth: true,
        summary: "Trascrive un audio senza LLM e senza salvare una dettatura",
        request: 'Content-Type: multipart/form-data\\n\\naudio: <file webm/wav/mp3/m4a/mp4/ogg/oga/aac/flac/mpeg/mpga, max 25 MB>\\nlanguage: "it" (opzionale)',
        response: '{ "transcript": "testo riconosciuto" }',
        notes: "Usa faster-whisper locale tramite Leles. Il file temporaneo viene eliminato anche in caso di errore. Nessun prefisso obbligatorio e nessun file persistente; endpoint usato dal Record del primo box Test7.",
      },
      {
        method: "POST", path: "/api/admin/dettatura", auth: true,
        summary: "Trascrive un audio e salva la dettatura in Leles",
        request: "Content-Type: multipart/form-data\n\naudio: <file webm/ogg, max 25 MB>\nlanguage: \"it\" (opzionale)",
        response: '{ "ok": true, "filename": "... .txt", "transcript": "...", "content": "..." }',
        notes: "L'audio deve iniziare con \"dettatura\"; usa \"dettatura poesia, ...\" per la formattazione poetica. File salvato in Dettatura/ nel repo Leles.",
      },
      {
        method: "POST", path: "/api/admin/llm", auth: true,
        summary: "api.ep.llm",
        request: '{\n  "prompt": "...",\n  "model": "mistral",\n  "keep_alive": 45,\n  "format": "json",\n  "num_ctx": 12288  // opzionale: 2048-32768\n}',
        response: '{ "answer": "...", "model": "mistral:latest" }',
        notes: "api.nt.llm",
      },
      {
        method: "POST", path: "/api/admin/ollama/unload", auth: true,
        summary: "api.ep.ollamaUnload",
        request: "—",
        response: '{ "status": "ok", "unloaded": ["qwen2.5:latest", ...] }',
        notes: "api.nt.ollamaUnload",
      },
      {
        method: "GET", path: "/api/admin/ns-prompts", auth: true,
        summary: "Elenca i prompt configurati di Night Story",
        request: "—",
        response: "JSON restituito dal servizio Night Story con nomi e contenuti dei prompt",
      },
      {
        method: "POST", path: "/api/admin/ns-prompts/{name}", auth: true,
        summary: "Aggiorna il contenuto di un prompt Night Story",
        request: '{ "content": "..." }',
        response: "JSON restituito dal servizio Night Story",
        notes: "Il nome può contenere solo lettere minuscole, numeri e underscore.",
      },
      {
        method: "GET", path: "/api/admin/worlds", auth: true,
        summary: "Elenca i mondi (scenarios) dell'area emergence",
        request: "—",
        response: '{ "worlds": [{ "id", "name", "description", "created_at" }, ...] }',
        notes: "Max 100 mondi, ordinati per id decrescente. Usata dal selettore Worlds di AI Lab.",
      },
      {
        method: "POST", path: "/api/admin/worlds", auth: true,
        summary: "Salva un nuovo mondo (scenario) direttamente su Postgres",
        request: '{ "name": "senza_spazi", "description": "testo scenario" }',
        response: '{ "id": 16, "name": "senza_spazi", "status": "ok" }',
        notes: "INSERT deterministico, nessun timoniere/LLM: usata dal form Salva mondo di AI Lab, che inserisce da solo l'id nel campo World ID.",
      },
    ],
  },
  {
    id: "arena", label: "Agent Arena", icon: "◎",
    note: "api.note.arena",
    endpoints: [
      {
        method: "POST", path: "/api/agent-arena/start", auth: true,
        summary: "api.ep.arenaStart",
        request: '{\n  "participants": [{ "agent", "character", "role", "model" }],\n  "world_source": "free",\n  "world_ref": "",\n  "topic": "",\n  "max_turns": 10\n}',
        response: '{ "run_id", "status", ... }',
        notes: "api.nt.arenaStart",
      },
      {
        method: "GET", path: "/api/agent-arena/{run_id}", auth: true,
        summary: "api.ep.arenaGet",
        request: "—",
        response: '{ "status", "messages", ... }',
      },
      {
        method: "POST", path: "/api/agent-arena/{run_id}/stop", auth: true,
        summary: "api.ep.arenaStop",
        request: "—", response: '{ "ok", ... }',
      },
      {
        method: "POST", path: "/api/agent-arena/{run_id}/hand", auth: true,
        summary: "api.ep.arenaHand",
        request: "—", response: '{ "ok", ... }',
      },
      {
        method: "POST", path: "/api/agent-arena/{run_id}/intervene", auth: true,
        summary: "api.ep.arenaIntervene",
        request: '{ "text": "...", ... }',
        response: '{ "ok", ... }',
        notes: "api.nt.arenaIntervene",
      },
    ],
  },
  {
    id: "image", label: "Image Lab", icon: "▣",
    note: "api.note.image",
    endpoints: [
      {
        method: "GET", path: "/api/image/health", auth: true,
        summary: "api.ep.imgHealth",
        request: "—",
        response: "{\n  \"gateway\": \"ok\", \"generator\": \"ok\",\n  \"url\": \"http://127.0.0.1:7860\",\n  \"api\": true,\n  \"process\":      { \"running\", \"pid\", \"ram_mb\", \"command\" },  // UI Gradio (7860)\n  \"model_server\": { \"running\", \"pid\", \"ram_mb\", \"backend\", \"model_loaded\" }  // motore lite/full (7999)\n}",
        notes: "api.nt.imgHealth",
      },
      {
        method: "POST", path: "/api/image/jobs", auth: true,
        summary: "api.ep.imgJobs",
        request: '{\n  "prompt": "...",\n  "width": 512,  "height": 512,\n  "steps": 8,\n  "seed": -1\n}',
        response: '{ "job_id", "status": "QUEUED", "message" }',
        notes: "api.nt.imgJobs",
      },
      {
        method: "GET", path: "/api/image/jobs/{job_id}", auth: true,
        summary: "api.ep.imgJob",
        request: "—",
        response: '{ "job_id", "status", "message", "error" }',
      },
      {
        method: "GET", path: "/api/image/jobs/{job_id}/result", auth: true,
        summary: "api.ep.imgResult",
        request: "—",
        response: '{ "image_base64", "seed", "width", "height" }',
      },
      {
        method: "POST", path: "/api/image/img2img", auth: true,
        summary: "api.ep.img2img",
        request: 'Content-Type: multipart/form-data\n\nimage:     <file immagine, max 15 MB>\nprompt:    "descrizione della modifica"\nstrength:  0.65   (0 < s ≤ 1)\nwidth:     512\nheight:    512\nsteps:     8\nseed:      -1',
        response: '{ "job_id", "status": "QUEUED", "message" }',
        notes: "api.nt.img2img",
      },
      {
        method: "POST", path: "/api/image/compose", auth: true,
        summary: "api.ep.imgCompose",
        request: "Content-Type: multipart/form-data\n\nimages:  <1-12 file immagine, max 15 MB ciascuna>\nlayout:  \"grid\" | \"side\" | \"stack\" | \"bg\"\nblend:   0.0    // dissolvenza cross-fade, 0-0.45\nwidth:   1024\nheight:  1024",
        response: "image/png — il composito (da mandare poi a /api/image/img2img)",
        notes: "api.nt.imgCompose",
      },
      {
        method: "POST", path: "/api/image/bubbles", auth: true,
        summary: "Aggiunge balloon a una singola immagine",
        request: "multipart/form-data: image (file, max 15 MB) + bubbles (JSON array)",
        response: "image/png — immagine con balloon applicati",
      },
      {
        method: "POST", path: "/api/image/comic-page", auth: true,
        summary: "Compone una pagina Comics multi-vignetta",
        request: 'multipart/form-data: images (1-12 file ripetuti, max 15 MB ciascuno), bubbles (JSON: array per immagine), layout ("grid" | "vertical" | "horizontal")',
        response: "image/png — pagina completa con pannelli e balloon",
        notes: "Massimo 12 vignette, 20 balloon per vignetta e 120 MB complessivi.",
      },
      {
        method: "GET", path: "/api/image/history", auth: true,
        summary: "api.ep.imgHistory",
        request: "—",
        response: '[{ "job_id", "prompt", "width", "height", "steps", "seed", "mode?", "strength?" }, ...]',
      },
      {
        method: "GET", path: "/api/image/history/{job_id}/image", auth: true,
        summary: "api.ep.imgHistoryImg",
        request: "—",
        response: "image/png (FileResponse)",
      },
    ],
  },
  {
    id: "stories", label: "Stories", icon: "📖",
    note: "api.note.stories",
    endpoints: [
      {
        method: "POST", path: "/api/admin/stories", auth: true,
        summary: "Salva una storia completata",
        request: "JSON: prompt, text, agent, chat_id (opzionale: ID sessione effettivo), language, audio_filename (opzionale), narrator_model (opzionale), story_bible (opzionale), scenes[]",
        response: '{ "story_id": "...", "status": "ok", "has_audio": true|false }',
        notes: "Admin: accesso globale. Super: salva con owner_email e chat_id permanente ricavati dal token/registro utenti; chat_id nel body identifica la sessione narrativa, non il proprietario.",
      },
      {
        method: "GET", path: "/api/admin/stories", auth: true,
        summary: "Elenca le storie salvate",
        request: "—",
        notes: "Admin vede tutte le storie; Super vede soltanto quelle con owner_email e owner_chat_id corrispondenti al proprio account.",
        response: '{ "items": [{ "story_id", "created_at", "prompt", "agent", "has_audio", "scene_count" }], "max": ... }',
      },
      {
        method: "GET", path: "/api/admin/stories/{story_id}", auth: true,
        summary: "Recupera il dettaglio completo di una storia",
        request: "—",
        notes: "Accesso Admin globale o Super limitato alle storie del proprio account; le storie legacy senza metadati proprietario restano Admin-only.",
        response: '{ "story_id", "created_at", "prompt", "text", "agent", "language", "has_audio", "narrator_model", "story_bible", "scenes": [...] }',
      },
      {
        method: "PUT", path: "/api/admin/stories/{story_id}", auth: true,
        summary: "Aggiorna testo, metadati e scene di una storia",
        request: "JSON: prompt, text, agent, language, narrator_model (opzionale), story_bible (opzionale), scenes[]",
        response: '{ "story_id": "...", "status": "ok", "has_audio", "scene_count" }',
        notes: "Mantiene l’audio già salvato.",
      },
      {
        method: "GET", path: "/api/admin/stories/{story_id}/scenes/{job_id}/image", auth: true,
        summary: "Recupera un’immagine di scena appartenente alla storia autorizzata",
        request: "— (job_id UUID presente in scenes[] della storia)",
        response: "image/png (FileResponse)",
        notes: "Admin globale o Super proprietario della storia; il gateway verifica che job_id appartenga effettivamente a quella storia.",
      },
      {
        method: "GET", path: "/api/admin/stories/{story_id}/audio", auth: true,
        summary: "Scarica l’audio persistito di una storia",
        request: "—",
        response: "audio/ogg (FileResponse)",
      },
      {
        method: "DELETE", path: "/api/admin/stories/{story_id}", auth: true,
        summary: "Elimina una storia e il relativo audio",
        request: "—",
        response: '{ "status": "ok" }',
      },
      {
        method: "POST", path: "/api/admin/stories/{story_id}/comic_pdf", auth: true,
        summary: "api.ep.comicPdf",
        request: "{\n  \"scene_indexes\": [],\n  \"captions\": true,\n  \"narration\": false,\n  \"layout\": \"pages\",          // pages | collage | strip\n  \"page_format\": \"landscape\", // landscape | portrait\n  \"version\": 2                // opzionale: assente = versione attiva\n}",
        response: "application/pdf — fumetto_{story_id}_V{n}.pdf (download diretto)",
        notes: "api.nt.comicPdf",
      },
    ],
  },
  {
    id: "gradv", label: "GraDV", icon: "▧",
    note: "Archivio immagini (history.db, sola lettura) + controllo processo GraDV: UI Gradio (7860) e model server (7999). L'archivio richiede ruolo admin o super; il controllo processo richiede admin.",
    endpoints: [
      {
        method: "GET", path: "/api/gradv/archive", auth: true,
        summary: "Elenca e cerca le immagini archiviate",
        request: "?page=1&page_size=18&q=testo (page_size massimo 60)",
        response: '{ "items": [{ "id", "prompt", "seed", "width", "height", "steps", "created_at" }], "total", "page", "page_size", "pages" }',
      },
      {
        method: "GET", path: "/api/gradv/archive/{image_id}/image", auth: true,
        summary: "Recupera l’immagine originale o la miniatura",
        request: "?thumbnail=false (true restituisce JPEG, max 420×420)",
        response: "image/png oppure image/jpeg",
      },
      {
        method: "GET", path: "/api/gradv/proc", auth: true,
        summary: "Stato del processo GraDV (UI + model server)",
        request: "—",
        response: '{ "ui": { "running", "pid", "command", "ram_mb" }, "model_server": { ... }, "dir", "python" }',
      },
      {
        method: "POST", path: "/api/gradv/proc/start", auth: true,
        summary: "Avvia GraDV (conda env gradv, python main.py, detached)",
        request: "—",
        response: '{ "started": true, "log": ".../gradv_gateway.log", "detail" }',
        notes: "409 se e' gia' in esecuzione. Attende fino a 90s che la UI apra la porta. Configurabile in gateway.env: GRADV_DIR / GRADV_PYTHON / GRADV_START_ARGS.",
      },
      {
        method: "POST", path: "/api/gradv/proc/stop", auth: true,
        summary: "Stoppa UI e model server (SIGTERM, poi SIGKILL)",
        request: "—",
        response: '{ "stopped": true, "killed": [pid, ...] }  |  { "stopped": false, "detail": "GraDV non era in esecuzione." }',
        notes: "Idempotente. Uccide i listener di entrambe le porte piu' i figli diretti.",
      },
      {
        method: "POST", path: "/api/gradv/proc/restart", auth: true,
        summary: "Restart completo: stop + start",
        request: "—",
        response: '{ "stop": { ... }, "start": { ... } }',
      },
    ],
  },
  {
    id: "vision", label: "Vision / OCR", icon: "◉",
    note: "api.note.vision",
    endpoints: [
      {
        method: "POST", path: "/api/vision/ocr", auth: true,
        summary: "api.ep.ocr",
        request: '{\n  "image_base64": "..."   // max 10 MB\n}',
        response: '{\n  "text": "...OCR...",\n  "is_jcs": true|false,\n  "jcs": "Jai Ca sheet\\n\\n...interpretazione..."\n}',
        notes: "api.nt.ocr",
      },
    ],
  },
  {
    id: "translation", label: "Translation", icon: "文",
    note: "Proxy autenticato per traduzioni testuali tramite Leles; non modifica file o contenuti del sito.",
    endpoints: [
      {
        method: "POST", path: "/api/admin/translate", auth: true,
        summary: "Traduce un testo tramite il servizio Leles",
        request: '{ "text": "<testo>", "target_language": "<lingua>" }',
        response: '{ "translation": "<testo tradotto>" }',
        notes: "Solo Admin. Authorization: Bearer <google_id_token>. 400 se il testo è vuoto; 502 se Leles non è raggiungibile.",
      },
    ],
  },
  {
    id: "improve", label: "Improve", icon: "✎",
    note: "api.note.improve",
    endpoints: [
      {
        method: "GET", path: "/api/improve/logs", auth: true,
        summary: "Legge le ultime righe di un log da una allowlist di servizi e file",
        request: "?service=<servizio>&log=<file>&lines=300 (1–1000)",
        response: '{ "service", "service_label", "log", "label", "filename", "exists", "content", "lines", "truncated" }',
        notes: "Solo file predefiniti; percorsi arbitrari non ammessi. I segreti vengono oscurati.",
      },
      {
        method: "GET", path: "/api/improve/files", auth: true,
        summary: "api.ep.impFiles",
        request: "—", response: '[{ ...file... }, ...]',
      },
      {
        method: "GET", path: "/api/improve/file", auth: true,
        summary: "api.ep.impFile",
        request: '?path=...', response: '{ ...contenuto... }',
      },
      {
        method: "POST", path: "/api/improve/transfer", auth: true,
        summary: "Copia o sposta un file tra root autorizzate",
        request: '{ "mode": "copy|move", "src_root", "src_path", "dst_root", "dst_path" }',
        response: '{ "mode", "src": { "root", "path" }, "dst": { "root", "path" }, "bytes" }',
        notes: "Non sovrascrive destinazioni esistenti. Lo spostamento è consentito soltanto dalle root ammesse (es. Incoming).",
      },
      {
        method: "POST", path: "/api/improve/save", auth: true,
        summary: "api.ep.impSave",
        request: '{ ...path + contenuto... }', response: '{ "ok", ... }',
      },
    ],
  },
  {
    id: "newsdraft", label: "News Admin", icon: "✦",
    note: "Bozza/revisione articoli AI News (Test7, news_draft.py). Tutte admin: Authorization: Bearer <google_id_token>.",
    endpoints: [
      {
        method: "GET", path: "/api/admin/news-draft", auth: true,
        summary: "Bozza corrente del News Admin (o default vuoto)",
        request: "—",
        response: '{ "number", "slug", "date", "readTime", "sources", "image", "content": { en: { "title", "dek", "body" }, ... }, "master" }',
        notes: "Persistita in news_draft.json accanto a gateway.py.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/reset", auth: true,
        summary: "Azzera la bozza (nuovo articolo)",
        request: "—",
        response: '{ "number": null, "slug": "", "date": "", "readTime": 2, "sources": "", "image": null, "content": {}, "master": null }',
        notes: "Da chiamare dal selettore news# quando si passa a nuovo articolo: elimina ogni residuo della bozza precedente.",
      },
      {
        method: "GET", path: "/api/admin/news-draft/articles", auth: true,
        summary: "Lista articoli AI News per il selettore news#",
        request: "—",
        response: '{ "articles": [{ "number", "slug", "date", "readTime", "title", "langs": [...] }, ...] }',
      },
      {
        method: "GET", path: "/api/admin/news-draft/article/{number}", auth: true,
        summary: "Articolo esistente → box EN/IT/ES (testo) e metadati",
        request: "—",
        response: '{ "number", "slug", "date", "readTime", "sources" (testo "Etichetta | URL"), "image", "content" }',
        notes: "404 se l'articolo non esiste. I blocchi body sono riconvertiti in testo: \"## Titolo\" = h3, \"- voce\" = lista.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/save", auth: true,
        summary: "Salva una lingua (diventa la master) e i metadati",
        request: '{ "lang": "en|it|es|fr|ca|nl", "content": { "title", "dek", "body" }, "number"?, "slug"?, "date"?, "readTime"?, "sources"?, "image"? }',
        response: "{ ...bozza aggiornata... }",
        notes: "Salva per lingua isolato: sotto lock rilegge la bozza e tocca SOLO la lingua (e i meta passati). Non cambia la master.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/master", auth: true,
        summary: "Imposta esplicitamente la lingua master (en/it/es)",
        request: '{ "lang": "en|it|es", "number"?, "content"? }',
        response: '{ "master": "it" }',
        notes: "409 se la lingua scelta non ha body salvato. Serve per il confronto /check e come sorgente di translate.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/translate", auth: true,
        summary: "Traduce una lingua dal master (job in background)",
        request: '{ "target_lang": "en|it|es|fr|ca|nl", "master_lang"?, "content"?, "field"?: "title|dek" }',
        response: '{ "job_id": "...", "model": "qwen2.5:latest" }',
        notes: "Modello = quello attivo di Leles (comando modelli). Traduce blocco per blocco (~20 chiamate LLM, 10-20 min) con retry: polla GET /jobs/{job_id}. La lingua target viene SVUOTATA prima di tradurre. Con field traduce solo title/dek (chiamata sincrona). Registro editoriale, caporali « » per it/es/fr/ca, nomi/sigle/URL non tradotti.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/translate-all", auth: true,
        summary: "Traduce dal master TUTTE le lingue non-master (5)",
        request: '{ "master_lang"?, "content"?, "number"?, "slug"? }',
        response: '{ "job_id": "...", "model": "qwen2.5:latest" }',
        notes: "Job in background (~100 chiamate LLM): polla GET /jobs/{job_id}. Svuota ogni lingua prima di ritradurla e salva dopo ogni lingua; se nel frattempo la bozza cambia articolo, il risultato del job e' scartato (409).",
      },
      {
        method: "GET", path: "/api/admin/news-draft/jobs/{job_id}", auth: true,
        summary: "Stato di un job di traduzione (polling)",
        request: "—",
        response: '{ "done": false, "error": null, "note": "Modello Leles ... · it: blocco 7/23" }',
        notes: "A job finito include draft aggiornato (o error) e libera il job. 404 se sconosciuto o gateway riavviato.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/check", auth: true,
        summary: "Controllo contenuti deterministico vs lingua master (nessun LLM)",
        request: '{ "content": { en: { ... }, it: { ... }, ... }, "master"?: "en|it|es" }',
        response: '{ "report": { "fr": ["title vuoto", "blocco 3 fuori misura: ...", ...] }, "ok": false, "master": "it" }',
        notes: "Lingua per lingua: campi vuoti, blocchi/struttura diversa dal master, title/dek anomali o identici, marker di prompt leakati, sigle/nomi propri assenti nell'originale. master default = bozza corrente (o EN).",
      },
      {
        method: "POST", path: "/api/admin/news-draft/image", auth: true,
        summary: "Upload immagine news (multipart → public/news/)",
        request: 'Content-Type: multipart/form-data\n\nimage:  <file jpeg/png/webp, max 10 MB>',
        response: '{ "src": "/news/news-<ts>.<ext>" }',
        notes: "L'immagine viene committata insieme all'articolo alla pubblicazione.",
      },
      {
        method: "POST", path: "/api/admin/news-draft/publish", auth: true,
        summary: "Pubblica: insert nuovo articolo o update in place (commit + push su main)",
        request: '{ "number"?, "slug", "date", "readTime", "sources", "image"? }',
        response: '{ "published": true, "mode": "insert|update", "slug", "number", "commit", "sha" }',
        notes: "git pull --ff-only, node dump/serialize di aiEthics.js + node --check con rollback, poi commit + push su main. En obbligatorio.",
      },
    ],
  },
  {
    id: "personaggi", label: "Personaggi", icon: "🎭",
    note: "CRUD dei personaggi usati dalle storie; dati su PostgreSQL e foto nella cartella PERSONAGGI_DIR. Admin ha accesso globale; Super può leggere, creare, aggiornare ed eliminare soltanto i personaggi associati alla propria email e al proprio chat_id permanente. Le righe legacy senza proprietario restano Admin-only.",
    endpoints: [
      {
        method: "GET", path: "/api/admin/personaggi", auth: true,
        summary: "Elenca i personaggi disponibili",
        request: "—",
        response: '{ "items": [{ "id", "nome", "descrizione", "has_image", "created_at" }, ...] }',
      },
      {
        method: "POST", path: "/api/admin/personaggi", auth: true,
        summary: "Crea un personaggio con foto",
        request: 'Content-Type: multipart/form-data\\n\\nnome: <string, max 200>\\ndescrizione: <string, max 4000>\\nimage: <file png/jpeg/webp, obbligatorio, max 15 MB>',
        response: '{ "id": 123, "nome": "..." }',
      },
      {
        method: "PUT", path: "/api/admin/personaggi/{personaggio_id}", auth: true,
        summary: "Aggiorna nome, descrizione e/o foto",
        request: 'Content-Type: multipart/form-data\\n\\nnome?: <string>\\ndescrizione?: <string>\\nimage?: <file png/jpeg/webp, max 15 MB>',
        response: '{ "ok": true }',
        notes: "Tutti i campi sono opzionali; la foto precedente viene rimossa dopo la sostituzione.",
      },
      {
        method: "DELETE", path: "/api/admin/personaggi/{personaggio_id}", auth: true,
        summary: "Elimina personaggio e relativa foto",
        request: "—",
        response: '{ "ok": true }',
      },
      {
        method: "GET", path: "/api/admin/personaggi/{personaggio_id}/image", auth: true,
        summary: "Recupera la foto del personaggio",
        request: "—",
        response: "File immagine (FileResponse)",
      },
    ],
  },
  {
    id: "i18n", label: "I18n Admin", icon: "🌐",
    note: "Editor dei sei file src/i18n/locales (en, it, es, fr, ca, nl). Tutte le route richiedono Google ID token admin.",
    endpoints: [
      {
        method: "GET", path: "/api/admin/i18n", auth: true,
        summary: "Carica i sei file di traduzione del sito",
        request: "—",
        response: '{ "langs": { "en": { ... }, "it": { ... }, "es": { ... }, "fr": { ... }, "ca": { ... }, "nl": { ... } } }',
      },
      {
        method: "POST", path: "/api/admin/i18n/save", auth: true,
        summary: "Applica modifiche alle chiavi locale e pubblica su main",
        request: '{ "changes": { "it": { "nav.home": "Home", "footer.text": "..." }, "fr": { ... } }, "message": "opzionale" }',
        response: '{ "saved": true, "langs": ["it", "fr"], "commit": "...", "sha": "..." }',
        notes: "Esegue git pull --ff-only, modifica solo le lingue inviate, crea commit e push su origin/main. Chiavi annidate con notazione puntata; valori stringa.",
      },
    ],
  },
  {
    id: "users", label: "Utenti demo", icon: "👤",
    note: "Registro utenti demo (users.json sul Mac). Ruoli: admin (lista in gateway.env), super (demo attivo con super=true: sblocca fumetti, multifoto e history immagini in ImageLab), demo (generazione base, OCR, img2img/B2BImg). chat_id numerico unico obbligatorio per Story Whisper autenticato (memoria per utente su lele_story_whisper).",
    endpoints: [
      {
        method: "GET", path: "/api/users", auth: true,
        summary: "Elenca gli utenti demo",
        request: "—",
        response: '{ "users": [{ "id", "name", "email", "chat_id", "note", "active", "super", "created_at" }] }',
      },
      {
        method: "POST", path: "/api/users", auth: true,
        summary: "Crea un utente demo",
        request: '{\n  "name": "...",\n  "email": "...",\n  "chat_id": 123,        // obbligatorio, intero positivo e univoco\n  "note": "...",         // opzionale\n  "super": false         // opzionale, default false\n}',
        response: '{ "user": { ... } }',
        notes: "201 creato; 409 se l'email esiste gia.",
      },
      {
        method: "PATCH", path: "/api/users/{user_id}", auth: true,
        summary: "Aggiorna chat_id, attivo e/o super di un utente demo",
        request: '{ "chat_id": 123, "active": true, "super": true }   // tutti opzionali; chat_id positivo e univoco',
        response: '{ "user": { ... } }',
      },
      {
        method: "DELETE", path: "/api/users/{user_id}", auth: true,
        summary: "Elimina un utente demo",
        request: "—",
        response: '{ "deleted": "<user_id>" }',
      },
      {
        method: "GET", path: "/api/users/me", auth: true,
        summary: "Identità, ruolo e chat_id memoria storie del chiamante",
        request: "—",
        response: '{ "email": "...", "role": "admin|super|demo", "chat_id": 1234567890 }',
        notes: "chat_id da users.json (demo/super) o ADMIN_USER_CHAT_IDS (admin) via _get_story_chat_id. null se non assegnato. Usato da Story Trial / Story Whisper per memoria su lele_story_whisper.",
      },
    ],
  },
  {
    id: "git", label: "Git Admin", icon: "⑂",
    note: "api.note.git",
    endpoints: [
      {
        method: "GET", path: "/api/git/admin/status", auth: true,
        summary: "api.ep.gitStatus",
        request: '?project=leles|bar_ai|lele|lele_story_whisper|lele_night_story|airflow|dv_site|gradv',
        response: '{ "branch", "ahead", "behind", "dirty", "last_commit", ... }',
      },
      {
        method: "GET", path: "/api/git/admin/diff", auth: true,
        summary: "api.ep.gitDiff",
        request: '?project=...&scope=working|staged|incoming|outgoing',
        response: '{ "summary", "files", "diff", "truncated" }',
      },
      {
        method: "GET", path: "/api/git/admin/files", auth: true,
        summary: "api.ep.gitFiles",
        request: "?project=...&filter=testo (opzionale)",
        response: '{ "project", "total", "files": ["percorso/file", ...] }',
        notes: "api.nt.gitFiles",
      },
      {
        method: "GET", path: "/api/git/admin/filelog", auth: true,
        summary: "api.ep.gitFilelog",
        request: "?project=...&file=percorso/file&limit=10 (valori ammessi: 5|10|20|50)",
        response: '{ "project", "file", "commits": [{ "sha", "short_sha", "message", "author", "date" }, ...] }',
        notes: "api.nt.gitFilelog",
      },
      {
        method: "GET", path: "/api/git/admin/filediff", auth: true,
        summary: "api.ep.gitFilediff",
        request: "?project=...&file=percorso/file&sha=commit_sha",
        response: '{ "project", "file", "sha", "additions", "deletions", "diff", "truncated" }',
        notes: "api.nt.gitFilediff",
      },
      {
        method: "GET", path: "/api/git/admin/branches", auth: true,
        summary: "api.ep.gitBranches",
        request: "?project=...",
        response: '{ "project", "current", "main", "branches": [{ "name", "sha", "upstream", "ahead", "behind", "ahead_main", "behind_main", "current", "is_main", "remote" }, ...], "fetch_error" }',
        notes: "api.nt.gitBranches",
      },
      {
        method: "GET", path: "/api/git/admin/branchdiff", auth: true,
        summary: "api.ep.gitBranchdiff",
        request: "?project=...&base=main",
        response: '{ "project", "base", "commits", "summary", "files", "diff", "truncated" }',
        notes: "api.nt.gitBranchdiff",
      },
      {
        method: "GET", path: "/api/git/admin/prs", auth: true,
        summary: "api.ep.gitPrs",
        request: "?project=...",
        response: '{ "project", "base", "source", "prs": [{ "number", "title", "state", "draft", "author", "branch", "sha", "date", "ref", "url" }, ...], "fetch_error", "api_error" }',
        notes: "api.nt.gitPrs",
      },
      {
        method: "GET", path: "/api/git/admin/refdiff", auth: true,
        summary: "api.ep.gitRefdiff",
        request: "?project=...&ref=branch_o_pr&base=main (base opzionale)",
        response: '{ "project", "ref", "base", "commits", "summary", "files", "diff", "truncated" }',
        notes: "api.nt.gitRefdiff",
      },
      {
        method: "POST", path: "/api/git/admin/branch-preview", auth: true,
        summary: "api.ep.gitBranchPreview",
        request: '{ "project", "action": "rebase|promote", "target"? }',
        response: '{ "preview_id", "safe", "summary", "warnings", "confirmation_phrase", ... }',
        notes: "api.nt.gitBranchPreview",
      },
      {
        method: "POST", path: "/api/git/admin/branch-execute", auth: true,
        summary: "api.ep.gitBranchExecute",
        request: '{ "project", "action": "rebase|promote", "confirmation_phrase", "preview_id", "target"? }',
        response: '{ "ok": true, "message" }',
        notes: "api.nt.gitBranchExecute",
      },
      {
        method: "GET", path: "/api/git/admin/patches", auth: true,
        summary: "api.ep.gitPatches",
        request: "?project=...",
        response: '{ "dir_name", "patches": [{ "name", "size", "modified", "commits", "subject", "mode", "files", "added", "removed", "error" }], "truncated", "applied_count" }',
        notes: "api.nt.gitPatches",
      },
      {
        method: "POST", path: "/api/git/admin/patch-preview", auth: true,
        summary: "api.ep.gitPatchPreview",
        request: '{ "project", "action": "apply_patch", "target": "<nome>.patch" }',
        response: '{ "preview_id", "safe", "summary", "warnings", "files", "output", "confirmation_phrase", ... }',
        notes: "api.nt.gitPatchPreview",
      },
      {
        method: "POST", path: "/api/git/admin/patch-execute", auth: true,
        summary: "api.ep.gitPatchExecute",
        request: '{ "project", "action": "apply_patch", "target", "confirmation_phrase", "preview_id" }',
        response: '{ "ok": true, "message" }',
        notes: "api.nt.gitPatchExecute",
      },
      {
        method: "POST", path: "/api/git/admin/preview", auth: true,
        summary: "api.ep.gitPreview",
        request: '{ "project", "action": "commit|push|pull|force_pull", "message"? }',
        response: '{ "preview_id", "summary", "warnings", "safe", "confirmation_phrase", ... }',
      },
      {
        method: "POST", path: "/api/git/admin/execute", auth: true,
        summary: "api.ep.gitExec",
        request: '{ "project", "action", "message?", "confirmation_phrase", "preview_id" }',
        response: '{ "ok", "message" }',
        notes: "api.nt.gitExec",
      },
    ],
  },
  {
    id: "querydb", label: "QueryDB", icon: "🗄️",
    note: "api.note.querydb",
    endpoints: [
      {
        method: "GET", path: "/api/db/status", auth: true,
        summary: "api.ep.dbStatus",
        request: '?area=leles|emergence',
        response: '{ "area", "tables": [{ "name", "rows", "detail" }], "recent": [{ "what", "when" }] }',
        notes: "api.nt.dbStatus",
      },
      {
        method: "GET", path: "/api/db/table", auth: true,
        summary: "api.ep.dbTable",
        request: "?area=...&table=nome_tabella&page=0&user=testo&users=val1,val2&date_from=YYYY-MM-DD&date_to=YYYY-MM-DD&agent=...&model=...",
        response: '{ "table", "columns", "rows", "page" }',
        notes: "api.nt.dbTable",
      },
      {
        method: "GET", path: "/api/db/users", auth: true,
        summary: "api.ep.dbUsers",
        request: "?area=leles|emergence&table=nome_tabella&facet=agent_name|model_name (facoltativo)",
        response: '{ "column": "user", "users": [{ "name": "airflow", "count": 123 }, ...] }',
        notes: "api.nt.dbUsers",
      },
      {
        method: "GET", path: "/api/db/summary", auth: true,
        summary: "Elenca i riassunti salvati di memory_summary per un giorno",
        request: '?area=leles|lele_ns|lele_sw&date=YYYY-MM-DD',
        response: '{ "area", "date", "items": [{ "id", "summary", "model", "n_messages", "days", "period_start", "period_end", "created_at" }] }',
        notes: "Prima della lettura allinea la tabella (CREATE/ALTER ADD COLUMN IF NOT EXISTS): lele_ns e lele_sw partivano senza colonne o senza tabella.",
      },
      {
        method: "POST", path: "/api/db/summary/generate", auth: true,
        summary: "Genera (senza salvare) il riassunto del giorno con Ollama",
        request: '{ "area": "leles", "date": "YYYY-MM-DD" }',
        response: '{ "summary", "model", "n_messages" }',
        notes: "Transcript della tabella memory del giorno, cappato a 20000 caratteri (coda). Ollama su OLLAMA_URL (default :11434/api/generate), modello da QDB_SUMMARY_MODEL (default mistral), read timeout 600s.",
      },
      {
        method: "POST", path: "/api/db/summary/deep", auth: true,
        summary: "Approfondimento con Leles (KB + memoria): genera senza salvare",
        request: '{ "area": "leles", "date": "YYYY-MM-DD" }',
        response: '{ "summary", "model": "leles", "n_messages" }',
        notes: "Transcript del giorno + eventuale summary base come contesto, inviati a Leles su LELES_ASK_URL (default http://127.0.0.1:8082/ask) con arena_agent=archivio: routing dedicato in lele_api.py che chiama gemma_agent SENZA blocco memoria di chat e SENZA save_memory (il fallback /ask normale rispondeva dalla memoria e inquinava la chat). chat_id da QDB_LELES_CHAT_ID (default 8733881519). Prompt imperativo: solo riassunto del transcript, vietati elenchi di capability. Output nella textarea per revisione.",
      },
      {
        method: "POST", path: "/api/db/summary/save", auth: true,
        summary: "Salva il riassunto approvato come NUOVA riga di memory_summary",
        request: '{ "area": "leles", "date": "YYYY-MM-DD", "summary": "...", "model": "mistral|leles", "n_messages": 123 }',
        response: '{ "id", "status": "ok" }',
        notes: "Connessione scrivibile, INSERT con days=1 e period_start/end = giorno. Mai update/overwrite: stesso giorno = piu' righe (confronto mistral vs leles).",
      },
    ],
  },
];

const PORTS = [
  { port: "9090", name: "gateway.py", detail: "api.port.gw" },
  { port: "8080", name: "Lele I", detail: "api.port.agent" },
  { port: "8081", name: "Bar_AI", detail: "api.port.barai" },
  { port: "8082", name: "Leles", detail: "api.port.leles" },
  { port: "8085", name: "Airflow", detail: "Orchestrazione DAG" },
  { port: "8088", name: "Story Whisper", detail: "api.port.sw" },
  { port: "8666", name: "Night Story", detail: "api.port.ns" },
  { port: "7860", name: "Gradio Z-Image-Turbo", detail: "api.port.gradio" },
  { port: "7999", name: "model_server", detail: "api.port.modelserver" },
  { port: "11434", name: "Ollama", detail: "api.port.ollama" },
  { port: "5432", name: "PostgreSQL", detail: "api.port.postgres" },
];

function methodClass(m) {
  return { GET: "get", POST: "post", ANY: "any" }[m] || "any";
}

export default function ApiContracts() {
  const auth = useGoogleAuth();
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState("all");
  const [copied, setCopied] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return GROUPS
      .filter((g) => activeGroup === "all" || g.id === activeGroup)
      .map((g) => ({
        ...g,
        endpoints: g.endpoints.filter((e) =>
          !q || e.path.toLowerCase().includes(q) || t(e.summary).toLowerCase().includes(q)
        ),
      }))
      .filter((g) => g.endpoints.length > 0);
  }, [query, activeGroup, t]);

  async function copyCurl(ep) {
    const curl = "curl -X " + ep.method + " https://api.danielevillanova.com" + ep.path +
      (ep.auth === true ? " \\\n  -H 'Authorization: Bearer <google_id_token>'" : ep.auth === "optional" ? " \\\n  # Add Bearer token when calling Story Whisper with user memory" : "");
    try {
      await navigator.clipboard.writeText(curl);
      setCopied(ep.method + " " + ep.path);
      window.setTimeout(() => setCopied(""), 1600);
    } catch {}
  }

  if (!auth.token || !auth.allowed) {
    return (
      <main className="api-page" style={API_BG}><ApiStyles />
        <section className="api-login panel">
          <p className="eyebrow">D. VILLANOVA · DEVELOPER TOOLS</p>
          <h1>API Contracts</h1>
          <p className="muted">{t("api.loginSub")}</p>
          {!auth.token
            ? <div ref={auth.buttonRef} className="google-slot" />
            : <>
                <p className="error-text">{t("api.unauthorized", { email: auth.email || t("api.emailMissing") })}</p>
                <button className="btn" onClick={auth.logout}>{t("api.logoutSwitch")}</button>
              </>}
        </section>
      </main>
    );
  }

  return (
    <main className="api-page" style={API_BG}><ApiStyles />
      <header className="api-topbar">
        <div>
          <p className="eyebrow">D. VILLANOVA · DEVELOPER TOOLS</p>
          <h1>API Contracts <span className="version-tag">{GROUPS.reduce((n, g) => n + g.endpoints.length, 0)} ENDPOINT</span></h1>
        </div>
        <div className="user-tools">
          <input className="search-input" type="search" placeholder={t("api.searchPh")}
            value={query} onChange={(e) => setQuery(e.target.value)} />
          <span className="user-email">{auth.email}</span>
          <button className="btn btn-quiet" onClick={auth.logout}>{t("api.logout")}</button>
        </div>
      </header>

      <section className="panel ports-strip">
        <p className="eyebrow">{t("api.portsEyebrow")}</p>
        <div className="ports-grid">
          {PORTS.map((p) => (
            <div className="port-chip" key={p.port}>
              <strong>:{p.port}</strong>
              <span>{p.name}</span>
              <small>{t(p.detail)}</small>
            </div>
          ))}
        </div>
      </section>

      <nav className="group-tabs">
        <button className={"group-tab" + (activeGroup === "all" ? " active" : "")}
          onClick={() => setActiveGroup("all")}>{t("api.all")}</button>
        {GROUPS.map((g) => (
          <button key={g.id} className={"group-tab" + (activeGroup === g.id ? " active" : "")}
            onClick={() => setActiveGroup(g.id)}>{g.icon} {g.label}</button>
        ))}
      </nav>

      {filtered.map((g) => (
        <section key={g.id} className="panel group-section">
          <div className="section-heading">
            <div>
              <p className="eyebrow">{g.icon} {g.label.toUpperCase()}</p>
              <h2>{t("api.nEndpoints", { n: g.endpoints.length })}</h2>
            </div>
            <p className="muted small-copy">{t(g.note)}</p>
          </div>
          {g.endpoints.map((ep) => (
            <article className="endpoint" key={ep.method + ep.path}>
              <div className="endpoint-head">
                <span className={"method m-" + methodClass(ep.method)}>{ep.method}</span>
                <code className="endpoint-path">{ep.path}</code>
                {ep.auth === true
                  ? <span className="auth-pill" title="Authorization: Bearer <google_id_token>">🔒 Bearer</span>
                  : ep.auth === "optional"
                    ? <span className="auth-pill optional" title="Bearer richiesto per Story Whisper con memoria">◐ Bearer opzionale</span>
                    : <span className="auth-pill open">{t("api.public")}</span>}
                <button className="btn btn-quiet btn-copy" onClick={() => copyCurl(ep)}>
                  {copied === ep.method + " " + ep.path ? t("api.copied") : t("api.copyCurl")}
                </button>
              </div>
              <p className="endpoint-summary">{t(ep.summary)}</p>
              <div className="endpoint-detail">
                <div><label>Request</label><pre>{ep.request}</pre></div>
                <div><label>Response</label><pre>{ep.response}</pre></div>
              </div>
              {ep.notes && <p className="endpoint-notes">◆ {t(ep.notes)}</p>}
            </article>
          ))}
        </section>
      ))}

      <footer className="api-footer muted">
        <span>{t("api.footerSrc")}</span>
        <span>{t("api.footerStatic")}</span>
      </footer>
    </main>
  );
}

function ApiStyles() {
  return <style>{`
    .api-page{--bg:#080d13;--panel:#101923;--line:#243241;--text:#e6edf3;--muted:#91a0b1;--teal:#62e6cf;--amber:#ffca75;min-height:100vh;background:radial-gradient(ellipse at 15% -15%,#12303a 0,transparent 38%),var(--bg);color:var(--text);padding:26px clamp(14px,3vw,42px) 54px;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif}
    .api-page *{box-sizing:border-box}.api-page button,.api-page input{font:inherit}.api-page button{cursor:pointer}
    .eyebrow{font-size:10px;letter-spacing:.17em;font-weight:800;color:var(--teal);margin:0 0 7px}
    .muted{color:var(--muted)}.small-copy{font-size:12px;line-height:1.6;margin:0}
    .api-topbar{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;max-width:1500px;margin:0 auto 22px;flex-wrap:wrap}
    .api-topbar h1{font-size:clamp(22px,3vw,30px);margin:0;letter-spacing:-.04em}
    .version-tag{font-size:9px;letter-spacing:.12em;border:1px solid #38564f;border-radius:5px;padding:4px 6px;color:var(--teal);vertical-align:middle;margin-left:5px}
    .user-tools{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
    .search-input{background:#0a1119;color:var(--text);border:1px solid #304153;border-radius:8px;padding:9px 12px;outline:none;font-size:12px;min-width:230px}
    .search-input:focus{border-color:#5ddcc7}
    .user-email{font-size:12px;color:var(--muted)}
    .panel{background:linear-gradient(145deg,rgba(18,29,40,.97),rgba(12,20,29,.97));border:1px solid var(--line);border-radius:16px;box-shadow:0 12px 34px #00000012}
    .btn{border:1px solid #344557;background:#172431;color:var(--text);border-radius:9px;padding:8px 12px;font-size:12px;font-weight:700;transition:.15s}
    .btn:hover{border-color:#5a7c8d}.btn-quiet{background:transparent;border-color:#2a3948;color:#b5c2d0}
    .ports-strip{max-width:1500px;margin:0 auto 16px;padding:16px 18px}
    .ports-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px}
    .port-chip{display:flex;flex-direction:column;gap:2px;border:1px solid #263442;border-radius:9px;padding:9px 11px;background:#0b131b}
    .port-chip strong{color:var(--teal);font:11px ui-monospace,monospace}
    .port-chip span{font-size:11px;font-weight:600}
    .port-chip small{font-size:10px;color:#74869a}
    .group-tabs{display:flex;gap:8px;flex-wrap:wrap;max-width:1500px;margin:0 auto 16px}
    .group-tab{border:1px solid #273847;background:#0b141d;color:#9babb9;border-radius:99px;padding:8px 14px;font-size:11px;font-weight:600}
    .group-tab:hover{border-color:#4d827b}
    .group-tab.active{border-color:#3f9b8d;background:#12302f;color:var(--teal)}
    .group-section{max-width:1500px;margin:0 auto 18px;padding:20px 21px}
    .section-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:16px;flex-wrap:wrap}
    .section-heading h2{font-size:16px;margin:0;letter-spacing:-.02em}
    .endpoint{border:1px solid #22303e;border-radius:12px;padding:14px 15px;margin-bottom:10px;background:#0c141d}
    .endpoint:last-child{margin-bottom:0}
    .endpoint-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .method{font:700 10px ui-monospace,monospace;border-radius:5px;padding:4px 7px;letter-spacing:.05em}
    .m-get{background:#123430;color:#7fe3c0}.m-post{background:#26304a;color:#9db4ff}.m-any{background:#3a2c1c;color:#ffca75}
    .endpoint-path{font:12px ui-monospace,monospace;color:#dbe6ef;overflow-wrap:anywhere}
    .auth-pill{font-size:9px;letter-spacing:.08em;border:1px solid #34455a;border-radius:99px;padding:4px 8px;color:#9eacba}
    .auth-pill.open{border-color:#285e4c;color:#8ce4bd}
    .auth-pill.optional{border-color:#80633a;color:#ffca75}
    .btn-copy{margin-left:auto;font-size:10px;padding:5px 9px}
    .endpoint-summary{font-size:12px;margin:9px 0 0;color:#c3cdd8}
    .endpoint-detail{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:11px}
    .endpoint-detail label{display:block;font-size:10px;letter-spacing:.1em;color:var(--muted);font-weight:700;margin-bottom:5px}
    .endpoint-detail pre{margin:0;background:#080e14;border:1px solid #1e2a36;border-radius:8px;padding:11px;color:#a8bdcc;font:10.5px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:280px;overflow:auto}
    .endpoint-notes{font-size:11px;color:#8fa4b4;margin:10px 0 0}
    .endpoint-notes span{color:var(--teal)}
    .api-footer{max-width:1500px;margin:0 auto;display:flex;justify-content:space-between;gap:12px;font-size:10px;flex-wrap:wrap}
    .api-login{max-width:450px;margin:9vh auto;padding:36px;text-align:center}
    .api-login h1{font-size:32px;margin:0 0 12px}
    .api-login>p:not(.eyebrow){font-size:13px;line-height:1.7}
    .google-slot{display:flex;justify-content:center;margin:24px 0}
    .error-text{color:#ff9a9e}
    @media(max-width:720px){.endpoint-detail{grid-template-columns:1fr}.btn-copy{margin-left:0}.search-input{min-width:140px}}
  `}</style>;
}
