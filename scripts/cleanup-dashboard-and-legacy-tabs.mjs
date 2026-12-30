/**
 * ============================================================================
 * PULSE PHASE 2 (CLEANUP): DASHBOARD ROW 58+ & LEGACY TABS CLEANUP CLI
 * ============================================================================
 * Removes rows 58..end (`startIndex: 57`) from the `Dashboard` tab on the
 * Client Sheet Template (`--template`) and/or client Google Sheets
 * (`--client "<Name>"` or `--all-clients`), deletes obsolete `FormCheck` tabs
 * everywhere plus `Copy of MgmtRep` on `Incredibble`, trims `KeyInfo!D6`
 * currency formatting rules referencing `Dashboard` rows above 57, and syncs
 * `pulse_sheet_bridge_baselines` (`tabs.KeyInfo.values[5][3]` + deleted tab
 * keys) so the outbound bridge never reverts `KeyInfo!D6`.
 *
 * Security & Safety (`AGENTS.md` Rule 15):
 *   - Strictly defaults to `--dry-run` (requires explicit `--apply` to mutate).
 *   - Requires at least one of `--client "<Name>"`, `--template`, or `--all-clients`.
 *   - Fails closed if `Dashboard` protection sets `requestingUserCanEdit === false`
 *     or if row 54 safety anchor (`Net profit (excl divs as sal)`) mismatches.
 *
 * Usage:
 *   node --env-file=.env.local scripts/cleanup-dashboard-and-legacy-tabs.mjs --template --all-clients
 *   node --env-file=.env.local scripts/cleanup-dashboard-and-legacy-tabs.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/cleanup-dashboard-and-legacy-tabs.mjs --template --all-clients --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

export const DASHBOARD_KEEP_ROW_COUNT = 57;
export const LEGACY_TABS_ALL_CLIENTS = ["FormCheck"];
export const LEGACY_TABS_BY_CLIENT = Object.freeze({
  incredibble: ["Copy of MgmtRep"],
});

const FORMULA_ERROR_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!)/i;

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

export function parseCliArgs(argv = []) {
  const opts = {
    clientName: "",
    template: false,
    allClients: false,
    dryRun: true,
    apply: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "").trim();
    if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.apply = false;
      opts.dryRun = true;
    } else if (a === "--template") {
      opts.template = true;
    } else if (a === "--all-clients") {
      opts.allClients = true;
    } else if (a === "--client" && argv[i + 1]) {
      opts.clientName = String(argv[++i]).trim();
    } else if (a.startsWith("--client=")) {
      opts.clientName = a.slice("--client=".length).trim();
    }
  }
  return opts;
}

/**
 * Strips `Dashboard | <Range> | <Decimals>` rules from a `KeyInfo!D6` string
 * whenever any row integer in `<Range>` exceeds `maxAllowedRow`.
 */
export function stripHighDashboardCurrencyRules(d6Str, maxAllowedRow = DASHBOARD_KEEP_ROW_COUNT) {
  const raw = String(d6Str ?? "");
  if (!raw.trim()) {
    return { nextValue: raw, removedRules: [], changed: false };
  }

  const tokens = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const kept = [];
  const removedRules = [];

  for (const token of tokens) {
    const parts = token.split("|");
    if (parts.length === 3 && parts[0].trim().toLowerCase() === "dashboard") {
      const rangePart = parts[1].trim();
      const rowNums = [...rangePart.matchAll(/(\d+)/g)].map((m) => Number.parseInt(m[1], 10));
      if (rowNums.some((n) => Number.isFinite(n) && n > maxAllowedRow)) {
        removedRules.push(token);
        continue;
      }
    }
    kept.push(token);
  }

  const nextValue = kept.join(", ");
  const changed = removedRules.length > 0 && nextValue !== raw.trim();
  return {
    nextValue: changed ? nextValue : raw,
    removedRules,
    changed,
  };
}

function getLegacyTabSetForTarget_(targetName, isTemplate) {
  const names = [...LEGACY_TABS_ALL_CLIENTS];
  if (!isTemplate) {
    const extra = LEGACY_TABS_BY_CLIENT[String(targetName || "").trim().toLowerCase()];
    if (Array.isArray(extra)) names.push(...extra);
  }
  return new Set(names);
}

/**
 * Pure planner computing batchUpdate requests, `KeyInfo!D6` update, and
 * bridge baseline updates for a single workbook.
 */
export function planSpreadsheetCleanup({
  targetName = "",
  isTemplate = false,
  sheetsMeta = [],
  dashboardColA = [],
  keyInfoD6 = "",
  baselineTabs = null,
} = {}) {
  const batchRequests = [];
  const tabsToDelete = [];
  let blockedReason = null;
  let deleteDimensionRange = null;

  const dashSheet = (Array.isArray(sheetsMeta) ? sheetsMeta : []).find(
    (s) => s?.properties?.title === "Dashboard"
  );

  if (!dashSheet) {
    blockedReason = "Missing Dashboard tab";
  } else {
    const dashSheetId = dashSheet.properties?.sheetId;
    const rowCount = Number(dashSheet.properties?.gridProperties?.rowCount ?? 0);
    const protections = Array.isArray(dashSheet.protectedRanges) ? dashSheet.protectedRanges : [];
    if (protections.some((p) => p && p.requestingUserCanEdit === false)) {
      blockedReason = "Dashboard has a protection with requestingUserCanEdit === false";
    } else if (!Number.isInteger(dashSheetId)) {
      blockedReason = "Dashboard sheetId is missing or non-integer";
    } else if (rowCount > DASHBOARD_KEEP_ROW_COUNT) {
      const r54Label = String(dashboardColA[53] ?? "").trim();
      const r55To57NonEmpty = [54, 55, 56]
        .map((idx) => ({ row: idx + 1, value: String(dashboardColA[idx] ?? "").trim() }))
        .filter((x) => x.value !== "");

      if (!/net profit.*excl divs/i.test(r54Label)) {
        blockedReason = `Row 54 safety anchor mismatch (expected /net profit.*excl divs/i, got "${r54Label}")`;
      } else if (r55To57NonEmpty.length > 0) {
        blockedReason = `Rows 55-57 expected blank, found: ${JSON.stringify(r55To57NonEmpty)}`;
      } else {
        deleteDimensionRange = {
          sheetId: dashSheetId,
          dimension: "ROWS",
          startIndex: DASHBOARD_KEEP_ROW_COUNT,
          endIndex: rowCount,
        };
        batchRequests.push({ deleteDimension: { range: deleteDimensionRange } });
      }
    }
  }

  const targetLegacyTabs = getLegacyTabSetForTarget_(targetName, isTemplate);
  for (const s of Array.isArray(sheetsMeta) ? sheetsMeta : []) {
    const title = s?.properties?.title;
    const sheetId = s?.properties?.sheetId;
    if (title && targetLegacyTabs.has(title) && Number.isInteger(sheetId)) {
      tabsToDelete.push({ title, sheetId, hidden: Boolean(s?.properties?.hidden) });
      batchRequests.push({ deleteSheet: { sheetId } });
    }
  }

  const d6Plan = stripHighDashboardCurrencyRules(keyInfoD6, DASHBOARD_KEEP_ROW_COUNT);

  let baselineNeedsUpdate = false;
  let baselineRemovedTabKeys = [];
  let baselineNextD6 = null;
  if (!isTemplate && baselineTabs && typeof baselineTabs === "object") {
    const baseD6 = baselineTabs?.KeyInfo?.values?.[5]?.[3];
    if (typeof baseD6 === "string" && baseD6.trim()) {
      const baseD6Plan = stripHighDashboardCurrencyRules(baseD6, DASHBOARD_KEEP_ROW_COUNT);
      if (baseD6Plan.changed) {
        baselineNeedsUpdate = true;
        baselineNextD6 = baseD6Plan.nextValue;
      }
    }
    for (const t of targetLegacyTabs) {
      if (Object.prototype.hasOwnProperty.call(baselineTabs, t)) {
        baselineRemovedTabKeys.push(t);
        baselineNeedsUpdate = true;
      }
    }
  }

  return {
    blockedReason,
    dashRowCountBefore: Number(dashSheet?.properties?.gridProperties?.rowCount ?? 0),
    deleteDimensionRange,
    rowsToDeleteCount: deleteDimensionRange
      ? deleteDimensionRange.endIndex - deleteDimensionRange.startIndex
      : 0,
    tabsToDelete,
    batchRequests,
    keyInfoD6Changed: d6Plan.changed,
    keyInfoD6Next: d6Plan.nextValue,
    keyInfoD6RemovedRules: d6Plan.removedRules,
    baselineNeedsUpdate,
    baselineNextD6,
    baselineRemovedTabKeys,
  };
}

function scanDashboardFormulaErrors_(grid = []) {
  const errors = [];
  for (let r0 = 0; r0 < grid.length; r0++) {
    const row = Array.isArray(grid[r0]) ? grid[r0] : [];
    for (let c0 = 0; c0 < row.length; c0++) {
      const s = String(row[c0] ?? "").trim();
      if (FORMULA_ERROR_RE.test(s)) {
        errors.push({ row: r0 + 1, col: c0 + 1, value: s });
      }
    }
  }
  return errors;
}

async function processSpreadsheetTarget_({
  rawSheets,
  withRetry,
  supabase,
  targetName,
  spreadsheetId,
  ctx = null,
  isTemplate = false,
  dryRun = true,
  loadBaselineRecord_,
  saveBaselineRecord_,
}) {
  const metaResp = await withRetry(() =>
    rawSheets.spreadsheets.get({
      spreadsheetId,
      fields: "properties.title,sheets(properties(sheetId,title,hidden,gridProperties),protectedRanges)",
    })
  );
  const sheetTitle = metaResp?.data?.properties?.title || spreadsheetId;
  const sheetsMeta = metaResp?.data?.sheets || [];
  const dashMeta = sheetsMeta.find((s) => s?.properties?.title === "Dashboard");
  const dashRowCount = Number(dashMeta?.properties?.gridProperties?.rowCount ?? 0);
  const colARange =
    dashRowCount > 0 ? `Dashboard!A1:A${Math.min(75, dashRowCount)}` : "Dashboard!A1:A1";

  const [valuesResp, baseline] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: [colARange, "KeyInfo!D6"],
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
    !isTemplate && ctx ? loadBaselineRecord_(supabase, ctx).catch(() => null) : Promise.resolve(null),
  ]);

  const dashboardColA = (valuesResp?.data?.valueRanges?.[0]?.values || []).map((r) => r?.[0] ?? "");
  const keyInfoD6 = String(valuesResp?.data?.valueRanges?.[1]?.values?.[0]?.[0] ?? "");

  const plan = planSpreadsheetCleanup({
    targetName,
    isTemplate,
    sheetsMeta,
    dashboardColA,
    keyInfoD6,
    baselineTabs: baseline?.tabs || null,
  });

  const summary = {
    mode: dryRun ? "DRY_RUN" : "APPLY",
    isTemplate,
    targetName,
    spreadsheetId,
    spreadsheetTitle: sheetTitle,
    blockedReason: plan.blockedReason,
    dashRowCountBefore: plan.dashRowCountBefore,
    rowsToDeleteCount: plan.rowsToDeleteCount,
    tabsToDelete: plan.tabsToDelete.map((t) => t.title),
    keyInfoD6Changed: plan.keyInfoD6Changed,
    keyInfoD6RemovedCount: plan.keyInfoD6RemovedRules.length,
    baselineNeedsUpdate: plan.baselineNeedsUpdate,
    baselineRemovedTabKeys: plan.baselineRemovedTabKeys,
    appliedBatchRequests: 0,
    appliedKeyInfoD6Update: false,
    appliedBaselineUpdate: false,
    verified: null,
  };

  if (plan.blockedReason) {
    throw new Error(`[${targetName}] Safety check failed: ${plan.blockedReason}`);
  }

  if (dryRun) {
    return summary;
  }

  if (plan.batchRequests.length > 0) {
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: plan.batchRequests },
      })
    );
    summary.appliedBatchRequests = plan.batchRequests.length;
  }

  if (plan.keyInfoD6Changed) {
    await withRetry(() =>
      rawSheets.spreadsheets.values.update({
        spreadsheetId,
        range: "KeyInfo!D6",
        valueInputOption: "RAW",
        requestBody: { values: [[plan.keyInfoD6Next]] },
      })
    );
    summary.appliedKeyInfoD6Update = true;
  }

  if (!isTemplate && plan.baselineNeedsUpdate && baseline?.tabs && ctx) {
    const nextTabs = { ...baseline.tabs };
    for (const k of plan.baselineRemovedTabKeys) {
      delete nextTabs[k];
    }
    if (plan.baselineNextD6 !== null && nextTabs.KeyInfo && Array.isArray(nextTabs.KeyInfo.values)) {
      const nextKiValues = nextTabs.KeyInfo.values.map((r) => (Array.isArray(r) ? [...r] : []));
      while (nextKiValues.length <= 5) nextKiValues.push([]);
      while (nextKiValues[5].length <= 3) nextKiValues[5].push("");
      nextKiValues[5][3] = plan.baselineNextD6;
      nextTabs.KeyInfo = { ...nextTabs.KeyInfo, values: nextKiValues };
    }
    await saveBaselineRecord_(supabase, ctx, { ...baseline, tabs: nextTabs });
    summary.appliedBaselineUpdate = true;
  }

  // Post-apply verification read
  const [postMetaResp, postValResp] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.get({
        spreadsheetId,
        fields: "sheets.properties(title,gridProperties.rowCount)",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: ["Dashboard!A1:AX54", "KeyInfo!D6"],
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
  ]);

  const postSheets = postMetaResp?.data?.sheets || [];
  const postTitles = new Set(postSheets.map((s) => s?.properties?.title).filter(Boolean));
  const postDashRows = Number(
    postSheets.find((s) => s?.properties?.title === "Dashboard")?.properties?.gridProperties?.rowCount ?? 0
  );
  const postDashGrid = postValResp?.data?.valueRanges?.[0]?.values || [];
  const postD6 = String(postValResp?.data?.valueRanges?.[1]?.values?.[0]?.[0] ?? "");
  const postFormulaErrors = scanDashboardFormulaErrors_(postDashGrid);

  const legacyStillPresent = [...getLegacyTabSetForTarget_(targetName, isTemplate)].filter((t) =>
    postTitles.has(t)
  );
  const postD6Residual = stripHighDashboardCurrencyRules(postD6, DASHBOARD_KEEP_ROW_COUNT);

  if (postDashRows !== DASHBOARD_KEEP_ROW_COUNT) {
    throw new Error(
      `[${targetName}] Post-apply verification failed: Dashboard rowCount=${postDashRows}, expected ${DASHBOARD_KEEP_ROW_COUNT}`
    );
  }
  if (legacyStillPresent.length > 0) {
    throw new Error(
      `[${targetName}] Post-apply verification failed: legacy tab(s) still present: ${legacyStillPresent.join(", ")}`
    );
  }
  if (postD6Residual.changed) {
    throw new Error(
      `[${targetName}] Post-apply verification failed: KeyInfo!D6 still contains high Dashboard rules: ${postD6Residual.removedRules.join(", ")}`
    );
  }
  if (postFormulaErrors.length > 0) {
    throw new Error(
      `[${targetName}] Post-apply verification failed: ${postFormulaErrors.length} formula error(s) in Dashboard!A1:AX54: ${JSON.stringify(postFormulaErrors.slice(0, 5))}`
    );
  }

  summary.verified = {
    dashRowCountAfter: postDashRows,
    legacyTabsRemaining: legacyStillPresent.length,
    highD6RulesRemaining: postD6Residual.removedRules.length,
    formulaErrorsInA1AX54: postFormulaErrors.length,
  };

  return summary;
}

async function fetchAllClientRows_(supabase) {
  const out = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, status, metadata")
      .order("client_name", { ascending: true })
      .range(from, from + 499);
    if (error) throw new Error(`Failed loading clients: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 500) break;
  }
  return out;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseCliArgs(process.argv.slice(2));

  if (!opts.clientName && !opts.template && !opts.allClients) {
    console.error(
      'Error: at least one of --client "<Name>", --template, or --all-clients is required (defaults to --dry-run; pass --apply to execute).'
    );
    process.exit(1);
  }

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext, isVirtualSupabaseSheetId },
    { getPrimaryRawGoogleClients, withRetry },
    { loadBaselineRecord_, saveBaselineRecord_ },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineCore.js"),
    import("../services/sheetsClient.js"),
    import("../services/clientSheetBridgeService.js"),
  ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) {
    throw new Error("Raw Google Sheets Service Account client unavailable.");
  }

  const targets = [];

  if (opts.template) {
    const { data: tplRow, error: tplErr } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "client_provisioning_templates")
      .maybeSingle();
    if (tplErr) throw new Error(`Failed loading template config: ${tplErr.message}`);
    const tplId = String(tplRow?.value?.clientTemplateId || "").trim();
    if (!tplId) throw new Error("clientTemplateId not configured in system_config.");
    targets.push({
      targetName: "[TEMPLATE] Client Template",
      spreadsheetId: tplId,
      isTemplate: true,
      ctx: null,
    });
  }

  if (opts.allClients) {
    const rows = await fetchAllClientRows_(supabase);
    for (const row of rows) {
      const sid = String(row?.client_sheet_id || "").trim();
      if (!sid || isVirtualSupabaseSheetId(sid)) continue;
      let ctx = null;
      try {
        ctx = await resolveSupabaseSheetContext({ clientName: row.client_name });
      } catch {
        ctx = null;
      }
      targets.push({
        targetName: row.client_name,
        spreadsheetId: sid,
        isTemplate: false,
        ctx,
      });
    }
  } else if (opts.clientName) {
    const ctx = await resolveSupabaseSheetContext({ clientName: opts.clientName });
    if (!ctx?.clientId) {
      throw new Error(`Client "${opts.clientName}" not found in Supabase.`);
    }
    if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
      console.log(`[dryRun=${opts.dryRun}] "${ctx.clientName}" has no Google Client Sheet linked.`);
      return;
    }
    targets.push({
      targetName: ctx.clientName,
      spreadsheetId: ctx.clientSheetId,
      isTemplate: false,
      ctx,
    });
  }

  const results = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const res = await processSpreadsheetTarget_({
      rawSheets,
      withRetry,
      supabase,
      targetName: t.targetName,
      spreadsheetId: t.spreadsheetId,
      ctx: t.ctx,
      isTemplate: t.isTemplate,
      dryRun: opts.dryRun,
      loadBaselineRecord_,
      saveBaselineRecord_,
    });
    results.push(res);
  }

  console.log(
    JSON.stringify({ mode: opts.dryRun ? "DRY_RUN" : "APPLY", count: results.length, results }, null, 2)
  );
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, "/"));

if (isDirectRun) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("cleanup-dashboard-and-legacy-tabs failed:", err);
      process.exit(1);
    });
}
