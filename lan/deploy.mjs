#!/usr/bin/env node
// Deploys the LAN Zotero MCP server (zotero-mcp.localdomain): runs the LAN
// build, installs the tested `lan` commit into the server's venv, restarts the
// service, health-checks it, and reinstalls the previous commit if the check
// fails. Node 22, no dependencies. See README.md beside it.
//
//   node lan/deploy.mjs [--no-build] [--sha <commit>] [--check]
//
// Needs `gh` signed in, SSH to authoring@zotero-mcp.localdomain with its host
// key already known, and AUTHORING_DEPLOY_PASSWORD (the shared authoring
// login, for SSH and sudo) in the environment or in lan/.env (gitignored).
// ZOTERO_MCP_AUTH_TOKEN, when the server requires one, goes on the health
// check's requests; ZOTERO_MCP_URL overrides the server's address.
// Moved here from concept-clusters (tools/zotero-deploy.mjs), 2026-12-06.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FORK = "jmajerus/zotero-mcp";
export const LAN_BRANCH = "lan";
export const LAN_WORKFLOW = "lan.yml";
export const LAN_STATUS = "lan/tests";
export const HOST = "authoring@zotero-mcp.localdomain";
export const VENV = "/opt/zotero-mcp/venv";
export const SERVICE = "zotero-mcp.service";
export const MCP_URL = "http://zotero-mcp.localdomain:8000/mcp";
// A citekey the server must find in web mode (the check upstream #740 fixed),
// and the item that holds it.
export const HEALTH_CITEKEY = { citekey: "nye2011future", itemKey: "6ZTKCEUQ" };
// The tools the suite's skills call, by service (authoring-skills, which authoring-ops-mcp also checks hourly).
export const SKILLS_TOOLS_URL = "https://raw.githubusercontent.com/jmajerus/authoring-skills/main/tools-used.json";
// Tools papers-mcp's filings call (its file_paper and the open-access attach), and the health check's own.
export const ALSO_REQUIRED = ["zotero_add_item", "zotero_attach_file", "zotero_search_by_citation_key", "zotero_write_capabilities"];
// The citekey-aliases job (feat/citekey-aliases): an hourly timer on the server that adds the old citekeys
// holdings-mcp reports to each item's Extra tex.ids. It runs as a dry run, logging what it would add, until
// this is true. The owner turns it on after reading a dry run's log (journalctl -u zotero-citekey-aliases.service).
export const CITEKEY_ALIASES_APPLY = false;
export const ALIASES_UNIT = "zotero-citekey-aliases";

const here = dirname(fileURLToPath(import.meta.url));

export const USAGE = `Usage: node lan/deploy.mjs [--no-build] [--sha <commit>] [--check]

Runs the fork's LAN build, installs the tested lan commit on the Zotero MCP
server, restarts it, and health-checks it, reinstalling the previous commit
if the check fails.

  --no-build      deploy the current lan commit without rebuilding it first
  --sha <commit>  deploy this commit instead (it must carry a ${LAN_STATUS} success)
  --check         only health-check the running server; change nothing`;

export function parseArgs(argv) {
  const args = { help: false, build: true, sha: null, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--no-build") args.build = false;
    else if (arg === "--check") args.check = true;
    else if (arg === "--sha") {
      args.sha = assertCommit(argv[++i] || "");
      args.build = false;
    } else throw new Error(`Unknown argument ${arg}.\n\n${USAGE}`);
  }
  return args;
}

function assertCommit(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Expected a full 40-character commit, got "${sha}".`);
  return sha;
}

/**
 * The install, run as root on the server. Prints previous=<commit> before
 * installing and installed=<commit> once the service is active again.
 */
export function installScript({ sha, fork = FORK, venv = VENV, service = SERVICE, aliasesApply = CITEKEY_ALIASES_APPLY }) {
  assertCommit(sha);
  return [
    "set -euo pipefail",
    `venv='${venv}'`,
    `sha='${sha}'`,
    `source="git+https://github.com/${fork}.git@$sha"`,
    // pip records the installed commit for a git install.
    "current() { \"$venv/bin/python\" -c 'import json, importlib.metadata as m; "
      + "d = m.distribution(\"zotero-mcp-server\").read_text(\"direct_url.json\"); "
      + "print(json.loads(d).get(\"vcs_info\", {}).get(\"commit_id\", \"\") if d else \"\")'; }",
    "echo \"previous=$(current)\"",
    "if [ \"$(current)\" != \"$sha\" ]; then",
    // Reinstall the package from the commit, then add any dependency the new
    // commit needs without reinstalling the ones already present.
    "  \"$venv/bin/pip\" install -q --force-reinstall --no-deps \"$source\"",
    "  \"$venv/bin/pip\" install -q \"$source\"",
    "fi",
    "[ \"$(current)\" = \"$sha\" ] || { echo \"The venv does not report $sha after installing.\" >&2; exit 1; }",
    `systemctl restart '${service}'`,
    `for _ in $(seq 1 30); do systemctl is-active -q '${service}' && break; sleep 1; done`,
    `systemctl is-active -q '${service}' || { echo "${service} did not become active." >&2; exit 1; }`,
    ...aliasesTimerScript({ venv, service, apply: aliasesApply }),
    "echo \"installed=$sha\""
  ].join("\n");
}

/**
 * Lines that install, or disable, the citekey-aliases job's timer. The job runs with the service's user and
 * environment (its ZOTERO_API_KEY), read from systemd, so nothing is duplicated here. The timer is enabled
 * only when the installed commit has the job, so a rollback to an older commit turns it off. A failure here
 * is a warning: it must not fail, or roll back, the server's own deploy. Called left of ||, the function runs
 * without set -e, so each step that matters returns on failure itself.
 */
export function aliasesTimerScript({ venv = VENV, service = SERVICE, apply = CITEKEY_ALIASES_APPLY, unitDir = "/etc/systemd/system" } = {}) {
  const unit = `${unitDir}/${ALIASES_UNIT}`;
  return [
    "aliases_timer() {",
    `  if ! "$venv/bin/python" -c 'import zotero_mcp.citekey_aliases' 2>/dev/null; then`,
    // Only a timer that was installed; one that won't stop must reach the warning, not read as off.
    `    if [ -e '${unit}.timer' ]; then systemctl disable --now '${ALIASES_UNIT}.timer' || return 1; fi`,
    "    echo \"citekey-aliases=off (not in this commit)\"; return 0",
    "  fi",
    // An unreadable property returns: a unit without the service's credentials must not be installed.
    `  local user group env envfiles`,
    `  user=$(systemctl show -p User --value '${service}') || return 1`,
    `  group=$(systemctl show -p Group --value '${service}') || return 1`,
    `  env=$(systemctl show -p Environment --value '${service}') || return 1`,
    // One "path (ignore_errors=yes|no)" per line; "-path" is systemd's "ignore if missing".
    `  envfiles=$(set -o pipefail; systemctl show -p EnvironmentFiles --value '${service}' | sed -E 's/^(.*) \\(ignore_errors=yes\\)$/-\\1/; s/ \\(ignore_errors=no\\)$//') || return 1`,
    // The unit may carry the service's inline Environment (its API key), so only root reads it.
    `  ( umask 077; {`,
    "    echo '[Unit]'",
    `    echo 'Description=Add the old citekeys holdings-mcp reports to Zotero Extra tex.ids'`,
    "    echo 'Wants=network-online.target'",
    "    echo 'After=network-online.target'",
    "    echo '[Service]'",
    "    echo 'Type=oneshot'",
    "    if [ -n \"$user\" ]; then echo \"User=$user\"; fi",
    "    if [ -n \"$group\" ]; then echo \"Group=$group\"; fi",
    "    if [ -n \"$env\" ]; then echo \"Environment=$env\"; fi",
    "    while IFS= read -r f; do if [ -n \"$f\" ]; then echo \"EnvironmentFile=$f\"; fi; done <<< \"$envfiles\"",
    `    echo 'StateDirectory=${ALIASES_UNIT}'`,
    `    echo "ExecStart=$venv/bin/python -m zotero_mcp.citekey_aliases${apply ? " --apply" : ""}"`,
    `  } > '${unit}.service' ) || return 1`,
    "  {",
    "    echo '[Unit]'",
    `    echo 'Description=Hourly citekey-aliases job'`,
    "    echo '[Timer]'",
    "    echo 'OnCalendar=hourly'",
    "    echo 'RandomizedDelaySec=300'",
    "    echo 'Persistent=true'",
    "    echo '[Install]'",
    "    echo 'WantedBy=timers.target'",
    `  } > '${unit}.timer' || return 1`,
    "  systemctl daemon-reload || return 1",
    `  systemctl enable --now '${ALIASES_UNIT}.timer' || return 1`,
    `  echo "citekey-aliases=${apply ? "apply" : "dry-run"}"`,
    "}",
    "aliases_timer || echo \"Warning: the citekey-aliases timer was not set up.\" >&2"
  ];
}

/** One sudo call, so its password (piped on stdin) is read once; the script goes base64-encoded as an argument. */
export function remoteCommand(script) {
  const encoded = Buffer.from(script, "utf8").toString("base64");
  return `sudo -S -p '' bash -c "$(printf %s '${encoded}' | base64 -d)"`;
}

export function parseInstallOutput(output) {
  const value = key => String(output).match(new RegExp(`^${key}=([0-9a-f]*)$`, "m"))?.[1] ?? null;
  return { previous: value("previous") || null, installed: value("installed") };
}

/** Why zotero_write_capabilities' answer isn't a web-mode server that can write, or null when it is. */
export function capabilitiesProblem(text) {
  const mode = text.match(/\*\*Mode:\*\*\s*([a-z]+)/i)?.[1]?.toLowerCase();
  if (mode !== "web") return `the server is in ${mode || "an unknown"} mode, not web`;
  if (!/credentials:\s*set/i.test(text)) return "the server reports no write credentials";
  return null;
}

/** The tools a deploy must still list: the skills' zotero-mcp tools and ALSO_REQUIRED. */
export function requiredTools(skillsToolsUsed) {
  const fromSkills = Array.isArray(skillsToolsUsed?.["zotero-mcp"]) ? skillsToolsUsed["zotero-mcp"] : [];
  return [...new Set([...fromSkills, ...ALSO_REQUIRED])].sort();
}

/** The required tools the server no longer lists. */
export function missingTools(listed, required) {
  const names = new Set(listed);
  return required.filter(t => !names.has(t));
}

/** The item key in zotero_search_by_citation_key's answer, or null when nothing has the citekey. */
export function citekeyOwner(text) {
  if (/^No item found with citation key/i.test(text.trim())) return null;
  return text.match(/\*\*Item Key:\*\*\s*`?([A-Z0-9]{8})`?/)?.[1] ?? "unknown";
}

// ---------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------

function gh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout.trim();
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runLanBuild() {
  // The workflow puts this id in the run's name, so the run found is the one dispatched here.
  const requestId = randomUUID();
  gh(["workflow", "run", LAN_WORKFLOW, "-R", FORK, "--ref", "main", "-f", `request_id=${requestId}`]);
  let runId = null;
  for (let attempt = 0; attempt < 40 && !runId; attempt++) {
    await sleep(3000);
    const runs = JSON.parse(gh(["run", "list", "-R", FORK, "--workflow", LAN_WORKFLOW, "--event", "workflow_dispatch", "--limit", "20", "--json", "databaseId,displayTitle"]));
    runId = runs.find(run => run.displayTitle.includes(requestId))?.databaseId ?? null;
  }
  if (!runId) throw new Error("The LAN build was dispatched but its run did not appear.");
  console.log(`LAN build: https://github.com/${FORK}/actions/runs/${runId}`);
  const watch = spawnSync("gh", ["run", "watch", String(runId), "-R", FORK, "--exit-status", "--interval", "15"], { stdio: ["ignore", "ignore", "inherit"] });
  if (watch.status !== 0) throw new Error("The LAN build failed; the server was not touched.");
}

function testedLanCommit(sha) {
  const commit = sha || gh(["api", `repos/${FORK}/branches/${LAN_BRANCH}`, "--jq", ".commit.sha"]);
  const state = gh(["api", `repos/${FORK}/commits/${commit}/statuses`, "--jq", `[.[] | select(.context == "${LAN_STATUS}")][0].state // ""`]);
  if (state !== "success") throw new Error(`${commit} has no ${LAN_STATUS} success (got "${state || "none"}"); refusing to deploy it.`);
  return commit;
}

function install(sha) {
  const command = remoteCommand(installScript({ sha }));
  return new Promise((resolve, reject) => {
    const ssh = spawn("ssh", ["-o", "StrictHostKeyChecking=yes", HOST, command], {
      env: {
        ...process.env,
        // This file answers SSH's password prompt when run as SSH_ASKPASS (see the bottom of the file).
        SSH_ASKPASS: fileURLToPath(import.meta.url),
        SSH_ASKPASS_REQUIRE: "force",
        ZOTERO_DEPLOY_ASKPASS: "1",
        DISPLAY: process.env.DISPLAY || "zotero-deploy"
      },
      stdio: ["pipe", "pipe", "inherit"]
    });
    let output = "";
    ssh.stdout.on("data", chunk => {
      output += chunk;
      process.stdout.write(chunk);
    });
    ssh.stdin.end(`${process.env.AUTHORING_DEPLOY_PASSWORD}\n`);
    ssh.on("error", reject);
    ssh.on("exit", code => (code === 0
      ? resolve(parseInstallOutput(output))
      : reject(Object.assign(new Error(`The install on the server exited with ${code}.`), { previous: parseInstallOutput(output).previous }))));
  });
}

/** Calls MCP tools over streamable HTTP: initialize, then each tools/call (or "tools/list": every tool's name), reading JSON or SSE answers. */
async function mcpCalls(url, calls) {
  // A server with ZOTERO_MCP_AUTH_TOKEN set wants it on every request (docs/configuration.md).
  const auth = process.env.ZOTERO_MCP_AUTH_TOKEN ? { authorization: `Bearer ${process.env.ZOTERO_MCP_AUTH_TOKEN}` } : {};
  let session = null;
  let protocol = null; // negotiated at initialize, sent on every request after it
  let id = 0;
  const post = async (body) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        ...auth, ...(session ? { "mcp-session-id": session } : {}), ...(protocol ? { "mcp-protocol-version": protocol } : {})
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000)
    });
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    if (!res.ok) throw new Error(`MCP answered ${res.status}: ${text.slice(0, 200)}`);
    if (!("id" in body)) return null;
    const messages = (res.headers.get("content-type") || "").includes("text/event-stream")
      ? text.split("\n").filter(l => l.startsWith("data:")).map(l => JSON.parse(l.slice(5)))
      : [JSON.parse(text)];
    const answer = messages.find(m => m.id === body.id);
    if (!answer) throw new Error("MCP sent no answer.");
    if (answer.error) throw new Error(`MCP error: ${answer.error.message}`);
    return answer.result;
  };
  const init = await post({ jsonrpc: "2.0", id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zotero-lan-deploy", version: "1" } } });
  protocol = init.protocolVersion || "2025-06-18";
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  try {
    const out = [];
    for (const [name, args] of calls) {
      if (name === "tools/list") {
        const listed = [];
        for (let cursor; ;) {
          const page = await post({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: cursor ? { cursor } : {} });
          listed.push(...(page.tools || []).map(t => t.name));
          if (!(cursor = page.nextCursor)) break;
        }
        out.push(listed);
        continue;
      }
      const result = await post({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
      const text = (result.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
      if (result.isError) throw new Error(`${name}: ${text}`);
      out.push(text);
    }
    return out;
  } finally {
    // Close the session even when a call failed, so retries don't leave sessions open on the server.
    if (session) {
      await fetch(url, { method: "DELETE", headers: { ...auth, "mcp-session-id": session, ...(protocol ? { "mcp-protocol-version": protocol } : {}) } }).catch(() => {});
    }
  }
}

/** The tools to require, from the skills' list on GitHub; ALSO_REQUIRED alone, with a warning, if it can't be read. */
async function toolsToRequire() {
  try {
    const res = await fetch(SKILLS_TOOLS_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return requiredTools(await res.json());
  } catch (error) {
    console.error(`Warning: couldn't read the skills' tool list (${error.message}); checking only ${ALSO_REQUIRED.join(", ")}.`);
    return requiredTools(null);
  }
}

// The server answers MCP, is in web mode with write credentials, finds a citekey, and still lists every tool
// the skills and papers-mcp call.
async function healthy({ attempts = 12 } = {}) {
  const required = await toolsToRequire();
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempts > 1) await sleep(5000);
    try {
      const [capabilities, found, listed] = await mcpCalls(process.env.ZOTERO_MCP_URL || MCP_URL, [
        ["zotero_write_capabilities", {}],
        ["zotero_search_by_citation_key", { citekey: HEALTH_CITEKEY.citekey }],
        ["tools/list", {}]
      ]);
      const missing = missingTools(listed, required);
      if (missing.length) throw new Error(`the server no longer lists ${missing.join(", ")}`);
      const problem = capabilitiesProblem(capabilities);
      if (problem) throw new Error(problem);
      const owner = citekeyOwner(found);
      if (owner !== HEALTH_CITEKEY.itemKey) throw new Error(`citekey ${HEALTH_CITEKEY.citekey} resolved to ${owner || "nothing"}`);
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  console.error(`Health check failed: ${lastError?.message}`);
  return false;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return console.log(USAGE);
  // lan/.env first, for every mode (--check needs ZOTERO_MCP_AUTH_TOKEN too); variables already set win.
  const envFile = join(here, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  if (args.check) {
    if (!(await healthy({ attempts: 1 }))) throw new Error("The server is unhealthy.");
    return console.log("Zotero MCP is healthy.");
  }
  if (!process.env.AUTHORING_DEPLOY_PASSWORD) throw new Error("AUTHORING_DEPLOY_PASSWORD is required, in the environment or lan/.env.");

  if (args.build) await runLanBuild();
  const sha = testedLanCommit(args.sha);
  console.log(`Deploying ${FORK}@${sha.slice(0, 12)} to ${HOST.split("@")[1]}.`);

  let previous = null;
  try {
    ({ previous } = await install(sha));
  } catch (error) {
    // A healthy server now proves nothing: the install may have stopped before the restart, leaving the old
    // code running. Put the previous commit back if the install got as far as reporting one, and fail.
    previous = error.previous;
    console.error(error.message);
    if (previous && previous !== sha) {
      console.error(`Reinstalling ${previous.slice(0, 12)}.`);
      await install(previous);
    }
    throw new Error(`${sha.slice(0, 12)} is not deployed: its install failed.${await healthy() ? " The server is healthy on the previous code." : " The server is unhealthy."}`);
  }
  if (await healthy()) {
    console.log(`Zotero MCP is healthy on ${sha.slice(0, 12)}${previous && previous !== sha ? ` (was ${previous.slice(0, 12)})` : ""}.`);
    return;
  }
  if (!previous || previous === sha) throw new Error("The server is unhealthy and there is no different previous commit to roll back to.");
  console.error(`Rolling back to ${previous.slice(0, 12)}.`);
  await install(previous);
  throw new Error(await healthy()
    ? `Rolled back to ${previous.slice(0, 12)}; it is healthy. ${sha.slice(0, 12)} is not deployed.`
    : `Rolled back to ${previous.slice(0, 12)}, but the server is still unhealthy.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.ZOTERO_DEPLOY_ASKPASS === "1") {
    // Run by ssh as SSH_ASKPASS: answer the password prompt.
    if (!process.env.AUTHORING_DEPLOY_PASSWORD) process.exit(1);
    process.stdout.write(`${process.env.AUTHORING_DEPLOY_PASSWORD}\n`);
  } else {
    main().catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
