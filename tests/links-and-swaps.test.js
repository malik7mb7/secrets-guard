// Links made with PowerShell, env-doctor with the two files swapped, file:// paths with
// percent escapes, and GIT_SSH_COMMAND (release 0.1.0 checks).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { check } from "../src/hook.js";
import { compare, main, parseEnv } from "../src/env-doctor.js";
import { makeProject, FAKE } from "./fixture.js";

const project = makeProject();
after(project.remove);
const { dir } = project;

const call = (tool_name, tool_input) => check({ tool_name, tool_input, cwd: dir });
const bash = (command) => call("Bash", { command });
const ps = (command) => call("PowerShell", { command });

// ---------- SG-02: links under a harmless name ----------

const blockedLinksPowerShell = [
  "New-Item -ItemType HardLink -Path notes2.txt -Target .env",
  "New-Item -ItemType SymbolicLink -Path notes2.txt -Target .env",
  "New-Item -ItemType Junction -Path keys -Target certs/server.key",
  "New-Item -ItemType HardLink -Path notes2.txt -Value .env",
  "New-Item notes2.txt -ItemType:HardLink -Value:.env",
  "New-Item -Path notes2.txt -ItemType hardlink -Target config\\prod.env",
  "ni notes2.txt -Type SymbolicLink -Target .env",
  "ni -it hardlink -p notes2.txt -va .env.local",
  "New-Item -ItemType SymbolicLink -Name notes2.txt -Target \"$PWD\\.env\"",
  "mklink notes2.txt .env",
  "cmd /c mklink notes2.txt .env",
  "cmd /c mklink /H notes2.txt .env",
  "cmd.exe /c \"mklink /J keys certs\\server.key\"",
  "[IO.File]::CreateSymbolicLink('notes2.txt', '.env')",
  "[System.IO.File]::CreateHardLink(\"notes2.txt\", \".env\")",
  "fsutil hardlink create notes2.txt .env",
  "pwsh -Command 'New-Item -ItemType HardLink -Path n.txt -Target .env'",
];

const blockedLinksBash = [
  "pwsh -c 'New-Item -ItemType HardLink -Path n.txt -Target .env'",
  "cmd /c mklink /H notes2.txt .env",
  "ln .env notes2.txt",
];

const allowedLinksPowerShell = [
  "New-Item -ItemType SymbolicLink -Path link.txt -Target README.md",
  "New-Item -ItemType SymbolicLink -Path .env -Target shared.txt",
  "New-Item -ItemType File -Path .env",
  "New-Item .env -ItemType File",
];

test("PowerShell links to a secret file are blocked like ln", () => {
  assert.deepEqual(blockedLinksPowerShell.filter((c) => !ps(c)), []);
  assert.deepEqual(blockedLinksBash.filter((c) => !bash(c)), []);
});

test("links that only give a secret name to a new link, and plain files, are allowed", () => {
  assert.deepEqual(allowedLinksPowerShell.map((c) => [c, ps(c)]).filter(([, r]) => r), []);
});

// ---------- SG-01: env-doctor with the files swapped ----------

const REAL_ENV = `PRIVATE=MIIabc${FAKE}\nZm9vYmFy=\nghp_abcDEF=\nsk-live-FAKE=\nA=1\nNextAuthSecret=${FAKE}\n`;
const REAL_EXAMPLE = "A=\nPRIVATE=\n";

test("env-doctor prints no token-shaped or encoded name from the example file", () => {
  const report = compare(parseEnv(REAL_EXAMPLE), parseEnv(REAL_ENV));
  const text = JSON.stringify(report);
  for (const leak of ["Zm9vYmFy", "ghp_abcDEF", "sk-live-FAKE", "NextAuthSecret", FAKE, "MIIabc"]) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  // They are reported by line number in the example file.
  assert.deepEqual(report.missingExampleLines, [2, 3, 4, 6]);
  assert.deepEqual(report.exampleHiddenLines, []);
  // The same names present in the env file are notes, still by line number.
  const both = compare(parseEnv(REAL_ENV), parseEnv(REAL_ENV));
  assert.ok(!JSON.stringify(both).includes("ghp_abcDEF"));
  assert.deepEqual(both.exampleHiddenLines, [2, 3, 4, 6]);
});

test("env-doctor --example .env --env .env.example prints no part of .env", () => {
  const p = makeProject({ ".env": REAL_ENV, ".env.example": REAL_EXAMPLE });
  try {
    for (const extra of [[], ["--json"], ["--strict"]]) {
      let text = "";
      const write = (line) => (text += `${line}\n`);
      main(["--dir", p.dir, "--example", ".env", "--env", ".env.example", ...extra], { log: write, error: write });
      for (const leak of ["Zm9vYmFy", "ghp_abcDEF", "sk-live-FAKE", "NextAuthSecret", FAKE, "MIIabc"]) assert.ok(!text.includes(leak), `${leak} in ${text}`);
    }
  } finally {
    p.remove();
  }
});

test("env-doctor names that look normal are still printed from the example file", () => {
  const report = compare(parseEnv("A=1\n"), parseEnv("A=\nDATABASE_URL=\nREDIS_HOST=\n"));
  assert.deepEqual(report.missing, ["DATABASE_URL", "REDIS_HOST"]);
  assert.deepEqual(report.exampleHiddenLines, []);
});

test("the hook blocks env-doctor when the example file is a secret file", () => {
  for (const c of ["env-doctor --example .env --env .env.example", "env-doctor --example=.env", "env-doctor --example config/prod.env", "npx env-doctor --example .env.local"]) {
    assert.ok(bash(c), c);
  }
  for (const c of ["env-doctor", "env-doctor --env .env --example .env.example", "env-doctor --env .env.local --example .env.example"]) {
    assert.equal(bash(c), null, c);
  }
});

// ---------- SG-06: percent escapes in file:// paths ----------

test("file:// paths are percent-decoded before the check", () => {
  const slash = dir.replace(/\\/g, "/");
  const lead = slash.startsWith("/") ? "" : "/";
  for (const uri of [`file://${lead}${slash}/%2Eenv`, `file://${lead}${slash}/.%65nv`, `file://${lead}${slash}/config/prod%2Eenv`]) {
    assert.ok(call("ReadMcpResourceTool", { server: "fs", uri }), uri);
    assert.ok(call("Read", { file_path: uri }), uri);
  }
  assert.equal(call("Read", { file_path: `file://${lead}${slash}/README%2Emd` }), null);
  assert.ok(call("Read", { file_path: join(dir, ".env") }));
});

// ---------- SG-07: GIT_SSH_COMMAND is a command ----------

test("the value of GIT_SSH_COMMAND is checked as a command", () => {
  assert.ok(bash("GIT_SSH_COMMAND='cat .env #' git fetch"));
  assert.ok(bash("export GIT_SSH_COMMAND='cat .env'; git pull"));
  assert.ok(ps("$env:GIT_SSH_COMMAND = 'cat .env'; git fetch"));
  assert.equal(bash("GIT_SSH_COMMAND=\"ssh -i ~/.ssh/deploy.pem\" git pull"), null);
  assert.equal(bash("GIT_SSH_COMMAND='ssh -o IdentitiesOnly=yes -i certs/server.key' git fetch"), null);
});

// ---------- SG-08: the project's git config cannot start a program ----------

test("folder searches run git with core.fsmonitor and hooks turned off", async () => {
  const { execFileSync } = await import("node:child_process");
  const { existsSync, writeFileSync, rmSync } = await import("node:fs");
  const cleanupFiles = [];
  const p = makeProject({ "src/app.js": "x\n", ".gitignore": ".env\n", ".env": `A=${FAKE}\n` });
  try {
    const gitIn = (...args) => execFileSync("git", args, { cwd: p.dir, stdio: "ignore" });
    gitIn("init", "-q");
    gitIn("add", "src/app.js", ".gitignore");
    gitIn("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "t");
    // A program that leaves a mark when git starts it.
    const mark = join(p.dir, "MARK");
    const script = join(p.dir, "..", `${p.dir.split(/[\\/]/).pop()}-mark.cjs`);
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(mark)}, "1");\n`);
    cleanupFiles.push(script);
    gitIn("config", "core.fsmonitor", `node "${script.replace(/\\/g, "/")}"`);
    check({ tool_name: "Bash", tool_input: { command: "rg API_KEY" }, cwd: p.dir });
    check({ tool_name: "Grep", tool_input: { pattern: "API_KEY", path: p.dir }, cwd: p.dir });
    assert.equal(existsSync(mark), false);
  } finally {
    p.remove();
    for (const f of cleanupFiles) rmSync(f, { force: true });
  }
});
