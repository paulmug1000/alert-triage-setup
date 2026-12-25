import { createClient } from "redis";

// Safely parse and log the Redis URL only when REDIS_DEBUG=true (masks password)
if (process.env.REDIS_DEBUG === "true") {
  try {
    const parsedUrl = new URL(process.env.REDIS_URL || "");
    console.log(`Redis config - protocol: ${parsedUrl.protocol}, host: ${parsedUrl.hostname}, port: ${parsedUrl.port}`);
  } catch (e) {
    console.log("Redis config - failed to parse REDIS_URL (undefined or malformed).");
  }
}

const IS_SERVERLESS = Boolean(process.env.VERCEL);

// Create Redis client using a global singleton to prevent
// connection leaks during Next.js Fast Refresh hot reloads.
export const redisClient = global._redisClient || createClient({
  url: process.env.REDIS_URL,
  ...(IS_SERVERLESS ? {} : { pingInterval: 30000 }),
  socket: {
    family: 4,
    keepAlive: 5000,
    rejectUnauthorized: process.env.REDIS_REJECT_UNAUTHORIZED === "false" ? false : true,
    connectTimeout: 15000 // Extended to 15s to see if it's just a slow cold start
  }
});

if (!global._redisClient) {
  global._redisClient = redisClient;
  
  // Add granular event listeners to trace the exact connection lifecycle
  redisClient.on('error', (err) => console.log('🔴 REDIS ERROR:', err.message));
  redisClient.on('connect', () => console.log('🟡 REDIS: TCP Connection established (handshake next).'));
  redisClient.on('ready', () => console.log('🟢 REDIS: Ready and authenticated.'));
  redisClient.on('end', () => console.log('⚪ REDIS: Connection closed.'));
  redisClient.on('reconnecting', () => console.log('🟠 REDIS: Attempting to reconnect...'));

  if (process.env.REDIS_URL) {
    console.log('🔄 REDIS: Initiating connection attempt...');
    global._redisConnectPromise = redisClient
      .connect()
      .catch((err) => {
        console.log('🔴 REDIS FATAL CONNECT ERROR:', err.message);
        return null;
      })
      .finally(() => {
        global._redisConnectPromise = null;
      });
  }
}

/**
 * Waits briefly for the shared Redis client to finish its initial TLS/AUTH handshake
 * on cold serverless invocations so SSR and API cache reads do not miss unnecessarily.
 */
export async function ensureRedisConnected(timeoutMs = 500) {
  if (!process.env.REDIS_URL) return false;
  if (redisClient?.isReady) return true;
  try {
    if (!global._redisConnectPromise && !redisClient.isOpen) {
      global._redisConnectPromise = redisClient
        .connect()
        .catch((err) => {
          console.log('🔴 REDIS FATAL CONNECT ERROR:', err.message);
          return null;
        })
        .finally(() => {
          global._redisConnectPromise = null;
        });
    }
    if (global._redisConnectPromise) {
      await Promise.race([
        global._redisConnectPromise,
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
    if (redisClient?.isOpen && !redisClient?.isReady) {
      await Promise.race([
        new Promise((resolve) => redisClient.once("ready", resolve)),
        new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 300))),
      ]);
    }
  } catch { }
  return Boolean(redisClient?.isReady || redisClient?.isOpen);
}

/**
 * Non-blocking Redis key lookup using cursor SCAN (falling back to KEYS only if scan is unavailable).
 */
export async function scanRedisKeys(pattern, count = 250) {
  if (!redisClient?.isOpen || !pattern) return [];
  if (typeof redisClient.scan !== "function") {
    return typeof redisClient.keys === "function" ? redisClient.keys(pattern).catch(() => []) : [];
  }
  const matched = [];
  let cursor = 0;
  try {
    do {
      const reply = await redisClient.scan(cursor, { MATCH: pattern, COUNT: count });
      const nextCursor = Array.isArray(reply) ? reply[0] : reply?.cursor;
      const keys = Array.isArray(reply) ? reply[1] : reply?.keys;
      if (Array.isArray(keys) && keys.length > 0) {
        matched.push(...keys);
      }
      cursor = Number(nextCursor) || 0;
    } while (cursor !== 0);
  } catch {
    return [];
  }
  return [...new Set(matched)];
}

/**
 * Bounds any Redis command promise with a hard timeout so half-open sockets fail
 * over to DB/memory within a couple seconds instead of hanging a serverless handler.
 */
export async function withRedisTimeout(promiseOrFn, timeoutMs = 2500, label = "redis") {
  const workPromise = Promise.resolve().then(() =>
    typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn
  );
  workPromise.catch(() => {});
  const ms = Math.max(50, Number(timeoutMs) || 2500);
  /** @type {any} */
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Redis ${label} timed out after ${ms}ms`));
    }, ms);
    if (typeof timer?.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}