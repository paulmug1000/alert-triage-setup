/**
 * ============================================================================
 * CLEANUP STALE REDIS `triage_alerts:*` KEYS
 * ============================================================================
 * Audits Redis `triage_alerts:*` keys with missing or excessive (> 3600s) TTLs.
 * Defaults strictly to `--dry-run` (read-only). Pass `--apply` to cap TTLs
 * to 3600s, or `--apply --delete-over-1h` to delete stale >1h session keys.
 *
 * Usage:
 *   node --env-file=.env.local scripts/cleanup-stale-triage-sessions.mjs
 *   node --env-file=.env.local scripts/cleanup-stale-triage-sessions.mjs --apply
 *   node --env-file=.env.local scripts/cleanup-stale-triage-sessions.mjs --apply --delete-over-1h
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

const TARGET_MAX_TTL_SECONDS = 3600;

function loadEnvLocalIfMissing() {
  if (process.env.REDIS_URL) return;
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

async function run() {
  loadEnvLocalIfMissing();
  const args = new Set(process.argv.slice(2));
  const apply = args.has("--apply");
  const deleteOver1h = args.has("--delete-over-1h");

  const { redisClient, ensureRedisConnected, scanRedisKeys } = await import("../services/redisClient.js");

  try {
    const connected = await ensureRedisConnected(5000);
    if (!connected || !redisClient?.isOpen) {
      throw new Error("Redis connection unavailable (check REDIS_URL).");
    }

    const keys = await scanRedisKeys("triage_alerts:*", 500);
    let totalBytes = 0;
    let over1hCount = 0;
    let over1hBytes = 0;
    let noExpiryCount = 0;
    let within1hCount = 0;
    const staleKeys = [];

    for (let i = 0; i < keys.length; i += 25) {
      const chunk = keys.slice(i, i + 25);
      const stats = await Promise.all(
        chunk.map(async (key) => {
          const [ttl, strLen] = await Promise.all([
            redisClient.ttl(key).catch(() => -2),
            typeof redisClient.strLen === "function"
              ? redisClient.strLen(key).catch(() => 0)
              : redisClient.get(key).then((v) => Buffer.byteLength(v || "", "utf8")).catch(() => 0),
          ]);
          return { key, ttl: Number(ttl), bytes: Number(strLen) || 0 };
        })
      );

      for (const item of stats) {
        if (item.ttl === -2) continue;
        totalBytes += item.bytes;
        if (item.ttl === -1) {
          noExpiryCount++;
          over1hCount++;
          over1hBytes += item.bytes;
          staleKeys.push(item.key);
        } else if (item.ttl > TARGET_MAX_TTL_SECONDS) {
          over1hCount++;
          over1hBytes += item.bytes;
          staleKeys.push(item.key);
        } else {
          within1hCount++;
        }
      }
    }

    console.log(`\n[cleanup-stale-triage-sessions] Mode: ${apply ? (deleteOver1h ? "APPLY (DELETE >1h)" : "APPLY (CAP TTL=3600s)") : "DRY-RUN"}`);
    console.log(`  Total triage_alerts:* keys: ${keys.length} (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
    console.log(`  Within <= ${TARGET_MAX_TTL_SECONDS}s TTL: ${within1hCount}`);
    console.log(`  Excessive TTL (>${TARGET_MAX_TTL_SECONDS}s or -1): ${over1hCount} (${(over1hBytes / (1024 * 1024)).toFixed(2)} MB, no-expiry=${noExpiryCount})`);

    if (!apply || staleKeys.length === 0) {
      if (!apply && staleKeys.length > 0) {
        console.log("  Dry-run complete: no keys modified. Re-run with --apply (or --apply --delete-over-1h) to apply.");
      }
      return;
    }

    let modified = 0;
    if (deleteOver1h) {
      for (let i = 0; i < staleKeys.length; i += 50) {
        const batch = staleKeys.slice(i, i + 50);
        modified += Number(await redisClient.del(batch).catch(() => 0)) || 0;
      }
      console.log(`  Deleted ${modified} stale triage_alerts:* key(s).`);
    } else {
      for (let i = 0; i < staleKeys.length; i += 25) {
        const batch = staleKeys.slice(i, i + 25);
        const res = await Promise.all(
          batch.map((k) => redisClient.expire(k, TARGET_MAX_TTL_SECONDS).catch(() => false))
        );
        modified += res.filter(Boolean).length;
      }
      console.log(`  Capped TTL to ${TARGET_MAX_TTL_SECONDS}s on ${modified} triage_alerts:* key(s).`);
    }
  } finally {
    await redisClient.quit().catch(() => {});
  }
}

run().catch((err) => {
  console.error("[cleanup-stale-triage-sessions] Failed:", err?.message || err);
  process.exit(1);
});
