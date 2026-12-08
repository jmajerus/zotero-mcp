# LAN build

The LAN Zotero MCP server (`zotero-mcp.localdomain`) runs the `lan` branch:
the upstream release named in `lan.json` with this fork's pending fix
branches merged onto it. This tooling lives on the fork's `main`, which is
upstream `main` plus this one commit; scheduled and manual workflows only run
from the default branch.

- **Change what the server runs** by editing `lan.json`: add a fix branch
  while its upstream PR is pending, remove it once an upstream release
  includes it, and move `base` to that release.
- **`lan` is rebuilt, never edited.** The `LAN build` workflow
  (`.github/workflows/lan.yml`) recreates it from `base` and the listed
  branches, runs the tests, and only then pushes it and marks the commit
  with a `lan/tests` success status. A branch that no longer merges cleanly
  fails the build and leaves `lan` where it was.
- **Deploy** with `node lan/deploy.mjs` (Node 22, no dependencies). It runs
  this workflow, waits for it, installs the tested `lan` commit into the
  server's venv over SSH as `authoring` (one `sudo` call), restarts the
  service, health-checks it (MCP answers, web mode with write credentials, a known
  citekey resolves, and it still lists every zotero-mcp tool the suite's
  skills call, from authoring-skills' `tools-used.json`, plus the ones
  papers-mcp's filings call), and reinstalls the previous commit if
  the check fails. `--no-build` deploys the current `lan` commit; `--sha
  <commit>` deploys a given tested one; `--check` only runs the health check. It needs `gh` signed in, the server's
  SSH host key already known, and `AUTHORING_DEPLOY_PASSWORD` in the
  environment or in `lan/.env` (gitignored). If the server requires
  `ZOTERO_MCP_AUTH_TOKEN`, set it there too; the health check sends it. It moved here from
  concept-clusters on 2026-12-06.
- **The citekey-aliases timer.** The deploy also installs
  `zotero-citekey-aliases.timer`, which runs `python -m
  zotero_mcp.citekey_aliases` hourly with the service's user and environment.
  The job adds the old citekeys holdings-mcp reports to each item's Extra
  `tex.ids`, and nothing else. It was a dry run until `CITEKEY_ALIASES_APPLY`
  in `deploy.mjs` was set `true` (2026-12-08). Read what it would do with `journalctl -u
  zotero-citekey-aliases.service` or in
  `/var/lib/zotero-citekey-aliases/citekey-aliases.jsonl`. A commit without
  the job turns the timer off, and a failed timer setup only warns.

Upstream's `release.yml` and `docker.yml` are removed here (and disabled in
the fork's Actions settings) so the fork never tries to publish to PyPI or
GHCR.
