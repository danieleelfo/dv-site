import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

const API = "https://api.danielevillanova.com";
const USER_ID_KEY = "bar_ai_user_id";
const LELES_TOKEN_KEY = "leles_admin_id_token";
const LELES_TTS_PATH = "/api/admin/chat/tts";

function getUserId() {
  try {
    let id = window.sessionStorage.getItem(USER_ID_KEY);
    if (!id) {
      id = "web_" + Math.random().toString(36).slice(2, 12);
      window.sessionStorage.setItem(USER_ID_KEY, id);
    }
    return id;
  } catch {
    return "web_anonymous";
  }
}

function pretty(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function formatMs(value) {
  if (value == null) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

function buildSpeechText(data) {
  const answer = String(data?.answer || "").trim();
  const rows = Array.isArray(data?.sql_result) ? data.sql_result : [];
  if (!rows.length) return answer;

  const genericThanks = /^(grazie\s+(per\s+)?i\s+dati|thanks?\s+for\s+the\s+data|thank\s+you\s+for\s+the\s+data|gracias\s+por\s+los\s+datos|merci\s+pour\s+les\s+donn[ée]es|bedankt\s+voor\s+de\s+gegevens)[.!\s]*$/i;
  const intro = answer && !genericThanks.test(answer) ? answer + ". " : "";
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row || {})))];
  const spokenRows = rows.map((row, index) => {
    const values = columns.map((column) => {
      const value = row?.[column];
      const readable = value == null ? "non disponibile" :
        typeof value === "object" ? JSON.stringify(value) : String(value);
      return `${column}: ${readable}`;
    });
    return `Riga ${index + 1}. ${values.join(". ")}.`;
  });
  return `${intro}Risultati della query. ${rows.length} righe. ${spokenRows.join(" ")}`;
}

const EXAMPLES = [
  "Mostrami tutte le ricette con il nome del prodotto, ingrediente e quantità per porzione.",
  "Quali ingredienti sono presenti nel database?",
  "Mostrami le giacenze di magazzino e gli ingredienti sotto la soglia minima.",
  "Quali prodotti hanno una ricetta con più ingredienti?",
];

export default function TestBarAI({ externalToken = null, embedded = false } = {}) {
  const { i18n } = useTranslation();
  const audioRef = useRef(null);
  const audioUrlRef = useRef("");
  const [ttsLoading, setTtsLoading] = useState(false);
  const [ttsError, setTtsError] = useState("");
  const [audioUrl, setAudioUrl] = useState("");
  const [isAudioPlaying, setIsAudioPlaying] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [recBlob, setRecBlob] = useState(null);
  const [recUrl, setRecUrl] = useState("");
  const [sttLoading, setSttLoading] = useState(false);
  const [sttError, setSttError] = useState("");
  const recorderRef = useRef(null);
  const chunksRef = useRef([]);
  const streamRef = useRef(null);
  const recTimerRef = useRef(null);
  const [question, setQuestion] = useState(EXAMPLES[0]);
  const [plan, setPlan] = useState("Premium");
  const [restaurantId, setRestaurantId] = useState(2);
  const [sqlModel, setSqlModel] = useState("llama3");
  const [businessModel, setBusinessModel] = useState("gemma4");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [response, setResponse] = useState(null);
  const [history, setHistory] = useState([]);

  useEffect(() => {
    audioUrlRef.current = audioUrl;
    if (audioUrl && audioRef.current) {
      audioRef.current.src = audioUrl;
      audioRef.current.play().catch(() => {});
    }
  }, [audioUrl]);

  useEffect(() => () => {
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
  }, []);

  async function listenToAnalysis() {
    const text = buildSpeechText(response);
    if (!text || ttsLoading) return;

    // Se l'audio è già stato generato, il pulsante lo riproduce senza
    // richiedere una nuova sintesi.
    if (audioUrl && audioRef.current) {
      if (audioRef.current.paused) audioRef.current.play().catch(() => {});
      else audioRef.current.pause();
      return;
    }

    setTtsLoading(true);
    setTtsError("");
    try {
      const token = externalToken || window.sessionStorage.getItem(LELES_TOKEN_KEY);
      if (!token) {
        throw new Error("Accedi a Bar AI Admin con Google per autorizzare il TTS.");
      }

      const language = String(
        i18n.resolvedLanguage || i18n.language || document.documentElement.lang || "en"
      ).toLowerCase().split("-")[0];

      // Stesso flusso TTS già usato da LeleAdmin: Leles riceve il testo
      // di Bar_AI e genera la relativa risposta audio nella lingua della NAV.
      const ttsResponse = await fetch(`${API}/api/admin/chat/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          prompt: `audio e testo ${text}`,
          language,
          chat_id: 1010101011,
          wants_tts: true,
          use_memory: false,
        }),
      });
      const ttsData = await ttsResponse.json().catch(() => ({}));
      if (!ttsResponse.ok) {
        const detail = typeof ttsData.detail === "string"
          ? ttsData.detail
          : ttsData.detail ? JSON.stringify(ttsData.detail) : ttsResponse.statusText;
        throw new Error(`TTS HTTP ${ttsResponse.status}: ${detail}`);
      }

      const filename = [ttsData.audio_filename, ttsData.audio_path, ttsData.audio]
        .map((value) => {
          if (typeof value !== "string") return "";
          const clean = value.split(/[\\\\/]/).pop() || "";
          return clean.includes(".") ? clean : "";
        })
        .find(Boolean);

      if (!filename) {
        throw new Error(ttsData.audio_error || "Leles non ha restituito il file audio.");
      }

      const audioResponse = await fetch(
        `${API}${LELES_TTS_PATH}/${encodeURIComponent(filename)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!audioResponse.ok) throw new Error(`Recupero audio HTTP ${audioResponse.status}`);
      const blob = await audioResponse.blob();
      if (!blob.size) throw new Error("Il file audio ricevuto è vuoto.");

      const nextUrl = URL.createObjectURL(blob);
      setAudioUrl((previous) => {
        if (previous) URL.revokeObjectURL(previous);
        return nextUrl;
      });
    } catch (e) {
      setTtsError(e.message || String(e));
    } finally {
      setTtsLoading(false);
    }
  }

  async function startRecording() {
    try {
      setSttError("");
      setRecBlob(null);
      if (recUrl) URL.revokeObjectURL(recUrl);
      setRecUrl("");
      setRecordingTime(0);

      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        throw new Error("Registrazione audio non supportata da questo browser.");
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const options = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? { mimeType: "audio/webm;codecs=opus" }
        : {};
      const recorder = new MediaRecorder(stream, options);
      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });
        setRecBlob(blob);
        setRecUrl(URL.createObjectURL(blob));
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      };

      recorder.start();
      setIsRecording(true);
      recTimerRef.current = window.setInterval(() => {
        setRecordingTime((value) => value + 1);
      }, 1000);
    } catch (e) {
      setSttError(e.message || "Impossibile accedere al microfono.");
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
    }
  }

  function stopRecording() {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    setIsRecording(false);
    if (recTimerRef.current) {
      window.clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
  }

  async function sendRecording() {
    if (!recBlob || sttLoading || loading) return;
    setSttLoading(true);
    setSttError("");
    try {
      const token = externalToken || window.sessionStorage.getItem(LELES_TOKEN_KEY);
      if (!token) {
        throw new Error("Accedi a Bar AI Admin con Google per usare la trascrizione.");
      }
      const language = String(
        i18n.resolvedLanguage || i18n.language || document.documentElement.lang || "en"
      ).toLowerCase().split("-")[0];
      const form = new FormData();
      form.append("audio", recBlob, "recording.webm");
      form.append("language", language);

      // Leles esegue soltanto STT: la trascrizione viene poi inviata
      // al normale endpoint di Bar_AI, senza coinvolgere il suo backend.
      const sttResponse = await fetch(`${API}/api/admin/transcribe`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const sttData = await sttResponse.json().catch(() => ({}));
      if (!sttResponse.ok) {
        const detail = typeof sttData.detail === "string"
          ? sttData.detail
          : sttData.detail ? JSON.stringify(sttData.detail) : sttResponse.statusText;
        throw new Error(`Leles STT HTTP ${sttResponse.status}: ${detail}`);
      }
      const transcript = String(sttData.transcript || sttData.text || sttData.content || sttData.transcription || "").trim();
      if (!transcript) throw new Error("Leles non ha restituito una trascrizione.");
      setQuestion(transcript);
      await ask(transcript);
    } catch (e) {
      setSttError(e.message || String(e));
    } finally {
      setSttLoading(false);
    }
  }

  useEffect(() => () => {
    if (recTimerRef.current) window.clearInterval(recTimerRef.current);
    if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
    if (streamRef.current) streamRef.current.getTracks().forEach((track) => track.stop());
    if (recUrl) URL.revokeObjectURL(recUrl);
  }, [recUrl]);

  async function ask(text = question) {
    const q = text.trim();
    if (!q || loading) return;
    setLoading(true);
    setError("");
    setTtsError("");
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
      audioRef.current.load();
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = "";
    }
    setAudioUrl("");
    setIsAudioPlaying(false);
    setResponse(null);
    try {
      const res = await fetch(`${API}/api/bar-ai/ask/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: q,
          plan,
          restaurant_id: Number(restaurantId),
          user_id: getUserId(),
          sql_model: sqlModel,
          business_model: businessModel,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const detail = typeof data.detail === "string"
          ? data.detail
          : data.detail ? JSON.stringify(data.detail) : res.statusText;
        throw new Error(`HTTP ${res.status}: ${detail}`);
      }
      setResponse(data);
      setHistory((items) => [{ question: q, at: new Date().toLocaleTimeString(), sqlModel, businessModel, data }, ...items].slice(0, 8));
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  function onKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      ask();
    }
  }

  const rows = Array.isArray(response?.sql_result) ? response.sql_result : [];
  const columns = rows.length ? [...new Set(rows.flatMap((row) => Object.keys(row || {})))] : [];

  return (
    <main className="bat-page">
      <header className="bat-header">
        <div>
          <p className="bat-eyebrow">{embedded ? "BAR AI · ASSISTENTE" : "BAR AI · SANDBOX"}</p>
          <h1>{embedded ? "Assistente Bar AI" : "Ricette e ingredienti"}</h1>
          <p className="bat-subtitle">{embedded ? "Interroga i dati operativi del locale con linguaggio naturale." : "Test tramite l'endpoint già esistente /api/bar-ai/ask/."}</p>
        </div>
        {!embedded && <a className="bat-back" href="/test6">Apri Test6 →</a>}
      </header>

      <section className="bat-notice">
        <strong>Modalità lettura</strong>
        <span>Questa pagina usa solo /ask, che consente query SELECT/WITH. Puoi esplorare ricette, ingredienti e magazzino, ma non aggiungere o modificare righe da qui.</span>
      </section>

      <section className="bat-panel">
        <div className="bat-settings">
          <label>
            Piano
            <select value={plan} onChange={(e) => setPlan(e.target.value)}>
              <option>Basic</option><option>Pro</option><option>Premium</option>
            </select>
          </label>
          <label>
            Locale
            <select value={restaurantId} onChange={(e) => setRestaurantId(Number(e.target.value))}>
              <option value={1}>Locale 1</option>
              <option value={2}>Locale 2</option>
              <option value={3}>Locale 3</option>
            </select>
          </label>
          <label>
            Modello SQL
            <select value={sqlModel} onChange={(e) => setSqlModel(e.target.value)}>
              <option value="gemma4">Gemma 4</option>
              <option value="llama3">Llama 3</option>
              <option value="mistral">Mistral</option>
              <option value="qwen2.5">Qwen 2.5</option>
              <option value="qwen2.5-coder:7b">Qwen 2.5 Coder 7B</option>
              <option value="deepseek-r1">DeepSeek R1</option>
            </select>
          </label>
          <label>
            Modello Business
            <select value={businessModel} onChange={(e) => setBusinessModel(e.target.value)}>
              <option value="gemma4">Gemma 4</option>
              <option value="llama3">Llama 3</option>
              <option value="mistral">Mistral</option>
              <option value="qwen2.5">Qwen 2.5</option>
              <option value="qwen2.5-coder:7b">Qwen 2.5 Coder 7B</option>
              <option value="deepseek-r1">DeepSeek R1</option>
            </select>
          </label>
        </div>

        <label className="bat-question-label" htmlFor="bat-question">Che cosa vuoi sapere?</label>
        <textarea
          id="bat-question"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Es. Mostrami tutte le ricette con ingredienti e quantità..."
          rows={4}
        />
        <div className="bat-record">
          <div className="bat-record-actions">
            {!isRecording ? (
              <button type="button" className="bat-record-start" onClick={startRecording} disabled={loading || sttLoading}>
                ● Registra audio
              </button>
            ) : (
              <button type="button" className="bat-record-stop" onClick={stopRecording}>
                ■ Stop · {Math.floor(recordingTime / 60)}:{String(recordingTime % 60).padStart(2, "0")}
              </button>
            )}
            {recBlob && !isRecording && (
              <button type="button" className="bat-record-send" onClick={sendRecording} disabled={sttLoading || loading}>
                {sttLoading ? "Leles trascrive e invia…" : "Invia a Bar AI"}
              </button>
            )}
          </div>
          {recUrl && <audio className="bat-record-preview" controls src={recUrl} />}
          {sttError && <div className="bat-tts-error">{sttError}</div>}
          <span className="bat-hint">Leles trascrive l'audio nella lingua selezionata; Bar AI riceve il testo.</span>
        </div>

        <div className="bat-actions">
          <span className="bat-hint">Invio per inviare · Shift+Invio per andare a capo</span>
          <button onClick={() => ask()} disabled={loading || !question.trim()}>
            {loading ? "Interrogo Bar AI…" : "Chiedi a Bar AI"}
          </button>
        </div>

        <div className="bat-examples">
          <span className="bat-section-label">ESEMPI RAPIDI</span>
          {EXAMPLES.map((example) => (
            <button key={example} className="bat-example" onClick={() => { setQuestion(example); ask(example); }} disabled={loading}>
              {example}
            </button>
          ))}
        </div>
      </section>

      {error && <section className="bat-error"><strong>Errore</strong><pre>{error}</pre></section>}

      {response && (
        <section className="bat-results">
          <div className="bat-result-heading">
            <h2>Risposta</h2>
            <span className="bat-chip">SQL: {history.find((item) => item.data === response)?.sqlModel || sqlModel}</span>
            <span className="bat-chip">Business: {history.find((item) => item.data === response)?.businessModel || businessModel}</span>
            {response.agent_type && <span className="bat-chip">Agente: {response.agent_type}</span>}
          </div>
          <div className="bat-answer">{response.answer || "Nessuna risposta testuale."}</div>
          {(response.answer || rows.length > 0) && (
            <div className="bat-listen">
              <button
                type="button"
                onClick={listenToAnalysis}
                disabled={ttsLoading}
                aria-label="Ascolta analisi con Leles"
              >
                {ttsLoading ? "Leles sta preparando l'audio…" : isAudioPlaying ? "Pausa audio" : audioUrl ? "Riproduci analisi" : "🔊 Ascolta analisi"}
              </button>
              <span className="bat-tts-language">
                Lingua: {(i18n.resolvedLanguage || i18n.language || "en").toUpperCase().slice(0, 2)}
              </span>
              {ttsError && <span className="bat-tts-error">{ttsError}</span>}
              {audioUrl && (
                <audio
                  ref={audioRef}
                  controls
                  preload="auto"
                  onPlay={() => setIsAudioPlaying(true)}
                  onPause={() => setIsAudioPlaying(false)}
                  onEnded={() => setIsAudioPlaying(false)}
                />
              )}
            </div>
          )}

          {response.error && <div className="bat-inline-error">Dettaglio: {response.error}</div>}

          {columns.length > 0 && (
            <div className="bat-table-wrap">
              <h3>Risultati SQL · {rows.length} righe</h3>
              <table>
                <thead><tr>{columns.map((col) => <th key={col}>{col}</th>)}</tr></thead>
                <tbody>
                  {rows.map((row, i) => (
                    <tr key={i}>{columns.map((col) => <td key={col}>{row[col] == null ? "—" : typeof row[col] === "object" ? pretty(row[col]) : String(row[col])}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {(response.sql || response.sql_generation_ms != null || response.sql_execution_ms != null || response.sql_total_ms != null) && (
            <details className="bat-details">
              <summary>
                {response.sql ? "Query SQL generata" : "Tempi SQL"}
                <span className="bat-sql-time">
                  Generazione: {formatMs(response.sql_generation_ms)} · DB: {formatMs(response.sql_execution_ms)} · Totale: {formatMs(response.sql_total_ms)}
                </span>
              </summary>
              {response.sql && <pre>{response.sql}</pre>}
            </details>
          )}

          {response.kpis && (
            <div className="bat-kpis">
              {Object.entries(response.kpis).map(([key, value]) => (
                <div className="bat-kpi" key={key}><span>{key.replaceAll("_", " ")}</span><strong>{typeof value === "number" ? value.toLocaleString("it-IT", { maximumFractionDigits: 2 }) : String(value)}</strong></div>
              ))}
            </div>
          )}
        </section>
      )}

      {history.length > 0 && (
        <section className="bat-history">
          <h2>Ultime richieste</h2>
          {history.map((item, i) => (
            <button key={item.at + i} onClick={() => { setQuestion(item.question); setResponse(item.data); setError(""); }}>
              <span>{item.at} · SQL: {item.sqlModel} · Business: {item.businessModel}</span>{item.question}
            </button>
          ))}
        </section>
      )}

      <style>{`
        .bat-page{max-width:1100px;margin:0 auto;padding:28px 20px 60px;min-height:100vh;background:#0b0e14;color:#e5e7eb;font-family:inherit}
        .bat-header{display:flex;justify-content:space-between;align-items:center;gap:18px;margin-bottom:22px;flex-wrap:wrap}
        .bat-eyebrow{font-size:11px;letter-spacing:.16em;color:#34d399;font-weight:800;margin:0 0 8px}
        .bat-header h1{font-size:clamp(25px,4vw,36px);margin:0 0 8px}
        .bat-subtitle{color:#9ca3af;margin:0;font-size:14px}
        .bat-subtitle code{color:#a7f3d0}
        .bat-back{color:#a7f3d0;text-decoration:none;border:1px solid #374151;border-radius:9px;padding:9px 12px;font-size:13px}
        .bat-notice{display:flex;gap:12px;align-items:flex-start;padding:13px 15px;border:1px solid #475569;border-radius:10px;background:#111827;color:#cbd5e1;font-size:13px;line-height:1.5;margin-bottom:18px}
        .bat-notice strong{color:#fbbf24;white-space:nowrap}
        .bat-panel,.bat-results,.bat-history{background:#11151e;border:1px solid #293241;border-radius:14px;padding:18px;margin-bottom:18px}
        .bat-settings{display:flex;gap:14px;margin-bottom:18px;flex-wrap:wrap}
        .bat-settings label{display:flex;flex-direction:column;gap:6px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#9ca3af}
        .bat-settings select{min-width:140px}
        .bat-settings select,.bat-page textarea{background:#0b0e14;border:1px solid #374151;border-radius:8px;color:#e5e7eb;padding:10px;font:inherit}
        .bat-question-label{display:block;font-size:12px;color:#9ca3af;margin-bottom:8px}
        .bat-page textarea{width:100%;resize:vertical;box-sizing:border-box;line-height:1.5}
        .bat-record{display:flex;flex-direction:column;gap:9px;margin-top:14px;padding:12px;border:1px solid #293241;border-radius:10px;background:#0b0e14}
        .bat-record-actions{display:flex;gap:9px;align-items:center;flex-wrap:wrap}
        .bat-record button{border-radius:8px;padding:9px 13px;font-weight:750}
        .bat-record-start{background:#123b3b;border:1px solid #2dd4bf;color:#ccfbf1}
        .bat-record-stop{background:#7f1d1d;border:1px solid #ef4444;color:#fff}
        .bat-record-send{background:#064e3b;border:1px solid #10b981;color:#d1fae5}
        .bat-record-preview{width:100%;max-width:460px;height:34px}
        .bat-actions{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:10px;flex-wrap:wrap}
        .bat-hint{font-size:11px;color:#6b7280}
        .bat-page button{cursor:pointer}
        .bat-actions button{border:0;border-radius:8px;background:#34d399;color:#052e22;font-weight:800;padding:11px 16px}
        .bat-page button:disabled{opacity:.5;cursor:not-allowed}
        .bat-examples{display:flex;flex-direction:column;gap:7px;margin-top:20px}
        .bat-section-label{font-size:10px;letter-spacing:.12em;color:#9ca3af;margin-bottom:3px}
        .bat-example{background:#0b0e14;border:1px solid #293241;border-radius:8px;padding:10px;text-align:left;color:#d1d5db;font-size:12px}
        .bat-example:hover,.bat-history button:hover{border-color:#34d399}
        .bat-error{padding:14px;border:1px solid #7f1d1d;background:#2b1117;color:#fecaca;border-radius:10px;margin-bottom:18px;white-space:pre-wrap}
        .bat-error pre{white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:0}
        .bat-results h2,.bat-history h2{font-size:18px;margin:0}
        .bat-result-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;flex-wrap:wrap}
        .bat-chip{font-size:11px;color:#a7f3d0;border:1px solid #065f46;border-radius:999px;padding:4px 8px}
        .bat-answer{white-space:pre-wrap;line-height:1.65;font-size:14px}
        .bat-listen{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px}
        .bat-listen button{border:1px solid #047857;border-radius:8px;background:#064e3b;color:#d1fae5;font-weight:800;padding:9px 13px}
        .bat-listen button:hover{background:#065f46}
        .bat-tts-language{font-size:11px;color:#9ca3af}
        .bat-tts-error{width:100%;font-size:12px;color:#fca5a5;white-space:pre-wrap}
        .bat-listen audio{max-width:100%;height:34px}
        .bat-inline-error{margin-top:12px;color:#fca5a5;font-size:12px}
        .bat-table-wrap{overflow:auto;margin-top:22px}
        .bat-table-wrap h3{font-size:14px;margin:0 0 10px}
        .bat-results table{border-collapse:collapse;width:100%;font-size:12px}
        .bat-results th,.bat-results td{text-align:left;padding:9px;border-bottom:1px solid #293241;white-space:nowrap}
        .bat-results th{color:#9ca3af;font-size:10px;text-transform:uppercase;letter-spacing:.08em}
        .bat-details{margin-top:18px}
        .bat-details summary{cursor:pointer;color:#a7f3d0;font-size:12px}
        .bat-sql-time{display:inline-block;margin-left:12px;color:#6ee7b7;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.7}
        .bat-details pre{background:#0b0e14;border:1px solid #293241;border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap}
        .bat-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:18px}
        .bat-kpi{display:flex;flex-direction:column;gap:7px;padding:12px;border:1px solid #293241;border-radius:9px}
        .bat-kpi span{font-size:10px;color:#9ca3af;text-transform:uppercase}
        .bat-kpi strong{font-size:18px;color:#a7f3d0}
        .bat-history h2{margin-bottom:12px}
        .bat-history button{display:flex;gap:12px;align-items:baseline;width:100%;text-align:left;background:transparent;color:#d1d5db;border:1px solid #293241;border-radius:8px;padding:10px;margin-top:7px}
        .bat-history button span{color:#6b7280;font-size:11px;white-space:nowrap}
        @media(max-width:600px){.bat-page{padding:18px 12px 40px}.bat-notice{flex-direction:column;gap:4px}.bat-history button{flex-direction:column;gap:5px}}
      `}</style>
    </main>
  );
}
