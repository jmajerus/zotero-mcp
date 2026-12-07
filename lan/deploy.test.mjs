// node --test lan/deploy.test.mjs  (run by the LAN build)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ALSO_REQUIRED, aliasesTimerScript, capabilitiesProblem, citekeyOwner, installScript, missingTools, requiredTools, parseArgs, parseInstallOutput, remoteCommand } from "./deploy.mjs";

const SHA = "044d2678d87f4ab3d4296c94d50302dc7dd26da1";

test("arguments: build by default; --sha takes only a full commit and skips the build", () => {
  assert.deepEqual(parseArgs([]), { help: false, build: true, sha: null, check: false });
  assert.equal(parseArgs(["--check"]).check, true);
  assert.equal(parseArgs(["--no-build"]).build, false);
  assert.deepEqual(parseArgs(["--sha", SHA]), { help: false, build: false, sha: SHA, check: false });
  assert.throws(() => parseArgs(["--sha", "044d267"]), /40-character/);
  assert.throws(() => parseArgs(["--pr", "3"]), /Unknown argument/);
});

test("the install script installs the fork at the commit and is valid bash", () => {
  const script = installScript({ sha: SHA });
  assert.throws(() => installScript({ sha: "main; rm -rf /" }), /40-character/);
  assert.match(script, /git\+https:\/\/github\.com\/jmajerus\/zotero-mcp\.git@\$sha/);
  assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0);
});

test("the install source expands to the commit in bash", () => {
  // Run the script's variable lines and print the pip source.
  const lines = installScript({ sha: SHA }).split("\n").filter(l => /^(venv|sha|source)=/.test(l));
  const out = spawnSync("bash", ["-c", [...lines, 'printf %s "$source"'].join("\n")], { encoding: "utf8" }).stdout;
  assert.equal(out, `git+https://github.com/jmajerus/zotero-mcp.git@${SHA}`);
});

test("the remote command calls sudo once and decodes back to the script", () => {
  const script = installScript({ sha: SHA });
  const command = remoteCommand(script);
  assert.equal(command.match(/sudo/g).length, 1);
  assert.equal(Buffer.from(command.match(/printf %s '([^']+)'/)[1], "base64").toString("utf8"), script);
});

test("the install output names the previous and installed commits", () => {
  assert.deepEqual(parseInstallOutput(`previous=b767fe1eff8735b79b4a10240f838f2a8fbe5a0f\nDeploying\ninstalled=${SHA}\n`),
    { previous: "b767fe1eff8735b79b4a10240f838f2a8fbe5a0f", installed: SHA });
  assert.deepEqual(parseInstallOutput("previous=\n"), { previous: null, installed: null });
});

test("the health check reads the citekey's item key", () => {
  assert.equal(citekeyOwner("# Item\n**Item Key:** `6ZTKCEUQ`\n**Title:** The Future of Power"), "6ZTKCEUQ");
  assert.equal(citekeyOwner("No item found with citation key 'x'"), null);
  assert.equal(citekeyOwner("something else"), "unknown");
});

test("the health check wants web mode with credentials", () => {
  const web = "# Zotero write capabilities\n\n**Mode:** web — Web API — reads and writes both go through zotero.org.\n\n- Web API credentials: set";
  assert.equal(capabilitiesProblem(web), null);
  assert.match(capabilitiesProblem(web.replace("**Mode:** web", "**Mode:** hybrid")), /hybrid mode, not web/);
  assert.match(capabilitiesProblem(web.replace("credentials: set", "credentials: not set")), /no write credentials/);
  assert.match(capabilitiesProblem("no mode line"), /unknown mode/);
});

test("the deploy requires the skills' zotero-mcp tools and papers-mcp's", () => {
  const required = requiredTools({ "zotero-mcp": ["zotero_search_items", "zotero_add_item"], "corpus-mcp": ["search_corpus"] });
  assert.ok(required.includes("zotero_search_items") && required.includes("zotero_attach_file"));
  assert.ok(!required.includes("search_corpus"));
  assert.deepEqual(requiredTools(null), [...ALSO_REQUIRED].sort());
  assert.deepEqual(missingTools(["zotero_add_item", "zotero_attach_file"], ["zotero_add_item", "zotero_attach_file", "zotero_search_items"]), ["zotero_search_items"]);
});

/** Runs the timer lines with stub systemctl and python; returns what they wrote and called. */
function runAliasesTimer({ apply = false, hasJob = true, installed = false, failOn = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aliases-"));
  const bin = join(dir, "bin");
  spawnSync("mkdir", ["-p", bin, join(dir, "venv", "bin")]);
  const stub = (path, body) => { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755); };
  if (installed) writeFileSync(join(dir, "zotero-citekey-aliases.timer"), "[Timer]\n");
  stub(join(bin, "systemctl"), `echo "$*" >> '${dir}/calls'
${failOn ? `case "$*" in "${failOn}"*) exit 1 ;; esac` : ""}
case "$*" in
  "show -p User --value zotero-mcp.service") echo zotero ;;
  "show -p Group --value zotero-mcp.service") echo ;;
  "show -p Environment --value zotero-mcp.service") echo 'ZOTERO_LOCAL=false "X=a b"' ;;
  "show -p EnvironmentFiles --value zotero-mcp.service") printf '%s\\n' '/etc/zotero-mcp/env (ignore_errors=no)' '/etc/zotero-mcp/extra (ignore_errors=yes)' ;;
esac`);
  stub(join(dir, "venv", "bin", "python"), hasJob ? "exit 0" : "exit 1");
  const script = ["set -euo pipefail", `venv='${dir}/venv'`, ...aliasesTimerScript({ apply, unitDir: dir })].join("\n");
  const run = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const read = name => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  return { run, dir, service: read("zotero-citekey-aliases.service"), timer: read("zotero-citekey-aliases.timer"), calls: read("calls") };
}

test("the citekey-aliases timer runs the job as a dry run, with the service's user and environment", () => {
  const { run, dir, service, timer, calls } = runAliasesTimer();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^citekey-aliases=dry-run$/m);
  assert.match(service, /^User=zotero$/m);
  assert.doesNotMatch(service, /^Group=/m);
  assert.match(service, /^Environment=ZOTERO_LOCAL=false "X=a b"$/m);
  assert.match(service, /^EnvironmentFile=\/etc\/zotero-mcp\/env$/m);
  assert.match(service, /^EnvironmentFile=-\/etc\/zotero-mcp\/extra$/m);
  assert.match(service, /^ExecStart=.*\/venv\/bin\/python -m zotero_mcp\.citekey_aliases$/m);
  assert.equal(statSync(join(dir, "zotero-citekey-aliases.service")).mode & 0o777, 0o600);
  assert.match(timer, /^OnCalendar=hourly$/m);
  assert.match(calls, /^enable --now zotero-citekey-aliases\.timer$/m);
});

test("the citekey-aliases job writes only once CITEKEY_ALIASES_APPLY is set", () => {
  const { run, service } = runAliasesTimer({ apply: true });
  assert.match(run.stdout, /^citekey-aliases=apply$/m);
  assert.match(service, /citekey_aliases --apply$/m);
});

test("with no timer installed, a commit without the job has nothing to turn off", () => {
  const { run, calls } = runAliasesTimer({ hasJob: false });
  assert.match(run.stdout, /citekey-aliases=off/);
  assert.equal(calls, null);
});

test("a timer that won't stop is a warning, not off", () => {
  const { run } = runAliasesTimer({ hasJob: false, installed: true, failOn: "disable" });
  assert.equal(run.status, 0);
  assert.doesNotMatch(run.stdout, /citekey-aliases=off/);
  assert.match(run.stderr, /timer was not set up/);
});

for (const prop of ["User", "Group", "Environment", "EnvironmentFiles"]) {
  test(`an unreadable service ${prop} installs no job`, () => {
    const { run, service, calls } = runAliasesTimer({ failOn: `show -p ${prop} ` });
    assert.equal(run.status, 0);
    assert.equal(service, null);
    assert.doesNotMatch(calls, /enable/);
    assert.match(run.stderr, /timer was not set up/);
  });
}

test("a commit without the job turns an installed timer off", () => {
  const { run, service, calls } = runAliasesTimer({ hasJob: false, installed: true });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /citekey-aliases=off/);
  assert.equal(service, null);
  assert.match(calls, /^disable --now zotero-citekey-aliases\.timer$/m);
});

test("a failed timer setup is a warning, not a failed deploy", () => {
  const script = ["set -euo pipefail", "venv=/nonexistent", "systemctl() { return 1; }",
    ...aliasesTimerScript({ unitDir: "/nonexistent/dir" }).map(l => l.replace(/"\$venv\/bin\/python" -c '[^']*'/, "true")), "echo after"].join("\n");
  const run = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /after/);
  assert.match(run.stderr, /timer was not set up/);
});
