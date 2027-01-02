// Shared offline publication safety. Never log private inputs, patterns or hits.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { TextDecoder } from "node:util";
import { createHash } from "node:crypto";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PIN_BYTES = 4096;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Clear documentation placeholder values allowed in generic key/value examples.
const ENV_REF_RE = /^(?:\$\{[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*)$/;
const ANGLE_PLACEHOLDER_RE = /^<(?:YOUR_[A-Z0-9_-]+|[A-Z][A-Z0-9_-]{1,63})>$/i;
const YOUR_PLACEHOLDER_RE = /^YOUR_[A-Z0-9_-]{2,64}$/;
const EXAMPLE_PLACEHOLDER_RE = /^example(?:[_.-][A-Za-z0-9_.-]{0,64})?$/i;
const RFC5737_IP_RE = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isRfc5737Ip(value) {
  return typeof value === "string" && RFC5737_IP_RE.test(value.trim());
}

export function isPlaceholderValue(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    ENV_REF_RE.test(trimmed) ||
    ANGLE_PLACEHOLDER_RE.test(trimmed) ||
    YOUR_PLACEHOLDER_RE.test(trimmed) ||
    EXAMPLE_PLACEHOLDER_RE.test(trimmed) ||
    RFC5737_IP_RE.test(trimmed)
  );
}

// ReDoS-safe, linear-time detectors for real credential formats and key prefixes.
const REAL_SECRET_PATTERNS = [
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { re: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g },
  { re: /\bsk-svcacct-[A-Za-z0-9_-]{20,}\b/g },
  { re: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,}\b/g },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { re: /\bxai-[A-Za-z0-9_-]{20,}\b/g },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { re: /\bre_[A-Za-z0-9_]{20,}\b/g, verify: (m) => /[0-9]/.test(m.slice(3)) },
  { re: /\bsntrys_[A-Za-z0-9_=+-]{20,}\b/g },
  { re: /\bcfut_[A-Za-z0-9_-]{20,}\b/g },
  { re: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { re: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}\b/g },
  { re: /\bhf_[A-Za-z]{34}\b/g },
  { re: /\bdop_v1_[a-f0-9]{64}\b/g },
  { re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { re: /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----/g },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

// ReDoS-safe built-in detectors for personal paths, Tailscale endpoints, and RFC-1918 IPs.
const BUILTIN_PRIVATE_LINE_PATTERNS = [
  { re: /\/Users\/(?!username\b|user\b|you\b|name\b|your[-_]?name\b|example\b|<)[A-Za-z0-9._-]{2,64}(?:\/|\b)/g },
  { re: /\/home\/(?!username\b|user\b|you\b|name\b|your[-_]?name\b|example\b|<)[A-Za-z0-9._-]{2,64}(?:\/|\b)/g },
  { re: /[A-Za-z]:[\\/]Users[\\/](?!username\b|user\b|you\b|name\b|your[-_]?name\b|example\b|<)[A-Za-z0-9._-]{2,64}(?:[\\/]|$|\b)/g },
  { re: /\b(?!example\.ts\.net\b)[a-z0-9-]{1,63}\.ts\.net\b/gi },
  { re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g },
  {
    re: /\b(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g,
    verify: (m) => !isRfc5737Ip(m),
  },
];

export function scanRealSecrets(text) {
  for (const { re, verify } of REAL_SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      if (!verify || verify(match[0])) {
        throw new Error("Potential credential in final staged content; commit blocked.");
      }
    }
  }
}

export function scanBuiltinPublicSafety(text) {
  scanRealSecrets(text);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { re, verify } of BUILTIN_PRIVATE_LINE_PATTERNS) {
      re.lastIndex = 0;
      for (const match of line.matchAll(re)) {
        if (!verify || verify(match[0])) {
          throw new Error(`Private pattern gate blocked public content at line ${i + 1}; refusing publication.`);
        }
      }
    }
  }
}

function privateBytes(file, maxBytes = MAX_BYTES) {
  let fd;
  try {
    if (!path.isAbsolute(file)) throw new Error();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error();
    const chunks = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - size));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!n) break;
      size += n;
      if (size > maxBytes) throw new Error();
      chunks.push(chunk.subarray(0, n));
    }
    return Buffer.concat(chunks);
  } catch { throw new Error("Private safety input unavailable, oversized or invalid; refusing publication."); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function decodePrivate(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Private safety input unavailable, oversized or invalid; refusing publication."); }
}

function privateText(file) { return decodePrivate(privateBytes(file)); }

function pathExistsOrSymlink(target) {
  try { fs.lstatSync(target); return true; }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw new Error("Private safety input unavailable, oversized or invalid; refusing publication.");
  }
}

// Optional private domain/identity config in local/public-safety-config.json.
// Never hardcoded in the public repository.
function loadLocalSafetyConfig(root) {
  const file = path.join(root, "local", "public-safety-config.json");
  if (!pathExistsOrSymlink(file)) {
    return { publicContacts: new Set(), allowedIdentities: new Set(), reviewedRegistry: null };
  }
  let parsed;
  try { parsed = JSON.parse(decodePrivate(privateBytes(file, MAX_PIN_BYTES))); }
  catch { throw new Error("Private safety config invalid; refusing publication."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Private safety config invalid; refusing publication.");
  }
  const stringSet = (value, lower = false) => {
    if (value === undefined) return new Set();
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.trim().length > 0)) {
      throw new Error("Private safety config invalid; refusing publication.");
    }
    return new Set(value.map((v) => (lower ? v.trim().toLowerCase() : v.trim())));
  };
  const reviewedRegistry = parsed.reviewedRegistry ?? null;
  if (reviewedRegistry !== null) {
    if (typeof reviewedRegistry !== "object" || Array.isArray(reviewedRegistry) ||
        typeof reviewedRegistry.basename !== "string" || !reviewedRegistry.basename.trim() ||
        typeof reviewedRegistry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(reviewedRegistry.sha256) ||
        typeof reviewedRegistry.adapter !== "string" || !reviewedRegistry.adapter.trim()) {
      throw new Error("Private safety config invalid; refusing publication.");
    }
  }
  return {
    publicContacts: stringSet(parsed.publicContacts, false),
    allowedIdentities: stringSet(parsed.allowedIdentities, true),
    reviewedRegistry,
  };
}

function loadReviewedRegistryPin(parsedUrls, urlFiles, config) {
  if (!config.reviewedRegistry) return null;
  const file = path.join(os.homedir(), ".config", "showcase", "reviewed-registry.json");
  try { fs.lstatSync(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Reviewed registry policy unavailable; refusing publication pending renewed review.");
  }
  try {
    const pin = JSON.parse(decodePrivate(privateBytes(file, MAX_PIN_BYTES)));
    const expected = config.reviewedRegistry;
    const expectedSlot = Number.isSafeInteger(expected.urlSlot) && expected.urlSlot >= 1 ? expected.urlSlot : 1;
    const keys = ["schemaVersion", "urlSlot", "basename", "sha256", "adapter"];
    if (!pin || typeof pin !== "object" || Array.isArray(pin) ||
        Object.keys(pin).length !== keys.length || !keys.every((key) => Object.hasOwn(pin, key)) ||
        pin.schemaVersion !== 1 || pin.urlSlot !== expectedSlot || pin.basename !== expected.basename ||
        typeof pin.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pin.sha256) ||
        pin.sha256 !== expected.sha256 || pin.adapter !== expected.adapter ||
        parsedUrls[expectedSlot - 1]?.pathname.split("/").at(-1) !== pin.basename ||
        !urlFiles.has(expectedSlot) || path.basename(urlFiles.get(expectedSlot)) !== pin.basename) {
      throw new Error();
    }
    return { ...pin, collectionKey: expected.collectionKey, omitField: expected.omitField, placeholderValue: expected.placeholderValue };
  } catch {
    throw new Error("Reviewed registry policy invalid or inconsistent; refusing publication pending renewed review.");
  }
}

function matchesReviewedPlaceholderRecord(record, pin) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (!pin.omitField || !pin.placeholderValue) return false;
  const val = record[pin.omitField];
  return typeof val === "string" && val.toLowerCase() === String(pin.placeholderValue).toLowerCase();
}

function grep(patterns, text, publicContacts = new Set()) {
  const result = spawnSync("grep", ["-n", "-o", "-E", ...patterns.flatMap((p) => ["-e", p]), "--"], {
    input: text, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
  });
  if (result.error || ![0, 1].includes(result.status)) throw new Error("Private pattern gate failed; refusing publication.");
  const matches = result.status === 0 ? result.stdout.replace(/\r?\n$/, "").split("\n") : [];
  for (const rawRecord of matches) {
    const record = rawRecord.replace(/\r$/, "");
    const match = /^([0-9]+):([\s\S]*)$/.exec(record);
    const line = Number(match?.[1]);
    if (!match || !Number.isSafeInteger(line) || line < 1) throw new Error("Private pattern gate failed; refusing publication.");
    if (!publicContacts.has(match[2])) return { blocked: true, line };
  }
  return { blocked: false, line: null };
}

export function loadPrivatePatterns(root, explicitFile) {
  const localDir = path.join(root, "local");
  const defaultPatternFile = path.join(localDir, "public-safety-patterns.txt");
  const ownerStrict = process.env.TJN_OWNER_STRICT === "1";
  const hasLocalDir = pathExistsOrSymlink(localDir);
  const hasDefaultPatternFile = fs.existsSync(defaultPatternFile);

  // External cloners without a local/ layer (and without TJN_OWNER_STRICT=1) run
  // the built-in ReDoS-safe secret/path/Tailscale/RFC-1918 scanner cleanly instead
  // of failing closed on a private pattern file they do not have.
  if (!hasDefaultPatternFile && !hasLocalDir && !ownerStrict) {
    if (explicitFile === undefined) {
      return (text) => { scanBuiltinPublicSafety(text); };
    }
    const patterns = privateText(explicitFile).split(/\r?\n/)
      .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
    if (!patterns.length) throw new Error("Private pattern policy is empty; refusing publication.");
    for (const pattern of patterns) grep([pattern], "");
    return (text) => {
      scanBuiltinPublicSafety(text);
      const finding = grep(patterns, text);
      if (finding.blocked) throw new Error(`Private pattern gate blocked public content at line ${finding.line}; refusing publication.`);
    };
  }

  // Whenever local/ exists or TJN_OWNER_STRICT=1, fail closed on the private policy.
  const localConfig = loadLocalSafetyConfig(root);
  const files = new Set([defaultPatternFile]);
  if (explicitFile !== undefined) files.add(explicitFile);
  const patterns = [...files].flatMap((file) => privateText(file).split(/\r?\n/))
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  if (!patterns.length) throw new Error("Private pattern policy is empty; refusing publication.");
  // Validate individually: grep can short-circuit after a hit and hide bad regexes.
  for (const pattern of patterns) grep([pattern], "", localConfig.publicContacts);
  return (text) => {
    scanRealSecrets(text);
    const finding = grep(patterns, text, localConfig.publicContacts);
    if (finding.blocked) throw new Error(`Private pattern gate blocked public content at line ${finding.line}; refusing publication.`);
  };
}

export function loadPublicOutputSafety(root, { urlFiles = new Map(), jsonFiles = [], patternFile } = {}) {
  const localConfig = loadLocalSafetyConfig(root);
  const patternGate = loadPrivatePatterns(root, patternFile);
  const terms = new Set();
  const allow = localConfig.allowedIdentities;
  const usable = (t) => t.length >= 3 && /[\p{L}\p{N}]/u.test(t) && !allow.has(t.toLowerCase());
  const defaultFile = path.join(os.homedir(), ".config", "showcase", "denylist.txt");
  const literalFiles = new Set();
  if (fs.existsSync(defaultFile)) literalFiles.add(defaultFile);
  if (process.env.SHOWCASE_DENYLIST !== undefined) literalFiles.add(process.env.SHOWCASE_DENYLIST);
  for (const file of literalFiles) {
    for (const line of privateText(file).split(/\r?\n/)) {
      const term = line.trim();
      if (term && !term.startsWith("#") && usable(term)) terms.add(term);
    }
  }
  const list = (value) => (value || "").split(",").map((s) => s.trim()).filter(Boolean);
  const files = [...list(process.env.SHOWCASE_DENYLIST_JSON_FILES), ...jsonFiles];
  const urls = list(process.env.SHOWCASE_DENYLIST_JSON_URLS);
  if (files.length + urls.length > 8) throw new Error("Privacy JSON sources exceed the bounded limit of 8.");
  const parsedUrls = urls.map((value) => {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error();
      return url;
    } catch { throw new Error("Invalid configured privacy URL; refusing publication."); }
  });
  for (const [index, file] of urlFiles) {
    if (!Number.isSafeInteger(index) || index < 1 || index > urls.length || !path.isAbsolute(file) ||
        parsedUrls[index - 1].pathname.split("/").at(-1) !== path.basename(file)) {
      throw new Error("Privacy URL counterpart must match a configured 1-based position and source filename.");
    }
  }
  if (urls.some((_, i) => !urlFiles.has(i + 1))) {
    throw new Error("Unmapped configured privacy URL; supply a reviewed --denylist-url-file=position=/absolute/existing/file. Offline only.");
  }
  const reviewedPin = loadReviewedRegistryPin(parsedUrls, urlFiles, localConfig);
  const jsonTerms = (file, pin = null) => {
    // Hash the very bytes parsed below, before decoding/BOM handling or JSON re-encoding.
    const bytes = privateBytes(file);
    if (pin && createHash("sha256").update(bytes).digest("hex") !== pin.sha256) {
      throw new Error("Reviewed registry snapshot changed; refusing publication pending renewed review.");
    }
    let value;
    try { value = JSON.parse(decodePrivate(bytes)); }
    catch { throw new Error("Privacy JSON unavailable or invalid; refusing publication."); }
    const omittedRecords = new Set();
    if (pin && pin.collectionKey && value && typeof value === "object" && !Array.isArray(value) &&
        Object.hasOwn(value, pin.collectionKey) && Array.isArray(value[pin.collectionKey])) {
      for (const record of value[pin.collectionKey]) {
        if (matchesReviewedPlaceholderRecord(record, pin)) omittedRecords.add(record);
      }
    }
    const collected = new Set();
    const walk = (v, key = "") => {
      if (typeof v === "string" && /name|alias/i.test(key)) collected.add(v.replace(/[^\p{L}\p{N}&.'\- ]/gu, "").trim());
      else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
      else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => {
        if (!pin?.omitField || k !== pin.omitField || !omittedRecords.has(v)) walk(x, k);
      });
    };
    try { walk(value); } catch { throw new Error("Privacy JSON traversal failed; refusing publication."); }
    const selected = [...collected].filter(usable);
    if (!selected.length) throw new Error("Privacy JSON contains no meaningful name or alias terms; refusing publication.");
    selected.forEach((t) => terms.add(t));
  };
  // Additive files do not satisfy or remove any configured URL position.
  for (const file of files) jsonTerms(file);
  for (const [slot, file] of urlFiles) jsonTerms(file, reviewedPin && slot === reviewedPin.urlSlot ? reviewedPin : null);
  if (!terms.size) throw new Error("No meaningful literal/name/alias denylist inputs; refusing publication.");
  const literals = [...terms].map((term) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(term)}($|[^\\p{L}\\p{N}])`, "iu"));
  return (text, { ownToolkitOutput = true } = {}) => {
    if (ownToolkitOutput) patternGate(text);
    for (const re of literals) {
      const match = re.exec(text);
      if (match) {
        const start = match.index + match[1].length;
        const line = text.slice(0, start).split("\n").length;
        const column = start - text.lastIndexOf("\n", start - 1);
        throw new Error(`Literal privacy gate blocked public content at line ${line}, column ${column}; refusing publication.`);
      }
    }
  };
}
