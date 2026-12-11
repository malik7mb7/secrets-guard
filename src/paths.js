// Which files count as secret, and how to recognise them from a path or a glob.
// Matching is by name, never by content: this module does not open any file.

import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// ".env.example", ".env-sample", "example.env": files meant to be committed and read.
const TEMPLATE_NAMES = /^\.env.*[._-](example|sample|template|dist)$|^(example|sample|template)\.env$/;
// Code that looks like a "*.env" file name but is not one.
const NOT_ENV_FILES = new Set(["process.env", "meta.env", "import.meta.env", "deno.env", "bun.env"]);

const SECRET_NAMES = new Set([
  ".env", ".envrc", ".netrc", "_netrc", ".git-credentials", ".pypirc",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ecdsa_sk", "id_ed25519_sk",
]);
// A public list of certificate authorities that many packages ship.
const PUBLIC_NAMES = new Set(["cacert.pem", "cacerts.pem", "ca-bundle.pem"]);
const SECRET_EXTENSIONS = /.\.(env|pem|key|p12|pfx|ppk|jks|keystore)$/;
// Names that only count as secret inside a given folder.
const SECRET_SUFFIXES = [".aws/credentials", ".docker/config.json", ".kube/config"];

/** Names used to decide whether a wildcard such as ".en*" or "*.pem" is aimed at a secret. */
const SAMPLE_NAMES = [
  ".env", ".env.local", ".env.production", ".envrc", "prod.env",
  "server.pem", "server.key", "cert.p12", "id_rsa", "id_ed25519", ".netrc", ".git-credentials",
];

const MAX_ENTRIES = 50_000;

/** Normalise a path the way the file system would see it: slashes, case, Windows tricks. */
export function normalize(path) {
  let p = String(path).replace(/\\/g, "/").toLowerCase();
  // NTFS alternate data stream (".env::$DATA") and trailing dots or spaces (".env. ").
  p = p.replace(/::\$data$/, "");
  p = p.replace(/\/+$/, "");
  return p
    .split("/")
    .map((part) => (/^\.{1,2}$/.test(part) ? part : part.replace(/(?<=[^ .])[ .]+$/, "")))
    .join("/");
}

export function basename(path) {
  const p = normalize(path);
  return p.slice(p.lastIndexOf("/") + 1);
}

/**
 * Compile a glob, ignoring case. `*` and `?` stay inside one path segment, `**` crosses segments.
 *
 * The result has a `test(text)` method like a RegExp. It runs the pattern as a set of
 * states, one pass over the text, so a pattern such as "*a*a*a*a*a*b" cannot make it
 * backtrack for minutes, which a RegExp would.
 */
export function globToRegExp(glob) {
  // Each step: "char", "one" (?), "class" ([...]), "star" (*), "any" (**), "dirs" (**/).
  const steps = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          steps.push({ kind: "dirs" });
        } else steps.push({ kind: "any" });
      } else steps.push({ kind: "star" });
    } else if (c === "?") steps.push({ kind: "one" });
    else if (c === "[" && glob.indexOf("]", i + 2) !== -1) {
      const end = glob.indexOf("]", i + 2);
      const body = glob.slice(i + 1, end).replace(/^[!^]/, "^").replace(/\\/g, "\\\\");
      let re;
      try {
        re = new RegExp(`^[${body}]$`, "i");
      } catch {
        re = /^(?!)/;
      }
      steps.push({ kind: "class", re });
      i = end;
    } else steps.push({ kind: "char", c: c.toLowerCase() });
  }
  // Repeated stars match the same text as one.
  const plan = steps.filter((s, k) => !(s.kind === "star" && steps[k - 1]?.kind === "star"));
  const n = plan.length;
  // Add every state reachable without reading a character.
  const close = (states) => {
    for (let k = 0; k < n; k++) if (states[k] && /^(star|any|dirs)$/.test(plan[k].kind)) states[k + 1] = 1;
    return states;
  };
  return {
    test(text) {
      let states = new Uint8Array(n + 1);
      states[0] = 1;
      states = close(states);
      for (const raw of String(text)) {
        const c = raw.toLowerCase();
        const next = new Uint8Array(n + 1);
        let any = false;
        for (let k = 0; k < n; k++) {
          if (!states[k]) continue;
          const s = plan[k];
          let stay = false;
          let advance = false;
          if (s.kind === "char") advance = c === s.c;
          else if (s.kind === "one") advance = c !== "/";
          else if (s.kind === "class") advance = s.re.test(raw);
          else if (s.kind === "star") stay = c !== "/";
          else if (s.kind === "any") stay = true;
          else {
            // "**/": any text that ends with "/", or nothing at all.
            stay = true;
            advance = c === "/";
          }
          if (stay) next[k] = 1;
          if (advance) next[k + 1] = 1;
          any ||= stay || advance;
        }
        if (!any) return false;
        states = close(next);
      }
      return states[n] === 1;
    },
  };
}

/** Expand "{a,b}" the way bash and ripgrep do. Bounded, so a hostile pattern cannot explode. */
export function expandBraces(word, limit = 64) {
  const queue = [word];
  const done = [];
  while (queue.length && done.length + queue.length <= limit) {
    const current = queue.shift();
    const m = current.match(/\{([^{}]*,[^{}]*)\}/);
    if (!m) {
      done.push(current);
      continue;
    }
    for (const option of m[1].split(",")) {
      queue.push(current.slice(0, m.index) + option + current.slice(m.index + m[0].length));
    }
  }
  return done.concat(queue);
}

export const hasWildcard = (word) => /[*?]|\[[^\]]+\]/.test(word);

/** False for "*", "**" or "*.*": a wildcard with no letters says nothing about its target. */
export const isAimed = (glob) => glob.replace(/\[[^\]]*\]|[*?.]/g, "") !== "";

/** Rules from the hook's --allow and --deny options. */
export function makeRules({ allow = [], deny = [] } = {}) {
  const compile = (patterns) =>
    patterns.map((p) => {
      const g = normalize(p);
      return { re: globToRegExp(g.includes("/") ? `**/${g.replace(/^\//, "")}` : g), whole: g.includes("/") };
    });
  return { allow: compile(allow), deny: compile(deny) };
}

const ruleHits = (list, path, name) => list.some((r) => r.re.test(r.whole ? path : name));

/** True when this path (a literal, not a wildcard) names a secret file. */
export function isSecretName(path, rules = makeRules()) {
  const p = normalize(path);
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (!name) return false;
  if (ruleHits(rules.allow, p, name)) return false;
  if (ruleHits(rules.deny, p, name)) return true;
  if (SECRET_SUFFIXES.some((s) => p === s || p.endsWith(`/${s}`))) return true;
  if (TEMPLATE_NAMES.test(name) || NOT_ENV_FILES.has(name) || PUBLIC_NAMES.has(name)) return false;
  if (SECRET_NAMES.has(name)) return true;
  // ".env.production", ".env-local", ".env~", but not a type declaration such as ".env.d.ts".
  if (/^\.env([._-]|~)/.test(name)) return !name.endsWith(".d.ts");
  return SECRET_EXTENSIONS.test(name);
}

/** Expand a leading "~" or home-folder variable so the disk checks can follow it. */
export function expandHome(path) {
  const full = String(path).replace(/^(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME|%USERPROFILE%)(?=$|[\\/])/i, () => homedir());
  const here = full.replace(/^(\$PWD|\$\{PWD\})(?=$|[\\/])/, ".");
  // Git Bash writes "C:\app" as "/c/app".
  return process.platform === "win32" ? here.replace(/^\/([a-z])(?=$|\/)/i, "$1:") : here;
}

/** "//server/share": looking it up could stall the hook for seconds. */
export const isNetworkPath = (path) => /^[\\/]{2}[^\\/]/.test(String(path));

/** The real file behind a path: follows symlinks and Windows short names. Null if it does not exist. */
function realName(path, cwd) {
  if (isNetworkPath(path)) return null;
  try {
    return realpathSync.native(resolve(cwd, expandHome(path)));
  } catch {
    return null;
  }
}

/** Files that a wildcard path matches on disk right now. */
export function expandOnDisk(pattern, cwd, { dotfiles = false } = {}) {
  if (isNetworkPath(pattern)) return [];
  const parts = expandHome(pattern).replace(/\\/g, "/").split("/");
  let current;
  if (/^[a-z]:$/i.test(parts[0])) current = [`${parts.shift()}/`];
  else if (parts[0] === "") {
    parts.shift();
    current = ["/"];
  } else current = [cwd];
  let seen = 0;
  for (const part of parts) {
    const next = [];
    for (const dir of current) {
      if (!hasWildcard(part)) {
        next.push(join(dir, part));
        continue;
      }
      let entries;
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      const re = globToRegExp(part);
      for (const entry of entries) {
        // Too many names to check: say so rather than miss one.
        if (++seen > MAX_ENTRIES) return null;
        if (!dotfiles && entry.startsWith(".") && !part.startsWith(".")) continue;
        if (re.test(entry)) next.push(join(dir, entry));
      }
    }
    current = next;
  }
  return current.filter((p) => realName(p, cwd) !== null);
}

/**
 * Does this word point at a secret file? Handles braces, wildcards and symlinks.
 * Returns the matching name, or null.
 */
export function findSecret(word, { cwd = process.cwd(), rules = makeRules(), dotfiles = false } = {}) {
  if (!word || word.length > 4096) return null;
  for (const candidate of expandBraces(word)) {
    if (hasWildcard(candidate)) {
      // Matching that many wildcards could take long enough to time the hook out.
      if (candidate.split("*").length > 12) return candidate;
      const glob = basename(candidate);
      // For "*" or "*.*" only the disk can answer.
      // A sentence with a "?" in it is only ever matched against what is on disk.
      if (isAimed(glob) && !/[\s;|&<>()]/.test(glob)) {
        const re = globToRegExp(glob);
        const folder = normalize(candidate).slice(0, normalize(candidate).length - glob.length);
        const hit = SAMPLE_NAMES.find(
          (n) => (dotfiles || !n.startsWith(".") || glob.startsWith(".")) && re.test(n) && isSecretName(folder + n, rules),
        );
        if (hit) return candidate;
      }
      const files = expandOnDisk(candidate, cwd, { dotfiles });
      if (files === null || files.some((file) => isSecretName(file, rules))) return candidate;
    } else {
      if (isSecretName(candidate, rules)) return candidate;
      const real = /[\n\0]/.test(candidate) ? null : realName(candidate, cwd);
      if (real && isSecretName(real, rules)) return candidate;
    }
  }
  return null;
}
