// src/components/StoriesTab.jsx
// TAB STORIES — aggiornato con le funzionalita LeleAdmin: titoli di tutte
// le scene in griglia subito dopo la pianificazione, stato per card
// (In attesa / In coda / Generazione / Pronta / Riprovo / Errore),
// step default 5 con massimo 15.
//
// Flusso:
//   1. POST /api/chat (agent "Story Whisper", prompt "audio e testo …")
//      -> testo della storia + audio_path (TTS)
//   2. POST /api/admin/llm (STATELESS) -> pianificazione N scene in JSON
//   3. POST /api/admin/ollama/unload -> libera la RAM prima delle immagini
//   4. Loop POST /api/image/jobs + polling (pausa 12s tra scene,
//      1 retry per scena) — stessa logica già collaudata in Test2
//   5. POST /api/admin/stories -> persistenza (testo + audio + job_id)
//
// Storico: GET /api/admin/stories (+ dettaglio, audio, DELETE).
// Le immagini delle scene restano in /api/image/history/{job_id}/image.

import { useTranslation } from "react-i18next";

import { useCallback, useEffect, useRef, useState } from "react";
import { IMG_STEPS, IMG_STRENGTH } from "../lib/imageParams.js";
import {
  API,
  apiJson,
  authBlobUrl,
  createImageJob,
  createImg2ImgJob,
  fetchJobStatusWithRetry,
  planStoryScenes,
  resultToDataUrl,
  sleep,
  unloadOllama,
  waitForImageResult,
} from "../lib/imageJobs";
const STORY_AGENT = "Story Whisper";

// Codici character attesi dal gateway/Night Story.
// La normalizzazione rimuove gli accenti (es. "Osè" -> "ose")
// mantenendo Random come valore esplicito e valido.
function toNightStoryCharacter(genre) {
  const value = String(genre || "Random")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const allowed = new Set([
    "random", "amore", "comico", "culturale",
    "drammatica", "horror", "ose", "ricerca",
  ]);
  return allowed.has(value) ? value : "random";
}
const STRIP_MODES = [
  { value: "",  n: 1, labelKey: "img.layout.single" },
  { value: "2", n: 2, labelKey: "img.layout.sideBySide" },
  { value: "3", n: 3, labelKey: "img.layout.vertical" },
  { value: "4", n: 4, labelKey: "img.layout.grid" },
];

  // Art direction per la fumettatura deliberata: 2 pannelli affiancati,
  // 3 in colonna, 4 in griglia 2x2 (ordine di lettura orizzontale).
  const stripClause = (mode) =>
    mode === "2"
      ? "Each image must be rendered as a comic strip of exactly 2 side-by-side panels with clear panel borders, showing two consecutive micro-moments of this scene, read from left to right. "
      : mode === "3"
        ? "Each image must be rendered as a vertical comic strip of exactly 3 stacked panels with clear panel borders, telling three consecutive micro-moments of this scene from top to bottom. "
        : mode === "4"
          ? "Each image must be rendered as a 2x2 comic grid of exactly 4 panels with clear panel borders, read in horizontal order (top-left, top-right, bottom-left, bottom-right), showing four consecutive micro-moments of this scene. "
          : "";
// Lingue della storia + TTS (voci Piper installate sul Mac). SW e NS
// condividono la base; SW ha anche il russo, NS anche portoghese e finlandese.
const STORY_LANGS = [
  ["it", "🇮🇩 Italiano"],
  ["es", "🇪🇸 Español"],
  ["en", "🇬🇧 English"],
  ["fr", "🇫🇷 Français"],
  ["nl", "🇳🇱 Nederlands"],
  ["ca", "🗣️ Català"],
  ["uk", "🇺🇦 Українська"],
];
const LANG_NAMES = {
  it: "Italian", es: "Spanish", en: "English", fr: "French",
  nl: "Dutch", ca: "Catalan", uk: "Ukrainian", ru: "Russian",
  pt: "Portuguese", fi: "Finnish",
};
// Il gateway tronca le risposte oltre il limite di lunghezza e aggiunge
// un avviso: se lo vediamo, la traduzione va annullata prima del PUT.
const TRUNCATED_RE = /risposta troncata|scrivi\s+["']continua["']/i;

// Divide la storia in blocchi ~1200 caratteri sui confini di paragrafo,
// cosi' la traduzione a pezzetti non sfora il limite di lunghezza.
function splitStoryChunks(text, maxLen) {
  const parts = String(text).split(/\n{2,}/);
  const chunks = [];
  let cur = "";
  for (const p of parts) {
    const piece = p.trim();
    if (!piece) continue;
    if (cur && cur.length + piece.length + 2 > maxLen) {
      chunks.push(cur);
      cur = piece;
    } else {
      cur = cur ? cur + "\n\n" + piece : piece;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

const CHAT_ID_KEY = "dv_story_chat_id";
const MAX_PROMPT_CHARS = 4000;

// Ricette di stile rapide per la rigenerazione V2+: chip che riempiono
// l'input di stile extra (etichetta IT, prompt EN per il planner).
const REG_STYLE_PRESETS = [
  ["💧 Acquerello", "soft watercolor illustration"],
  ["✏️ Matita colorata", "colored pencil drawing"],
  ["🐱 Cartoon manga", "clean cartoon manga style"],
  ["📷 Fotorealistico", "photorealistic, cinematic lighting"],
];

// Preset di stile base del gateway (F3, lato server):
// - sw_kids: cartoon storybook per bambini (Story Whisper)
// - ns_free: illustrazione artistica per pubblici adulti (Night Story)
// La rigenerazione segue per default l'agente della storia, ma il
// selettore permette di cambiarlo per testare i comportamenti.
const NS_AGENT = "Night Story";
const storyPreset = (agent) => (agent === NS_AGENT ? "ns_free" : "sw_kids");
const PRESET_CLAUSES = {
  sw_kids: "a consistent family-friendly storybook style. ",
  ns_free: "a consistent artistic illustration style for mature audiences. ",
};

function newChatId() {
  return Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000;
}

function getChatId() {
  try {
    const stored = window.localStorage.getItem(CHAT_ID_KEY);
    if (stored) return parseInt(stored, 10);
    const newId = Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000;
    window.localStorage.setItem(CHAT_ID_KEY, String(newId));
    return newId;
  } catch (e) {
    return Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000;
  }
}

function formatSeconds(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + String(s % 60).padStart(2, "0") + " s";
}

export default function StoriesTab({ idToken }) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState("");
  const [imageCount, setImageCount] = useState(3);
  // Opzioni del box Audio di LeleAdmin, portate qui: agente (anche
  // Night Story), TTS opzionale, filtro kids, genere NS, stile extra
  // e modello planner della CREAZIONE (prima era fisso qwen2.5).
  const [storyAgent, setStoryAgent] = useState(NS_AGENT);
  const [wantsTts, setWantsTts] = useState(true);
  // Lingua della storia e dell'audio (selettore bandierina accanto al TTS).
  const [storyLang, setStoryLang] = useState("es");
  const [storyKids, setStoryKids] = useState(false);
  const [storyGenre, setStoryGenre] = useState("Random");
  const [storyStyle, setStoryStyle] = useState("");
  const [storyModel, setStoryModel] = useState("mistral");
  const [plannerModel, setPlannerModel] = useState("mistral");
  // Fumettatura deliberata: 2 pannelli affiancati, 3 in colonna,
  // 4 in griglia 2x2 (nata dal "bug figo" di mistral).
  const [storyStrip, setStoryStrip] = useState("");
  // Nuovo contesto: se attivo, ogni storia parte con un chat_id nuovo
  // (l'agente non vede le storie precedenti e non ricicla i personaggi).
  // Se spento, usa l'ID persistente dell'account (risolto server-side per utenti autenticati).
  const [freshStory, setFreshStory] = useState(false);
  const [accountChatId, setAccountChatId] = useState(null);
  // Personaggio fisso della creazione (fase 2/3): nome+descrizione entrano
  // nel prompt dell'agente e del planner, la foto guida le scene via img2img.
  const [storyPersId, setStoryPersId] = useState("");
  const [persStrength, setPersStrength] = useState(0.35);
  // Rigenerazione illustrazioni come nuova versione della stessa storia.
  const [regModel, setRegModel] = useState("mistral");
  const [regStyle, setRegStyle] = useState("");
  // regCount = "" significa "come la versione esistente" (default).
  const [regCount, setRegCount] = useState("");
  const [regFormat, setRegFormat] = useState("1024x768");
  const [regSteps, setRegSteps] = useState(5);
  // regPreset = "" significa "come la storia" (sw_kids per Story Whisper,
  // ns_free per Night Story), altrimenti override esplicito per test.
  const [regPreset, setRegPreset] = useState("");
  const [activeVersion, setActiveVersion] = useState(null);
  // 📖 Crea fumetto PDF: opzioni di composizione on-demand.
  const [comicLayout, setComicLayout] = useState("pages");
  const [comicFormat, setComicFormat] = useState("landscape");
  const [comicCaptions, setComicCaptions] = useState(true);
  // Estrai narrazione: estratto del testo della storia accanto a ogni
  // immagine nel PDF (deterministico, lato server).
  const [comicNarration, setComicNarration] = useState(false);
  // Mappa indice-scena -> incluso; assente = incluso (default tutte).
  const [comicScenes, setComicScenes] = useState({});
  const [comicBusy, setComicBusy] = useState(false);
  // Progress della rigenerazione: {done, total} per la barra, e messaggio
  // di fine che resta visibile anche dopo il busy.
  const [regProgress, setRegProgress] = useState(null);
  const [regDone, setRegDone] = useState("");
  // F4-B/C: formato e step delle illustrazioni.
  const [imageFormat, setImageFormat] = useState("1024x768");
  const [imageSteps, setImageSteps] = useState(5);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");

  // Storia corrente (appena generata o aperta dallo storico).
  const [current, setCurrent] = useState(null);

  // Storico.
  const [stories, setStories] = useState([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");

  const objectUrlsRef = useRef([]);

  // Recupera il chat_id personale dal gateway; il proprietario effettivo
  // viene comunque sempre determinato lato server dal token Google.
  useEffect(() => {
    if (!idToken) {
      setAccountChatId(null);
      return;
    }
    let cancelled = false;
    apiJson(idToken, "/api/users/me", {}, 30000)
      .then((data) => {
        if (!cancelled) setAccountChatId(Number(data.chat_id) > 0 ? Number(data.chat_id) : null);
      })
      .catch(() => {
        if (!cancelled) setAccountChatId(null);
      });
    return () => { cancelled = true; };
  }, [idToken]);

  // Timer dei secondi di elaborazione dell'immagine corrente.
  const [imgStart, setImgStart] = useState(null);
  const [imgElapsed, setImgElapsed] = useState(0);

  // PERSONAGGI (fase 1): foto + nome + descrizione caricati dall'utente.
  const [personaggi, setPersonaggi] = useState([]);
  const [persLoading, setPersLoading] = useState(false);
  const [persError, setPersError] = useState("");
  const [persThumbs, setPersThumbs] = useState({});
  const [persName, setPersName] = useState("");
  const [persDesc, setPersDesc] = useState("");
  const [persFile, setPersFile] = useState(null);
  const [persBusy, setPersBusy] = useState(false);
  const persFileRef = useRef(null);

  // Rilascio degli objectURL quando il tab si smonta.
  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.length = 0;
    };
  }, []);

  // Contatore live 1s mentre il Mac genera l'immagine corrente.
  useEffect(() => {
    if (imgStart == null) return;
    const update = () => setImgElapsed(Math.floor((Date.now() - imgStart) / 1000));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [imgStart]);

  const trackUrl = (url) => {
    objectUrlsRef.current.push(url);
    return url;
  };

  const loadStories = useCallback(async () => {
    if (!idToken) return;
    setListLoading(true);
    setListError("");
    try {
      const data = await apiJson(idToken, "/api/admin/stories", {}, 60000);
      setStories(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      setListError(err.message || String(err));
    } finally {
      setListLoading(false);
    }
  }, [idToken]);

  useEffect(() => {
    loadStories();
  }, [loadStories]);

  // PERSONAGGI: lista con miniature (blob privati con Bearer).
  const loadPersonaggi = useCallback(async () => {
    if (!idToken) return;
    setPersLoading(true);
    setPersError("");
    try {
      const data = await apiJson(idToken, "/api/admin/personaggi", {}, 60000);
      const items = Array.isArray(data.items) ? data.items : [];
      setPersonaggi(items);
      const nextThumbs = {};
      await Promise.all(items.map(async (p) => {
        if (!p.has_image) return;
        try {
          nextThumbs[p.id] = trackUrl(
            await authBlobUrl(idToken, "/api/admin/personaggi/" + p.id + "/image")
          );
        } catch (e) {
          /* thumb fallita: la card resta senza anteprima */
        }
      }));
      setPersThumbs(nextThumbs);
    } catch (err) {
      setPersError(err.message || String(err));
    } finally {
      setPersLoading(false);
    }
  }, [idToken]);

  useEffect(() => {
    loadPersonaggi();
  }, [loadPersonaggi]);

  async function createPersonaggio(event) {
    event.preventDefault();
    if (!idToken || persBusy) return;
    if (!persName.trim()) {
      setPersError("Dai un nome al personaggio.");
      return;
    }
    if (!persFile) {
      setPersError("Scegli una foto per il personaggio.");
      return;
    }
    setPersBusy(true);
    setPersError("");
    try {
      const body = new FormData();
      body.append("nome", persName.trim());
      body.append("descrizione", persDesc.trim());
      body.append("image", persFile);
      await apiJson(idToken, "/api/admin/personaggi", { method: "POST", body }, 120000);
      setPersName("");
      setPersDesc("");
      setPersFile(null);
      if (persFileRef.current) persFileRef.current.value = "";
      await loadPersonaggi();
    } catch (err) {
      setPersError(err.message || String(err));
    } finally {
      setPersBusy(false);
    }
  }

  async function deletePersonaggio(item, event) {
    event.preventDefault();
    event.stopPropagation();
    try {
      await apiJson(idToken, "/api/admin/personaggi/" + item.id, { method: "DELETE" }, 60000);
      await loadPersonaggi();
    } catch (err) {
      setPersError(err.message || String(err));
    }
  }

  const openStory = useCallback(async (item) => {
    setError("");
    setStage("");
    setActiveVersion(null);
    try {
      const data = await apiJson(
        idToken,
        "/api/admin/stories/" + encodeURIComponent(item.story_id),
        {},
        60000
      );

      const scenes = await Promise.all(
        (data.scenes || []).map(async (scene) => {
          let src = "";
          if (scene.job_id) {
            try {
              src = trackUrl(
                await authBlobUrl(
                  idToken,
                  "/api/admin/stories/" + encodeURIComponent(item.story_id) +
                    "/scenes/" + encodeURIComponent(scene.job_id) + "/image"
                )
              );
            } catch (e) {
              // Immagine ripulita dalla history: la scena resta senza anteprima.
            }
          }
          return { ...scene, src, status: "Pronta" };
        })
      );

      let audioUrl = "";
      if (data.has_audio) {
        try {
          audioUrl = trackUrl(
            await authBlobUrl(
              idToken,
              "/api/admin/stories/" + encodeURIComponent(item.story_id) + "/audio"
            )
          );
        } catch (e) {
          /* audio non disponibile: la storia resta leggibile */
        }
      }

      setCurrent({
        story_id: item.story_id,
        prompt: data.prompt || item.prompt,
        text: data.text || "",
        agent: data.agent || STORY_AGENT,
        narrator_model: data.narrator_model || "",
        audioUrl,
        scenes,
        createdAt: data.created_at,
        language: data.language || "it",
        story_bible: data.story_bible || null,
      });

      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      setError(err.message || String(err));
    }
  }, [idToken]);

  const deleteStory = useCallback(async (item, event) => {
    event.stopPropagation();
    try {
      await apiJson(
        idToken,
        "/api/admin/stories/" + encodeURIComponent(item.story_id),
        { method: "DELETE" },
        60000
      );
      setCurrent((c) => (c && c.story_id === item.story_id ? null : c));
      loadStories();
    } catch (err) {
      setListError(err.message || String(err));
    }
  }, [idToken, loadStories]);

  // Controllo dello stato di un job con retry (rete/Cloudflare instabili).
  // F2: implementazione condivisa in src/lib/imageJobs.js.
  const fetchJobStatus = useCallback(
    (jobId) =>
      fetchJobStatusWithRetry(idToken, jobId, {
        onRetry: (attempt, attempts) =>
          setStage(
            "🔄 Connessione temporaneamente interrotta — nuovo tentativo " +
              attempt + "/" + attempts + "…"
          ),
      }),
    [idToken]
  );

  async function generateStory(event) {
    event.preventDefault();

    if (!idToken || busy) return;
    if (!prompt.trim()) {
      setError(t("storiesTab.ideaRequired"));
      return;
    }

    setBusy(true);
    setError("");
    setStage("");
    setCurrent(null);

    const chatId = freshStory ? newChatId() : getChatId();
    const storyPers = storyPersId
      ? personaggi.find((p) => String(p.id) === String(storyPersId)) || null
      : null;
    const persClause = storyPers
      ? 'Il protagonista assoluto della storia e’ "' + String(storyPers.nome || "").trim() + '"' +
        (storyPers.descrizione ? ": " + String(storyPers.descrizione).slice(0, 400) : "") +
        ". Rappresentalo fedelmente in ogni scena. "
      : "";
    const langClause = storyLang !== "it"
      ? "Write the story in " + (LANG_NAMES[storyLang] || storyLang) + ". "
      : "";
    let storyText = "";
    let storyBible = null;
    let audioFilename = "";
    let savedStoryId = "";

    try {
      // ------------------------------------------------------
      // 1. Storia + TTS dall'agente selezionato (via /api/chat).
      // ------------------------------------------------------
      setStage("🌈 " + storyAgent + " scrive la storia" + (wantsTts ? " (testo + audio)" : "") + "…");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 310000);
      let storyData;
      try {
        const res = await fetch(`${API}/api/chat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + idToken,
          },
          signal: controller.signal,
          body: JSON.stringify({
            agent: storyAgent,
            prompt: (wantsTts ? "audio e testo " : "") + langClause + persClause + prompt.trim(),
            chat_id: chatId,
            language: storyLang,
            model: storyModel,
            fresh_context: freshStory,
            ...(storyAgent === NS_AGENT && { character: toNightStoryCharacter(storyGenre) }),
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
        storyData = await res.json();
      } finally {
        clearTimeout(timer);
      }

      storyText = String(storyData.answer || "").trim();
      if (!storyText) throw new Error(storyAgent + " non ha risposto.");
      const audioPath = String(storyData.audio_path || storyData.audio || "").trim();
      audioFilename = audioPath.split(/[\\/]/).pop() || "";

      let audioUrl = "";
      if (audioFilename) {
        audioUrl =
          `${API}/api/chat/tts/` +
          encodeURIComponent(storyAgent) +
          "/" +
          encodeURIComponent(audioFilename);
      }

      setCurrent({
        story_id: null,
        prompt: prompt.trim(),
        text: storyText,
        agent: storyAgent,
        narrator_model: storyModel,
        audioUrl,
        story_bible: null,
        scenes: [],
        createdAt: Date.now() / 1000,
      });

      // Salva subito testo e audio: un errore successivo sulle immagini
      // non deve cancellare la storia dalla Gallery.
      setStage("💾 Salvo subito testo e audio nello storico…");
      const saved = await apiJson(idToken, "/api/admin/stories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: prompt.trim(),
          text: storyText,
          agent: storyAgent,
          chat_id: Number(storyData.chat_id || (freshStory ? chatId : accountChatId || chatId)),
          audio_filename: audioFilename,
          language: storyLang,
          narrator_model: storyModel,
          story_bible: null,
          scenes: [],
        }),
      });
      savedStoryId = String(saved.story_id || "");
      if (!savedStoryId) throw new Error("La storia è stata generata ma il gateway non ha restituito story_id per salvarla.");
      setCurrent((c) => c ? { ...c, story_id: savedStoryId } : c);
      await loadStories();

      // ------------------------------------------------------
      // 2. Pianificazione scene STATELESS (planStoryScenes condivisa:
      //    lotti di 3, retry + repair, fallback mistral → qwen2.5).
      // ------------------------------------------------------
      // Explicit user visual style wins over automatic genre/kids art direction.
      // This only affects image planning, never the narrative prompt from step 1.
      const kidsMode = storyAgent === STORY_AGENT && storyKids;
      const genre = storyAgent === NS_AGENT ? String(storyGenre || "Random").trim() : "";
      const lockedStyle = String(storyStyle || "").trim().slice(0, 500);
      const automaticArtDirection = kidsMode
        ? "Keep every scene safe and suitable for young children: wholesome content, no violence, no scary or adult content. "
        : genre
          ? 'The story genre is "' + genre + '"; preserve its narrative themes without imposing a visual medium. '
          : "";
      const artDirection = (
        lockedStyle
          ? automaticArtDirection
          : kidsMode
            ? "Every image prompt must enforce a colorful cartoon storybook illustration style suitable for young children: safe, wholesome, no violence, no scary or adult content, friendly rounded shapes, bright cheerful lighting. "
            : genre
              ? 'Every image prompt must follow an artistic illustration style that matches the story genre "' + genre + '" (mature audiences, never a children style). '
              : ""
      ) +
        stripClause(storyStrip) +
        (storyPers
          ? 'The recurring character "' + String(storyPers.nome || "").trim() + '"' +
            (storyPers.descrizione ? " (" + String(storyPers.descrizione).slice(0, 300) + ")" : "") +
            " must appear consistently and recognizably in every scene, keeping the same look. "
          : "");
      const styleExtra = !lockedStyle && storyStyle.trim()
        ? "Additional art direction from the user to apply to every scene: " + storyStyle.trim().slice(0, 500) + ". "
        : "";
      const planResult = await planStoryScenes({
        idToken,
        storyText,
        imageCount,
        artDirection,
        styleExtra,
        lockedStyle,
        styleClause: lockedStyle
          ? "The mandatory user-selected visual style is authoritative; do not introduce or mix any other visual style. "
          : undefined,
        model: plannerModel,
        buildBible: true,
        consistencyCheck: true,
        returnMetadata: true,
        onStatus: (s) => {
          if (s.kind === "batch") {
            setStage("🧠 Ollama seleziona le scene 👨🏽‍🎨" + s.from + "-" + s.to + " di " + s.total + "… (" + s.model + ")");
          } else if (s.kind === "repair") {
            setStage("🧠 Correzione del formato JSON… ⏳ (" + s.model + ")");
          } else if (s.kind === "bible") {
            setStage("📘 Creo la Story Bible… (" + s.model + ")");
          } else if (s.kind === "consistency") {
            setStage("🔎 Controllo continuità e fedeltà alla storia…");
          } else if (s.kind === "consistency_done") {
            setStage("🔎 Controllo completato: " + s.corrected + " correzioni.");
          } else if (s.kind === "warning") {
            setStage("⚠️ " + s.message);
          }
        },
      });

      storyBible = planResult.storyBible;
      const scenes = planResult.scenes;
      const consistencyWarnings = planResult.warnings || [];
      setCurrent((c) => c ? { ...c, story_bible: storyBible, consistency_warnings: consistencyWarnings } : c);

      // ------------------------------------------------------
      // Tutte le scene in UI SUBITO dopo la pianificazione
      // (come LeleAdmin): si vedono i 12 titoli in griglia, poi
      // ogni card passa da "In attesa" a "In coda…" → "Pronta".
      // ------------------------------------------------------
      setCurrent((c) =>
        c ? { ...c, scenes: scenes.map((s) => ({ ...s, src: "", status: "In attesa" })) } : c
      );
      setStage(
        "✍️ Piano pronto: " + scenes.length + " scene selezionate " +
        "(planner: " + plannerModel + " · " + Math.max(1, Math.min(15, Number(imageSteps) || 5)) + " step) — inizio illustrazioni…"
      );

      // ------------------------------------------------------
      // 3. Libero la RAM di Ollama prima del loop immagini.
      // ------------------------------------------------------
      try {
        setStage("🧹 Libero la RAM usata da Ollama prima delle immagini…");
        await unloadOllama(idToken);
      } catch (e) {
        /* non blocca le illustrazioni */
      }

      // ------------------------------------------------------
      // 4. Loop immagini: un job per volta, pausa 12s, 1 retry.
      // ------------------------------------------------------
      // Personaggio selezionato: scarica la foto UNA sola volta e usala
      // come guida img2img per ogni scena (stessa coda e stesso polling).
      let persBlob = null;
      if (storyPers && storyPers.has_image) {
        setStage("🎭 Scarico la foto del personaggio " + storyPers.nome + "…");
        const persRes = await fetch(`${API}/api/admin/personaggi/${encodeURIComponent(storyPers.id)}/image`, {
          headers: { Authorization: "Bearer " + idToken },
        });
        if (persRes.ok) {
          persBlob = await persRes.blob();
        } else {
          setStage("⚠️ Foto del personaggio non disponibile: scene in modalita testo-immagine normale…");
        }
      }
      const sceneRetried = new Set();
      const doneScenes = [];

      for (let index = 0; index < scenes.length; index += 1) {
        const scene = scenes[index];
        const sceneNumber = index + 1;
        const total = scenes.length;
        let imageStage = "avvio immagine " + sceneNumber + "/" + total;

        setStage("🎨 Immagine " + sceneNumber + "/" + total + ": " + scene.title + " — in coda…");
        setCurrent((c) =>
          c ? { ...c, scenes: (c.scenes || []).map((s, i) =>
            i === index ? { ...s, status: "In coda…" } : s) } : c
        );

        try {
          // F3: lo stile "storia per bambini" è applicato anche dal
          // gateway via preset sw_kids, oltre che dal prompt planner.
          // F4-B/C: formato e step selezionati dall'utente.
          const [fmtWidth, fmtHeight] = String(imageFormat || "1024x768")
            .split("x")
            .map(Number);
          const sceneSteps = Math.max(1, Math.min(15, Number(imageSteps) || 5));
          const jobId = persBlob
            ? await createImg2ImgJob(idToken, persBlob, scene.prompt, {
                width: fmtWidth,
                height: fmtHeight,
                steps: sceneSteps,
                strength: persStrength,
              })
            : await createImageJob(idToken, scene.prompt, {
                // The gateway preset can impose a conflicting visual medium.
                preset: lockedStyle ? "" : (kidsMode ? "sw_kids" : (genre ? "ns_free" : "")),
                width: fmtWidth,
                height: fmtHeight,
                steps: sceneSteps,
              });

          const sceneStart = Date.now();
          setImgStart(sceneStart);

          imageStage = "controllo stato immagine " + sceneNumber + "/" + total;
          const result = await waitForImageResult(idToken, jobId, {
            fetchStatus: () => fetchJobStatus(jobId),
            onProgress: (status) => {
              setStage(
                "🎨 Immagine " + sceneNumber + "/" + total + " (" + scene.title + "): " +
                (status === "running" || status === "processing" ? "generazione in corso" : "in coda") + "…"
              );
              setCurrent((c) =>
                c ? { ...c, scenes: (c.scenes || []).map((s, i) =>
                  i === index ? { ...s, status: "Generazione…" } : s) } : c
              );
            },
          });

          imageStage = "download immagine " + sceneNumber + "/" + total;
          const src = resultToDataUrl(result);

          const sceneSeconds = Math.round((Date.now() - sceneStart) / 1000);
          setImgStart(null);
          doneScenes.push({ ...scene, job_id: jobId, src, seconds: sceneSeconds, status: "Pronta" });
          setStage("✅ Immagine " + sceneNumber + "/" + scenes.length + " pronta in " + formatSeconds(sceneSeconds) + ".");
          setCurrent((c) =>
            c ? { ...c, scenes: (c.scenes || []).map((s, i) =>
              i === index
                ? { ...s, job_id: jobId, src, seconds: sceneSeconds, status: "Pronta" }
                : s) } : c
          );

          if (index < scenes.length - 1) {
            setStage("⏳ Pausa 7s prima dell'immagine successiva (libero la RAM del Mac)…");
            await sleep(7000);
          }
        } catch (err) {
          setImgStart(null);
          if (err.status === 401 || err.status === 403) {
            setError(err.message);
            setBusy(false);
            return;
          }
          if (!sceneRetried.has(sceneNumber)) {
            sceneRetried.add(sceneNumber);
            setStage("🔄 Errore di rete sull'immagine " + sceneNumber + "/" + scenes.length + " — attendo 30s e riprovo la scena…");
            setCurrent((c) =>
              c ? { ...c, scenes: (c.scenes || []).map((s, i) =>
                i === index ? { ...s, status: "Riprovo…" } : s) } : c
            );
            await sleep(30000);
            index -= 1;
            continue;
          }
          // Secondo fallimento: la sequenza si ferma, ma testo+audio restano.
          setError(
            t("storiesTab.imageError", { n: sceneNumber, total: scenes.length, title: scene.title, stage: imageStage, message: err.message || t("storiesTab.unknownError") })
          );
          setCurrent((c) =>
            c ? { ...c, scenes: (c.scenes || []).map((s, i) =>
              i === index ? { ...s, status: "Errore" } : s) } : c
          );
          break;
        }
      }

      // ------------------------------------------------------
      // 5. Aggiorna la storia già salvata con le illustrazioni riuscite.
      // ------------------------------------------------------
      if (savedStoryId) {
        setStage("💾 Aggiorno lo storico con le illustrazioni…");
        try {
          await apiJson(idToken, "/api/admin/stories/" + encodeURIComponent(savedStoryId), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              prompt: prompt.trim(),
              text: storyText,
              agent: storyAgent,
              audio_filename: audioFilename,
              language: storyLang,
              narrator_model: storyModel,
              story_bible: storyBible,
              scenes: doneScenes.map((s) => ({
                title: s.title,
                prompt: s.prompt,
                job_id: s.job_id,
                seconds: s.seconds,
                version: 1,
                planner: plannerModel,
                style_prompt: "",
              })),
            }),
          });
          await loadStories();
        } catch (err) {
          setError((prev) => (prev ? prev + " · " : "") + t("storiesTab.savedButIllustrationsFailed", { message: err.message || err }));
          await loadStories();
        }
      }

      setStage(consistencyWarnings.length
        ? "⚠️ Storia completata. Controllo coerenza: " + consistencyWarnings.join(" · ")
        : "✅ Storia completata.");
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
      setImgStart(null);
    }
  }

  // 🔁 Rigenera le illustrazioni della storia aperta come NUOVA VERSIONE:
  // stessa storia (testo invariato), nuova selezione scene con modello
  // Ollama a scelta (e un prompt di stile extra opzionale per Z-Image-Turbo),
  // nuovo loop immagini. Le versioni si affiancano nella stessa storia e
  // si scelgono coi badge V1/V2/… — le scene restano nel DB tutte insieme.
  // Il preset di stile base segue l'agente della storia (ns_free per
  // Night Story, sw_kids per Story Whisper), con override dal selettore.
  async function regenerateIllustrations(event) {
    event.preventDefault();
    if (!current?.story_id || !current?.text) return;
    setBusy(true);
    setError("");
    setImgStart(null);
    setRegProgress(null);
    setRegDone("");
    try {
      const storyText = current.text;
      const oldScenes = current.scenes || [];
      const nextVersion =
        oldScenes.reduce(
          (max, s) => Math.max(max, Number(s?.version) || 1),
          0
        ) + 1;
      // Numero di immagini: selettore dedicato, default "come V1".
      const imageN = Math.max(
        1,
        Math.min(12, Number(regCount) || oldScenes.length || imageCount)
      );
      // Preset di stile base: default = quello dell'agente della storia.
      const preset = regPreset || storyPreset(current.agent);

      // 1. Pianificazione scene con modello selezionabile.
      const regStyleLock = String(regStyle || "").trim().slice(0, 500);
      const planResult = await planStoryScenes({
        idToken,
        storyText,
        imageCount: imageN,
        storyBible: current.story_bible || null,
        buildBible: true,
        consistencyCheck: true,
        returnMetadata: true,
        styleExtra: regStyleLock ? "" : (regStyle ? "Additional style requirements: " + regStyle.trim() + ". " : ""),
        lockedStyle: regStyleLock,
        styleClause: regStyleLock
          ? "The mandatory user-selected visual style is authoritative; do not introduce or mix any other visual style. "
          : (PRESET_CLAUSES[preset] || PRESET_CLAUSES.sw_kids),
        model: regModel,
        onStatus: (s) => {
          if (s.kind === "batch") {
            setStage("🔁 V" + nextVersion + " — Ollama (" + s.model + ") seleziona le scene " + s.from + "-" + s.to + " di " + s.total + "…");
          } else if (s.kind === "repair") {
            setStage("🔁 V" + nextVersion + " — Correzione del formato JSON… (" + s.model + ")");
          } else if (s.kind === "bible") {
            setStage("📘 V" + nextVersion + " — Creo la Story Bible… (" + s.model + ")");
          } else if (s.kind === "consistency") {
            setStage("🔎 V" + nextVersion + " — Controllo continuità e fedeltà…");
          } else if (s.kind === "warning") {
            setStage("⚠️ " + s.message);
          }
        },
      });

      const scenes = planResult.scenes;
      const storyBible = planResult.storyBible;
      const consistencyWarnings = planResult.warnings || [];
      setCurrent((c) => c ? { ...c, story_bible: storyBible, consistency_warnings: consistencyWarnings } : c);

      // ------------------------------------------------------
      // Tutte le scene della nuova versione in UI SUBITO
      // (come LeleAdmin): titoli V{nextVersion} visibili da
      // subito, poi ogni card "In attesa" → "Pronta".
      // ------------------------------------------------------
      setCurrent((c) =>
        c ? { ...c, scenes: [
          ...(c.scenes || []).filter((s) => (Number(s?.version) || 1) !== nextVersion),
          ...scenes.map((s, i) => ({ ...s, src: "", status: "In attesa", version: nextVersion, regIndex: i })),
        ] } : c
      );
      setActiveVersion(nextVersion);
      setStage(
        "✍️ V" + nextVersion + " — piano pronto: " + scenes.length + " scene selezionate " +
        "(planner: " + regModel + " · " + Math.max(1, Math.min(15, Number(regSteps) || 5)) + " step) — inizio illustrazioni…"
      );

      // 2. Libero la RAM di Ollama prima delle immagini.
      try {
        setStage("🧹 Libero la RAM usata da Ollama prima delle immagini…");
        await unloadOllama(idToken);
      } catch (e) {
        /* non blocca le illustrazioni */
      }

      // 3. Loop immagini (stessa logica collaudata di generateStory),
      //    con formato e step propri del pannello di rigenerazione.
      const sceneRetried = new Set();
      const doneScenes = [];
      for (let index = 0; index < scenes.length; index += 1) {
        const scene = scenes[index];
        const sceneNumber = index + 1;
        const total = scenes.length;
        let imageStage = "avvio immagine " + sceneNumber + "/" + total;
        setStage("🔁 V" + nextVersion + " — Immagine " + sceneNumber + "/" + total + ": " + scene.title + " — in coda…");
        setCurrent((c) =>
          c ? { ...c, scenes: (c.scenes || []).map((s) =>
            (Number(s?.version) || 1) === nextVersion && s.regIndex === index
              ? { ...s, status: "In coda…" } : s) } : c
        );
        try {
          const [fmtWidth, fmtHeight] = String(regFormat || "1024x768")
            .split("x")
            .map(Number);
          const sceneSteps = Math.max(1, Math.min(15, Number(regSteps) || 5));
          const jobId = await createImageJob(idToken, scene.prompt, {
            preset: regStyleLock ? "" : preset,
            width: fmtWidth,
            height: fmtHeight,
            steps: sceneSteps,
          });
          const sceneStart = Date.now();
          setImgStart(sceneStart);
          imageStage = "controllo stato immagine " + sceneNumber + "/" + total;
          const result = await waitForImageResult(idToken, jobId, {
            fetchStatus: () => fetchJobStatus(jobId),
            onProgress: (status) => {
              setStage(
                "🔁 V" + nextVersion + " — Immagine " + sceneNumber + "/" + total + " (" + scene.title + "): " +
                (status === "running" || status === "processing" ? "generazione in corso" : "in coda") + "…"
              );
              setCurrent((c) =>
                c ? { ...c, scenes: (c.scenes || []).map((s) =>
                  (Number(s?.version) || 1) === nextVersion && s.regIndex === index
                    ? { ...s, status: "Generazione…" } : s) } : c
              );
            },
          });
          imageStage = "download immagine " + sceneNumber + "/" + total;
          const src = resultToDataUrl(result);
          const sceneSeconds = Math.round((Date.now() - sceneStart) / 1000);
          setImgStart(null);
          doneScenes.push({
            ...scene,
            job_id: jobId,
            src,
            seconds: sceneSeconds,
            status: "Pronta",
            version: nextVersion,
            planner: regModel,
            style_prompt: regStyle.trim(),
          });
          setRegProgress({ done: doneScenes.length, total: scenes.length });
          setCurrent((c) =>
            c ? { ...c, scenes: (c.scenes || []).map((s) =>
              (Number(s?.version) || 1) === nextVersion && s.regIndex === index
                ? { ...s, job_id: jobId, src, seconds: sceneSeconds, status: "Pronta" }
                : s) } : c
          );
          if (index < scenes.length - 1) {
            setStage("⏳ Pausa di 7s prima dell'immagine successiva…");
            await sleep(7000);
          }
        } catch (err) {
          setImgStart(null);
          if (err.status === 401 || err.status === 403) {
            setError(err.message);
            setBusy(false);
            return;
          }
          if (!sceneRetried.has(sceneNumber)) {
            sceneRetried.add(sceneNumber);
            setStage("🔄 Errore di rete sull'immagine " + sceneNumber + "/" + scenes.length + " — attendo 30s e riprovo la scena…");
            setCurrent((c) =>
              c ? { ...c, scenes: (c.scenes || []).map((s) =>
                (Number(s?.version) || 1) === nextVersion && s.regIndex === index
                  ? { ...s, status: "Riprovo…" } : s) } : c
            );
            await sleep(30000);
            index -= 1;
            continue;
          }
          setError(
            t("storiesTab.imageError", { n: sceneNumber, total: scenes.length, title: scene.title, stage: imageStage, message: err.message || t("storiesTab.unknownError") })
          );
          setCurrent((c) =>
            c ? { ...c, scenes: (c.scenes || []).map((s) =>
              (Number(s?.version) || 1) === nextVersion && s.regIndex === index
                ? { ...s, status: "Errore" } : s) } : c
          );
          break;
        }
      }

      // 4. Persistenza: affianca le nuove scene alle vecchie versioni.
      if (doneScenes.length) {
        setStage("💾 Aggiorno lo storico con le illustrazioni V" + nextVersion + "…");
        const oldKept = (current.scenes || []).filter(
          (s) => (Number(s?.version) || 1) !== nextVersion
        );
        await apiJson(idToken, "/api/admin/stories/" + encodeURIComponent(current.story_id), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: current.prompt || "",
            text: storyText,
            agent: current.agent || STORY_AGENT,
            audio_filename: current.audio_filename || "",
            language: current.language || "it",
            narrator_model: current.narrator_model || "",
            story_bible: storyBible,
            scenes: [...oldKept, ...doneScenes].map((s) => ({
              title: s.title,
              prompt: s.prompt,
              job_id: s.job_id,
              seconds: s.seconds,
              version: Number(s?.version) || 1,
              planner: s.planner || "",
              style_prompt: s.style_prompt || "",
            })),
          }),
        });
        setCurrent((c) =>
          c ? { ...c, scenes: [...oldKept, ...doneScenes.map((s) => ({ ...s }))] } : c
        );
        setActiveVersion(nextVersion);
        await loadStories();
        const doneMsg = consistencyWarnings.length
          ? "⚠️ Versione V" + nextVersion + " pronta. " + consistencyWarnings.join(" · ")
          : "✅ Versione V" + nextVersion + " pronta (" + doneScenes.length + " illustrazioni con " + regModel + ", preset " + preset + ").";
        setStage(doneMsg);
        setRegDone(doneMsg);
      } else {
        setStage("⏹ Nessuna illustrazione generata per V" + nextVersion + ".");
      }
    } catch (err) {
      setRegDone("");
      setError(err.message || String(err));
    } finally {
      setBusy(false);
      setImgStart(null);
    }
  }

  // 🌍 Traduzione della storia aperta: l'agente riscrive il testo
  // nella lingua scelta, A BLOCCHI di ~1200 caratteri (ogni blocco con
  // chat_id fresco, cosi' la memoria non inquina e il gateway non tronca),
  // poi un colpo "audio e testo" fa l'eco esatta del testo tradotto per
  // generare il nuovo ogg. Se una qualunque risposta e' troncata, si
  // interrompe PRIMA del PUT: la storia originale resta intatta.
  // Le illustrazioni restano invariate; il PUT aggiorna testo, audio
  // e language.
  async function translateStory(lang) {
    if (!current?.story_id || !current?.text || busy) return;
    if ((current.language || "it") === lang) return;
    setBusy(true);
    setError("");
    const agent = current.agent || STORY_AGENT;
    const langName = LANG_NAMES[lang] || lang;
    const callChat = async (prompt) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 310000);
      try {
        const res = await fetch(`${API}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            agent,
            prompt,
            chat_id: newChatId(),
            language: lang,
          }),        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      // 1. Traduzione a blocchi: nessun limite di lunghezza.
      const chunks = splitStoryChunks(current.text, 1200);
      const out = [];
      for (let i = 0; i < chunks.length; i++) {
        setStage("🌍 Traduco la storia in " + langName + " (parte " + (i + 1) + "/" + chunks.length + ")…");
        const data = await callChat(
          "Translate the story part below into " + langName +
          ". Output ONLY the translation, no comments, no quotes around it. Story part:\n\n" + chunks[i]
        );
        const piece = String(data.answer || "").trim().replace(/^["“”']+|["“”']+$/g, "");
        if (!piece) throw new Error("L'agente non ha risposto alla parte " + (i + 1) + ".");
        if (TRUNCATED_RE.test(piece)) {
          throw new Error("Traduzione troncata dal gateway (parte " + (i + 1) + "): annullata, la storia originale resta intatta.");
        }
        out.push(piece);
      }
      const newText = out.join("\n\n");
      // 2. Nuovo TTS: eco esatta del testo tradotto (un colpo solo).
      setStage("🎧 Genero il nuovo audio in " + langName + "…");
      const ttsData = await callChat(
        "audio e testo Repeat the following text exactly as it is, word by word, without any comment or change:\n\n" +
        newText.slice(0, 6000)
      );
      const echo = String(ttsData.answer || "").trim();
      if (!echo) throw new Error("L'agente non ha risposto per il nuovo audio.");
      if (TRUNCATED_RE.test(echo) || echo.length < newText.length * 0.5) {
        throw new Error("Testo troppo lungo per il nuovo audio in un colpo solo: traduzione annullata, la storia originale resta intatta.");
      }
      const audioFilename = String(ttsData.audio_path || ttsData.audio || "")
        .trim()
        .split(/[\\/]/)
        .pop() || "";
      if (!audioFilename) {
        throw new Error("L'agente non ha generato il nuovo audio: traduzione annullata, la storia originale resta intatta.");
      }
      const audioUrl =
        `${API}/api/chat/tts/` +
        encodeURIComponent(agent) +
        "/" +
        encodeURIComponent(audioFilename);
      setStage("💾 Salvo la traduzione nello storico…");
      await apiJson(idToken, "/api/admin/stories/" + encodeURIComponent(current.story_id), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: current.prompt || "",
          text: newText,
          agent,
          audio_filename: audioFilename,
          language: lang,
          scenes: (current.scenes || []).map((s) => ({
            title: s.title,
            prompt: s.prompt,
            job_id: s.job_id,
            seconds: s.seconds,
            version: Number(s?.version) || 1,
            planner: s.planner || "",
            style_prompt: s.style_prompt || "",
          })),
        }),
      });
      setCurrent((c) => (c ? { ...c, text: newText, audioUrl, language: lang } : c));
      await loadStories();
      setStage("✅ Storia tradotta in " + langName + " con nuovo audio.");
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  // 📖 Composizione fumetto on-demand: il gateway genera il PDF con
  // Pillow (leles/core/story_pdf_report) e il browser lo scarica subito.
  async function downloadComicPdf(event) {
    event.preventDefault();
    if (!current?.story_id || comicBusy) return;
    setComicBusy(true);
    setError("");
    try {
      const selected = visibleScenes
        .map((scene, i) => ({ scene, i }))
        .filter(({ i }) => comicScenes[i] !== false)
        .map(({ i }) => i);
      if (!selected.length) throw new Error("Seleziona almeno una scena per il fumetto.");

      const res = await fetch(
        `${API}/api/admin/stories/${encodeURIComponent(current.story_id)}/comic_pdf`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + idToken,
          },
          body: JSON.stringify({
            scene_indexes: selected,
            captions: comicCaptions,
            narration: comicNarration,
            layout: comicLayout,
            page_format: comicFormat,
            version: shownVersion,
          }),
        }
      );
      if (!res.ok) {
        let detail = "HTTP " + res.status;
        try {
          const j = await res.json();
          detail = (j && (j.detail || j.error)) || detail;
          if (typeof detail !== "string") detail = JSON.stringify(detail);
        } catch (e) { /* corpo non JSON */ }
        throw new Error(detail);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "fumetto_" + current.story_id + "_V" + shownVersion + ".pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setComicBusy(false);
    }
  }

  // Versioni disponibili nella storia aperta (V1, V2, …) e versione visibile.
  const sceneVersion = (s) => Number(s?.version) || 1;
  const versions = [...new Set((current?.scenes || []).map(sceneVersion))].sort((a, b) => a - b);
  const shownVersion = activeVersion && versions.includes(activeVersion)
    ? activeVersion
    : versions[versions.length - 1] || 1;
  const visibleScenes = current?.scenes?.filter((s) => sceneVersion(s) === shownVersion) || [];
  const sceneCount = visibleScenes.length;
  const autoPreset = storyPreset(current?.agent);

  return (
    <div>
      <section className="il-panel" style={{ marginBottom: "1rem" }}>
        <div className="il-section-heading">
          <div>
            <p className="il-eyebrow">05 / STORIES</p>
            <h2>{t("storiesTab.sectionTitle")}</h2>
          </div>
        </div>

        <form onSubmit={generateStory}>
          <label className="il-label" htmlFor="story-prompt">
            {t("storiesTab.storyIdea")}
          </label>
          <textarea
            id="story-prompt"
            className="il-input il-prompt"
            placeholder={t("storiesTab.promptPlaceholder")}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            rows={5}
            maxLength={MAX_PROMPT_CHARS}
            disabled={busy}
          />
          <div className="il-char-count">
            {prompt.length.toLocaleString()} / {MAX_PROMPT_CHARS.toLocaleString()}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: ".6rem", alignItems: "center", marginBottom: ".6rem" }}>
            <select
              className="il-input"
              value={storyAgent}
              onChange={(event) => setStoryAgent(event.target.value)}
              style={{ flex: "0 0 auto", minWidth: "11rem" }}
              aria-label={t("storiesTab.agentLabel")}
              disabled={busy}
            >
              <option value="Night Story">🌙 Night Story</option>
              <option value="Story Whisper">🌈 Story Whisper</option>

            </select>
            <label style={{ display: "flex", alignItems: "center", gap: ".35rem", fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>
              <span>🎙️ {t("storiesTab.narratorModel")}</span>
              <select
                className="il-input"
                value={storyModel}
                onChange={(event) => setStoryModel(event.target.value)}
                aria-label={t("storiesTab.narratorModel")}
                title={t("storiesTab.narratorModel")}
                disabled={busy}
              >
                {["mistral", "qwen2.5", "llama3", "gemma4", "deepseek-r1"].map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: ".35rem", fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>
              <input
                type="checkbox"
                checked={wantsTts}
                onChange={(event) => setWantsTts(event.target.checked)}
                disabled={busy}
              />
              🎧 TTS
            </label>
            <select
              className="il-input"
              value={storyLang}
              onChange={(event) => setStoryLang(event.target.value)}
              style={{ flex: "0 0 auto", minWidth: "8.5rem" }}
              aria-label={t("storiesTab.storyLanguage")}
              disabled={busy}
            >
              {STORY_LANGS.map(([code, label]) => (
                <option key={code} value={code}>{label}</option>
              ))}
              {storyAgent === NS_AGENT && <option value="pt">🇧🇷 Português</option>}
              {storyAgent === NS_AGENT && <option value="fi">🇫🇮 Suomi</option>}
              {storyAgent === STORY_AGENT && <option value="ru">🇷🇺 Русский</option>}
            </select>
            <label title={t("storiesTab.freshContextTitle")}>
              <input
                type="checkbox"
                checked={freshStory}
                onChange={(event) => setFreshStory(event.target.checked)}
                disabled={busy}
                style={{ verticalAlign: "middle" }}
              />{" "}
              <span style={{ fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>{t("storiesTab.freshContext")}</span>
            </label>
            {storyAgent === STORY_AGENT && (
              <label title={t("storiesTab.kidsTitle")}>
                <input
                  type="checkbox"
                  checked={storyKids}
                  onChange={(event) => setStoryKids(event.target.checked)}
                  disabled={busy}
                  style={{ verticalAlign: "middle" }}
                />{" "}
                <span style={{ fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>{t("storiesTab.kidsFilter")}</span>
              </label>
            )}
            {storyAgent === NS_AGENT && (
              <select
                className="il-input"
                value={storyGenre}
                onChange={(event) => setStoryGenre(event.target.value)}
                style={{ flex: "0 0 auto", minWidth: "9rem" }}
                aria-label={t("storiesTab.genre")}
                disabled={busy}
              >
                {["Random", "Amore", "Comico", "Culturale", "Drammatica", "Horror", "Osè", "Ricerca"].map((g) => (
                  <option key={g} value={g}>{g}</option>
                ))}
              </select>
            )}
            <select
              className="il-input"
              value={plannerModel}
              onChange={(event) => setPlannerModel(event.target.value)}
              style={{ flex: "0 0 auto", minWidth: "9rem" }}
              aria-label={t("storiesTab.plannerModel")}
              disabled={busy}
            >
              {["qwen2.5", "mistral", "llama3", "gemma4", "deepseek-r1"].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <select
              className="il-input"
              value={storyStrip}
              onChange={(event) => setStoryStrip(event.target.value)}
              style={{ flex: "0 0 auto", minWidth: "10rem" }}
              aria-label={t("storiesTab.comicPanels")}
              disabled={busy}
            >
              {STRIP_MODES.map(({ value, n, labelKey }) => (
                <option key={value} value={value}>📚 {n} · {t(labelKey)}</option>
              ))}
            </select>
            <select
              className="il-input"
              value={storyPersId}
              onChange={(event) => setStoryPersId(event.target.value)}
              style={{ flex: "0 0 auto", minWidth: "11rem" }}
              aria-label={t("storiesTab.characterSelect")}
              disabled={busy}
            >
              <option value="">{t("storiesTab.noCharacter")}</option>
              {personaggi.map((p) => (
                <option key={p.id} value={p.id}>{p.nome}</option>
              ))}
            </select>
            {storyPersId && (
              <label title={t("storiesTab.characterStrengthTitle")}>
                <input
                  type="range"
                  min={IMG_STRENGTH.min}
                  max={IMG_STRENGTH.max}
                  step={IMG_STRENGTH.step}
                  value={persStrength}
                  onChange={(event) => setPersStrength(Number(event.target.value))}
                  disabled={busy}
                  style={{ verticalAlign: "middle" }}
                />{" "}
                <span style={{ fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>
                  {t("storiesTab.characterStrength")} {persStrength.toFixed(2)}
                </span>
              </label>
            )}
          </div>
          <input
            className="il-input"
            type="text"
            value={storyStyle}
            onChange={(event) => setStoryStyle(event.target.value)}
            placeholder={t("storiesTab.extraStyle")}
            aria-label={t("storiesTab.extraStyleAria")}
            style={{ marginBottom: ".6rem" }}
            disabled={busy}
          />

          <style>{`
            @media (min-width: 1100px) {
              .il-story-control-row {
                display: flex;
                align-items: flex-end;
                gap: .55rem;
              }
              .il-story-control-row .il-form-grid {
                flex: 1 1 auto;
                min-width: 0;
                grid-template-columns: 1.15fr 1fr .7fr;
                gap: .45rem;
              }
              .il-story-control-row .il-label {
                margin-bottom: .2rem;
                font-size: .75rem;
              }
              .il-story-control-row .il-input {
                min-width: 0;
                padding: .45rem .5rem;
                font-size: .78rem;
              }
              .il-story-control-row .il-actions {
                flex: 0 0 auto;
                margin: 0;
              }
              .il-story-control-row .il-button {
                white-space: nowrap;
                padding: .5rem .65rem;
                font-size: .8rem;
              }
            }
          `}</style>
          <div className="il-story-control-row">
            <div className="il-form-grid">
              <div>
                <label className="il-label" htmlFor="story-count">
                {t("storiesTab.illustrations")}
              </label>
              <select
                id="story-count"
                className="il-input"
                value={imageCount}
                onChange={(event) => setImageCount(Number(event.target.value))}
                disabled={busy}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => (
                  <option key={n} value={n}>
                    {n} {n === 1 ? t("storiesTab.image") : t("storiesTab.images")}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="il-label" htmlFor="story-format">
                {t("storiesTab.format")}
              </label>
              <select
                id="story-format"
                className="il-input"
                value={imageFormat}
                onChange={(event) => setImageFormat(event.target.value)}
                disabled={busy}
              >
                {[["512x512", "1:1 · 512"], ["768x768", "1:1 · 768"], ["1024x1024", "1:1 · 1024"], ["768x576", "4:3 · 768"], ["1024x768", "4:3 · 1024"], ["1280x720", "16:9 · 1280"], ["960x640", "3:2 · 960"]].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="il-label" htmlFor="story-steps">
                {t("storiesTab.steps")}
              </label>
              <select
                id="story-steps"
                className="il-input"
                value={imageSteps}
                onChange={(event) => setImageSteps(Number(event.target.value))}
                disabled={busy}
              >
                {IMG_STEPS.map((s) => (
                  <option key={s} value={s}>
                    {s} {t("storiesTab.step")}
                  </option>
                ))}
              </select>
            </div>
          </div>
            <div className="il-actions">
              <button
                className="il-button il-primary"
                type="submit"
                disabled={busy || !prompt.trim()}
              >
                {busy ? t("storiesTab.processing") : t("storiesTab.createStory")}
              </button>
            </div>
          </div>

          {error && (
            <div className="il-error" role="alert">
              {error}
            </div>
          )}

          {busy && stage && (
            <p className="il-hint" style={{ marginTop: ".6rem" }}>{stage}</p>
          )}

          {busy && imgStart != null && (
            <p className="il-hint" style={{ marginTop: ".35rem" }}>{t("storiesTab.imageProcessing")} {formatSeconds(imgElapsed)}</p>
          )}
        </form>
      </section>

      {current && (
        <section className="il-panel" style={{ marginBottom: "1rem" }}>
          <div className="il-section-heading">
            <div>
              <p className="il-eyebrow">{t("storiesTab.storytelling")}</p>
              <h2>{current.prompt}</h2>
            </div>
            <span className="il-history-meta">
              {new Date((current.createdAt || 0) * 1000).toLocaleString("it-IT")}
            </span>
          </div>

          <pre
            className="il-ocr-pre"
            style={{ maxHeight: "none" }}
          >
            {current.text}
          </pre>

          {current.story_id && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: ".6rem", alignItems: "center", marginTop: ".9rem" }}>
              <span className="il-label" style={{ margin: 0 }}>{t("storiesTab.storyLanguageLabel")}</span>
              <select
                className="il-input"
                value={current.language || "it"}
                onChange={(event) => translateStory(event.target.value)}
                style={{ flex: "0 0 auto", minWidth: "8.5rem" }}
                aria-label={t("storiesTab.translateStoryAria")}
                disabled={busy || !current.text}
              >
                {STORY_LANGS.map(([code, label]) => (
                  <option key={code} value={code}>{label}</option>
                ))}
                {current.agent === NS_AGENT && <option value="pt">🇧🇷 Português</option>}
                {current.agent === NS_AGENT && <option value="fi">🇫🇮 Suomi</option>}
                {current.agent === STORY_AGENT && <option value="ru">🇷🇺 Русский</option>}
              </select>
              <span style={{ fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>
                {busy ? t("storiesTab.translating") : t("storiesTab.translateHint")}
              </span>
            </div>
          )}

          {current.audioUrl && (
            <div style={{ marginTop: ".9rem" }}>
              <label className="il-label">{t("storiesTab.audioLabel")}</label>
              <audio controls src={current.audioUrl} style={{ width: "100%" }} />
            </div>
          )}

          {current.story_id && (
            <form
              onSubmit={regenerateIllustrations}
              style={{ marginTop: "1rem", padding: ".9rem", border: "1px solid var(--border, #1f2b35)", borderRadius: "8px" }}
            >
              <label className="il-label">{t("storiesTab.regenerateIllustrations")}</label>
              <div style={{ display: "flex", flexWrap: "wrap", gap: ".6rem", alignItems: "center" }}>
                <select
                  className="il-input"
                  value={regModel}
                  onChange={(event) => setRegModel(event.target.value)}
                  style={{ flex: "0 0 auto", minWidth: "9rem" }}
                  aria-label={t("storiesTab.newVersionModelAria")}
                  disabled={busy}
                >
                  {["qwen2.5", "mistral", "llama3", "gemma4", "deepseek-r1"].map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
                <select
                  className="il-input"
                  value={regPreset}
                  onChange={(event) => setRegPreset(event.target.value)}
                  style={{ flex: "0 0 auto", minWidth: "11rem" }}
                  aria-label={t("storiesTab.baseStylePresetAria")}
                  disabled={busy}
                >
                  <option value="">{t("storiesTab.presetSameAsStory", { preset: autoPreset })}</option>
                  <option value="sw_kids">{t("storiesTab.kidsPreset")}</option>
                  <option value="ns_free">{t("storiesTab.adultPreset")}</option>
                </select>
                <select
                  className="il-input"
                  value={regCount}
                  onChange={(event) => setRegCount(event.target.value ? Number(event.target.value) : "")}
                  style={{ flex: "0 0 auto", minWidth: "10rem" }}
                  aria-label={t("storiesTab.illustrationCountAria")}
                  disabled={busy}
                >
                  <option value="">{t("storiesTab.presetSameAsVersion", { version: shownVersion, count: sceneCount })}</option>
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => (
                    <option key={n} value={n}>{n} {n === 1 ? t("storiesTab.image") : t("storiesTab.images")}</option>
                  ))}
                </select>
                <select
                  className="il-input"
                  value={regFormat}
                  onChange={(event) => setRegFormat(event.target.value)}
                  style={{ flex: "0 0 auto", minWidth: "9rem" }}
                  aria-label={t("storiesTab.imageFormatAria")}
                  disabled={busy}
                >
                  {[["512x512", "1:1 · 512"], ["768x768", "1:1 · 768"], ["1024x1024", "1:1 · 1024"], ["768x576", "4:3 · 768"], ["1024x768", "4:3 · 1024"], ["1280x720", "16:9 · 1280"], ["960x640", "3:2 · 960"]].map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
                <select
                  className="il-input"
                  value={regSteps}
                  onChange={(event) => setRegSteps(Number(event.target.value))}
                  style={{ flex: "0 0 auto", minWidth: "7rem" }}
                  aria-label={t("storiesTab.generationStepsAria")}
                  disabled={busy}
                >
                  {IMG_STEPS.map((s) => (
                    <option key={s} value={s}>{s} {t("storiesTab.step")}</option>
                  ))}
                </select>
                <button className="il-button" type="submit" disabled={busy || !current.text}>
                  {busy ? t("storiesTab.working") : t("storiesTab.regenAsVersion", { n: (versions[versions.length - 1] || 0) + 1 })}
                </button>
              </div>

              {/* Progress live della rigenerazione, qui dove l'hai avviata */}
              {busy && regProgress && (
                <div style={{ marginTop: ".7rem" }}>
                  <div style={{ height: "6px", borderRadius: "3px", background: "var(--border, #1f2b35)", overflow: "hidden" }}>
                    <div
                      style={{
                        width: (regProgress.total ? (100 * regProgress.done) / regProgress.total : 0) + "%",
                        height: "100%",
                        background: "var(--accent, #3fd0c9)",
                        transition: "width .4s ease",
                      }}
                    />
                  </div>
                  <p className="il-hint" style={{ margin: ".45rem 0 0" }}>
                    {t("storiesTab.scenesReady", { done: regProgress.done, total: regProgress.total })}
                  </p>
                </div>
              )}
              {busy && stage && (
                <p className="il-hint" style={{ margin: ".45rem 0 0" }}>{stage}</p>
              )}
              {busy && imgStart != null && (
                <p className="il-hint" style={{ margin: ".25rem 0 0" }}>{t("storiesTab.currentImage", { time: formatSeconds(imgElapsed) })}</p>
              )}
              {!busy && regDone && (
                <p className="il-hint" style={{ margin: ".45rem 0 0", color: "var(--accent, #3fd0c9)" }}>{regDone}</p>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: ".4rem", marginTop: ".6rem" }}>
                <input
                  className="il-input"
                  type="text"
                  value={regStyle}
                  onChange={(event) => setRegStyle(event.target.value)}
                  placeholder={t("storiesTab.extraStyleVersionPlaceholder")}
                  style={{ flex: "1 1 14rem" }}
                  aria-label={t("storiesTab.extraStyleVersionAria")}
                  disabled={busy}
                />
                {REG_STYLE_PRESETS.map(([label, value]) => (
                  <button
                    key={label}
                    type="button"
                    className={"il-page-btn" + (regStyle === value ? " il-page-btn-active" : "")}
                    onClick={() => setRegStyle(regStyle === value ? "" : value)}
                    style={{ padding: ".2rem .6rem" }}
                    title={t("storiesTab.styleTitle", { style: value })}
                    disabled={busy}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="il-hint" style={{ marginTop: ".5rem", marginBottom: 0 }}>
                {t("storiesTab.regenHint", { version: shownVersion, preset: regPreset || autoPreset, style: (regPreset || autoPreset) === "ns_free" ? "Night Story" : "Story Whisper" })}
              </p>
            </form>
          )}

          {current.story_id && sceneCount > 0 && (
            <form
              onSubmit={downloadComicPdf}
              style={{ marginTop: "1rem", padding: ".9rem", border: "1px solid var(--border, #1f2b35)", borderRadius: "8px" }}
            >
              <label className="il-label">{t("storiesTab.comicPdfTitle", { version: shownVersion })}</label>
              <div style={{ display: "flex", flexWrap: "wrap", gap: ".6rem", alignItems: "center" }}>
                <select
                  className="il-input"
                  value={comicLayout}
                  onChange={(event) => setComicLayout(event.target.value)}
                  style={{ flex: "0 0 auto", minWidth: "11rem" }}
                  aria-label={t("storiesTab.comicLayoutAria")}
                  disabled={comicBusy}
                >
                  <option value="pages">{t("storiesTab.comicLayoutPages")}</option>
                  <option value="collage">{t("storiesTab.comicLayoutCollage")}</option>
                  <option value="strip">{t("storiesTab.comicLayoutStrip")}</option>
                </select>
                <select
                  className="il-input"
                  value={comicFormat}
                  onChange={(event) => setComicFormat(event.target.value)}
                  style={{ flex: "0 0 auto", minWidth: "10rem" }}
                  aria-label={t("storiesTab.comicFormatAria")}
                  disabled={comicBusy}
                >
                  <option value="landscape">{t("storiesTab.comicFormatLandscape")}</option>
                  <option value="portrait">{t("storiesTab.comicFormatPortrait")}</option>
                </select>
                <label style={{ display: "flex", alignItems: "center", gap: ".35rem", fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>
                  <input
                    type="checkbox"
                    checked={comicCaptions}
                    onChange={(event) => setComicCaptions(event.target.checked)}
                    disabled={comicBusy}
                  />
                  {t("storiesTab.captions")}
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: ".35rem", fontSize: ".8rem", color: "var(--ink-dim, #8fa1ac)" }}>
                  <input
                    type="checkbox"
                    checked={comicNarration}
                    onChange={(event) => setComicNarration(event.target.checked)}
                    disabled={comicBusy}
                  />
                  {t("storiesTab.extractNarration")}
                </label>
                <button className="il-button il-primary" type="submit" disabled={comicBusy}>
                  {comicBusy ? "Compongo…" : "📖 Genera e scarica PDF"}
                </button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: ".4rem", marginTop: ".6rem" }}>
                {visibleScenes.map((scene, i) => (
                  <label
                    key={i}
                    className={"il-page-btn" + (comicScenes[i] !== false ? " il-page-btn-active" : "")}
                    style={{ padding: ".2rem .6rem", display: "flex", alignItems: "center", gap: ".3rem", cursor: "pointer" }}
                  >
                    <input
                      type="checkbox"
                      checked={comicScenes[i] !== false}
                      onChange={(event) => setComicScenes((prev) => ({ ...prev, [i]: event.target.checked }))}
                      disabled={comicBusy}
                    />
                    {i + 1} · {String(scene.title || "").slice(0, 24)}
                  </label>
                ))}
              </div>
              <p className="il-hint" style={{ marginTop: ".5rem", marginBottom: 0 }}>
                {t("storiesTab.pdfHint", { version: shownVersion })}
              </p>
            </form>
          )}

          {versions.length > 1 && (
            <div style={{ marginTop: ".6rem", display: "flex", gap: ".4rem", alignItems: "center", flexWrap: "wrap" }}>
              <span className="il-label" style={{ margin: 0 }}>{t("storiesTab.illustrationVersions")}</span>
              {versions.map((v) => {
                const vScene = (current?.scenes || []).find((s) => sceneVersion(s) === v);
                const vTitle = "V" + v +
                  (vScene?.planner ? " · planner: " + vScene.planner : "") +
                  (vScene?.style_prompt ? " · stile: " + vScene.style_prompt : "");
                return (
                  <button
                    key={v}
                    type="button"
                    className={"il-page-btn" + (v === shownVersion ? " il-page-btn-active" : "")}
                    onClick={() => setActiveVersion(v)}
                    style={{ padding: ".2rem .6rem" }}
                    title={vTitle}
                  >
                    V{v}
                  </button>
                );
              })}
            </div>
          )}

          {sceneCount > 0 && (
            <div style={{ marginTop: "1rem" }}>
              <label className="il-label">{t("storiesTab.illustrationsLabel")}</label>
              <div className="il-history-grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))" }}>
                {visibleScenes.map((scene, i) => (
                  <figure key={i} style={{ margin: 0 }}>
                    {scene.src ? (
                      <img
                        src={scene.src}
                        alt={"Illustrazione " + (i + 1) + ": " + scene.title}
                        loading="lazy"
                        style={{
                          display: "block",
                          width: "100%",
                          height: "auto",
                          borderRadius: "8px",
                          border: "1px solid var(--border, #1f2b35)",
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          padding: "2.4rem 1rem",
                          textAlign: "center",
                          border: "1px dashed var(--border, #1f2b35)",
                          borderRadius: "8px",
                          color: "var(--ink-dim, #8fa1ac)",
                          fontSize: ".8rem",
                        }}
                      >
                        {scene.status || "In attesa"}
                      </div>
                    )}
                    <figcaption
                      style={{
                        marginTop: ".45rem",
                        color: "var(--ink-dim, #8fa1ac)",
                        fontSize: ".75rem",
                      }}
                    >
                      {(i + 1)}/{sceneCount} · {scene.title}{scene.seconds != null ? " · ⏱ " + formatSeconds(scene.seconds) : ""}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      <section className="il-panel il-history-panel">
        <div className="il-section-heading">
          <div>
            <p className="il-eyebrow">{t("storiesTab.charactersEyebrow")}</p>
            <h2>{t("storiesTab.charactersTitle")}</h2>
          </div>
          <button className="il-button" onClick={loadPersonaggi} disabled={persLoading}>
            {persLoading ? t("storiesTab.loading") : t("storiesTab.refresh")}
          </button>
        </div>

        <p className="il-hint">
          {t("storiesTab.charactersHelp")}
        </p>

        {persError && (
          <div className="il-error" role="alert">{persError}</div>
        )}

        <form
          onSubmit={createPersonaggio}
          style={{ marginBottom: "1rem", display: "flex", flexWrap: "wrap", gap: ".6rem", alignItems: "flex-end" }}
        >
          <div style={{ flex: "1 1 10rem" }}>
            <label className="il-label" htmlFor="pers-name">{t("storiesTab.name")}</label>
            <input
              id="pers-name"
              className="il-input"
              type="text"
              value={persName}
              onChange={(event) => setPersName(event.target.value)}
              placeholder={t("storiesTab.namePlaceholder")}
              maxLength={200}
              disabled={persBusy}
            />
          </div>
          <div style={{ flex: "2 1 14rem" }}>
            <label className="il-label" htmlFor="pers-desc">{t("storiesTab.description")}</label>
            <input
              id="pers-desc"
              className="il-input"
              type="text"
              value={persDesc}
              onChange={(event) => setPersDesc(event.target.value)}
              placeholder={t("storiesTab.descriptionPlaceholder")}
              maxLength={4000}
              disabled={persBusy}
            />
          </div>
          <div style={{ flex: "1 1 12rem" }}>
            <label className="il-label" htmlFor="pers-file">{t("storiesTab.photo")}</label>
            <input
              id="pers-file"
              ref={persFileRef}
              className="il-input"
              type="file"
              accept="image/*"
              onChange={(event) => setPersFile(event.target.files && event.target.files[0] ? event.target.files[0] : null)}
              disabled={persBusy}
            />
          </div>
          <button className="il-button il-primary" type="submit" disabled={persBusy || !persName.trim() || !persFile}>
            {persBusy ? t("storiesTab.loading") : t("storiesTab.createCharacter")}
          </button>
        </form>

        <div className="il-history-grid">
          {personaggi.map((p) => (
            <article key={p.id} className="il-history-card">
              {persThumbs[p.id] ? (
                <img
                  src={persThumbs[p.id]}
                  alt={p.nome}
                  loading="lazy"
                  style={{ width: "100%", height: "auto", borderRadius: "8px", border: "1px solid var(--border, #1f2b35)" }}
                />
              ) : (
                <p className="il-history-prompt">👤 {p.nome}</p>
              )}
              <p className="il-history-prompt" style={{ marginTop: ".5rem" }}>
                <strong>{p.nome}</strong>
              </p>
              <div className="il-history-meta">
                <span>{String(p.descrizione || "").slice(0, 120)}</span>
              </div>
              <div className="il-history-actions">
                <button
                  className="il-button"
                  onClick={(event) => deletePersonaggio(p, event)}
                  title={t("storiesTab.deleteCharacter")}
                >
                  ✕
                </button>
              </div>
            </article>
          ))}
        </div>

        {!persLoading && personaggi.length === 0 && !persError && (
          <p className="il-hint">{t("storiesTab.noCharacters")}</p>
        )}
      </section>

      <section className="il-panel il-history-panel">
        <div className="il-section-heading">
          <div>
            <p className="il-eyebrow">{t("storiesTab.galleryEyebrow")}</p>
            <h2>{t("storiesTab.galleryTitle")}</h2>
          </div>
          <button
            className="il-button"
            onClick={loadStories}
            disabled={listLoading}
          >
            {listLoading ? t("storiesTab.loading") : t("storiesTab.refresh")}
          </button>
        </div>

        {listError && (
          <div className="il-error" role="alert">
            {listError}
          </div>
        )}

        {!listLoading && stories.length === 0 && !listError && (
          <p className="il-hint">
            {t("storiesTab.noStories")}
          </p>
        )}

        <div className="il-history-grid">
          {stories.map((item) => (
            <article
              key={item.story_id}
              className="il-history-card"
              style={{ cursor: "pointer" }}
              onClick={() => openStory(item)}
            >
              <p className="il-history-prompt">
                {String(item.prompt || "").length > 140
                  ? String(item.prompt).slice(0, 140) + "…"
                  : item.prompt}
              </p>
              <div className="il-history-meta">
                <span>{new Date((item.created_at || 0) * 1000).toLocaleString("it-IT")}</span>
                {item.has_audio && <span>{t("storiesTab.audioLabel")}</span>}
                <span>{item.scene_count} {t("storiesTab.illustrationCount")}</span>
              </div>
              <div className="il-history-actions">
                <button className="il-button">{t("storiesTab.open")}</button>
                <button
                  className="il-button"
                  onClick={(event) => deleteStory(item, event)}
                  title={t("storiesTab.deleteStoryTitle")}
                >
                  ✕
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
