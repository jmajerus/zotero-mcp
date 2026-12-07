"""Keep old citation keys citable by adding them to Extra ``tex.ids``.

Manuscripts cite keys that items no longer have. Better BibTeX copies an
Extra ``tex.ids: a, b`` line into its export as ``ids = {a, b}``, which
Pandoc resolves, but Better BibTeX has no alias feature of its own: a key
refresh or a hand edit in desktop Zotero drops the old key. holdings-mcp
records each work's former keys and lists those missing from the item's
``tex.ids`` at ``/api/citekey-aliases``. This job reads that list and adds
each missing alias.

It only ever appends an alias to ``tex.ids``. It never changes a citation key,
never removes an alias, and writes nothing else. It re-reads each item before
writing, skips an alias that is the item's own key or another item's pinned
key, and writes with the item's version (If-Unmodified-Since-Version), so an
item changed meanwhile is left for the next run. Every decision is logged as
one JSON line. The default is a dry run; ``--apply`` writes.

    python -m zotero_mcp.citekey_aliases [--apply] [--feed URL] [--log PATH]

Needs ZOTERO_API_KEY (web API; the local API is not used for these writes).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_FEED = "http://holdings-mcp.localdomain:8000/api/citekey-aliases"
FEED_VERSION = 1
KIND = "missing-alias"

# "tex.ids: a, b" or Better BibTeX's raw form "tex.ids= a, b".
_TEX_IDS_LINE = re.compile(r"^\s*tex\.ids\s*([:=])(.*)$", re.IGNORECASE)
_CITEKEY_LINE = re.compile(r"^\s*citation\s*key\s*:(.*)$", re.IGNORECASE)
_SKIP_TYPES = {"attachment", "note", "annotation"}
# One citekey: no whitespace or line break (a new Extra line), no comma (a
# second alias), no braces (BibTeX grouping).
_ALIAS = re.compile(r"[^\s,{}]+")


@dataclass(frozen=True)
class Finding:
    library: str  # "users/<id>" or "groups/<id>", as the Zotero API paths
    item_key: str
    alias: str
    current_key: str | None = None


# --- Extra parsing ----------------------------------------------------------


def tex_ids(extra: str) -> list[str]:
    """Aliases on every ``tex.ids`` line of *extra*, in order."""
    out: list[str] = []
    for line in (extra or "").split("\n"):
        m = _TEX_IDS_LINE.match(line)
        if m:
            out.extend(a.strip() for a in m.group(2).split(",") if a.strip())
    return out


def pinned_keys(data: dict) -> set[str]:
    """The citation key Zotero itself holds for an item, as a set.

    The native ``citationKey`` when set. Only without one, any ``Citation
    Key:`` line in Extra: beside a native key that line is import residue,
    not the key Better BibTeX exports (see ``_existing_item_message`` in
    tools/write.py), and counting it would skip a real old key as current. A
    key Better BibTeX generated but did not pin exists only in desktop Zotero
    and is not seen here; holdings-mcp, which sees those, already leaves such
    aliases out of its feed.
    """
    if (ck := (data.get("citationKey") or "").strip()):
        return {ck}
    keys = set()
    for line in (data.get("extra") or "").split("\n"):
        m = _CITEKEY_LINE.match(line)
        if m and m.group(1).strip():
            keys.add(m.group(1).strip())
    return keys


def add_alias(extra: str, alias: str) -> str | None:
    """*extra* with *alias* appended to its ``tex.ids``, or None if present.

    The alias goes at the end of the first ``tex.ids`` line, keeping that
    line's form and the aliases already on it; with no such line, a
    ``tex.ids: <alias>`` line is added at the end. No other line changes,
    and no alias is ever dropped (a second ``tex.ids`` line is left as is).
    """
    if alias in tex_ids(extra):
        return None
    extra = extra or ""
    lines = extra.split("\n")
    for i, line in enumerate(lines):
        m = _TEX_IDS_LINE.match(line)
        if m:
            value = m.group(2).rstrip()
            if value.strip():
                lines[i] = f"{line.rstrip()}, {alias}"
            else:
                lines[i] = f"{line.rstrip()} {alias}"
            return "\n".join(lines)
    if not extra.strip():
        return f"tex.ids: {alias}"
    if extra.endswith("\n"):
        return f"{extra}tex.ids: {alias}\n"
    return f"{extra}\ntex.ids: {alias}"


# --- Feed -------------------------------------------------------------------


class FeedError(RuntimeError):
    pass


def parse_feed(doc: dict) -> tuple[list[Finding], str | None]:
    """(findings, reason to do nothing). Unknown kinds are ignored."""
    if not isinstance(doc, dict):
        raise FeedError("feed is not a JSON object")
    if doc.get("version") != FEED_VERSION:
        raise FeedError(f"feed version {doc.get('version')!r}, expected {FEED_VERSION}")
    if doc.get("generated_at") is None:
        return [], "the holdings check has not run yet"
    if doc.get("result") == "skipped":
        return [], "holdings skipped the check (its Zotero mirror is stale)"
    findings = []
    for row in doc.get("findings") or []:
        if not isinstance(row, dict) or row.get("kind") != KIND:
            continue
        library, item_key, alias = (str(row.get(k) or "").strip()
                                    for k in ("library", "item_key", "alias"))
        if library and item_key and alias:
            findings.append(Finding(library, item_key, alias,
                                    row.get("current_key") or None))
    return findings, None


def fetch_feed(url: str, timeout: float = 30) -> dict:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return json.load(resp)
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise FeedError(f"cannot read {url}: {e}") from e


def refresh_holdings(feed_url: str, timeout: float = 30) -> str:
    """POST holdings' /api/refresh so the written findings clear now."""
    url = feed_url.rsplit("/api/", 1)[0] + "/api/refresh"
    try:
        req = urllib.request.Request(url, data=b"", method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return f"refresh requested ({resp.status})"
    except (urllib.error.URLError, OSError) as e:
        return f"refresh request failed: {e}"


# --- Zotero -----------------------------------------------------------------


def parse_library(library: str) -> tuple[str, str]:
    """``users/123`` → (``user``, ``123``); ``groups/9`` → (``group``, ``9``)."""
    m = re.fullmatch(r"(users?|groups?)/(\d+)", library.strip())
    if not m:
        raise ValueError(f"unrecognised library {library!r}")
    return ("group" if m.group(1).startswith("group") else "user"), m.group(2)


def web_client(library: str):
    from pyzotero import zotero

    from zotero_mcp.client import _with_api_url

    api_key = os.getenv("ZOTERO_API_KEY")
    if not api_key:
        raise RuntimeError("ZOTERO_API_KEY is not set")
    library_type, library_id = parse_library(library)
    return _with_api_url(zotero.Zotero(library_id, library_type, api_key))


def library_pinned_keys(zot) -> dict[str, set[str]]:
    """{citation key: item keys holding it} over the library's top-level items."""
    from zotero_mcp import utils as _utils

    out: dict[str, set[str]] = {}
    for item in _utils._paginate(zot.top) or []:
        data = item.get("data", {})
        if data.get("deleted"):
            continue
        for ck in pinned_keys(data):
            out.setdefault(ck, set()).add(item.get("key") or data.get("key"))
    return out


# --- The job ----------------------------------------------------------------


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def run(
    findings: Iterable[Finding],
    *,
    apply: bool,
    client_for: Callable[[str], object] | None = None,
    log: Callable[[dict], None] = lambda rec: None,
) -> dict[str, int]:
    """Handle each finding; returns a count per action."""
    from pyzotero.errors import PreConditionFailedError, ResourceNotFoundError

    from zotero_mcp.tools._helpers import _strip_unwritable_fields

    client_for = client_for or web_client
    counts: dict[str, int] = {}
    by_library: dict[str, list[Finding]] = {}
    for f in findings:
        by_library.setdefault(f.library, []).append(f)

    for library, rows in by_library.items():
        def record(f: Finding, action: str, **extra):
            counts[action] = counts.get(action, 0) + 1
            log({"at": _now(), "mode": "apply" if apply else "dry-run",
                 "library": f.library, "item_key": f.item_key, "alias": f.alias,
                 "action": action, **extra})

        try:
            zot = client_for(library)
            keyholders = library_pinned_keys(zot)
        except Exception as e:  # one library's failure must not stop the rest
            for f in rows:
                record(f, "error", reason=f"library unavailable: {e}")
            continue

        for f in rows:
            if not _ALIAS.fullmatch(f.alias):
                record(f, "error", reason="alias is not a single citekey")
                continue
            try:
                item = zot.item(f.item_key)
            except ResourceNotFoundError:
                record(f, "skipped", reason="item not found")
                continue
            except Exception as e:
                record(f, "error", reason=f"read failed: {e}")
                continue
            data = item.get("data", {})
            own = pinned_keys(data)
            if data.get("deleted") or data.get("itemType") in _SKIP_TYPES:
                record(f, "skipped", reason="item is trashed or not a regular item")
                continue
            if f.alias in own:
                record(f, "skipped", reason="alias is the item's current key")
                continue
            holders = keyholders.get(f.alias, set()) - {f.item_key}
            if holders:
                record(f, "skipped", reason="alias is another item's current key",
                       held_by=sorted(holders))
                continue
            new_extra = add_alias(data.get("extra") or "", f.alias)
            if new_extra is None:
                record(f, "skipped", reason="already in tex.ids")
                continue
            if f.current_key and own and f.current_key not in own:
                note = {"note": f"holdings saw key {f.current_key}, item has {sorted(own)}"}
            else:
                note = {}
            if not apply:
                record(f, "would-add", version=data.get("version"), **note)
                continue
            data["extra"] = new_extra
            try:
                zot.update_item(_strip_unwritable_fields(item))
            except PreConditionFailedError:
                record(f, "conflict", reason="item changed since it was read; next run retries")
                continue
            except Exception as e:
                record(f, "error", reason=f"write failed: {e}")
                continue
            record(f, "added", version=data.get("version"), **note)
    return counts


def default_log_path() -> Path:
    base = os.getenv("STATE_DIRECTORY") or os.path.join(
        os.getenv("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "zotero-mcp")
    return Path(base.split(":")[0]) / "citekey-aliases.jsonl"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(
        prog="python -m zotero_mcp.citekey_aliases",
        description="Add the old citation keys holdings-mcp reports to each "
                    "item's Extra tex.ids. Dry run unless --apply.")
    p.add_argument("--apply", action="store_true", help="write (default: dry run)")
    p.add_argument("--feed", default=os.getenv("CITEKEY_ALIASES_FEED", DEFAULT_FEED),
                   help="holdings feed URL (env CITEKEY_ALIASES_FEED)")
    p.add_argument("--feed-file", help="read the feed from a file instead of --feed")
    p.add_argument("--log", type=Path, default=None,
                   help=f"JSON Lines log to append to (default {default_log_path()})")
    p.add_argument("--no-refresh", action="store_true",
                   help="don't ask holdings (at --feed's host) to refresh after writing")
    args = p.parse_args(argv)

    try:
        doc = (json.loads(Path(args.feed_file).read_text()) if args.feed_file
               else fetch_feed(args.feed))
        findings, idle = parse_feed(doc)
    except (FeedError, OSError, ValueError) as e:
        print(f"citekey-aliases: {e}", file=sys.stderr)
        return 2
    if idle:
        print(f"citekey-aliases: nothing to do: {idle}")
        return 0

    log_path = args.log or default_log_path()
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as fh:
        def log(rec: dict) -> None:
            line = json.dumps(rec, ensure_ascii=False)
            fh.write(line + "\n")
            fh.flush()
            print(line)

        counts = run(findings, apply=args.apply, log=log)

    mode = "apply" if args.apply else "dry run"
    summary = ", ".join(f"{n} {a}" for a, n in sorted(counts.items())) or "no findings"
    print(f"citekey-aliases ({mode}): {summary}; log {log_path}")
    if args.apply and counts.get("added") and not args.no_refresh:
        print(f"citekey-aliases: {refresh_holdings(args.feed)}")
    return 1 if counts.get("error") else 0


if __name__ == "__main__":
    sys.exit(main())
