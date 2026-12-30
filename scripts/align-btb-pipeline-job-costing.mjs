/**
 * ============================================================================
 * BEYOND THE BLUEPRINT (BTB) PIPELINE JOB COSTING ALIGNMENT SCRIPT (--dry-run)
 * ============================================================================
 * Aligns Beyond the Blueprint's live `Pipeline` Google Sheet tab and Supabase
 * `pulse_jobs` / `pulse_job_expenses` rows with the unified Job Costing model:
 *   1. Populates `Pipeline!F1:AB1` Job Costing headers (`R1` kept blank).
 *   2. Copies column visibility & widths from `Confirmed!F..AE` (keeping Col R hidden)
 *      and applies Job Costing number/date/percent/text formatting across `F:AB`.
 *   3. Option 1 for ALL occupied Pipeline rows (plus unoccupied template rows
 *      `2..rowCount`): backfills blank `F/G/I` from `AL/AM/AG`, replaces legacy
 *      `AN = =J{r}` with static numeric likelihood and clears empty `Y = =I{r}*X{r}`,
 *      and stamps canonical `Confirmed`-identical formulas (`K, M:O, U, AG:AH,
 *      AL:AM, AO`) while updating Supabase `jc_*`, `direct_costs`, `semantic_formulas`,
 *      `custom_formulas`, `field_formulas`, `raw_scalars`, and placeholder expenses.
 *   4. Re-syncs Google Sheet Bridge layout/baselines and runs post-apply parity +
 *      `ErrorCheck!B3:B4` + `PipeCalcs` verification.
 *
 * Strictly READ-ONLY by default (`--dry-run`). Pass `--apply` to mutate live data.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "../services/supabaseClient.js";
import { getPrimaryRawGoogleClients, withRetry } from "../services/sheetsClient.js";
import { redisClient } from "../services/redisClient.js";
import { invalidateTenantKeyInfoCache } from "../services/tenantKeyInfoService.js";
import { resolveDirectWriteContext_ } from "../services/relationalWorkspaceCore.js";
import { buildCanonicalJobTabHeaderRow } from "../services/relationalJobsService.js";
import { syncJobBridgeLayoutAfterDirectWrite } from "../services/phase8BridgeLayoutService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../services/portalDataService.js";
import {
  pushSupabaseClientToSheet,
  verifyBridgedClientsParity,
  withClientSheetBridgeLock,
} from "../services/clientSheetBridgeService.js";
import { getJobCostingRowFormulasMap } from "../utils/helpers.js";
import { ensureJobCostingSemanticFormulasLocal_ } from "../services/automators/pureCrmAutomatorService.js";

const BTB_CLIENT_ID = "08af3ed1-579d-483f-958e-e8840e33dcd1";
const BTB_CLIENT_NAME = "Beyond the Blueprint";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fmtMoney = (n) => `£${round2(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const colIdx0ToLetter = (col0) => {
  let s = "";
  let n = col0 + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

const JC_FORMULA_COLS = [
  [10, "K"],
  [12, "M"],
  [13, "N"],
  [14, "O"],
  [20, "U"],
  [32, "AG"],
  [33, "AH"],
  [37, "AL"],
  [38, "AM"],
  [40, "AO"],
];

const PIPELINE_FORMAT_SPECS = [
  { startCol: 5, endCol: 7, numberFormat: { type: "DATE", pattern: 'd"-"mmm"-"yy' } },
  { startCol: 7, endCol: 8, numberFormat: { type: "TEXT" } },
  { startCol: 8, endCol: 9, numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0" } },
  { startCol: 10, endCol: 11, numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0" } },
  { startCol: 12, endCol: 13, numberFormat: { type: "NUMBER", pattern: "#,##0.0" } },
  { startCol: 13, endCol: 15, numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0" } },
  { startCol: 16, endCol: 17, numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0" } },
  { startCol: 19, endCol: 20, numberFormat: { type: "PERCENT", pattern: "0.0%" } },
  { startCol: 20, endCol: 21, numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0" } },
  { startCol: 21, endCol: 22, numberFormat: { type: "TEXT" } },
  { startCol: 27, endCol: 28, numberFormat: { type: "TEXT" } },
];

async function run() {
  const applyMode = process.argv.includes("--apply");
  console.log(`\n=== BTB Pipeline Job Costing Alignment (${applyMode ? "LIVE --apply" : "READ-ONLY --dry-run"}) ===\n`);

  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }

  const sb = getSupabaseAdmin();
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) {
    throw new Error("Google Sheets service account client unavailable.");
  }

  // 1. Load live client, tenant_key_info, Pipeline pulse_jobs, and pulse_job_expenses
  const [{ data: clientRow, error: clErr }, { data: tkiRow, error: tkiErr }, jobsRes, expsRes] = await Promise.all([
    sb
      .from("clients")
      .select("id, client_name, client_sheet_id, master_sheet_id, metadata")
      .eq("id", BTB_CLIENT_ID)
      .single(),
    sb
      .from("tenant_key_info")
      .select("client_id, job_costing_style, standard_charge_out_rate, contractor_day_rate, key_info_extra")
      .eq("client_id", BTB_CLIENT_ID)
      .single(),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_jobs")
        .select(
          "id, client_id, tab_type, sheet_row_num, sheet_child_row_count, customer_name, job_name, revenue, direct_costs, likelihood_pct, copied_to_confirmed, start_date, end_date, is_job_costing, jc_start_date, jc_end_date, jc_job_revenue, jc_contractor_costs, jc_external_costs, jc_fixed_variable, jc_prop_succ_fee_pct, jc_prop_succ_fee_rec, semantic_formulas, custom_formulas, field_formulas, raw_scalars"
        )
        .eq("client_id", BTB_CLIENT_ID)
        .eq("tab_type", "pipeline")
        .order("sheet_row_num", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_expenses")
        .select("id, client_id, job_id, amount, is_placeholder, raw_cells")
        .eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
  ]);

  if (clErr || !clientRow) throw new Error(`Failed loading BTB client: ${clErr?.message || "not found"}`);
  if (tkiErr || !tkiRow) throw new Error(`Failed loading BTB tenant_key_info: ${tkiErr?.message || "not found"}`);
  if (jobsRes.error) throw new Error(`Failed loading BTB Pipeline jobs: ${jobsRes.error.message}`);
  if (expsRes.error) throw new Error(`Failed loading BTB job expenses: ${expsRes.error.message}`);

  const sheetId = clientRow.client_sheet_id;
  if (!sheetId) throw new Error("Beyond the Blueprint has no client_sheet_id.");

  const chargeOutRate = Number(tkiRow.standard_charge_out_rate) || 2750;
  const contractorRate = Number(tkiRow.contractor_day_rate) || 2000;
  const commissionsEnabled = Boolean(tkiRow.key_info_extra?.commissions?.enabled);
  const pipeJobs = jobsRes.data || [];

  const expsByJobId = new Map();
  for (const exp of expsRes.data || []) {
    if (!exp?.job_id) continue;
    if (!expsByJobId.has(exp.job_id)) expsByJobId.set(exp.job_id, []);
    expsByJobId.get(exp.job_id).push(exp);
  }

  // 2. Fetch live Confirmed & Pipeline sheet values/formulas/metadata + PipeCalcs formula check
  const [fmtValResp, unfmtValResp, formResp, ddResp, pipeCalcsResp, sheetMetaResp] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["Confirmed!A1:AE3", "Pipeline!A1:AO1000"],
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["Pipeline!A1:AO1000"],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["Pipeline!A1:AO1000"],
        valueRenderOption: "FORMULA",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: "Pipeline!DD1:DD1000",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: "PipeCalcs!A1:C2",
        valueRenderOption: "FORMULA",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.get({
        spreadsheetId: sheetId,
        ranges: ["Confirmed!F1:AE2", "Pipeline!F1:AE2"],
        includeGridData: true,
      })
    ),
  ]);

  const pipeCalcsA1 = String(pipeCalcsResp.data?.values?.[0]?.[0] || "").trim();
  if (!/^=\{\s*Pipeline!A1:/i.test(pipeCalcsA1)) {
    throw new Error(`Unexpected PipeCalcs!A1 formula "${pipeCalcsA1}"; aborting.`);
  }

  const confSheet = (sheetMetaResp.data?.sheets || []).find((s) => s.properties?.title === "Confirmed");
  const pipeSheet = (sheetMetaResp.data?.sheets || []).find((s) => s.properties?.title === "Pipeline");
  if (!confSheet || !pipeSheet) {
    throw new Error("Could not resolve Confirmed or Pipeline sheet metadata.");
  }

  const pipeSheetId = pipeSheet.properties.sheetId;
  const pipeRowCount = Math.min(Number(pipeSheet.properties?.gridProperties?.rowCount) || 1000, 1000);
  const pipeFmtRows = fmtValResp.data?.valueRanges?.[1]?.values || [];
  const pipeUnfmtRows = unfmtValResp.data?.valueRanges?.[0]?.values || [];
  const pipeFormRows = formResp.data?.valueRanges?.[0]?.values || [];
  const pipeDdRows = ddResp.data?.values || [];

  // Build header updates (Pipeline!F1:AB1)
  const canonicalPipeHeaders = buildCanonicalJobTabHeaderRow("Pipeline", { isJobCosting: true });
  const targetHeaderSlice = canonicalPipeHeaders.slice(5, 28); // F..AB
  const currentHeaderSlice = targetHeaderSlice.map((_, i) => String(pipeFmtRows[0]?.[5 + i] ?? ""));
  const headerChanged = targetHeaderSlice.some((h, i) => h !== currentHeaderSlice[i]);

  // Build dimension updates from Confirmed F..AE (indices 5..30), keeping Col R (idx 17) hidden
  const confColMeta = confSheet.data?.[0]?.columnMetadata || [];
  const pipeColMeta = pipeSheet.data?.[0]?.columnMetadata || [];
  const colDimRequests = [];
  const unhiddenCols = [];
  for (let i = 0; i < confColMeta.length && i < pipeColMeta.length; i++) {
    const colIdx0 = 5 + i;
    const cm = confColMeta[i] || {};
    const pm = pipeColMeta[i] || {};
    const targetHidden = colIdx0 === 17 ? true : Boolean(cm.hiddenByUser);
    const curHidden = Boolean(pm.hiddenByUser);
    const targetPx = Number(cm.pixelSize) || Number(pm.pixelSize) || 70;
    const curPx = Number(pm.pixelSize) || 70;
    if (targetHidden !== curHidden || (targetPx !== curPx && !targetHidden)) {
      const props = {};
      const fields = [];
      if (targetHidden !== curHidden) {
        props.hiddenByUser = targetHidden;
        fields.push("hiddenByUser");
        if (!targetHidden) unhiddenCols.push(colIdx0ToLetter(colIdx0));
      }
      if (targetPx !== curPx && !targetHidden) {
        props.pixelSize = targetPx;
        fields.push("pixelSize");
      }
      colDimRequests.push({
        updateDimensionProperties: {
          range: {
            sheetId: pipeSheetId,
            dimension: "COLUMNS",
            startIndex: colIdx0,
            endIndex: colIdx0 + 1,
          },
          properties: props,
          fields: fields.join(","),
        },
      });
    }
  }

  // Build number/date/percent/text formatting requests across rows 2..pipeRowCount
  const formatRequests = PIPELINE_FORMAT_SPECS.map((spec) => ({
    repeatCell: {
      range: {
        sheetId: pipeSheetId,
        startRowIndex: 1,
        endRowIndex: pipeRowCount,
        startColumnIndex: spec.startCol,
        endColumnIndex: spec.endCol,
      },
      cell: {
        userEnteredFormat: {
          numberFormat: spec.numberFormat,
        },
      },
      fields: "userEnteredFormat.numberFormat",
    },
  }));

  // 3. Plan sheet row updates across rows 2..pipeRowCount (Option 1)
  const sheetValueRanges = [];
  if (headerChanged) {
    sheetValueRanges.push({
      range: "Pipeline!F1:AB1",
      values: [targetHeaderSlice],
    });
  }

  let occupiedSheetRowsPlanned = 0;
  let unoccupiedSheetRowsUpdated = 0;
  const sheetBackfills = [];
  const anUnlinkedRows = [];
  const yClearedRows = [];
  const staticKReplacedOnSheet = [];

  for (let r0 = 1; r0 < pipeRowCount; r0++) {
    const rNum = r0 + 1;
    const fmtRow = pipeFmtRows[r0] || [];
    const unfmtRow = pipeUnfmtRows[r0] || [];
    const formRow = pipeFormRows[r0] || [];
    const isOccupied = Boolean(
      String(unfmtRow[0] ?? "").trim() ||
        String(unfmtRow[1] ?? "").trim() ||
        String(unfmtRow[2] ?? "").trim()
    );
    const ddVal = String(pipeDdRows[r0]?.[0] ?? "").trim();

    if (isOccupied) occupiedSheetRowsPlanned++;

    const fMap = getJobCostingRowFormulasMap("Pipeline", rNum, { commissionsEnabled });
    let rowFormulaChanged = false;
    const rowChangesForJob = [];

    if (isOccupied) {
      // Backfill F from AL formatted date if blank
      if (String(formRow[5] ?? "").trim() === "" && String(fmtRow[37] ?? "").trim() !== "") {
        const valF = String(fmtRow[37]).trim();
        rowChangesForJob.push(`F=${valF}`);
        sheetValueRanges.push({ range: `Pipeline!F${rNum}`, values: [[valF]] });
      }
      // Backfill G from AM formatted date if blank
      if (String(formRow[6] ?? "").trim() === "" && String(fmtRow[38] ?? "").trim() !== "") {
        const valG = String(fmtRow[38]).trim();
        rowChangesForJob.push(`G=${valG}`);
        sheetValueRanges.push({ range: `Pipeline!G${rNum}`, values: [[valG]] });
      }
      // Backfill I from AG if blank (including 0 when AG is blank/0 vs >0)
      if (String(formRow[8] ?? "").trim() === "" && String(unfmtRow[32] ?? "").trim() !== "") {
        const revNum = Number(unfmtRow[32]) || 0;
        rowChangesForJob.push(`I=${revNum}`);
        sheetValueRanges.push({ range: `Pipeline!I${rNum}`, values: [[revNum]] });
      }
      if (rowChangesForJob.length > 0) {
        sheetBackfills.push({
          row: rNum,
          client: unfmtRow[0] || "",
          job: unfmtRow[1] || "",
          copied: ddVal,
          fields: rowChangesForJob,
        });
      }

      // Un-reference legacy AN = =J{r} formula -> static numeric value
      const anForm = String(formRow[39] ?? "").trim();
      if (/^=\s*\$?J\$?\d+\s*$/i.test(anForm)) {
        const jNum = Number(unfmtRow[39] ?? unfmtRow[9] ?? 0) || 0;
        anUnlinkedRows.push({ row: rNum, client: unfmtRow[0] || "", from: anForm, to: jNum });
        sheetValueRanges.push({ range: `Pipeline!AN${rNum}`, values: [[jNum]] });
      }

      // Clear unused Y = =I{r}*X{r} when X is blank/0
      const yForm = String(formRow[24] ?? "").trim();
      const xVal = String(unfmtRow[23] ?? "").trim();
      if (/^=\s*\$?I\$?\d+\s*\*\s*\$?X\$?\d+\s*$/i.test(yForm) && (xVal === "" || Number(xVal) === 0)) {
        yClearedRows.push(rNum);
        sheetValueRanges.push({ range: `Pipeline!Y${rNum}`, values: [[""]] });
      }

      // Track static K being replaced by =M{r}*KeyInfo!$D$13
      const kForm = String(formRow[10] ?? "").trim();
      if (kForm !== "" && !kForm.startsWith("=")) {
        staticKReplacedOnSheet.push({
          row: rNum,
          client: unfmtRow[0] || "",
          job: unfmtRow[1] || "",
          oldK: unfmtRow[10],
          oldAh: unfmtRow[33] ?? "",
          lik: unfmtRow[39] ?? 0,
          copied: ddVal,
        });
      }
    }

    for (const [col0, colLetter] of JC_FORMULA_COLS) {
      const targetFormula = fMap[col0];
      const existingFormula = String(formRow[col0] ?? "").trim();
      if (existingFormula !== targetFormula) {
        rowFormulaChanged = true;
        sheetValueRanges.push({
          range: `Pipeline!${colLetter}${rNum}`,
          values: [[targetFormula]],
        });
      }
    }

    if (!isOccupied && rowFormulaChanged) {
      unoccupiedSheetRowsUpdated++;
    }
  }

  // 4. Plan Supabase pulse_jobs & pulse_job_expenses Option 1 updates
  const jobUpdatePlans = [];
  const expenseUpdatePlans = [];
  const dcChangedRows = [];
  let activeWeightedRevDelta = 0;
  let activeWeightedDcDelta = 0;

  for (const pj of pipeJobs) {
    const rNum = Number(pj.sheet_row_num) >= 2 ? Number(pj.sheet_row_num) : 2;
    const fMap = getJobCostingRowFormulasMap("Pipeline", rNum, { commissionsEnabled });

    const effStart = String(pj.jc_start_date || pj.start_date || "").trim();
    const effEnd = String(pj.jc_end_date || pj.end_date || "").trim();
    const effRev =
      pj.jc_job_revenue !== null && pj.jc_job_revenue !== undefined && String(pj.jc_job_revenue).trim() !== ""
        ? Number(pj.jc_job_revenue) || 0
        : Number(pj.revenue) || 0;

    const equivDays = chargeOutRate > 0 ? effRev / chargeOutRate : 0;
    const autoContractor = round2(equivDays * contractorRate);
    const extCosts = Number(pj.jc_external_costs) || 0;
    const succPct = Number(pj.jc_prop_succ_fee_pct) || 0;
    const succAmt = round2(Math.max(0, effRev - extCosts) * succPct);
    const newDc = round2(autoContractor + extCosts + succAmt);

    const oldRev = round2(pj.revenue);
    const oldDc = round2(pj.direct_costs);
    const lik = Number(pj.likelihood_pct) || 0;
    const copiedStr = String(pj.copied_to_confirmed || "").trim().toLowerCase();
    const isActivePipe = lik > 0 && copiedStr !== "yes";

    if (Math.abs(oldRev - effRev) > 0.005 || Math.abs(oldDc - newDc) > 0.005) {
      dcChangedRows.push({
        row: rNum,
        client: pj.customer_name || "",
        job: pj.job_name || "",
        rev: effRev,
        oldDc,
        newDc,
        lik,
        copied: pj.copied_to_confirmed || "",
        activeWeightedDcDelta: isActivePipe ? round2((newDc - oldDc) * lik) : 0,
      });
      if (isActivePipe) {
        activeWeightedRevDelta = round2(activeWeightedRevDelta + (effRev - oldRev) * lik);
        activeWeightedDcDelta = round2(activeWeightedDcDelta + (newDc - oldDc) * lik);
      }
    }

    // Build unified semantic_formulas (forceReset = true)
    const semanticClone = {
      is_job_costing: true,
      jc_start_date: effStart,
      jc_end_date: effEnd,
      jc_job_revenue: effRev,
      jc_contractor_costs: autoContractor,
      jc_external_costs: extCosts,
      jc_prop_succ_fee_pct: succPct,
      semantic_formulas:
        pj.semantic_formulas && typeof pj.semantic_formulas === "object"
          ? { ...pj.semantic_formulas }
          : {},
    };
    delete semanticClone.semantic_formulas.jc_col_y;
    delete semanticClone.semantic_formulas.likelihood_pct;
    ensureJobCostingSemanticFormulasLocal_(semanticClone, false, true, {
      isExistingJob: true,
      commissionsEnabled,
    });
    if (semanticClone.semantic_formulas._computed && typeof semanticClone.semantic_formulas._computed === "object") {
      semanticClone.semantic_formulas._computed = {
        jc_equiv_days: equivDays,
        jc_equiv_contractor_costs: autoContractor,
        jc_contractor_costs: autoContractor,
        jc_contractor_costs_check: 0,
        jc_prop_succ_fee_amt: succAmt,
      };
    }
    if (semanticClone.semantic_formulas._exact && typeof semanticClone.semantic_formulas._exact === "object") {
      semanticClone.semantic_formulas._exact = {
        ...semanticClone.semantic_formulas._exact,
        revenue: effRev,
        direct_costs: newDc,
        ...(effStart ? { start_date: effStart } : {}),
        ...(effEnd ? { end_date: effEnd } : {}),
      };
    }

    // Build unified custom_formulas
    const nextCustom = { ...(pj.custom_formulas || {}) };
    delete nextCustom["0:24"];
    delete nextCustom["0:39"];
    for (const [col0] of JC_FORMULA_COLS) {
      nextCustom[`0:${col0}`] = fMap[col0];
    }

    // Build field_formulas if present
    const nextFieldFormulas =
      pj.field_formulas && typeof pj.field_formulas === "object" ? { ...pj.field_formulas } : {};
    if (Object.keys(nextFieldFormulas).length > 0 || !pj.field_formulas) {
      nextFieldFormulas.revenue = fMap[32];
      nextFieldFormulas.direct_costs = fMap[33];
      nextFieldFormulas.start_date = fMap[37];
      nextFieldFormulas.end_date = fMap[38];
    }

    // Build raw_scalars
    const nextRawScalars = { ...(pj.raw_scalars || {}) };
    delete nextRawScalars["24"];
    if (effStart) nextRawScalars["5"] = effStart;
    if (effEnd) nextRawScalars["6"] = effEnd;
    nextRawScalars["8"] = effRev;
    nextRawScalars["10"] = autoContractor;
    nextRawScalars["12"] = equivDays;
    nextRawScalars["13"] = autoContractor;
    nextRawScalars["14"] = 0;
    nextRawScalars["20"] = succAmt;
    nextRawScalars["32"] = effRev === 0 ? "" : effRev;
    nextRawScalars["33"] = newDc === 0 ? "" : newDc;

    const patch = {
      is_job_costing: true,
      jc_start_date: effStart,
      jc_end_date: effEnd,
      jc_job_revenue: effRev,
      jc_contractor_costs: autoContractor,
      revenue: effRev,
      direct_costs: newDc,
      semantic_formulas: semanticClone.semantic_formulas,
      custom_formulas: nextCustom,
      field_formulas: nextFieldFormulas,
      raw_scalars: nextRawScalars,
    };
    jobUpdatePlans.push({ id: pj.id, rNum, patch });

    // Resize Pipeline expense placeholder(s) if any exist
    const pjExps = expsByJobId.get(pj.id) || [];
    const realExpSum = round2(
      pjExps.filter((e) => !e.is_placeholder).reduce((sum, e) => sum + (Number(e.amount) || 0), 0)
    );
    for (const ph of pjExps.filter((e) => e.is_placeholder)) {
      const targetPh = Math.max(0, round2(newDc - realExpSum));
      if (Math.abs(round2(ph.amount) - targetPh) > 0.005) {
        const nextRawCells = Array.isArray(ph.raw_cells) ? [...ph.raw_cells] : [];
        if (nextRawCells.length > 1) nextRawCells[1] = targetPh;
        expenseUpdatePlans.push({
          id: ph.id,
          jobId: pj.id,
          row: rNum,
          oldAmount: round2(ph.amount),
          newAmount: targetPh,
          rawCells: nextRawCells,
        });
      }
    }
  }

  // 5. Log preview summary
  console.log(`Client: ${BTB_CLIENT_NAME} (${BTB_CLIENT_ID})`);
  console.log(`Charge-out rate: £${chargeOutRate} | Contractor day rate: £${contractorRate} | Commissions enabled: ${commissionsEnabled}`);
  console.log(`PipeCalcs!A1 formula check: ${pipeCalcsA1} (live array mirror confirmed)\n`);

  console.log(`Google Sheet Pipeline changes planned:`);
  console.log(`  - Header Pipeline!F1:AB1 update needed: ${headerChanged}`);
  console.log(`  - Columns to unhide on Pipeline (matching Confirmed, Col R stays hidden): ${unhiddenCols.length > 0 ? unhiddenCols.join(", ") : "(none)"}`);
  console.log(`  - Column dimension requests (unhide + widths): ${colDimRequests.length}`);
  console.log(`  - Number/date/percent/text format repeatCell requests (Rows 2..${pipeRowCount}): ${formatRequests.length}`);
  console.log(`  - Occupied Pipeline sheet rows stamped/checked: ${occupiedSheetRowsPlanned}`);
  console.log(`  - Unoccupied template rows upgraded (Rows 2..${pipeRowCount}): ${unoccupiedSheetRowsUpdated}`);
  console.log(`  - Rows backfilled F/G/I from AL/AM/AG: ${sheetBackfills.length}`);
  for (const b of sheetBackfills) {
    console.log(`      Row ${b.row} (${b.client} — ${b.job}, Copied="${b.copied}"): ${b.fields.join(", ")}`);
  }
  console.log(`  - Legacy =J# likelihood formulas converted to static numbers: ${anUnlinkedRows.length}`);
  console.log(`  - Unused =I#*X# formulas cleared in Col Y: ${yClearedRows.length}`);
  console.log(`  - Legacy static Col K rows switched to =M*KeyInfo!$D$13: ${staticKReplacedOnSheet.length}`);
  for (const s of staticKReplacedOnSheet) {
    console.log(`      Row ${s.row} (${s.client} — ${s.job}): oldK=${s.oldK}, oldAH=${s.oldAh}, lik=${s.lik}, Copied="${s.copied}"`);
  }

  console.log(`\nSupabase Pipeline jobs & expenses changes planned:`);
  console.log(`  - pulse_jobs rows updated (unified Option 1 formulas + scalars): ${jobUpdatePlans.length}`);
  console.log(`  - pulse_job_expenses placeholders resized: ${expenseUpdatePlans.length}`);
  console.log(`  - pulse_jobs rows with numeric revenue/direct_costs change: ${dcChangedRows.length}`);
  for (const d of dcChangedRows) {
    console.log(
      `      Row ${d.row} (${d.client} — ${d.job}): rev=${fmtMoney(d.rev)}, dc: ${fmtMoney(d.oldDc)} -> ${fmtMoney(d.newDc)}, lik=${Math.round(d.lik * 100)}%, Copied="${d.copied}", activeWeightedDelta=${fmtMoney(d.activeWeightedDcDelta)}`
    );
  }
  console.log(`  - Total ACTIVE (lik > 0 & Copied != Yes) weighted revenue delta: ${fmtMoney(activeWeightedRevDelta)}`);
  console.log(`  - Total ACTIVE (lik > 0 & Copied != Yes) weighted direct_costs delta: ${fmtMoney(activeWeightedDcDelta)}`);

  if (!applyMode) {
    console.log(`\nDRY-RUN COMPLETE: 0 live DB or Google Sheet writes executed. Pass --apply to execute.\n`);
    return;
  }

  // ============================================================================
  // LIVE --apply EXECUTION
  // ============================================================================
  console.log(`\nExecuting LIVE --apply updates...`);

  // Step A: Update Supabase pulse_jobs & pulse_job_expenses
  for (const plan of jobUpdatePlans) {
    const { error: updErr } = await sb
      .from("pulse_jobs")
      .update(plan.patch)
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", plan.id);
    if (updErr) throw new Error(`Failed updating pulse_jobs ${plan.id}: ${updErr.message}`);
  }
  for (const ep of expenseUpdatePlans) {
    const { error: expErr } = await sb
      .from("pulse_job_expenses")
      .update({ amount: ep.newAmount, raw_cells: ep.rawCells })
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", ep.id);
    if (expErr) throw new Error(`Failed updating pulse_job_expenses ${ep.id}: ${expErr.message}`);
  }
  console.log(`  - Updated ${jobUpdatePlans.length} pulse_jobs and ${expenseUpdatePlans.length} placeholders in Supabase.`);

  // Update cached tabHeaders.Pipeline if stored in clients.metadata.relational_jobs_state
  const relState = clientRow.metadata?.relational_jobs_state;
  if (relState?.tabHeaders && typeof relState.tabHeaders === "object") {
    const nextMeta = {
      ...(clientRow.metadata || {}),
      relational_jobs_state: {
        ...relState,
        tabHeaders: {
          ...relState.tabHeaders,
          Pipeline: canonicalPipeHeaders,
        },
      },
    };
    const { error: metaErr } = await sb.from("clients").update({ metadata: nextMeta }).eq("id", BTB_CLIENT_ID);
    if (metaErr) throw new Error(`Failed updating clients.metadata.tabHeaders.Pipeline: ${metaErr.message}`);
  }

  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: sheetId,
    clientName: BTB_CLIENT_NAME,
  });
  sbCtx.masterSheetId = clientRow.master_sheet_id || sbCtx.masterSheetId;

  console.log(`  - Syncing bridge layout for ${jobUpdatePlans.length} Pipeline jobs...`);
  for (const plan of jobUpdatePlans) {
    await syncJobBridgeLayoutAfterDirectWrite(sb, sbCtx, {
      tabName: "Pipeline",
      jobId: plan.id,
      repackSlots: false,
    });
  }

  // Step B: Update Google Sheet formatting/dimensions + headers/formulas under Redis bridge lock
  await withClientSheetBridgeLock(BTB_CLIENT_NAME, async () => {
    const structRequests = [...colDimRequests, ...formatRequests];
    if (structRequests.length > 0) {
      await withRetry(() =>
        rawSheets.spreadsheets.batchUpdate({
          spreadsheetId: sheetId,
          requestBody: { requests: structRequests },
        })
      );
    }
    for (let i = 0; i < sheetValueRanges.length; i += 400) {
      const chunk = sheetValueRanges.slice(i, i + 400);
      await withRetry(() =>
        rawSheets.spreadsheets.values.batchUpdate({
          spreadsheetId: sheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: chunk,
          },
        })
      );
    }
  }, { ttlSecs: 90, maxWaitMs: 30000 });
  console.log(`  - Applied ${colDimRequests.length + formatRequests.length} sheet format/dimension updates and ${sheetValueRanges.length} value/formula range updates.`);

  // Step C: Recompute Pure Relational financials & clear caches
  await recalculateClientPureRelational({
    clientId: BTB_CLIENT_ID,
    clientName: BTB_CLIENT_NAME,
    persist: true,
    forceRefreshHeaders: true,
  });
  await Promise.all([
    invalidateTenantKeyInfoCache(BTB_CLIENT_ID),
    invalidatePmaClientCache(sheetId || BTB_CLIENT_ID, null, ["all"]),
  ]);
  clearPortalFeatureFlagsMemoryCache(BTB_CLIENT_ID);

  // Step D: Re-anchor Sheet Bridge baseline via scoped Pipeline push
  await pushSupabaseClientToSheet(BTB_CLIENT_NAME, { tabNames: ["Pipeline"], waitForLockMs: 30000 });
  console.log(`  - Scoped Pipeline outbound push & baseline re-anchor complete.`);

  // Step E: Post-apply read-only parity verification (Sheet Bridge + ErrorCheck + PipeCalcs header)
  const [postParityRes, postCheckResp] = await Promise.all([
    verifyBridgedClientsParity({ clientName: BTB_CLIENT_NAME }),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["ErrorCheck!A1:B4", "PipeCalcs!F1:AB1"],
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
  ]);

  console.log(`\n==================== POST-APPLY VERIFICATION ====================`);
  console.log(`  - Bridge parity check:`, JSON.stringify(postParityRes?.results?.[0] || postParityRes, null, 2));
  console.log(`  - ErrorCheck!A1:B4:`, JSON.stringify(postCheckResp.data?.valueRanges?.[0]?.values || []));
  console.log(`  - PipeCalcs!F1:AB1:`, JSON.stringify(postCheckResp.data?.valueRanges?.[1]?.values?.[0] || []));
  console.log(`\nBTB PIPELINE ALIGNMENT COMPLETE.\n`);
}

run()
  .catch((err) => {
    console.error("\nFATAL:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch {
      // ignore close error
    }
  });
