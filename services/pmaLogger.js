import { formatRelativeTime, appendLiveActivityToCache } from "./activityCacheHelpers.js";
import { escapeIlikeExact } from "../utils/helpers.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
} from "./supabaseClient.js";

export const DEFAULT_AC_SHEET_ID = "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
export const PMA_ACTIVITY_LOG_TAB = "PmaActivityLog";

/**
 * Log an activity event performed inside Pulse Management Area (PMA)
 * Appends row to PmaActivityLog on Automation Commander and busts Redis activity cache.
 * Safe & Non-blocking: will never throw to the caller.
 */
export async function logPmaActivity(sheetsOrOptions, maybeOptions = {}) {
  try {
    let sheets = sheetsOrOptions;
    let options = maybeOptions;

    // Support logPmaActivity({ ... }) single argument
    if (sheetsOrOptions && (!sheetsOrOptions.spreadsheets || typeof sheetsOrOptions.spreadsheets !== "object")) {
      options = sheetsOrOptions;
      sheets = null;
    }

    const {
      automationCommanderSheetId = DEFAULT_AC_SHEET_ID,
      clientName = "",
      category = "PMA",
      action = "",
      summary = "",
      details = {},
      user = "",
      userEmail = "",
      actor = "",
    } = options || {};

    const acId = automationCommanderSheetId || DEFAULT_AC_SHEET_ID;
    const nowISO = new Date().toISOString();
    const cleanClient = String(clientName || "").trim();
    const cleanCategory = String(category || "PMA").trim().toUpperCase();
    const cleanAction = String(action || "").trim();
    const cleanSummary = String(summary || "").trim();
    const detailsUserEmail = details && typeof details === "object" ? String(details.userEmail || "").trim() : "";
    const cleanUser = String(userEmail || actor || user || detailsUserEmail || "PMA Admin").trim();
    const detailsStr = typeof details === "string" ? details : JSON.stringify(details || {});
    const detailsObj = typeof details === "object" && details !== null ? details : { raw: detailsStr };

    // 0. Dual-write to Supabase activity_logs if configured
    if (isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { error: sbLogErr } = await sb.from("activity_logs").insert({
            logged_at: nowISO,
            source: "PMA",
            client_name: cleanClient,
            category: cleanCategory,
            action: cleanAction,
            summary: cleanSummary,
            details: detailsObj,
            user_email: cleanUser,
            fingerprint_hash: String(options?.fingerprintHash || ""),
            alert_key: String(options?.alertKey || ""),
          });
          if (sbLogErr) {
            console.warn("⚠️ Supabase activity_logs insert warning in logPmaActivity:", sbLogErr.message);
          }
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase activity_logs insert warning in logPmaActivity:", sbErr.message);
      }
    }

    const redactConsoleSummary =
      cleanCategory === "SALARIES" || /\b(salar|divid|paye|net pay|payslip|payroll)\b/i.test(cleanSummary);
    console.log(
      redactConsoleSummary
        ? `📝 [PMA Log] ${cleanCategory} (${cleanClient || "All"}): ${cleanAction} [summary redacted]`
        : `📝 [PMA Log] ${cleanCategory} (${cleanClient || "All"}): ${cleanAction} - ${cleanSummary}`
    );

    // 2. Non-destructively prepend new event to Redis cache so fresh event is visible immediately
    // without wiping out the 30-second Google Sheets AutoLog scrape!
    try {
      const date = new Date(nowISO);
      const liveEvent = {
        id: `pma_${date.getTime()}_${cleanClient.replace(/\s+/g, "_") || "All"}_${Date.now()}`,
        timestamp: nowISO,
        timestampMs: date.getTime(),
        relativeTime: formatRelativeTime(date),
        clientName: cleanClient,
        category: cleanCategory,
        source: "PMA",
        action: cleanAction,
        summary: cleanSummary,
        structuredDetails: typeof details === "object" ? details : { raw: detailsStr },
        userEmail: cleanUser,
        author: cleanUser,
        isRoutine: false,
        rawDetails: detailsStr ? `${cleanSummary}\n\nDetails: ${detailsStr}` : cleanSummary
      };
      await appendLiveActivityToCache(liveEvent, cleanClient);
      console.log(`⚡ [PMA Log] Prepended live event to Redis activity cache for ${cleanClient || "ALL"}`);
    } catch (cacheErr) {
      console.warn("⚠️ Could not update live Redis cache in logPmaActivity:", cacheErr.message);
    }
  } catch (err) {
    console.error("❌ logPmaActivity error:", err.message);
  }
}

/**
 * Fetch and parse PMA Activity logs from Automation Commander
 */
export async function fetchPmaActivity(_sheets, _automationCommanderSheetId = DEFAULT_AC_SHEET_ID, targetClientName = null, options = {}) {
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
          .eq("source", "PMA")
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
            query = query.ilike("client_name", escapeIlikeExact(targetClientName));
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
        return rows.map((r, idx) => {
          const date = new Date(r.logged_at);
          const client = String(r.client_name || "").trim();
          const category = String(r.category || "PMA").trim().toUpperCase();
          const action = String(r.action || "").trim();
          const summary = String(r.summary || "").trim();
          const user = String(r.user_email || "PMA Admin").trim();
          const structuredDetails = typeof r.details === "object" && r.details !== null ? { ...r.details } : {};
          structuredDetails.pmaAction = action;
          structuredDetails.pmaUser = user;
          structuredDetails.pmaTimestamp = r.logged_at;
          const rawDetails = JSON.stringify(structuredDetails);
          return {
            id: `pma_${date.getTime()}_${client.replace(/\s+/g, "_")}_${r.id || idx}`,
            timestamp: r.logged_at,
            timestampMs: date.getTime(),
            relativeTime: formatRelativeTime(date),
            clientName: client,
            category,
            source: "PMA",
            action,
            summary,
            structuredDetails,
            userEmail: user,
            author: user,
            isRoutine: false,
            rawDetails: `${summary}\n\nDetails: ${rawDetails}`,
          };
        });
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase fetchPmaActivity error:", sbErr.message);
    }
  }

  return [];
}
