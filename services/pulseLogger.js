import { formatRelativeTime, appendLiveActivityToCache } from "./activityCacheHelpers.js";
import { escapeIlikeExact } from "../utils/helpers.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
} from "./supabaseClient.js";

export const DEFAULT_AC_SHEET_ID = "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
export const PULSE_ACTIVITY_LOG_TAB = "PulseActivityLog";

/**
 * Log an activity event performed inside Pulse Portal or Authentication
 * Inserts into Supabase activity_logs and prepends into Redis activity cache.
 * Safe & Non-blocking: will never throw to the caller.
 */
export async function logPulseActivity(_sheets, {
  clientName = "System",
  category = "PULSE",
  action = "",
  summary = "",
  details = {},
  user = "System"
}) {
  try {
    const nowISO = new Date().toISOString();
    const cleanClient = String(clientName || "System").trim();
    const cleanCategory = String(category || "PULSE").trim().toUpperCase();
    const cleanAction = String(action || "").trim();
    const cleanSummary = String(summary || "").trim();
    const cleanUser = String(user || "System").trim();
    const detailsStr = typeof details === "string" ? details : JSON.stringify(details || {});
    const detailsObj = typeof details === "object" && details !== null ? details : { raw: detailsStr };

    // 0. Dual-write to Supabase activity_logs if configured
    if (isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { error: sbLogErr } = await sb.from("activity_logs").insert({
            logged_at: nowISO,
            source: "PULSE",
            client_name: cleanClient,
            category: cleanCategory,
            action: cleanAction,
            summary: cleanSummary,
            details: detailsObj,
            user_email: cleanUser,
          });
          if (sbLogErr) {
            console.warn("⚠️ Supabase activity_logs insert warning in logPulseActivity:", sbLogErr.message);
          }
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase activity_logs insert warning in logPulseActivity:", sbErr.message);
      }
    }

    console.log(`📝 [Pulse Log] ${cleanCategory} (${cleanClient}): ${cleanAction} - ${cleanSummary}`);

    // 2. Non-destructively prepend new event to Redis cache so fresh event is visible immediately
    // without wiping out the 30-second Google Sheets AutoLog scrape!
    try {
      const date = new Date(nowISO);
      const liveEvent = {
        id: `pulse_${date.getTime()}_${cleanClient.replace(/\s+/g, "_") || "System"}_${Date.now()}`,
        timestamp: nowISO,
        timestampMs: date.getTime(),
        relativeTime: formatRelativeTime(date),
        clientName: cleanClient,
        category: cleanCategory,
        source: "user",
        action: cleanAction,
        summary: cleanSummary,
        structuredDetails: typeof details === "object" ? details : { raw: detailsStr },
        userEmail: cleanUser,
        author: cleanUser,
        isRoutine: false,
        rawDetails: detailsStr ? `${cleanSummary}\n\nDetails: ${detailsStr}` : cleanSummary
      };
      await appendLiveActivityToCache(liveEvent, cleanClient);
      console.log(`⚡ [Pulse Log] Prepended live event to Redis activity cache for ${cleanClient || "System"}`);
    } catch (cacheErr) {
      console.warn("⚠️ Could not update live Redis cache in logPulseActivity:", cacheErr.message);
    }

    // 3. Optional periodic pruning handled above when writing to legacy PulseActivityLog tab
  } catch (err) {
    console.error("❌ logPulseActivity error:", err.message);
  }
}

/**
 * Fetch and parse Pulse Activity logs from Supabase activity_logs
 */
export async function fetchPulseActivity(_sheets, _automationCommanderSheetId = DEFAULT_AC_SHEET_ID, targetClientName = null, options = {}) {
  if (await isSupabaseControlPlaneActive()) {
    try {
      const sb = getSupabaseAdmin();
      const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
      const PAGE_SIZE = 1000;
      const MAX_FETCH_ROWS = 5000;
      const categories = Array.isArray(options?.categories) && options.categories.length > 0
        ? options.categories.map((c) => String(c || "").trim()).filter(Boolean)
        : null;
      const rows = [];
      let fetchError = null;
      for (let from = 0; from < MAX_FETCH_ROWS; from += PAGE_SIZE) {
        let query = sb
          .from("activity_logs")
          .select("id, logged_at, client_name, category, action, summary, details, user_email")
          .eq("source", "PULSE")
          .gte("logged_at", thirtyDaysAgo)
          .order("logged_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, from + PAGE_SIZE - 1);
        if (categories) {
          query = query.in("category", categories);
        }
        if (targetClientName && targetClientName !== "ALL") {
          if (String(targetClientName).trim().toUpperCase() === "SYSTEM") {
            query = query.or('client_name.ilike."System",client_name.ilike."Multi-Client",client_name.ilike."Unregistered",client_name.ilike."Global",client_name.eq.,client_name.is.null');
          } else {
            const quotedExact = `"${String(escapeIlikeExact(targetClientName)).replace(/"/g, '\\"')}"`;
            query = query.or(`client_name.ilike.${quotedExact},client_name.ilike."Multi-Client"`);
          }
        }
        const { data: pageRows, error } = await query;
        if (error) {
          fetchError = error;
          break;
        }
        if (!Array.isArray(pageRows) || pageRows.length === 0) break;
        rows.push(...pageRows);
        if (pageRows.length < PAGE_SIZE) break;
      }
      if (!fetchError) {
        const events = [];
        rows.forEach((r, idx) => {
          const client = String(r.client_name || "").trim();
          const category = String(r.category || "PULSE").trim().toUpperCase();
          const action = String(r.action || "").trim();
          const summary = String(r.summary || "").trim();
          const user = String(r.user_email || "System").trim();
          const structuredDetails = typeof r.details === "object" && r.details !== null ? { ...r.details } : {};
          const rawDetails = JSON.stringify(structuredDetails);

          if (targetClientName && targetClientName !== "ALL") {
            if (String(targetClientName).trim().toUpperCase() === "SYSTEM") {
              const isSystem =
                !client ||
                client === "System" ||
                client === "Multi-Client" ||
                client === "Unregistered" ||
                client === "Global" ||
                category === "AUTH" ||
                category === "SECURITY" ||
                category === "PORTAL";
              if (!isSystem) return;
            } else {
              let matches = client && client.toLowerCase() === targetClientName.toLowerCase();
              if (!matches && Array.isArray(structuredDetails.assignedClients)) {
                matches = structuredDetails.assignedClients.some(ac => String(ac).toLowerCase() === targetClientName.toLowerCase());
              }
              if (!matches) return;
            }
          }

          const date = new Date(r.logged_at);
          structuredDetails.pulseAction = action;
          structuredDetails.pulseUser = user;
          structuredDetails.pulseTimestamp = r.logged_at;

          events.push({
            id: `pulse_${date.getTime()}_${client.replace(/\s+/g, "_")}_${r.id || idx}`,
            timestamp: r.logged_at,
            timestampMs: date.getTime(),
            relativeTime: formatRelativeTime(date),
            clientName: client,
            category,
            source: "user",
            action,
            summary,
            structuredDetails,
            userEmail: user,
            author: user,
            isRoutine: false,
            rawDetails: `${summary}\n\nDetails: ${rawDetails}`,
          });
        });
        return events;
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase fetchPulseActivity error:", sbErr.message);
    }
  }

  return [];
}

/**
 * Fetch dedicated Security and Auth audit log entries for Admin Settings table
 */
export async function fetchSecurityAuditLogs(_sheets, _automationCommanderSheetId = DEFAULT_AC_SHEET_ID, limit = 100) {
  if (await isSupabaseControlPlaneActive()) {
    try {
      const sb = getSupabaseAdmin();
      const PAGE_SIZE = 1000;
      const MAX_FETCH_ROWS = 5000;
      const authLogs = [];
      let fetchError = null;
      for (let from = 0; from < MAX_FETCH_ROWS && authLogs.length < limit; from += PAGE_SIZE) {
        const { data: rows, error } = await sb
          .from("activity_logs")
          .select("*")
          .or('category.in.("AUTH","SECURITY"),action.ilike.USER_%,action.ilike.%LOGIN%,action.ilike.%AUTH%,action.ilike.%PORTAL%')
          .order("logged_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, from + PAGE_SIZE - 1);
        if (error) {
          fetchError = error;
          break;
        }
        if (!Array.isArray(rows) || rows.length === 0) break;
        for (const r of rows) {
          const category = String(r.category || "").trim().toUpperCase();
          const action = String(r.action || "").trim();
          const isAuthEvent = category === "AUTH" || category === "SECURITY" || action.includes("LOGIN") || action.includes("AUTH") || action.includes("PORTAL") || action.startsWith("USER_");
          if (!isAuthEvent) continue;
          const structuredDetails = typeof r.details === "object" && r.details !== null ? r.details : {};
          authLogs.push({
            id: `sec_${r.id}_${r.logged_at}`,
            timestamp: r.logged_at,
            client: String(r.client_name || "").trim(),
            category,
            action,
            summary: String(r.summary || "").trim(),
            user: String(r.user_email || "").trim(),
            ip: structuredDetails.ip || "-",
            provider: structuredDetails.provider || "-",
            details: structuredDetails,
          });
          if (authLogs.length >= limit) break;
        }
        if (rows.length < PAGE_SIZE) break;
      }
      if (!fetchError) {
        return authLogs;
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase fetchSecurityAuditLogs error:", sbErr.message);
    }
  }

  return [];
}
