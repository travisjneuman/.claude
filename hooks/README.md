# Hooks

Hooks are small scripts Claude Code runs automatically at fixed moments: when a session starts, before or after a tool runs, when a session ends. Public defaults are wired in `settings.base.json` (merged with optional `local/settings.overlay.json` into the gitignored `settings.json` by `scripts/build-settings.mjs`) in exec form (`"command": "node"` plus an `args` list), so Claude Code starts Node directly and no shell per hook call; that needs Claude Code 2.1.139 or later, and on Windows it removes a Git Bash start from every tool call. They all go through `run-hook.js`, which honors `CLAUDE_CONFIG_DIR` (defaulting to `~/.claude`), finds the script (public `hooks/` first, then your private `local/hooks/`), picks the right interpreter on macOS, Linux, or Windows, and passes Claude Code's JSON through.

Up: [README](../README.md) · Not here: git hooks for this repo are in `scripts/hooks/` ([scripts/README.md](../scripts/README.md)); hook settings syntax is in [docs/CONFIGURATION.md](../docs/CONFIGURATION.md); private hooks go in `local/hooks/` ([local.example/README.md](../local.example/README.md)).

**Token cost** means text injected into Claude's context. Most hooks here cost zero: they either do their work silently or only speak up when something is wrong.

## Active hooks

| When | Hook | What it does, in plain terms | Tokens | Time |
| --- | --- | --- | --- | --- |
| Session start (background) | `session-start-pull.sh` | Once a day at most, fast-forward pulls `~/.claude`, the marketplace clones, and (optionally) your project repos. Never commits, pushes, or merges. Logs to `logs/pull-repos.log`. `/pull-repos` forces a pull. | 0 | 0 (async) |
| Session start *(optional overlay)* | `session-start-repo-health.sh` | Shipped in `hooks/`; wire in `local/settings.overlay.json` when you want a startup repo banner. Looks at local git state (no network) for `$CLAUDE_CONFIG_DIR` (`~/.claude`) and your project dirs, and prints a short banner only if a repo is behind, unpushed, dirty, diverged, or detached. Capped at 15 lines. | 0, or ~50–300 when something needs attention | ~0.1 s |
| Session start | `local-session-start.sh` *(private, optional)* | Whatever your private layer needs, e.g. exporting host path variables into Bash. | 0 by default | ~10 ms |
| Before Bash / PowerShell / Write / Edit / EnterWorktree / Agent | `guard.js` | Blocks a short list of footguns in Bash and PowerShell (and in commands started with the Monitor tool, which arrive as Bash calls): `rm -rf` on `/` or `~`, the PowerShell recursive force delete of a drive or home root, force push and `reset --hard` (unless the command carries `GUARD_APPROVED_FORCE=<owner>/<repo>`, the record of the user's approval for a repo they own), `git clean`, discarding all changes, `curl … \| sh` and `irm … \| iex`, disk formatting, destructive SQL, package publishing, AI attribution trailers, and writes to `.env`, `.dev.vars`, `.netrc`, credential, key, `.git/`, or `node_modules` files. Then, if your private layer has `local-pre-tool-use.py`, runs it for Bash/PowerShell/worktree/agent calls (a PowerShell command is passed to it under the tool name Bash) and relays its deny. Runs in-process. | 0 (a deny reason only when it blocks) | ~100–200 ms |
| After Write / Edit | `secret-scan.js` | Scans the file just written for things that look like real credentials (AWS, OpenAI/Anthropic/xAI/Google, Stripe, GitHub, GitLab, Slack, Sentry, Cloudflare, npm, PyPI, HuggingFace, DigitalOcean, SendGrid tokens, private keys). If found, tells Claude which lines (never the matched text) so it removes them before committing. Never blocks. | 0, or a short warning | ~5–20 ms (in-process) |
| Session end *(optional overlay; also run daily)* | `session-end-repo-health.sh` | Shipped in `hooks/`; invoked daily by `daily-maintenance.js` and optionally wired on `SessionEnd` in `local/settings.overlay.json`. Returns instantly and works in the background. For repos owned by `GITHUB_OWNERS`: commits any pending changes as a checkpoint (first listing any new link to an absolute path outside the repo in that clone's `.git/info/exclude`, since such a link exists on one machine only; skips mid-merge/rebase, conflicts, a checkout held by a build through `<git-dir>/checkout-hold`, or anything that looks like a secret), then pushes through `REPO_PUSH_COMMAND` if set, else `git push`. Nested repos first. Log: `logs/departure.log`. Does nothing when `GITHUB_OWNERS` is unset. | 0 | 0 (background) |
| After every response (Stop) | `daily-maintenance.js` | Checks a timestamp and exits in milliseconds, except once per 24 h per machine, when it starts a background job: counts which skills, agents, and slash commands the transcripts show were used (names and counts only) into `USAGE_DIR/<HOST>.json`, then runs the commit-everything sweep. Covers desktop sessions that stay open for days and never reach SessionEnd. | 0 | 0 (`async`: Claude never waits on it) |
| Status bar | `statusline.js` | Draws `model · effort · folder (branch) · context tokens · prompt-cache hit % (or "cold") · 5h/7d usage · cost` under the prompt. Reads `.git/HEAD` directly (no `git` subprocess). Rendered by the client, never sent to Claude. | 0 | <5 ms |

## Plugin hooks

`claude-security` (installed, **off by default**) adds hooks that run three scripts after every tool call and print a tip after each push, so it's enabled only when you run a security scan: `/plugin enable claude-security@claude-plugins-official`. The other enabled plugins add no hooks.

## Removed in the 2026-09 modernization, and why

| Hook | Why it went |
| --- | --- |
| `pre-bash-check.sh`, `pre-write-validate.sh` | Read `$CLAUDE_TOOL_INPUT`, which Claude Code never sets (input arrives as JSON on stdin), so they never blocked anything. Replaced by `guard.js`. |
| `prompt-context.sh` (every prompt) | Injected branch and last commit into every prompt. Claude Code already gives the model git status at session start, so this was pure repeated token cost. |
| `session-stop-summary.sh` + `session-start-context.sh` | Wrote a "last session" file after every turn and injected it into the next session, even in an unrelated project. `claude --continue` / `--resume` and `/handoff` do this properly. |
| `statusline.sh` | Read fields that don't exist in the status line JSON, so it showed "unknown". Replaced by `statusline.js`. |
| `gsd-*.js` (5 files) | GSD-specific hooks from the vendored GSD copy. Removed in v3.2.0 together with that copy. GSD itself (the `gsd-core` marketplace) has since been removed from the toolkit. |
| Auto-commit/push inside `_pull-all-repos.sh` | The background pull used to `git add -u`, commit, and push `~/.claude` on its own. That could sweep in-progress edits into a public push. Counts and indexes are now explicit source-refresh operations; neither a background pull nor a commit regenerates them. |

## Git hooks for this repo (`scripts/hooks/`)

Installed by `bash scripts/setup-hooks.sh` as thin wrappers, so updates arrive with a normal pull.

- **pre-commit:** blocks staged marketplace clones or gitlinks, and symlinks that point outside the repository; runs the public-safety gate (`local/public-safety-patterns.txt`, private); blocks obvious secrets and ignored private runtime files. No count/index generation, automatic staging, cross-repo writes, budget checks or tests. [Explicit source refresh](../docs/COUNT-PIPELINE.md) happens before publication, with visible failures and diff review.
- **commit-msg:** conventional commit format.
- **pre-push:** blocks non-fast-forward pushes to `main`/`master` and gitlinks or marketplace content in `HEAD`.

## Writing a hook

Read JSON from stdin (`tool_name`, `tool_input`, `cwd`, `hook_event_name`, …). To block a tool call, print `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}` and exit 0. To add context, use `additionalContext`. Keep SessionStart hooks fast (Claude's first reply waits for them) and put slow work behind `"async": true`. Reference: https://code.claude.com/docs/en/hooks
