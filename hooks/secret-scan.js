#!/usr/bin/env node
// PostToolUse (Write/Edit/MultiEdit/NotebookEdit): scan the file Claude just wrote
// for strings that look like real credentials. Never blocks. On a match, tells
// Claude (additionalContext) so it removes them before committing. Reports line
// numbers only: the matched text is never echoed, so a real credential is not
// copied into the conversation or transcript. Silent and zero-token otherwise.
// Runs in-process via run-hook.js.

const fs = require("fs");

let input = {};
try {
  input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
} catch {}

const toolInput = input.tool_input || input.toolInput || {};
const file = String(toolInput.file_path || toolInput.notebook_path || "");
const skip = /\.(lock|min\.js|min\.css|map|woff2?|ttf|png|jpe?g|gif|ico|pdf|zip)$|(^|[\\/])(node_modules|\.git|vendor|dist)[\\/]/i;

if (file && !skip.test(file) && fs.existsSync(file)) {
  let text = "";
  try {
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size < 2_000_000) text = fs.readFileSync(file, "utf8");
  } catch {}
  const pattern = /(?:AKIA|ASIA)[0-9A-Z]{16}|sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{24,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[bpors]-[A-Za-z0-9-]{10,}|sntrys_[A-Za-z0-9_=+-]{20,}|cfut_[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}|hf_[A-Za-z]{34}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|-----BEGIN[A-Z0-9 ]*PRIVATE KEY/;
  if (text && pattern.test(text)) {
    const hits = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length && hits.length < 5; i++) {
      if (pattern.test(lines[i])) hits.push(`line ${i + 1}`);
    }
    if (hits.length) {
      const msg = `Possible secret written to ${file} at ${hits.join(", ")}. If any of these are real credentials, remove them and use an environment variable or an ignored local file instead.`;
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: msg } }) + "\n");
    }
  }
}
process.exit(0);
