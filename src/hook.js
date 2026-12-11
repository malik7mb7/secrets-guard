#!/usr/bin/env node
// secrets-guard: a PreToolUse hook that stops an AI coding agent from reading
// secret files. Zero dependencies. Node.js 22+.
//
// Reads the tool call as JSON on stdin. Exit 0 lets the call continue, exit 2
// blocks it and sends the reason on stderr back to the agent.

import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCommand } from "./command.js";
import { basename, expandBraces, expandHome, findSecret, isAimed, makeRules } from "./paths.js";
import { globMatcher, secretInSearch, TOO_MANY } from "./search.js";

const PATH_FIELDS = /^(path|paths|file|files|file_path|file_paths|filepath|filename|filePath|notebook_path|uri|source|target|target_file|absolute_path)$/i;
// Tools, mostly from MCP servers, that type text into a shell.
const RUNS_COMMANDS = /process|terminal|shell|exec|command|run/i;

// ripgrep's --type names that cannot pick up a secret file.
const GREP_TYPES_WITHOUT_SECRETS = /^(js|ts|py|rust|go|java|c|cpp|cs|php|ruby|html|css|md|markdown|json|yaml|toml|xml|swift|kotlin|sql)$/;

/** Split "*.js,*.{ts,tsx} !x" into separate globs: commas inside braces stay. */
const splitGlobs = (glob) => (glob.match(/(?:\{[^}]*\}|[^\s,])+/g) ?? []).flatMap((g) => expandBraces(g));

function checkGrep(input, cwd, rules) {
  const options = { cwd, rules, dotfiles: true };
  const direct = input.path && findSecret(input.path, options);
  if (direct) return `would search inside a secret file: ${basename(direct)}`;
  const globs = typeof input.glob === "string" ? splitGlobs(input.glob) : [];
  for (const g of globs) {
    if (!g.startsWith("!") && isAimed(basename(g)) && findSecret(basename(g), options)) return `the glob targets secret files: ${basename(g)}`;
  }
  // Only content mode shows lines from the files that match.
  if (input.output_mode !== "content") return null;
  if (input.type && GREP_TYPES_WITHOUT_SECRETS.test(input.type)) return null;
  const hit = secretInSearch(resolve(cwd, expandHome(input.path || ".")), {
    rules,
    include: globs.filter((g) => !g.startsWith("!")).map(globMatcher),
    exclude: globs.filter((g) => g.startsWith("!")).map((g) => globMatcher(g.slice(1))),
    respectIgnore: true,
  });
  if (!hit) return null;
  if (hit === TOO_MANY) return `there are ${TOO_MANY} in this folder: search a smaller one`;
  return (
    `a content search of this folder would show lines from ${hit}. ` +
    'Add it to .gitignore, search a narrower folder, or pass a glob such as "src/**"'
  );
}

/**
 * Decide what to do with one tool call.
 * @param {{ tool_name?: string, tool_input?: object, cwd?: string }} event
 * @returns {string|null} why the call is blocked, or null to let it continue
 */
export function check(event, rules = makeRules()) {
  const tool = String(event?.tool_name ?? "");
  const input = event?.tool_input ?? {};
  const cwd = typeof event?.cwd === "string" && event.cwd ? event.cwd : process.cwd();
  const file = (value) => {
    if (typeof value !== "string") return null;
    let path = value;
    if (/^file:\/\//i.test(path)) {
      // A file:// URI: "%2Eenv" is ".env" to any tool that decodes it, and "/C:/x" is "C:/x".
      path = path.replace(/^file:\/\//i, "").replace(/^\/([A-Za-z]:[\\/])/, "$1");
      try {
        path = decodeURIComponent(path);
      } catch {
        /* a lone "%": keep the text as it is */
      }
    }
    const hit = findSecret(path, { cwd, rules });
    return hit ? `${tool} would read a secret file: ${basename(hit)}` : null;
  };

  const shellTool = /^(Bash|PowerShell|Monitor|Shell)$/i.test(tool);
  const typed = !shellTool && RUNS_COMMANDS.test(tool) ? [input.input, input.cmd] : [];
  for (const line of [input.command, ...typed]) {
    const command = Array.isArray(line) ? line.join(" ") : line;
    if (typeof command !== "string") continue;
    const dialect = /powershell|pwsh/i.test(tool) ? "powershell" : "bash";
    const reason = checkCommand(command, { dialect, cwd, rules });
    if (reason) return `this command ${reason}`;
  }
  // MCP tools may pair a "command" with a path, so those still get the path check.
  if (shellTool) return null;
  // An MCP content search over a folder.
  if (tool.startsWith("mcp__") && /content/i.test(String(input.searchType ?? "")) && typeof input.path === "string") {
    const hit = secretInSearch(resolve(cwd, expandHome(input.path)), { rules });
    if (hit) return `${tool} would search a folder that holds a secret file: ${basename(hit)}`;
  }
  if (tool === "Grep") {
    const reason = checkGrep(input, cwd, rules);
    return reason && `Grep: ${reason}`;
  }
  // These tools write a file or list names; they do not show contents.
  if (tool === "Write" || tool === "Glob") return null;
  // Read, Edit, MCP file tools, and the readers of other agents.
  for (const [key, value] of Object.entries(input)) {
    if (!PATH_FIELDS.test(key)) continue;
    for (const item of [value].flat()) {
      const reason = file(item?.path ?? item);
      if (reason) return reason;
    }
  }
  return null;
}

export function parseOptions(argv) {
  const lists = { allow: [], deny: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--(allow|deny)(?:=(.*))?$/);
    if (!m) throw new Error(`unknown option ${argv[i]}`);
    const value = m[2] ?? argv[++i];
    if (!value) throw new Error(`--${m[1]} needs a file name or pattern`);
    lists[m[1]].push(value);
  }
  return makeRules(lists);
}

/** The block to paste into a Claude Code settings.json, pointing at this copy of the hook. */
export function settingsSnippet(argv = []) {
  const script = fileURLToPath(import.meta.url).replace(/\\/g, "/");
  return {
    // A second layer: unlike hooks, these rules also cover files you mention with "@".
    permissions: { deny: ["Read(**/.env)", "Read(**/.env.local)", "Read(**/.env.production)"] },
    hooks: {
      PreToolUse: [
        {
          matcher: "Read|Edit|Grep|Bash|PowerShell|Monitor|ReadMcpResourceTool|mcp__.*",
          // "args" runs node directly, so the exit code reaches Claude Code on every system.
          hooks: [{ type: "command", command: "node", args: [script, ...argv], timeout: 30, onFailure: "block" }],
        },
      ],
    },
  };
}

const MESSAGE = (reason) =>
  `secrets-guard blocked this: ${reason}\n` +
  "Do not try another way to read it. If you need to know which settings exist, run env-doctor " +
  "(it prints key names, never values) or read the .env.example file. " +
  "If a value is really needed, ask the user.\n";

/** Run the hook on a JSON string. Anything unexpected blocks the call. */
export function run(json, argv = []) {
  try {
    const rules = parseOptions(argv);
    const event = JSON.parse(json);
    if (!event || typeof event !== "object" || typeof event.tool_name !== "string") throw new Error("no tool_name in the input");
    const reason = check(event, rules);
    return reason ? { code: 2, message: MESSAGE(reason) } : { code: 0, message: "" };
  } catch (error) {
    return { code: 2, message: `secrets-guard could not check this call, so it blocked it: ${error.message}\n` };
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain() && process.argv[2] === "--print-config") {
  const argv = process.argv.slice(3);
  parseOptions(argv);
  process.stdout.write(`${JSON.stringify(settingsSnippet(argv), null, 2)}\n`);
} else if (isMain()) {
  let result;
  try {
    result = run(readFileSync(0, "utf8"), process.argv.slice(2));
  } catch (error) {
    result = { code: 2, message: `secrets-guard could not read the tool call: ${error.message}\n` };
  }
  if (result.message) process.stderr.write(result.message);
  process.exitCode = result.code;
}
