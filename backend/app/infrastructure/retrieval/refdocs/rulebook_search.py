"""Rulebook search: similarity search over the reference-document chunks in Cloud SQL.

Prototype. Switched OFF by default (REFDOCS_SEARCH_ENABLED=false).
The chunks were embedded by the DIP with Azure OpenAI text-embedding-3-large
(3072 dimensions), the same model the chatbot uses, so the question is embedded
with the chatbot's own embedding settings.

Test from the backend folder:
    python -m app.infrastructure.retrieval.refdocs.rulebook_search "What is the difference between a reject and a return?"
"""
from __future__ import annotations

import asyncio
import json
import re
import sys
from dataclasses import dataclass, field
from typing import Any

import asyncpg
from openai import AsyncAzureOpenAI, AsyncOpenAI

from app.core.log_config import get_logger
from app.core.settings import get_settings
from app.models.schemas import Neo4jGraphEvidence

logger = get_logger(__name__)

# Test/dummy documents in the shared database are skipped here instead of
# being deleted from the shared database.
SEARCH_QUERY = """
SELECT d.title,
       d.original_filename,
       c.sequence_no,
       c.text,
       c.metadata,
       1 - (c.embedding <=> $1::text::halfvec) AS score
FROM chunks c
JOIN documents d ON d.id = c.document_id
WHERE coalesce(d.title, '') NOT ILIKE 'test%'
  AND coalesce(d.original_filename, '') NOT ILIKE 'test%'
  AND c.text NOT ILIKE 'The image is the title%'
  AND c.text NOT ILIKE 'This is the cover page%'
ORDER BY c.embedding <=> $1::text::halfvec
LIMIT $2
"""


# The rulebook search only runs for questions about scheme rules, so PRA questions
# (e.g. "What does Order Validations check?") keep their PRA-only answers.
RULEBOOK_SIGNALS = re.compile(
    r"\b(rulebooks?|sepa|sct|sdd|inst|instant|epc|regulations?|ipr|psd2?|refunds?|rejects?|returns?|"
    r"recalls?|r-transactions?|revocations?|reversals?|refusals?|mandates?|cut-?offs?|deadlines?|"
    r"time ?limits?|d\+\d|schemes?|scheme rules?|maximum execution time|time-?out)\b",
    re.IGNORECASE,
)


def is_rulebook_question(question: str) -> bool:
    return bool(RULEBOOK_SIGNALS.search(question or ""))


def short_doc_name(title: str) -> str:
    """Readable name for a reference document, e.g.
    'EPC016-06 2025 SDD Core Rulebook version 1.1.pdf' -> 'SDD Core Rulebook',
    'OJ_L_202400886_EN_TXT_(Instant_Payments_Regulation).pdf' -> 'Instant Payments Regulation'."""
    name = re.sub(r"\.(pdf|docx?|txt)$", "", (title or "").strip(), flags=re.IGNORECASE)
    bracket = re.search(r"\(([^()]*[A-Za-z][^()]*)\)", name)
    if bracket:
        name = bracket.group(1)
    name = re.sub(r"(?<![A-Za-z])(version|v)\s*\d+(\.\d+)*(_\d+)?(?![\w.])", " ", name, flags=re.IGNORECASE)
    name = name.replace("_", " ")
    name = re.sub(r"^EPC\d+-\d+\s+", "", name)                        # EPC016-06
    name = re.sub(r"\b(19|20)\d{2}\b", " ", name)                       # years
    name = re.sub(r"\bISO\s?20022\b", "ISO 20022", name)
    name = re.sub(r"\bMDRPart\d+\b", "MDR", name)
    name = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name)                     # PaymentsInitiation
    name = re.sub(r"\s+", " ", name).strip(" -")
    return name or (title or "Reference document")


# Each excerpt in the summary starts with "[R<n>] <short name> | ...".
RULEBOOK_LINE = re.compile(r"^\[R\d+\] (.+?) \|", re.MULTILINE)


RULEBOOK_LINE_NUMBERED = re.compile(r"^\[(R\d+)\] (.+?) \|", re.MULTILINE)


def rulebook_index(evidence: list) -> dict[str, str]:
    """{"R1": short rulebook name, ...} so a reviewer reference like "R2" maps to its rulebook."""
    out: dict[str, str] = {}
    for ev in evidence or []:
        if isinstance(ev, Neo4jGraphEvidence) and ev.query == "rulebook_search":
            for number, name in RULEBOOK_LINE_NUMBERED.findall(ev.summary or ""):
                out[number.upper()] = name.strip()
    return out


def rulebook_sources(evidence: list) -> dict[str, list[str]]:
    """{short rulebook name: [short rulebook name]} for the source chips."""
    out: dict[str, list[str]] = {}
    for ev in evidence or []:
        if isinstance(ev, Neo4jGraphEvidence) and ev.query == "rulebook_search":
            for name in RULEBOOK_LINE.findall(ev.summary or ""):
                out.setdefault(name.strip(), [name.strip()])
    return out


@dataclass
class RulebookHit:
    title: str
    filename: str
    sequence_no: int | None
    text: str
    metadata: dict[str, Any]
    score: float


@dataclass
class RulebookEvidence:
    hits: list[RulebookHit] = field(default_factory=list)
    note: str = ""

    @property
    def result_count(self) -> int:
        return len(self.hits)

    def summary(self, max_chars_per_hit: int = 1500) -> str:
        """Text block for the answer prompt, clearly marked as external rulebook text."""
        if not self.hits:
            return ""
        lines = [
            "EXTERNAL RULEBOOK EXCERPTS (EPC rulebooks / regulations, not part of the PRA).",
            "Use only to clarify scheme rules; always name the rulebook when you use them.",
        ]
        for i, hit in enumerate(self.hits, 1):
            section = hit.metadata.get("section") or hit.metadata.get("heading") or ""
            where = f"{short_doc_name(hit.title)} | {hit.title}" + (f" - {section}" if section else "")
            text = hit.text.strip()
            if len(text) > max_chars_per_hit:
                text = text[:max_chars_per_hit].rsplit(" ", 1)[0] + " ..."
            lines.append(f"\n[R{i}] {where} (similarity {hit.score:.2f})\n{text}")
        return "\n".join(lines)


def to_graph_evidence(evidence: RulebookEvidence) -> Neo4jGraphEvidence:
    """Wrap the excerpts in the evidence type whose `summary` the answer step already reads."""
    return Neo4jGraphEvidence(
        query="rulebook_search",
        result_count=evidence.result_count,
        summary=evidence.summary(),
    )


def _asyncpg_dsn(url: str) -> str:
    """Accept SQLAlchemy-style URLs (postgresql+asyncpg://) as well as plain ones."""
    return url.replace("postgresql+asyncpg://", "postgresql://", 1)


def _embedding_client() -> tuple[Any, str]:
    """Same embedding setup as the Neo4j vector service."""
    settings = get_settings()
    if settings.azure_openai_endpoint and settings.azure_openai_api_key:
        model = settings.azure_openai_embedding_deployment or settings.embedding_model
        client = AsyncAzureOpenAI(
            api_key=settings.azure_openai_api_key,
            azure_endpoint=settings.azure_openai_endpoint,
            api_version=settings.azure_openai_api_version,
        )
        return client, model
    if not settings.openai_api_key:
        raise RuntimeError("No OpenAI or Azure OpenAI embedding credentials are configured")
    client = AsyncOpenAI(api_key=settings.openai_api_key, base_url=settings.openai_base_url)
    return client, settings.embedding_model


def _metadata(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value:
        try:
            loaded = json.loads(value)
            return loaded if isinstance(loaded, dict) else {}
        except ValueError:
            return {}
    return {}


async def search_rulebooks(question: str) -> RulebookEvidence:
    """Return the closest rulebook chunks for a question. Never raises."""
    settings = get_settings()
    if not getattr(settings, "refdocs_search_enabled", False):
        return RulebookEvidence(note="Rulebook search is switched off.")
    url = getattr(settings, "refdocs_database_url", "")
    if not url:
        return RulebookEvidence(note="REFDOCS_DATABASE_URL is not set.")

    top_k = int(getattr(settings, "refdocs_top_k", 6))
    min_score = float(getattr(settings, "refdocs_min_score", 0.35))

    try:
        client, model = _embedding_client()
        response = await client.embeddings.create(input=[question], model=model)
        vector = response.data[0].embedding
        vector_text = "[" + ",".join(f"{x:.7f}" for x in vector) + "]"

        conn = await asyncpg.connect(_asyncpg_dsn(url), timeout=10)
        try:
            rows = await conn.fetch(SEARCH_QUERY, vector_text, top_k, timeout=20)
        finally:
            await conn.close()

        all_hits = [
            RulebookHit(
                title=row["title"] or row["original_filename"] or "Reference document",
                filename=row["original_filename"] or "",
                sequence_no=row["sequence_no"],
                text=row["text"] or "",
                metadata=_metadata(row["metadata"]),
                score=float(row["score"]),
            )
            for row in rows
        ]
        hits = [hit for hit in all_hits if hit.score >= min_score]
        logger.info(
            "rulebook_search",
            hits=len(hits),
            dropped_below_min=len(all_hits) - len(hits),
            top_score=all_hits[0].score if all_hits else None,
            question=question,
        )
        return RulebookEvidence(hits=hits, note="" if hits else "No rulebook passage was close enough.")
    except Exception as exc:  # the chatbot must keep working if Cloud SQL is unreachable
        logger.error("rulebook_search_failed", error=str(exc))
        return RulebookEvidence(note="Rulebook search failed.")


async def _main(question: str) -> None:
    print("Rulebook question:", is_rulebook_question(question))
    evidence = await search_rulebooks(question)
    if not evidence.hits:
        print("No hits:", evidence.note)
        return
    for i, hit in enumerate(evidence.hits, 1):
        print(f"\n[{i}] {hit.score:.3f}  {hit.title}  (chunk {hit.sequence_no})")
        print("   ", hit.text[:300].replace("\n", " "), "...")


if __name__ == "__main__":
    asyncio.run(_main(" ".join(sys.argv[1:]) or "What is the difference between a reject and a return?"))
