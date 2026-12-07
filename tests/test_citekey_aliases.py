"""The citekey-aliases job: it only ever appends to Extra tex.ids."""

import copy
import json

import pytest
from pyzotero.errors import PreConditionFailedError, ResourceNotFoundError

from zotero_mcp import citekey_aliases as ca
from zotero_mcp.citekey_aliases import Finding, add_alias, parse_feed, tex_ids

# --- Extra editing ----------------------------------------------------------


def test_adds_line_when_none():
    assert add_alias("", "old2016") == "tex.ids: old2016"
    assert add_alias("DOI: 10.1/x", "old2016") == "DOI: 10.1/x\ntex.ids: old2016"
    assert add_alias("DOI: 10.1/x\n", "old2016") == "DOI: 10.1/x\ntex.ids: old2016\n"


def test_appends_to_existing_line_in_place_keeping_order_and_others():
    extra = "Citation Key: new2017\ntex.ids: a2015, b2016\nPMID: 123"
    assert add_alias(extra, "c2016") == (
        "Citation Key: new2017\ntex.ids: a2015, b2016, c2016\nPMID: 123")


def test_keeps_bbt_raw_form_and_case():
    assert add_alias("TEX.IDS= a2015", "b2016") == "TEX.IDS= a2015, b2016"


def test_empty_tex_ids_value():
    assert add_alias("tex.ids:", "a2015") == "tex.ids: a2015"


def test_present_alias_is_none_on_any_line():
    extra = "tex.ids: a2015\ntex.ids: b2016"
    assert add_alias(extra, "a2015") is None
    assert add_alias(extra, "b2016") is None
    # A new alias goes on the first line; the second line is never dropped.
    assert add_alias(extra, "c2017") == "tex.ids: a2015, c2017\ntex.ids: b2016"
    assert tex_ids(add_alias(extra, "c2017")) == ["a2015", "c2017", "b2016"]


def test_alias_match_is_whole_key():
    assert add_alias("tex.ids: smith2016a", "smith2016") == "tex.ids: smith2016a, smith2016"


# --- Feed -------------------------------------------------------------------


def _feed(**over):
    doc = {"version": 1, "generated_at": "2026-12-07T10:00:00Z", "result": "drift",
           "findings": [{"kind": "missing-alias", "library": "users/1",
                         "item_key": "AAAA1111", "alias": "old2016",
                         "current_key": "new2017"},
                        {"kind": "alias-is-current-key", "library": "users/1",
                         "item_key": "BBBB2222", "alias": "x"}]}
    doc.update(over)
    return doc


def test_parse_feed_keeps_only_missing_alias():
    findings, idle = parse_feed(_feed())
    assert idle is None
    assert findings == [Finding("users/1", "AAAA1111", "old2016", "new2017")]


@pytest.mark.parametrize("over", [{"result": "skipped"}, {"generated_at": None}])
def test_parse_feed_idle(over):
    findings, idle = parse_feed(_feed(**over))
    assert findings == [] and idle


def test_parse_feed_rejects_unknown_version():
    with pytest.raises(ca.FeedError):
        parse_feed(_feed(version=2))


def test_parse_library():
    assert ca.parse_library("users/827407") == ("user", "827407")
    assert ca.parse_library("groups/61098") == ("group", "61098")
    with pytest.raises(ValueError):
        ca.parse_library("zotero:users/1")


# --- The job against a fake library -----------------------------------------


class FakeZot:
    def __init__(self, items):
        self.items = {it["key"]: it for it in items}
        self.writes = []
        self.conflict = set()

    def top(self, start=0, limit=100, **_):
        rows = [copy.deepcopy(i) for i in self.items.values()]
        return rows[start:start + limit]

    def item(self, key):
        if key not in self.items:
            raise ResourceNotFoundError("404")
        return copy.deepcopy(self.items[key])

    def update_item(self, item):
        if item["key"] in self.conflict:
            raise PreConditionFailedError("412")
        assert item["version"] == self.items[item["key"]]["version"]
        self.writes.append(copy.deepcopy(item))
        self.items[item["key"]] = item
        return True


def _item(key, extra="", citation_key="", **data):
    return {"key": key, "version": 7,
            "data": {"key": key, "version": 7, "itemType": "journalArticle",
                     "title": "T", "extra": extra, "citationKey": citation_key, **data}}


def _run(zot, findings, apply):
    log = []
    counts = ca.run(findings, apply=apply, client_for=lambda lib: zot, log=log.append)
    return counts, log


def test_dry_run_writes_nothing():
    zot = FakeZot([_item("AAAA1111", "PMID: 1", "new2017")])
    counts, log = _run(zot, [Finding("users/1", "AAAA1111", "old2016")], apply=False)
    assert counts == {"would-add": 1}
    assert zot.writes == []
    assert log[0]["mode"] == "dry-run" and log[0]["alias"] == "old2016"


def test_apply_adds_alias_and_changes_only_extra():
    before = _item("AAAA1111", "PMID: 1\ntex.ids: older2015", "new2017")
    zot = FakeZot([before])
    counts, log = _run(zot, [Finding("users/1", "AAAA1111", "old2016")], apply=True)
    assert counts == {"added": 1}
    written = zot.writes[0]["data"]
    assert written["extra"] == "PMID: 1\ntex.ids: older2015, old2016"
    assert written["citationKey"] == "new2017"
    assert {k: v for k, v in written.items() if k != "extra"} == {
        k: v for k, v in before["data"].items() if k != "extra"}
    assert log[0]["action"] == "added" and log[0]["at"]


def test_rerun_is_idempotent():
    zot = FakeZot([_item("AAAA1111", "", "new2017")])
    f = [Finding("users/1", "AAAA1111", "old2016")]
    _run(zot, f, apply=True)
    counts, _ = _run(zot, f, apply=True)
    assert counts == {"skipped": 1}
    assert len(zot.writes) == 1


@pytest.mark.parametrize("items,alias,reason", [
    ([_item("AAAA1111", "", "old2016")], "old2016", "item's current key"),
    ([_item("AAAA1111", "Citation Key: old2016")], "old2016", "item's current key"),
    ([_item("AAAA1111", "", "new2017"), _item("BBBB2222", "", "old2016")],
     "old2016", "another item's current key"),
    ([_item("AAAA1111", "", "new2017", deleted=1)], "old2016", "trashed"),
    # Without a native key, a Citation Key line in Extra is the key.
    ([_item("AAAA1111", "", "new2017"), _item("BBBB2222", "Citation Key: old2016", "")],
     "old2016", "another item's current key"),
    ([], "old2016", "not found"),
])
def test_skips(items, alias, reason):
    zot = FakeZot(items)
    counts, log = _run(zot, [Finding("users/1", "AAAA1111", alias)], apply=True)
    assert counts == {"skipped": 1}
    assert reason in log[0]["reason"]
    assert zot.writes == []


def test_conflict_is_left_for_next_run():
    zot = FakeZot([_item("AAAA1111", "", "new2017")])
    zot.conflict.add("AAAA1111")
    counts, log = _run(zot, [Finding("users/1", "AAAA1111", "old2016")], apply=True)
    assert counts == {"conflict": 1}
    assert zot.items["AAAA1111"]["data"]["extra"] == ""


def test_two_aliases_for_one_item_both_land():
    zot = FakeZot([_item("AAAA1111", "", "new2017")])
    f = [Finding("users/1", "AAAA1111", "a2015"), Finding("users/1", "AAAA1111", "b2016")]
    counts, _ = _run(zot, f, apply=True)
    assert counts == {"added": 2}
    assert zot.items["AAAA1111"]["data"]["extra"] == "tex.ids: a2015, b2016"


def test_unavailable_library_is_an_error_not_a_crash():
    def broken(lib):
        raise RuntimeError("no key")
    log = []
    counts = ca.run([Finding("groups/9", "AAAA1111", "x")], apply=True,
                    client_for=broken, log=log.append)
    assert counts == {"error": 1}


def test_main_dry_run_from_file(tmp_path, monkeypatch, capsys):
    zot = FakeZot([_item("AAAA1111", "", "new2017")])
    monkeypatch.setattr(ca, "web_client", lambda lib: zot)
    feed = tmp_path / "feed.json"
    feed.write_text(json.dumps(_feed()))
    log = tmp_path / "log.jsonl"
    assert ca.main(["--feed-file", str(feed), "--log", str(log)]) == 0
    rec = json.loads(log.read_text().splitlines()[0])
    assert rec["action"] == "would-add" and rec["item_key"] == "AAAA1111"
    assert zot.writes == []


@pytest.mark.parametrize("alias", ["a2015, b2016", "a2015\nCitation Key: evil", "a b", "{a}", ""])
def test_alias_that_is_not_one_citekey_is_refused(alias):
    zot = FakeZot([_item("AAAA1111", "", "new2017")])
    counts, log = _run(zot, [Finding("users/1", "AAAA1111", alias)], apply=True)
    assert counts == {"error": 1}
    assert zot.writes == []


def test_extra_citation_key_beside_a_native_key_is_residue():
    # The item's own Extra residue, and another item's, do not block the alias.
    zot = FakeZot([_item("AAAA1111", "Citation Key: old2016", "new2017"),
                   _item("BBBB2222", "Citation Key: old2016", "other2020")])
    counts, _ = _run(zot, [Finding("users/1", "AAAA1111", "old2016")], apply=True)
    assert counts == {"added": 1}
    assert zot.items["AAAA1111"]["data"]["extra"] == "Citation Key: old2016\ntex.ids: old2016"


def test_apply_from_a_feed_file_still_refreshes_holdings(tmp_path, monkeypatch):
    zot = FakeZot([_item("AAAA1111", "", "new2017")])
    monkeypatch.setattr(ca, "web_client", lambda lib: zot)
    refreshed = []
    monkeypatch.setattr(ca, "refresh_holdings", lambda url: refreshed.append(url) or "ok")
    feed = tmp_path / "feed.json"
    feed.write_text(json.dumps(_feed()))
    args = ["--feed-file", str(feed), "--log", str(tmp_path / "l.jsonl"), "--apply"]
    assert ca.main(args) == 0
    assert refreshed == [ca.DEFAULT_FEED]
    assert ca.main(args + ["--no-refresh"]) == 0  # nothing left to add, and no refresh asked
    assert refreshed == [ca.DEFAULT_FEED]
