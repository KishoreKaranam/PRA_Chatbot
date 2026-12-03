"""Forward reference-document uploads to the Data Ingestion Pipeline (DIP).

The Ingest page calls /api/ingest/reference-doc on this backend, and this
backend forwards the request to the DIP service configured in DIP_URL
(e.g. the cloud pra-data-ingestion service, or http://127.0.0.1:6666 locally).

Why go through the backend instead of calling the DIP directly from the browser?
  - It works the same locally and in the cloud: /api/* already reaches this backend.
  - The DIP server does not allow browser (CORS) calls, and does not need to.
  - Access control for ingestion can later be added here, in one place.
"""
import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.core.log_config import get_logger
from app.core.settings import get_settings

router = APIRouter()
logger = get_logger(__name__)

# Ingestion runs an AI agent over the whole document, so allow up to 10 minutes.
_TIMEOUT = httpx.Timeout(600.0, connect=15.0)


@router.post("/ingest/reference-doc")
async def ingest_reference_doc(request: Request):
    settings = get_settings()
    target = settings.dip_url.rstrip("/") + "/ingest-reference-doc"
    body = await request.body()  # {"filename": ..., "content": <base64>}, passed through unchanged

    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
            response = await client.post(
                target, content=body, headers={"Content-Type": "application/json"}
            )
    except httpx.HTTPError as exc:
        logger.warning("ingest_forward_failed", target=target, error=str(exc))
        return JSONResponse(
            status_code=502,
            content={"ok": False, "reason": "Could not reach the ingestion server"},
        )

    logger.info("ingest_forwarded", target=target, status=response.status_code)
    try:
        data = response.json()
    except ValueError:
        data = {"ok": False, "reason": f"Unexpected response from ingestion server (HTTP {response.status_code})"}
    return JSONResponse(status_code=response.status_code, content=data)
