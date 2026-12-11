# Changelog

All notable changes to secrets-guard are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A Claude Code `PreToolUse` hook that blocks reading `.env` and key files through the Read, Edit, Grep, Bash, PowerShell, Monitor and MCP file and command tools.
- Checks for bash and PowerShell commands: a command that names a secret file is blocked unless it is on the list of commands that do not print the contents. Nested shells, interpreter one-liners and searches of whole folders are checked too.
- `--allow` and `--deny` options to change which files count as secret.
- `--print-config`, which prints the Claude Code settings for the installed copy, including `permissions.deny` rules for `.env`, `.env.local` and `.env.production`.
- Checks for here-strings (`bash <<< "..."`), file names given to `xargs` or a `read` loop on standard input, `dotglob` and `globdots`, nested backticks, links inside searched folders, and `du`, `tree` and `git ls-files` listings handed to a reader.
- Commands nested too deeply to follow, and lines with more than 1,000 commands, are blocked instead of being skipped or timing out.
- Wildcards are matched in one pass, so a pattern with many `*` cannot make the hook run until it times out.
- `env-doctor`, which compares `.env` with `.env.example` and reports key names and line numbers, giving only the line number for a name that could be part of a value or an access token, with `--strict` and `--json` output.
