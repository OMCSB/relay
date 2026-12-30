# relay

relay is a personal CLI that wraps Claude Code, Codex CLI and Antigravity CLI (`agy`) across several accounts. It provides:

- **Accounts:** run any CLI on any of your accounts, each kept in its own config folder.
- **One set of instructions:** a single global instructions file, linked into every account.
- **Usage:** one table showing the remaining quota for every account.
- **Takeover:** when a Claude session hits its limit, relay offers to continue the task on another account or tool. It always asks first.
- **Attribution log:** which provider, account, model and agent handled each step.
- **Roles:** subagents and an orchestrator defined once, then generated in each tool's own format.

## Requirements

- Node 26 or later
- Any of the CLIs you want relay to manage: `claude`, `codex`, `agy`

## Install

```sh
git clone https://github.com/OMCSB/relay.git
cd relay
npm install      # also builds dist/
npm link         # puts `relay` on your PATH
```

The step log needs the Claude Code plugin, which this repo also ships. In Claude Code:

```
/plugin marketplace add OMCSB/relay
/plugin install relay@relay
```

The plugin logs each step to `~/.relay/log/steps.jsonl` and adds the `/handover` skill. It stores no prompts, tool inputs or tool outputs.

## Quick start

```sh
relay account add claude default     # the account in ~/.claude
relay account add claude work        # a second login in ~/.claude-work
relay account add codex default
relay account add agy default
relay sync                           # link shared files into every account
relay usage                          # quota for every account
relay run work                       # start Claude Code on the "work" account
```

`relay account add` prints the login command for the new account. A `default` account uses the CLI's standard folder, and any other name gets `~/.<cli>-<name>`.

## Commands

| Command | What it does |
|---|---|
| `relay [run [account] [--resume] [-- args...]]` | Start a CLI on an account. With no account, starts the orchestrator's account, otherwise `claude/default`. `--resume` continues the latest session in the current folder (native resume for Claude to Claude, context prompt otherwise). Arguments after `--` go to the CLI. A Claude run with no extra arguments offers takeover when it stops at a limit. |
| `relay chat [account]` | Open the full-screen terminal chat UI for a Claude orchestrator account (defaults to the orchestrator's account, otherwise `claude/default`). |
| `relay context [dir]` | Link shared project memory and print recent sessions for `dir` (default: current folder). |
| `relay account list` | List accounts. |
| `relay account add <claude\|codex\|agy> <name>` | Add an account, create its folder and sync it. |
| `relay sync` | Link the shared instructions and Claude files into every account, and regenerate role subagents and the routing block. |
| `relay usage [--watch]` | Show 5-hour and 7-day quota for every account. `--watch` refreshes every 5 s. |
| `relay log [--session <id>] [--all]` | Show the step timeline for the latest session (or the given one), following resumed and forked sessions. |
| `relay role list` | List roles. |
| `relay role add <name> <provider> <model> <purpose...>` | Add a role. Flags: `--effort e`, `--tools A,B`, `--read-only`, `--account id`. |
| `relay role edit <name> <field> <value...>` | Change `purpose`, `model`, `effort`, `tools`, `account` or `read-only` (`on`/`off`). An empty value (`""`) clears `effort`, `tools` or `account`. |
| `relay role remove <name>` | Remove a role. |
| `relay role assign <name> <account> [fallback...]` | Make a role the orchestrator, running on `<account>`, with an ordered fallback list. |
| `relay exec <role>` | Run a role once, non-interactively, with the task read from stdin. Generated wrapper subagents call this. |

An account is referred to as `provider/name` (for example `codex/default`). A bare name works when it is unambiguous. For `relay run`, a bare name shared by several providers means the Claude account.

## Takeover

When a Claude session started by `relay run` ends on a usage limit, or after you run `/handover`, relay shows a menu:

- **another Claude account:** the same conversation resumes there;
- **Codex or Antigravity:** relay starts a new session there with a handover note (goal, plan, progress, next steps);
- **wait:** relay shows when the current limit resets.

Nothing moves until you choose. Every takeover is recorded in the step log. If an orchestrator is set, its fallback list orders the menu.

## Roles

A role names a model on a provider and says what it is for. One role can be the orchestrator. Example:

```sh
relay role add lead claude opus --effort medium "Planning, orchestration and final acceptance."
relay role assign lead claude/default claude/work codex/default agy/default
relay role add scout agy gemini-helium-low --read-only "Bulk repo scouting. Return a digest only."
relay role add deep-review codex gpt-6.2-sol --effort high --read-only "Review large or risky diffs."
relay role add small-review claude sonnet --tools Read,Grep,Glob --read-only "Review small diffs."
```

`relay sync` (run automatically by every `relay role` command) generates a subagent per role for each tool among the orchestrator's account and fallback accounts:

| Orchestrator tool | Files | Role on the same tool | Role on another tool |
|---|---|---|---|
| Claude | `~/.claude/agents/<role>.md` | native subagent | wrapper |
| Codex | `<codex dir>/agents/<role>.toml` | native subagent | wrapper |
| Antigravity | `<agy dir>/config/agents/<role>.md` | wrapper | wrapper |

A wrapper is a small subagent that passes its task to `relay exec <role>` and returns the answer unchanged. Wrappers need no extra plugins or MCP servers, only the CLIs. Antigravity agent files can only name model tiers, so every Antigravity role goes through `relay exec`, which can pin the exact model.

`relay exec` runs:

| Provider | Command | Read-only |
|---|---|---|
| Claude | `claude -p --model <m>` | `--permission-mode plan` |
| Codex | `codex exec -m <m>` | `-s read-only` |
| Antigravity | `agy --model <m> --print=<task>` | `--mode plan` |

relay also writes a Routing block into the global instructions. It names the orchestrator and lists every role and your routing notes. The block applies to whichever agent is acting as orchestrator, including after a takeover.

Generated files carry a `relay:generated` marker. relay only overwrites or deletes files with that marker, so hand-written agents with the same name are left alone and reported as `skipped`.

## Configuration

Everything lives in `~/.relay/` (or `$RELAY_HOME`):

| Path | Contents |
|---|---|
| `relay.json` | Accounts, roles, routing notes and settings |
| `global/AGENTS.md` | The master instructions. Every account links to it (as `AGENTS.md`, or `GEMINI.md` for Antigravity). Seeded from `~/.claude/AGENTS.md` on first sync. |
| `usage/` | Cached quota per account |
| `log/steps.jsonl` | The step log |
| `handovers/` | Handover notes (mode 0600) |

`relay.json` example:

```json
{
  "accounts": [
    { "provider": "claude", "name": "default", "dir": "/Users/you/.claude" },
    { "provider": "codex", "name": "default", "dir": "/Users/you/.codex" }
  ],
  "warnPercent": 90,
  "shareProjects": false,
  "roles": [
    { "name": "lead", "purpose": "Planning and acceptance.", "provider": "claude", "model": "opus",
      "orchestrator": true, "account": "claude/default", "fallback": ["codex/default"] }
  ],
  "routingNotes": ["Never silently substitute agents or models."]
}
```

- `warnPercent`: the usage level at which `relay usage` marks a window with `!`.
- `shareProjects`: also link Claude's `projects/` folder (conversation history) between Claude accounts.
- `routingNotes`: free-text bullets added to the Routing block. Edit them in `relay.json` directly, then run `relay sync`.

Claude accounts other than the one in `~/.claude` share its `CLAUDE.md`, `settings.json`, `agents`, `skills` and `plugins` through links. Before replacing an existing file or folder with a link, relay shows what is there and asks. It keeps a backup ending `.relay-bak-<timestamp>`.

## Limits

- Takeover only watches Claude sessions. A Codex or Antigravity orchestrator gets no takeover menu.
- Under Codex's sandbox, a Codex orchestrator calling an Antigravity role needs you to approve the escalation, because `agy` opens a local port.
- Antigravity accounts other than `default` are not supported yet.

## Development

```sh
npm test            # node --test
npm run typecheck
npm run build
```
