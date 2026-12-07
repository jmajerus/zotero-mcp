// node --test lan/deploy.test.mjs  (run by the LAN build)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ALSO_REQUIRED, capabilitiesProblem, citekeyOwner, installScript, missingTools, requiredTools, parseArgs, parseInstallOutput, remoteCommand } from "./deploy.mjs";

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
