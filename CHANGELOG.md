# Changelog

All notable changes to secrets-guard are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-11

### Added

- A Claude Code `PreToolUse` hook that blocks reading `.env` and key files through the Read, Edit, Grep, Bash, PowerShell, Monitor and MCP file and command tools.
- Checks for bash and PowerShell commands: a command that names a secret file is blocked unless it is on the list of commands that do not print the contents. Nested shells, interpreter one-liners and searches of whole folders are checked too.
- `--allow` and `--deny` options to change which files count as secret.
- `--print-config`, which prints the Claude Code settings for the installed copy, including `permissions.deny` rules for `.env`, `.env.local` and `.env.production`.
- Checks for here-strings (`bash <<< "..."`), file names given to `xargs` or a `read` loop on standard input, `dotglob` and `globdots`, nested backticks, links inside searched folders, and `du`, `tree` and `git ls-files` listings handed to a reader.
- Commands nested too deeply to follow, and lines with more than 1,000 commands, are blocked instead of being skipped or timing out.
- Wildcards are matched in one pass, so a pattern with many `*` cannot make the hook run until it times out.
- `env-doctor`, which compares `.env` with `.env.example` and reports key names and line numbers, giving only the line number for a name that could be part of a value or an access token, with `--strict` and `--json` output.
- PowerShell links are treated like copies: `New-Item` or `ni` with `-ItemType HardLink`, `SymbolicLink` or `Junction` is blocked when its target or value is a secret file. A secret name used only as the new link's own path is allowed.
- env-doctor applies the same name test to the example file, so a call with the two files swapped prints no token-shaped or encoded line from either file. Such names are given by line number (`missingExampleLines`, `exampleHiddenLines`). The hook refuses `env-doctor` when `--example` names a secret file.
- `file://` paths are percent-decoded before the check, so `%2Eenv` counts as `.env`.
- The values of `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_EDITOR`, `GIT_PAGER`, `EDITOR` and similar variables are checked as commands.
- git is run with `core.fsmonitor` turned off and an empty hooks folder.
- The CI workflow also runs on macOS. The README shows how to clone the tagged version.
