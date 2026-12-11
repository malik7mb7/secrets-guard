import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseEnv, compare, main } from "../src/env-doctor.js";
import { makeProject, FAKE } from "./fixture.js";

const CLI = fileURLToPath(new URL("../src/env-doctor.js", import.meta.url));

const ENV = [
  "# comment",
  `export API_KEY=${FAKE}`,
  "EMPTY=",
  'QUOTED_EMPTY=""',
  "ONLY_COMMENT= # nothing here",
  `MULTI="line one ${FAKE}`,
  "inner_key=not-a-key",
  'last line"',
  `EXTRA='${FAKE}'`,
  "TWICE=1",
  "TWICE=2",
  "-----BEGIN PRIVATE KEY-----",
  "RkFLRUZBS0VGQUtF=",
  "-----END PRIVATE KEY-----",
  `PEM=-----BEGIN ${FAKE}`,
  "U0VDUkVU==",
  "-----END-----",
  `${FAKE} pasted alone`,
  "QUJDREVG==",
  `{"private_key": "${FAKE}"}`,
].join("\r\n");

const EXAMPLE = "API_KEY=\nEMPTY=\nQUOTED_EMPTY=\nMULTI=\nPEM=\nTWICE=\nMISSING=\n";

const project = makeProject({ ".env": ENV, ".env.example": EXAMPLE, "good/.env": `A=${FAKE}\n`, "good/.env.example": "A=\n" });
after(project.remove);

const capture = (argv) => {
  let text = "";
  const write = (line) => (text += `${line}\n`);
  const code = main(argv, { log: write, error: write });
  return { code, text };
};

test("parses keys, quoted and multi-line values, and skips pasted key blocks", () => {
  const parsed = parseEnv(ENV);
  assert.deepEqual([...parsed.keys.keys()], ["API_KEY", "EMPTY", "QUOTED_EMPTY", "ONLY_COMMENT", "MULTI", "EXTRA", "TWICE", "PEM"]);
  assert.deepEqual(parsed.invalid, [12, 18, 19, 20]);
  assert.deepEqual(parsed.duplicates, ["TWICE"]);
});

test("a quote that never closes is reported by line number", () => {
  const parsed = parseEnv(`A="${FAKE}\nB=${FAKE}\n`);
  assert.deepEqual(parsed.invalid, [1]);
  assert.deepEqual([...parsed.keys.keys()], ["A"]);
});

test("a value that spills onto a second line is never printed", () => {
  const cases = [
    "KEY=MIIEfakefirstline\nRkFLRXRhaWw=",
    "KEY=FAKEpart1\\\nFAKEpart2tail=",
    "KEY=x\nzmfrzxnly3jldhrhawxmywtldgfpbaaa=",
    "FAKEghp_AbCd1234AbCd1234AbCd1234=",
    "KEY='it's\nFAKEwrapped=\n'",
    "KEY=\n  FAKEuser: FAKEpass",
    "KEY=x\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo1=",
    "KEY=x\nsk_FakeToken_AbC=tail",
    "KEY=x\nghp_fakeqepy123=tail",
  ];
  const leaks = /RkFLRXRhaWw|FAKEpart|zmfrz|FAKEghp|FAKEwrapped|FAKEuser|FAKEpass|QUJDREVG|FakeToken|fakeqepy/i;
  for (const content of cases) {
    const p = makeProject({ ".env": `${content}\n`, ".env.example": "KEY=\n" });
    try {
      for (const extra of [[], ["--json"]]) {
        assert.doesNotMatch(capture(["--dir", p.dir, ...extra]).text, leaks, content);
        // The same text as the example file must stay unprinted too, as far as it is not a key line.
      }
    } finally {
      p.remove();
    }
  }
});

test("a broken example file is a problem, not a pass", () => {
  const p = makeProject({ ".env": "A=1\n", ".env.example": "not a setting\n" });
  try {
    assert.equal(capture(["--dir", p.dir]).code, 1);
  } finally {
    p.remove();
  }
});

test("compare lists missing, empty and extra keys", () => {
  const report = compare(parseEnv(ENV), parseEnv(EXAMPLE));
  assert.deepEqual(report.missing, ["MISSING"]);
  assert.deepEqual(report.empty, ["EMPTY", "QUOTED_EMPTY", "ONLY_COMMENT"]);
  assert.deepEqual(report.extra, ["ONLY_COMMENT", "EXTRA"]);
  assert.deepEqual(report.hiddenLines, []);
});

test("no output ever holds a value or part of one", () => {
  for (const extra of [[], ["--json"], ["--strict"]]) {
    const { code, text } = capture(["--dir", project.dir, ...extra]);
    assert.equal(code, 1);
    for (const secret of [FAKE, "inner_key", "not-a-key", "RkFLRUZBS0VGQUtF", "U0VDUkVU", "QUJDREVG", "line one"]) {
      assert.ok(!text.includes(secret), `${secret} leaked with ${extra}:\n${text}`);
    }
  }
});

test("a mistyped command line does not echo what was typed", () => {
  const { code, text } = capture([`${FAKE}`]);
  assert.equal(code, 2);
  assert.ok(!text.includes(FAKE));
});

test("exit codes", () => {
  assert.equal(capture(["--dir", `${project.dir}/good`]).code, 0);
  assert.equal(capture(["--dir", `${project.dir}/nowhere`]).code, 2);
  assert.equal(capture(["--help"]).code, 0);
  assert.equal(capture(["--env"]).code, 2);
});

test("--strict fails on extra keys", () => {
  const strict = makeProject({ ".env": "A=1\nB=1\n", ".env.example": "A=\n" });
  try {
    assert.equal(capture(["--dir", strict.dir]).code, 0);
    assert.equal(capture(["--dir", strict.dir, "--strict"]).code, 1);
  } finally {
    strict.remove();
  }
});

test("runs as a program", () => {
  const result = spawnSync(process.execPath, [CLI, "--dir", project.dir], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /MISSING/);
  assert.ok(!(result.stdout + result.stderr).includes(FAKE));
});

test("a line of base64url text in the example file is not printed as a missing key", () => {
  // Made-up text shaped like the tail of a base64url value that spilled onto its own line.
  const tail = "Rk_FLRS1ub3QtYS1yZWFsLXNlY3JldA-x=";
  const example = parseEnv(`API_KEY=\n${tail}\nNEXT_PUBLIC_SUPABASE_ANON_KEY=\nshort_mixed_Key=\n`);
  const report = compare(parseEnv(""), example);
  assert.deepEqual(report.missing, ["API_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]);
  // A mixed-case name could be a token written on its own line: given by line number.
  assert.deepEqual(report.missingExampleLines, [4]);
  assert.ok(!JSON.stringify(report).includes(tail));
});
