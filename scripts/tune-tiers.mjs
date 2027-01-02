#!/usr/bin/env node
// Weekly tier tuning from real usage.
//
//   node scripts/tune-tiers.mjs --usage-dir <dir> [--hosts <a,b,c>] [--report <file.md>] [--apply] [--move-agents]
//
// Options take "--flag value" or "--flag=value". Unknown, repeated or incomplete options
// and a usage folder that can't be read stop the run before anything else (exit 2).
//
// Reads every <HOST>.json written by hooks/daily-maintenance.js, totals the last
// 30 days, and adjusts what is always visible to Claude:
//   - core skills / commands unused for 30 days become name-only
//     (only when every host's own history covers the 30 days, see Host coverage;
//     toolkit-router and core-workflow stay);
//   - then skills / commands used >= 3 times become core (full description listed), most
//     used first, equal counts by name, until the cap is reached;
//   - agents are reported, and moved only with --move-agents: core agents unused for 30
//     days become agent-<name> skills; agent-<name> skills used >= 3 times become core
//     agents (agents/<name>.md). The agent file's own frontmatter is kept beside the
//     skill (agent-frontmatter.yml) and restored on promotion, so a move loses nothing.
//     A move never overwrites a file that is already at its destination.
//     Only skills that run as a subagent (`context: fork` + `agent:`) count as agents;
//     other agent-* skills (agent-browser, agent-desktop, ...) are tuned as skills.
// Only the public inventory (scripts/count-inventory.mjs) is tuned: never linked, ignored or
// private entries, nor ones that are switched off or that only the user can invoke.
// Host coverage: "unused" is only provable when every host's counts are current and reach back
// over the whole window. Each host is judged on its own days, never on the oldest host's: its
// first recorded UTC day must be on or before the window's first day. Days without use are not
// recorded, so a host that was idle back then waits too. A host with a shorter history, whose
// last scan is over 7 days old, whose file is unreadable, malformed, duplicated or
// names another host, which is named in --hosts but has no file, or which has a file but is
// not in --hosts, holds back every demotion. Without --hosts only hosts that already have a
// file can be judged. Promotions need no full coverage: counts only grow. A file that fails
// validation adds nothing to the totals.
// Caps: 30 core skills, 12 core commands, 12 core agents. After applying, the index
// is regenerated and the context budgets checked; if either fails, every change
// is undone. Without --apply it only reports. Each reported change carries what really
// happened to it: suggested, applied, reverted, failed, not attempted, or incomplete (could
// not be fully undone). Exit 1 = reverted or failed, 3 = something could not be restored.
// The report names hosts and whatever the usage files name: keep it out of public files.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { collectCore, compare } from "./count-inventory.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stop = (code, message) => { console.error(message); process.exit(code); };

// ---- options ----
const USAGE = "usage: tune-tiers.mjs --usage-dir <dir> [--hosts a,b,c] [--report file] [--apply] [--move-agents]";
function readOptions() {
  const { values, tokens } = parseArgs({
    strict: true, allowPositionals: false, tokens: true,
    options: {
      "usage-dir": { type: "string" }, hosts: { type: "string" }, report: { type: "string" },
      apply: { type: "boolean" }, "move-agents": { type: "boolean" },
    },
  });
  const seen = new Set();
  for (const t of tokens) {
    if (t.kind !== "option") throw new Error("unexpected argument --");
    if (seen.has(t.name)) throw new Error(`--${t.name} given more than once`);
    seen.add(t.name);
    if (typeof t.value === "string" && !t.value.trim()) throw new Error(`--${t.name} needs a value`);
  }
  if (!values["usage-dir"]) throw new Error("--usage-dir is required");
  const hosts = values.hosts === undefined ? [] : values.hosts.split(",").map((h) => h.trim());
  // A host name is also a file name (<HOST>.json).
  const bad = hosts.find((h) => !h || /[\\/:*?"<>|\x00-\x1f\x7f]/.test(h));
  if (bad !== undefined) throw new Error(`--hosts has ${bad ? "an invalid" : "an empty"} name`);
  if (new Set(hosts.map((h) => h.toLowerCase())).size !== hosts.length) throw new Error("--hosts names a host twice");
  return { usageDir: values["usage-dir"], expectedHosts: hosts, reportFile: values.report || "", apply: !!values.apply, moveAgents: !!values["move-agents"] };
}
let options;
try { options = readOptions(); } catch (e) { stop(2, `${e.message}\n${USAGE}`); }
const { usageDir, expectedHosts, reportFile, apply, moveAgents } = options;

const DAY = 864e5, WINDOW = 30, MIN = 3, STALE_DAYS = 7, PINNED = new Set(["toolkit-router", "core-workflow"]);
const CAP = { skills: 30, commands: 12, agents: 12 };
const KINDS = ["skills", "agents", "commands"];
// True for anything at the path, a dangling link included.
const exists = (p) => {
  try { fs.lstatSync(p); return true; } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return false; throw e; }
};
// Normalise CRLF: a Windows checkout would otherwise fail every frontmatter match below.
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n") : "");

// ---- usage ----
const today = new Date();
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const cutoff = isoDay(today - WINDOW * DAY);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && isoDay(s) === s;
const hostKey = (h) => h.toLowerCase();

// What hooks/daily-maintenance.js writes: { host, lastScan (ms), retentionDays,
// days: { "YYYY-MM-DD": { skills, agents, commands: { name: count } } } }.
// Returns the first problem, or "" when the whole file is valid.
function schemaError(d, fileHost) {
  if (!isObject(d)) return "not a usage object";
  if (typeof d.host !== "string" || hostKey(d.host) !== hostKey(fileHost)) return "its host does not match the file name";
  if (!isCount(d.lastScan) || d.lastScan < Date.UTC(2020, 0)) return "lastScan is not a time in milliseconds";
  if (d.lastScan > today.getTime() + DAY) return "lastScan is in the future";
  if (!isCount(d.retentionDays) || d.retentionDays === 0) return "retentionDays is not a positive whole number";
  if (!isObject(d.days)) return "days is not an object";
  const lastDay = isoDay(today.getTime() + DAY);
  for (const [day, bucket] of Object.entries(d.days)) {
    if (!isDay(day)) return "days has a key that is not a YYYY-MM-DD date";
    if (day > lastDay) return `day ${day} is in the future`;
    if (!isObject(bucket)) return `day ${day} is not an object`;
    for (const kind of KINDS) {
      if (!isObject(bucket[kind])) return `day ${day} has no valid ${kind} counts`;
      for (const [name, count] of Object.entries(bucket[kind])) {
        if (!name.trim() || !isCount(count)) return `day ${day} has an invalid ${kind} count`;
      }
    }
  }
  return "";
}
// Whole days since a host's first recorded UTC day; 0 when it has recorded none.
// At least WINDOW exactly when that day is on or before the cutoff.
const historyDays = (first) => (first ? Math.max(0, Math.floor((today - new Date(first)) / DAY)) : 0);
// A host's counts are complete only up to its last scan, and only as far back as its own days go.
function hostCoverage(d, first) {
  const age = Math.max(0, Math.floor((today - d.lastScan) / DAY));
  const seen = `last scan ${isoDay(d.lastScan)}, ${age}d ago`;
  const since = first ? `history since ${first}` : "no recorded days";
  const problems = [];
  if (today - d.lastScan > STALE_DAYS * DAY) problems.push("STALE");
  if (d.retentionDays < WINDOW) problems.push(`INCOMPLETE (keeps only ${d.retentionDays} of ${WINDOW} days)`);
  if (historyDays(first) < WINDOW) problems.push(`SHORT HISTORY (needs a recorded day on or before ${cutoff})`);
  return { note: `${problems.join(", ") || "current"}: ${seen}, ${since}`, ok: problems.length === 0 };
}

let usageFiles;
try { usageFiles = fs.readdirSync(usageDir).filter((f) => f.endsWith(".json")).sort(compare); }
catch (e) { stop(2, `--usage-dir can't be read (${e.code || "unknown error"})\n${USAGE}`); }
// No prototype: a usage name such as "constructor" must start from no count.
const totals = Object.fromEntries(KINDS.map((k) => [k, Object.create(null)]));
const hosts = [];    // hosts whose counts are in the totals
const spans = [];    // days of history of each of those hosts
const coverage = []; // one { host, note, ok } per host file or expected host
const fileHosts = usageFiles.map((f) => f.slice(0, -".json".length));
for (const [i, host] of fileHosts.entries()) {
  const reject = (note) => coverage.push({ host, note: `${note}; not counted`, ok: false });
  if (fileHosts.filter((h) => hostKey(h) === hostKey(host)).length > 1) { reject("DUPLICATE: more than one file for this host"); continue; }
  if (expectedHosts.length && !expectedHosts.some((h) => hostKey(h) === hostKey(host))) { reject("UNEXPECTED: not in --hosts"); continue; }
  let d;
  try { d = JSON.parse(fs.readFileSync(path.join(usageDir, usageFiles[i]), "utf8")); }
  catch (e) { reject(`UNREADABLE: ${e.code || "not valid JSON"}`); continue; }
  const error = schemaError(d, host);
  if (error) { reject(`INVALID: ${error}`); continue; }
  hosts.push(host);
  const first = Object.keys(d.days).sort()[0] || "";
  spans.push(historyDays(first));
  coverage.push({ host, ...hostCoverage(d, first) });
  for (const [day, bucket] of Object.entries(d.days)) {
    if (day < cutoff) continue;
    for (const k of KINDS) for (const [n, c] of Object.entries(bucket[k])) totals[k][n] = (totals[k][n] || 0) + c;
  }
}
for (const h of expectedHosts) if (!fileHosts.some((f) => hostKey(f) === hostKey(h))) coverage.push({ host: h, note: "MISSING: no usage file", ok: false });

const gaps = coverage.filter((c) => !c.ok).map((c) => c.host);
// Shown in the report only; each host's own span is already part of its coverage.
const shortestSpan = spans.length ? Math.min(...spans) : 0;
const hasData = hosts.length > 0;
const canDemote = hasData && gaps.length === 0;
// Commands and skills share one namespace in the Skill tool; count both sources.
const used = (n) => (totals.skills[n] || 0) + (totals.commands[n] || 0);

// ---- current state ----
const tiersPath = path.join(root, "index/tiers.json");
let inventory, tiers, overrides;
try {
  ({ inventory } = collectCore(root));
  tiers = JSON.parse(read(tiersPath));
  for (const k of ["core_skills", "core_commands"]) {
    if (!Array.isArray(tiers?.[k]) || tiers[k].some((n) => typeof n !== "string")) throw new Error(`index/tiers.json: ${k} is not a list of names`);
  }
  overrides = JSON.parse(read(path.join(root, "settings.base.json"))).skillOverrides || {};
} catch (e) { stop(1, `toolkit state can't be read, nothing changed: ${e.message}`); }

// The closing --- must be a line of its own: "---x" or "----" inside the block does not end it.
const FRONTMATTER = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/;
const frontmatterOf = (file) => read(path.join(root, file)).match(FRONTMATTER)?.[1] || "";
// "Switched off" is a skillOverrides choice; only-the-user is that or disable-model-invocation.
const isOff = (n) => Object.hasOwn(overrides, n) && ["off", "user-invocable-only"].includes(overrides[n]);
const isManual = (fm) => /^disable-model-invocation:[ \t]*["']?true\b/im.test(fm);
// The index lists a skill or agent by its frontmatter name; one that differs from its path can't be tuned by path.
const nameMatches = (n, fm) => {
  const name = (fm.match(/^name:[ \t]*(.*)$/m)?.[1] || "").trim().replace(/^["']|["']$/g, "");
  return !name || name === n;
};
const baseName = (file) => path.posix.basename(file, ".md");
const skills = inventory.skills.filter((f) => f.split("/").length === 3)
  .map((f) => ({ n: f.split("/")[1], fm: frontmatterOf(f) }))
  .filter(({ n, fm }) => nameMatches(n, fm) && !isOff(n) && !isManual(fm));
const commandNames = inventory.commands.filter((f) => !isOff(baseName(f)) && !isManual(frontmatterOf(f))).map(baseName);
const coreAgents = inventory.agents.map(baseName);
const tunableAgents = inventory.agents.filter((f) => nameMatches(baseName(f), frontmatterOf(f))).map(baseName);
// The agent- prefix alone proves nothing: agent-browser and agent-desktop are tool skills.
// A real agent entry runs as its own subagent, as agentToSkill() writes it.
const isAgentEntry = ({ n, fm }) => n.startsWith("agent-") && /^context:[ \t]*["']?fork\b/m.test(fm) && /^agent:[ \t]*\S/m.test(fm);
const agentSkills = skills.filter(isAgentEntry).map(({ n }) => n.slice("agent-".length));
const plainSkills = skills.filter((s) => !isAgentEntry(s)).map(({ n }) => n);

// ---- plan ----
// state: suggested until something is really written; see the header for the others.
const STATES = ["applied", "suggested", "reverted", "failed", "not attempted", "incomplete"];
const changes = [];  // { kind: "tier" | "agent", text, state }
const held = [];     // demotions not proposed because host coverage is incomplete
const notes = [];    // other entries left as they are, and why
const failures = [];
const plan = (kind, text) => { const c = { kind, text, state: "suggested" }; changes.push(c); return c; };
const ranked = (names, uses) => names.filter((n) => uses(n) >= MIN).sort((a, b) => uses(b) - uses(a) || compare(a, b));

// Demote first, so a freed place can go to a used entry in the same run.
function planTier(kind, current, tunable, candidates, cap) {
  const core = new Set(current);
  for (const n of [...core]) {
    if (!tunable.includes(n)) { notes.push(`${kind} ${n}: core, but not in the public inventory, switched off or user-only; still takes a place`); continue; }
    if (!hasData || PINNED.has(n) || used(n) > 0) continue;
    if (!canDemote) { held.push(`${kind} ${n}`); continue; }
    core.delete(n);
    plan("tier", `${kind} ${n}: core → name-only (unused ${WINDOW}d)`);
  }
  for (const n of ranked(candidates.filter((c) => !core.has(c)), used)) {
    if (core.size >= cap) { notes.push(`${kind} ${n}: ${used(n)} uses, but all ${cap} core places are taken`); continue; }
    core.add(n);
    plan("tier", `${kind} ${n}: name-only → core (${used(n)} uses)`);
  }
  return core;
}
const newCoreSkills = planTier("skill", tiers.core_skills, skills.map(({ n }) => n), plainSkills, CAP.skills);
const newCoreCommands = planTier("command", tiers.core_commands, commandNames, commandNames, CAP.commands);

// agents: moved only with --move-agents. A move changes what every user of the public
// repo gets, and the website build reads the agent list from counts.json, so a move
// also needs a count refresh (docs/COUNT-PIPELINE.md). Without the flag: report only.
const agentFile = (n) => path.join(root, "agents", `${n}.md`);
const skillDir = (n) => path.join(root, "skills", `agent-${n}`);
const skillFile = (n) => path.join(skillDir(n), "SKILL.md");
// An agent file's own frontmatter (tools, memory, background, omitClaudeMd, ...) has no
// equivalent in a skill, so it is kept beside the skill and put back on promotion.
const sidecar = (n) => path.join(skillDir(n), "agent-frontmatter.yml");
// Why a move can't happen, or "". Looks at the disk, not the inventory: a private, ignored
// or linked file at the destination is not ours to replace either.
function demotionBlocked(n) {
  if (isOff(`agent-${n}`)) return `agent-${n} is switched off in settings.base.json`;
  if (exists(skillDir(n)) && !fs.lstatSync(skillDir(n)).isDirectory()) return `skills/agent-${n} exists and is not a plain folder`;
  return exists(skillFile(n)) || exists(sidecar(n)) ? `skills/agent-${n} already exists` : "";
}
const promotionBlocked = (n) => (exists(agentFile(n)) ? `agents/${n}.md already exists` : "");
const movable = (blocked) => (n) => {
  const why = blocked(n);
  if (why) notes.push(`agent ${n}: can't be moved, ${why}`);
  return !why;
};
const agentUses = (n) => (totals.agents[n] || 0) + used(`agent-${n}`);
const unusedAgents = hasData ? tunableAgents.filter((n) => agentUses(n) === 0) : [];
if (!canDemote) held.push(...unusedAgents.map((n) => `agent ${n}`));
const demoteAgents = canDemote ? unusedAgents.filter(movable(demotionBlocked)) : [];
const wantedAgents = ranked(agentSkills, agentUses).filter(movable(promotionBlocked));
const freeAgentPlaces = Math.max(0, CAP.agents - (coreAgents.length - demoteAgents.length));
const promoteAgents = wantedAgents.slice(0, freeAgentPlaces);
for (const n of wantedAgents.slice(freeAgentPlaces)) notes.push(`agent ${n}: ${agentUses(n)} uses, but all ${CAP.agents} core places are taken`);
const agentNote = moveAgents ? "" : "; moves only with --move-agents";
const agentMoves = [
  ...demoteAgents.map((n) => ({ n, move: agentToSkill, delta: -1, change: plan("agent", `agent ${n}: core agent → on-demand skill (unused ${WINDOW}d)${agentNote}`) })),
  ...promoteAgents.map((n) => ({ n, move: skillToAgent, delta: 1, change: plan("agent", `agent ${n}: on-demand skill → core agent (${agentUses(n)} uses)${agentNote}`) })),
];

// ---- undo journal ----
// Each journal belongs to a set of changes and knows exactly what they touched:
// files: path -> { bytes, mode } before the run, or null for a file this run created;
// dirs: folders this run created. Undo removes those folders only when they are empty.
const journals = [];
const openJournal = (owned) => { const j = { changes: owned, files: new Map(), dirs: new Set() }; journals.push(j); return j; };
function remember(j, p) {
  if (j.files.has(p)) return;
  if (!exists(path.dirname(p))) j.dirs.add(path.dirname(p));
  j.files.set(p, exists(p) ? { bytes: fs.readFileSync(p), mode: fs.statSync(p).mode } : null);
}
function createDir(j, dir) {
  try { fs.mkdirSync(dir); j.dirs.add(dir); }
  catch (e) { if (e.code !== "EEXIST" || !fs.lstatSync(dir).isDirectory()) throw e; }
}
// "wx" refuses an existing file, and the journal claims the file only once this run has made it.
function createFile(j, p, content) {
  const fd = fs.openSync(p, "wx");
  j.files.set(p, null);
  try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
}
function removeFile(j, p) { remember(j, p); fs.rmSync(p); }
// Returns what could not be put back; an empty list means everything is as it was.
function undo(j) {
  const problems = [];
  for (const [p, before] of [...j.files].reverse()) {
    try {
      if (before === null) fs.rmSync(p, { force: true });
      else if (!exists(p) || !fs.readFileSync(p).equals(before.bytes)) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, before.bytes, { mode: before.mode });
      }
    } catch (e) { problems.push(`could not restore ${path.relative(root, p)}: ${e.message}`); }
  }
  for (const d of [...j.dirs].reverse()) {
    try { if (exists(d)) fs.rmdirSync(d); }
    catch (e) { problems.push(`could not remove new folder ${path.relative(root, d)}: ${e.code || e.message}`); }
  }
  return problems;
}

// ---- agent moves ----
// A description may be one line, quoted, a block scalar (> or |), or continued on indented lines.
// Returns "" when a quoted value can't be decoded.
function fmDescription(fm) {
  const lines = fm.split("\n");
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i < 0) return "";
  const first = lines[i].replace(/^description:\s*/, "").trim();
  const block = /^[>|][-+\d]*(\s+#.*)?$/.test(first);
  const rest = [];
  for (let j = i + 1; j < lines.length && (/^\s+\S/.test(lines[j]) || lines[j].trim() === ""); j++) rest.push(lines[j].trim());
  const text = [block ? "" : first, ...rest].filter(Boolean).join(" ");
  if (!block && text.startsWith('"')) {
    try { return String(JSON.parse(text)).replace(/\s+/g, " ").trim(); } catch { return ""; }
  }
  if (!block && text.startsWith("'")) return /^'(?:[^']|'')*'$/.test(text) ? text.slice(1, -1).replace(/''/g, "'").trim() : "";
  return text;
}
// A JSON string is a valid double-quoted YAML scalar once the characters YAML forbids or
// treats as line breaks are escaped too.
const yamlString = (s) => JSON.stringify(s).replace(/[\x7f-\x9f\u2028\u2029\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function agentToSkill(n, j) {
  const m = read(agentFile(n)).match(FRONTMATTER);
  const desc = fmDescription(m?.[1] || "");
  // Never write a skill with an empty description or a second frontmatter block.
  if (!m || !desc) throw new Error(`agents/${n}.md: frontmatter or description not readable; left unchanged`);
  const blocked = demotionBlocked(n);
  if (blocked) throw new Error(`${blocked}; left unchanged`);
  createDir(j, skillDir(n));
  createFile(j, sidecar(n), m[1] + "\n");
  // background: false = the caller waits for the specialist's answer and it keeps the full tool set.
  createFile(j, skillFile(n), `---\nname: agent-${n}\ndescription: ${yamlString(`Specialist subagent: ${desc}`)}\ncontext: fork\nagent: general-purpose\nbackground: false\n---\n${m[2].trim()}\n\n## Your task\n\n$ARGUMENTS\n`);
  removeFile(j, agentFile(n));
}
function skillToAgent(n, j) {
  const m = read(skillFile(n)).match(FRONTMATTER);
  const desc = fmDescription(m?.[1] || "").replace(/^Specialist subagent:\s*/, "").trim();
  if (!m || !desc) throw new Error(`skills/agent-${n}/SKILL.md: frontmatter or description not readable; left unchanged`);
  const body = m[2].replace(/\n## Your task\n\n\$ARGUMENTS\n?$/, "").trim();
  const original = read(sidecar(n)).trim();
  createFile(j, agentFile(n), `---\n${original || `name: ${n}\ndescription: ${yamlString(desc)}`}\n---\n${body}\n`);
  removeFile(j, skillFile(n));
  if (exists(sidecar(n))) removeFile(j, sidecar(n));
  // Other files in the skill folder (references, assets) stay; the folder goes only when empty.
  try { fs.rmdirSync(skillDir(n)); } catch {}
}

// ---- apply ----
function runScript(...args) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", args[0]), ...args.slice(1)], { encoding: "utf8" });
  return { ok: r.status === 0, output: [r.stdout, r.stderr, r.error?.message].filter(Boolean).join("").trim() };
}
const tierChanges = changes.filter((c) => c.kind === "tier");
const attempted = apply ? [...tierChanges, ...(moveAgents ? agentMoves.map((m) => m.change) : [])] : [];
const anyApplied = () => attempted.some((c) => c.state === "applied");
let revertReason = "", incomplete = false, budgetOutput = "";
if (attempted.length) {
  // Everything generate-index.mjs --write can touch, plus the tier list itself.
  const generated = ["settings.base.json", "INDEX.md", "index/graph.json", "index/marketplace-catalog.json", "skills/MASTER_INDEX.md", ".claude-plugin/marketplace.json"];
  const base = openJournal(tierChanges);
  try {
    for (const p of [tiersPath, ...generated.map((g) => path.join(root, g))]) remember(base, p);
    if (tierChanges.length) {
      fs.writeFileSync(tiersPath, JSON.stringify({ ...tiers, core_skills: [...newCoreSkills], core_commands: [...newCoreCommands] }, null, 2) + "\n");
      for (const c of tierChanges) c.state = "applied";
    }
  } catch (e) {
    revertReason = "write failed";
    failures.push(e.message);
    for (const c of tierChanges) c.state = "failed";
  }
  // One agent that can't be moved is put back and reported; the rest still applies.
  let agentCount = coreAgents.length;
  if (moveAgents) for (const { n, move, delta, change } of agentMoves) {
    if (revertReason) break;
    const j = openJournal([change]);
    try {
      if (delta > 0 && agentCount >= CAP.agents) throw new Error("no core place left because a demotion failed; left unchanged");
      move(n, j);
      change.state = "applied";
      agentCount += delta;
    } catch (e) {
      change.state = "failed";
      failures.push(`agent ${n}: ${e.message}`);
      // A half-moved agent must not ship: keep its journal and undo the whole run, this move included.
      if (undo(j).length) revertReason = `agent ${n} could not be put back`;
      else journals.pop();
    }
  }
  if (!revertReason && anyApplied()) {
    const index = runScript("generate-index.mjs", "--write");
    if (!index.ok) { revertReason = "index regeneration failed"; failures.push(`generate-index: ${index.output || "no output"}`); }
  }
}
// With --apply the budgets are always reported, even when nothing changed.
if (apply && !revertReason) {
  const budget = runScript("check-budgets.mjs");
  budgetOutput = budget.output;
  if (!budget.ok) {
    if (anyApplied()) revertReason = "budget check failed";
    else failures.push("budget check failed with no change applied; nothing to undo");
  }
}
if (revertReason) {
  for (const j of journals.reverse()) {
    const problems = undo(j);
    if (problems.length) { incomplete = true; failures.push(...problems); }
    for (const c of j.changes) {
      if (problems.length) c.state = "incomplete";
      else if (c.state === "applied") c.state = "reverted";
    }
  }
  for (const c of attempted) if (c.state === "suggested") c.state = "not attempted";
}

// ---- report ----
// Names come from transcripts: keep each on one line and out of the Markdown.
const clean = (s) => String(s).replace(/[\x00-\x1f\x7f`]/g, " ").trim();
const top = (o, k = 10) => Object.entries(o).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1] || compare(a[0], b[0])).slice(0, k).map(([n, c]) => `${clean(n)} (${c})`).join(", ") || "none";
const inState = (state) => changes.filter((c) => c.state === state).length;
const demotion = canDemote ? "enabled" : !hasData ? "waits for usage data" : `held back, incomplete host coverage (${gaps.map(clean).join(", ")})`;
function describeOutcome() {
  if (incomplete) return `RESTORATION INCOMPLETE (${revertReason}): see Failures and check the working tree`;
  if (revertReason) return anyReverted() ? `reverted (${revertReason})` : `failed (${revertReason}), nothing changed`;
  if (!apply) return changes.length ? "dry run, nothing written" : "dry run, no changes proposed";
  if (anyApplied()) return failures.length ? "partly applied" : "applied";
  if (failures.length) return "failed, nothing applied";
  return changes.length ? "no-op, agent moves are suggestions only" : "no-op, nothing to change";
}
function anyReverted() { return inState("reverted") > 0; }
const bullets = (items) => (items.length ? items.map((i) => `- ${i}`) : ["- none"]);
const lines = [
  `# Toolkit tier tuning — ${isoDay(today)}`, "",
  `Hosts reporting: ${hosts.map(clean).join(", ") || "none"} · shortest host history ${shortestSpan} days · window ${WINDOW} days · demotion ${demotion}`, "",
  "## Host coverage", "",
  ...bullets(coverage.map((c) => `${clean(c.host)}: ${c.note}`)),
  ...(expectedHosts.length ? [] : ["- no --hosts list given: a host that never wrote a file can't be flagged"]), "",
  "## Most used (last 30 days)", "",
  `- Skills: ${top(totals.skills)}`, `- Agents: ${top(totals.agents)}`, `- Commands: ${top(totals.commands)}`, "",
  "## Changes", "",
  ...bullets(changes.map((c) => `[${c.state}] ${c.text}`)), "",
  ...(held.length ? ["## Held back", "", `No recorded use in ${WINDOW} days, but host coverage is incomplete: ${held.join(", ")}`, ""] : []),
  ...(notes.length ? ["## Left as is", "", ...bullets(notes), ""] : []),
  ...(failures.length ? ["## Failures", "", ...bullets(failures), ""] : []),
  `Result: ${describeOutcome()} · ${STATES.map((s) => `${inState(s)} ${s}`).join(", ")}`,
  ...(budgetOutput ? ["", "```", budgetOutput, "```"] : []), "",
];
const report = lines.join("\n");
// Print first: a report file that can't be written must not hide what was done.
console.log(report);
let reportFailed = false;
if (reportFile) {
  try { fs.mkdirSync(path.dirname(reportFile), { recursive: true }); fs.writeFileSync(reportFile, report); }
  catch (e) { reportFailed = true; console.error(`report file not written: ${e.message}`); }
}
process.exitCode = incomplete ? 3 : revertReason || failures.length || reportFailed ? 1 : 0;
