/**
 * ============================================================================
 * DEMO CLIENT EXTERNAL GOOGLE SHEET CRM SERVICE (APPTEST)
 * ============================================================================
 * Synchronizes APPTEST's open Pipeline jobs to its linked external Google Sheet
 * CRM (`1RtEjduP1j0lqvTvQPgipw15abh9-2vC1NJVTN-nkXWg`, `Sheet1`, header row 3)
 * and pulls CRM deals back into Supabase so CRM integration & triage workflows
 * can be demonstrated and tested end-to-end.
 *
 * Security & Multi-Tenant Controls:
 *   - Strictly allowlisted to canonical client `APPTEST` and `APPTEST_CRM_SHEET_ID`.
 *   - Uses `redirect: "manual"` on every authenticated Google API call.
 *   - Sanitizes every outgoing string cell via `sanitizeFormulaInput()`.
 *   - Supports `dryRun: true` previews with zero external network or DB writes.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../supabaseClient.js";
import { resolveBrokerTokenInProcess } from "../brokerTokenService.js";
import { pullNativeCrmDeals } from "../nativeCrmPullService.js";
import { computeAndPersistNativeMasterComparisons } from "../nativeMasterComparisonService.js";
import { sanitizeFormulaInput } from "../../utils/helpers.js";
import { expandTwoDigitYearDateForUserEntered_ } from "../clientSheetBridgeService.js";
import { isAllowedDemoClientName, getCanonicalDemoClientName } from "./demoClientDataGenerator.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/demoClients/demoClientCrmSheetService.js must never run in browser code.");
}

export const APPTEST_CRM_SHEET_ID = "1RtEjduP1j0lqvTvQPgipw15abh9-2vC1NJVTN-nkXWg";
export const APPTEST_CRM_TAB = "Sheet1";
export const APPTEST_CRM_HEADER_ROW = 3;
export const APPTEST_CRM_FIRST_DATA_ROW = 4;

export const APPTEST_CRM_HEADERS = Object.freeze([
  "Client",
  "Job",
  "Project / retainer",
  "Revenue",
  "Direct costs",
  "Start date",
  "End date",
  "Likelihood",
  "Status",
  "Lead source",
  "Date added to pipeline",
  "Product line",
]);

function safeCellStr(val) {
  return sanitizeFormulaInput(String(val ?? "").trim());
}

function resolveStageLabel(likelihoodPct) {
  const n = Number(likelihoodPct) || 0;
  if (n >= 0.75) return "Negotiation";
  if (n >= 0.5) return "Proposal sent";
  return "Discovery";
}

function encodeA1SheetRange(tabName, cellRange) {
  const escapedTab = `'${String(tabName || APPTEST_CRM_TAB).replace(/'/g, "''")}'`;
  return encodeURIComponent(`${escapedTab}!${cellRange}`);
}

/**
 * Builds 12-column (`A..L`) rows for APPTEST's Google Sheet CRM from open pipeline jobs.
 */
export function buildApptestCrmSheetRows(pipelineJobs = []) {
  const openJobs = (pipelineJobs || []).filter((j) => {
    if (!j) return false;
    if (String(j.tab_type || "").toLowerCase() !== "pipeline") return false;
    if (String(j.copied_to_confirmed || "").trim().toLowerCase() === "yes") return false;
    return true;
  });

  return openJobs.map((j) => {
    const rev = Number(j.revenue) || 0;
    const dc = Number(j.direct_costs) || 0;
    const lik = Number(j.likelihood_pct);
    const likStr = Number.isFinite(lik) ? `${Math.round((lik <= 1 ? lik * 100 : lik))}%` : "50%";
    return [
      safeCellStr(j.customer_name || ""),
      safeCellStr(j.job_name || ""),
      safeCellStr(j.job_type || "Project"),
      rev,
      dc !== 0 ? dc : "",
      expandTwoDigitYearDateForUserEntered_(safeCellStr(j.start_date || "")),
      expandTwoDigitYearDateForUserEntered_(safeCellStr(j.end_date || "")),
      safeCellStr(likStr),
      safeCellStr(resolveStageLabel(lik)),
      safeCellStr(j.lead_source || ""),
      expandTwoDigitYearDateForUserEntered_(safeCellStr(j.date_confirmed || "")),
      safeCellStr(j.product_line || ""),
    ];
  });
}

function assertApptestOnly(ctx, targetSpreadsheetId) {
  const canonical = getCanonicalDemoClientName(ctx?.clientName || "");
  if (!isAllowedDemoClientName(canonical) || canonical !== "APPTEST") {
    throw new Error(`Demo CRM Sheet sync is restricted to APPTEST (received "${ctx?.clientName || ""}").`);
  }
  const resolvedId = String(targetSpreadsheetId || APPTEST_CRM_SHEET_ID).trim();
  if (resolvedId !== APPTEST_CRM_SHEET_ID) {
    throw new Error(`Refusing external CRM write: spreadsheet ID does not match APPTEST's approved CRM sheet.`);
  }
  return resolvedId;
}

/**
 * Syncs open APPTEST pipeline deals into APPTEST's external Google Sheet CRM (`Sheet1!A4:L...`),
 * optionally pulls CRM deals back into Supabase (`crm_deals`), aligns `pulse_jobs.project_code`,
 * and recomputes native Master comparisons.
 */
export async function syncApptestDemoCrmSheet({
  ctx = undefined,
  pipelineJobs = [],
  dryRun = true,
  runPull = true,
  fetchImpl = null,
} = {}) {
  const spreadsheetId = assertApptestOnly(ctx, APPTEST_CRM_SHEET_ID);
  const rows = buildApptestCrmSheetRows(pipelineJobs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      clientName: "APPTEST",
      spreadsheetId,
      tabName: APPTEST_CRM_TAB,
      headerRow: APPTEST_CRM_HEADER_ROW,
      rowCount: rows.length,
      previewRows: rows.slice(0, 12),
    };
  }

  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new Error("Fetch implementation unavailable for Google Sheets CRM sync.");
  }

  const tokenInfo = await resolveBrokerTokenInProcess(ctx, "googlesheet");
  const accessToken =
    tokenInfo?.status === 200
      ? String(tokenInfo?.body?.accessToken || tokenInfo?.body?.access_token || "").trim()
      : "";
  if (!accessToken) {
    throw new Error(
      tokenInfo?.body?.error ||
        "APPTEST Google Sheets OAuth access token is unavailable. Reconnect Google Sheets in Integrations."
    );
  }

  const clearRangeEncoded = encodeA1SheetRange(APPTEST_CRM_TAB, `A${APPTEST_CRM_FIRST_DATA_ROW}:L500`);
  const clearUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${clearRangeEncoded}:clear`;
  const clearRes = await doFetch(clearUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
    redirect: "manual",
  });
  if (!clearRes.ok) {
    const errText = await clearRes.text().catch(() => "");
    throw new Error(`Failed clearing APPTEST CRM sheet rows (HTTP ${clearRes.status}): ${errText.slice(0, 200)}`);
  }

  let writtenRows = 0;
  if (rows.length > 0) {
    const endRow = APPTEST_CRM_HEADER_ROW + rows.length;
    const writeRangeEncoded = encodeA1SheetRange(APPTEST_CRM_TAB, `A${APPTEST_CRM_FIRST_DATA_ROW}:L${endRow}`);
    const writeUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${writeRangeEncoded}?valueInputOption=USER_ENTERED`;
    const writeRes = await doFetch(writeUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        range: `'${APPTEST_CRM_TAB}'!A${APPTEST_CRM_FIRST_DATA_ROW}:L${endRow}`,
        majorDimension: "ROWS",
        values: rows,
      }),
      redirect: "manual",
    });
    if (!writeRes.ok) {
      const errText = await writeRes.text().catch(() => "");
      throw new Error(`Failed writing APPTEST CRM sheet rows (HTTP ${writeRes.status}): ${errText.slice(0, 200)}`);
    }
    writtenRows = rows.length;
  }

  let pullResult = null;
  let alignedJobsCount = 0;
  let comparisonResult = null;

  if (runPull) {
    pullResult = await pullNativeCrmDeals(ctx, {
      scriptPropsOverride: { CRM_SYNC_SWING_OVERRIDE_ONCE: "true" },
      skipComparisonRecompute: true,
    });

    // Align generated APPTEST pipeline jobs' project_code with pulled CRM deal external IDs so Master Comparison matches 1:1
    const supabase = getSupabaseAdmin();
    if (supabase && ctx?.clientId) {
      const { data: pulledDeals, error: dealsErr } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("crm_deals_raw")
          .select("id, external_id, project_code, company_name, deal_name, raw_payload, raw_row")
          .eq("client_id", ctx.clientId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (dealsErr) {
        throw new Error(`Failed reading pulled crm_deals_raw for project_code alignment: ${dealsErr.message}`);
      }
      const dealByKey = new Map();
      for (const d of pulledDeals || []) {
        const rp = d.raw_payload && typeof d.raw_payload === "object" ? d.raw_payload : {};
        const company = String(rp.Client || rp.client || d.company_name || "").trim().toLowerCase();
        const deal = String(rp.Job || rp.job || d.deal_name || "").trim().toLowerCase();
        const key = `${company}|${deal}`;
        const extId = String(
          rp["System ID (Do Not Edit)"] ||
            (Array.isArray(d.raw_row) && d.raw_row.length >= 13 ? d.raw_row[12] : "") ||
            d.project_code ||
            d.external_id ||
            ""
        ).trim();
        if (company && deal && extId && !dealByKey.has(key)) {
          dealByKey.set(key, extId);
        }
      }
      for (const pj of pipelineJobs || []) {
        if (!pj?.id || String(pj.tab_type || "").toLowerCase() !== "pipeline") continue;
        const key = `${String(pj.customer_name || "").trim().toLowerCase()}|${String(pj.job_name || "").trim().toLowerCase()}`;
        const extId = dealByKey.get(key);
        if (extId && extId !== String(pj.project_code || "")) {
          const { error: updErr } = await supabase
            .from("pulse_jobs")
            .update({ project_code: extId })
            .eq("client_id", ctx.clientId)
            .eq("id", pj.id);
          if (!updErr) alignedJobsCount++;
        }
      }
    }

    comparisonResult = await computeAndPersistNativeMasterComparisons(ctx, {
      source: "demo_refresh",
      updateBackfillTimestamp: true,
    });
  }

  return {
    ok: true,
    dryRun: false,
    clientName: "APPTEST",
    spreadsheetId,
    tabName: APPTEST_CRM_TAB,
    writtenRows,
    pullSuccess: Boolean(pullResult?.success),
    pullIncomingCount: Number(pullResult?.rowsCount ?? pullResult?.incomingCount ?? 0) || 0,
    pullError: pullResult?.lastError || "",
    alignedJobsCount,
    comparisonUpdated: Boolean(comparisonResult),
  };
}
