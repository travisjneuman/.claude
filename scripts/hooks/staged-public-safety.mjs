#!/usr/bin/env node
// Safety gates only: inspect final index blobs, never working-tree file bodies.
import path from "node:path";
import { spawnSync } from "node:child_process";
import { TextDecoder } from "node:util";
import { isPlaceholderValue, loadPrivatePatterns } from "../public-output-safety.mjs";

function git(args, root) {
  const result = spawnSync("git", [...(root ? ["-C", root] : []), ...args], {
    encoding: null, maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error || result.status !== 0) throw new Error("Cannot read staged Git input; commit blocked.");
  return result.stdout;
}
let stageOrdinal = 0;
try {
  const root = git(["rev-parse", "--show-toplevel"]).toString("utf8").trim();
  const staged = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], root)
    .toString("utf8").split("\0").filter(Boolean);
  const index = new Map();
  for (const row of git(["ls-files", "--stage", "-z"], root).toString("utf8").split("\0").filter(Boolean)) {
    const match = /^(\d+) ([a-f0-9]+) ([0-3])\t([\s\S]+)$/.exec(row);
    if (!match || match[3] !== "0") throw new Error("Unresolved or unreadable index entry; commit blocked.");
    if (match[1] === "160000") throw new Error("Marketplace clone/gitlink content is not publishable; commit blocked.");
    index.set(match[4], { mode: match[1], blob: match[2] });
  }
  const ignored = new Set(git(["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"], root)
    .toString("utf8").split("\0").filter(Boolean));
  const privateRoots = new Set([
    "local", "agent-memory", "projects", "sessions", "session-env", "session-summaries",
    "shell-snapshots", "file-history", "todos", "tasks", "teams", "plans", "debug", "ide",
    "cache", "paste-cache", "image-cache", "downloads", "statsig", "telemetry", "usage-data",
    "logs", "backups", ".backups", ".archive", "security",
    "ssh", "seed-admin", "dev-mods", "spares", "state", "rm-guard", "cc-plugin-buddy", "chrome", "themes",
    ".worktrees", ".auto-claude", ".planning", ".vscode", ".idea", "node_modules",
  ]);
  const privateNames = new Set([
    ".credentials.json", ".credentials.lock", "credentials.json", "history.jsonl", ".mcp.json",
    ".env", ".env.local", ".env.production", "settings.local.json", "claude.local.md",
    ".claude.json", "last-session.md", ".netrc", ".npmrc", ".pypirc", "auth.json",
    "id_rsa", "id_ed25519", "id_ecdsa",
    "policy-limits.json", "remote-settings.json", "remote-settings.json.synced-at",
    "stats-cache.json", "mcp-needs-auth-cache.json", "installed_plugins.json",
    "known_marketplaces.json", "blocklist.json", "up-to-date-pins.json", ".mc-context.md",
  ]);
  const privateNamePatterns = [
    /^\.dev\.vars(?:\..*)?$/i,
    /^\.oauth_refresh\.lock/i,
    /^\.env\..*\.local$/i,
    /^\.claude-counts-stage-/i,
    /^service-account.*\.json$/i,
    /^policy-limits\.json\./i,
    /^security_warnings_state_.*\.json$/i,
  ];
  const privatePathPrefixes = [
    "rules/local/", "skills/synced/", "skills/.trash/",
    "plugins/cache/", "plugins/data/", "plugins/synced/", "plugins/store/", "plugins/.trash/",
  ];
  const privateExactPaths = new Set([
    "settings.json", "vscode/settings.json", "index/marketplace-catalog.json",
  ]);
  const blockedExtensions = /\.(?:pem|key|p8|p12|pfx|jks|db|sqlite[^/]*)$/i;
  const patternGate = loadPrivatePatterns(root);
  // Symmetric bounded quote matcher: closing quote matches opening quote,
  // capped on a single line (1..512 chars) and bounded prefix (0..40 chars) for
  // linear-time ReDoS safety, covering prefixed names like JWT_SECRET / access_token.
  const secretAssignment = /\b[A-Za-z0-9_]{0,40}(?:api[_-]?key|secret|password|token|credential|private[_-]?key)\b["']?\s*[:=]\s*(?:"([^"\r\n]{1,512})"|'([^'\r\n]{1,512})')/gi;
  // Source-reviewed instructional examples only: exact public path + literal.
  // Published status alone is not evidence that a credential is safe. These
  // synthetic/truncated examples never exempt settings, scripts or new paths;
  // the private-pattern and real-key-prefix gates still scan the full body.
  const publicPlaceholdersByPath = new Map([
    ["templates/api-project.md", new Set(["generate-with-openssl-rand-base64-64"])],
    ["templates/release-checklist-template.md", new Set(["[test-password]"])],
    ["docs/reference/checklists/automation-scripts.md", new Set(["sk-abc123..."])],
    ["skills/database-expert/references/vector-databases-for-ai-rag-workloads.md", new Set(["xxx"])],
    ["skills/devops-cloud/references/security-best-practices.md", new Set(["xxx"])],
    ["skills/react-native/references/testing.md", new Set(["password123"])],
    ["skills/seo-analytics-auditor/SKILL.md", new Set(["YOUR_TOKEN"])],
    ["skills/tech-debt-analyzer/references/debt_categories.md", new Set(["sk_live_abc123xyz789"])],
    ["skills/devex-sdk-design/SKILL.md", new Set(["api-key"])],
    ["skills/low-code-platforms/SKILL.md", new Set(["secure-password"])],
    ["skills/test-specialist/references/testing_patterns.md", new Set(["invalid.jwt.token"])],
    ["skills/agent-django-fastapi-expert/references/key-patterns.md", new Set(["secure_password_123", "password123"])],
    ["skills/codebase-documenter/assets/templates/API.template.md", new Set([
      "password123", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...", "YOUR_API_TOKEN",
    ])],
  ]);
  for (const [stageIndex, file] of staged.entries()) {
    stageOrdinal = stageIndex + 1;
    const fileLower = file.toLowerCase();
    const parts = fileLower.split("/");
    const base = path.posix.basename(file);
    if (fileLower.startsWith("plugins/marketplaces/")) throw new Error("Marketplace clone content is staged; commit blocked.");
    if (ignored.has(file) || privateExactPaths.has(fileLower) || privateRoots.has(parts[0]) ||
        privatePathPrefixes.some((prefix) => fileLower.startsWith(prefix)) ||
        blockedExtensions.test(base) ||
        parts.some((part) => privateNames.has(part) || privateNamePatterns.some((re) => re.test(part)))) {
      throw new Error("Private, ignored or temporary content is staged; commit blocked.");
    }
    const entry = index.get(file);
    if (!entry || !["100644", "100755", "120000"].includes(entry.mode)) throw new Error("Unreadable staged entry; commit blocked.");
    const body = git(["cat-file", "blob", entry.blob], root);
    // Known encoded image/archive data cannot be privacy-scanned as text. All
    // textual definitions (including .mjs/.ts/settings/.gitignore) scan in full.
    const binary = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|7z|mp[34]|wav|mov)$/i.test(base);
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(body); }
    catch {
      if (binary && entry.mode !== "120000") continue;
      throw new Error("Staged text is not readable UTF-8; commit blocked.");
    }
    if (text.includes("\0")) {
      if (binary && entry.mode !== "120000") continue;
      throw new Error("Staged text contains binary data; commit blocked.");
    }
    // A link's blob is its target. One that is absolute or climbs out of the
    // repository exists on the committing machine only and dangles everywhere else.
    if (entry.mode === "120000") {
      const target = text.trim();
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target.replace(/\\/g, "/")));
      if (path.posix.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target) || resolved === ".." || resolved.startsWith("../")) {
        throw new Error("Symlink to a path outside the repository is staged; commit blocked.");
      }
    }
    // patternGate already runs scanRealSecrets (plus private or built-in patterns).
    patternGate(text);
    for (const match of text.matchAll(secretAssignment)) {
      const value = match[1] ?? match[2];
      if (isPlaceholderValue(value) || publicPlaceholdersByPath.get(file)?.has(value)) continue;
      throw new Error("Potential credential in final staged content; commit blocked.");
    }
  }
  console.log("Staged marketplace, privacy, credential and ignored-file safety gates passed. No generation or tests run.");
} catch (error) {
  // Never emit filenames, patterns, source URLs, matched text or raw Git errors.
  const reason = /^(?:Private pattern gate blocked public content at line [0-9]+; refusing publication\.|Potential credential in final staged content; commit blocked\.|Symlink to a path outside the repository is staged; commit blocked\.|Marketplace clone(?:\/gitlink)? content is (?:staged|not publishable); commit blocked\.|Private, ignored or temporary content is staged; commit blocked\.|Staged text (?:is not readable UTF-8|contains binary data); commit blocked\.)$/.test(error.message) ? error.message : "Staged publication safety failed.";
  console.error(`COMMIT BLOCKED: ${reason} Staged entry ${stageOrdinal}. Review the index and private policy locally; do not bypass the hook.`);
  process.exitCode = 1;
}
