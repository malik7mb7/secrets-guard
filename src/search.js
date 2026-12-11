// Would a search of a whole folder show lines from a secret file?

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename as nameOf, dirname, join, relative } from "node:path";
import { basename, globToRegExp, isNetworkPath, isSecretName, makeRules } from "./paths.js";

/** Reaching this many entries means the folder cannot be checked, so the search is blocked. */
const MAX_ENTRIES = 50_000;

export const TOO_MANY = "too many files to check";

const SOURCE_EXTENSIONS = new Set("js jsx mjs cjs ts tsx py rs go java kt c h cpp hpp cs rb php swift html css scss vue svelte md".split(" "));

/** ripgrep matches a glob without a slash against the file name, otherwise against the path. */
export function globMatcher(glob) {
  const re = globToRegExp(glob.replace(/^\.?\//, ""));
  const matcher = glob.includes("/") ? (path) => re.test(path) : (path) => re.test(basename(path));
  // "*.rs" or "*.{ts,tsx}": a source file extension no secret file uses.
  const ext = glob.match(/(?:^|\/)\*\.(?:\{([a-z,]+)\}|([a-z]+))$/i);
  matcher.sourceOnly = Boolean(ext) && (ext[1] ?? ext[2]).split(",").every((e) => SOURCE_EXTENSIONS.has(e));
  return matcher;
}

function linksToSecret(path, rules) {
  try {
    return isSecretName(realpathSync.native(path), rules);
  } catch {
    return false;
  }
}

// A repository's own config can name programs that git starts (core.fsmonitor, hooks).
// These listings need neither, so both are turned off for every call.
export const GIT_SAFE_CONFIG = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`];

/** Run git quietly. Returns its output, or null when git failed, found nothing or is missing. */
function git(args, cwd) {
  try {
    return execFileSync("git", [...GIT_SAFE_CONFIG, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

/**
 * The files under `root` that git does not ignore, or null when that cannot be
 * used: no repository, or an ignored folder named directly, which is read all the same.
 */
function unignoredFiles(root) {
  if (git(["check-ignore", "--", nameOf(root)], dirname(root)) !== null) return null;
  const out = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root);
  if (out === null) return null;
  const files = out.split("\0").filter(Boolean);
  // A nested repository or submodule shows as one entry; leave those to the folder walk.
  if (files.some((f) => f.endsWith("/")) || existsSync(join(root, ".gitmodules"))) return null;
  // A submodule deeper down is listed as a plain name; its mode gives it away.
  const staged = git(["ls-files", "-z", "-s"], root);
  if (staged === null || /(^|\0)160000 /.test(staged)) return null;
  return files;
}

/**
 * The first secret file a search of `root` would read, as a relative path.
 *
 * include / exclude are glob matchers on the relative path. As in ripgrep, an
 * include glob overrides both the hidden-file rule and .gitignore.
 *
 * @returns {string|null} the path, TOO_MANY, or null when the search is safe
 */
export function secretInSearch(root, { rules = makeRules(), maxDepth = 32, include = [], exclude = [], hidden = true, respectIgnore = false } = {}) {
  if (isNetworkPath(root)) return null;
  try {
    if (!statSync(root).isDirectory()) return isSecretName(root, rules) ? nameOf(root) : null;
  } catch {
    return null;
  }
  if (include.length && include.every((m) => m.sourceOnly)) return null;
  // A leading dot, an exclude or an include glob settles which secret names count.
  const counts = (path) => {
    if (exclude.some((m) => m(path))) return false;
    if (include.length) return include.some((m) => m(path));
    return hidden || !path.split("/").some((part) => part.startsWith("."));
  };
  // With .gitignore in force, ask git for the files: ignored folders can be huge.
  const listed = respectIgnore && !include.length ? unignoredFiles(root) : null;
  // A tracked file may have been deleted, so check that it is still there.
  if (listed) return listed.find((path) => isSecretName(join(root, path), rules) && counts(path) && existsSync(join(root, path))) ?? null;
  const found = [];
  const queue = [[root, 0]];
  let seen = 0;
  while (queue.length) {
    const [current, depth] = queue.shift();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return TOO_MANY;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        // A folder the search leaves out does not count towards the limit.
        const skipped = exclude.some((m) => m(`${relative(root, full).replace(/\\/g, "/")}/\u0001`));
        if (!skipped && depth < maxDepth && entry.name !== ".git" && entry.name !== "node_modules") queue.push([full, depth + 1]);
        continue;
      }
      // A link such as "notes.txt -> ../.env" is read through when the search follows links.
      if (!isSecretName(full, rules) && !(entry.isSymbolicLink() && linksToSecret(full, rules))) continue;
      const path = relative(root, full).replace(/\\/g, "/");
      if (counts(path)) found.push(path);
    }
  }
  return found[0] ?? null;
}
