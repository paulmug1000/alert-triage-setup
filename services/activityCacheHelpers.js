import { redisClient } from "./redisClient.js";

export const REDIS_ACTIVITY_PREFIX = "pulse:activity:v2:";
export const CACHE_TTL_SECONDS = 5 * 60; // 5 minutes for aggregated timelines (invalidated immediately on sync)

/**
 * Human-friendly relative date formatting (e.g. "Today 10:15 am", "Yesterday 8:20 pm")
 */
export function formatRelativeTime(date, baseDate = new Date()) {
  if (!date) return "";
  const d = new Date(date);
  const now = new Date(baseDate);

  const isSameDay = (d1, d2) =>
    d1.getUTCFullYear() === d2.getUTCFullYear() &&
    d1.getUTCMonth() === d2.getUTCMonth() &&
    d1.getUTCDate() === d2.getUTCDate();

  const timeStr = d.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "UTC"
  }).toLowerCase();

  const yesterday = new Date(now);
  yesterday.setUTCDate(now.getUTCDate() - 1);

  if (isSameDay(d, now)) {
    return `Today ${timeStr}`;
  } else if (isSameDay(d, yesterday)) {
    return `Yesterday ${timeStr}`;
  } else {
    const diffDays = Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays < 7) {
      const weekday = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
      return `${weekday} ${timeStr}`;
    } else {
      const dayMonth = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
      return `${dayMonth}, ${timeStr}`;
    }
  }
}

/**
 * Deduplicate adjacent identical events
 */
export function deduplicateEvents(events) {
  if (!Array.isArray(events) || events.length < 2) return events;
  const deduped = [];
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.clientName === cur.clientName &&
      prev.summary === cur.summary &&
      Math.abs(prev.timestampMs - cur.timestampMs) < 60000 // within 1 minute
    ) {
      continue;
    }
    deduped.push(cur);
  }
  return deduped;
}

/**
 * Non-destructive live update to Redis activity cache:
 * Instead of busting (deleting) the 30-second AutoLog scrape,
 * this prepends the new live event into the existing cached payload in Redis.
 */
export async function appendLiveActivityToCache(newEvent, clientName = null) {
  if (!newEvent || !redisClient?.isOpen) return;
  try {
    const keys = [
      `${REDIS_ACTIVITY_PREFIX}all:normal`,
      `${REDIS_ACTIVITY_PREFIX}all:with_routine`
    ];
    const cleanClient = String(clientName || newEvent.clientName || "").trim();
    if (cleanClient && cleanClient.toLowerCase() !== "system") {
      keys.push(
        `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:normal`,
        `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:with_routine`
      );
    }

    for (const key of keys) {
      const cached = await redisClient.get(key);
      if (!cached) continue;
      const parsed = JSON.parse(cached);

      // 1. All-clients cache structure ({ clients: {}, allEvents: [] })
      if (parsed.allEvents) {
        const existingAll = parsed.allEvents || [];
        parsed.allEvents = deduplicateEvents([newEvent, ...existingAll]);

        if (!parsed.clients) parsed.clients = {};
        const clientKeyLower = new Map(
          Object.keys(parsed.clients)
            .filter((k) => k !== "SYSTEM")
            .map((k) => [k.toLowerCase(), k])
        );
        const lowerClient = cleanClient.toLowerCase();
        const catUpper = String(newEvent?.category || "").trim().toUpperCase();
        let attachedToTenant = false;

        if (cleanClient && !["system", "multi-client", "unregistered", "global"].includes(lowerClient)) {
          const targetKey = parsed.clients[cleanClient]
            ? cleanClient
            : clientKeyLower.get(lowerClient) || cleanClient;
          if (!parsed.clients[targetKey]) {
            parsed.clients[targetKey] = { events: [], totalEvents: 0 };
          }
          const clientEvents = parsed.clients[targetKey].events || [];
          parsed.clients[targetKey].events = deduplicateEvents([newEvent, ...clientEvents]);
          parsed.clients[targetKey].totalEvents = parsed.clients[targetKey].events.length;
          attachedToTenant = true;
        }

        if (Array.isArray(newEvent?.structuredDetails?.assignedClients)) {
          for (const ac of newEvent.structuredDetails.assignedClients) {
            const acKey = clientKeyLower.get(String(ac || "").trim().toLowerCase());
            if (acKey && parsed.clients[acKey]) {
              const acEvents = parsed.clients[acKey].events || [];
              parsed.clients[acKey].events = deduplicateEvents([newEvent, ...acEvents]);
              parsed.clients[acKey].totalEvents = parsed.clients[acKey].events.length;
              attachedToTenant = true;
            }
          }
        }

        const isSys =
          !attachedToTenant ||
          !lowerClient ||
          ["system", "multi-client", "unregistered", "global"].includes(lowerClient) ||
          ((catUpper === "AUTH" || catUpper === "SECURITY" || catUpper === "PORTAL") && !clientKeyLower.has(lowerClient));
        if (isSys) {
          if (!parsed.clients.SYSTEM) {
            parsed.clients.SYSTEM = { events: [], totalEvents: 0 };
          }
          const sysEvents = parsed.clients.SYSTEM.events || [];
          parsed.clients.SYSTEM.events = deduplicateEvents([newEvent, ...sysEvents]);
          parsed.clients.SYSTEM.totalEvents = parsed.clients.SYSTEM.events.length;
        }

        parsed.cachedAt = new Date().toISOString();
        await redisClient.set(key, JSON.stringify(parsed), { EX: CACHE_TTL_SECONDS });
      }
      // 2. Single client cache structure ({ clientName, events: [], totalEvents })
      else if (parsed.events) {
        const existingClientEvents = parsed.events || [];
        parsed.events = deduplicateEvents([newEvent, ...existingClientEvents]);
        parsed.totalEvents = parsed.events.length;
        parsed.cachedAt = new Date().toISOString();
        await redisClient.set(key, JSON.stringify(parsed), { EX: CACHE_TTL_SECONDS });
      }
    }
  } catch (err) {
    console.warn("⚠️ Could not prepend live event to Redis activity cache:", err.message);
  }
}

/**
 * Invalidates Redis activity cache keys for a specific client (and global all-clients cache)
 * after an automated AutoLog sequence completes.
 */
export async function invalidateClientActivityCache(clientName) {
  if (!redisClient?.isOpen) return;
  const cleanClient = String(clientName || "").trim();
  const keys = [
    `${REDIS_ACTIVITY_PREFIX}all:normal`,
    `${REDIS_ACTIVITY_PREFIX}all:with_routine`,
  ];
  if (cleanClient) {
    keys.push(
      `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:normal`,
      `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:with_routine`,
      `${REDIS_ACTIVITY_PREFIX}autolog:${cleanClient}:normal`,
      `${REDIS_ACTIVITY_PREFIX}autolog:${cleanClient}:with_routine`
    );
  }
  try {
    await redisClient.del(keys);
  } catch (err) {
    console.warn("⚠️ Could not invalidate Redis activity cache:", err.message);
  }
}
