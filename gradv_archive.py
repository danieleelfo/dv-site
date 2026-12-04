"""
Read-only GraDV image archive API.

Reads GraDV/history.db directly. The database is never created or modified here.
"""
import io
import os
import sqlite3
from pathlib import Path

from fastapi import APIRouter, Header, HTTPException, Query
from fastapi.responses import Response


def build_gradv_archive_router(verify_super_token, get_owner_chat_id, is_admin_email):
    router = APIRouter(prefix="/api/gradv/archive", tags=["gradv-archive"])

    def db_path() -> Path:
        return Path(
            os.environ.get(
                "GRADV_DB",
                str(Path.home() / "Desktop" / "Danny" / "GraDV" / "history.db"),
            )
        ).expanduser()

    def connect():
        path = db_path()
        if not path.is_file():
            raise HTTPException(
                status_code=503,
                detail=f"Database GraDV non trovato: {path}",
            )
        # mode=ro garantisce che questa API non possa modificare il DB.
        return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)

    @router.get("")
    async def list_images(
        page: int = Query(1, ge=1),
        page_size: int = Query(18, ge=1, le=60),
        q: str = Query("", max_length=500),
        authorization: str | None = Header(None),
    ):
        email = verify_super_token(authorization)
        is_admin = bool(is_admin_email(email))
        owner_chat_id = None if is_admin else get_owner_chat_id(email)
        if not is_admin and owner_chat_id is None:
            raise HTTPException(status_code=403, detail="Nessun chat_id personale configurato per questo account.")

        offset = (page - 1) * page_size
        clauses = []
        params = []
        if not is_admin:
            clauses.append("owner_chat_id = ?")
            params.append(owner_chat_id)
        if q.strip():
            clauses.append("prompt LIKE ?")
            params.append(f"%{q.strip()}%")
        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""

        try:
            with connect() as conn:
                columns = {row[1] for row in conn.execute("PRAGMA table_info(images)")}
                if "owner_chat_id" not in columns:
                    if not is_admin:
                        return {"items": [], "total": 0, "page": page, "page_size": page_size, "pages": 1}
                    where = "WHERE prompt LIKE ?" if q.strip() else ""
                    params = [f"%{q.strip()}%"] if q.strip() else []
                total = conn.execute(
                    f"SELECT COUNT(*) FROM images {where}", params
                ).fetchone()[0]
                rows = conn.execute(
                    f"""
                    SELECT id, prompt, seed, width, height, steps, created_at
                    FROM images
                    {where}
                    ORDER BY created_at DESC, id DESC
                    LIMIT ? OFFSET ?
                    """,
                    [*params, page_size, offset],
                ).fetchall()
        except sqlite3.Error as exc:
            raise HTTPException(status_code=500, detail=f"Errore lettura GraDV DB: {exc}")

        items = [
            {
                "id": row[0],
                "prompt": row[1] or "",
                "seed": row[2],
                "width": row[3],
                "height": row[4],
                "steps": row[5],
                "created_at": row[6],
            }
            for row in rows
        ]
        return {
            "items": items,
            "total": total,
            "page": page,
            "page_size": page_size,
            "pages": max(1, (total + page_size - 1) // page_size),
        }

    @router.get("/{image_id}/image")
    async def get_image(
        image_id: int,
        thumbnail: bool = False,
        authorization: str | None = Header(None),
    ):
        email = verify_super_token(authorization)
        is_admin = bool(is_admin_email(email))
        owner_chat_id = None if is_admin else get_owner_chat_id(email)
        if not is_admin and owner_chat_id is None:
            raise HTTPException(status_code=403, detail="Nessun chat_id personale configurato per questo account.")
        try:
            with connect() as conn:
                columns = {row[1] for row in conn.execute("PRAGMA table_info(images)")}
                if "owner_chat_id" in columns:
                    row = conn.execute(
                        "SELECT image_data, owner_chat_id FROM images WHERE id = ?",
                        (image_id,),
                    ).fetchone()
                    if row and not is_admin and str(row[1]) != str(owner_chat_id):
                        row = None
                else:
                    row = conn.execute(
                        "SELECT image_data FROM images WHERE id = ?",
                        (image_id,),
                    ).fetchone() if is_admin else None
        except sqlite3.Error as exc:
            raise HTTPException(status_code=500, detail=f"Errore lettura GraDV DB: {exc}")

        if not row or not row[0]:
            raise HTTPException(status_code=404, detail="Immagine non trovata.")

        image_bytes = bytes(row[0])
        media_type = "image/png"

        if thumbnail:
            try:
                from PIL import Image
                with Image.open(io.BytesIO(image_bytes)) as image:
                    image.thumbnail((420, 420))
                    output = io.BytesIO()
                    image.convert("RGB").save(output, format="JPEG", quality=78, optimize=True)
                    image_bytes = output.getvalue()
                media_type = "image/jpeg"
            except Exception as exc:
                raise HTTPException(status_code=500, detail=f"Creazione anteprima fallita: {exc}")

        return Response(
            content=image_bytes,
            media_type=media_type,
            headers={"Cache-Control": "private, max-age=300"},
        )

    return router
