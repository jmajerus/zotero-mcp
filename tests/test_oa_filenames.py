"""Open-access PDFs are stored as 'Author - Year - Title.pdf', not by DOI."""

import pytest

from zotero_mcp import server
from zotero_mcp.tools import _helpers
from zotero_mcp.tools._helpers import _parent_metadata_filename, _pdf_filename


def _a(last, kind="author"):
    return {"creatorType": kind, "firstName": "X", "lastName": last}


@pytest.mark.parametrize("creators,expected", [
    ([_a("Roe")], "Roe"),
    ([_a("Roe"), _a("Doe")], "Roe and Doe"),
    ([_a("Roe"), _a("Doe"), _a("Poe")], "Roe et al."),
    ([{"creatorType": "author", "name": "World Health Organization"}], "World Health Organization"),
    # Editors only when there are no authors.
    ([_a("Ed", "editor"), _a("Roe")], "Roe"),
    ([_a("Ed", "editor")], "Ed"),
])
def test_creator_part(creators, expected):
    data = {"creators": creators, "date": "2020", "title": "T"}
    assert _parent_metadata_filename(data) == f"{expected} - 2020 - T.pdf"


def test_subtitle_is_kept_and_its_colon_dropped():
    # As Zotero: getValidFileName deletes ":" rather than replacing it.
    data = {"creators": [_a("Roe")], "date": "2020-05-01",
            "title": "Already Here: How the Future Arrived"}
    assert _parent_metadata_filename(data) == "Roe - 2020 - Already Here How the Future Arrived.pdf"


@pytest.mark.parametrize("date", ["May 2020", "2020-05", "05/01/2020", "2020"])
def test_year_from_any_date_form(date):
    data = {"creators": [_a("Roe")], "date": date, "title": "T"}
    assert _parent_metadata_filename(data) == "Roe - 2020 - T.pdf"


def test_characters_as_zotero_getvalidfilename():
    data = {"creators": [_a("O'Brien/Smith")], "date": "2019",
            "title": 'Why "AI" fails? A note|\t\tnow\u200b, \u2009ok'}
    name = _parent_metadata_filename(data)
    # Deleted: / " ? | and zero-width; tab runs and thin spaces become a space.
    assert name == "O'BrienSmith - 2019 - Why AI fails A note now,  ok.pdf"


def test_html_tags_are_dropped():
    data = {"creators": [_a("Roe")], "date": "2020", "title": "On <i>E. coli</i> growth"}
    assert _parent_metadata_filename(data) == "Roe - 2020 - On E. coli growth.pdf"


def test_long_title_cut_at_exactly_100_then_trimmed():
    title = "abcd " * 40  # 200 characters; the 100th is a space
    name = _parent_metadata_filename({"creators": [_a("Roe")], "date": "2020", "title": title})
    stem = name.removeprefix("Roe - 2020 - ").removesuffix(".pdf")
    assert stem == title[:100].strip() and len(stem) == 99
    title = "x" * 150
    name = _parent_metadata_filename({"title": title})
    assert name == "x" * 100 + ".pdf"


def test_missing_parts_are_left_out():
    assert _parent_metadata_filename({"title": "Only Title"}) == "Only Title.pdf"
    assert _parent_metadata_filename({"creators": [_a("Roe")], "title": ""}) == "Roe.pdf"
    assert _parent_metadata_filename({}) is None
    assert _parent_metadata_filename(None) is None


@pytest.mark.parametrize("date,year", [
    ("Spring2020", ""), ("2020a", ""),   # no year in Zotero either
    ("\u00e92020", "2020"),             # JS \b: "\u00e9" is not a word char
    ("\u0662\u0660\u0662\u0660", ""),   # only ASCII digits count
])
def test_year_boundaries_follow_zotero(date, year):
    data = {"creators": [_a("Roe")], "date": date, "title": "T"}
    want = f"Roe - {year} - T.pdf" if year else "Roe - T.pdf"
    assert _parent_metadata_filename(data) == want

def test_zero_year_and_leading_dot():
    assert _parent_metadata_filename({"date": "0000", "title": ".hidden"}) == "hidden.pdf"


@pytest.mark.parametrize("given,expected", [
    ("Roe - 2020 - Already Here.pdf", "Roe - 2020 - Already Here.pdf"),
    ("Roe - 2020 - Already Here", "Roe - 2020 - Already Here.pdf"),
    ("/tmp/../evil/Roe.PDF", "Roe.PDF"),
    ("  ", None), (None, None), ("dir/", None),
])
def test_pdf_filename(given, expected):
    assert _pdf_filename(given) == expected


# --- The download stores the name it is given --------------------------------


class _Resp:
    headers = {"Content-Type": "application/pdf"}

    def raise_for_status(self):
        pass


@pytest.fixture
def stored(monkeypatch):
    names = []
    monkeypatch.setattr(_helpers, "_guarded_pdf_get", lambda url, ctx: _Resp())

    def write(resp, path):
        with open(path, "wb") as f:
            f.write(b"%PDF-1.4 " + b"x" * 2000)

    monkeypatch.setattr(_helpers, "_stream_pdf_download", write)

    def first(write_zot, filename, filepath, item_key, ctx, content_type=None):
        names.append(filename)
        return ""

    monkeypatch.setattr(_helpers, "_webdav_first_attach", first)
    return names


def test_download_uses_given_name(stored, dummy_ctx):
    out = _helpers._download_and_attach_pdf(
        None, "ITEM1", "https://x.org/a.pdf", "10.1000/xyz", dummy_ctx,
        filename="Roe - 2020 - Already Here.pdf")
    assert out == "" and stored == ["Roe - 2020 - Already Here.pdf"]


def test_download_without_name_keeps_doi_name(stored, dummy_ctx):
    _helpers._download_and_attach_pdf(None, "ITEM1", "https://x.org/a.pdf", "10.1000/xyz", dummy_ctx)
    assert stored == ["10.1000_xyz.pdf"]


def test_cascade_passes_name_through(stored, monkeypatch, dummy_ctx):
    monkeypatch.setattr(_helpers, "_try_unpaywall", lambda doi, ctx: "https://x.org/a.pdf")
    status = _helpers._try_attach_oa_pdf(None, "ITEM1", "10.1000/xyz", dummy_ctx,
                                         filename="Roe - 2020 - T.pdf")
    assert "PDF attached" in status and stored == ["Roe - 2020 - T.pdf"]


# --- attach_file(open_access=True) -------------------------------------------


class _Zot:
    def __init__(self, data):
        self.data = data

    def item(self, key, **kw):
        return {"key": key, "data": {"key": key, **self.data}}

    def children(self, key, **kw):
        return []


@pytest.fixture
def oa_call(monkeypatch):
    calls = []

    def fake_try(write_zot, item_key, doi, ctx, **kw):
        calls.append(kw)
        return "PDF attached (source: Unpaywall)"

    monkeypatch.setattr(_helpers, "_try_attach_oa_pdf", fake_try)
    monkeypatch.setattr("zotero_mcp.tools.write._crossref_get", lambda *a, **k: (None, "offline"))
    data = {"itemType": "journalArticle", "DOI": "10.1000/xyz", "date": "2020",
            "title": "Already Here", "creators": [_a("Roe")]}
    zot = _Zot(data)
    monkeypatch.setattr(_helpers, "_get_write_client", lambda ctx: (zot, zot))
    return calls


def test_open_access_names_from_the_record(oa_call, dummy_ctx):
    server.attach_file(item_key="ITEM1", open_access=True, ctx=dummy_ctx)
    assert oa_call[0]["filename"] == "Roe - 2020 - Already Here.pdf"


def test_open_access_filename_overrides(oa_call, dummy_ctx):
    server.attach_file(item_key="ITEM1", open_access=True, filename="some/dir/My Name", ctx=dummy_ctx)
    assert oa_call[0]["filename"] == "My Name.pdf"


def test_title_cut_counts_utf16_units_like_zotero():
    # Each emoji is two UTF-16 units: 98 x's + one emoji fill 100 units,
    # and the emoji itself is then deleted, as every astral character is.
    assert _parent_metadata_filename({"title": "x" * 98 + "\U0001F600" + "tail"}) == "x" * 98 + ".pdf"
    assert _parent_metadata_filename({"title": "x" * 99 + "\U0001F600" + "tail"}) == "x" * 99 + ".pdf"


def test_astral_characters_deleted_and_nothing_trimmed_after():
    # Zotero's getValidFileName has no u flag, so it deletes every surrogate,
    # and nothing is trimmed after it: the spaces around them stay.
    data = {"date": "2020", "title": "Why \U0001D70B Matters \U0001F642"}
    assert _parent_metadata_filename(data) == "2020 - Why  Matters .pdf"


def test_no_title_leaves_no_dangling_separator():
    assert _parent_metadata_filename({"creators": [_a("Roe")], "date": "2020"}) == "Roe - 2020.pdf"
