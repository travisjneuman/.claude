#!/usr/bin/env node
// PreToolUse guard for Bash, PowerShell, Write, Edit, and NotebookEdit (<=180 LOC).
// Low-ambiguity catastrophe guard for YOLO/bypassPermissions mode; fails open.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

let RAW = "";
function readInput() {
  try {
    RAW = fs.readFileSync(0, "utf8") || "";
    return JSON.parse(RAW || "{}");
  } catch {
    return {};
  }
}

function runLocalGuard(tool) {
  if (!["Bash", "PowerShell"].includes(tool)) return;
  let payload = RAW;
  if (tool === "PowerShell") {
    try { payload = JSON.stringify({ ...JSON.parse(RAW), tool_name: "Bash" }); } catch {}
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR)
    : path.join(os.homedir(), ".claude");
  const local = path.join(configDir, "local", "hooks", "local-pre-tool-use.py");
  if (!fs.existsSync(local)) return;
  const py = process.platform === "win32" ? "python" : "python3";
  const r = spawnSync(py, [local], { input: payload, encoding: "utf8", timeout: 9000 });
  const out = (r.stdout || "").trim();
  if (out.includes('"permissionDecision"')) {
    process.stdout.write(out + "\n");
    process.exit(0);
  }
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${reason} If this is intended, ask the user to run it themselves.`,
      },
    }) + "\n",
  );
  process.exit(0);
}

function stripHeredocs(cmd) {
  return cmd
    .replace(/(<<-?\s*['"]?(\w+)['"]?[^\r\n]*)\r?\n(?:[\s\S]*?\r?\n)?[ \t]*\2(?=[ \t]*(?:\r?\n|$))/g, "$1")
    .replace(/(@(['"])[ \t]*)\r?\n(?:[\s\S]*?\r?\n)?\2@/g, "$1");
}

const CMD_START = String.raw`(?:^|(?:&&|\|\||[;&|\n])\s*)(?:(?:sudo|command|env)\s+|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:[\w./~:\\-]*[/\\])?`;
const GIT_VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s;&|]+)`;
const GIT = String.raw`${CMD_START}git(?:\.exe)?(?:\s+(?:-[Cc]\s+${GIT_VALUE}|--(?:git-dir|work-tree|namespace)\s+${GIT_VALUE}|--[A-Za-z][A-Za-z-]*(?:=${GIT_VALUE})?|-[pP]))*`;
const git = (rest) => new RegExp(GIT + rest, "gi");

const RM_ROOT = new RegExp(
  String.raw`${CMD_START}rm\s+(?=(?:-\S+\s+)*(?:-[a-zA-Z]*[rR]|--recursive\b))(?=(?:-\S+\s+)*(?:-[a-zA-Z]*f|--force\b))` +
    String.raw`(?:-\S+\s+)+["']?(?:/|~|\$HOME|\$\{HOME\})/?\*?["']?/?\*?(?=\s|$|[;|&)])`,
);
const T3_USERDATA_MUT = new RegExp(
  String.raw`(?:${CMD_START}(?:rm|mv|cp|truncate|sqlite3|dd|chmod|chown|ln|tee|Remove-Item|Move-Item|Copy-Item|Set-Content|Clear-Content|del|rd|rmdir)(?:\.exe)?\b[^;&|\n]*?\.t3[/\\]userdata\b|>{1,2}\s*['"]?[^\s;&|\n'"]*\.t3[/\\]userdata\b)`,
  "i",
);
const CF_DESTRUCTIVE = new RegExp(
  String.raw`${CMD_START}(?:(?:npx|bunx|pnpx|npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?\s+(?:exec\s+|run\s+)?)?(?:[\w./~:\\-]*[/\\])?(?:wrangler|cloudflared|cloudflare|cf)(?:\.(?:cmd|exe|ps1))?\b[^;&|\n]*\b(?:delete|destroy|purge|upgrade|billing|subscribe|subscriptions)\b`,
  "i",
);
const SECRET_PRINT = new RegExp(
  String.raw`${CMD_START}(?:cat|head|tail|less|more|bat|nl|od|xxd|hexdump|strings|base64|type|Get-Content|gc)\b[^;&|\n]*(?:^|[\s/\\'"=])(?:cloudflare[/\\]config[/\\]default\.json|\.wrangler[/\\]config[/\\]default\.toml)(?=$|[\s'"&|;)` + "`])",
  "i",
);

const BASH_RULES = [
  [RM_ROOT, "Recursive force delete of a filesystem or home root is blocked."],
  [T3_USERDATA_MUT, "Direct write/delete on ~/.t3/userdata is blocked."],
  [CF_DESTRUCTIVE, "Cloudflare destructive delete/destroy/purge or paid activation is blocked."],
  [SECRET_PRINT, "Direct printing of Cloudflare/Wrangler credential files is blocked."],
  [git(String.raw`\s+push\b[^\n;&|]*?\s(?:--force(?:-if-includes)?(?![\w-])|-[a-zA-Z0-9]*f[a-zA-Z0-9]*(?![\w-])|["']?\+[^\s"'])`), "Force push is blocked.", "approvable"],
  [git(String.raw`\s+push\b[^\n;&|]*\s--force-with-lease(?![\w-])`), "Force push (with lease) is blocked.", "approvable"],
  [git(String.raw`\s+reset\b[^\n;&|]*?\s--hard(?![\w-])`), "git reset --hard discards work and is blocked.", "approvable"],
  [git(String.raw`\s+clean\b[^\n;&|]*(?:\s+-[a-zA-Z]*[fdx]|\s+--force\b)`), "git clean deleting files is blocked.", "approvable"],
  [git(String.raw`\s+(checkout|restore)\s+(--\s+)?(\.|:\/)(\s|$)`), "Discarding all working-tree changes is blocked."],
  [/\bchmod\s+-R\s+777\b/, "chmod -R 777 is blocked."],
  [/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b/, "Piping a download straight into a shell is blocked; download, inspect, then run."],
  [/\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, "Destructive SQL is blocked."],
  [/\bdocker\s+system\s+prune\s+(-a|--all)\b/, "docker system prune -a is blocked."],
  [/\b(npm|yarn|pnpm)\s+publish\b/, "Package publishing is blocked."],
];

const PS_ROOT = String.raw`["']?(?:~|\$HOME|\$env:USERPROFILE|\$env:HOMEPATH|\$env:SystemDrive|[A-Za-z]:|/)[\\/]?\*?["']?(?=\s|$|[;|&)])`;
const POWERSHELL_RULES = [
  [new RegExp(String.raw`${CMD_START}(?:Remove-Item|ri|rm|rmdir|rd|del|erase)(?:\.exe)?\b(?=[^\n;|&]*\s-r(?:ec(?:urse)?)?\b)(?=[^\n;|&]*\s-fo(?:rce)?\b)[^\n;|&]*?\s${PS_ROOT}`, "i"), "Recursive force delete of a drive or home root is blocked."],
  [new RegExp(String.raw`${CMD_START}(?:rd|rmdir)\s+/s\b[^\n;|&]*?\s${PS_ROOT}`, "i"), "Recursive delete of a drive or home root is blocked."],
  [/\b(?:iwr|irm|curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i, "Piping a download straight into Invoke-Expression is blocked."],
  [/\b(?:Format-Volume|Clear-Disk|Initialize-Disk)\b/i, "Disk formatting commands are blocked."],
];

const APPROVED_FORCE_RE = /(?:(?:^|[\s;&|])GUARD_APPROVED_FORCE=|\$env:GUARD_APPROVED_FORCE\s*=\s*['"]?)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=['"]?(?:$|[\s;&|)]))/gi;
const GIT_C_RE = /\s-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g;
const GITHUB_SLUG_RE = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i;
const ATTRIBUTION = /Co-Authored-By:\s*(Claude|Codex|ChatGPT|OpenAI|Anthropic|Gemini|Copilot|AI\b|.*noreply@(?:anthropic|openai)\.com)/i;

function resolveOriginSlug(gitPrefix, baseCwd) {
  let cwd = baseCwd || process.cwd();
  for (const m of gitPrefix.matchAll(GIT_C_RE)) {
    const raw = (m[1] || m[2] || m[3]).replace(/^~(?=$|[\\/])/, os.homedir());
    cwd = path.resolve(cwd, raw);
  }
  try {
    const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const sm = GITHUB_SLUG_RE.exec(url);
    return sm ? `${sm[1]}/${sm[2].replace(/\.git$/i, "")}`.toLowerCase() : null;
  } catch { return null; }
}

function checkShell(input, powershell) {
  const raw = String(input.tool_input?.command || "");
  if (!raw) return;
  if (/\bgit\b[\s\S]*\bcommit\b/.test(raw) && ATTRIBUTION.test(raw)) deny("AI attribution trailers in commit messages are not allowed.");
  const cmd = stripHeredocs(raw);
  const baseCwd = String(input.cwd || input.tool_input?.cwd || process.cwd());
  const approvedSlugs = new Set([...cmd.matchAll(APPROVED_FORCE_RE)].map((m) => m[1].replace(/\.git$/i, "").toLowerCase()));
  for (const [re, reason, approvable] of BASH_RULES) {
    if (approvable) {
      for (const m of cmd.matchAll(re)) {
        const slug = resolveOriginSlug(m[0], baseCwd);
        if (!slug || !approvedSlugs.has(slug)) deny(`${reason} (Requires inline GUARD_APPROVED_FORCE=<owner>/<exact-repo>.)`);
      }
    } else if (re.test(cmd)) {
      deny(reason);
    }
  }
  if (powershell) {
    for (const [re, reason] of POWERSHELL_RULES) if (re.test(cmd)) deny(reason);
  }
}

const PROTECTED_WRITE = [
  [/(^|\/)\.env(\.(local|production|staging|development|test)(\.local)?)?$/i, "Environment files hold secrets; edit them manually."],
  [/(^|\/)\.dev\.vars(\.[^/]+)?$/i, "Local dev secret files must be edited manually."],
  [/(^|\/)(\.?credentials|service-account[^/]*|[^/]*-credentials|auth)\.json$/i, "Credential files must not be modified by automation."],
  [/(^|\/)cloudflare\/config\/default\.json$/i, "Cloudflare CLI auth file must not be modified by automation."],
  [/(^|\/)\.wrangler\/config\/default\.toml$/i, "Wrangler CLI auth file must not be modified by automation."],
  [/(^|\/)\.t3\/userdata(\/|$)/i, "Live T3 userdata directory must not be modified directly by automation."],
  [/(^|\/)\.netrc$/i, "Credential files must not be modified by automation."],
  [/(^|\/)\.git\//i, "Files inside .git/ are managed by git."],
  [/(^|\/)node_modules\//i, "node_modules is managed by the package manager."],
  [/(^|\/)\.(ssh|gnupg)\//i, "SSH/GPG directories must be managed manually."],
  [/(^|\/)(id_rsa|id_ed25519|id_ecdsa)[^/]*$|\.(pem|key|p8|p12|pfx|jks)$/i, "Private key files must not be modified by automation."],
];

function checkWrite(input) {
  const p = String(input.tool_input?.file_path || input.tool_input?.notebook_path || "").replace(/\\/g, "/");
  if (!p) return;
  for (const [re, reason] of PROTECTED_WRITE) if (re.test(p)) deny(`${reason} (${p})`);
}

const TOOL_ALIASES = { run_terminal_command: "Bash", spawn_subagent: "Task" };
function normalize(input) {
  if (input.tool_name || !input.toolName) return input;
  const normalized = { ...input, tool_name: TOOL_ALIASES[input.toolName] || input.toolName, tool_input: input.toolInput || {} };
  RAW = JSON.stringify(normalized);
  return normalized;
}

const input = normalize(readInput());
const tool = input.tool_name || "";
if (tool === "Bash") checkShell(input, false);
else if (tool === "PowerShell") checkShell(input, true);
else if (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") checkWrite(input);
runLocalGuard(tool);
process.exit(0);
