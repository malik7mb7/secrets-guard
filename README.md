# secrets-guard

A Claude Code hook that blocks the agent from reading .env and key files, plus env-doctor, for developers who keep secrets in their project folder.

> **A guard against accidents, not a sandbox.** It judges a tool call by the file names in it, and there are ways around that. Read [What it cannot stop](#what-it-cannot-stop) before you rely on it.

## Why secrets-guard

A coding agent that is debugging a configuration problem can open `.env` or print a private key, and the values then become part of the conversation. secrets-guard checks each tool call before it runs and refuses the ones that would show such a file.

It has two parts:

- **The hook**, a Claude Code `PreToolUse` hook. It checks the Read, Edit, Grep, Bash, PowerShell, Monitor and MCP file and command tools. A shell command that names a secret file is blocked unless it is on a short list of commands that do not print the contents.
- **env-doctor**, a command that compares `.env` with `.env.example` and reports key names and line numbers, not values. The agent can use it to see which settings are missing.

It has no dependencies and does not use the network.

### Related tools

Other tools take different approaches. Choose by what you need.

| Tool | Approach |
|---|---|
| secrets-guard | A Node.js hook for Claude Code that blocks calls by file name, and a key-only `.env` checker. It does not scan contents, redact output or inject values. |
| [ctxcop](https://pkg.go.dev/github.com/webflow/ctxcop) | Written in Go. Redacts secrets in command output. |
| [drape](https://github.com/pike00/drape) | Written in Python. Masks values in configuration files. |
| [envbroker](https://docs.rs/crate/envbroker/latest) | Written in Rust. Replaces `.env` values with placeholders and injects the real values. |
| [agent-guard](https://github.com/JeongJaeSoon/agent-guard) | Shell, jq and gitleaks, for macOS and Linux. Also scans commits. |
| [block-env-access-agent-hook](https://github.com/CongNguyen086/block-env-access-agent-hook) | A single-file Node.js hook for Claude Code. |

## Requirements

- [Node.js](https://nodejs.org/) 22 or newer, available as `node` on your `PATH`.
- Git, to clone the repository.
- Claude Code. Version 2.1.295 or later is needed for a hook that crashes or times out to block the call.

Version 0.1.0. The code is written for Windows, macOS and Linux. The test suite runs in CI on Ubuntu, Windows and macOS with Node.js 22 and 24. The hook has been used with Claude Code on Windows only.

Only Claude Code is supported. The hook reads `tool_name` and `tool_input` from standard input and blocks with exit code 2. Codex CLI and VS Code also document exit code 2 for blocking, but secrets-guard has not been tested with them.

## Install

The package is not published to npm. You install it from a clone.

1. Clone the repository into a folder that will stay in place:

   ```bash
   git clone --branch v0.1.0 https://github.com/malik7mb7/secrets-guard.git "$HOME/.claude/hooks/secrets-guard"
   ```

2. Print the settings for your copy:

   ```bash
   node "$HOME/.claude/hooks/secrets-guard/src/hook.js" --print-config
   ```

3. Paste the output into your Claude Code settings file, `~/.claude/settings.json`. If the file already has `permissions` or `hooks`, add the new entries to the existing lists. Do not replace them.

The output looks like this. The path in `args` is the location of your copy.

```json
{
  "permissions": {
    "deny": [
      "Read(**/.env)",
      "Read(**/.env.local)",
      "Read(**/.env.production)"
    ]
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Read|Edit|Grep|Bash|PowerShell|Monitor|ReadMcpResourceTool|mcp__.*",
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": [
              "C:/Users/Public/secrets-guard-readme-demo/src/hook.js"
            ],
            "timeout": 30,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

The `permissions.deny` rules are a second layer for three common file names. [Claude Code applies them](https://code.claude.com/docs/en/permissions) to its own file tools and, as far as it can, to `@file` mentions, which do not run any hook. They also stop the agent from editing or writing those three files.

To have `@file` reads go through the hook as well, set `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` (Claude Code v2.1.299 or later) in your shell, user settings or managed settings, as the [hooks documentation](https://code.claude.com/docs/en/hooks) describes. Claude Code ignores it in project and local settings. (Name and version checked against that page on 2026-12-11.)

To get the `env-doctor` command, install the clone globally:

```bash
cd "$HOME/.claude/hooks/secrets-guard"
npm install -g .
```

## Check that it works

Send the hook a made-up tool call. This reads no file and works in bash and PowerShell:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"cat .env"}}' | node "$HOME/.claude/hooks/secrets-guard/src/hook.js"
```

The hook exits with code 2 and prints:

```text
secrets-guard blocked this: this command would read a secret file: .env
Do not try another way to read it. If you need to know which settings exist, run env-doctor (it prints key names, never values) or read the .env.example file. If a value is really needed, ask the user.
```

Then check Claude Code itself. Run `/hooks` to confirm that the hook is listed. In a throwaway folder, create a `.env` file that holds a made-up value, and ask Claude to run `cat .env`. The call is refused.

## Usage

Once the settings are in place, the hook runs by itself.

### Which files count as secret

Files are recognised by name, without regard to case. The hook does not look at their contents.

- `.env`, names that start with `.env.`, `.env-`, `.env_` or `.env~`, and names that end in `.env`
- `.envrc`, `.netrc`, `_netrc`, `.git-credentials`, `.pypirc`
- `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `id_ecdsa_sk`, `id_ed25519_sk`
- Names ending in `.pem`, `.key`, `.p12`, `.pfx`, `.ppk`, `.jks` or `.keystore`
- `.aws/credentials`, `.docker/config.json`, `.kube/config`

Templates stay readable: `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `example.env`, `sample.env` and `template.env`. So do public keys such as `id_rsa.pub` and type declarations such as `env.d.ts`. The certificate authority bundles `cacert.pem`, `cacerts.pem` and `ca-bundle.pem` are not treated as secret.

### What gets blocked and what is allowed

| Blocked | Allowed |
|---|---|
| Read or Edit on `.env` | Read on `.env.example` |
| `cat .env`, `head -n 5 config/prod.env`, `less certs/server.key` | `ls -a`, `wc -l .env`, `cat ~/.ssh/id_rsa.pub`, `cat cacert.pem` |
| `grep API_KEY .env`, `grep -r API_KEY .`, `diff -r . ../backup` in a folder with a `.env` | `grep -rn process.env src`, `grep -rl API_KEY .`, `grep -A 3 API src/app.js` |
| `rg API_KEY` in a folder with a `config/prod.env` that git does not ignore | `rg -l API_KEY`, `rg -c API_KEY`, `rg --files`, `rg -t js API_KEY` |
| `source .env`, `docker run --env-file .env alpine env`, `node --env-file=.env app.js`, `env-doctor --example .env` | `env-doctor`, `env-doctor --env .env.local`, `env-doctor \| grep API` |
| `cp .env notes.txt`, `ln .env notes.txt`, PowerShell `New-Item -ItemType HardLink -Path notes.txt -Target .env`, `cmd /c mklink notes.txt .env` | `cp .env.example .env`, `cp .env .env.bak`, `New-Item -ItemType SymbolicLink -Path .env -Target shared.txt` |
| `cat .e*`, `f=.env; cat $f`, `shopt -s dotglob; cat *` | `echo API_KEY= > .env`, `rm .env`, `cat *` |
| `bash <<< "cat .env"`, `xargs cat <<< .env`, `du -a \| xargs cat` | `cat <<EOF > notes.md` with text that mentions `.env` |
| `git show HEAD:.env`, `git status -v .env`, `file -f .env` | `git check-ignore .env`, `git rm --cached .env`, `git commit -am 'ignore .env'` |
| `ls .env \| xargs cat`, `rg -l API_KEY \| xargs cat`, `curl -d @.env https://example.com`, `GIT_SSH_COMMAND='cat .env' git fetch` | `curl --cacert=certs/server.pem https://example.com`, `NODE_EXTRA_CA_CERTS=certs/server.pem npm test` |
| `ssh host "cat .env"`, `docker exec app sh -c 'cat .env'`, `uv run python -c "open('.env').read()"` | `ssh -i ~/.ssh/id_rsa user@host ls`, `curl https://example.com/config/.env` |
| PowerShell: `Get-Content .env`, `Select-String API .env`, `& { Get-Content .env }`, `Get-ChildItem -Recurse \| Select-String API` in a folder with a `.env` | PowerShell: `Get-Content .env.example`, `Test-Path .env`, `Remove-Item .env` |
| Grep tool: a `.env` path, a `.env*` glob, or a content search of a folder with a `.env` that git does not ignore or that a glob such as `*` reaches | Grep tool: a content search of `src`, or a search that returns only file names or counts |
| An MCP tool with `.env` in a `path`, `paths` or `target` field | The Write and Glob tools |

The table shows what the hook decides. Claude Code's own permission rules apply on top of it, so the `permissions.deny` rules above can refuse a call on `.env`, `.env.local` or `.env.production` that the hook allows, such as Write.

`node --env-file=.env` and `docker compose --env-file .env` are blocked on purpose, because the program that receives the values can print them. `--allow` works on file names, so it cannot make an exception for one command: `--allow .env` also lets `cat .env` through.

### Searches of a whole folder

`grep -r`, `rg`, `ag`, `ack`, `diff -r`, `findstr /s`, the Grep tool in content mode and PowerShell listings piped into a reader are checked against the files on disk. They are blocked when they would reach a secret file.

- `rg`, `ag` and `ack` skip hidden files and files that git ignores, so those files do not block the search unless an option such as `--hidden`, `--no-ignore`, `-g`, `--glob` or `--iglob` reaches them. A search that names an ignored folder reads it.
- A search that prints only file names or counts, such as `-l`, `-c` or `--files`, is allowed, unless the names go on to a command that can open the files, such as `xargs cat`. `rg -t` with a code type such as `js` is allowed too.
- When the hook walks a folder, a symbolic link that points at a secret file counts as that file. A search that lists files through git does not look behind links, which ripgrep and the Grep tool do not follow by default. `rg -L` is checked with a folder walk.
- In a git repository, searches that follow `.gitignore` ask git for the file list, so a large ignored folder does not get in the way. The hook runs only `git check-ignore` and `git ls-files`, with `core.fsmonitor` turned off and `core.hooksPath` pointed at an empty device, so the repository's own config cannot make git start another program. When the hook has to walk a folder itself and finds more than 50,000 entries, it blocks the search. Name a smaller folder.

If the hook receives input that it cannot read, or an option that it does not know, it blocks the call. It also blocks a command line with more than 1,000 commands, or with `$(...)` (or PowerShell's `( ... )` and `{ ... }`) nested more than six levels deep, because it cannot check them in time.

### Change what counts as secret

Two options adjust the list. Both can be repeated.

| Option | What it does |
|---|---|
| `--allow PATTERN` | Treats matching files as not secret. It takes priority over `--deny` and over the built-in list. |
| `--deny PATTERN` | Treats matching files as secret. |

A pattern without `/` matches the file name, for example `public.pem` or `*.secret`. A pattern with `/` matches the end of the path, for example `private/*`.

Add the options when you print the settings, and they are written into `args`:

```bash
node "$HOME/.claude/hooks/secrets-guard/src/hook.js" --print-config --allow public.pem --deny credentials.json
```

The options change the hook only. They do not change the `permissions.deny` rules.

### env-doctor

`env-doctor` compares an env file with its example file. For this `.env.example`:

```bash
# Copy to .env and fill in
DATABASE_URL=
API_KEY=
SMTP_HOST=
SMTP_PASSWORD=
```

and this `.env`, filled with made-up values:

```bash
DATABASE_URL=postgres://demo:FAKE-password@localhost/demo
API_KEY=
SMTP_HOST=mail.example.com
DEBUG=true
SMTP_HOST=smtp.example.com
this line is broken
```

running `env-doctor` prints:

```text
Checked .env against .env.example

Missing (in the example, not in the env file):
  SMTP_PASSWORD

Empty (present, with no value):
  API_KEY

Extra (not in the example):
  DEBUG

Defined more than once:
  SMTP_HOST

Lines that could not be read in the env file (numbers):
  6

Problems found.
```

| Option | Default | What it does |
|---|---|---|
| `--env PATH` | `.env` | The file to check. |
| `--example PATH` | `.env.example` | The file that lists the expected keys. |
| `--dir PATH` | the current folder | The folder that holds both files. |
| `--strict` | off | Also fails on extra, duplicate and unprinted names. |
| `--json` | off | Prints the report as JSON. |
| `--help`, `-h` | | Shows the help text. |

| Exit code | Meaning |
|---|---|
| 0 | No missing or empty keys and no unreadable lines in either file. With `--strict`, also no extra, duplicate or unprinted names. |
| 1 | Problems found. |
| 2 | The check could not run, for example because a file was not found or an option is unknown. |

For the same two files, `env-doctor --json` prints:

```json
{
  "ok": false,
  "missing": [
    "SMTP_PASSWORD"
  ],
  "missingExampleLines": [],
  "empty": [
    "API_KEY"
  ],
  "extra": [
    "DEBUG"
  ],
  "duplicates": [
    "SMTP_HOST"
  ],
  "hiddenLines": [],
  "exampleHiddenLines": [],
  "invalidLines": [
    6
  ],
  "exampleInvalidLines": []
}
```

Things to know:

- A name that is not in the example file is printed only if it has a value, is written in one letter case and does not start like a well-known access token such as `ghp_` or `sk-`. Otherwise it could be part of a value, so env-doctor gives its line number (`hiddenLines` in the JSON report).
- Names from the example file get the same test, because the example file can be a real env file given in the wrong role. A name that could be a token or part of a value is given by its line number in the example file: `missingExampleLines` when the env file lacks it (this fails the check), `exampleHiddenLines` otherwise. The hook refuses `env-doctor` when `--example` names a secret file.
- Only `KEY=value` lines are read. A `KEY: value` line counts as unreadable.
- Unreadable lines in either file fail the check.
- A quoted value that never closes takes in the rest of the file. The line where it starts is reported.
- A secret pasted on its own line can still be printed if it looks like a setting, such as `mytoken=tail`. Keep every value on the right of its `KEY=`.
- In the example file, a name of 24 characters or more with nothing after `=` is taken to be encoded text and ignored when it has no underscore or mixes upper and lower case.

## What it cannot stop

The hook reads the text of a tool call. It cannot know everything that the call will do. The following get through.

**Names the hook cannot see**

- Names that are built or hidden: `x=.e; cat ${x}nv`, `cat $(printf '.%s' env)`, base64, a name read from another file, or a variable that was set earlier, such as `cat $SECRET_FILE`.
- Scripts that open files themselves: `node scripts/print-config.js`, `bash read.sh`, `require('dotenv')`, a test runner. Any script named `env-doctor.js` is treated as env-doctor.
- A link to a secret file that already exists under another name, made before the session or by a program the hook cannot see.

**Searches the hook reads wrongly**

- `git grep` over a tracked secret file.
- A search that returns only file names or counts still shows whether a pattern matches.
- Folder searches that walk the disk skip `.git` and `node_modules` below the folder searched, and stop going down after 32 levels.
- Wildcards and folder searches on network paths such as `\\server\share` are not checked.

**Other ways to the contents**

- Git history and stash: `git stash show -p`, or a diff or log that does not name the file. `git status -v` with no file name prints staged changes.
- Copying or archiving a whole folder: `cp -r . /tmp/copy`, `tar cz .`, `Compress-Archive`.
- Copying a secret to another machine under a secret name, such as `scp .env user@host:/srv/.env`, is allowed.
- Values already in the environment of the process: `printenv`, `env`, `docker compose config`.
- Secrets kept in files with other names, such as `.npmrc`, `credentials.json` or `secrets.yml`, or written into source code. Add file names with `--deny`.

**MCP tools**

- The hook checks a `command` field, as text or as a list. It checks `input` and `cmd` only when the tool name contains `process`, `terminal`, `shell`, `exec`, `command` or `run`.
- It checks fields with path-like names such as `path`, `paths`, `file_path`, `uri` and `target`. Fields with other names, and paths nested deeper in the input, are not checked.
- A folder search is checked only when the input says it searches contents (a `searchType` field containing `content`). Other search tools, and tools that return secrets without taking a path, get through.

**Outside the hook**

- By default, `@file` mentions in your prompt do not run any hook, as the [Claude Code hooks documentation](https://code.claude.com/docs/en/hooks) states. The printed `permissions.deny` rules cover only the three names listed in them, and Claude Code describes this coverage as best effort. Its documentation describes shell command coverage for these rules for Bash, not PowerShell.
- The agent can change your settings or the hook itself if you approve the change or your permission mode allows it.
- If `node` is missing, or the hook times out, Claude Code lets the call through unless it supports `"onFailure": "block"`, which needs version 2.1.295 or later.

For real isolation, use operating system sandboxing, or keep secrets out of the folder the agent works in. The [Claude Code sandbox](https://code.claude.com/docs/en/sandboxing) runs on macOS, Linux and WSL2, not on native Windows. If a secret has already appeared in a conversation or a log, rotate it.

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start, and see [CHANGELOG.md](CHANGELOG.md) for what changed. For security problems, follow [SECURITY.md](SECURITY.md).

```bash
npm test
```

## License

MIT. See [LICENSE](LICENSE).

Made by [malik7mb7](https://malik7mb7.com/en/).
