/**
 * ============================================================================
 * SHARED VERIFICATION CACHE & CONCURRENCY UTILITIES
 * (`scripts/lib/verificationCacheUtils.mjs`)
 * ============================================================================
 * Centralizes Windows-safe canonical path resolution, SHA-256 file-set
 * fingerprinting, atomic JSON cache I/O, static-guard clean-stamp helpers,
 * and memory-aware test worker concurrency sizing.
 * ============================================================================
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Resolve symlinks and canonicalize Windows drive-letter casing (`c:\` vs `C:\`).
 * @param {string} targetPath
 * @returns {string}
 */
export function canonicalizePath(targetPath) {
  const resolved = path.resolve(String(targetPath || "."));
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Locate and canonicalize the `pulse-management-system` root directory.
 * @param {string[]} [markerSegments]
 * @returns {string}
 */
export function resolveCanonicalAppRoot(markerSegments = ["package.json"]) {
  const cwd = process.cwd();
  const direct = path.join(cwd, ...markerSegments);
  if (fs.existsSync(direct)) {
    return canonicalizePath(cwd);
  }
  const sub = path.join(cwd, "pulse-management-system");
  if (fs.existsSync(path.join(sub, ...markerSegments))) {
    return canonicalizePath(sub);
  }
  throw new Error("Run from pulse-management-system or pulse-ecosystem root.");
}

/**
 * Return true only for a real Pulse app root (prevents temp test fixtures
 * in `os.tmpdir()` from reading/writing `.next/cache/*` stamps).
 * @param {string} appRoot
 * @returns {boolean}
 */
export function isRealPulseAppRoot(appRoot) {
  return Boolean(
    appRoot &&
      fs.existsSync(path.join(appRoot, "package.json")) &&
      fs.existsSync(path.join(appRoot, "supabase", "migrations"))
  );
}

/**
 * Compute a SHA-256 fingerprint from `extraTokens` plus sorted `(relPath, mtimeMs, size)`.
 * Returns `null` if any tracked file cannot be stat'd.
 * @param {string} appRoot
 * @param {string[]} relFiles
 * @param {string[]} [extraTokens]
 * @returns {string | null}
 */
export function computeFilesFingerprint(appRoot, relFiles, extraTokens = []) {
  try {
    const hash = crypto.createHash("sha256");
    hash.update(`app:${canonicalizePath(appRoot)}\n`);
    for (const tok of extraTokens) {
      hash.update(`tok:${String(tok ?? "")}\n`);
    }
    const uniqueSorted = [
      ...new Set(
        (Array.isArray(relFiles) ? relFiles : [])
          .map((p) => String(p || "").replace(/\\/g, "/"))
          .filter(Boolean)
      ),
    ].sort();
    for (const rel of uniqueSorted) {
      const st = fs.statSync(path.join(appRoot, rel));
      hash.update(`${rel}:${Math.trunc(st.mtimeMs)}:${st.size}\n`);
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/**
 * Read a JSON cache file safely, returning `null` on missing or corrupt data.
 * @param {string} filePath
 * @returns {any}
 */
export function readJsonCacheSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Write JSON atomically using a PID-scoped temp file and rename.
 * @param {string} filePath
 * @param {any} payload
 * @returns {boolean}
 */
export function writeJsonCacheAtomic(filePath, payload) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    removeFileSafe(tmpPath);
    return false;
  }
}

/**
 * Delete a file safely without throwing.
 * @param {string} filePath
 */
export function removeFileSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup failures on Windows
  }
}

/**
 * Choose a safe worker pool size based on physical cores and available RAM.
 * @param {{ cpuCount: number, totalMemBytes: number, freeMemBytes: number, cliConcurrency?: number, envConcurrency?: number }} opts
 * @returns {number}
 */
export function computeAdaptiveTestConcurrency({
  cpuCount,
  totalMemBytes,
  freeMemBytes,
  cliConcurrency = NaN,
  envConcurrency = NaN,
}) {
  if (Number.isFinite(cliConcurrency) && cliConcurrency > 0) {
    return Math.floor(cliConcurrency);
  }
  if (Number.isFinite(envConcurrency) && envConcurrency > 0) {
    return Math.floor(envConcurrency);
  }
  const safeCpu = Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : 4;
  const cpuCap = Math.min(8, Math.max(4, Math.floor(safeCpu * 0.5)));
  const freeMemMB = Math.max(0, Number(freeMemBytes) || 0) / (1024 * 1024);
  const totalMemMB = Math.max(0, Number(totalMemBytes) || 0) / (1024 * 1024);
  const freeCap = Math.floor((freeMemMB - 1024) / 450);
  const totalCap = Math.floor(totalMemMB / 2200);
  const memCap = Math.max(3, Math.min(totalCap, freeCap));
  return Math.max(3, Math.min(8, cpuCap, memCap));
}

function getStaticGuardsStampPath(appRoot) {
  return path.join(appRoot, ".next", "cache", "static-guards-v1.clean-stamp.json");
}

function computeStaticGuardsFingerprint(appRoot, { skipTypes, allAbsFiles }) {
  /** @type {string[]} */
  const trackedRel = [];
  for (const abs of allAbsFiles || []) {
    trackedRel.push(path.relative(appRoot, abs).replace(/\\/g, "/"));
  }
  const migDir = path.join(appRoot, "supabase", "migrations");
  if (fs.existsSync(migDir)) {
    for (const ent of fs.readdirSync(migDir)) {
      if (ent.endsWith(".sql")) trackedRel.push(`supabase/migrations/${ent}`);
    }
  }
  const libDir = path.join(appRoot, "scripts", "lib");
  if (fs.existsSync(libDir)) {
    for (const ent of fs.readdirSync(libDir)) {
      if (ent.endsWith(".mjs") || ent.endsWith(".json")) trackedRel.push(`scripts/lib/${ent}`);
    }
  }
  for (const rel of [
    "types/database.gen.d.ts",
    "gas-mirrors/client-Code.gs",
    "scripts/check-stage-static-guards.mjs",
    "scripts/generate-supabase-types.mjs",
  ]) {
    if (fs.existsSync(path.join(appRoot, rel))) trackedRel.push(rel);
  }
  const extraTokens = ["static-guards-v1", String(Boolean(skipTypes))];
  const upstreamGas = path.resolve(appRoot, "..", "client-GAS-scripts", "Code.gs");
  if (fs.existsSync(upstreamGas)) {
    try {
      const st = fs.statSync(upstreamGas);
      extraTokens.push(`upstreamGas:${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {
      return null;
    }
  }
  return computeFilesFingerprint(appRoot, trackedRel, extraTokens);
}

/**
 * Check whether the previous 0-violation static-guard run still matches every tracked file.
 * @param {string} appRoot
 * @param {{ skipTypes: boolean, allAbsFiles: string[] }} opts
 * @returns {{ hit: boolean, stampHash: string | null }}
 */
export function tryReadStaticGuardsStamp(appRoot, { skipTypes, allAbsFiles }) {
  if (!isRealPulseAppRoot(appRoot) || process.env.PULSE_DISABLE_STATIC_CACHE === "1") {
    return { hit: false, stampHash: null };
  }
  const stampHash = computeStaticGuardsFingerprint(appRoot, { skipTypes, allAbsFiles });
  if (!stampHash) return { hit: false, stampHash: null };
  const cached = readJsonCacheSafe(getStaticGuardsStampPath(appRoot));
  const hit = Boolean(cached && cached.v === 1 && cached.stampHash === stampHash);
  return { hit, stampHash };
}

/**
 * Persist or clear the static-guard clean stamp depending on violation count.
 * @param {string} appRoot
 * @param {{ stampHash: string | null, violations: any[] }} opts
 */
export function updateStaticGuardsStamp(appRoot, { stampHash, violations }) {
  if (!isRealPulseAppRoot(appRoot) || process.env.PULSE_DISABLE_STATIC_CACHE === "1") return;
  const stampPath = getStaticGuardsStampPath(appRoot);
  if (stampHash && Array.isArray(violations) && violations.length === 0) {
    writeJsonCacheAtomic(stampPath, { v: 1, appRoot, stampHash });
  } else {
    removeFileSafe(stampPath);
  }
}
