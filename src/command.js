// Decide whether a shell command would read a secret file.
//
// The rule is "deny by default": a command that names a secret file is blocked
// unless it is on the short list of commands that cannot print its contents.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseCommands } from "./shell.js";
import { basename, expandHome, expandOnDisk, findSecret, hasWildcard, makeRules } from "./paths.js";
import { globMatcher, secretInSearch, TOO_MANY } from "./search.js";

const MAX_NESTING = 5;
const MAX_COMMANDS = 1000;

const set = (words) => new Set(words.split(/\s+/));

// Commands that may name a secret file because they never print what is inside.
const HARMLESS = set(`
  ls dir ll stat file du df test [ [[ touch chmod chown chgrp rm del erase rmdir unlink shred wc mkdir
  which where echo printf true false cd pushd tee gitignore throw
  test-path get-item get-childitem gci gi remove-item ri get-acl set-acl resolve-path split-path join-path
  set-content add-content out-file new-item ni clear-content write-output write-host write-error write-warning
  write-verbose write-information get-filehash
`);
const COPIERS = set("cp mv ln copy move ren rename install rsync scp copy-item move-item rename-item cpi mi rni");
const SHELLS = set("bash sh zsh dash ksh fish pwsh powershell cmd");
const INTERPRETER = /^(python[\d.]*|py|node|deno|bun|ruby|perl|php)$/;
const SEARCHERS = set("grep egrep fgrep zgrep rg ag ack findstr select-string sls");
const SCRIPTED = set("sed awk gawk jq yq");
const READERS = set("cat gc get-content type less more head tail nl tac strings xxd od base64 select-string sls grep sed awk");
const LISTERS = set("ls dir find fd get-childitem gci du tree");
// Commands that take file names from standard input and act on each one.
const NAME_READERS = set("xargs parallel done read mapfile readarray");
// Safe places to send a list of file names or env-doctor's report.
const NAME_FILTERS = set("head tail sort uniq wc grep egrep rg ag findstr cut tr less more column nl");
const PS_NAME_FILTERS = set("select-object select sort-object sort measure-object measure format-table ft format-list fl out-string rg");
const WRAPPERS = set("sudo doas env command builtin exec nohup time timeout nice setsid stdbuf winpty npx then do else elif if while until ! & .exe { }");

// Options whose value is a key or certificate the command uses without printing it.
const KEY_OPTIONS = {
  ssh: /^-i$/, scp: /^-i$/, sftp: /^-i$/,
  curl: /^(--key|--cert|--cacert|-E)$/, wget: /^--(private-key|certificate|ca-certificate)$/,
  openssl: /^-(keyout|out)$/,
};
// Variables that point a program at a certificate or key it uses itself.
const KEY_VARIABLES = /^(NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|AWS_CA_BUNDLE|GIT_SSL_CAINFO|KUBECONFIG)=/;
// Variables whose value is itself a command line that a program runs through a shell.
const COMMAND_VARIABLES = /^(\$env:)?(GIT_SSH_COMMAND|GIT_SSH|GIT_EDITOR|GIT_PAGER|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|EDITOR|VISUAL|PAGER)=/i;

// ripgrep options that take the next word as their value.
const RIPGREP_VALUES = /^(-[a-zA-Z.]*[tTgGMjErd]|--(glob|iglob|color|colors|sort|sortr|max-columns|after-context|before-context|context-separator|threads|encoding|replace|max-filesize|engine|path-separator|pre|pre-glob|type-add))$/;
const CODE_TYPES = /^(js|ts|py|rust|go|java|c|cpp|cs|php|ruby|html|css|md|markdown|json|yaml|toml|xml|swift|kotlin|sql)$/;

const verbOf = (word) => basename(word).replace(/\.(exe|cmd|bat|ps1)$/, "") || word.toLowerCase();

/** Drop wrappers such as "sudo", "FOO=1" or "$x =" so the first word is the real command. */
function unwrap(words) {
  let i = 0;
  const assignments = [];
  let assigned = false;
  for (; i < words.length; i++) {
    const value = words[i].value;
    const ps = value.match(/^\$[A-Za-z_][\w:]*\+?=([A-Za-z][\w.-]*)$/);
    if (/^\$[A-Za-z_][\w:]*$/.test(value) && /^\+?=$/.test(words[i + 1]?.value ?? "")) {
      // '$env:SSL_CERT_FILE = "certs/server.pem"' points a program at a certificate.
      const setting = /^\$env:/i.test(value) && KEY_VARIABLES.test(`${value.slice(5)}=`);
      // '$env:GIT_SSH_COMMAND = "..."': the value is a command line, checked as one.
      if (/^\$env:/i.test(value) && COMMAND_VARIABLES.test(`${value.slice(5)}=`) && words.length === i + 3) {
        return { assignments: [{ value: `${value.slice(5)}=${words[i + 2].value}`, quoted: true }], assigned: true, rest: [] };
      }
      if (setting && words.length === i + 3) return { assignments, assigned: true, rest: [] };
      assigned = true;
      i++;
    } else if (ps && words[i + 1]) {
      // "$x=Get-Content file": the command starts inside the first word.
      return { assignments, assigned: true, rest: [{ value: ps[1], quoted: false }, ...words.slice(i + 1)] };
    } else if (/^(\$[A-Za-z_][\w:]*|[A-Za-z_]\w*)\+?=/.test(value)) assignments.push(words[i]);
    else if (WRAPPERS.has(value.toLowerCase())) {
      while (words[i + 1] && /^(-|\d+[smhd]?$)/.test(words[i + 1].value)) i++;
    } else break;
  }
  return { assignments, assigned, rest: words.slice(i) };
}

/** The pieces of an argument that could be a file path: "--env-file=.env", "HEAD:.env", "@.env". */
function pieces(value) {
  // A web address is not a file on this computer.
  if (/^(https?|ftps?):\/\//i.test(value)) return [];
  const found = new Set([value]);
  const eq = value.indexOf("=");
  if (eq !== -1) found.add(value.slice(eq + 1));
  for (const base of [...found]) {
    if (/^(https?|ftps?):\/\//i.test(base)) continue;
    if (base.startsWith("@")) found.add(base.slice(1));
    const at = base.lastIndexOf("=@");
    if (at !== -1) found.add(base.slice(at + 2));
    // "HEAD:.env" and "host:/srv/.env", but not the drive letter in "C:\..."
    const colon = base.lastIndexOf(":");
    if (colon > 1) found.add(base.slice(colon + 1));
    if (/^-[A-Za-z]./.test(base) && !base.startsWith("--")) found.add(base.slice(2));
  }
  return [...found].filter(Boolean);
}

/** Remove the arguments that are text or patterns, not files to read. */
function fileArguments(verb, args) {
  const out = [];
  const searcher = SEARCHERS.has(verb);
  const selectString = verb === "select-string" || verb === "sls";
  const explicit = args.some((a) => {
    if (selectString) return /^-pattern$/i.test(a.value);
    if (searcher) return /^(-[a-zA-Z]*[ef]|--regexp|--file)(=|$)/.test(a.value) || /^\/c:/i.test(a.value);
    return /^(-e|-f|--expression|--file|--from-file)(=|$)/.test(a.value);
  });
  let skipPositional = !explicit && (searcher || SCRIPTED.has(verb)) ? 1 : 0;
  // "yq eval EXPRESSION file"
  if (verb === "yq" && /^(e|ea|eval|eval-all)$/.test(args[0]?.value ?? "")) args = args.slice(1);
  // Only some commands take a message: "git blame -b" and "git log -m" take no value.
  const sub = verb === "git" ? gitParts(args).sub : "";
  const messages = verb === "gh" || /^(commit|tag|stash|merge|notes|log)$/.test(sub);
  for (let i = 0; i < args.length; i++) {
    const value = args[i].value;
    const lower = value.toLowerCase();
    if (KEY_OPTIONS[verb]?.test(value)) {
      i++;
    } else if (value.includes("=") && KEY_OPTIONS[verb]?.test(value.split("=")[0])) {
      continue;
    } else if (/^--?(exclude|exclude-dir|exclude-from|ignore|ignore-file|notmatch)$/.test(lower) || lower === "-exclude") {
      i++;
    } else if (/^--exclude(-dir)?=/.test(lower) || /^!/.test(value) || /^--?(g|glob)=!/.test(lower)) {
      continue;
    } else if (messages && (/^(--message|--title|--body|--subject|--grep)$/.test(value) || (sub !== "log" && /^-[a-zA-Z]*m$/.test(value)) || (verb === "gh" && value === "-b"))) {
      i++;
    } else if (messages && /^(--message|--title|--body|--subject|--grep)=|^-m./.test(value)) {
      continue;
    } else if (searcher && (/^(-e|--regexp)$/.test(value) || lower === "-pattern")) {
      i++;
    } else if (searcher && !selectString && /^(-[a-zA-Z]*[ABCm]|--max-count|--context|--after-context|--before-context|--context-separator|--max-depth|--type|--type-not)$/.test(value)) {
      i++;
    } else if ((verb === "rg" || verb === "ag") && RIPGREP_VALUES.test(value)) {
      i++;
    } else if (SCRIPTED.has(verb) && (value === "-e" || value === "--expression")) {
      i++;
    } else if (value.startsWith("-") || (verb === "findstr" && /^\/[a-z](:|$)/i.test(value))) {
      out.push(args[i]);
    } else if (skipPositional > 0) {
      skipPositional--;
    } else out.push(args[i]);
  }
  return out;
}

/** String literals and path-like runs inside a piece of program code. */
function codeWords(code) {
  const found = new Set();
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
    found.add(m[1] ?? m[2] ?? m[3]);
  }
  for (const m of code.matchAll(/[A-Za-z0-9_.~$/\\:-]+/g)) {
    // "config.key" and "settings.env" are property access, not files.
    if (/^\.|[/\\]|id_(rsa|ed25519|ecdsa|dsa)/.test(m[0])) found.add(m[0]);
  }
  return [...found].filter((w) => !/\s/.test(w));
}

/** The git subcommand and what follows it. */
function gitParts(args) {
  const words = args.map((a) => a.value);
  let i = 0;
  while (i < words.length && words[i].startsWith("-")) i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
  return { sub: words[i], rest: args.slice(i + 1) };
}

function gitIsHarmless(args, options) {
  const { sub, rest } = gitParts(args);
  const flag = (re) => rest.some((a) => re.test(a.value));
  if (["check-ignore", "ls-files", "rm", "update-index", "init"].includes(sub)) return true;
  if (sub === "status") return !flag(/^(-[a-z]*v[a-z]*|--verbose)$/);
  if (sub === "add") return !flag(/^(-[a-z]*[pie][a-z]*|--patch|--interactive|--edit)$/);
  if (sub === "restore" || sub === "checkout") return !flag(/^(-p|--patch)$/);
  if (sub === "mv") return isSafeCopy("mv", rest, rest, options);
  return false;
}

/** A copy is safe when the secret is only the destination, or stays under a secret name. */
function isSafeCopy(verb, args, secretArgs, options) {
  // "cp -t folder file" names the destination first.
  if (/^(cp|mv|ln|install)$/.test(verb) && args.some((a) => /^(-t.*|--target-directory(=.*)?)$/.test(a.value))) return false;
  const positional = args.filter((a) => !a.value.startsWith("-"));
  const destFlag = args.findIndex((a) => /^-(destination|dest|newname)$/i.test(a.value));
  const dest = destFlag !== -1 ? args[destFlag + 1] : positional.at(-1);
  return Boolean(dest) && (secretArgs.every((a) => a === dest) || findSecret(dest.value, options) !== null);
}

// "New-Item -ItemType HardLink|SymbolicLink|Junction": a link is a copy under another name.
const LINK_TYPE = /^(-[a-z]*:)?(hardlink|symboliclink|junction)$/i;
const LINK_NAME_OPTION = /^-(p|pa|pat|path|lp|literalpath|pspath|n|na|nam|name)$/i;

/**
 * A link made with New-Item is safe only when every secret it names is the new link's own name
 * (the value of -Path or -Name), never what the link points to (-Target or -Value).
 */
function isSafeLink(args, secretArgs) {
  const names = new Set();
  args.forEach((a, i) => {
    if (LINK_NAME_OPTION.test(a.value) && args[i + 1]) names.add(args[i + 1]);
    else if (/^-(p|pa|pat|path|lp|literalpath|pspath|n|na|nam|name):./i.test(a.value)) names.add(a);
  });
  return secretArgs.every((a) => names.has(a));
}

/** True when this command cannot print the contents of the secret it names. */
function isHarmless(verb, args, secretArgs, options) {
  if ((verb === "new-item" || verb === "ni") && args.some((a) => LINK_TYPE.test(a.value))) return isSafeLink(args, secretArgs);
  // These read a list of names from a file and quote its lines in error messages.
  if (args.some((a) => /^--files0?-from(=|$)/.test(a.value)) || (verb === "file" && args.some((a) => /^(-f|--files-from)/.test(a.value)))) return false;
  if (verb === "find") return !args.some((a) => /^-(exec|execdir|ok|okdir|fprint)/.test(a.value));
  if (verb === "git") return gitIsHarmless(args, options);
  if (verb === "ssh-add") return true;
  // Generating a new key writes the file.
  if (verb === "ssh-keygen") return args.some((a) => a.value === "-t");
  if (verb === "env-doctor") {
    // The example file should be an example: a secret file in that role is refused, so that
    // a swapped call ("--example .env --env .env.example") is not a way round the hook.
    const asExample = new Set();
    args.forEach((a, i) => {
      if (a.value === "--example" && args[i + 1]) asExample.add(args[i + 1]);
      else if (a.value.startsWith("--example=")) asExample.add(a);
    });
    if (secretArgs.some((a) => asExample.has(a))) return false;
    return secretArgs.every((a) => pieces(a.value).some((p) => /(^|[\\/])\.env[^\\/]*$|\.env$/i.test(p)));
  }
  if (COPIERS.has(verb)) return isSafeCopy(verb, args, secretArgs, options);
  return HARMLESS.has(verb);
}

/** Folders a word may stand for: "*", "$PWD" and "$(pwd)" have to be walked too. */
function searchRoots(target, options) {
  // An unknown variable or command output is taken to mean the current folder.
  const known = expandHome(target).replace(/^(\$\(\)|\$\{?\w+\}?)(?=$|[\\/])/, ".");
  if (hasWildcard(known)) return expandOnDisk(known, options.cwd, { dotfiles: options.dotfiles }) ?? [options.cwd];
  return [resolve(options.cwd, known)];
}

/** A search that walks folders: "grep -r", "rg", "git grep --no-index", "diff -r", "findstr /s". */
function recursiveSearch(verb, args, options, { piped, namesUsed }) {
  let flags = args.map((a) => a.value);
  if (verb === "git") {
    const { sub, rest } = gitParts(args);
    if (sub !== "grep" || !rest.some((a) => a.value === "--no-index")) return null;
    [verb, args] = ["grep", rest];
    flags = ["-r", ...rest.map((a) => a.value)];
  }
  const has = (re) => flags.some((f) => re.test(f));
  const ripgrep = /^(rg|ag|ack)$/.test(verb);
  const recursive =
    ripgrep ||
    (/^(grep|egrep|fgrep|zgrep)$/.test(verb) &&
      (has(/^(-[a-zA-Z]*[rR][a-zA-Z0-9]*|--recursive|--dereference-recursive|--directories=recurse|-drecurse)$/) ||
        flags.some((f, i) => /^(-d|--directories)$/.test(f) && flags[i + 1] === "recurse"))) ||
    (verb === "diff" && has(/^(-[a-zA-Z]*r[a-zA-Z]*|--recursive)$/)) ||
    (verb === "findstr" && has(/^\/s$/i));
  if (!recursive) return null;
  // These print file names or counts, not lines. "-L" means something else to ripgrep.
  const namesOnly = ripgrep
    ? has(/^(-[iSsnNwxFHIovPU.u]*[lcq][iSsnNwxFHIovPU.ulcq]*|--files|--files-with-matches|--files-without-match|--count|--count-matches|--quiet|--type-list)$/)
    : /grep$/.test(verb) && has(/^(-[rRnisIwxEFGPHhlLcqovaz]*[lLcq][rRnisIwxEFGPHhlLcqovaz]*|--files-with-matches|--files-without-match|--count|--quiet)$/);
  // Unless the names are then handed to something that opens the files.
  if (namesOnly && !namesUsed) return null;

  const include = [];
  const exclude = [];
  const types = [];
  flags.forEach((f, i) => {
    const next = flags[i + 1];
    let [kind, glob] = f.match(/^--(exclude|include|exclude-dir|glob|iglob)=(.*)$/)?.slice(1) ?? [];
    if (/^(-g|--glob|--iglob)$/.test(f)) [kind, glob] = ["glob", next];
    else if (verb === "rg" && /^-g./.test(f)) [kind, glob] = ["glob", f.slice(2).replace(/^=/, "")];
    if (ripgrep) {
      if (/^(-t|--type)$/.test(f)) types.push(next);
      else types.push(...(f.match(/^(?:--type=|-t=?)(\w+)$/)?.slice(1) ?? []));
    }
    if (!glob) return;
    if (kind === "glob" || kind === "iglob") kind = glob.startsWith("!") ? ((glob = glob.slice(1)), "exclude") : "include";
    if (kind === "exclude-dir") exclude.push((path) => path.split("/").slice(0, -1).some(globMatcher(glob)));
    else (kind === "include" ? include : exclude).push(globMatcher(glob));
  });
  // "rg -t js" can only reach files of that type.
  if (types.length && types.every((t) => CODE_TYPES.test(t)) && !include.length) return null;

  const positional = fileArguments(verb, args)
    .map((a) => a.value)
    .filter((v) => !v.startsWith("-") && !(verb === "findstr" && /^\/[a-z](:|$)/i.test(v)));
  // With input from a pipe and no path, the search reads the pipe.
  if (!positional.length && piped) return null;
  const search = {
    rules: options.rules,
    include,
    exclude,
    // "-u" ignores .gitignore, a second "u" also searches hidden files: "-iuu", "-u -u".
    hidden: !ripgrep || has(/^(--hidden|-\.)$/) || flags.filter((f) => /^(-[a-zA-Z.]+|--unrestricted)$/.test(f)).join("").replace("--unrestricted", "u").split("u").length > 2,
    // Following links ("rg -L") needs the folder walk, which looks behind each link.
    respectIgnore: ripgrep && !has(/^(-[a-zA-Z.]*[uL][a-zA-Z.]*|--unrestricted|--no-ignore.*|--follow)$/),
  };
  for (const target of positional.length ? positional : ["."]) {
    for (const root of searchRoots(target, options)) {
      const hit = secretInSearch(root, search);
      if (hit) return hit;
    }
  }
  return null;
}

/** What a folder listing can hand to a reader, taking its name filters into account. */
function listedSecret(verb, words, ps, options) {
  const args = words.map((w) => w.value);
  let include = [];
  const exclude = [];
  const targets = [];
  let negated = false;
  let negatedGroup = false;
  let findPaths = verb === "find";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const lower = a.toLowerCase();
    if (lower === "!" || lower === "-not") {
      negated = true;
      findPaths = false;
      continue;
    }
    if (a.startsWith("-") || a === "(") findPaths = false;
    if (a === "(") negatedGroup = negated;
    if (a === ")") negatedGroup = false;
    if (lower === "-prune") {
      // "-name node_modules -prune -o ...": the names before it are left out, not picked.
      exclude.push(...include);
      include = [];
    } else if (/^-(name|iname|filter|include|g|e|-extension)$/.test(lower) || lower === "-exclude") {
      do {
        const value = args[++i] ?? "";
        const glob = /^(\*|\.)|[*?]/.test(value) || !/^[a-z0-9]+$/i.test(value) ? value : `*.${value}`;
        (negated || negatedGroup || lower === "-exclude" ? exclude : include).push(globMatcher(basename(glob)));
        // "-Exclude *.md,*.js" gives several values.
      } while (words[i + 1]?.afterComma);
    } else if (/^-(path|literalpath)$/.test(lower) && verb !== "find") {
      targets.push(args[++i] ?? ".");
    } else if (
      /^-(depth|maxdepth|mindepth|type|newer|size|user)$/.test(lower) ||
      (verb === "fd" && lower === "-t") ||
      (verb === "du" && /^(-d|-b|-B|-t|--max-depth|--block-size|--threshold)$/.test(a)) ||
      (verb === "tree" && /^-[LIP]$/.test(a)) ||
      (verb === "git ls-files" && /^(-x|-X|--exclude|--exclude-from|--format)$/.test(a))
    ) {
      i++;
    } else if (!a.startsWith("-") && a !== "{}" && (verb !== "find" || findPaths)) {
      targets.push(a);
    }
    negated = false;
  }
  // du, tree and git ls-files walk the whole folder; du and git also list hidden files.
  const walks = /^(find|fd|du|tree|git ls-files)$/.test(verb);
  const recursive = walks || args.some((a) => /^(-[a-z]*r[a-z]*|-recurse)$/i.test(a));
  const hidden = ps || /^(find|du|git ls-files)$/.test(verb) || args.some((a) => /^(-[a-zA-Z]*[aA][a-zA-Z]*|-force|-hidden|--hidden|-H)$/i.test(a));
  // Without "--others" git lists only what it tracks; with it, what .gitignore leaves out.
  const respectIgnore = verb === "git ls-files" && !args.some((a) => /^(-i|--ignored)$/.test(a));
  for (const target of targets.length ? targets : ["."]) {
    for (const root of searchRoots(target, options)) {
      const hit = secretInSearch(root, { rules: options.rules, include, exclude, hidden, respectIgnore, maxDepth: recursive ? 32 : 0 });
      if (hit) return hit;
    }
  }
  return null;
}

/** Listing a folder and feeding every name to a reader: "find . -type f | xargs cat". */
function listAndRead(commands, ps, options) {
  let listed = null;
  let reads = false;
  let listingCaptured = false;
  const listVariables = new Set();
  const loopVariables = new Set();
  const parsed = commands.map((command) => ({ command, ...unwrap(command.words) }));
  const verbAt = (command) => {
    const { rest } = unwrap(command.words);
    return rest.length ? verbOf(rest[0].value) : "";
  };
  // "files=$(find ...)" or "$files = Get-ChildItem" keeps the list for later.
  const remember = (words) => {
    words.forEach((w, i) => {
      const name = w.value.match(/^\$?(\w+)\+?=/) ?? (/^\+?=$/.test(words[i + 1]?.value ?? "") && w.value.match(/^\$(\w+)$/));
      if (name) listVariables.add(name[1].toLowerCase());
    });
  };
  for (const { command, rest } of parsed) {
    const words = command.words.map((w) => w.value);
    if (words[0] === "for" && words[1]) loopVariables.add(words[1].toLowerCase());
    if (words.includes("read")) words.slice(words.indexOf("read") + 1).forEach((w) => loopVariables.add(w.toLowerCase()));
    if (/^(mapfile|readarray)$/.test(words[0]) && words.length > 1) loopVariables.add(words.at(-1).toLowerCase());
    // PowerShell: "foreach ($f in $files)"
    if (words[1] === "in" && words[0]?.startsWith("$")) loopVariables.add(words[0].slice(1).toLowerCase());
    if (rest.length && LISTERS.has(verbOf(rest[0].value))) {
      for (let one = command; one; one = one.parent) remember(one.words);
    }
  }
  // "$files", "${files[@]}"
  const holdsList = (value) => {
    const name = value.match(/^\$\{?(\w+)(\[[@*]\])?\}?$/)?.[1].toLowerCase();
    return Boolean(name) && (listVariables.has(name) || loopVariables.has(name));
  };
  // How many ( ) or { } groups are open: a group's output can be piped as a whole.
  let groups = 0;
  for (const { command, assigned, rest } of parsed) {
    if (command.group) groups += command.group === "(" ? 1 : -1;
    for (const w of command.words) if (w.value === "{" || w.value === "}") groups += w.value === "{" ? 1 : -1;
    if (!rest.length) continue;
    const verb = verbOf(rest[0].value);
    const args = rest.slice(1).map((a) => a.value);
    const runsReader = verb === "find" && args.some((a, i) => /^-(exec|execdir|ok)$/.test(a) && READERS.has(verbOf(args[i + 1] ?? "")));
    if (runsReader) reads = true;
    // "git ls-files" lists every file that git knows about.
    const gitList = verb === "git" && gitParts(rest.slice(1)).sub === "ls-files";
    if ((LISTERS.has(verb) || gitList) && (command.pipedTo || command.captured || assigned || runsReader || groups > 0)) {
      listingCaptured ||= command.captured;
      const words = gitList ? gitParts(rest.slice(1)).rest : rest.slice(1);
      listed ??= listedSecret(gitList ? "git ls-files" : verb, words, ps, { ...options, cwd: command.cwd ?? options.cwd });
    }
    // The reader may be written inside a script: xargs sh -c 'cat "$@"'.
    if (verb === "xargs") reads ||= args.some((a) => a.split(/[\s;|&"'()]+/).some((t) => t && READERS.has(verbOf(t))));
    if (READERS.has(verb)) {
      // PowerShell passes file objects down the pipe; bash passes them through $(...) or a variable.
      if (ps) {
        for (let from = command.pipedFrom; from; from = from.pipedFrom) {
          if (LISTERS.has(verbAt(from)) || from.words.some((w) => holdsList(w.value))) reads = true;
          if (listingCaptured && from.words.some((w) => w.value === "$()")) reads = true;
        }
      }
      for (const a of args) {
        if (holdsList(a) || a.includes("$_") || (listingCaptured && a.includes("$()"))) reads = true;
      }
    }
  }
  // "cat $(find ...)" lists in a nested command, which comes after the reader.
  if (!reads && listingCaptured) {
    reads = parsed.some(({ rest }) => rest.length && READERS.has(verbOf(rest[0].value)) && rest.some((w) => w.value.includes("$()")));
  }
  return listed && reads ? listed : null;
}

/**
 * Code handed to a shell or an interpreter anywhere on the line:
 * "sh -c", "docker exec app sh -c", "ssh host '...'", "uv run python -c".
 */
function embedded(verb, words, dialect) {
  const found = [];
  for (let k = 0; k < words.length; k++) {
    const name = verbOf(words[k].value);
    const args = words.slice(k + 1);
    if (SHELLS.has(name)) {
      const shell = name === "pwsh" || name === "powershell" ? "powershell" : "bash";
      const encoded = args.findIndex((a) => /^-(e|en|enc|enco|encod|encode|encoded|encodedcommand|ec)$/i.test(a.value));
      if (shell === "powershell" && encoded !== -1 && args[encoded + 1]) {
        found.push({ shell, code: Buffer.from(args[encoded + 1].value, "base64").toString("utf16le"), used: [args[encoded + 1]] });
      }
      const flag = args.findIndex((a) => /^(-[a-z]*c|-command|\/\/?[ck])$/i.test(a.value));
      if (flag !== -1 && args[flag + 1]) {
        const used = args.slice(flag + 1);
        found.push({ shell, code: used.map((a) => a.value).join(" "), used });
      } else if (shell === "powershell") {
        for (const a of args) if (a.quoted && /\s/.test(a.value)) found.push({ shell, code: a.value, used: [a] });
      }
    } else if (INTERPRETER.test(name)) {
      // "node -r module -e code": every code option counts, and "-r" is code only for PHP.
      const option = name === "php" ? /^(-r|--run)$/ : /^(-[a-zA-Z]*[cep]|--eval|--print)$/;
      args.forEach((a, i) => {
        if (option.test(a.value) && args[i + 1]) found.push({ language: name, code: args[i + 1].value, used: [args[i + 1]] });
      });
    }
  }
  if (verb === "ssh" || verb === "su" || verb === "watch") {
    for (const a of words.slice(1)) if (a.quoted && /\s/.test(a.value)) found.push({ shell: "bash", code: a.value, used: [a] });
  }
  if (verb === "eval" || verb === "iex" || verb === "invoke-expression") {
    const used = words.slice(1);
    found.push({ shell: dialect, code: used.map((a) => a.value).join(" "), used });
  }
  return found;
}

/**
 * @param {string} line the command line the agent wants to run
 * @param {{ dialect?: "bash"|"powershell", cwd?: string, rules?: object }} [options]
 * @returns {string|null} the reason to block it, or null to let it through
 */
export function checkCommand(line, { dialect = "bash", cwd = process.cwd(), rules = makeRules(), dotfiles = false } = {}, depth = 0) {
  const ps = dialect === "powershell";
  // "shopt -s dotglob", "GLOBIGNORE=..." (bash) and "setopt globdots" (zsh) let "*" match ".env".
  const options = { cwd, rules, dotfiles: ps || dotfiles || /dotglob|glob_?dots|globignore/i.test(line) };
  const commands = parseCommands(line, dialect);
  if (commands.some((command) => command.tooDeep)) return "has too many nested commands to check";
  // Checking each command against every later one in a pipe grows fast: block instead of timing out.
  if (commands.length > MAX_COMMANDS) return `has more than ${MAX_COMMANDS} commands to check`;
  const find = (value) => {
    for (const p of pieces(value)) {
      const hit = findSecret(p, options);
      if (hit) return hit;
    }
    return null;
  };
  const blocked = (what, why = "would read a secret file") => `${why}: ${basename(what)}`;
  const searchBlocked = (hit, why) =>
    hit === TOO_MANY ? `${why}, and there are ${TOO_MANY}: name a smaller folder` : `${why} that holds a secret file: ${basename(hit)}`;

  const folders = [];
  let parent;
  for (const command of commands) {
    // A $(...) runs in the folder of the command it was written in.
    if (command.parent !== parent) {
      parent = command.parent;
      options.cwd = parent?.cwd ?? options.cwd;
    }
    // A "cd" inside ( ... ) ends with the subshell.
    if (command.group === "(") folders.push(options.cwd);
    else if (command.group === ")") options.cwd = folders.pop() ?? options.cwd;
    command.cwd = options.cwd;
    for (const w of command.reads) {
      const hit = find(w.value);
      if (hit) return blocked(hit);
    }
    const { assignments, assigned, rest } = unwrap(command.words);
    // "GIT_SSH_COMMAND='cat .env #' git fetch": git runs the value through a shell.
    const commandValues = [...assignments, ...(/^(export|declare|typeset|local|set|setx)$/.test(verbOf(rest[0]?.value ?? "")) ? rest.slice(1) : [])]
      .filter((w) => COMMAND_VARIABLES.test(w.value));
    for (const w of commandValues) {
      if (depth >= MAX_NESTING) return "has too many nested commands to check";
      const reason = checkCommand(w.value.slice(w.value.indexOf("=") + 1), { dialect: "bash", cwd: options.cwd, rules, dotfiles: options.dotfiles }, depth + 1);
      if (reason) return reason;
    }
    // "f=.env" followed by "cat $f".
    for (const w of assignments) {
      if (KEY_VARIABLES.test(w.value) || COMMAND_VARIABLES.test(w.value)) continue;
      const hit = find(w.value);
      if (hit) return blocked(hit, "stores the name of a secret file in a variable");
    }
    if (!rest.length) continue;
    let verb = verbOf(rest[0].value);
    let args = rest.slice(1);
    // "node path/to/env-doctor.js" is env-doctor.
    if (verb === "node" && basename(args[0]?.value ?? "") === "env-doctor.js") [verb, args] = ["env-doctor", args.slice(1)];

    if (verb === "popd" || verb === "pop-location") options.cwd = folders.pop() ?? options.cwd;
    if ((verb === "cd" || verb === "set-location" || verb === "pushd") && args[0]) {
      if (verb === "pushd") folders.push(options.cwd);
      const to = resolve(options.cwd, expandHome(args[0].value));
      if (existsSync(to)) options.cwd = to;
    }

    const inner = embedded(verb, [{ value: verb, quoted: false }, ...args], dialect);
    for (const body of command.heredocs) {
      if (SHELLS.has(verb)) inner.push({ shell: verb === "pwsh" || verb === "powershell" ? "powershell" : "bash", code: body, used: [] });
      else if (INTERPRETER.test(verb)) inner.push({ language: verb, code: body, used: [] });
      else if (NAME_READERS.has(verb)) {
        // "xargs cat <<< .env": the text is a list of file names to open.
        const hit = body.split(/\s+/).map(find).find(Boolean);
        if (hit) return blocked(hit, "passes the name of a secret file to another command");
      }
    }
    for (const part of inner) {
      if (part.language) {
        const hit = codeWords(part.code).map(find).find(Boolean);
        if (hit) return blocked(hit);
      } else {
        if (depth >= MAX_NESTING) return "has too many nested commands to check";
        const reason = checkCommand(part.code, { dialect: part.shell, cwd: options.cwd, rules, dotfiles: options.dotfiles }, depth + 1);
        if (reason) return reason;
      }
    }
    // Code has been checked as code; do not read it again as a file name.
    const handled = new Set(inner.flatMap((part) => part.used));
    args = args.filter((a) => !handled.has(a));
    if (/^(export|declare|typeset|local|set|setx)$/.test(verb)) args = args.filter((a) => !KEY_VARIABLES.test(a.value) && !COMMAND_VARIABLES.test(a.value));

    // .NET calls such as [IO.File]::ReadAllText(".env", ...) leave the path in a group of its own.
    const owner = command.outer && unwrap(command.outer).rest[0];
    const textOnly = owner && HARMLESS.has(verbOf(owner.value));
    if (ps && rest[0].quoted && (command.captured || assigned) && !textOnly && find(rest[0].value)) return blocked(rest[0].value);

    let namesUsed = command.captured;
    for (let to = command.pipedTo; to; to = to.pipedTo) {
      const next = unwrap(to.words).rest[0];
      let consumer = next ? verbOf(next.value) : "";
      // "| xargs wc -l": what counts is the command xargs runs.
      if (consumer === "xargs") {
        const runs = unwrap(to.words).rest.slice(1).find((w) => !/^(-|\d+$)/.test(w.value));
        if (runs) consumer = verbOf(runs.value);
      }
      if (next && !HARMLESS.has(consumer) && !(ps ? PS_NAME_FILTERS : NAME_FILTERS).has(consumer)) namesUsed = true;
    }
    const searched = recursiveSearch(verb, args, options, { piped: Boolean(command.pipedFrom), namesUsed });
    if (searched) return searchBlocked(searched, "searches every file in a folder");

    const files = fileArguments(verb, args);
    const secretArgs = files.filter((a) => find(a.value));
    // The command itself can be the secret: "./.env".
    if (!rest[0].quoted && find(rest[0].value)) return blocked(rest[0].value);
    if (!secretArgs.length) continue;
    const name = find(secretArgs[0].value);
    // "$item = Get-Item .env" keeps the file for later.
    if (assigned && verb !== "test-path") return blocked(name, "stores the name of a secret file in a variable");
    if (command.captured && !COPIERS.has(verb) && verb !== "env-doctor") {
      // Output that feeds another command can reach a reader: cat $(ls .env).
      if (!["test", "[", "[[", "test-path"].includes(verb)) return blocked(name);
      continue;
    }
    if (!isHarmless(verb, args, secretArgs, options)) return blocked(name);
    // env-doctor prints no values, so its report may go anywhere.
    if (verb === "env-doctor") continue;
    const lists = LISTERS.has(verb) || verb === "git";
    for (let to = command.pipedTo; to; to = to.pipedTo) {
      const next = unwrap(to.words).rest[0];
      if (!next) continue;
      const consumer = verbOf(next.value);
      if (HARMLESS.has(consumer) || (lists && (ps ? PS_NAME_FILTERS : NAME_FILTERS).has(consumer))) continue;
      return blocked(name, "pipes the name of a secret file into another command");
    }
  }

  const listed = listAndRead(commands, ps, options);
  return listed ? searchBlocked(listed, "reads every file in a folder") : null;
}
