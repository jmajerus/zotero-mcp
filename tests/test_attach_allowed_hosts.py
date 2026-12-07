"""ZOTERO_ATTACH_ALLOWED_HOSTS: named LAN hosts pass the PDF download's SSRF guard; nothing else does."""

import socket
from unittest.mock import MagicMock, patch

from zotero_mcp.tools import _helpers


def _resolve_private(host, *args, **kwargs):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.7", 0))]


def _response(status=200, location=None):
    resp = MagicMock()
    resp.status_code = status
    resp.headers = {"Location": location} if location else {}
    return resp


def test_private_host_is_refused_by_default(monkeypatch):
    monkeypatch.delenv("ZOTERO_ATTACH_ALLOWED_HOSTS", raising=False)
    with patch.object(_helpers.socket, "getaddrinfo", _resolve_private), patch.object(_helpers.requests, "get") as get:
        assert _helpers._guarded_pdf_get("http://corpus-mcp.localdomain:8000/x.pdf", MagicMock()) is None
        get.assert_not_called()


def test_named_host_is_allowed(monkeypatch):
    monkeypatch.setenv("ZOTERO_ATTACH_ALLOWED_HOSTS", " Corpus-MCP.localdomain , other.example ")
    with patch.object(_helpers.socket, "getaddrinfo", _resolve_private), patch.object(_helpers.requests, "get", return_value=_response()) as get:
        resp = _helpers._guarded_pdf_get("http://corpus-mcp.localdomain:8000/api/papers/candidates/u/file", MagicMock())
        assert resp is not None and resp.status_code == 200
        get.assert_called_once()


def test_only_exact_hostnames_match(monkeypatch):
    monkeypatch.setenv("ZOTERO_ATTACH_ALLOWED_HOSTS", "corpus-mcp.localdomain")
    with patch.object(_helpers.socket, "getaddrinfo", _resolve_private), patch.object(_helpers.requests, "get") as get:
        for url in (
            "http://evil.corpus-mcp.localdomain/x.pdf",
            "http://corpus-mcp.localdomain.evil.example/x.pdf",
            "http://10.0.0.7/x.pdf",
            "ftp://corpus-mcp.localdomain/x.pdf",
        ):
            assert _helpers._guarded_pdf_get(url, MagicMock()) is None, url
        get.assert_not_called()


def test_a_redirect_off_the_allowed_host_is_checked_again(monkeypatch):
    monkeypatch.setenv("ZOTERO_ATTACH_ALLOWED_HOSTS", "corpus-mcp.localdomain")
    hop = _response(302, "http://router.localdomain/admin")
    with patch.object(_helpers.socket, "getaddrinfo", _resolve_private), patch.object(_helpers.requests, "get", return_value=hop) as get:
        assert _helpers._guarded_pdf_get("http://corpus-mcp.localdomain/x.pdf", MagicMock()) is None
        assert get.call_count == 1


def test_addresses_and_wildcards_are_not_hostnames(monkeypatch):
    monkeypatch.setenv("ZOTERO_ATTACH_ALLOWED_HOSTS", "10.0.0.7, *, *.localdomain, [::1], ::1, bad_host, corpus-mcp.localdomain.")
    assert _helpers._allowed_lan_hosts() == {"corpus-mcp.localdomain"}
    with patch.object(_helpers.socket, "getaddrinfo", _resolve_private), patch.object(_helpers.requests, "get") as get:
        assert _helpers._guarded_pdf_get("http://10.0.0.7/x.pdf", MagicMock()) is None
        assert _helpers._guarded_pdf_get("http://[::1]/x.pdf", MagicMock()) is None
        get.assert_not_called()
