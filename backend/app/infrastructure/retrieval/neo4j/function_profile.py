"""PRA function profiles: everything the graph knows about a named function.

When a question names a payment journey function (e.g. "What does Order
Validations check?"), the fixed question patterns only return scattered
pieces. This module returns the function's full profile in one block:
stage, phase, description, purpose, key activities (in order), rules,
pre/postconditions, inputs/outputs, payment types it applies to, and the
functions / supporting domains it is connected to. Activities are found
whatever the ingestion agent named the link (HAS_ACTIVITY, HAS_KEY_ACTIVITY, ...),
and any other new kind of linked information is listed generically.

Never raises: on any error it returns empty evidence, so retrieval keeps
working exactly as before.
"""
from __future__ import annotations

import asyncio
import re
from typing import Any

from app.core.log_config import get_logger
from app.models.schemas import Neo4jGraphEvidence, Neo4jNode
from app.infrastructure.retrieval.neo4j.pra_structure import (
    MAX_TEXT,
    _join,
    _names,
    _short,
    match_key,
    question_key,
)

logger = get_logger(__name__)

MAX_FUNCTION_PROFILES = 3      # named functions looked up per question

FUNCTION_NAMES_QUERY = """
// function_names
MATCH (f:Function)
WHERE f.name IS NOT NULL
RETURN DISTINCT f.name AS name
"""

FUNCTION_PROFILE_QUERY = """
// function_profile
MATCH (f:Function {name: $name})
RETURN f.name AS name,
       f.description AS description,
       [(d:Domain)-[:CONTAINS]->(f) | d.name] AS stages,
       [(f)-[:BELONGS_TO_PHASE]->(ph) | ph.name] AS phases,
       [(f)-[:HAS_PURPOSE]->(x) | coalesce(x.description, x.name)] AS purposes,
       [(f)-[r]->(a) WHERE type(r) CONTAINS "ACTIVIT" | {name: coalesce(a.name, a.description), step: coalesce(a.step, a.order, a.sequence, a.position)}] AS activities,
       [(f)-[:HAS_RULE]->(x) | coalesce(x.description, x.name)] AS rules,
       [(f)-[:HAS_PRECONDITION]->(x) | coalesce(x.description, x.name)] AS preconditions,
       [(f)-[:HAS_POSTCONDITION]->(x) | coalesce(x.description, x.name)] AS postconditions,
       [(f)-[:HAS_INPUT]->(x) | coalesce(x.name, x.description)] AS inputs,
       [(f)-[:HAS_OUTPUT]->(x) | coalesce(x.name, x.description)] AS outputs,
       [(f)-[:APPLIES_TO]->(x) | x.name] AS payment_types,
       [(x:Function)-[:PROVIDES_TO]->(f) | x.name] AS receives_from,
       [(f)-[:PROVIDES_TO]->(x:Function) | x.name] AS provides_to,
       [(f)-[:DEPENDS_ON_SUPPORTING]->(x) | x.name] AS depends_on_supporting,
       [(f)-[r]->(x) WHERE NOT type(r) IN $known_types AND NOT type(r) CONTAINS "ACTIVIT"
            | {type: type(r), name: coalesce(x.name, x.description)}] AS other_information
"""

# Link types the profile already shows under its own heading. Any other link type
# (a new column the ingestion agent saved under its own name) is listed generically.
KNOWN_TYPES = [
    "CONTAINS", "BELONGS_TO_PHASE", "HAS_PURPOSE", "HAS_RULE", "HAS_PRECONDITION",
    "HAS_POSTCONDITION", "HAS_INPUT", "HAS_OUTPUT", "APPLIES_TO", "PROVIDES_TO",
    "DEPENDS_ON_SUPPORTING", "PROVIDES_TO_SUPPORTING",
]


def _name_variants(name: str) -> list[str]:
    """Full name, plus singular/plural form ('Order Validations' <-> 'Order Validation')."""
    key = match_key(name)
    if not key:
        return []
    variants = {key}
    variants.add(key[:-1] if key.endswith("s") else key + "s")
    return [v for v in variants if v]


def find_named_functions(question: str, names: list[str]) -> list[str]:
    """Function names mentioned in the question (longest match wins, order of mention)."""
    q = question_key(question)
    found: list[tuple[int, int, str]] = []
    for name in names:
        for key in _name_variants(name):
            pos = q.find(f" {key} ")
            if pos != -1:
                found.append((pos, pos + len(key) + 1, name))
                break
    found.sort(key=lambda item: item[1] - item[0], reverse=True)
    chosen: list[tuple[int, int, str]] = []
    for start, end, name in found:
        if all(end <= s or start >= e for s, e, _ in chosen):
            chosen.append((start, end, name))
    chosen.sort(key=lambda item: item[0])
    return [name for _, _, name in chosen][:MAX_FUNCTION_PROFILES]


def _activity_lines(values: Any) -> list[str]:
    items = []
    for v in values or []:
        if not isinstance(v, dict):
            continue
        text = str(v.get("name") or "").strip()
        if not text:
            continue
        step = v.get("step")
        try:
            order = int(step)
        except (TypeError, ValueError):
            order = 10_000
        items.append((order, text))
    items.sort(key=lambda item: item[0])
    # Drop exact duplicates, keep order.
    seen, out = set(), []
    for _, text in items:
        if text not in seen:
            seen.add(text)
            out.append(_short(text))
    return out


def _node(name: str, label: str, description: str = "") -> Neo4jNode:
    props = {"name": name}
    if description:
        props["description"] = description
    return Neo4jNode(element_id=name, labels=[label], properties=props)


def _profile_lines(row: dict[str, Any]) -> tuple[list[str], dict[str, Neo4jNode]]:
    name = str(row.get("name") or "")
    stages = _names(row.get("stages"))
    phases = _names(row.get("phases"))
    where = []
    if stages:
        where.append(f"journey stage: {', '.join(dict.fromkeys(stages))}")
    if phases:
        where.append(f"phase: {', '.join(dict.fromkeys(phases))}")
    lines = [f"{name} (function{'; ' + '; '.join(where) if where else ''})"]
    nodes: dict[str, Neo4jNode] = {name: _node(name, "Function", _short(row.get("description")))}

    if row.get("description"):
        lines.append(f"  description: {_short(row['description'])}")
    purposes = [_short(p) for p in _names(row.get("purposes"))]
    if purposes:
        lines.append(f"  purpose: {' / '.join(purposes)}")

    activities = _activity_lines(row.get("activities"))
    if activities:
        lines.append(f"  key activities / checks ({len(activities)}, in order):")
        for i, text in enumerate(activities, start=1):
            lines.append(f"    {i}. {text}")

    for key, label in (("rules", "rules"), ("preconditions", "precondition"),
                       ("postconditions", "postcondition")):
        values = [_short(v) for v in _names(row.get(key))]
        if values:
            lines.append(f"  {label}: {_join(values)}")

    for key, label in (("inputs", "inputs (what it receives)"), ("outputs", "outputs (what it produces)"),
                       ("payment_types", "applies to payment types"),
                       ("receives_from", "receives from functions (comes after)"),
                       ("provides_to", "provides to functions (comes before)"),
                       ("depends_on_supporting", "depends on supporting domains")):
        values = _names(row.get(key))
        if values:
            lines.append(f"  {label}: {_join(values)}")
            if key in ("receives_from", "provides_to"):
                for v in values:
                    nodes.setdefault(v, _node(v, "Function"))
    other: dict[str, list[str]] = {}
    for item in row.get("other_information") or []:
        if isinstance(item, dict) and item.get("name"):
            other.setdefault(str(item.get("type") or ""), []).append(_short(item["name"]))
    for rel_type, values in sorted(other.items()):
        label = re.sub(r"^HAS_", "", rel_type).replace("_", " ").lower() or "related"
        lines.append(f"  {label}: {_join(values)}")
    return lines, nodes


async def _function_profiles(client, question: str) -> Neo4jGraphEvidence:
    name_rows = await client.execute_read_query(FUNCTION_NAMES_QUERY)
    names = find_named_functions(question, _names([r.get("name") for r in name_rows]))
    if not names:
        return Neo4jGraphEvidence()
    rows = await asyncio.gather(*(client.execute_read_query(FUNCTION_PROFILE_QUERY, name=n, known_types=KNOWN_TYPES) for n in names))
    lines: list[str] = ["PRA FUNCTION PROFILES (from the knowledge graph)"]
    nodes: dict[str, Neo4jNode] = {}
    for result in rows:
        if not result:
            continue
        profile_lines, profile_nodes = _profile_lines(result[0])
        lines += [""] + profile_lines
        for key, node in profile_nodes.items():
            nodes.setdefault(key, node)
    if not nodes:
        return Neo4jGraphEvidence()
    return Neo4jGraphEvidence(
        query=FUNCTION_PROFILE_QUERY,
        results=list(nodes.values()),
        result_count=len(nodes),
        summary="\n".join(lines),
    )


async def retrieve_function_profiles(client, question: str) -> Neo4jGraphEvidence:
    """Profiles of the functions named in the question. Never raises."""
    try:
        evidence = await _function_profiles(client, question)
        logger.info("graph_function_profiles", entities=evidence.result_count)
        return evidence
    except Exception as exc:
        logger.warning("graph_function_profiles_failed", error=str(exc))
        return Neo4jGraphEvidence()
