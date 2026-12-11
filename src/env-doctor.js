#!/usr/bin/env node
// env-doctor: compare .env with .env.example. It reports key names and line
// numbers, and never prints a value. Zero dependencies. Node.js 22+.

import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

/**
 * Parse the text of an env file. Values are never kept, only whether they are empty.
 * @returns {{ keys: Map<string, {line: number, empty: boolean, bare: boolean}>, invalid: number[], duplicates: string[] }}
 */
export function parseEnv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const keys = new Map();
  const invalid = [];
  const duplicates = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const number = i + 1;
    // A key block pasted without quotes: skip it whole, so no part of it is reported as a key.
    if (line.startsWith("-----BEGIN")) {
      invalid.push(number);
      while (i + 1 < lines.length && !lines[i].includes("-----END")) i++;
      continue;
    }
    const m = line.match(/^(?:export\s+)?([^=\s]+)\s*=(.*)$/);
    // "abc123==" is the tail of base64 text, not a setting.
    if (!m || !KEY.test(m[1]) || /^=+$/.test(m[2])) {
      invalid.push(number);
      continue;
    }
    const [, key, rest] = m;
    let value = rest.trim();
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      // A quoted value may run over several lines.
      let body = value.slice(1);
      let end = closingQuote(body, quote);
      while (end === -1 && i + 1 < lines.length) {
        body = lines[++i];
        end = closingQuote(body, quote);
      }
      if (end === -1) invalid.push(number);
      value = value.slice(1).startsWith(quote) ? "" : "quoted";
    } else {
      if (value.startsWith("-----BEGIN")) while (i + 1 < lines.length && !lines[i].includes("-----END")) i++;
      value = value.startsWith("#") ? "" : value;
    }
    if (keys.has(key)) duplicates.add(key);
    // "bare": nothing at all after "=", which is also how a line of base64 text ends.
    keys.set(key, { line: number, empty: value === "", bare: rest.trim() === "" });
  }
  return { keys, invalid, duplicates: [...duplicates] };
}

/** Position of the quote that ends a value, ignoring escaped ones. */
function closingQuote(text, quote) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && quote === '"') i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

// The start of well-known access tokens.
const TOKEN_PREFIX = /^(gh[pousr]_|github_pat_|sk_|sk-|rk_|pk_live|xox[abprs]-|glpat-|akia|asia|aiza|ya29\.)/i;
const ONE_CASE = /^([A-Z0-9_.-]+|[a-z0-9_.-]+)$/;

/**
 * A long bare line that is more likely encoded text than a name: no "_", or mixed
 * case, as base64url text ("Ab_9-xY...=") and most access tokens have.
 */
const encoded = (key, { bare }) => bare && key.length >= 24 && (!key.includes("_") || !ONE_CASE.test(key));

/**
 * Whether a name found only in the env file is safe to print. A value that spills
 * onto a second line can look like "name=", so such lines are given by number.
 */
const printable = (key, entry) => !entry.bare && !TOKEN_PREFIX.test(key) && key.length <= 64 && ONE_CASE.test(key);

/**
 * Whether a name from the example file is safe to print. The example file may be a real env
 * file given in the wrong role ("--example .env"), so a name that could be a token or a piece
 * of encoded text is given by line number. Example files have empty values ("KEY="), so an
 * empty value alone does not hide the name here.
 */
const examplePrintable = (key) => !TOKEN_PREFIX.test(key) && key.length <= 64 && ONE_CASE.test(key);

/** Compare two parsed files. Only key names and line numbers come out, from either file. */
export function compare(env, example) {
  const expected = [...example.keys].filter(([key, entry]) => !encoded(key, entry));
  const known = new Set(expected.filter(([key]) => examplePrintable(key)).map(([key]) => key));
  const hidden = [];
  const names = [];
  for (const [key, entry] of env.keys) {
    if (known.has(key) || printable(key, entry)) names.push(key);
    else hidden.push(entry.line);
  }
  const missing = [];
  // Names of the example file that are not printed: missing from the env file (a problem), or not.
  const missingExample = [];
  const exampleHidden = [];
  const isExpected = new Set(expected.map(([key]) => key));
  for (const [key, entry] of example.keys) {
    if (known.has(key)) {
      if (!env.keys.has(key)) missing.push(key);
    } else if (isExpected.has(key) && !env.keys.has(key)) missingExample.push(entry.line);
    else exampleHidden.push(entry.line);
  }
  return {
    missing,
    missingExampleLines: missingExample,
    empty: names.filter((k) => env.keys.get(k).empty),
    extra: names.filter((k) => !known.has(k)),
    duplicates: env.duplicates.filter((k) => names.includes(k)),
    hiddenLines: hidden,
    exampleHiddenLines: exampleHidden,
    invalidLines: env.invalid,
    exampleInvalidLines: example.invalid,
  };
}

const HELP = `Usage: env-doctor [options]

Compares an env file with its example file. Prints key names and line numbers,
never values.

Options:
  --env PATH        the file to check (default: .env)
  --example PATH    the file that lists the expected keys (default: .env.example)
  --dir PATH        folder that holds both files (default: this folder)
  --strict          also fail on extra, duplicate and unprinted names
  --json            print the report as JSON
  --help            show this help

Exit codes: 0 all good, 1 problems found, 2 the check could not run.`;

export function parseArgs(argv) {
  const opts = { env: ".env", example: ".env.example", dir: ".", strict: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i].split(/=(.*)/s);
    if (name === "--strict" || name === "--json") opts[name.slice(2)] = true;
    else if (name === "--help" || name === "-h") opts.help = true;
    else if (["--env", "--example", "--dir"].includes(name)) {
      const value = inline ?? argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
      opts[name.slice(2)] = value;
    } else throw new Error(`Unknown option: ${name.startsWith("-") ? name : "(unexpected argument)"}`);
  }
  return opts;
}

const LABELS = [
  ["missing", "Missing (in the example, not in the env file)"],
  ["empty", "Empty (present, with no value)"],
  ["extra", "Extra (not in the example)"],
  ["duplicates", "Defined more than once"],
  ["missingExampleLines", "Missing, with a name not printed in case it is part of a value (line numbers in the example file)"],
  ["hiddenLines", "Lines with an unexpected name, not printed in case it is part of a value (numbers)"],
  ["exampleHiddenLines", "Lines in the example file with a name not printed in case it is part of a value (numbers)"],
  ["invalidLines", "Lines that could not be read in the env file (numbers)"],
  ["exampleInvalidLines", "Lines that could not be read in the example file (numbers)"],
];

export function main(argv = process.argv.slice(2), out = console) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    out.error(`${error.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.help) {
    out.log(HELP);
    return 0;
  }
  const parsed = {};
  for (const name of ["env", "example"]) {
    try {
      parsed[name] = parseEnv(readFileSync(resolve(opts.dir, opts[name]), "utf8"));
    } catch (error) {
      const why = error.code === "ENOENT" ? "not found" : `could not be read (${error.code ?? "error"})`;
      out.error(`env-doctor: ${opts[name]} ${why}.`);
      return 2;
    }
  }
  const report = compare(parsed.env, parsed.example);
  const extras = ["extra", "duplicates", "hiddenLines", "exampleHiddenLines"];
  const failing = ["missing", "missingExampleLines", "empty", "invalidLines", "exampleInvalidLines", ...(opts.strict ? extras : [])];
  const ok = failing.every((name) => report[name].length === 0);
  if (opts.json) {
    out.log(JSON.stringify({ ok, ...report }, null, 2));
    return ok ? 0 : 1;
  }
  out.log(`Checked ${opts.env} against ${opts.example}`);
  for (const [name, label] of LABELS) {
    if (!report[name].length) continue;
    out.log(`\n${label}:`);
    for (const item of report[name]) out.log(`  ${item}`);
  }
  const notes = extras.some((name) => report[name].length);
  out.log(`\n${ok ? (notes ? "OK, with notes." : "OK: every expected key is set.") : "Problems found."}`);
  return ok ? 0 : 1;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main();
