import os
import time
import asyncio
import uuid
import re

import psycopg2

import base64
import json
import random
import re

from git_admin import build_git_admin_router
from git_admin_branches import build_git_admin_branches_router
from git_admin_patches import build_git_admin_patches_router
from query_db import build_query_db_router
from image_bubbles import build_bubbles_router
from comic_page import build_comic_page_router
from gradv_archive import build_gradv_archive_router
from gradv_proc import build_gradv_proc_router
from personaggi import build_personaggi_router
from news_draft import build_news_draft_router
from i18n_admin import build_i18n_router

import httpx
from fastapi import FastAPI, Header, HTTPException, Request, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from google.auth.transport import requests as google_requests
from google.oauth2 import id_token
from pydantic import BaseModel, Field
from dotenv import load_dotenv


load_dotenv("gateway.env")


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    """Legge un intero da env e lo mantiene entro limiti sicuri."""
    try:
        value = int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        value = default
    return max(minimum, min(maximum, value))


ADMIN_LLM_NUM_CTX = _env_int("ADMIN_LLM_NUM_CTX", 12288, 2048, 32768)

app = FastAPI(title="Lele AI Gateway")


# --------------------------------------------------------------------------
# GOOGLE AUTH (per /api/admin/* e /api/agent-arena/start|stop|hand|intervene)
# --------------------------------------------------------------------------
# Richiesto da env, niente in chiaro nel codice.
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "")

# Lista di email autorizzate, separate da virgole:
#   ADMIN_ALLOWED_EMAIL="a@example.com,b@example.com"
ADMIN_ALLOWED_EMAILS = [
    e.strip().lower()
    for e in os.environ.get("ADMIN_ALLOWED_EMAIL", "").split(",")
    if e.strip()
]

_google_request = google_requests.Request()


# Mappa email -> chat_id Telegram personale.
#
# Serve per far parlare Leles con il contesto Telegram corretto
# quando si entra dal sito invece che da Telegram.
#
# Formato:
#   ADMIN_USER_CHAT_IDS="a@example.com:123456789"
#
# Se l'email verificata è nella mappa, il suo chat_id SOSTITUISCE
# quello eventualmente generato/passato dal browser.
# Se non c'è, resta quello del browser.
ADMIN_USER_CHAT_IDS = {}

for pair in os.environ.get("ADMIN_USER_CHAT_IDS", "").split(","):
    if ":" in pair:
        _mail, _cid = pair.split(":", 1)
        _mail = _mail.strip().lower()
        _cid = _cid.strip()

        if _mail and _cid.isdigit() and int(_cid) > 0:
            ADMIN_USER_CHAT_IDS[_mail] = int(_cid)

if len(set(ADMIN_USER_CHAT_IDS.values())) != len(ADMIN_USER_CHAT_IDS):
    raise RuntimeError("ADMIN_USER_CHAT_IDS contiene chat_id duplicati.")


def _verified_email_or_raise(authorization: str | None) -> str:
    """
    Verifica l'ID token Google passato come:
        Authorization: Bearer <token>

    Ritorna l'email verificata, oppure solleva HTTPException 401/500.
    NON controlla i permessi: chi decide se l'email puo entrare e' il
    chiamante (verify_admin_token / verify_user_token).
    """
    if not GOOGLE_CLIENT_ID or not ADMIN_ALLOWED_EMAILS:
        raise HTTPException(
            status_code=500,
            detail=(
                "Admin auth non configurata sul server "
                "(GOOGLE_CLIENT_ID / ADMIN_ALLOWED_EMAIL mancanti)."
            ),
        )

    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=401,
            detail="Token mancante.",
        )

    token = authorization.split(" ", 1)[1]

    try:
        idinfo = id_token.verify_oauth2_token(
            token,
            _google_request,
            GOOGLE_CLIENT_ID,
        )
    except ValueError:
        raise HTTPException(
            status_code=401,
            detail="Token non valido o scaduto.",
        )

    if not idinfo.get("email_verified"):
        raise HTTPException(
            status_code=401,
            detail="Email Google non verificata.",
        )

    email = (idinfo.get("email") or "").strip().lower()

    return email


def verify_admin_token(authorization: str | None) -> str:
    """
    Admin: email verificata E in ADMIN_ALLOWED_EMAILS (gateway.env).
    """
    email = _verified_email_or_raise(authorization)

    if email not in ADMIN_ALLOWED_EMAILS:
        raise HTTPException(
            status_code=403,
            detail="Accesso non autorizzato.",
        )

    _log_login(email, "admin")

    return email


def verify_user_token(authorization: str | None) -> str:
    """
    Utente: admin (env) OPPURE utente demo attivo in users.json.
    Stessa auth Google, permessi dal registro e non dall'env.
    Pronto per le pagine demo (es. ImageLab limitata).
    """
    email = _verified_email_or_raise(authorization)

    if email in ADMIN_ALLOWED_EMAILS:
        _log_login(email, "admin")
        return email

    for u in _load_demo_users():
        if (u.get("email") or "").strip().lower() == email and u.get("active"):
            _log_login(email, "demo")
            return email

    raise HTTPException(
        status_code=403,
        detail="Accesso non autorizzato.",
    )


def verify_super_token(authorization: str | None) -> str:
    """
    Super user: admin (env) OPPURE utente demo attivo con flag super=True
    in users.json. Sblocca le funzioni "quasi admin" (fumetti, multifoto,
    history immagini) senza dare le chiavi admin complete.
    """
    email = _verified_email_or_raise(authorization)

    if email in ADMIN_ALLOWED_EMAILS:
        _log_login(email, "admin")
        return email

    for u in _load_demo_users():
        if (
            (u.get("email") or "").strip().lower() == email
            and u.get("active")
            and u.get("super")
        ):
            _log_login(email, "super")
            return email

    raise HTTPException(
        status_code=403,
        detail="Accesso non autorizzato.",
    )


def get_connection():
    config = {
        "host": os.environ.get("PGHOST", "localhost"),
        "port": os.environ.get("PGPORT", "5432"),
        "dbname": os.environ.get("PGDATABASE"),
        "user": os.environ.get("PGUSER"),
        "password": os.environ.get("PGPASSWORD"),
    }
    missing = [key for key in ("dbname", "user", "password") if not config[key]]
    if missing:
        raise RuntimeError(
            "Configurazione PostgreSQL mancante in gateway.env: "
            + ", ".join(missing)
        )
    return psycopg2.connect(**config)


# Fresh Story contexts are owned by the verified account and agent.
_story_context_table_ready = False


def _ensure_story_context_table():
    global _story_context_table_ready
    if _story_context_table_ready:
        return
    conn = get_connection()
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute("""
                    CREATE TABLE IF NOT EXISTS story_context_sessions (
                        chat_id BIGINT PRIMARY KEY,
                        email TEXT NOT NULL,
                        agent TEXT NOT NULL,
                        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                        expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '30 days')
                    )
                """)
                cur.execute("""
                    CREATE INDEX IF NOT EXISTS idx_story_context_owner
                    ON story_context_sessions (email, agent, expires_at)
                """)
        _story_context_table_ready = True
    finally:
        conn.close()


def _create_story_context(email: str, agent: str) -> int:
    _ensure_story_context_table()
    conn = get_connection()
    try:
        with conn:
            with conn.cursor() as cur:
                for _ in range(5):
                    chat_id = random.randint(1_000_000_000, 9_999_999_999)
                    try:
                        cur.execute(
                            "INSERT INTO story_context_sessions (chat_id, email, agent) VALUES (%s, %s, %s)",
                            (chat_id, email, agent),
                        )
                        return chat_id
                    except psycopg2.IntegrityError:
                        conn.rollback()
                raise HTTPException(status_code=503, detail="Unable to allocate a fresh Story context.")
    finally:
        conn.close()


def _resolve_story_context(email: str, agent: str, requested_chat_id: int | None) -> int:
    personal_chat_id = _get_story_chat_id(email)
    if requested_chat_id is None or requested_chat_id == personal_chat_id:
        if personal_chat_id is None:
            raise HTTPException(status_code=403, detail=f"{agent} requires a personal chat_id.")
        return personal_chat_id

    _ensure_story_context_table()
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """SELECT 1 FROM story_context_sessions
                   WHERE chat_id = %s AND email = %s AND agent = %s
                     AND expires_at > now()""",
                (requested_chat_id, email, agent),
            )
            if not cur.fetchone():
                raise HTTPException(status_code=403, detail="Story context does not belong to this account or has expired.")
        return requested_chat_id
    finally:
        conn.close()


# --------------------------------------------------------------------------
# LOGIN LOG — chi si collega e quando (Postgres, tabella login_log)
# --------------------------------------------------------------------------
# Scrive una riga per accesso riuscito (admin o demo), al massimo una ogni
# 30 minuti per email: si vedono sessioni e nuovi arrivi senza una riga per
# ogni singola chiamata API. Consultabile dalla tab QueryDb (SELECT).
# La notifica email a Danny e' rimandata: nessun SMTP configurato per ora.

_login_table_ready = False


def _ensure_login_table():
    global _login_table_ready

    if _login_table_ready:
        return

    conn = get_connection()
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS login_log (
                        id SERIAL PRIMARY KEY,
                        email TEXT NOT NULL,
                        role TEXT NOT NULL,
                        logged_at TIMESTAMPTZ NOT NULL DEFAULT now()
                    )
                    """
                )
        _login_table_ready = True
    finally:
        conn.close()


def _log_login(email: str, role: str):
    """
    Registra l'accesso riuscito di email/role.
    Mai rompere l'auth per un problema di log: errori silenziosi.
    """
    try:
        _ensure_login_table()
        conn = get_connection()
        try:
            with conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT 1 FROM login_log "
                        "WHERE email = %s "
                        "AND logged_at > now() - interval '30 minutes'",
                        (email,),
                    )
                    if cur.fetchone():
                        return
                    cur.execute(
                        "INSERT INTO login_log (email, role) "
                        "VALUES (%s, %s)",
                        (email, role),
                    )
        finally:
            conn.close()
    except Exception:
        pass


# --------------------------------------------------------------------------
# GIT ADMIN — QueryDB - API
# --------------------------------------------------------------------------
app.include_router(
    build_git_admin_router(verify_admin_token)
)

# Branches Admin:
app.include_router(
    build_git_admin_branches_router(verify_admin_token)
)

# Patch Admin: applica una patch da incoming_files (preview + conferma)
app.include_router(
    build_git_admin_patches_router(verify_admin_token)
)

# QUERYDB — browse DB read-only per QueryDb.jsx
app.include_router(
    build_query_db_router(verify_admin_token, get_connection)
)

# FUMETTI — tab Fumetti di ImageLab: 1 foto + fumetti disegnati con Pillow
app.include_router(
    build_bubbles_router(verify_user_token)
)
app.include_router(
    build_comic_page_router(verify_user_token)
)

# GraDV Archive — catalogo read-only delle immagini in history.db
app.include_router(
    build_gradv_archive_router(
        verify_super_token,
        lambda email: _get_image_history_owner_chat_id(email),
        lambda email: email in ADMIN_ALLOWED_EMAILS,
    )
)

# GraDV PROC — start/stop/restart del processo GraDV (UI + model server)
app.include_router(
    build_gradv_proc_router(verify_admin_token)
)

# PERSONAGGI — CRUD con ownership per account (Admin globale, Super personale).
# La callback risolve il chat_id permanente dell'account; non usa mai quello
# temporaneo della singola sessione/Fresh Context.
def _personaggi_access(authorization: str | None) -> tuple[str, bool, int | None]:
    email = verify_super_token(authorization)
    is_admin = email in ADMIN_ALLOWED_EMAILS
    owner_chat_id = _get_story_chat_id(email)
    if not is_admin and owner_chat_id is None:
        raise HTTPException(
            status_code=403,
            detail="Nessun chat_id personale configurato per questo account.",
        )
    return email, is_admin, owner_chat_id


app.include_router(
    build_personaggi_router(_personaggi_access, get_connection)
)

# NEWS DRAFT — bozza articolo AI News (Test7): translate + publish
app.include_router(
    build_news_draft_router(verify_admin_token)
)

# I18N ADMIN — editor locale del sito (I18nAdmin.jsx)
app.include_router(
    build_i18n_router(verify_admin_token)
)

# --------------------------------------------------------------------------
# CONFIGURAZIONE AGENTE ADMIN
# --------------------------------------------------------------------------
# NON entra nel dict AGENTS pubblico apposta.
# Resta raggiungibile solo via Telegram / /api/admin/chat.
ADMIN_AGENT = {
    "port": 8082,
    "path": "/ask",
    "payload": "message",
}


# --------------------------------------------------------------------------
# FORWARD CONDIVISO
# --------------------------------------------------------------------------
async def forward_to_agent(
    config: dict,
    prompt: str,
    chat_id: int,
    language: str,
    agent_label: str,
    user_email: str | None = None,
    extra_payload: dict | None = None,
):
    """
    Logica di forward condivisa tra /api/chat e /api/admin/chat.
    """
    port = config["port"]
    path = config["path"]
    payload_field = config["payload"]

    target_url = f"http://127.0.0.1:{port}{path}"

    payload = {
        payload_field: prompt,
        "language": language,
        "chat_id": chat_id,
    }

    if user_email:
        # L'agente può usarlo per registrare CHI ha parlato
        # (log su PostgreSQL).
        payload["user_email"] = user_email

    if extra_payload:
        payload.update(extra_payload)

    async with httpx.AsyncClient(timeout=300.0) as client:
        try:
            response = await client.post(
                target_url,
                json=payload,
            )

            if response.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail={
                        "agent": agent_label,
                        "target": target_url,
                        "status": response.status_code,
                        "response": response.text,
                    },
                )

            result = response.json()
            if agent in ("Story Whisper", "Night Story") and isinstance(result, dict):
                result["chat_id"] = resolved_chat_id
            return result

        except HTTPException:
            raise

        except httpx.RequestError as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere {agent_label} "
                    f"sulla porta {port}: {str(e)}"
                ),
            )


# --------------------------------------------------------------------------
# CORS
# --------------------------------------------------------------------------
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --------------------------------------------------------------------------
# CONFIGURAZIONE AGENTI PUBBLICI
# --------------------------------------------------------------------------
# Lele Admin è volutamente escluso.
AGENTS = {
    "Lele I": {
        "port": 8080,
        "path": "/ask",
        "payload": "message",
    },
    "Bar_AI demo": {
        "port": 8081,
        "path": "/ask",
        "payload": "message",
    },
    "Story Whisper": {
        "port": 8088,
        "path": "/ask",
        "payload": "message",
        "audio_path": "/ask/audio",
    },
    "Night Story": {
        "port": 8666,
        "path": "/ask",
        "payload": "message",
        "audio_path": "/ask/audio",
    },
}


# --------------------------------------------------------------------------
# CHAT REQUEST
# --------------------------------------------------------------------------
class ChatRequest(BaseModel):
    agent: str
    prompt: str
    chat_id: int | None = None
    language: str = "en"
    # Opzionali: entrambi gli agenti Story supportano il modello narratore;
    # character resta specifico di Night Story.
    model: str | None = None
    character: str | None = None
    # A fresh context is an isolated conversation and disables retrieval on its first turn.
    fresh_context: bool = False
    # Explicit retrieval switch; saving the current exchange remains enabled.
    use_memory: bool = True


# Whitelist per il selettore modello/character via /api/chat.
# Story Whisper + Night Story: model = gemma4|llama3|mistral|qwen2.5|deepseek-r1
# Night Story only: character = horror|drammatica|comico|ose|ricerca|random|amore|culturale
CHAT_ALLOWED_MODELS = {
    "gemma4", "llama3", "mistral", "qwen2.5", "deepseek-r1",
}
CHAT_ALLOWED_CHARACTERS = {
    "horror", "drammatica", "comico", "ose",
    "ricerca", "random", "amore", "culturale",
}


# --------------------------------------------------------------------------
# ROOT
# --------------------------------------------------------------------------
@app.get("/")
async def root():
    # Versione Pillow installata (per il box GraDV/Pillow in LeleAdmin):
    # lettura locale, nessun overhead di rete.
    try:
        import PIL

        pillow_version = PIL.__version__
    except Exception:
        pillow_version = None

    return {
        "status": "Gateway Online",
        "agents": list(AGENTS.keys()),
        "pillow": pillow_version,
    }


# --------------------------------------------------------------------------
# BAR AI PROXY
# --------------------------------------------------------------------------
class BarAIRequest(BaseModel):
    question: str
    plan: str = "Basic"
    restaurant_id: int = 1
    user_id: str = "default"
    sql_model: str = "llama3"
    business_model: str = "gemma4"


@app.api_route("/api/bar-ai/ask", methods=["POST", "OPTIONS"])
@app.api_route("/api/bar-ai/ask/", methods=["POST", "OPTIONS"])
async def bar_ai_ask(req: BarAIRequest | None = None):
    # Nota: se FastAPI riceve OPTIONS con payload vuoto, req sarà None
    # e rispondiamo subito OK 200 (preflight CORS).

    target_url = "http://127.0.0.1:8081/ask"

    if req is None:
        return {"status": "ok"}

    payload = {
        "question": req.question,
        "plan": req.plan,
        "restaurant_id": req.restaurant_id,
        "user_id": req.user_id,
        "sql_model": req.sql_model,
        "business_model": req.business_model,
    }

    async with httpx.AsyncClient(timeout=300.0) as client:
        try:
            response = await client.post(
                target_url,
                json=payload
            )
        except Exception as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere Bar AI "
                    f"su porta 8081: {str(e)}"
                )
            )

    if response.status_code >= 400:
        raise HTTPException(
            status_code=response.status_code,
            detail=response.text,
        )

    return response.json()


# --------------------------------------------------------------------------
# CHAT TESTUALE
# --------------------------------------------------------------------------
@app.post("/api/chat")
@app.post("/api/chat/")
async def chat_router(req: ChatRequest, authorization: str | None = Header(None)):
    config = AGENTS.get(req.agent)

    if not config:
        raise HTTPException(
            status_code=400,
            detail=f"Agente '{req.agent}' non configurato.",
        )

    # Story agents use a server-resolved identity when authenticated.
    # fresh_context creates a one-off conversation ID for BOTH agents.
    # Legacy anonymous sessions keep working, but cannot target a reserved ID.
    if req.agent in ("Story Whisper", "Night Story"):
        if authorization and authorization.startswith("Bearer "):
            user_email = verify_user_token(authorization)
            if req.fresh_context:
                resolved_chat_id = _create_story_context(user_email, req.agent)
            else:
                resolved_chat_id = _resolve_story_context(user_email, req.agent, req.chat_id)
        else:
            if req.fresh_context or req.chat_id is None:
                resolved_chat_id = random.randint(1_000_000_000, 9_999_999_999)
            else:
                reserved_ids = {int(value) for value in ADMIN_USER_CHAT_IDS.values()}
                for user in _load_demo_users():
                    if user.get("active") and user.get("chat_id") is not None:
                        try:
                            reserved_ids.add(int(user["chat_id"]))
                        except (TypeError, ValueError):
                            pass
                if req.chat_id in reserved_ids:
                    raise HTTPException(status_code=403, detail="This story memory belongs to an authenticated account.")
                resolved_chat_id = req.chat_id
    else:
        resolved_chat_id = req.chat_id if req.chat_id is not None else 1010101010

    port = config["port"]
    path = config["path"]
    payload_field = config["payload"]

    target_url = f"http://127.0.0.1:{port}{path}"

    payload = {
        payload_field: req.prompt,
        "language": req.language,
        "chat_id": resolved_chat_id,
    }
    if req.agent in ("Story Whisper", "Night Story"):
        payload["use_memory"] = bool(req.use_memory and not req.fresh_context)

    # Selettore modello (es. Night Story): inoltrato solo se valido.
    if req.model:
        if req.model not in CHAT_ALLOWED_MODELS:
            raise HTTPException(
                status_code=400,
                detail=f"Model '{req.model}' non valido.",
            )
        payload["model"] = req.model

    if req.character:
        if req.character not in CHAT_ALLOWED_CHARACTERS:
            raise HTTPException(
                status_code=400,
                detail=f"Character '{req.character}' non valido.",
            )
        payload["character"] = req.character

    async with httpx.AsyncClient(timeout=300.0) as client:
        try:
            response = await client.post(
                target_url,
                json=payload,
            )

            if response.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail={
                        "agent": req.agent,
                        "target": target_url,
                        "status": response.status_code,
                        "response": response.text,
                    },
                )

            try:
                result = response.json()
                if req.agent in ("Story Whisper", "Night Story") and isinstance(result, dict):
                    # Il frontend può associare la storia salvata alla sessione
                    # narrativa realmente usata, anche con Nuovo contesto.
                    result["chat_id"] = resolved_chat_id
                return result
            except ValueError as exc:
                raise HTTPException(
                    status_code=502,
                    detail={
                        "agent": req.agent,
                        "target": target_url,
                        "error": "L'agente ha restituito una risposta non JSON.",
                        "content_type": response.headers.get("content-type"),
                        "response": response.text[:500],
                    },
                ) from exc

        except HTTPException:
            raise

        except httpx.RequestError as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere {req.agent} "
                    f"sulla porta {port}: {str(e)}"
                ),
            )


# --------------------------------------------------------------------------
# CHAT AUDIO
# --------------------------------------------------------------------------
@app.post("/api/chat/audio")
@app.post("/api/chat/audio/")
async def chat_router_audio(
    audio: UploadFile = File(...),
    agent: str = Form(...),
    chat_id: int | None = Form(None),
    language: str = Form("en"),
    model: str | None = Form(None),
    fresh_context: bool = Form(False),
    use_memory: bool = Form(True),
    wants_tts: bool = Form(False),
    authorization: str | None = Header(None),
):
    config = AGENTS.get(agent)

    if not config:
        raise HTTPException(
            status_code=400,
            detail=f"Agente '{agent}' non configurato.",
        )

    audio_path = config.get("audio_path")

    if not audio_path:
        raise HTTPException(
            status_code=400,
            detail=f"'{agent}' non supporta l'input audio.",
        )

    if model and agent in ("Story Whisper", "Night Story") and model not in CHAT_ALLOWED_MODELS:
        raise HTTPException(status_code=400, detail=f"Model '{model}' non valido.")

    resolved_chat_id = chat_id if chat_id is not None else 1010101010
    if agent in ("Story Whisper", "Night Story"):
        if chat_id is not None and chat_id <= 0 and not fresh_context:
            raise HTTPException(status_code=400, detail="chat_id positivo obbligatorio per gli agenti Story.")
        if authorization and authorization.startswith("Bearer "):
            user_email = verify_user_token(authorization)
            if fresh_context:
                resolved_chat_id = _create_story_context(user_email, agent)
            else:
                resolved_chat_id = _resolve_story_context(user_email, agent, chat_id)
        else:
            if fresh_context or chat_id is None:
                resolved_chat_id = random.randint(1_000_000_000, 9_999_999_999)
            else:
                reserved_ids = {int(value) for value in ADMIN_USER_CHAT_IDS.values()}
                for user in _load_demo_users():
                    if user.get("active") and user.get("chat_id") is not None:
                        try:
                            reserved_ids.add(int(user["chat_id"]))
                        except (TypeError, ValueError):
                            pass
                if chat_id in reserved_ids:
                    raise HTTPException(status_code=403, detail="This story memory belongs to an authenticated account.")

    port = config["port"]
    target_url = f"http://127.0.0.1:{port}{audio_path}"

    audio_bytes = await audio.read()

    async with httpx.AsyncClient(timeout=300.0) as client:
        try:
            files = {
                "file": (
                    audio.filename or "recording.webm",
                    audio_bytes,
                    audio.content_type,
                )
            }

            data = {
                "chat_id": str(resolved_chat_id),
                "language": language,
            }
            if agent in ("Story Whisper", "Night Story"):
                data["use_memory"] = "false" if fresh_context or not use_memory else "true"
            if wants_tts and agent in ("Story Whisper", "Night Story"):
                data["wants_tts"] = "true"
            if model and agent in ("Story Whisper", "Night Story"):
                data["model"] = model

            response = await client.post(
                target_url,
                files=files,
                data=data,
            )

            if response.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail={
                        "agent": agent,
                        "target": target_url,
                        "status": response.status_code,
                        "response": response.text,
                    },
                )

            result = response.json()
            if agent in ("Story Whisper", "Night Story") and isinstance(result, dict):
                result["chat_id"] = resolved_chat_id
            return result

        except HTTPException:
            raise

        except httpx.RequestError as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere {agent} "
                    f"sulla porta {port}: {e}"
                ),
            )


# --------------------------------------------------------------------------
# TTS PROXY
# --------------------------------------------------------------------------
@app.get("/api/chat/tts/{agent}/{filename}")
@app.get("/api/chat/tts/{agent}/{filename}/")
async def tts_proxy(agent: str, filename: str):
    config = AGENTS.get(agent)

    if not config:
        raise HTTPException(
            status_code=400,
            detail=f"Agente '{agent}' non configurato.",
        )

    port = config["port"]
    target_url = f"http://127.0.0.1:{port}/tts/{filename}"

    async with httpx.AsyncClient(timeout=60.0) as client:
        try:
            response = await client.get(target_url)

            if response.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail=(
                        f"Audio non trovato per "
                        f"'{agent}' ({filename})."
                    ),
                )

            return Response(
                content=response.content,
                media_type="audio/ogg",
            )

        except HTTPException:
            raise

        except httpx.RequestError as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere {agent} "
                    f"sulla porta {port}: {e}"
                ),
            )


# --------------------------------------------------------------------------
# ADMIN DICTATION — trascrizione e salvataggio nella cartella Dettatura di Leles
# --------------------------------------------------------------------------
@app.post("/api/admin/dettatura")
async def admin_dictation(
    audio: UploadFile = File(...),
    language: str = Form("it"),
    authorization: str | None = Header(None),
):
    verify_admin_token(authorization)
    raw = await audio.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Audio vuoto.")
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Audio oltre 25 MB.")
    try:
        async with httpx.AsyncClient(timeout=300.0) as client:
            response = await client.post(
                "http://127.0.0.1:8082/dictation",
                files={"audio": (audio.filename or "recording.webm", raw, audio.content_type or "audio/webm")},
                data={"language": language},
            )
        if response.status_code >= 400:
            detail = response.json().get("detail", response.text)
            raise HTTPException(status_code=response.status_code, detail=detail)
        return response.json()
    except HTTPException:
        raise
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail=f"Impossibile raggiungere Leles: {exc}")


# --------------------------------------------------------------------------
# ADMIN TRANSCRIPTION — solo testo, senza LLM o salvataggi persistenti
# --------------------------------------------------------------------------
@app.post("/api/admin/transcribe")
async def admin_transcribe(
    audio: UploadFile = File(...),
    # Vuoto = rilevamento automatico Whisper.
    language: str = Form(""),
    authorization: str | None = Header(None),
):
    verify_admin_token(authorization)
    raw = await audio.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Audio vuoto.")
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Audio oltre 25 MB.")
    try:
        async with httpx.AsyncClient(timeout=300.0) as client:
            response = await client.post(
                "http://127.0.0.1:8082/transcribe",
                files={"audio": (audio.filename or "recording.webm", raw, audio.content_type or "audio/webm")},
                data={"language": language},
            )
        if response.status_code >= 400:
            try:
                detail = response.json().get("detail", response.text)
            except ValueError:
                detail = response.text
            raise HTTPException(status_code=response.status_code, detail=detail)
        return response.json()
    except HTTPException:
        raise
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail=f"Impossibile raggiungere Leles: {exc}")



# --------------------------------------------------------------------------
# ADMIN TRANSLATION — isolata dalla chat e senza memoria
# --------------------------------------------------------------------------
class AdminTranslationRequest(BaseModel):
    text: str
    target_language: str


@app.post("/api/admin/translate")
async def admin_translate(
    req: AdminTranslationRequest,
    authorization: str | None = Header(None),
):
    verify_admin_token(authorization)
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="Testo da tradurre mancante.")
    try:
        async with httpx.AsyncClient(timeout=300.0) as client:
            response = await client.post(
                "http://127.0.0.1:8082/translate",
                json={
                    "text": req.text,
                    "target_language": req.target_language,
                },
            )
        if response.status_code >= 400:
            try:
                detail = response.json().get("detail", response.text)
            except ValueError:
                detail = response.text
            raise HTTPException(status_code=response.status_code, detail=detail)
        return response.json()
    except HTTPException:
        raise
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail=f"Impossibile raggiungere Leles: {exc}")


# --------------------------------------------------------------------------
# ADMIN CHAT
# --------------------------------------------------------------------------
class AdminChatRequest(BaseModel):
    prompt: str
    chat_id: int = 1010101011
    language: str = "en"
    # Opzioni facoltative: i client legacy continuano a funzionare.
    use_memory: bool | None = None
    temperature: float | None = None
    wants_tts: bool = False
    # I client web usano il job polling per evitare il limite HTTP di Cloudflare.
    async_mode: bool = False


# Job in memoria del singolo processo gateway. La richiesta LLM continua
# anche se il browser mobile va in background o chiude la connessione HTTP.
ADMIN_CHAT_JOBS: dict[str, dict] = {}
ADMIN_CHAT_JOB_TTL = 3600


async def _execute_admin_chat(req: AdminChatRequest, email: str):
    chat_id = ADMIN_USER_CHAT_IDS.get(email, req.chat_id)
    result = await forward_to_agent(
        ADMIN_AGENT,
        req.prompt,
        chat_id,
        req.language,
        "Lele Admin",
        user_email=email,
        extra_payload={
            key: value
            for key, value in (
                ("use_memory", req.use_memory),
                ("temperature", req.temperature),
            )
            if value is not None
        },
    )

    # La sintesi è opzionale: la risposta testuale resta disponibile anche
    # se Piper/ffmpeg non sono installati o la generazione audio fallisce.
    if req.wants_tts and isinstance(result, dict):
        spoken_text = result.get("answer") or result.get("response") or ""
        if isinstance(spoken_text, str) and spoken_text.strip():
            try:
                async with httpx.AsyncClient(timeout=300.0) as client:
                    tts_response = await client.post(
                        "http://127.0.0.1:8082/tts/synthesize",
                        json={"text": spoken_text, "language": req.language},
                    )
                if tts_response.status_code == 200:
                    result.update(tts_response.json())
                else:
                    result["audio_error"] = tts_response.text[:500]
            except httpx.RequestError as exc:
                result["audio_error"] = str(exc)[:500]
    return result


async def _run_admin_chat_job(job_id: str, req: AdminChatRequest, email: str):
    try:
        result = await _execute_admin_chat(req, email)
        ADMIN_CHAT_JOBS[job_id].update(
            status="completed",
            result=result,
            updated_at=time.time(),
        )
    except Exception as exc:
        detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
        status_code = exc.status_code if isinstance(exc, HTTPException) else 500
        ADMIN_CHAT_JOBS[job_id].update(
            status="failed",
            error=detail,
            status_code=status_code,
            updated_at=time.time(),
        )


@app.post("/api/admin/chat")
@app.post("/api/admin/chat/")
async def admin_chat_router(
    req: AdminChatRequest,
    authorization: str | None = Header(None),
):
    email = verify_admin_token(authorization)

    if req.async_mode:
        now = time.time()
        # Scarta i job terminati/scaduti; non tocca quelli ancora in corso.
        for key, job in list(ADMIN_CHAT_JOBS.items()):
            if job.get("status") in ("completed", "failed") and now - job.get("updated_at", now) > ADMIN_CHAT_JOB_TTL:
                ADMIN_CHAT_JOBS.pop(key, None)
        if sum(1 for job in ADMIN_CHAT_JOBS.values() if job.get("status") in ("queued", "running")) >= 8:
            raise HTTPException(status_code=429, detail="Troppe richieste Leles già in elaborazione.")
        job_id = uuid.uuid4().hex
        ADMIN_CHAT_JOBS[job_id] = {
            "owner": email,
            "status": "running",
            "created_at": now,
            "updated_at": now,
        }
        asyncio.create_task(_run_admin_chat_job(job_id, req, email))
        return {"job_id": job_id, "status": "running"}

    return await _execute_admin_chat(req, email)


@app.get("/api/admin/chat/jobs/{job_id}")
async def admin_chat_job_status(job_id: str, authorization: str | None = Header(None)):
    # Poll frequenti: verifica lo stesso ID token e permesso admin senza
    # eseguire il login-log ad ogni singolo controllo di stato.
    email = _verified_email_or_raise(authorization)
    if email not in ADMIN_ALLOWED_EMAILS:
        raise HTTPException(status_code=403, detail="Accesso non autorizzato.")
    if not re.fullmatch(r"[a-f0-9]{32}", job_id):
        raise HTTPException(status_code=400, detail="ID richiesta non valido.")
    job = ADMIN_CHAT_JOBS.get(job_id)
    if not job or job.get("owner") != email:
        raise HTTPException(status_code=404, detail="Richiesta non trovata o scaduta.")
    response = {"job_id": job_id, "status": job["status"]}
    if job["status"] == "completed":
        response["result"] = job.get("result")
    elif job["status"] == "failed":
        response["error"] = job.get("error")
        response["status_code"] = job.get("status_code", 500)
    return response


@app.get("/api/admin/chat/tts/{filename}")
@app.get("/api/admin/chat/tts/{filename}/")
async def admin_chat_tts(filename: str, authorization: str | None = Header(None)):
    verify_admin_token(authorization)
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,200}", filename):
        raise HTTPException(status_code=400, detail="Nome file audio non valido.")

    target_url = f"http://127.0.0.1:8082/tts/{filename}"
    async with httpx.AsyncClient(timeout=60.0) as client:
        try:
            response = await client.get(target_url)
            if response.status_code == 404:
                raise HTTPException(status_code=404, detail="Audio non trovato.")
            if response.status_code >= 400:
                raise HTTPException(status_code=502, detail="Errore nel recupero audio da Leles.")
            return Response(content=response.content, media_type="audio/ogg")
        except HTTPException:
            raise
        except httpx.RequestError as exc:
            raise HTTPException(status_code=502, detail=f"Impossibile raggiungere Leles TTS: {exc}")


# ==========================================================================
# AGENT ARENA — BOT TO BOT LAB TEST 2
# ==========================================================================

ARENA_AGENT_PORTS = {
    "night_story": 8666,
    "story_whisper": 8088,
    "leles": 8082,
    "super_leles": 8082,
    "qe": 8082,
}


# Run attivi in memoria.
#
# L'Arena usa la memoria per il live polling.
# La persistenza storica è PostgreSQL.
ARENA_RUNS: dict[str, dict] = {}


MAX_PARTICIPANTS = 12
# 1 = anche un solo bot (improve mirato dalla pagina /improve).
MIN_PARTICIPANTS = 1

# Tetti anti-costo / anti-abuso.
MAX_TURNS = 50
MAX_TOTAL_MESSAGES = 600
MAX_ACTIVE_RUNS = 3
RUN_TTL_SECONDS = 3600

# "PAUSED" = mano alzata: il run è fermo in attesa dell'umano,
# quindi conta come run attivo.
ACTIVE_STATUSES = ("STARTING", "RUNNING", "PAUSED")
FINISHED_STATUSES = ("COMPLETED", "STOPPED", "ERROR")

# Raise hand: tetti anti-abuso per gli interventi umani.
# MAX_HUMAN_CHARS DEVE restare allineato con B2B.jsx e Test3.jsx.
MAX_HUMAN_CHARS = 2000
MAX_HUMAN_INTERVENTIONS = 20
# Se nessuno interviene entro questo tempo, il run riprende da solo.
HAND_TIMEOUT_SECONDS = 600

# Allowlist: DEVE restare allineata con B2B.jsx e Test3.jsx.
# Questi sono i modelli consentiti per gli agenti normali.
ALLOWED_MODELS = {
    "gemma4",
    "llama3",
    "mistral",
    "qwen2.5",
    "deepseek-r1",
    "qwen2.5-coder:7b",
}

# Super-Leles può usare tutti i modelli esposti da Test4.jsx.
# In particolare può usare GPT-OSS e Qwen Coder.
SUPER_LELES_ALLOWED_MODELS = {
    "gemma4",
    "llama3",
    "mistral",
    "qwen2.5",
    "deepseek-r1",
    "qwen2.5-coder:7b",
    "gpt-oss:20b",
}

ALLOWED_CHARACTERS = {
    "horror",
    "drammatica",
    "comico",
    "ose",
    "ricerca",
    "random",
    "amore",
    "culturale",
}

ALLOWED_ROLES = {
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
}

# Topic delle Arena normali.
MAX_TOPIC_CHARS = 4000

# Topic delle Arena "improve": contiene un intero file .py
# (fino a _IMPROVE_MAX_CHARS = 40.000) più le istruzioni.
MAX_TOPIC_CHARS_IMPROVE = 48_000


class ArenaParticipant(BaseModel):
    agent: str
    character: str = ""
    role: str = ""
    model: str = ""


class AgentArenaRequest(BaseModel):
    participants: list[ArenaParticipant]

    world_source: str = "free"
    world_ref: str = ""
    topic: str = ""

    max_turns: int = 10

    # Modalità improve (pagina /improve):
    #  - ogni bot riceve il topic (file + regole) E l'ultima proposta,
    #    non solo il messaggio precedente;
    #  - i bot "qe" usano chat isolate; Super-Leles resta sulla chat
    #    admin perche in lele_api e un comando riservato.
    improve: bool = False


class ArenaInterveneRequest(BaseModel):
    # Testo vuoto = "riprendi senza scrivere".
    text: str = ""


def _validate_arena_request(req: AgentArenaRequest) -> None:
    """
    Validazione unica, usata dall'endpoint start.
    """
    n = len(req.participants)

    if not (MIN_PARTICIPANTS <= n <= MAX_PARTICIPANTS):
        raise HTTPException(
            status_code=400,
            detail=(
                f"Numero partecipanti deve essere "
                f"tra {MIN_PARTICIPANTS} e {MAX_PARTICIPANTS}."
            ),
        )

    if not 1 <= req.max_turns <= MAX_TURNS:
        raise HTTPException(
            status_code=400,
            detail=f"max_turns deve essere compreso tra 1 e {MAX_TURNS}.",
        )

    if req.max_turns * n > MAX_TOTAL_MESSAGES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Troppi messaggi totali "
                f"({req.max_turns * n}, massimo {MAX_TOTAL_MESSAGES}). "
                f"Riduci i giri o i partecipanti."
            ),
        )

    for i, p in enumerate(req.participants):
        if p.agent not in ARENA_AGENT_PORTS:
            raise HTTPException(
                status_code=400,
                detail=f"Agente non valido (slot {i}): {p.agent}",
            )

        if p.model:
            allowed_models = (
                SUPER_LELES_ALLOWED_MODELS
                if p.agent == "super_leles"
                else ALLOWED_MODELS
            )

            if p.model not in allowed_models:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Modello non consentito "
                        f"(slot {i}, agente {p.agent}): {p.model}"
                    ),
                )

        if p.character and p.character not in ALLOWED_CHARACTERS:
            raise HTTPException(
                status_code=400,
                detail=f"Character non valido (slot {i}): {p.character}",
            )

        if p.role and p.role not in ALLOWED_ROLES:
            raise HTTPException(
                status_code=400,
                detail=f"Ruolo non valido (slot {i}): {p.role}",
            )

    if req.world_source not in ("free", "emergence"):
        raise HTTPException(
            status_code=400,
            detail="world_source deve essere 'free' oppure 'emergence'.",
        )

    max_topic = (
        MAX_TOPIC_CHARS_IMPROVE
        if req.improve
        else MAX_TOPIC_CHARS
    )

    if len(req.topic) > max_topic:
        raise HTTPException(
            status_code=400,
            detail=f"Topic troppo lungo (massimo {max_topic} caratteri).",
        )

    if req.world_source == "emergence" and not str(req.world_ref).strip().isdigit():
        raise HTTPException(
            status_code=400,
            detail="world_ref deve essere l'ID numerico di un Emergence World.",
        )


def _arena_cleanup() -> None:
    """
    Rimuove dalla memoria i run finiti da più di RUN_TTL_SECONDS.
    """
    now = time.time()

    expired = [
        rid
        for rid, r in ARENA_RUNS.items()
        if r.get("status") in FINISHED_STATUSES
        and now - r.get("finished_at", now) > RUN_TTL_SECONDS
    ]

    for rid in expired:
        ARENA_RUNS.pop(rid, None)


def _arena_chat_id(
    run_id: str,
    idx: int,
) -> int:
    """
    Crea un chat_id deterministico diverso per ogni partecipante.
    """
    value = uuid.UUID(run_id).int

    return 100000000 + (
        (value + idx + 1) % 900000000
    )


async def _arena_call(
    agent_id: str,
    message: str,
    chat_id: int,
    character: str = "",
    role: str = "",
    model: str = "",
):
    """
    Chiama un agente locale per un singolo turno Arena.

    Super-Leles usa la stessa porta di Leles (8082), ma viene
    attivato esplicitamente tramite il trigger "sl ".
    """

    port = ARENA_AGENT_PORTS.get(
        agent_id
    )

    if port is None:
        raise RuntimeError(
            f"Agente arena non configurato: {agent_id}"
        )

    # --------------------------------------------------
    # SUPER-LELES
    # --------------------------------------------------
    # Super-Leles vive sulla stessa API di Leles, ma il
    # Timoniere lo attiva tramite il trigger "sl ".
    if agent_id == "super_leles":

        prompt = f"sl {message}".strip()

        payload = {
            "message": prompt,
            "chat_id": chat_id,
        }

        if model:
            payload["model"] = model

    # --------------------------------------------------
    # NIGHT STORY
    # --------------------------------------------------
    elif agent_id == "night_story":

        payload = {
            "message": message,
            "chat_id": chat_id,
        }

        if character:
            payload["character"] = character

        if model:
            payload["model"] = model

    # --------------------------------------------------
    # QE / LELES
    # --------------------------------------------------
    elif agent_id in (
        "qe",
        "leles",
    ):

        payload = {
            "message": message,
            "chat_id": chat_id,
        }

        if role:
            payload["role"] = role

        if model:
            payload["model"] = model

    # --------------------------------------------------
    # FALLBACK
    # --------------------------------------------------
    else:

        payload = {
            "message": message,
            "chat_id": chat_id,
        }

        if model:
            payload["model"] = model

    # Dichiara a lele_api QUALE agente sta chiamando l'Arena, cosi non
    # deve indovinarlo dalle parole del testo (route() usa trigger a
    # parole chiave: un file con "query" o "review" nel testo veniva
    # instradato al comando sbagliato). Se lele_api non conosce il campo
    # Pydantic lo ignora, quindi e retrocompatibile.
    
    if agent_id in ("qe", "super_leles"):
        payload["arena_agent"] = agent_id

    target_url = (
        f"http://127.0.0.1:{port}/ask"
    )

    async with httpx.AsyncClient(
        timeout=620.0
    ) as client:

        try:

            response = await client.post(
                target_url,
                json=payload,
            )

            if response.status_code >= 400:
                raise RuntimeError(
                    f"{agent_id} ha restituito "
                    f"HTTP {response.status_code}: "
                    f"{response.text}"
                )

            data = response.json()

        except httpx.RequestError as e:

            raise RuntimeError(
                f"Impossibile raggiungere "
                f"{agent_id} sulla porta {port}: {e}"
            )

    answer = (
        data.get("answer")
        or data.get("text")
        or ""
    )

    if not answer:
        raise RuntimeError(
            f"{agent_id} ha restituito "
            f"una risposta vuota."
        )

    return answer


async def _arena_load_world(
    world_ref: str,
    admin_chat_id: int | None,
) -> str:
    """
    Recupera un Emergence World già salvato tramite Leles.
    """

    world_ref = str(
        world_ref or ""
    ).strip()

    if not world_ref.isdigit():
        raise RuntimeError(
            "world_ref deve essere l'ID numerico "
            "di un Emergence World."
        )

    if admin_chat_id is None:
        raise RuntimeError(
            "Nessun chat_id Telegram configurato per questa email "
            "(ADMIN_USER_CHAT_IDS): impossibile leggere l'Emergence World."
        )

    result = await _arena_call(
        "leles",
        f"query world {world_ref}",
        admin_chat_id,
    )

    if not result:
        raise RuntimeError(
            f"Emergence World #{world_ref} vuoto."
        )

    if result.startswith("❌"):
        raise RuntimeError(result)

    return result


# --------------------------------------------------------------------------
# ARENA — DATABASE PERSISTENCE
# --------------------------------------------------------------------------

def _arena_db_create_run(
    run_id: str,
    cfg: AgentArenaRequest,
    world_id: int | None = None,
):
    """
    Crea il record Arena e tutti i partecipanti.
    """
    conn = get_connection()

    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO emergence.arena_runs (
                    run_id,
                    world_id,
                    world_source,
                    topic,
                    max_turns,
                    status
                )
                VALUES (
                    %s,
                    %s,
                    %s,
                    %s,
                    %s,
                    %s
                )
                RETURNING id
                """,
                (
                    run_id,
                    world_id,
                    cfg.world_source,
                    cfg.topic,
                    cfg.max_turns,
                    "STARTING",
                ),
            )

            arena_run_id = cur.fetchone()[0]

            for idx, p in enumerate(cfg.participants):
                cur.execute(
                    """
                    INSERT INTO emergence.arena_participants (
                        arena_run_id,
                        participant_index,
                        agent,
                        character,
                        role,
                        model
                    )
                    VALUES (
                        %s,
                        %s,
                        %s,
                        %s,
                        %s,
                        %s
                    )
                    """,
                    (
                        arena_run_id,
                        idx,
                        p.agent,
                        p.character,
                        p.role,
                        p.model,
                    ),
                )

        conn.commit()
        return arena_run_id

    except Exception:
        conn.rollback()
        raise

    finally:
        conn.close()


def _arena_db_add_turn(
    arena_run_id: int,
    turn_number: int,
    round_number: int,
    participant_index: int,
    agent: str,
    character: str,
    role: str,
    model: str,
    message: str,
):
    """
    Salva immediatamente un messaggio Arena.
    """
    conn = get_connection()

    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO emergence.arena_turns (
                    arena_run_id,
                    turn_number,
                    round_number,
                    participant_index,
                    agent,
                    character,
                    role,
                    model,
                    message
                )
                VALUES (
                    %s,
                    %s,
                    %s,
                    %s,
                    %s,
                    %s,
                    %s,
                    %s,
                    %s
                )
                """,
                (
                    arena_run_id,
                    turn_number,
                    round_number,
                    participant_index,
                    agent,
                    character,
                    role,
                    model,
                    message,
                ),
            )

        conn.commit()

    except Exception:
        conn.rollback()
        raise

    finally:
        conn.close()


def _arena_db_update_status(
    arena_run_id: int,
    status: str,
    error: str | None = None,
):
    """
    Aggiorna lo stato persistente del run.
    """
    conn = get_connection()

    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE emergence.arena_runs
                SET
                    status = %s,
                    error = %s,
                    started_at = CASE
                        WHEN %s = 'RUNNING'
                             AND started_at IS NULL
                        THEN CURRENT_TIMESTAMP
                        ELSE started_at
                    END,
                    ended_at = CASE
                        WHEN %s IN (
                            'COMPLETED',
                            'STOPPED',
                            'ERROR'
                        )
                        THEN CURRENT_TIMESTAMP
                        ELSE ended_at
                    END
                WHERE id = %s
                """,
                (
                    status,
                    error,
                    status,
                    status,
                    arena_run_id,
                ),
            )

        conn.commit()

    except Exception:
        conn.rollback()
        raise

    finally:
        conn.close()


def _arena_db_update_status_safe(
    arena_run_id: int,
    status: str,
):
    """
    Come _arena_db_update_status, ma non interrompe mai il run.

    Usata per PAUSED / RUNNING durante la mano alzata: se la colonna
    status ha un CHECK che non conosce 'PAUSED', il run non va in ERROR,
    resta solo lo stato in memoria (quello che legge il live polling).
    """
    try:
        _arena_db_update_status(
            arena_run_id,
            status,
        )
    except Exception as e:
        print(
            f"[arena] aggiornamento stato DB '{status}' "
            f"non riuscito (ignorato): {e}"
        )


async def _arena_handle_hand(
    run: dict,
    arena_run_id: int,
    round_number: int,
    last_msg: str,
) -> str:
    """
    Gestisce la "mano alzata".

    - mette il run in PAUSED
    - aspetta /intervene (oppure HAND_TIMEOUT_SECONDS)
    - se c'è un testo umano lo registra come turno agent="human"
      (memoria + DB) e lo accoda all'ultimo messaggio

    Ritorna il nuovo last_msg per il prossimo bot.

    Ogni bot riceve SOLO last_msg, quindi il testo umano non lo sostituisce:
    viene concatenato alla risposta precedente.
    """

    run["status"] = "PAUSED"

    _arena_db_update_status_safe(
        arena_run_id,
        "PAUSED",
    )

    # Nessun await tra status=PAUSED e clear(): /intervene non può
    # inserirsi in mezzo.
    run["resume"].clear()

    try:
        await asyncio.wait_for(
            run["resume"].wait(),
            timeout=HAND_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        # Nessun intervento: il run riprende da solo.
        pass

    text = (
        run.get("human_text") or ""
    ).strip()

    run["human_text"] = ""
    run["hand"] = False
    run["status"] = "RUNNING"

    _arena_db_update_status_safe(
        arena_run_id,
        "RUNNING",
    )

    if not text:
        return last_msg

    message_number = len(run["turns"]) + 1

    run["turns"].append(
        {
            "id": message_number,
            "turn": round_number,
            "idx": -1,
            "agent": "human",
            "character": "",
            "role": "",
            "model": "",
            "text": text,
        }
    )

    try:
        _arena_db_add_turn(
            arena_run_id=arena_run_id,
            turn_number=message_number,
            round_number=round_number,
            participant_index=-1,
            agent="human",
            character="",
            role="",
            model="",
            message=text,
        )
    except Exception as e:
        # Il messaggio è comunque nel live; se il DB lo rifiuta
        # (es. vincoli su agent/participant_index) il run non si ferma.
        print(
            f"[arena] salvataggio turno umano su DB "
            f"non riuscito (ignorato): {e}"
        )

    return (
        f"{last_msg}\n\n"
        f"[Intervento umano]: {text}\n\n"
        f"Tieni conto dell'intervento umano nella tua risposta."
    )


async def _run_agent_arena(
    run_id: str,
    cfg: AgentArenaRequest,
    admin_chat_id: int | None = None,
    arena_run_id: int | None = None,
):
    """
    Esegue il loop round-robin su N partecipanti.

    max_turns = numero di giri completi.
    """

    run = ARENA_RUNS[run_id]

    if arena_run_id is None:
        raise RuntimeError(
            "Arena DB run id mancante."
        )

    try:

        # --------------------------------------------------
        # OPENING
        # --------------------------------------------------

        if cfg.world_source == "emergence":

            opening = await _arena_load_world(
                cfg.world_ref,
                admin_chat_id,
            )

        else:

            opening = (
                cfg.topic or ""
            ).strip()

        if not opening:

            raise RuntimeError(
                "Inserisci un topic oppure "
                "seleziona un Emergence World."
            )

        run["status"] = "RUNNING"

        _arena_db_update_status(
            arena_run_id,
            "RUNNING",
        )

        run["opening"] = opening

        last_msg = opening

        # --------------------------------------------------
        # ARENA LOOP — ROUND ROBIN SU N PARTECIPANTI
        # --------------------------------------------------

        for turn in range(cfg.max_turns):

            for idx, p in enumerate(cfg.participants):

                if run["stop"]:

                    run["status"] = "STOPPED"

                    _arena_db_update_status(
                        arena_run_id,
                        "STOPPED",
                    )

                    return

                # ----------------------------------------------
                # MANO ALZATA: pausa + intervento umano
                # ----------------------------------------------
                # Controllata prima di ogni turno di bot: il turno in
                # corso finisce sempre, poi il run si ferma qui.

                if run.get("hand"):

                    last_msg = await _arena_handle_hand(
                        run,
                        arena_run_id,
                        turn + 1,
                        last_msg,
                    )

                # ----------------------------------------------
                # MESSAGGIO IN INGRESSO AL BOT
                # ----------------------------------------------
                # Arena normale: il bot vede SOLO l'ultimo messaggio.
                #
                # Improve: dal secondo messaggio in poi il bot vede
                # anche il topic (file + regole anti-invenzione),
                # altrimenti lavora senza istruzioni e senza il file.

                msg_in = last_msg

                if cfg.improve and not (turn == 0 and idx == 0):
                    msg_in = (
                        f"{opening}\n\n"
                        f"=== ULTIMA PROPOSTA / MESSAGGIO PRECEDENTE ===\n"
                        f"{last_msg}"
                    )

                # Super-Leles usa SEMPRE la chat Telegram personale
                # dell'admin: in lele_api e un comando riservato
                # ("admin-only"), con una chat isolata risponderebbe
                # "Comando riservato al capitano." come se fosse una
                # proposta valida. Gli altri bot usano chat isolate.

                use_admin_chat = (
                    p.agent == "super_leles"
                    and admin_chat_id is not None
                )

                answer = await _arena_call(
                    agent_id=p.agent,
                    message=msg_in,
                    chat_id=(
                        admin_chat_id
                        if use_admin_chat
                        else _arena_chat_id(run_id, idx)
                    ),
                    character=p.character,
                    role=p.role,
                    model=p.model,
                )

                message_number = len(run["turns"]) + 1

                character = (
                    p.character
                    if p.agent == "night_story"
                    else ""
                )

                role = (
                    p.role
                    if p.agent in (
                        "qe",
                        "leles",
                    )
                    else ""
                )

                run["turns"].append(
                    {
                        "id": message_number,
                        "turn": turn + 1,
                        "idx": idx,
                        "agent": p.agent,
                        "character": character,
                        "role": role,
                        "model": p.model,
                        "text": answer,
                    }
                )

                _arena_db_add_turn(
                    arena_run_id=arena_run_id,
                    turn_number=message_number,
                    round_number=turn + 1,
                    participant_index=idx,
                    agent=p.agent,
                    character=character,
                    role=role,
                    model=p.model,
                    message=answer,
                )

                last_msg = answer

        # --------------------------------------------------
        # COMPLETED
        # --------------------------------------------------

        run["status"] = "COMPLETED"

        _arena_db_update_status(
            arena_run_id,
            "COMPLETED",
        )

    except asyncio.CancelledError:

        run["status"] = "STOPPED"

        _arena_db_update_status(
            arena_run_id,
            "STOPPED",
        )

        raise

    except Exception as e:

        run["status"] = "ERROR"
        run["error"] = str(e)

        try:
            _arena_db_update_status(
                arena_run_id,
                "ERROR",
                str(e),
            )
        except Exception as db_error:
            run["error"] = (
                f"{e} | DB status update failed: {db_error}"
            )

    finally:

        run["finished_at"] = time.time()


# --------------------------------------------------------------------------
# START ARENA  (Google auth obbligatoria)
# --------------------------------------------------------------------------
@app.post("/api/agent-arena/start")
async def agent_arena_start(
    req: AgentArenaRequest,
    authorization: str | None = Header(None),
):
    # Solo utenti Google autorizzati possono lanciare run.
    email = verify_admin_token(authorization)

    _validate_arena_request(req)

    _arena_cleanup()

    active = sum(
        1
        for r in ARENA_RUNS.values()
        if r.get("status") in ACTIVE_STATUSES
    )

    if active >= MAX_ACTIVE_RUNS:
        raise HTTPException(
            status_code=429,
            detail=(
                f"Troppi run attivi ({active}/{MAX_ACTIVE_RUNS}). "
                f"Ferma o attendi un run in corso."
            ),
        )

    run_id = str(
        uuid.uuid4()
    )

    # ------------------------------------------------------
    # PERSISTENZA DB
    # ------------------------------------------------------
    #
    # world_id resta None per ora.
    # Il World viene comunque recuperato da Leles quando
    # world_source == "emergence".
    # ------------------------------------------------------

    try:
        arena_run_id = _arena_db_create_run(
            run_id=run_id,
            cfg=req,
            world_id=None,
        )

    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Impossibile creare Arena run nel DB: {e}",
        )

    ARENA_RUNS[run_id] = {
        "status": "STARTING",
        "turns": [],
        "stop": False,
        "error": None,
        "opening": "",
        "task": None,
        "owner": email,
        "finished_at": None,
        "arena_run_id": arena_run_id,
        # --- raise hand ---
        "hand": False,
        "resume": asyncio.Event(),
        "human_text": "",
        "human_count": 0,
    }

    ARENA_RUNS[run_id]["task"] = (
        asyncio.create_task(
            _run_agent_arena(
                run_id,
                req,
                ADMIN_USER_CHAT_IDS.get(email),
                arena_run_id,
            )
        )
    )

    return {
        "run_id": run_id
    }


# --------------------------------------------------------------------------
# ARENA STATUS
# --------------------------------------------------------------------------
@app.get("/api/agent-arena/{run_id}")
async def agent_arena_status(
    run_id: str
):
    run = ARENA_RUNS.get(
        run_id
    )

    if not run:
        raise HTTPException(
            status_code=404,
            detail="Run arena non trovato.",
        )

    return {
        "status": run["status"],
        "turns": run["turns"],
        "error": run["error"],
        "opening": run.get(
            "opening",
            ""
        ),
        "hand_raised": bool(
            run.get("hand", False)
        ),
    }


# --------------------------------------------------------------------------
# ARENA STOP  (Google auth obbligatoria)
# --------------------------------------------------------------------------
@app.post("/api/agent-arena/{run_id}/stop")
async def agent_arena_stop(
    run_id: str,
    authorization: str | None = Header(None),
):
    verify_admin_token(authorization)

    run = ARENA_RUNS.get(
        run_id
    )

    if not run:
        raise HTTPException(
            status_code=404,
            detail="Run arena non trovato.",
        )

    run["stop"] = True

    # Stop immediato: cancella il task anche se un LLM sta rispondendo.
    # Il CancelledError è gestito in _run_agent_arena.
    task = run.get("task")

    if task is not None and not task.done():
        task.cancel()

    return {
        "status": "STOPPING"
    }


# --------------------------------------------------------------------------
# ARENA — RAISE HAND  (Google auth obbligatoria, solo il proprietario)
# --------------------------------------------------------------------------
def _arena_get_owned_run(
    run_id: str,
    email: str,
) -> dict:
    """
    Ritorna il run solo se esiste ed è di questa email.

    Se non è dell'utente risponde 404 (e non 403) apposta: il frontend
    fa logout su 401/403, e un run altrui non deve cacciare l'utente.
    """
    run = ARENA_RUNS.get(
        run_id
    )

    if not run or run.get("owner") != email:
        raise HTTPException(
            status_code=404,
            detail="Run arena non trovato.",
        )

    return run


@app.post("/api/agent-arena/{run_id}/hand")
async def agent_arena_hand(
    run_id: str,
    authorization: str | None = Header(None),
):
    """
    Alza la mano: il turno in corso finisce, poi il run va in PAUSED
    e aspetta /intervene.
    """
    email = verify_admin_token(authorization)

    run = _arena_get_owned_run(
        run_id,
        email,
    )

    if run["status"] == "PAUSED":
        return {
            "status": "PAUSED"
        }

    if run["status"] != "RUNNING":
        raise HTTPException(
            status_code=409,
            detail="Il run non è in esecuzione.",
        )

    run["hand"] = True

    return {
        "status": "HAND_RAISED"
    }


# --------------------------------------------------------------------------
# ARENA — INTERVENE  (Google auth obbligatoria, solo il proprietario)
# --------------------------------------------------------------------------
@app.post("/api/agent-arena/{run_id}/intervene")
async def agent_arena_intervene(
    run_id: str,
    req: ArenaInterveneRequest,
    authorization: str | None = Header(None),
):
    """
    Con il run in PAUSED: invia il testo umano (anche vuoto = riprendi
    senza scrivere) e sblocca il run. Il prossimo bot legge il testo
    insieme all'ultima risposta.
    """
    email = verify_admin_token(authorization)

    run = _arena_get_owned_run(
        run_id,
        email,
    )

    if run["status"] != "PAUSED":
        raise HTTPException(
            status_code=409,
            detail="Alza prima la mano: il run non è in pausa.",
        )

    text = (req.text or "").strip()

    if len(text) > MAX_HUMAN_CHARS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Messaggio troppo lungo "
                f"(massimo {MAX_HUMAN_CHARS} caratteri)."
            ),
        )

    if text:

        if run["human_count"] >= MAX_HUMAN_INTERVENTIONS:
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Troppi interventi umani in questo run "
                    f"(massimo {MAX_HUMAN_INTERVENTIONS})."
                ),
            )

        run["human_count"] += 1

    run["human_text"] = text
    run["resume"].set()

    return {
        "status": "RESUMING"
    }


# ============================================================
# IMPROVE — miglioramento file via pagina web (root multiple)
# ============================================================
# Come improver_agent.py: MAI sovrascrivere l'originale. Si salva
# sempre <file>.improved<ext> affiancato.
#
# Le root sono una WHITELIST: il client manda solo il nome della root
# ("leles", "airflow", ...), mai un path assoluto.

LELES_REPO_PATH = os.environ.get(
    "LELES_REPO_PATH",
    "/Users/danny/Desktop/Danny/leles",
)

# Ogni root: path, estensioni ammesse, prefissi consentiti (None = tutto).
IMPROVE_ROOTS = {
    "leles": {
        "path": LELES_REPO_PATH,
        "exts": {".py"},
        "only": None,
    },
    "airflow": {
        "path": os.environ.get(
            "AIRFLOW_DAGS_PATH",
            os.path.expanduser("~/Desktop/Danny/airflow/dags"),
        ),
        "exts": {".py"},
        "only": None,
    },
    "dv_site": {
        "path": os.environ.get(
            "DV_SITE_PATH",
            "/Users/danny/Desktop/Danny/dv-site",
        ),
        "exts": {".jsx", ".js", ".css", ".py"},
        # Solo sorgenti: niente dist, public, ecc.
        "only": ("src/", "gateway.py"),
    },
    "incoming": {
        "path": os.environ.get(
            "INCOMING_PATH",
            os.path.expanduser("~/Desktop/Danny/airflow/incoming_files"),
        ),
        "exts": {".py", ".jsx", ".js", ".css", ".sql", ".yaml", ".yml", ".md", ".txt"},
        "only": None,
    },
}

_IMPROVE_SKIP_DIRS = {
    ".venv", "venv", ".git", "__pycache__", ".pytest_cache",
    ".ruff_cache", "node_modules", "dist", "build",
}

_IMPROVE_MAX_CHARS = 40_000
_IMPROVE_MAX_SAVE_CHARS = 120_000
# Solo lettura per il diff web (purpose=diff): il confronto avviene nel
# browser, nessun LLM coinvolto, quindi il tetto puo' essere piu' alto.
_IMPROVE_MAX_DIFF_CHARS = 120_000


def _improve_root(root_name: str) -> tuple[str, dict]:
    cfg = IMPROVE_ROOTS.get(root_name)
    if not cfg or not cfg["path"] or not os.path.isdir(cfg["path"]):
        raise HTTPException(
            status_code=400,
            detail=f"Root non disponibile: {root_name}",
        )
    return os.path.realpath(cfg["path"]), cfg


def _improve_allowed(rel: str, cfg: dict) -> bool:
    rel = rel.replace(os.sep, "/")
    if ".improved." in os.path.basename(rel):
        return False
    if os.path.splitext(rel)[1].lower() not in cfg["exts"]:
        return False
    only = cfg["only"]
    if only and not any(rel == o or rel.startswith(o) for o in only):
        return False
    return True


def _improve_resolve(root_name: str, rel_path: str) -> str:
    """Path assoluto di un file ammesso dentro la root, senza escape."""
    root, cfg = _improve_root(root_name)
    target = os.path.realpath(os.path.join(root, rel_path))
    if not target.startswith(root + os.sep):
        raise HTTPException(
            status_code=400,
            detail="Percorso fuori dalla root.",
        )
    rel = os.path.relpath(target, root)
    if not _improve_allowed(rel, cfg):
        raise HTTPException(
            status_code=400,
            detail="File non ammesso per questa root.",
        )
    if not os.path.isfile(target):
        raise HTTPException(
            status_code=404,
            detail=f"File non trovato: {rel_path}",
        )
    return target



# --------------------------------------------------------------------------
# IMPROVE LOG VIEWER — sola lettura, allowlist esplicita, DAG esclusi
# Percorsi allineati a quelli configurati in leles/scripts/process_agent.py.
# --------------------------------------------------------------------------
_LOG_SOURCES = {
    "leles": {"label": "Leles", "root": os.environ.get("LELES_REPO_PATH", "/Users/danny/Desktop/Danny/leles"),
              "files": {"api": ("API Leles", "uvicorn_restart.log"), "telegram": ("Bot Telegram Leles", "leles_bot_restart.log")}},
    "bar_ai": {"label": "Bar AI", "root": "/Users/danny/Desktop/Danny/Work/bar_ai_demo/backend",
               "files": {"api": ("API Bar AI", "uvicorn_restart.log"), "telegram": ("Bot Telegram Bar AI", "telegram_bot_restart.log")}},
    "story_whisper": {"label": "Story Whisper", "root": "/Users/danny/Desktop/Danny/lele_story_whisper",
                      "files": {"api": ("API Story Whisper", "uvicorn_whisper.log"), "telegram": ("Bot Telegram Story Whisper", "story_whisper_run.log")}},
    "night_story": {"label": "Night Story", "root": "/Users/danny/Desktop/Danny/lele_night_story",
                    "files": {"api": ("API Night Story", "uvicorn_ns.log"), "telegram": ("Bot Telegram Night Story", "lele_ns_bot.log")}},
    "lele": {"label": "Lelé", "root": "/Users/danny/Desktop/Danny/lele",
             "files": {"api": ("API Lelé", "uvicorn_lele.log"), "telegram": ("Bot Telegram Lelé", "lele_bot_run.log")}},
    "dv_site": {"label": "Gateway / dv-site", "root": os.environ.get("DV_SITE_PATH", "/Users/danny/Desktop/Danny/dv-site"),
                "files": {"gateway": ("Gateway", "gateway_restart.log")}},
    "bn2_v2": {"label": "BN2 v2", "root": "/Users/danny/Desktop/Danny/dv-site/public/games/bn2-v2",
               "files": {"server": ("Server BN2 v2", "bn2_v2_restart.log")}},
}


def _redact_log_secrets(content: str) -> str:
    """Oscura credenziali riconoscibili prima di restituire qualsiasi log."""
    content = re.sub(r"(?i)(/bot)\d{6,}:[A-Za-z0-9_-]{20,}", r"\1[REDACTED]", content)
    content = re.sub(r"(?i)((?:telegram[_-]?)?bot[_-]?token\s*[:=]\s*)[^\s,;]+", r"\1[REDACTED]", content)
    content = re.sub(r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s]+", r"\1[REDACTED]", content)
    content = re.sub(r"(?i)((?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*)[^\s,;]+", r"\1[REDACTED]", content)
    return content


@app.get("/api/improve/logs")
async def improve_read_logs(
    service: str,
    log: str,
    lines: int = 300,
    authorization: str | None = Header(None),
):
    """Legge solo i file allowlistati; non espone percorsi arbitrari."""
    verify_admin_token(authorization)
    cfg = _LOG_SOURCES.get(service)
    if not cfg:
        raise HTTPException(status_code=400, detail="Servizio log non valido.")
    log_cfg = cfg["files"].get(log)
    if not log_cfg:
        raise HTTPException(status_code=400, detail="File log non valido.")

    lines = max(1, min(int(lines), 1000))
    label, filename = log_cfg
    root = os.path.realpath(cfg["root"])
    target = os.path.realpath(os.path.join(root, filename))
    if not target.startswith(root + os.sep):
        raise HTTPException(status_code=400, detail="Percorso log non valido.")
    if not os.path.isfile(target):
        return {"service": service, "service_label": cfg["label"], "log": log,
                "label": label, "filename": filename, "exists": False,
                "content": "Log non ancora creato.", "lines": 0}

    try:
        with open(target, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 512_000), os.SEEK_SET)
            raw = f.read()
        all_lines = raw.decode("utf-8", errors="replace").splitlines()
        selected = all_lines[-lines:]
        content = _redact_log_secrets("\n".join(selected))
        return {"service": service, "service_label": cfg["label"], "log": log,
                "label": label, "filename": filename, "exists": True,
                "content": content or "(log vuoto)", "lines": len(selected),
                "truncated": len(all_lines) > len(selected) or size > 512_000}
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Impossibile leggere il log: {exc}")

@app.get("/api/improve/files")
async def improve_list_files(authorization: str | None = Header(None)):
    """Elenco file di tutte le root disponibili."""
    verify_admin_token(authorization)

    files = []
    roots = []
    for name, cfg in IMPROVE_ROOTS.items():
        if not cfg["path"] or not os.path.isdir(cfg["path"]):
            continue
        roots.append(name)
        root = os.path.realpath(cfg["path"])
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in _IMPROVE_SKIP_DIRS]
            for fname in filenames:
                full = os.path.join(dirpath, fname)
                rel = os.path.relpath(full, root)
                if not _improve_allowed(rel, cfg):
                    continue
                try:
                    size = os.path.getsize(full)
                except OSError:
                    continue
                files.append({"root": name, "path": rel, "size": size})

    files.sort(key=lambda f: (f["root"], f["path"]))
    return {"files": files[:4000], "roots": roots, "total": len(files)}


@app.get("/api/improve/file")
async def improve_read_file(
    path: str,
    root: str = "leles",
    purpose: str = "arena",
    authorization: str | None = Header(None),
):
    """Contenuto di un file ammesso (per il topic Arena o per il diff web)."""
    verify_admin_token(authorization)

    target = _improve_resolve(root, path)
    with open(target, "r", encoding="utf-8", errors="replace") as f:
        content = f.read()

    # purpose=arena (default): tetto topic Arena, il file va a ogni bot.
    # purpose=diff: solo lettura per il confronto nel browser.
    max_chars = (
        _IMPROVE_MAX_DIFF_CHARS
        if purpose == "diff"
        else _IMPROVE_MAX_CHARS
    )

    if len(content) > max_chars:
        raise HTTPException(
            status_code=400,
            detail=(
                f"File troppo grande ({len(content)} caratteri, "
                f"limite {max_chars}). Spezzalo in moduli più piccoli."
            ),
        )

    return {"root": root, "path": path, "content": content, "size": len(content)}


@app.post("/api/improve/save")
async def improve_save_file(
    req: dict,
    authorization: str | None = Header(None),
):
    """Salva la versione migliorata come <file>.improved<ext> (mai l'originale)."""
    verify_admin_token(authorization)

    root_name = (req.get("root") or "leles").strip()
    rel_path = (req.get("path") or "").strip()
    code = req.get("code") or ""

    if not code.strip():
        raise HTTPException(status_code=400, detail="Nessun codice da salvare.")

    if len(code) > _IMPROVE_MAX_SAVE_CHARS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Codice troppo lungo ({len(code)} caratteri, "
                f"limite {_IMPROVE_MAX_SAVE_CHARS})."
            ),
        )

    target = _improve_resolve(root_name, rel_path)
    ext = os.path.splitext(target)[1].lower()

    # Solo per .py: non scrivere codice che non compila.
    if ext == ".py":
        try:
            compile(code, rel_path or "<improved>", "exec")
        except (SyntaxError, ValueError) as e:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Il codice proposto non e Python valido "
                    f"(riga {getattr(e, 'lineno', '?')}: "
                    f"{getattr(e, 'msg', str(e))}). Non salvato."
                ),
            )

    base, _ = os.path.splitext(target)
    saved_path = f"{base}.improved{ext}"
    with open(saved_path, "w", encoding="utf-8") as f:
        f.write(code.rstrip() + "\n")

    return {
        "saved_path": saved_path,
        "bytes": os.path.getsize(saved_path),
    }

# --------------------------------------------------------------------------
# IMPROVE — copia/sposta file tra root autorizzate
# Stesse regole di lettura/salvataggio: solo root in IMPROVE_ROOTS, solo
# estensioni ammesse, niente uscita dalla root, niente overwrite.
# "sposta" solo da root di staging (come "incoming"); i repo si possono
# solo copiare, mai svuotare dalla UI.
# --------------------------------------------------------------------------
_IMPROVE_MOVE_FROM = {"incoming"}  # allineato a MOVE_FROM in FileTransfer.jsx


def _improve_dest(root_name: str, rel_path: str) -> str:
    """Path assoluto di destinazione (anche non esistente) dentro una root ammessa."""
    root, cfg = _improve_root(root_name)
    rel_path = (rel_path or "").strip().lstrip("/\\")
    if not rel_path:
        raise HTTPException(
            status_code=400,
            detail="Percorso di destinazione mancante.",
        )
    target = os.path.realpath(os.path.join(root, rel_path))
    if not target.startswith(root + os.sep):
        raise HTTPException(
            status_code=400,
            detail="Destinazione fuori dalla root.",
        )
    rel = os.path.relpath(target, root).replace(os.sep, "/")
    if not _improve_allowed(rel, cfg):
        raise HTTPException(
            status_code=400,
            detail="Destinazione non ammessa per questa root.",
        )
    if any(part in _IMPROVE_SKIP_DIRS for part in rel.split("/")[:-1]):
        raise HTTPException(
            status_code=400,
            detail="Cartella di destinazione non ammessa.",
        )
    return target


@app.post("/api/improve/transfer")
async def improve_transfer_file(
    req: dict,
    authorization: str | None = Header(None),
):
    """Copia o sposta un file tra root autorizzate (mai sovrascrive)."""
    verify_admin_token(authorization)

    mode = (req.get("mode") or "copy").strip().lower()
    if mode not in ("copy", "move"):
        raise HTTPException(status_code=400, detail="Modalita non valida.")

    src_root = (req.get("src_root") or "").strip()
    dst_root = (req.get("dst_root") or "").strip()
    src_rel = (req.get("src_path") or "").strip()

    if mode == "move" and src_root not in _IMPROVE_MOVE_FROM:
        raise HTTPException(
            status_code=403,
            detail="Sposta ammesso solo da: " + ", ".join(sorted(_IMPROVE_MOVE_FROM)),
        )

    src = _improve_resolve(src_root, src_rel)
    dst = _improve_dest(dst_root, req.get("dst_path") or "")

    if os.path.realpath(src) == dst:
        raise HTTPException(status_code=400, detail="Sorgente e destinazione coincidono.")
    if os.path.lexists(dst):
        raise HTTPException(status_code=409, detail="La destinazione esiste gia.")

    import shutil

    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if mode == "copy":
        shutil.copy2(src, dst)
    else:
        shutil.move(src, dst)

    dst_base, _ = _improve_root(dst_root)
    return {
        "mode": mode,
        "src": {"root": src_root, "path": src_rel},
        "dst": {"root": dst_root, "path": os.path.relpath(dst, dst_base).replace(os.sep, "/")},
        "bytes": os.path.getsize(dst),
    }


# --------------------------------------------------------------------------
# BAR AI SUMMARY (dati del giorno per la dashboard demo, no LLM)
# --------------------------------------------------------------------------
@app.api_route("/api/bar-ai/summary", methods=["GET"])
@app.api_route("/api/bar-ai/summary/", methods=["GET"])
async def bar_ai_summary(restaurant_id: int = 1):
    target_url = f"http://127.0.0.1:8081/summary?restaurant_id={restaurant_id}"

    async with httpx.AsyncClient(timeout=30.0) as client:
        try:
            response = await client.get(target_url)
        except Exception as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere Bar AI "
                    f"su porta 8081: {str(e)}"
                )
            )

    if response.status_code >= 400:
        raise HTTPException(
            status_code=response.status_code,
            detail=response.text,
        )

    return response.json()


# --------------------------------------------------------------------------
# BAR AI ADMIN (CRUD tabelle gestionali -> main.py :8081/admin, Google auth)
# --------------------------------------------------------------------------
@app.api_route("/api/bar-ai/admin/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def bar_ai_admin(path: str, request: Request):
    # Google auth: stesso schema di /api/admin/* e Arena.
    verify_admin_token(request.headers.get("authorization"))

    body = await request.body()

    target = "http://127.0.0.1:8081/admin/" + path
    if request.url.query:
        target += "?" + request.url.query

    async with httpx.AsyncClient(timeout=30.0) as client:
        try:
            response = await client.request(
                request.method,
                target,
                content=body,
                headers={"Content-Type": "application/json"},
            )
        except Exception as e:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Impossibile raggiungere Bar AI "
                    f"su porta 8081: {str(e)}"
                )
            )

    if response.status_code >= 400:
        raise HTTPException(
            status_code=response.status_code,
            detail=response.text,
        )

    return response.json()


# ==========================================================================

# ==========================================================================
# AI IMAGE LAB — Z-IMAGE-TURBO VIA GraDV
# ==========================================================================
#
# Frontend: /image-lab
# Backend locale: GraDV sulla porta 7860.
#
# API gateway:
#   POST /api/image/jobs
#   GET  /api/image/jobs/{job_id}
#   GET  /api/image/jobs/{job_id}/result
#   GET  /api/image/health
#
# Le generazioni sono asincrone e vengono eseguite una alla volta.
# Il gateway non espone pubblicamente GraDV.
# ==========================================================================

import base64
import json
import math
from urllib.parse import quote

from pydantic import Field


IMAGE_MODEL_URL = os.environ.get(
    "IMAGE_MODEL_URL",
    "http://127.0.0.1:7860",
).rstrip("/")

# Passa owner_chat_id a GraDV solo dopo il deploy della versione Lite compatibile.
GRADV_PASS_OWNER_CHAT_ID = os.environ.get("GRADV_PASS_OWNER_CHAT_ID", "").strip().lower() in {"1", "true", "yes", "on"}

IMAGE_GENERATION_TIMEOUT = 900.0
IMAGE_MAX_PROMPT_CHARS = 12000
# Tutte le dimensioni (larghezze E altezze) della griglia
# RESOLUTION_OPTIONS di GraDV (z-image-inference/main.py).
# Il set vale per entrambe: una dimensione puo' comparire come width
# in un formato e come height in un altro.
_GRADIO_DIMS = set()
for _cat in (
    (512, 512), (640, 384), (384, 640), (512, 384), (384, 512),
    (640, 368), (368, 640),
    (768, 768), (960, 576), (576, 960), (768, 576), (576, 768),
    (960, 544), (544, 960),
    (1024, 1024), (1280, 768), (768, 1280), (1024, 768), (768, 1024),
    (1280, 720), (720, 1280), (1024, 576), (576, 1024),
    (1280, 1280), (1536, 1024), (1024, 1536), (1536, 864), (864, 1536),
):
    _GRADIO_DIMS.add(_cat[0])
    _GRADIO_DIMS.add(_cat[1])

IMAGE_ALLOWED_WIDTHS = _GRADIO_DIMS
IMAGE_ALLOWED_HEIGHTS = _GRADIO_DIMS
IMAGE_MIN_STEPS = 1
IMAGE_MAX_STEPS = 100
IMAGE_MAX_JOBS = 30

_IMAGE_GENERATION_LOCK = asyncio.Lock()
IMAGE_JOBS: dict[str, dict] = {}


class ImageGenerationRequest(BaseModel):
    prompt: str = Field(
        ...,
        min_length=1,
        max_length=IMAGE_MAX_PROMPT_CHARS,
    )
    width: int = 512
    height: int = 512
    steps: int = 8
    seed: int = -1

    # IMG2IMG (opzionale): se image_base64 è vuoto il job è txt2img.
    image_base64: str = Field(default="", max_length=20_000_000)
    strength: float = Field(default=0.5, gt=0.0, le=1.0)

    # F3 — preset di stile applicato dal gateway (filtro client-agnostic).
    # sw_kids: illustrazione cartoon/storybook sicura per bambini.
    # ns_free: illustrazione per pubblico adulto, nessun filtro bambini.
    # Vuoto/assente: comportamento precedente (nessuna direzione di stile).
    preset: str = Field(default="", max_length=32)


# Direzione di stile che il gateway appende al prompt quando il client
# chiede un preset. Il filtro vive così lato server: vale per qualunque
# client (web, Telegram, script), non solo per il frontend React.
IMAGE_PRESETS = {
    "sw_kids": (
        "Style: colorful cartoon storybook illustration for young children, "
        "safe and wholesome, friendly rounded shapes, bright cheerful "
        "lighting, no violence, no scary or adult content."
    ),
    "ns_free": (
        "Style: artistic illustration for mature audiences, cinematic "
        "lighting, evocative atmosphere, never a children's book style."
    ),
}


def _image_cleanup_jobs() -> None:
    now = time.time()

    for job_id, job in list(IMAGE_JOBS.items()):
        if job.get("status") not in ("COMPLETED", "ERROR"):
            continue

        finished_at = job.get("finished_at")
        if finished_at and now - finished_at > 3600:
            IMAGE_JOBS.pop(job_id, None)

    if len(IMAGE_JOBS) <= IMAGE_MAX_JOBS:
        return

    finished = sorted(
        (
            (job_id, job)
            for job_id, job in IMAGE_JOBS.items()
            if job.get("status") in ("COMPLETED", "ERROR")
        ),
        key=lambda item: item[1].get("finished_at") or 0,
    )

    while len(IMAGE_JOBS) > IMAGE_MAX_JOBS and finished:
        job_id, _ = finished.pop(0)
        IMAGE_JOBS.pop(job_id, None)


def _image_resolution(width: int, height: int) -> tuple[str, str]:
    """
    Traduce le dimensioni richieste nel dropdown di GraDV.

    Usa ESATTAMENTE le etichette di RESOLUTION_OPTIONS di GraDV (main.py):
    una stringa fuori lista farebbe cadere il dropdown sul default
    1024x1024 (1:1) sulle versioni di GraDV senza fallback regex — il bug
    "seleziono 16:9 e esce sempre 1:1". Categoria = piu' vicina a
    max(width, height); dentro la categoria vince la voce col rapporto
    piu' vicino a quello richiesto.
    """

    GRADV_RESOLUTIONS = {
        "512": [
            ("512x512 (1:1)", 512, 512), ("640x384 (5:3)", 640, 384),
            ("384x640 (3:5)", 384, 640), ("512x384 (4:3)", 512, 384),
            ("384x512 (3:4)", 384, 512), ("640x368 (16:9)", 640, 368),
            ("368x640 (9:16)", 368, 640),
        ],
        "768": [
            ("768x768 (1:1)", 768, 768), ("960x576 (5:3)", 960, 576),
            ("576x960 (3:5)", 576, 960), ("768x576 (4:3)", 768, 576),
            ("576x768 (3:4)", 576, 768), ("960x544 (16:9)", 960, 544),
            ("544x960 (9:16)", 544, 960),
        ],
        "1024": [
            ("1024x1024 (1:1)", 1024, 1024), ("1280x768 (5:3)", 1280, 768),
            ("768x1280 (3:5)", 768, 1280), ("1024x768 (4:3)", 1024, 768),
            ("768x1024 (3:4)", 768, 1024), ("1280x720 (16:9)", 1280, 720),
            ("720x1280 (9:16)", 720, 1280), ("1024x576 (16:9)", 1024, 576),
            ("576x1024 (9:16)", 576, 1024),
        ],
        "1280": [
            ("1280x1280 (1:1)", 1280, 1280), ("1536x1024 (3:2)", 1536, 1024),
            ("1024x1536 (2:3)", 1024, 1536), ("1536x864 (16:9)", 1536, 864),
            ("864x1536 (9:16)", 864, 1536),
        ],
    }

    category = min(
        ("512", "768", "1024", "1280"),
        key=lambda value: abs(int(value) - max(width, height)),
    )

    requested_ratio = width / height

    label, _, _ = min(
        GRADV_RESOLUTIONS[category],
        key=lambda item: abs(math.log((item[1] / item[2]) / requested_ratio)),
    )

    return category, label


async def _image_gradio_generate(
    prompt: str,
    width: int,
    height: int,
    steps: int,
    seed: int,
    owner_chat_id: int | None = None,
) -> dict:
    """
    Invoca direct_generate tramite l'API GraDV.

    GraDV restituisce un event_id; il risultato arriva successivamente
    tramite lo stream /gradio_api/call/direct_generate/{event_id}.
    """

    category, resolution = _image_resolution(width, height)

    timeout = httpx.Timeout(
        timeout=IMAGE_GENERATION_TIMEOUT,
        connect=10.0,
    )

    async with httpx.AsyncClient(timeout=timeout) as client:
        # Avvia il lavoro GraDV.
        response = await client.post(
            f"{IMAGE_MODEL_URL}/gradio_api/call/{'direct_generate_owned' if GRADV_PASS_OWNER_CHAT_ID else 'direct_generate'}",
            json={
                "data": [
                    prompt,
                    category,
                    resolution,
                    seed,
                    False,  # Seed esplicito: non richiedere un altro seed casuale.
                    steps,
                    *([str(owner_chat_id or "")] if GRADV_PASS_OWNER_CHAT_ID else []),
                ]
            },
        )

        if response.status_code >= 400:
            raise RuntimeError(
                f"GraDV HTTP {response.status_code}: {response.text[:1500]}"
            )

        try:
            event_id = response.json().get("event_id")
        except Exception as exc:
            raise RuntimeError(
                f"Risposta GraDV di avvio non valida: {response.text[:1000]}"
            ) from exc

        if not event_id:
            raise RuntimeError(
                f"GraDV non ha restituito event_id: {response.text[:1000]}"
            )

        # Attende il risultato senza mantenere aperta la richiesta del browser.
        event_url = (
            f"{IMAGE_MODEL_URL}/gradio_api/call/direct_generate/"
            f"{quote(str(event_id), safe='')}"
        )

        result_payload = None
        current_event = None

        async with client.stream("GET", event_url) as stream:
            if stream.status_code >= 400:
                body = await stream.aread()
                raise RuntimeError(
                    f"GraDV stream HTTP {stream.status_code}: "
                    f"{body.decode('utf-8', errors='replace')[:1500]}"
                )

            async for line in stream.aiter_lines():
                if line.startswith("event:"):
                    current_event = line[len("event:"):].strip()
                    continue

                if not line.startswith("data:"):
                    continue

                raw_data = line[len("data:"):].strip()

                if current_event == "error":
                    raise RuntimeError(f"Errore generazione GraDV: {raw_data}")

                if current_event != "complete":
                    continue

                try:
                    result_payload = json.loads(raw_data)
                except json.JSONDecodeError as exc:
                    raise RuntimeError(
                        f"Risultato GraDV non JSON: {raw_data[:1000]}"
                    ) from exc

                break

        if result_payload is None:
            raise RuntimeError(
                "Lo stream GraDV è terminato senza un evento complete."
            )

        # Normalizza i diversi formati di risposta GraDV.
        if isinstance(result_payload, dict):
            outputs = result_payload.get("data", [])
        else:
            outputs = result_payload

        if not isinstance(outputs, list) or len(outputs) < 1:
            raise RuntimeError(
                f"Formato output GraDV inatteso: {str(result_payload)[:1500]}"
            )

        image_output = outputs[0]
        seed_output = outputs[1] if len(outputs) > 1 else seed

        # Alcune applicazioni restituiscono direttamente una data URI/base64.
        if isinstance(image_output, str) and image_output.startswith(
            "data:image/"
        ):
            encoded = image_output.split(",", 1)[1]
            return {
                "image_base64": encoded,
                "seed": seed_output,
                "width": width,
                "height": height,
            }

        if isinstance(image_output, str) and re.fullmatch(
            r"[A-Za-z0-9+/=\r\n]+", image_output
        ):
            return {
                "image_base64": image_output,
                "seed": seed_output,
                "width": width,
                "height": height,
            }

        if not isinstance(image_output, dict):
            raise RuntimeError(
                "GraDV non ha restituito un oggetto immagine riconoscibile: "
                f"{str(image_output)[:1000]}"
            )

        # GraDV normalmente restituisce un oggetto FileData con "url"
        # e/o "path". Scarichiamo il file dal server locale.
        image_url = image_output.get("url")
        image_path = image_output.get("path")

        if image_url:
            if image_url.startswith(("http://", "https://")):
                # Non permettere che un risultato inatteso faccia scaricare
                # risorse da host esterni.
                from urllib.parse import urlparse

                parsed = urlparse(image_url)
                base = urlparse(IMAGE_MODEL_URL)

                if (parsed.hostname, parsed.port) != (base.hostname, base.port):
                    raise RuntimeError(
                        "GraDV ha restituito un URL immagine su un host diverso."
                    )

                download_url = image_url
            elif image_url.startswith("/"):
                download_url = IMAGE_MODEL_URL + image_url
            else:
                download_url = IMAGE_MODEL_URL + "/" + image_url
        elif image_path:
            download_url = (
                f"{IMAGE_MODEL_URL}/gradio_api/file="
                f"{quote(str(image_path), safe='/')}"
            )
        else:
            raise RuntimeError(
                "Output GraDV senza URL o percorso dell'immagine."
            )

        image_response = await client.get(download_url)

        if image_response.status_code >= 400:
            raise RuntimeError(
                "Impossibile scaricare l'immagine da GraDV: "
                f"HTTP {image_response.status_code} "
                f"{image_response.text[:500]}"
            )

        image_bytes = image_response.content
        if not image_bytes:
            raise RuntimeError("GraDV ha restituito un'immagine vuota.")

        return {
            "image_base64": base64.b64encode(image_bytes).decode("ascii"),
            "seed": seed_output,
            "width": width,
            "height": height,
        }


async def _image_gradio_upload(
    client: httpx.AsyncClient,
    image_bytes: bytes,
) -> str:
    """
    Carica l'immagine di partenza su GraDV (/gradio_api/upload)
    e ritorna il percorso del file sul server (handle per l'API).
    """
    files = {
        "files": (
            "init_image",
            image_bytes,
            "image/png",
        )
    }

    response = await client.post(
        f"{IMAGE_MODEL_URL}/gradio_api/upload",
        files=files,
    )

    if response.status_code >= 400:
        raise RuntimeError(
            f"Upload GraDV HTTP {response.status_code}: {response.text[:500]}"
        )

    try:
        paths = response.json()
    except Exception as exc:
        raise RuntimeError(
            f"Risposta upload GraDV non valida: {response.text[:500]}"
        ) from exc

    if not isinstance(paths, list) or not paths:
        raise RuntimeError("Upload GraDV senza percorso file.")

    return str(paths[0])


async def _image_gradio_img2img(
    prompt: str,
    width: int,
    height: int,
    steps: int,
    seed: int,
    image_b64: str,
    strength: float,
    owner_chat_id: int | None = None,
) -> dict:
    """
    Come _image_gradio_generate, ma verso l'endpoint direct_img2img:
    prima carica l'immagine di partenza su GraDV, poi invoca
    [prompt, category, resolution, seed, False, steps, handle, strength].
    """
    category, resolution = _image_resolution(width, height)

    raw = base64.b64decode(image_b64, validate=False)
    if not raw:
        raise RuntimeError("Immagine di partenza vuota.")

    timeout = httpx.Timeout(
        timeout=IMAGE_GENERATION_TIMEOUT,
        connect=10.0,
    )

    async with httpx.AsyncClient(timeout=timeout) as client:
        handle = await _image_gradio_upload(client, raw)

        # Avvia il lavoro GraDV.
        response = await client.post(
            f"{IMAGE_MODEL_URL}/gradio_api/call/{'direct_img2img_owned' if GRADV_PASS_OWNER_CHAT_ID else 'direct_img2img'}",
            json={
                "data": [
                    prompt,
                    category,
                    resolution,
                    seed,
                    False,  # Seed esplicito: non richiedere un altro seed casuale.
                    steps,
                    handle,
                    strength,
                    *([str(owner_chat_id or "")] if GRADV_PASS_OWNER_CHAT_ID else []),
                ]
            },
        )

        if response.status_code >= 400:
            raise RuntimeError(
                f"GraDV HTTP {response.status_code}: {response.text[:1500]}"
            )

        try:
            event_id = response.json().get("event_id")
        except Exception as exc:
            raise RuntimeError(
                f"Risposta GraDV di avvio non valida: {response.text[:1000]}"
            ) from exc

        if not event_id:
            raise RuntimeError(
                f"GraDV non ha restituito event_id: {response.text[:1000]}"
            )

        event_url = (
            f"{IMAGE_MODEL_URL}/gradio_api/call/direct_img2img/"
            f"{quote(str(event_id), safe='')}"
        )

        result_payload = None
        current_event = None

        async with client.stream("GET", event_url) as stream:
            if stream.status_code >= 400:
                body = await stream.aread()
                raise RuntimeError(
                    f"GraDV stream HTTP {stream.status_code}: "
                    f"{body.decode('utf-8', errors='replace')[:1500]}"
                )

            async for line in stream.aiter_lines():
                if line.startswith("event:"):
                    current_event = line[len("event:"):].strip()
                    continue

                if not line.startswith("data:"):
                    continue

                raw_data = line[len("data:"):].strip()

                if current_event == "error":
                    raise RuntimeError(f"Errore generazione GraDV: {raw_data}")

                if current_event != "complete":
                    continue

                try:
                    result_payload = json.loads(raw_data)
                except json.JSONDecodeError as exc:
                    raise RuntimeError(
                        f"Risultato GraDV non JSON: {raw_data[:1000]}"
                    ) from exc

                break

        if result_payload is None:
            raise RuntimeError(
                "Lo stream GraDV è terminato senza un evento complete."
            )

        # Normalizza i diversi formati di risposta GraDV.
        if isinstance(result_payload, dict):
            outputs = result_payload.get("data", [])
        else:
            outputs = result_payload

        if not isinstance(outputs, list) or len(outputs) < 1:
            raise RuntimeError(
                f"Formato output GraDV inatteso: {str(result_payload)[:1500]}"
            )

        image_output = outputs[0]
        seed_output = outputs[1] if len(outputs) > 1 else seed

        if isinstance(image_output, str) and image_output.startswith(
            "data:image/"
        ):
            encoded = image_output.split(",", 1)[1]
            return {
                "image_base64": encoded,
                "seed": seed_output,
                "width": width,
                "height": height,
            }

        if isinstance(image_output, str) and re.fullmatch(
            r"[A-Za-z0-9+/=\r\n]+", image_output
        ):
            return {
                "image_base64": image_output,
                "seed": seed_output,
                "width": width,
                "height": height,
            }

        if not isinstance(image_output, dict):
            raise RuntimeError(
                "GraDV non ha restituito un oggetto immagine riconoscibile: "
                f"{str(image_output)[:1000]}"
            )

        image_url = image_output.get("url")
        image_path = image_output.get("path")

        if image_url:
            if image_url.startswith(("http://", "https://")):
                from urllib.parse import urlparse

                parsed = urlparse(image_url)
                base = urlparse(IMAGE_MODEL_URL)

                if (parsed.hostname, parsed.port) != (base.hostname, base.port):
                    raise RuntimeError(
                        "GraDV ha restituito un URL immagine su un host diverso."
                    )

                download_url = image_url
            elif image_url.startswith("/"):
                download_url = IMAGE_MODEL_URL + image_url
            else:
                download_url = IMAGE_MODEL_URL + "/" + image_url
        elif image_path:
            download_url = (
                f"{IMAGE_MODEL_URL}/gradio_api/file="
                f"{quote(str(image_path), safe='/')}"
            )
        else:
            raise RuntimeError(
                "Output GraDV senza URL o percorso dell'immagine."
            )

        image_response = await client.get(download_url)

        if image_response.status_code >= 400:
            raise RuntimeError(
                "Impossibile scaricare l'immagine da GraDV: "
                f"HTTP {image_response.status_code} "
                f"{image_response.text[:500]}"
            )

        image_bytes = image_response.content
        if not image_bytes:
            raise RuntimeError("GraDV ha restituito un'immagine vuota.")

        return {
            "image_base64": base64.b64encode(image_bytes).decode("ascii"),
            "seed": seed_output,
            "width": width,
            "height": height,
        }


async def _image_run_job(
    job_id: str,
    prompt: str,
    width: int,
    height: int,
    steps: int,
    seed: int,
    image_base64: str = "",
    strength: float = 0.5,
    owner_chat_id: int | None = None,
) -> None:
    job = IMAGE_JOBS.get(job_id)
    if job is None:
        return

    try:
        job["status"] = "QUEUED"
        job["message"] = "In attesa del generatore locale."

        async with _IMAGE_GENERATION_LOCK:
            job = IMAGE_JOBS.get(job_id)
            if job is None:
                return

            job["status"] = "RUNNING"
            job["message"] = "Generazione in corso sul Mac."
            job["started_at"] = time.time()

            actual_seed = (
                random.SystemRandom().randint(0, 2**31 - 1)
                if seed == -1
                else seed
            )

            if image_base64:
                result = await _image_gradio_img2img(
                    prompt=prompt,
                    width=width,
                    height=height,
                    steps=steps,
                    seed=actual_seed,
                    image_b64=image_base64,
                    strength=strength,
                    owner_chat_id=owner_chat_id,
                )
            else:
                result = await _image_gradio_generate(
                    prompt=prompt,
                    width=width,
                    height=height,
                    steps=steps,
                    seed=actual_seed,
                    owner_chat_id=owner_chat_id,
                )

            job["result"] = result
            job["status"] = "COMPLETED"
            job["message"] = "Immagine generata."
            job["finished_at"] = time.time()

            _image_save_history(
                job_id=job_id,
                prompt=prompt,
                width=width,
                height=height,
                steps=steps,
                seed=result["seed"],
                image_base64=result["image_base64"],
                strength=strength if image_base64 else None,
                owner_chat_id=owner_chat_id,
            )

    except asyncio.CancelledError:
        job = IMAGE_JOBS.get(job_id)
        if job is not None:
            job["status"] = "ERROR"
            job["error"] = "Generazione interrotta."
            job["finished_at"] = time.time()
        raise

    except Exception as exc:
        job = IMAGE_JOBS.get(job_id)
        if job is not None:
            job["status"] = "ERROR"
            job["error"] = str(exc)
            job["finished_at"] = time.time()

        print(f"[image-lab] Errore job {job_id}: {exc}", flush=True)


@app.post("/api/image/jobs", status_code=202)
async def image_create_job(
    req: ImageGenerationRequest,
    authorization: str | None = Header(None),
):
    # Demo: gli utenti demo attivi (users.json) possono generare.
    email = verify_user_token(authorization)
    owner_chat_id = _get_image_history_owner_chat_id(email)
    user_record = next((u for u in _load_demo_users() if (u.get("email") or "").strip().lower() == email and u.get("active")), None)
    if user_record and user_record.get("super") and owner_chat_id is None:
        raise HTTPException(status_code=403, detail="Configura il chat_id personale prima di generare immagini.")
    prompt = req.prompt.strip()

    if not prompt:
        raise HTTPException(
            status_code=400,
            detail="Inserisci una descrizione dell'immagine.",
        )

    # F3 — preset di stile (opzionale, applicato prima del check lunghezza).
    preset = (req.preset or "").strip().lower()
    if preset and preset not in IMAGE_PRESETS:
        raise HTTPException(
            status_code=400,
            detail=f"Preset sconosciuto: '{preset}'. Validi: {sorted(IMAGE_PRESETS)}",
        )
    if preset:
        prompt = prompt.rstrip(" .,;") + ". " + IMAGE_PRESETS[preset]

    if len(prompt) > IMAGE_MAX_PROMPT_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"Prompt troppo lungo: massimo {IMAGE_MAX_PROMPT_CHARS} caratteri.",
        )

    if req.width not in IMAGE_ALLOWED_WIDTHS:
        raise HTTPException(
            status_code=400,
            detail=f"Larghezza non consentita: {sorted(IMAGE_ALLOWED_WIDTHS)}",
        )

    if req.height not in IMAGE_ALLOWED_HEIGHTS:
        raise HTTPException(
            status_code=400,
            detail=f"Altezza non consentita: {sorted(IMAGE_ALLOWED_HEIGHTS)}",
        )

    if not IMAGE_MIN_STEPS <= req.steps <= IMAGE_MAX_STEPS:
        raise HTTPException(
            status_code=400,
            detail=f"steps deve essere compreso tra {IMAGE_MIN_STEPS} e {IMAGE_MAX_STEPS}.",
        )

    if req.seed < -1 or req.seed > 2**32 - 1:
        raise HTTPException(status_code=400, detail="Seed non valido.")

    _image_cleanup_jobs()

    existing_job = next(
        (
            job for job in IMAGE_JOBS.values()
            if job.get("owner") == email
            and job.get("status") in ("QUEUED", "RUNNING")
        ),
        None,
    )

    if existing_job:
        return {
            "job_id": existing_job["job_id"],
            "status": existing_job["status"],
            "message": "Hai già una generazione in corso.",
        }

    if len(IMAGE_JOBS) >= IMAGE_MAX_JOBS:
        raise HTTPException(
            status_code=429,
            detail="Troppi job conservati. Attendi e riprova.",
        )

    job_id = str(uuid.uuid4())

    IMAGE_JOBS[job_id] = {
        "job_id": job_id,
        "owner": email,
        "owner_chat_id": owner_chat_id,
        "status": "QUEUED",
        "message": "Generazione accodata.",
        "error": None,
        "result": None,
        "preset": preset or None,
        "created_at": time.time(),
        "started_at": None,
        "finished_at": None,
    }

    asyncio.create_task(
        _image_run_job(
            job_id=job_id,
            prompt=prompt,
            width=req.width,
            height=req.height,
            steps=req.steps,
            seed=req.seed,
            owner_chat_id=owner_chat_id,
        )
    )

    return {
        "job_id": job_id,
        "status": "QUEUED",
        "message": "Generazione avviata.",
    }


@app.post("/api/image/img2img", status_code=202)
async def image_img2img(
    image: UploadFile = File(...),
    prompt: str = Form(...),
    strength: float = Form(0.65),
    width: int = Form(512),
    height: int = Form(512),
    steps: int = Form(8),
    seed: int = Form(-1),
    authorization: str | None = Header(None),
):
    """
    Image-to-image: parte da una foto caricata (multipart) e la modifica
    secondo il prompt, con la strength richiesta.

    Contratto ImgLab: FormData con image, prompt, strength, width,
    height, steps, seed. Il risultato segue la stessa coda e lo stesso
    polling di /api/image/jobs (GET jobs/{id} + jobs/{id}/result).
    """
    email = verify_user_token(authorization)
    owner_chat_id = _get_image_history_owner_chat_id(email)
    user_record = next((u for u in _load_demo_users() if (u.get("email") or "").strip().lower() == email and u.get("active")), None)
    if user_record and user_record.get("super") and owner_chat_id is None:
        raise HTTPException(status_code=403, detail="Configura il chat_id personale prima di generare immagini.")

    prompt = prompt.strip()

    if not prompt:
        raise HTTPException(
            status_code=400,
            detail="Inserisci una descrizione della modifica.",
        )

    if len(prompt) > IMAGE_MAX_PROMPT_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"Prompt troppo lungo: massimo {IMAGE_MAX_PROMPT_CHARS} caratteri.",
        )

    if not 0.0 < strength <= 1.0:
        raise HTTPException(
            status_code=400,
            detail="strength deve essere compresa tra 0 e 1.",
        )

    if width not in IMAGE_ALLOWED_WIDTHS:
        raise HTTPException(
            status_code=400,
            detail=f"Larghezza non consentita: {sorted(IMAGE_ALLOWED_WIDTHS)}",
        )

    if height not in IMAGE_ALLOWED_HEIGHTS:
        raise HTTPException(
            status_code=400,
            detail=f"Altezza non consentita: {sorted(IMAGE_ALLOWED_HEIGHTS)}",
        )

    if not IMAGE_MIN_STEPS <= steps <= IMAGE_MAX_STEPS:
        raise HTTPException(
            status_code=400,
            detail=f"steps deve essere compreso tra {IMAGE_MIN_STEPS} e {IMAGE_MAX_STEPS}.",
        )

    if seed < -1 or seed > 2**32 - 1:
        raise HTTPException(status_code=400, detail="Seed non valido.")

    raw = await image.read()

    if not raw:
        raise HTTPException(
            status_code=400,
            detail="Immagine di partenza vuota.",
        )

    # Allineato con il limite lato frontend (15 MB).
    if len(raw) > 15 * 1024 * 1024:
        raise HTTPException(
            status_code=413,
            detail="Immagine troppo grande (massimo 15 MB).",
        )

    init_b64 = base64.b64encode(raw).decode("ascii")

    _image_cleanup_jobs()

    existing_job = next(
        (
            job for job in IMAGE_JOBS.values()
            if job.get("owner") == email
            and job.get("status") in ("QUEUED", "RUNNING")
        ),
        None,
    )

    if existing_job:
        return {
            "job_id": existing_job["job_id"],
            "status": existing_job["status"],
            "message": "Hai già una generazione in corso.",
        }

    if len(IMAGE_JOBS) >= IMAGE_MAX_JOBS:
        raise HTTPException(
            status_code=429,
            detail="Troppi job conservati. Attendi e riprova.",
        )

    job_id = str(uuid.uuid4())

    IMAGE_JOBS[job_id] = {
        "job_id": job_id,
        "owner": email,
        "owner_chat_id": owner_chat_id,
        "status": "QUEUED",
        "message": "Modifica immagine accodata.",
        "error": None,
        "result": None,
        "created_at": time.time(),
        "started_at": None,
        "finished_at": None,
    }

    asyncio.create_task(
        _image_run_job(
            job_id=job_id,
            prompt=prompt,
            width=width,
            height=height,
            steps=steps,
            seed=seed,
            image_base64=init_b64,
            strength=strength,
            owner_chat_id=owner_chat_id,
        )
    )

    return {
        "job_id": job_id,
        "status": "QUEUED",
        "message": "Modifica immagine avviata.",
    }


@app.get("/api/image/jobs/{job_id}")
async def image_get_job(
    job_id: str,
    authorization: str | None = Header(None),
):
    email = verify_user_token(authorization)
    job = IMAGE_JOBS.get(job_id)

    if not job or job.get("owner") != email:
        raise HTTPException(status_code=404, detail="Job non trovato.")

    return {
        "job_id": job_id,
        "status": job["status"],
        "message": job.get("message"),
        "error": job.get("error"),
        "progress": 100 if job["status"] == "COMPLETED" else None,
        "created_at": job.get("created_at"),
        "started_at": job.get("started_at"),
        "finished_at": job.get("finished_at"),
    }


@app.get("/api/image/jobs/{job_id}/result")
async def image_get_result(
    job_id: str,
    authorization: str | None = Header(None),
):
    email = verify_user_token(authorization)
    job = IMAGE_JOBS.get(job_id)

    if not job or job.get("owner") != email:
        raise HTTPException(status_code=404, detail="Job non trovato.")

    if job.get("status") != "COMPLETED":
        raise HTTPException(
            status_code=409,
            detail={
                "status": job.get("status"),
                "message": "L'immagine non è ancora disponibile.",
            },
        )

    result = job.get("result")
    if not result:
        raise HTTPException(
            status_code=500,
            detail="Risultato immagine non disponibile.",
        )

    return result




# --------------------------------------------------------------------------
# IMAGE HISTORY — persistenza su disco delle generazioni
# --------------------------------------------------------------------------

# Directory dove vengono salvati i PNG e i metadati JSON.
IMAGE_HISTORY_DIR = os.environ.get(
    "IMAGE_HISTORY_DIR",
    os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "image_history",
    ),
)

# Numero massimo di generazioni conservate su disco.
IMAGE_HISTORY_MAX = int(os.environ.get("IMAGE_HISTORY_MAX", "1000"))


def _image_save_history(
    job_id: str,
    prompt: str,
    width: int,
    height: int,
    steps: int,
    seed: int,
    image_base64: str,
    strength: float | None = None,
    owner_chat_id: int | None = None,
) -> None:
    """
    Salva su disco il risultato di una generazione (PNG + JSON).

    Gli errori vengono solo loggati: la history non deve mai
    compromettere la generazione appena completata.
    """
    try:
        os.makedirs(IMAGE_HISTORY_DIR, exist_ok=True)

        image_path = os.path.join(IMAGE_HISTORY_DIR, f"{job_id}.png")

        with open(image_path, "wb") as f:
            f.write(base64.b64decode(image_base64))

        meta = {
            "job_id": job_id,
            "prompt": prompt,
            "width": width,
            "height": height,
            "steps": steps,
            "seed": seed,
            "owner_chat_id": owner_chat_id,
            "created_at": time.time(),
        }

        if strength is not None:
            meta["mode"] = "img2img"
            meta["strength"] = strength

        with open(
            os.path.join(IMAGE_HISTORY_DIR, f"{job_id}.json"),
            "w",
            encoding="utf-8",
        ) as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)

        _image_cleanup_history()

    except Exception as e:
        print(
            f"[image-lab] Errore salvataggio history {job_id}: {e}",
            flush=True,
        )


def _image_cleanup_history() -> None:
    """
    Mantiene al massimo IMAGE_HISTORY_MAX generazioni,
    eliminando le più vecchie.
    """
    try:
        json_files = [
            filename
            for filename in os.listdir(IMAGE_HISTORY_DIR)
            if filename.endswith(".json")
        ]

        if len(json_files) <= IMAGE_HISTORY_MAX:
            return

        entries = sorted(
            (
                (
                    filename,
                    os.path.getmtime(
                        os.path.join(IMAGE_HISTORY_DIR, filename)
                    ),
                )
                for filename in json_files
            ),
            key=lambda item: item[1],
        )

        excess = len(entries) - IMAGE_HISTORY_MAX

        for filename, _ in entries[:excess]:
            job_id = filename[:-5]
            try:
                os.remove(
                    os.path.join(IMAGE_HISTORY_DIR, filename)
                )
                os.remove(
                    os.path.join(IMAGE_HISTORY_DIR, f"{job_id}.png")
                )
            except FileNotFoundError:
                pass

    except FileNotFoundError:
        pass
    except Exception as e:
        print(f"[image-lab] Errore cleanup history: {e}", flush=True)


@app.get("/api/image/history")
async def image_history_list(
    authorization: str | None = Header(None),
):
    """
    Restituisce i metadati delle generazioni salvate,
    dalla più recente alla più vecchia.
    """
    email = verify_super_token(authorization)
    is_admin = email in ADMIN_ALLOWED_EMAILS
    owner_chat_id = None if is_admin else _get_image_history_owner_chat_id(email)
    if not is_admin and owner_chat_id is None:
        raise HTTPException(status_code=403, detail="Nessun chat_id personale configurato per questo account.")

    items = []

    try:
        json_files = [
            filename
            for filename in os.listdir(IMAGE_HISTORY_DIR)
            if filename.endswith(".json")
        ]

        entries = sorted(
            (
                (
                    filename,
                    os.path.getmtime(
                        os.path.join(IMAGE_HISTORY_DIR, filename)
                    ),
                )
                for filename in json_files
            ),
            key=lambda item: item[1],
            reverse=True,
        )

        for filename, _ in entries:
            try:
                with open(
                    os.path.join(IMAGE_HISTORY_DIR, filename),
                    encoding="utf-8",
                ) as f:
                    meta = json.load(f)
                    if is_admin or meta.get("owner_chat_id") == owner_chat_id:
                        items.append(meta)
            except Exception:
                continue

    except FileNotFoundError:
        pass

    return {"items": items, "max": IMAGE_HISTORY_MAX}


@app.get("/api/image/history/{job_id}/image")
async def image_history_image(
    job_id: str,
    authorization: str | None = Header(None),
):
    """
    Restituisce il PNG di una generazione salvata.
    """
    email = verify_super_token(authorization)
    is_admin = email in ADMIN_ALLOWED_EMAILS
    owner_chat_id = None if is_admin else _get_image_history_owner_chat_id(email)
    if not is_admin and owner_chat_id is None:
        raise HTTPException(status_code=403, detail="Nessun chat_id personale configurato per questo account.")

    if not re.fullmatch(r"[0-9a-f-]{36}", job_id):
        raise HTTPException(
            status_code=400,
            detail="job_id non valido.",
        )

    meta_path = os.path.join(IMAGE_HISTORY_DIR, f"{job_id}.json")
    if not is_admin:
        try:
            with open(meta_path, encoding="utf-8") as f:
                meta = json.load(f)
        except (OSError, ValueError):
            raise HTTPException(status_code=404, detail="Immagine non trovata.")
        if meta.get("owner_chat_id") != owner_chat_id:
            raise HTTPException(status_code=404, detail="Immagine non trovata.")

    image_path = os.path.join(IMAGE_HISTORY_DIR, f"{job_id}.png")

    if not os.path.isfile(image_path):
        raise HTTPException(
            status_code=404,
            detail="Immagine non trovata.",
        )

    return FileResponse(image_path, media_type="image/png")

# ==========================================================================
# STORY HISTORY — storie (testo + audio TTS + illustrazioni)
# ==========================================================================
# Persistenza su disco, stessa filosofia di IMAGE HISTORY:
#   {story_id}.json -> metadati (prompt, testo, scene con job_id)
#   {story_id}.ogg  -> audio TTS scaricato dall'agente (se presente)
# Le immagini delle scene NON vengono duplicate: restano in
# IMAGE HISTORY e si servono con /api/image/history/{job_id}/image.
# ==========================================================================

STORY_HISTORY_DIR = os.environ.get(
    "STORY_HISTORY_DIR",
    os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "story_history",
    ),
)

STORY_HISTORY_MAX = int(os.environ.get("STORY_HISTORY_MAX", "50"))

STORY_AUDIO_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,200}$")


class StoryScene(BaseModel):
    title: str = ""
    prompt: str = ""
    job_id: str = ""
    seconds: int | None = None
    # Versionamento illustrazioni: la stessa storia può avere più "versioni"
    # di scene (rigenerazioni con modello/stile diversi). Il planner registra
    # quale modello Ollama ha selezionato le scene e lo style_prompt extra.
    version: int = 1
    planner: str = ""
    style_prompt: str = ""


class StorySaveRequest(BaseModel):
    prompt: str = ""
    text: str = ""
    agent: str = "Story Whisper"
    # Chat ID effettivamente usato dalla sessione narrativa (può essere
    # temporaneo quando fresh_context=True); il proprietario è risolto dal token.
    chat_id: int | None = None
    audio_filename: str = ""
    language: str = "it"
    scenes: list[StoryScene] = []
    narrator_model: str = ""
    # Story Bible per singola storia: personaggi, luoghi, oggetti e cronologia.
    # Nullable per mantenere compatibili e leggibili gli archivi precedenti.
    story_bible: dict | None = None


def _story_cleanup() -> None:
    """Mantiene al massimo STORY_HISTORY_MAX storie su disco."""
    try:
        json_files = [
            filename
            for filename in os.listdir(STORY_HISTORY_DIR)
            if filename.endswith(".json")
        ]

        if len(json_files) <= STORY_HISTORY_MAX:
            return

        entries = sorted(
            (
                (
                    filename,
                    os.path.getmtime(
                        os.path.join(STORY_HISTORY_DIR, filename)
                    ),
                )
                for filename in json_files
            ),
            key=lambda item: item[1],
        )

        excess = len(entries) - STORY_HISTORY_MAX

        for filename, _ in entries[:excess]:
            story_id = filename[:-5]
            for suffix in (".json", ".ogg"):
                try:
                    os.remove(
                        os.path.join(
                            STORY_HISTORY_DIR,
                            story_id + suffix,
                        )
                    )
                except FileNotFoundError:
                    pass

    except FileNotFoundError:
        pass
    except Exception as e:
        print(f"[story] Errore cleanup: {e}", flush=True)


def _story_load(story_id: str) -> dict:
    """Carica i metadati di una storia, validando l'id."""
    if not re.fullmatch(r"[0-9a-f-]{36}", story_id):
        raise HTTPException(
            status_code=400,
            detail="story_id non valido.",
        )

    path = os.path.join(STORY_HISTORY_DIR, f"{story_id}.json")

    if not os.path.isfile(path):
        raise HTTPException(
            status_code=404,
            detail="Storia non trovata.",
        )

    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _story_access(
    authorization: str | None,
    meta: dict | None = None,
) -> tuple[str, bool, int | None]:
    """
    Admin: accesso globale.
    Super: accesso solo alle storie associate alla sua email e al suo chat_id
    permanente. Il chat_id della singola sessione resta un dato separato.
    """
    email = verify_super_token(authorization)
    is_admin = email in ADMIN_ALLOWED_EMAILS
    owner_chat_id = _get_story_chat_id(email)

    if not is_admin and owner_chat_id is None:
        raise HTTPException(
            status_code=403,
            detail="Nessun chat_id personale configurato per questo account.",
        )

    if meta is not None and not is_admin:
        try:
            stored_owner_chat_id = int(meta.get("owner_chat_id"))
        except (TypeError, ValueError):
            stored_owner_chat_id = None

        if (
            (meta.get("owner_email") or "").strip().lower() != email
            or stored_owner_chat_id != owner_chat_id
        ):
            # 404 evita di rivelare l'esistenza di storie appartenenti ad altri.
            raise HTTPException(status_code=404, detail="Storia non trovata.")

    return email, is_admin, owner_chat_id


@app.post("/api/admin/stories")
async def story_save(
    req: StorySaveRequest,
    authorization: str | None = Header(None),
):
    """
    Salva una storia completata (testo + audio + illustrazioni).

    L'audio TTS viene scaricato dall'agente (es. Story Whisper :8088,
    /tts/{filename}) e copiato in STORY_HISTORY_DIR, così sopravvive
    alla pulizia dei file temporanei dell'agente.
    """
    owner_email, is_admin, owner_chat_id = _story_access(authorization)
    session_chat_id = req.chat_id or owner_chat_id
    if session_chat_id is not None and (
        isinstance(session_chat_id, bool) or int(session_chat_id) <= 0
    ):
        raise HTTPException(status_code=422, detail="chat_id di sessione non valido.")

    story_id = str(uuid.uuid4())
    audio_saved = False

    filename = (req.audio_filename or "").strip()
    # Normalizza: tieni solo il nome file, non il percorso.
    filename = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()

    if filename and not STORY_AUDIO_FILENAME_RE.fullmatch(filename):
        # Nome ancora non valido: salto l'audio, la storia si salva comunque.
        print(f"[story] Audio ignorato, nome file non valido: {filename[:200]}", flush=True)
        filename = ""

    agent_cfg = AGENTS.get(req.agent)

    if agent_cfg and filename:
        port = agent_cfg["port"]

        try:
            async with httpx.AsyncClient(timeout=60.0) as client:
                response = await client.get(
                    f"http://127.0.0.1:{port}/tts/{filename}"
                )

            if response.status_code == 200 and response.content:
                os.makedirs(STORY_HISTORY_DIR, exist_ok=True)

                with open(
                    os.path.join(
                        STORY_HISTORY_DIR,
                        f"{story_id}.ogg",
                    ),
                    "wb",
                ) as f:
                    f.write(response.content)

                audio_saved = True

        except Exception as e:
            print(f"[story] Audio non salvato: {e}", flush=True)

    meta = {
        "story_id": story_id,
        "created_at": time.time(),
        "owner_email": owner_email,
        "owner_chat_id": owner_chat_id,
        "chat_id": int(session_chat_id) if session_chat_id is not None else None,
        "prompt": req.prompt,
        "text": req.text,
        "agent": req.agent,
        "language": req.language,
        "has_audio": audio_saved,
        "narrator_model": req.narrator_model,
        "story_bible": req.story_bible,
        "scenes": [
            {
                "title": s.title,
                "prompt": s.prompt,
                "job_id": s.job_id,
                "seconds": s.seconds,
                "version": s.version,
                "planner": s.planner,
                "style_prompt": s.style_prompt,
            }
            for s in req.scenes
        ],
    }

    os.makedirs(STORY_HISTORY_DIR, exist_ok=True)

    with open(
        os.path.join(STORY_HISTORY_DIR, f"{story_id}.json"),
        "w",
        encoding="utf-8",
    ) as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    _story_cleanup()

    return {
        "story_id": story_id,
        "status": "ok",
        "has_audio": audio_saved,
    }


@app.get("/api/admin/stories")
async def story_list(
    authorization: str | None = Header(None),
):
    """Elenco delle storie salvate, dalla più recente."""
    owner_email, is_admin, owner_chat_id = _story_access(authorization)

    items = []

    try:
        json_files = [
            filename
            for filename in os.listdir(STORY_HISTORY_DIR)
            if filename.endswith(".json")
        ]

        entries = sorted(
            (
                (
                    filename,
                    os.path.getmtime(
                        os.path.join(STORY_HISTORY_DIR, filename)
                    ),
                )
                for filename in json_files
            ),
            key=lambda item: item[1],
            reverse=True,
        )

        for filename, _ in entries:
            try:
                with open(
                    os.path.join(STORY_HISTORY_DIR, filename),
                    encoding="utf-8",
                ) as f:
                    data = json.load(f)

                if not is_admin:
                    try:
                        stored_owner_chat_id = int(data.get("owner_chat_id"))
                    except (TypeError, ValueError):
                        stored_owner_chat_id = None
                    if (
                        (data.get("owner_email") or "").strip().lower() != owner_email
                        or stored_owner_chat_id != owner_chat_id
                    ):
                        continue

                items.append(
                    {
                        "story_id": data.get("story_id"),
                        "created_at": data.get("created_at"),
                        "prompt": data.get("prompt", ""),
                        "agent": data.get("agent", ""),
                        "has_audio": bool(data.get("has_audio")),
                        "scene_count": len(data.get("scenes") or []),
                    }
                )
            except Exception:
                continue

    except FileNotFoundError:
        pass

    return {"items": items, "max": STORY_HISTORY_MAX}


@app.put("/api/admin/stories/{story_id}")
async def story_update(
    story_id: str,
    req: StorySaveRequest,
    authorization: str | None = Header(None),
):
    """Aggiorna testo/metadati e illustrazioni senza riscaricare o perdere l'audio."""
    existing = _story_load(story_id)
    _story_access(authorization, existing)

    meta = {
        "story_id": story_id,
        "created_at": existing.get("created_at", time.time()),
        "owner_email": existing.get("owner_email"),
        "owner_chat_id": existing.get("owner_chat_id"),
        "chat_id": existing.get("chat_id"),
        "prompt": req.prompt,
        "text": req.text,
        "agent": req.agent,
        "language": req.language,
        "has_audio": bool(existing.get("has_audio")),
        "narrator_model": req.narrator_model or existing.get("narrator_model", ""),
        "story_bible": (
            req.story_bible
            if req.story_bible is not None
            else existing.get("story_bible")
        ),
        "scenes": [
            {
                "title": scene.title,
                "prompt": scene.prompt,
                "job_id": scene.job_id,
                "seconds": scene.seconds,
                "version": scene.version,
                "planner": scene.planner,
                "style_prompt": scene.style_prompt,
            }
            for scene in req.scenes
        ],
    }

    path = os.path.join(STORY_HISTORY_DIR, f"{story_id}.json")
    temp_path = path + ".tmp"
    with open(temp_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    os.replace(temp_path, path)

    return {
        "story_id": story_id,
        "status": "ok",
        "has_audio": meta["has_audio"],
        "scene_count": len(meta["scenes"]),
    }


@app.get("/api/admin/stories/{story_id}")
async def story_get(
    story_id: str,
    authorization: str | None = Header(None),
):
    """Dettaglio completo di una storia (testo + scene con job_id)."""
    meta = _story_load(story_id)
    _story_access(authorization, meta)
    return meta


@app.get("/api/admin/stories/{story_id}/scenes/{job_id}/image")
async def story_scene_image(
    story_id: str,
    job_id: str,
    authorization: str | None = Header(None),
):
    """Serve un'immagine solo se appartiene a una scena della storia autorizzata."""
    meta = _story_load(story_id)
    _story_access(authorization, meta)

    if not re.fullmatch(r"[0-9a-f-]{36}", job_id):
        raise HTTPException(status_code=400, detail="job_id non valido.")

    scene_ids = {
        str(scene.get("job_id") or "")
        for scene in (meta.get("scenes") or [])
        if isinstance(scene, dict)
    }
    if job_id not in scene_ids:
        raise HTTPException(status_code=404, detail="Immagine non trovata.")

    image_path = os.path.join(IMAGE_HISTORY_DIR, f"{job_id}.png")
    if not os.path.isfile(image_path):
        raise HTTPException(status_code=404, detail="Immagine non trovata.")

    return FileResponse(image_path, media_type="image/png")


@app.get("/api/admin/stories/{story_id}/audio")
async def story_audio(
    story_id: str,
    authorization: str | None = Header(None),
):
    """Serve l'audio TTS persistito della storia (audio/ogg)."""
    meta = _story_load(story_id)
    _story_access(authorization, meta)

    audio_path = os.path.join(STORY_HISTORY_DIR, f"{story_id}.ogg")

    if not os.path.isfile(audio_path):
        raise HTTPException(
            status_code=404,
            detail="Audio non trovato.",
        )

    return FileResponse(audio_path, media_type="audio/ogg")


class ComicPdfRequest(BaseModel):
    # Indici 0-based delle scene della versione attiva da includere
    # (lista vuota = tutte le scene).
    scene_indexes: list[int] = []
    captions: bool = True
    # Estratto del testo della storia accanto a ogni immagine
    # (solo layout pages/strip; in collage ignorato).
    narration: bool = False
    # pages = 1 scena per pagina, collage = griglia 2x2, strip = unica
    # pagina verticale lunga.
    layout: str = "pages"
    # landscape / portrait (A4 @ 96 dpi).
    page_format: str = "landscape"
    # Versione delle illustrazioni (badge V1/V2/… in Stories);
    # assente = versione attiva (max).
    version: int | None = None


@app.post("/api/admin/stories/{story_id}/comic_pdf")
async def story_comic_pdf(
    story_id: str,
    req: ComicPdfRequest,
    authorization: str | None = Header(None),
):
    """
    Fumetto PDF on-demand della storia (versione attiva): compone le
    pagine con Pillow tramite leles/core/story_pdf_report e restituisce
    il PDF in download diretto, senza passare da Airflow/Telegram.
    """
    import sys

    meta = _story_load(story_id)
    _story_access(authorization, meta)

    layout = (req.layout or "pages").strip().lower()
    if layout not in ("pages", "collage", "strip"):
        raise HTTPException(
            status_code=400,
            detail="layout non valido (pages, collage, strip).",
        )

    page_format = (req.page_format or "landscape").strip().lower()
    if page_format not in ("landscape", "portrait"):
        raise HTTPException(
            status_code=400,
            detail="page_format non valido (landscape, portrait).",
        )

    # story_pdf_report vive nel repo leles (stesso Mac): ../leles/core
    leles_core = os.path.abspath(
        os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            "..",
            "leles",
            "core",
        )
    )
    if not os.path.isdir(leles_core):
        raise HTTPException(
            status_code=500,
            detail=f"Repo leles non trovato: {leles_core}",
        )
    if leles_core not in sys.path:
        sys.path.insert(0, leles_core)

    import story_pdf_report as comic_builder

    pdf_bytes, info = comic_builder.build_story_pdf_bytes(
        meta,
        IMAGE_HISTORY_DIR,
        {
            "scene_indexes": req.scene_indexes,
            "captions": req.captions,
            "narration": req.narration,
            "layout": layout,
            "page_format": page_format,
            "version": req.version,
        },
    )
    if not pdf_bytes:
        raise HTTPException(
            status_code=404,
            detail=(info or {}).get("error", "Fumetto non generabile."),
        )

    version_used = (info or {}).get("version") or 1
    filename = f"fumetto_{story_id}_V{version_used}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.delete("/api/admin/stories/{story_id}")
async def story_delete(
    story_id: str,
    authorization: str | None = Header(None),
):
    """Elimina una storia (metadati + audio)."""
    meta = _story_load(story_id)
    _story_access(authorization, meta)

    for suffix in (".json", ".ogg"):
        try:
            os.remove(
                os.path.join(STORY_HISTORY_DIR, story_id + suffix)
            )
        except FileNotFoundError:
            pass

    return {"status": "ok"}


# ==========================================================================
# VISION OCR — estrazione testo da immagini con Qwen-VL via Ollama
# ==========================================================================
#
# Architettura:
#   Sito -> Gateway autenticato -> Ollama locale :11434 (modello vision)
#
# Il nome del modello è configurabile da env perché la versione
# installata può cambiare (qwen2.5vl, qwen2-vl, qwen3-vl, ...).
# ==========================================================================

OLLAMA_URL = os.environ.get(
    "OLLAMA_URL",
    "http://127.0.0.1:11434",
).rstrip("/")

VISION_OCR_MODEL = os.environ.get("VISION_OCR_MODEL", "qwen2.5vl:3b")

# Peso massimo dell'immagine caricata (10 MB).
VISION_MAX_IMAGE_BYTES = 10 * 1024 * 1024

# Qwen-VL non è pesante quanto Z-Image, ma il Mac ha 16 GB:
# una richiesta OCR alla volta.
_VISION_LOCK = asyncio.Lock()

VISION_TIMEOUT = 300.0


class VisionOcrRequest(BaseModel):
    image_base64: str = Field(..., min_length=1)

    prompt: str = Field(
        "Estrai tutto il testo presente in questa immagine. "
        "Riportalo fedelmente, mantenendo ordine di lettura.",
        max_length=2000,
    )


@app.post("/api/vision/ocr")
async def vision_ocr(
    req: VisionOcrRequest,
    authorization: str | None = Header(None),
):
    """
    Estrae testo da una immagine con il modello vision locale.

    Il body è JSON: { image_base64, prompt? }.
    """
    verify_user_token(authorization)

    # Il base64 può avere il prefisso data:image/...;base64,
    image_b64 = req.image_base64
    if ";base64," in image_b64:
        image_b64 = image_b64.split(";base64,", 1)[1]

    try:
        raw = base64.b64decode(image_b64, validate=False)
    except Exception:
        raise HTTPException(
            status_code=400,
            detail="Immagine non valida (base64 corrotto).",
        )

    if not raw:
        raise HTTPException(
            status_code=400,
            detail="Immagine vuota.",
        )

    if len(raw) > VISION_MAX_IMAGE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=(
                "Immagine troppo grande (massimo "
                f"{VISION_MAX_IMAGE_BYTES // (1024 * 1024)} MB)."
            ),
        )

    payload = {
        "model": VISION_OCR_MODEL,
        "prompt": req.prompt,
        "images": [image_b64],
        "stream": False,
        "options": {
            "num_ctx": 8192,
        },
    }

    timeout = httpx.Timeout(
        timeout=VISION_TIMEOUT,
        connect=10.0,
    )

    async with _VISION_LOCK:
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                response = await client.post(
                    f"{OLLAMA_URL}/api/generate",
                    json=payload,
                )

                if response.status_code >= 400:
                    raise HTTPException(
                        status_code=502,
                        detail=(
                            f"Ollama ha restituito HTTP {response.status_code}: "
                            f"{response.text[:1000]}"
                        ),
                    )

                data = response.json()

        except HTTPException:
            raise

        except httpx.RequestError as e:
            raise HTTPException(
                status_code=503,
                detail=(
                    "Ollama non è raggiungibile su "
                    f"{OLLAMA_URL}. Verifica che sia in esecuzione. Dettaglio: {e}"
                ),
            )

    text = (data.get("response") or "").strip()

    if not text:
        text = "(Il modello non ha restituito testo.)"

    result = {
        "text": text,
        "model": VISION_OCR_MODEL,
        "is_jcs": False,
        "jcs": "",
    }

    # Agente JCS: se il testo è un timesheet, lo interpreta.
    # Il prefisso "Jai Ca sheet" rende evidente che l'agente JCS
    # è stato attivato con il prompt di jcs_prompt.txt.
    if _jcs_detect(text):
        result["is_jcs"] = True
        jcs_text = await _jcs_interpret(text)
        if jcs_text:
            result["jcs"] = f"Jai Ca sheet\n\n{jcs_text}"
        else:
            result["jcs"] = (
                "Jai Ca sheet\n\n"
                "(Interpretazione non riuscita: vedi testo OCR.)"
            )

    return result



# ==========================================================================
# JCS AGENT — Jay Ca Sheet (timesheet)
# ==========================================================================
#
# Se l'OCR riconosce un timesheet JCS, il testo estratto viene passato
# a una seconda chiamata LLM con le istruzioni di interpretazione,
# caricate da jcs_prompt.txt (accanto a gateway.py) così sono
# modificabili senza toccare il codice.
#
# Rilevamento v1 (partiamo facile): euristica su parole chiave.
# ==========================================================================

JCS_DAYS = {
    "lunes", "martes", "miercoles", "miércoles", "jueves",
    "viernes", "sabado", "sábado", "domingo",
}

JCS_STATUS_LETTERS = re.compile(r"\b[FBVDX]\b")


def _jcs_load_prompt() -> str:
    """
    Carica le istruzioni dell'agente JCS da jcs_prompt.txt.
    Se il file non esiste, usa il prompt di default.
    """
    default_prompt = (
        "Sei l'agente JCS (Jay Ca Sheet), specializzato in fogli di presenza. "
        "Ricevi il testo estratto con OCR da un timesheet. "
        "Ogni numero nel titolo colonna corrisponde ad un ora del giorno(7-24) "
        "Ogni gruppo di righe corrisponde a un giorno (LUNES, MARTES, ...). "
        "Per ogni riga corrisponde una persona e le celle sono evidenziate se sono ore lavorate. "
        "Interpreta il foglio: per ogni giorno riporta chi lavora e che range di ore deve lavorare. "
        "Rispondi in italiano, in formato chiaro e strutturato."

    )

    prompt_path = os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "jcs_prompt.txt",
    )

    try:
        with open(prompt_path, encoding="utf-8") as f:
            content = f.read().strip()
        return content if content else default_prompt
    except FileNotFoundError:
        return default_prompt


def _jcs_detect(text: str) -> bool:
    """
    Euristica di rilevamento timesheet JCS sul testo OCR.
    """
    if not text:
        return False

    lowered = text.lower()

    # Serve almeno un giorno della settimana in spagnolo
    #
    # Rilassato rispetto alla v1: l'OCR di una foto spesso attacca le
    # parole, quindi i giorni valgono anche come sottostringhe e le
    # lettere di stato contano anche in sequenze attaccate (FVBDX...).
    has_day = any(day in lowered for day in JCS_DAYS)

    isolated = len(JCS_STATUS_LETTERS.findall(text))
    attached = sum(
        len(seq)
        for seq in re.findall(r"[FBVDXfbvdx]{4,}", text)
    )

    status_count = isolated + attached

    return has_day and status_count >= 10


async def _jcs_interpret(text: str) -> str:
    """
    Seconda chiamata LLM: l'agente JCS interpreta il timesheet.
    """
    prompt = (
        _jcs_load_prompt()
        + "\n\n=== TESTO ESTRATTO DAL FOGLIO ===\n"
        + text
        + "\n\n=== FINE TESTO ===\n"
        + "Produci la tua interpretazione."
    )

    payload = {
        "model": VISION_OCR_MODEL,
        "prompt": prompt,
        "stream": False,
    }

    timeout = httpx.Timeout(
        timeout=VISION_TIMEOUT,
        connect=10.0,
    )

    async with _VISION_LOCK:
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                response = await client.post(
                    f"{OLLAMA_URL}/api/generate",
                    json=payload,
                )

                if response.status_code >= 400:
                    # L'interpretazione è opzionale: se fallisce,
                    # il testo OCR resta valido.
                    print(
                        f"[jcs] Errore interpretazione: HTTP {response.status_code} "
                        f"{response.text[:500]}",
                        flush=True,
                    )
                    return ""

                data = response.json()

        except httpx.RequestError as e:
            print(f"[jcs] Errore interpretazione: {e}", flush=True)
            return ""

    return (data.get("response") or "").strip()

# --------------------------------------------------------------------------
# ADMIN: LLM STATELESS
# --------------------------------------------------------------------------
class AdminLlmRequest(BaseModel):
    prompt: str
    model: str = ""
    # Default stateless: libera il modello al termine, salvo override esplicito.
    keep_alive: int = 0
    # "json" abilita la modalità JSON nativa di Ollama per planner/checker.
    format: str | None = None
    # Contesto configurabile; il valore effettivo viene limitato lato server.
    num_ctx: int | None = None


def _ollama_model_key(name: str) -> str:
    """Normalizza un nome modello Ollama: 'mistral' == 'mistral:latest'."""
    n = (name or "").strip().lower()
    return n if ":" in n else f"{n}:latest"


async def _require_installed_ollama_model(model: str) -> None:
    """
    Verifica contro /api/tags di Ollama che il modello richiesto sia
    installato, senza allowlist statiche: i nuovi modelli sono disponibili
    appena installati. Fail-closed: se Ollama non risponde, errore 502.
    """
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout=10.0, connect=5.0)
        ) as client:
            response = await client.get(f"{OLLAMA_URL}/api/tags")
            response.raise_for_status()
            payload = response.json()
            entries = payload.get("models", []) if isinstance(payload, dict) else []
            if not isinstance(entries, list):
                raise ValueError("Risposta /api/tags non valida.")
    except (httpx.HTTPError, ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Ollama non raggiungibile o risposta non valida su {OLLAMA_URL}: {exc}",
        )

    installed = {
        _ollama_model_key(m.get("name") or m.get("model") or "")
        for m in entries
        if isinstance(m, dict) and (m.get("name") or m.get("model"))
    }
    if _ollama_model_key(model) not in installed:
        raise HTTPException(
            status_code=400,
            detail="Modello non installato su Ollama.",
        )


@app.post("/api/admin/llm")
async def admin_llm(
    req: AdminLlmRequest,
    authorization: str | None = Header(None),
):
    """
    Chiamata LLM stateless: il prompt va dritto a Ollama, SENZA passare
    dagli agenti e quindi senza la loro memoria di conversazione per
    chat_id. Usata per pianificare le scene delle illustrazioni
    senza che le conversazioni precedenti contaminino il piano.
    """
    email = verify_super_token(authorization)
    # Admin: comportamento invariato. Super: stessi endpoint, ma senza
    # poter condizionare troppo a lungo lo stato condiviso di Ollama.
    is_admin = email in ADMIN_ALLOWED_EMAILS

    if not req.prompt.strip():
        raise HTTPException(status_code=400, detail="Prompt vuoto.")

    model = req.model.strip() or os.environ.get(
        "ADMIN_LLM_DEFAULT_MODEL", "mistral:latest"
    )
    keep_alive = req.keep_alive
    if not is_admin:
        # Il modello esplicito deve essere installato (verifica su /api/tags);
        # il default da env e' attendibile e non viene ricontrollato.
        if req.model.strip():
            await _require_installed_ollama_model(model)
        # keep_alive limitato a 0-300 s: nessun modello fissato a lungo in RAM.
        keep_alive = max(0, min(300, req.keep_alive))
    num_ctx = max(
        2048,
        min(32768, req.num_ctx if req.num_ctx is not None else ADMIN_LLM_NUM_CTX),
    )

    try:
        timeout = httpx.Timeout(timeout=300.0, connect=10.0)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(
                f"{OLLAMA_URL}/api/generate",
                json={
                    "model": model,
                    "prompt": req.prompt,
                    "stream": False,
                    "keep_alive": keep_alive,
                    "options": {"num_ctx": num_ctx},
                    **({"format": "json"} if req.format == "json" else {}),
                },
            )
            response.raise_for_status()
            data = response.json()
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Ollama non raggiungibile su {OLLAMA_URL}: {exc}",
        )

    answer = (data.get("response") or "").strip()
    if not answer:
        raise HTTPException(
            status_code=502,
            detail="Ollama non ha restituito testo.",
        )

    return {"answer": answer, "model": data.get("model", model)}


# --------------------------------------------------------------------------
# ADMIN: SCARICA MODELLI OLLAMA (libera RAM sul Mac)
# --------------------------------------------------------------------------
@app.post("/api/admin/ollama/unload")
async def admin_ollama_unload(
    authorization: str | None = Header(None),
):
    """
    Scarica dalla RAM i modelli Ollama attualmente caricati (keep_alive=0).
    Usato da Test2 dopo la pianificazione delle scene, per lasciare
    memoria libera al modello di immagine durante il loop di generazione.
    """
    verify_super_token(authorization)

    unloaded = []
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.get(f"{OLLAMA_URL}/api/ps")
            response.raise_for_status()
            models = response.json().get("models", [])

            for model in models:
                name = model.get("name") or model.get("model")
                if not name:
                    continue
                await client.post(
                    f"{OLLAMA_URL}/api/generate",
                    json={"model": name, "keep_alive": 0},
                )
                unloaded.append(name)
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Ollama non raggiungibile su {OLLAMA_URL}: {exc}",
        )

    return {"status": "ok", "unloaded": unloaded}


# --------------------------------------------------------------------------
# ADMIN: PROMPTS NIGHT STORY (Agents Lab — proxy verso NS :8666)
# --------------------------------------------------------------------------
NS_PORT = AGENTS["Night Story"]["port"]


class NsPromptContent(BaseModel):
    content: str = ""


@app.get("/api/admin/ns-prompts")
async def ns_prompts_list(
    authorization: str | None = Header(None),
):
    """Lista dei prompt di Night Story (nome + contenuto)."""

    verify_admin_token(authorization)

    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.get(
                f"http://127.0.0.1:{NS_PORT}/prompts"
            )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=(
                f"Night Story non raggiungibile sulla porta {NS_PORT}: {exc}"
            ),
        )

    if response.status_code >= 400:
        raise HTTPException(
            status_code=502,
            detail=(
                f"Night Story ({response.status_code}): "
                f"{response.text[:500]}"
            ),
        )

    return response.json()


@app.post("/api/admin/ns-prompts/{name}")
async def ns_prompt_save(
    name: str,
    body: NsPromptContent,
    authorization: str | None = Header(None),
):
    """Salva un prompt di Night Story (solo nomi a-z 0-9 _)."""

    verify_admin_token(authorization)

    if not re.fullmatch(r"[a-z0-9_]+", name):
        raise HTTPException(status_code=400, detail="Nome prompt non valido.")

    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                f"http://127.0.0.1:{NS_PORT}/prompts/{name}",
                json={"content": body.content},
            )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=(
                f"Night Story non raggiungibile sulla porta {NS_PORT}: {exc}"
            ),
        )

    if response.status_code >= 400:
        raise HTTPException(
            status_code=502,
            detail=(
                f"Night Story ({response.status_code}): "
                f"{response.text[:500]}"
            ),
        )

    return response.json()


# --------------------------------------------------------------------------
# ADMIN: WORLDS (Agents Lab — scenari emergence.scenarios, DB lele)
# --------------------------------------------------------------------------

@app.get("/api/admin/worlds")
async def admin_worlds_list(authorization: str | None = Header(None)):
    """Lista dei worlds salvati (id, nome, descrizione, created_at)."""

    verify_admin_token(authorization)

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, name, description, created_at
                FROM emergence.scenarios
                ORDER BY id DESC
                LIMIT 100
                """
            )
            rows = cur.fetchall()
    except psycopg2.Error as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Errore Postgres sui worlds: {exc}",
        )
    finally:
        conn.close()

    return {
        "worlds": [
            {
                "id": r[0],
                "name": r[1],
                "description": r[2],
                "created_at": str(r[3]),
            }
            for r in rows
        ]
    }


class SaveWorldRequest(BaseModel):
    name: str
    description: str


@app.post("/api/admin/worlds")
async def admin_worlds_save(req: SaveWorldRequest, authorization: str | None = Header(None)):
    """
    Salva un nuovo world (emergence.scenarios) DIRETTAMENTE dal gateway.

    A differenza del comando "save world ..." via /api/admin/chat (timoniere
    + parser + chat_id admin), qui e' un semplice INSERT deterministico:
    nessun LLM, nessun routing, risposta in millisecondi.
    """
    verify_admin_token(authorization)

    name = (req.name or "").strip().replace('"', "")
    description = (req.description or "").strip()

    if not name or not description:
        raise HTTPException(status_code=400, detail="Nome e descrizione sono obbligatori.")

    if " " in name:
        raise HTTPException(status_code=400, detail="Il nome non puo' contenere spazi.")

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO emergence.scenarios (name, description)
                VALUES (%s, %s)
                RETURNING id
                """,
                (name, description),
            )
            world_id = cur.fetchone()[0]
        conn.commit()
    except psycopg2.Error as exc:
        conn.rollback()
        raise HTTPException(
            status_code=502,
            detail=f"Errore Postgres sul save world: {exc}",
        )
    finally:
        conn.close()

    return {"id": world_id, "name": name, "status": "ok"}


# --------------------------------------------------------------------------
# COMPOSIZIONE MULTIFOTO (Pillow) — tab Multifoto di ImageLab
# --------------------------------------------------------------------------
#
# N foto (fino a 12) in un'unica immagine: griglia automatica, fila,
# colonna o prima-come-sfondo, con dissolvenza (cross-fade) tra le
# foto. Composta server-side con Pillow; il PNG torna al browser e da
# lì va all'img2img esistente (/api/image/img2img), che non cambia.
# --------------------------------------------------------------------------

MAX_COMPOSE_IMAGES = 12
MAX_COMPOSE_BLEND = 0.45
MAX_COMPOSE_UPLOAD_BYTES = 15 * 1024 * 1024


@app.post("/api/image/compose")
async def image_compose(
    images: list[UploadFile] = File(...),
    layout: str = Form("grid"),
    blend: float = Form(0.0),
    width: int = Form(1024),
    height: int = Form(1024),
    authorization: str | None = Header(None),
):
    """
    Compone N foto in un'immagine unica con Pillow (tab Multifoto).

    Form-data: images[] + layout (grid|side|stack|bg) + blend (0-0.45)
    + width/height del canvas di destinazione. Ritorna il PNG composito.
    """
    import io as _io
    import math as _math

    from PIL import Image, ImageDraw

    def _cover_fit(img, box_w, box_h):
        scale = max(box_w / img.width, box_h / img.height)
        thumb = img.resize(
            (max(1, round(img.width * scale)), max(1, round(img.height * scale))),
            Image.LANCZOS,
        )
        return thumb, (box_w - thumb.width) // 2, (box_h - thumb.height) // 2

    def _leading_fade_mask(size, blend, fade_left, fade_top):
        """Alfa 255 pieno, con bordo sinistro/superiore in rampa (cross-fade)."""
        w, h = size
        mask = Image.new("L", size, 255)
        d = ImageDraw.Draw(mask)
        if fade_left:
            fw = max(2, int(w * blend))
            for x in range(fw):
                d.line([(x, 0), (x, h)], fill=int(255 * (x / (fw - 1))))
        if fade_top:
            fh = max(2, int(h * blend))
            for y in range(fh):
                d.line([(0, y), (w, y)], fill=int(255 * (y / (fh - 1))))
        return mask

    verify_user_token(authorization)

    if not images:
        raise HTTPException(status_code=400, detail="Nessuna immagine ricevuta.")
    if len(images) > MAX_COMPOSE_IMAGES:
        raise HTTPException(
            status_code=400,
            detail=f"Massimo {MAX_COMPOSE_IMAGES} immagini per composizione.",
        )

    layout = (layout or "grid").strip().lower()
    if layout not in ("side", "stack", "grid", "bg"):
        raise HTTPException(
            status_code=400,
            detail="layout non valido (grid, side, stack, bg).",
        )

    width = max(64, min(4096, int(width)))
    height = max(64, min(4096, int(height)))
    blend = max(0.0, min(MAX_COMPOSE_BLEND, float(blend)))

    imgs = []
    for upload in images:
        data = await upload.read()
        if len(data) > MAX_COMPOSE_UPLOAD_BYTES:
            raise HTTPException(status_code=400, detail="Immagine oltre 15 MB.")
        try:
            img = Image.open(_io.BytesIO(data)).convert("RGB")
        except Exception:
            raise HTTPException(status_code=400, detail="Immagine non leggibile.")
        # Limita la RAM: mai oltre 2048px di lato per foto.
        if max(img.size) > 2048:
            img.thumbnail((2048, 2048), Image.LANCZOS)
        imgs.append(img)

    n = len(imgs)
    base = Image.new("RGB", (width, height), (11, 16, 21))

    if layout == "bg":
        # La prima foto copre tutto il canvas; le altre (dissolte)
        # formano una fila al centro.
        cover, cx, cy = _cover_fit(imgs[0], width, height)
        base.paste(cover, (max(0, cx), max(0, cy)))
        rest = imgs[1:]
        if rest:
            k = len(rest)
            cell_w = int(width * 0.75 / k)
            cell_h = int(height * 0.55) if k > 1 else int(height * 0.7)
            ox = (width - cell_w * k) // 2
            oy = (height - cell_h) // 2
            for i, img in enumerate(rest):
                cell, dx, dy = _cover_fit(img, cell_w, cell_h)
                mask = _leading_fade_mask(cell.size, max(blend, 0.10), True, True)
                base.paste(cell, (ox + i * cell_w + dx, oy + dy), mask)
    else:
        if layout == "grid":
            cols = max(1, _math.ceil(_math.sqrt(n)))
            rows = max(1, _math.ceil(n / cols))
        elif layout == "side":
            cols, rows = n, 1
        else:  # stack
            cols, rows = 1, n

        if blend > 0:
            cell_w = int(width / (cols - (cols - 1) * blend))
            cell_h = int(height / (rows - (rows - 1) * blend))
            step_x = int(cell_w * (1 - blend))
            step_y = int(cell_h * (1 - blend))
        else:
            cell_w, cell_h = width // cols, height // rows
            step_x, step_y = cell_w, cell_h

        for i, img in enumerate(imgs):
            if layout == "grid":
                r, c = divmod(i, cols)
            elif layout == "side":
                r, c = 0, i
            else:
                r, c = i, 0
            cell, dx, dy = _cover_fit(img, cell_w, cell_h)
            x, y = c * step_x + dx, r * step_y + dy
            if blend > 0 and (c > 0 or r > 0):
                mask = _leading_fade_mask(
                    cell.size, blend, c > 0 and layout != "stack", r > 0 and layout != "side"
                )
                base.paste(cell, (x, y), mask)
            else:
                base.paste(cell, (x, y))

    buf = _io.BytesIO()
    base.save(buf, "PNG")
    return Response(content=buf.getvalue(), media_type="image/png")


# --------------------------------------------------------------------------
# HEALTH CHECK IMAGE LAB
# --------------------------------------------------------------------------


def _port_process_info(port):
    """PID, comando e RAM (MB) dei processi che ascoltano su una porta locale."""
    import subprocess as _sp

    try:
        out = _sp.run(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout

        pids = set()
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) > 1 and parts[1].isdigit():
                pids.add(int(parts[1]))

        if not pids:
            return {"running": False, "pid": None, "ram_mb": None, "command": None}

        # macOS: la memoria Metal/MPS del modello su GPU NON compare
        # nell'RSS di ps (GraDV reale ~8GB mostrava ~140MB).
        # La phys_footprint (stesso numero di Activity Monitor) la include.
        def _rss_mb(pid):
            # Fallback: RSS da ps. NON include la memoria Metal/MPS del
            # modello (su Mac sottostima parecchio), ma e' meglio di 0
            # quando footprint non e' utilizzabile (richiede root).
            try:
                out = _sp.run(
                    ["ps", "-o", "rss=", "-p", str(pid)],
                    capture_output=True,
                    text=True,
                    timeout=5,
                ).stdout.strip()
                return round(int(out) / 1024, 1)
            except Exception:
                return 0.0

        def _footprint_mb(pid):
            try:
                fp_out = _sp.run(
                    ["/usr/bin/footprint", str(pid)],
                    capture_output=True,
                    text=True,
                    timeout=15,
                ).stdout
            except Exception:
                # footprint richiede root: se fallisce, usa RSS di ps.
                return _rss_mb(pid)
            for line in fp_out.splitlines():
                if "Physical footprint:" in line:
                    val = line.split("Physical footprint:")[1].strip()
                    units = {
                        "K": 1 / 1024,
                        "M": 1.0,
                        "G": 1024.0,
                        "T": 1024 * 1024,
                    }
                    for suf, mult in units.items():
                        if val.endswith(suf):
                            try:
                                return float(val[:-1]) * mult
                            except ValueError:
                                return _rss_mb(pid)
            return _rss_mb(pid)

        total_mb = 0.0
        first = None
        for pid in pids:
            cmd_out = _sp.run(
                ["ps", "-o", "command=", "-p", str(pid)],
                capture_output=True,
                text=True,
                timeout=5,
            ).stdout.strip()
            if first is None and cmd_out:
                first = {"pid": pid, "command": cmd_out[:120]}
            total_mb += _footprint_mb(pid)

        return {
            "running": True,
            "pid": first["pid"] if first else None,
            "ram_mb": round(total_mb, 1),
            "command": first["command"] if first else None,
        }
    except Exception as exc:
        return {"running": None, "error": str(exc), "pid": None, "ram_mb": None, "command": None}


def _gradv_process_info():
    """Processo GraDV (UI Gradio) che ascolta sulla porta di IMAGE_MODEL_URL."""
    from urllib.parse import urlparse as _urlparse

    try:
        port = _urlparse(IMAGE_MODEL_URL).port or 80
    except Exception:
        port = 7860
    return _port_process_info(port)


def _model_server_info():
    """Model server GraDV (porta 7999): e' lui che tiene il modello in RAM,
    non l'UI Gradio. Si spegne da solo quando inattivo (lite: dopo 5 min;
    full: subito dopo ogni richiesta): 'spento' e' uno stato normale.
    """
    proc = _port_process_info(7999)
    info = {
        "running": proc.get("running"),
        "pid": proc.get("pid"),
        "ram_mb": proc.get("ram_mb"),
        "backend": None,
        "model_loaded": None,
        "mps_allocated_mb": None,
        "mps_driver_mb": None,
    }
    if info["running"]:
        try:
            r = httpx.get("http://127.0.0.1:7999/health", timeout=3.0)
            if r.status_code == 200:
                data = r.json()
                info["backend"] = data.get("backend")
                info["model_loaded"] = data.get("model_loaded")
                info["mps_allocated_mb"] = data.get("mps_allocated_mb")
                info["mps_driver_mb"] = data.get("mps_driver_mb")
        except Exception:
            pass
    return info


@app.get("/api/image/health")
async def image_health(
    authorization: str | None = Header(None),
):
    verify_user_token(authorization)

    # Stato locale del processo GraDV: attivo + RAM (lsof/ps sul Mac).
    proc = _gradv_process_info()

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(
                f"{IMAGE_MODEL_URL}/gradio_api/info"
            )

        if response.status_code >= 400:
            raise HTTPException(
                status_code=502,
                detail=f"GraDV ha restituito HTTP {response.status_code}.",
            )

        info = response.json()
        endpoints = info.get("named_endpoints", {})

        return {
            "gateway": "ok",
            "generator": "ok",
            "url": IMAGE_MODEL_URL,
            "api": "direct_generate" in endpoints,
            "process": proc,
            "model_server": _model_server_info(),
        }

    except HTTPException:
        raise

    except Exception as exc:
        stato = (
            f"attivo (RAM {proc.get('ram_mb')} MB)"
            if proc.get("running")
            else "non in esecuzione su questa macchina"
        )
        raise HTTPException(
            status_code=503,
            detail=f"GraDV non è raggiungibile su {IMAGE_MODEL_URL}: {exc} · processo: {stato}",
        )

# ==========================================================================
# UTENTI DEMO - registro users.json (nessun DB per ora)
# ==========================================================================
# Gli ADMIN restano in gateway.env (ADMIN_ALLOWED_EMAILS). Qui si gestiscono
# gli utenti demo: un JSON sul Mac, editabile a distanza via API admin
# (tab "Utenti demo" di Improve). Schema per utente:
#   { id, name, email, chat_id, note, active, created_at }
# ==========================================================================

USERS_FILE = os.environ.get("USERS_FILE", "users.json")


def _load_demo_users():
    try:
        with open(USERS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data.get("users", []) if isinstance(data, dict) else data
    except FileNotFoundError:
        return []
    except Exception:
        return []


def _save_demo_users(users):
    tmp = USERS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"users": users}, f, indent=2, ensure_ascii=False)
    os.replace(tmp, USERS_FILE)


def _validate_demo_chat_id(chat_id: int, users: list, exclude_user_id: str | None = None):
    """Reject non-positive or already assigned Story Whisper IDs."""
    if isinstance(chat_id, bool) or not isinstance(chat_id, int) or chat_id <= 0:
        raise HTTPException(status_code=422, detail="chat_id deve essere un intero positivo.")

    if chat_id in {int(value) for value in ADMIN_USER_CHAT_IDS.values()}:
        raise HTTPException(status_code=409, detail="chat_id già assegnato a un account admin.")

    for user in users:
        if user.get("id") == exclude_user_id:
            continue
        try:
            existing = int(user.get("chat_id"))
        except (TypeError, ValueError):
            continue
        if existing == chat_id:
            raise HTTPException(status_code=409, detail="chat_id già assegnato a un altro utente.")


class DemoUserRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    email: str = Field(..., min_length=3, max_length=200)
    chat_id: int = Field(..., gt=0)
    note: str = Field(default="", max_length=500)
    allow_super: bool | None = Field(None, alias="super")


class DemoUserPatch(BaseModel):
    active: bool | None = None
    chat_id: int | None = Field(default=None, gt=0)
    allow_super: bool | None = Field(None, alias="super")


@app.get("/api/users")
async def list_demo_users(authorization: str | None = Header(None)):
    verify_admin_token(authorization)
    return {"users": _load_demo_users()}


@app.post("/api/users", status_code=201)
async def add_demo_user(req: DemoUserRequest, authorization: str | None = Header(None)):
    verify_admin_token(authorization)
    email = req.email.strip().lower()
    users = _load_demo_users()
    if any((u.get("email") or "").strip().lower() == email for u in users):
        raise HTTPException(
            status_code=409,
            detail=f"Esiste gia un utente {email}.",
        )
    _validate_demo_chat_id(req.chat_id, users)
    user = {
        "id": str(uuid.uuid4()),
        "name": req.name.strip(),
        "email": email,
        "chat_id": req.chat_id,
        "note": req.note.strip(),
        "active": True,
        "super": bool(req.allow_super),
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    users.append(user)
    _save_demo_users(users)
    return {"user": user}


@app.patch("/api/users/{user_id}")
async def patch_demo_user(user_id: str, req: DemoUserPatch, authorization: str | None = Header(None)):
    verify_admin_token(authorization)
    users = _load_demo_users()
    for u in users:
        if u.get("id") == user_id:
            if req.active is not None:
                u["active"] = req.active
            fields_set = getattr(req, "model_fields_set", getattr(req, "__fields_set__", set()))
            if "chat_id" in fields_set:
                if req.chat_id is None:
                    raise HTTPException(status_code=422, detail="chat_id non può essere vuoto.")
                _validate_demo_chat_id(req.chat_id, users, exclude_user_id=user_id)
                u["chat_id"] = req.chat_id
            if req.allow_super is not None:
                u["super"] = req.allow_super
            _save_demo_users(users)
            return {"user": u}
    raise HTTPException(status_code=404, detail="Utente non trovato.")


@app.delete("/api/users/{user_id}")
async def delete_demo_user(user_id: str, authorization: str | None = Header(None)):
    verify_admin_token(authorization)
    users = _load_demo_users()
    kept = [u for u in users if u.get("id") != user_id]
    if len(kept) == len(users):
        raise HTTPException(status_code=404, detail="Utente non trovato.")
    _save_demo_users(kept)
    return {"deleted": user_id}


def _get_story_chat_id(email: str) -> int | None:
    """Return the configured personal Story Whisper chat ID, with no shared fallback."""
    raw_chat_id = None
    if email in ADMIN_ALLOWED_EMAILS:
        raw_chat_id = ADMIN_USER_CHAT_IDS.get(email)
    else:
        user = next((u for u in _load_demo_users() if (u.get("email") or "").strip().lower() == email and u.get("active")), None)
        if user is not None:
            raw_chat_id = user.get("chat_id")
    try:
        chat_id = int(raw_chat_id)
    except (TypeError, ValueError):
        return None
    return chat_id if chat_id > 0 else None

def _get_image_history_owner_chat_id(email: str) -> int | None:
    """Return a personal chat ID only when it is unique across active accounts."""
    chat_id = _get_story_chat_id(email)
    if chat_id is None:
        return None

    for admin_email, admin_chat_id in ADMIN_USER_CHAT_IDS.items():
        if admin_email != email and admin_chat_id == chat_id:
            return None

    for user in _load_demo_users():
        user_email = (user.get("email") or "").strip().lower()
        if user_email == email or not user.get("active"):
            continue
        try:
            other_chat_id = int(user.get("chat_id"))
        except (TypeError, ValueError):
            continue
        if other_chat_id == chat_id:
            return None

    return chat_id


@app.get("/api/users/me")
async def who_am_i(authorization: str | None = Header(None)):
    """Return verified identity, role and configured personal memory ID."""
    email = verify_user_token(authorization)
    if email in ADMIN_ALLOWED_EMAILS:
        role = "admin"
    else:
        user = next((u for u in _load_demo_users() if (u.get("email") or "").strip().lower() == email and u.get("active")), None)
        role = "super" if user and user.get("super") else "demo"
    return {"email": email, "role": role, "chat_id": _get_story_chat_id(email)}


# AVVIO DIRETTO
# --------------------------------------------------------------------------
if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host="0.0.0.0",
        port=9090,
    )





