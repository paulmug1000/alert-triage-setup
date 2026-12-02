import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const require = createRequire(path.join(PROJECT_ROOT, "package.json"));
const { loadEnvConfig } = require("@next/env");
const { createClient } = require("redis");

loadEnvConfig(PROJECT_ROOT);

const APPLY_MODE = process.argv.includes("--apply");

function maskRedisUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "<invalid-redis-url>";
  }
}

function getEndpointKey(rawUrl) {
  const u = new URL(rawUrl);
  const port = u.port || (u.protocol === "rediss:" ? "6380" : "6379");
  return `${u.hostname.toLowerCase()}:${port}`;
}

function parseInfoFields(infoStr) {
  const fields = {};
  for (const line of String(infoStr || "").split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return {
    version: fields.redis_version || "unknown",
    maxmemoryPolicy: fields.maxmemory_policy || "unknown",
    usedMemoryHuman: fields.used_memory_human || "unknown",
  };
}

function createRedisConnection(url) {
  return createClient({
    url,
    socket: {
      family: 4,
      rejectUnauthorized: process.env.REDIS_REJECT_UNAUTHORIZED === "false" ? false : true,
      connectTimeout: 15000,
    },
  });
}

async function scanAllKeys(client) {
  const keys = [];
  let cursor = 0;
  do {
    const res = await client.scan(cursor, { COUNT: 500 });
    cursor = res.cursor;
    if (Array.isArray(res.keys) && res.keys.length > 0) {
      keys.push(...res.keys);
    }
  } while (cursor !== 0 && cursor !== "0");
  return [...new Set(keys)].sort();
}

async function inspectKeyMetadata(client, keys) {
  const meta = [];
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const typeMulti = client.multi();
    const pttlMulti = client.multi();
    for (const k of chunk) {
      typeMulti.type(k);
      pttlMulti.pTTL(k);
    }
    const [types, pttls] = await Promise.all([typeMulti.exec(), pttlMulti.exec()]);
    for (let j = 0; j < chunk.length; j++) {
      meta.push({
        key: chunk[j],
        type: String(types[j] || "none"),
        pTTL: Number(pttls[j] ?? -2),
      });
    }
  }
  return meta;
}

function getKeyPrefix(key) {
  const parts = String(key || "").split(":");
  if (parts.length >= 2) return `${parts[0]}:${parts[1]}`;
  return parts[0] || "(empty)";
}

function hashCanonicalValue(type, val) {
  let canonical;
  if (type === "string") {
    canonical = String(val ?? "");
  } else if (type === "set") {
    canonical = JSON.stringify([...(Array.isArray(val) ? val : [])].sort());
  } else if (type === "hash") {
    const sorted = {};
    for (const k of Object.keys(val || {}).sort()) {
      sorted[k] = val[k];
    }
    canonical = JSON.stringify(sorted);
  } else if (type === "list") {
    canonical = JSON.stringify(Array.isArray(val) ? val : []);
  } else if (type === "zset") {
    canonical = JSON.stringify(
      (Array.isArray(val) ? val : []).map((x) => ({ value: x.value, score: x.score }))
    );
  } else {
    canonical = JSON.stringify(val);
  }
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

async function readKeyValue(client, key, type) {
  if (type === "string") return await client.get(key);
  if (type === "set") return await client.sMembers(key);
  if (type === "hash") return await client.hGetAll(key);
  if (type === "list") return await client.lRange(key, 0, -1);
  if (type === "zset") return await client.zRangeWithScores(key, 0, -1);
  throw new Error(`Unsupported Redis key type "${type}" for key "${key}"`);
}

async function writeKeyValue(target, key, type, val, pTTL) {
  if (type === "string") {
    if (val === null || val === undefined) return false;
    await target.set(key, val, pTTL > 0 ? { PX: pTTL } : undefined);
    if (pTTL === -1) await target.persist(key);
    return true;
  }
  await target.del(key);
  if (type === "set") {
    if (!Array.isArray(val) || val.length === 0) return true;
    await target.sAdd(key, val);
  } else if (type === "hash") {
    const entries = Object.keys(val || {});
    if (entries.length === 0) return true;
    await target.hSet(key, val);
  } else if (type === "list") {
    if (!Array.isArray(val) || val.length === 0) return true;
    await target.rPush(key, val);
  } else if (type === "zset") {
    if (!Array.isArray(val) || val.length === 0) return true;
    await target.zAdd(key, val);
  } else {
    throw new Error(`Unsupported Redis key type "${type}" for key "${key}"`);
  }
  if (pTTL > 0) {
    await target.pExpire(key, pTTL);
  } else if (pTTL === -1) {
    await target.persist(key);
  }
  return true;
}

async function main() {
  const sourceUrl = String(process.env.SOURCE_REDIS_URL || process.env.REDIS_URL || "").trim();
  const targetUrl = String(process.env.TARGET_REDIS_URL || "").trim();

  if (!sourceUrl || !targetUrl) {
    console.error(
      [
        "Missing Redis connection URL(s).",
        "Usage:",
        "  1. Ensure SOURCE_REDIS_URL (or REDIS_URL in .env.local) points to the source US Redis DB.",
        "  2. Set TARGET_REDIS_URL to the new London (eu-west-2) Redis URL.",
        "  3. Dry-run first:  node scripts/migrate-redis.mjs",
        "  4. Apply + verify: node scripts/migrate-redis.mjs --apply",
      ].join("\n")
    );
    process.exit(1);
  }

  let srcEndpoint;
  let tgtEndpoint;
  try {
    srcEndpoint = getEndpointKey(sourceUrl);
    tgtEndpoint = getEndpointKey(targetUrl);
  } catch (err) {
    console.error(`Invalid Redis URL format: ${err?.message || err}`);
    process.exit(1);
  }

  if (srcEndpoint === tgtEndpoint) {
    console.error(`ABORTED: Source and target resolve to the same Redis endpoint (${srcEndpoint}).`);
    process.exit(1);
  }

  console.log(`Mode:   ${APPLY_MODE ? "APPLY (will copy keys to target + verify)" : "DRY-RUN (read-only preview)"}`);
  console.log(`Source: ${maskRedisUrl(sourceUrl)}`);
  console.log(`Target: ${maskRedisUrl(targetUrl)}`);

  const source = createRedisConnection(sourceUrl);
  const target = createRedisConnection(targetUrl);
  source.on("error", (err) => console.error("Source Redis error:", err?.message || err));
  target.on("error", (err) => console.error("Target Redis error:", err?.message || err));

  try {
    await Promise.all([source.connect(), target.connect()]);

    const tSrc0 = performance.now();
    await source.ping();
    const srcRttMs = Math.round(performance.now() - tSrc0);

    const tTgt0 = performance.now();
    await target.ping();
    const tgtRttMs = Math.round(performance.now() - tTgt0);

    const [srcInfoRaw, tgtInfoRaw, targetDbSize, keys] = await Promise.all([
      source.info(),
      target.info(),
      target.dbSize(),
      scanAllKeys(source),
    ]);

    const srcInfo = parseInfoFields(srcInfoRaw);
    const tgtInfo = parseInfoFields(tgtInfoRaw);

    console.log(`\nSource status: v${srcInfo.version}, ping=${srcRttMs}ms, used=${srcInfo.usedMemoryHuman}, policy=${srcInfo.maxmemoryPolicy}`);
    console.log(`Target status: v${tgtInfo.version}, ping=${tgtRttMs}ms, used=${tgtInfo.usedMemoryHuman}, policy=${tgtInfo.maxmemoryPolicy}, existingKeys=${targetDbSize}`);

    if (tgtInfo.maxmemoryPolicy !== "noeviction") {
      console.warn(`\n⚠️ WARNING: Target maxmemory_policy is "${tgtInfo.maxmemoryPolicy}" (expected "noeviction" so persistent vault/secret keys are never evicted).`);
    }

    const meta = await inspectKeyMetadata(source, keys);
    const activeMeta = meta.filter((m) => m.type !== "none" && m.pTTL !== -2);
    const byType = {};
    const persistentByPrefix = {};
    let persistentCount = 0;

    for (const item of activeMeta) {
      byType[item.type] = (byType[item.type] || 0) + 1;
      if (item.pTTL === -1) {
        persistentCount++;
        const pfx = getKeyPrefix(item.key);
        persistentByPrefix[pfx] = (persistentByPrefix[pfx] || 0) + 1;
      }
    }

    console.log(`\nSource keys scanned: ${keys.length} total, ${activeMeta.length} active (${persistentCount} persistent without TTL)`);
    console.log("Active types:", byType);
    console.log("Persistent keys by prefix:", persistentByPrefix);

    if (!APPLY_MODE) {
      console.log("\nDry-run complete. Re-run with --apply to copy all keys and verify parity.");
      return;
    }

    console.log("\nCopying keys in batches...");
    const sourceHashes = new Map();
    let copiedCount = 0;
    let skippedExpiredCount = 0;

    for (let i = 0; i < activeMeta.length; i += 25) {
      const batch = activeMeta.slice(i, i + 25);
      await Promise.all(
        batch.map(async (item) => {
          const livePttl = Number(await source.pTTL(item.key));
          if (livePttl === -2) {
            skippedExpiredCount++;
            return;
          }
          const val = await readKeyValue(source, item.key, item.type);
          if (item.type === "string" && (val === null || val === undefined)) {
            skippedExpiredCount++;
            return;
          }
          sourceHashes.set(item.key, {
            type: item.type,
            hash: hashCanonicalValue(item.type, val),
            persistent: livePttl === -1,
          });
          await writeKeyValue(target, item.key, item.type, val, livePttl);
          copiedCount++;
        })
      );
    }

    console.log(`Copy pass finished: ${copiedCount} copied, ${skippedExpiredCount} expired mid-run.`);
    console.log("Verifying copied keys on target...");

    const mismatches = [];
    const expectedEntries = [...sourceHashes.entries()];
    for (let i = 0; i < expectedEntries.length; i += 25) {
      const batch = expectedEntries.slice(i, i + 25);
      await Promise.all(
        batch.map(async ([key, expected]) => {
          const [tgtType, tgtPttl] = await Promise.all([target.type(key), target.pTTL(key)]);
          if (tgtType !== expected.type) {
            mismatches.push(`${key}: type mismatch (expected ${expected.type}, got ${tgtType})`);
            return;
          }
          if (expected.persistent && Number(tgtPttl) !== -1) {
            mismatches.push(`${key}: expected persistent key (TTL=-1), got pTTL=${tgtPttl}`);
            return;
          }
          const tgtVal = await readKeyValue(target, key, expected.type);
          const tgtHash = hashCanonicalValue(expected.type, tgtVal);
          if (tgtHash !== expected.hash) {
            mismatches.push(`${key}: content hash mismatch`);
          }
        })
      );
    }

    const finalTargetDbSize = await target.dbSize();
    if (mismatches.length > 0) {
      console.error(`\n❌ Verification FAILED (${mismatches.length} issue(s)):`);
      for (const m of mismatches.slice(0, 20)) console.error(`  - ${m}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `\n✅ Migration & verification PASSED: ${expectedEntries.length}/${expectedEntries.length} keys verified (content hashes + persistent TTL parity), target DBSIZE=${finalTargetDbSize}.`
    );
  } finally {
    await Promise.allSettled([
      source.isOpen ? source.quit() : Promise.resolve(),
      target.isOpen ? target.quit() : Promise.resolve(),
    ]);
  }
}

main().catch((err) => {
  console.error("Redis migration fatal error:", err?.message || err);
  process.exit(1);
});
