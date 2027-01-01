/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 0: DIRECT RELATIONAL BRIDGE INBOUND COMMITTER
 * ============================================================================
 * Commits 3-way merged Google Sheet edits directly into normalized PostgreSQL /
 * Supabase tables, evaluates intra-job semantic formulas, runs Pure Relational
 * calc recalculation & native Master Comparisons, and executes hard
 * read-after-write persistence checks from SQL — with zero dependency on
 * `saveVirtualTabGrid_`, `getOrLoadVirtualTabGrid_`, or `_gridMemoryCache`.
 * ============================================================================
 */

import { getSupabaseAdmin } from "../supabaseClient.js";
import {
  preloadClientRelationalJobsBundle,
  reconcileClientRelationalJobsFromGrids,
} from "../relationalJobsService.js";
import { reconcileClientOperatingInputsFromGrids } from "../relationalInputsService.js";
import {
  invalidateClientRelationalFinancialsCache,
} from "../relationalFinancialsService.js";
import {
  computeDualFyCalendars,
  extractTypedKeyInfoFromGrids,
  loadTenantKeyInfo,
  upsertTenantKeyInfo,
} from "../tenantKeyInfoService.js";
import { synthesizeJobCalcsGrid } from "./sheetBridgeCalcsSynthesizer.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "../calcEngine/pureRelationalCalcEngine.js";
import { syncRelationalJobCustomFormulasDirect_ } from "../relationalJobFormulaSyncService.js";
import {
  computeAndPersistNativeMasterComparisons,
  invalidateClientNativeMasterCompCache,
} from "../nativeMasterComparisonService.js";
import { loadTenantFinancialTabMeta, patchTenantFinancialTabMeta } from "../stage6SchemaStatus.js";
import { isCanonicalCashBlueprintFormula } from "../calcEngine/statementsCalc.js";
import { isOverridableJobCostingDefaultFormula_ } from "../formulaOverrideHelper.js";
import { isWave10DirectCostsV2Active } from "../calcEngine/wave10DirectCostsVersion.js";
import {
  buildJobSemanticPeerData,
  compileJobEntityA1FormulaToSemantic,
  evaluateJobSemanticFormulasInMemory,
  getCompilerJobColToFieldMap,
} from "./sheetBridgeFormulaCompiler.js";
import { projectRelationalTabsForBridge, projectRelationalTabForBridge } from "./sheetBridgeProjector.js";
import {
  JOB_COL_TO_FIELD,
  INVOICE_REL_TO_FIELD,
  EXPENSE_REL_TO_FIELD,
} from "../phase8BridgeLayoutService.js";
import {
  MASTER_COMP_AFFECTING_CLIENT_TABS as MASTER_COMP_AFFECTING_TABS,
  mapClientTabsToMasterCompDomains as mapClientTabsToMasterCompDomains_,
} from "../relationalDomainTables.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeInboundCommitter.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INPUT_TABS_SET = new Set(["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"]);
const NOTE_TABS_SET = new Set(["Confirmed", "Pipeline", "Outgoings", "Cash", "Salaries", "NBtoFind", "Budget"]);
const PERF_EDITABLE_ROWS = [2, 8, 9, 16, 17, 24, 25, 32, 42, 55, 72];
const DEFAULT_PERF_ROW_META = {
  2: { section: "header", line_label: "Forecast / Actual" },
  55: { section: "tax", line_label: "Corporation tax rate (cashflow)" },
  72: { section: "tax", line_label: "Corporation tax rate (actual)" },
};
function isMissingSemanticColumnErr_(err) {
  const msg = String(err?.message || err || "");
  const code = String(err?.code || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    /semantic_formulas.*does not exist|could not find.*semantic_formulas/i.test(msg)
  );
}

function sliceFixedRow_(arr, start, len) {
  const out = [];
  for (let i = 0; i < len; i++) {
    const v = arr[start + i];
    out.push(v === undefined || v === null ? "" : v);
  }
  return out;
}

function parsePerfTotalOrNull_(arr, primaryCol, altCol) {
  for (const c of [primaryCol, altCol]) {
    const raw = arr[c];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    let s = String(raw ?? "").replace(/[£$€,\s]/g, "").trim();
    if (!s) continue;
    const isPct = s.endsWith("%");
    if (isPct) s = s.slice(0, -1).trim();
    if (/^\((.*)\)$/.test(s)) s = `-${s.slice(1, -1).trim()}`;
    if (s && /^-?\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      return isPct ? n / 100 : n;
    }
  }
  return null;
}

async function compileAndPersistJobSemanticFormulas_(supabase, ctx, jobTabs, tenantKeyInfo) {
  if (!supabase || !ctx?.clientId || !Array.isArray(jobTabs) || jobTabs.length === 0) return;
  const includeConfirmed = jobTabs.includes("Confirmed");
  const includePipeline = jobTabs.includes("Pipeline");
  const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed, includePipeline }).catch(() => null);
  if (!bundle) return;

  const jobUpdates = [];
  const invUpdates = [];
  const expUpdates = [];

  for (const tabName of jobTabs) {
    const jobs = tabName === "Pipeline" ? bundle.jobsByTab?.Pipeline || [] : bundle.jobsByTab?.Confirmed || [];
    const layoutByKey = bundle.bridgeLayoutByTab?.[tabName] || new Map();
    const peerData = buildJobSemanticPeerData({
      jobs,
      invoicesByJobId: bundle.invoicesByJobId,
      expensesByJobId: bundle.expensesByJobId,
      retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
    });

    for (const job of jobs) {
      const jobPin = layoutByKey.get(`job:${job.id}`) || null;
      const parentRow1 = Number(jobPin?.sheet_row_num || job.sheet_row_num || 0);
      if (!Number.isInteger(parentRow1) || parentRow1 < 2) continue;
      const invs = [...(bundle.invoicesByJobId?.get(job.id) || [])].sort(
        (a, b) => (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
      );
      const exps = [...(bundle.expensesByJobId?.get(job.id) || [])].sort(
        (a, b) => (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
      );

      const invPlacements = invs.map((inv, idx) => {
        const pin = layoutByKey.get(`job_invoice:${inv.id}`) || null;
        const rowOffset = Number(pin?.row_offset ?? inv.row_offset ?? 0);
        const slotIndex = Number(pin?.slot_index ?? inv.slot_index ?? 0);
        return {
          invoice: inv,
          orderIdx: Number.isInteger(Number(inv.slot_order)) ? Number(inv.slot_order) : idx,
          rowNum: Number(pin?.sheet_row_num || parentRow1 + rowOffset),
          rowOffset,
          slotIndex,
        };
      });
      const expPlacements = exps.map((exp, idx) => {
        const pin = layoutByKey.get(`job_expense:${exp.id}`) || null;
        const rowOffset = Number(pin?.row_offset ?? exp.row_offset ?? 0);
        const slotIndex = Number(pin?.slot_index ?? exp.slot_index ?? 0);
        return {
          expense: exp,
          orderIdx: Number.isInteger(Number(exp.slot_order)) ? Number(exp.slot_order) : idx,
          rowNum: Number(pin?.sheet_row_num || parentRow1 + rowOffset),
          rowOffset,
          slotIndex,
        };
      });

      const isJobCosting = Boolean(job.is_job_costing) || isWave10DirectCostsV2Active(tenantKeyInfo);
      const jobColToField = getCompilerJobColToFieldMap(isJobCosting);
      const lookupColField = (m, idx) =>
        m instanceof Map
          ? m.get(idx)
          : m && Object.prototype.hasOwnProperty.call(m, idx)
            ? m[idx]
            : undefined;
      const compileEntityMap = (entityType, itemRow1, slotIndex, fieldFormulas = {}, customFormulas = {}, colToField) => {
        const nextSem = {};
        const seen = new Map();
        const childSeen = new Map();
        for (const [k, v] of Object.entries(fieldFormulas || {})) {
          if (!PROTOTYPE_KEYS.has(k) && !k.startsWith("_") && !k.startsWith("fg:") && typeof v === "string" && v.trim().startsWith("=")) {
            seen.set(k, v.trim());
          }
        }
        for (const [k, v] of Object.entries(customFormulas || {})) {
          if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || typeof v !== "string" || !v.trim().startsWith("=")) {
            continue;
          }
          if (entityType === "job") {
            const colon = k.indexOf(":");
            if (colon >= 0) {
              const offStr = k.slice(0, colon);
              const colStr = k.slice(colon + 1);
              if (!/^\d+$/.test(offStr) || !/^\d+$/.test(colStr)) continue;
              const off = Number.parseInt(offStr, 10);
              const cIdx = Number.parseInt(colStr, 10);
              const fName = lookupColField(colToField, cIdx);
              if (!fName || PROTOTYPE_KEYS.has(fName)) continue;
              if (off === 0) {
                if (!seen.has(fName)) seen.set(fName, v.trim());
              } else {
                childSeen.set(k, { off, rawF: v.trim() });
              }
              continue;
            }
          }
          if (/^\d+$/.test(k)) {
            const cIdx = Number.parseInt(k, 10);
            const fName = lookupColField(colToField, cIdx);
            if (fName && !PROTOTYPE_KEYS.has(fName) && !seen.has(fName)) {
              seen.set(fName, v.trim());
            }
          } else if (!k.startsWith("_") && !seen.has(k)) {
            seen.set(k, v.trim());
          }
        }
        for (const [fieldName, rawF] of seen.entries()) {
          if (PROTOTYPE_KEYS.has(fieldName)) continue;
          const compiled = compileJobEntityA1FormulaToSemantic(rawF, {
            tabName,
            isJobCosting,
            entityType,
            parentRow1,
            itemRow1,
            slotIndex,
            invPlacements,
            expPlacements,
            isWave10V2: isWave10DirectCostsV2Active(tenantKeyInfo),
          });
          if (compiled.ok && compiled.kind === "semantic" && compiled.semanticFormula) {
            nextSem[fieldName] = compiled.semanticFormula;
          }
        }
        for (const [childKey, { off, rawF }] of childSeen.entries()) {
          const compiled = compileJobEntityA1FormulaToSemantic(rawF, {
            tabName,
            isJobCosting,
            entityType: "job",
            parentRow1: parentRow1 + off,
            itemRow1,
            slotIndex,
            invPlacements,
            expPlacements,
            isWave10V2: isWave10DirectCostsV2Active(tenantKeyInfo),
          });
          if (compiled.ok && compiled.kind === "semantic" && compiled.semanticFormula) {
            if (!nextSem._child || typeof nextSem._child !== "object") nextSem._child = {};
            nextSem._child[childKey] = compiled.semanticFormula;
          }
        }
        return nextSem;
      };

      const nextJobSem = compileEntityMap(
        "job",
        parentRow1,
        null,
        job.field_formulas,
        job.custom_formulas,
        jobColToField
      );
      const nextJobCopy = { ...job, semantic_formulas: nextJobSem };
      const nextInvsCopy = invs.map((inv, idx) => {
        const p = invPlacements[idx];
        const nextSem = compileEntityMap(
          "job_invoice",
          p.rowNum,
          p.slotIndex,
          inv.field_formulas,
          inv.custom_formulas,
          INVOICE_REL_TO_FIELD
        );
        return { ...inv, semantic_formulas: nextSem };
      });
      const nextExpsCopy = exps.map((exp, idx) => {
        const p = expPlacements[idx];
        const nextSem = compileEntityMap(
          "job_expense",
          p.rowNum,
          p.slotIndex,
          exp.field_formulas,
          exp.custom_formulas,
          EXPENSE_REL_TO_FIELD
        );
        return { ...exp, semantic_formulas: nextSem };
      });

      const hasAnySem =
        Object.keys(nextJobSem).length > 0 ||
        nextInvsCopy.some((x) => Object.keys(x.semantic_formulas || {}).length > 0) ||
        nextExpsCopy.some((x) => Object.keys(x.semantic_formulas || {}).length > 0) ||
        Object.keys(job.semantic_formulas || {}).length > 0 ||
        invs.some((x) => Object.keys(x.semantic_formulas || {}).length > 0) ||
        exps.some((x) => Object.keys(x.semantic_formulas || {}).length > 0);

      if (!hasAnySem) continue;

      const evalRes = evaluateJobSemanticFormulasInMemory({
        job: nextJobCopy,
        invoices: nextInvsCopy,
        expenses: nextExpsCopy,
        retainerPeriods: bundle.retainerPeriodsByJobId?.get(job.id) || [],
        tenantKeyInfo: tenantKeyInfo || {},
        peerData,
      });

      if (job.id) {
        peerData.jobsById.set(job.id, evalRes.job || nextJobCopy);
      }

      const updatedJobSem = evalRes.job?.semantic_formulas || nextJobSem;
      if (JSON.stringify(job.semantic_formulas || {}) !== JSON.stringify(updatedJobSem)) {
        jobUpdates.push({
          id: job.id,
          semantic_formulas: updatedJobSem,
        });
      }
      invs.forEach((orig, idx) => {
        const updated = evalRes.invoices[idx];
        if (!orig?.id || !updated) return;
        const semChanged = JSON.stringify(orig.semantic_formulas || {}) !== JSON.stringify(updated.semantic_formulas || {});
        if (semChanged) {
          invUpdates.push({
            id: orig.id,
            semantic_formulas: updated.semantic_formulas || {},
          });
        }
      });
      exps.forEach((orig, idx) => {
        const updated = evalRes.expenses[idx];
        if (!orig?.id || !updated) return;
        const semChanged = JSON.stringify(orig.semantic_formulas || {}) !== JSON.stringify(updated.semantic_formulas || {});
        if (semChanged) {
          expUpdates.push({
            id: orig.id,
            semantic_formulas: updated.semantic_formulas || {},
          });
        }
      });
    }
  }

  for (const [tableName, patchList] of [
    ["pulse_jobs", jobUpdates],
    ["pulse_job_invoices", invUpdates],
    ["pulse_job_expenses", expUpdates],
  ]) {
    if (patchList.length === 0) continue;
    for (const row of patchList) {
      const { error } = await supabase
        .from(tableName)
        .update({ semantic_formulas: row.semantic_formulas })
        .eq("client_id", ctx.clientId)
        .eq("id", row.id);
      if (error) {
        if (isMissingSemanticColumnErr_(error)) return;
        throw new Error(`Failed persisting ${tableName}.semantic_formulas: ${error.message}`);
      }
    }
  }
}

async function commitPerformanceInboundRows_(
  supabase,
  ctx,
  perfGridValues = [],
  tenantKeyInfo = null,
  perfGridFormulas = []
) {
  if (!supabase || !ctx?.clientId || !Array.isArray(perfGridValues) || perfGridValues.length === 0) return;

  const { data: existingPerfRows, error: perfFetchErr } = await supabase
    .from("pulse_financial_statements")
    .select("id, row_index, section, line_label, raw_row, fy_months_by_index")
    .eq("client_id", ctx.clientId)
    .eq("statement_type", "performance")
    .in("row_index", PERF_EDITABLE_ROWS);
  if (perfFetchErr) {
    throw new Error(`Failed loading Performance rows (${ctx.clientName}): ${perfFetchErr.message}`);
  }

  const tki = tenantKeyInfo || (await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: false }).catch(() => null));
  const dual = tki ? computeDualFyCalendars(tki) : null;
  const winFyOffset = Math.max(
    0,
    Number.isInteger(dual?.bridgeOffsetYears) ? dual.bridgeOffsetYears : Math.round((dual?.windowOffsetMonths || 0) / 12)
  );

  const existingByRow = new Map((existingPerfRows || []).map((r) => [Number(r.row_index), r]));
  const nowIso = new Date().toISOString();
  const perfUpserts = [];

  for (const rowNum of PERF_EDITABLE_ROWS) {
    const r0 = rowNum - 1;
    const gridRow = perfGridValues[r0];
    const existingStmt = existingByRow.get(rowNum);
    if (!Array.isArray(gridRow) && !existingStmt) continue;
    const updatedRow = Array.isArray(gridRow) ? [...gridRow] : [...(existingStmt?.raw_row || [])];
    const defaultMeta = DEFAULT_PERF_ROW_META[rowNum] || { section: "", line_label: "" };
    const fy1 = sliceFixedRow_(updatedRow, 6, 12);
    const fy2 = sliceFixedRow_(updatedRow, 21, 12);
    const fy3 = sliceFixedRow_(updatedRow, 36, 12);
    const nextFyByIndex =
      existingStmt?.fy_months_by_index && typeof existingStmt.fy_months_by_index === "object"
        ? { ...existingStmt.fy_months_by_index }
        : {};
    nextFyByIndex[String(winFyOffset)] = fy1;
    nextFyByIndex[String(winFyOffset + 1)] = fy2;
    nextFyByIndex[String(winFyOffset + 2)] = fy3;
    perfUpserts.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      statement_type: "performance",
      row_index: rowNum,
      section: existingStmt?.section || defaultMeta.section,
      line_label: existingStmt?.line_label || String(updatedRow[0] || defaultMeta.line_label).trim(),
      fy1_months: fy1,
      fy1_total: parsePerfTotalOrNull_(updatedRow, 19, 18),
      fy2_months: fy2,
      fy2_total: parsePerfTotalOrNull_(updatedRow, 34, 33),
      fy3_months: fy3,
      fy3_total: parsePerfTotalOrNull_(updatedRow, 49, 48),
      fy_months_by_index: nextFyByIndex,
      raw_row: updatedRow,
      updated_at: nowIso,
    });
  }

  if (perfUpserts.length > 0) {
    const { error: perfUpdErr } = await supabase
      .from("pulse_financial_statements")
      .upsert(perfUpserts, { onConflict: "client_id,statement_type,row_index" });
    if (perfUpdErr) {
      throw new Error(`Failed saving Performance rows (${ctx.clientName}): ${perfUpdErr.message}`);
    }
    if (Array.isArray(perfGridFormulas) && perfGridFormulas.length > 0) {
      const finCfg = await loadTenantFinancialTabMeta(ctx, { supabase }).catch(() => ({ tab_meta: {} }));
      const prevTabMeta = finCfg?.tab_meta && typeof finCfg.tab_meta === "object" ? finCfg.tab_meta : {};
      const prevPerfFormulas = Array.isArray(prevTabMeta?.Performance?.formulas_grid)
        ? prevTabMeta.Performance.formulas_grid.map((r) => (Array.isArray(r) ? [...r] : []))
        : [];
      let formulasChanged = false;
      for (const rowNum of PERF_EDITABLE_ROWS) {
        const r0 = rowNum - 1;
        const fRow = Array.isArray(perfGridFormulas[r0]) ? perfGridFormulas[r0] : [];
        const vRow = Array.isArray(perfGridValues[r0]) ? perfGridValues[r0] : [];
        const maxLen = Math.max(fRow.length, vRow.length);
        for (let c0 = 0; c0 < maxLen; c0++) {
          const fStr = typeof fRow[c0] === "string" && fRow[c0].trim().startsWith("=") ? fRow[c0] : "";
          const prevStr =
            typeof prevPerfFormulas?.[r0]?.[c0] === "string" && prevPerfFormulas[r0][c0].trim().startsWith("=")
              ? prevPerfFormulas[r0][c0]
              : "";
          if (fStr) {
            while (prevPerfFormulas.length <= r0) prevPerfFormulas.push([]);
            while (prevPerfFormulas[r0].length <= c0) prevPerfFormulas[r0].push("");
            if (prevStr !== fStr) {
              prevPerfFormulas[r0][c0] = fStr;
              formulasChanged = true;
            }
          } else if (prevStr) {
            prevPerfFormulas[r0][c0] = vRow[c0] ?? "";
            formulasChanged = true;
          }
        }
      }
      if (formulasChanged) {
        await patchTenantFinancialTabMeta(
          ctx,
          { tab_meta: { Performance: { formulas_grid: prevPerfFormulas } } },
          { supabase, clientName: ctx.clientName }
        );
      }
    }
    invalidateClientRelationalFinancialsCache(ctx.clientName);
  }
}

async function commitKeyInfoInboundDirect_(supabase, ctx, keyInfoGridRec) {
  if (!supabase || !ctx?.clientId || !Array.isArray(keyInfoGridRec?.values) || keyInfoGridRec.values.length === 0) {
    return;
  }
  const existingTki = await loadTenantKeyInfo(ctx.clientId, { supabase, bypassCache: true }).catch(() => null);
  const payload = extractTypedKeyInfoFromGrids({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    normalizedKey: ctx.normalizedKey || String(ctx.clientName || "").trim().toLowerCase().replace(/[^a-z0-9]/g, ""),
    clientKeyInfoGrid: keyInfoGridRec.values,
    existingTenantKeyInfo: existingTki,
    preserveMasterOnlyFields: true,
  });
  await upsertTenantKeyInfo(ctx, payload, { supabase });
}

/**
 * Verifies against freshly reloaded SQL projections that every inbound Sheet
 * edit and cell note persisted cleanly (aborting baseline update on failure).
 */
export async function verifyInboundBridgePersistenceDirect({
  ctx,
  mergeResults = [],
  inboundAppliedTabs = [],
  areBridgeCellsEquivalent,
  isBridgeTextOnlyCell,
  isCellInEditableBridgePosition,
}) {
  if (!ctx?.clientId || !Array.isArray(inboundAppliedTabs) || inboundAppliedTabs.length === 0) {
    return;
  }

  const verifyTabs = new Set();
  for (const item of mergeResults) {
    if (!inboundAppliedTabs.includes(item.tabName)) continue;
    const cellChanges = item.merge.inboundCellChanges || [];
    const noteChanges = item.merge.inboundNoteChanges || [];
    if (cellChanges.length === 0 && noteChanges.length === 0) continue;
    verifyTabs.add(item.tabName);
    if (
      item.tabName === "Outgoings" &&
      noteChanges.some((nChg) => nChg.row0 >= 12 && nChg.row0 <= 110)
    ) {
      verifyTabs.add("OutgNotes");
    }
  }
  if (verifyTabs.size === 0) return;

  const freshTabs = await projectRelationalTabsForBridge(ctx, [...verifyTabs], {
    includeNotes: true,
    valuesOnly: false,
    bypassCache: true,
  });

  for (const item of mergeResults) {
    if (!inboundAppliedTabs.includes(item.tabName)) continue;
    const cellChanges = item.merge.inboundCellChanges || [];
    const noteChanges = item.merge.inboundNoteChanges || [];
    if (cellChanges.length === 0 && noteChanges.length === 0) continue;

    const freshSupaRec = freshTabs[item.tabName] || null;
    const freshOutgNotes =
      item.tabName === "Outgoings" && noteChanges.some((nChg) => nChg.row0 >= 12 && nChg.row0 <= 110)
        ? freshTabs.OutgNotes || null
        : null;
    const tabHeaderRow =
      (Array.isArray(freshSupaRec?.values_grid?.[0]) && freshSupaRec.values_grid[0].length > 0
        ? freshSupaRec.values_grid[0]
        : null) ||
      (Array.isArray(item.merge?.mergedValues?.[0]) && item.merge.mergedValues[0].length > 0
        ? item.merge.mergedValues[0]
        : null) ||
      (Array.isArray(item.sheetTab?.values?.[0]) && item.sheetTab.values[0].length > 0
        ? item.sheetTab.values[0]
        : []);

    const isZeroOrBlankEquiv_ = (v) => v === "" || v === 0 || v === "0" || v === null || v === undefined;
    const isCanonicalSynthesizedJobDefaultFormula_ = (tabName, row0, col0, formStr) => {
      if ((tabName !== "Confirmed" && tabName !== "Pipeline") || row0 < 1 || typeof formStr !== "string") return false;
      const r1 = row0 + 1;
      const compact = formStr.replace(/\s+/g, "").toUpperCase();
      if (col0 === 33) {
        return (
          compact === `=IF(N(K${r1})+N(Q${r1})=0,"",N(K${r1})+N(Q${r1}))` ||
          compact === `=N(K${r1})+N(Q${r1})`
        );
      }
      if (col0 === 10) {
        return Boolean(isOverridableJobCostingDefaultFormula_(tabName, col0, formStr, true));
      }
      return false;
    };

    for (const chg of cellChanges) {
      const actualVal = freshSupaRec?.values_grid?.[chg.row0]?.[chg.col0] ?? "";
      const actualForm = freshSupaRec?.formulas_grid?.[chg.row0]?.[chg.col0] ?? "";
      const expectedVal = chg.to ?? "";
      const mergedForm = item.merge.mergedFormulas?.[chg.row0]?.[chg.col0] ?? "";
      const eqOpts = isBridgeTextOnlyCell(item.tabName, chg.row0, chg.col0)
        ? { strictText: true }
        : undefined;

      const mergedIsFormula = typeof mergedForm === "string" && mergedForm.trim().startsWith("=");
      const actualIsFormula = typeof actualForm === "string" && actualForm.trim().startsWith("=");
      const isEditablePos = isCellInEditableBridgePosition(item.tabName, chg.row0, chg.col0, {
        headerRow: tabHeaderRow,
      });
      const matchesSynthesizedJobDefault =
        !mergedIsFormula &&
        actualIsFormula &&
        isCanonicalSynthesizedJobDefaultFormula_(item.tabName, chg.row0, chg.col0, actualForm) &&
        (areBridgeCellsEquivalent(actualVal, expectedVal, eqOpts) ||
          (isZeroOrBlankEquiv_(actualVal) && isZeroOrBlankEquiv_(expectedVal)));
      if (
        !mergedIsFormula &&
        actualIsFormula &&
        isEditablePos &&
        !matchesSynthesizedJobDefault &&
        !(item.tabName === "Cash" && isCanonicalCashBlueprintFormula(actualForm, chg.row0 + 1))
      ) {
        throw new Error(
          `[clientSheetBridge] Inbound formula-clear persistence verification failed for ${ctx.clientName} on ${item.tabName}!${chg.cellA1}: expected static value ${JSON.stringify(expectedVal)}, but stale formula ${JSON.stringify(actualForm)} remained. Aborting baseline update to protect Google Sheet edits.`
        );
      }

      const matchesValue = areBridgeCellsEquivalent(actualVal, expectedVal, eqOpts);
      const matchesFormula =
        mergedIsFormula &&
        String(actualForm || "").trim() === mergedForm.trim();
      const isClearedJcColKTemplateDefault =
        (item.tabName === "Confirmed" || item.tabName === "Pipeline") &&
        chg.col0 === 10 &&
        String(freshSupaRec?.values_grid?.[chg.row0]?.[0] ?? "").trim() === "" &&
        String(freshSupaRec?.values_grid?.[chg.row0]?.[1] ?? "").trim() === "" &&
        String(actualVal ?? "").trim() === "" &&
        (expectedVal === 0 || expectedVal === "0") &&
        isOverridableJobCostingDefaultFormula_(item.tabName, chg.col0, mergedForm, true);
      const isClearedRowTemplateDefault =
        isClearedJcColKTemplateDefault ||
        (String(expectedVal ?? "").trim() === "" &&
          String(freshSupaRec?.values_grid?.[chg.row0]?.[0] ?? "").trim() === "" &&
          ((item.tabName === "Outgoings" && chg.col0 === 4 && (actualVal === 1 || actualVal === 0)) ||
            (item.tabName === "Budget" && (chg.col0 === 1 || chg.col0 === 4) && (actualVal === 1 || actualVal === 0))));

      if (
        !matchesValue &&
        !matchesFormula &&
        !matchesSynthesizedJobDefault &&
        !isClearedRowTemplateDefault &&
        !(actualIsFormula && !isEditablePos)
      ) {
        throw new Error(
          `[clientSheetBridge] Inbound persistence verification failed for ${ctx.clientName} on ${item.tabName}!${chg.cellA1}: expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actualVal)}. Aborting baseline update to protect Google Sheet edits.`
        );
      }
    }

    for (const nChg of noteChanges) {
      const expectedNote = String(nChg.to ?? "").trim();
      const actualNote = String(freshSupaRec?.notes_grid?.[`${nChg.row0}:${nChg.col0}`] ?? "").trim();
      if (actualNote !== expectedNote) {
        throw new Error(
          `[clientSheetBridge] Inbound note persistence verification failed for ${ctx.clientName} on ${item.tabName}!${nChg.cellA1}. Aborting baseline update to protect Google Sheet notes.`
        );
      }
      if (freshOutgNotes && nChg.row0 >= 12 && nChg.row0 <= 110) {
        const actualOutgNotesVal = String(
          freshOutgNotes?.values_grid?.[nChg.row0]?.[nChg.col0] ?? ""
        ).trim();
        if (expectedNote === "") {
          if (actualOutgNotesVal !== "") {
            throw new Error(
              `[clientSheetBridge] Inbound contractor entry persistence verification failed for ${ctx.clientName} on Outgoings!${nChg.cellA1} (pulse_contractor_entries did not persist). Aborting baseline update to protect Google Sheet notes.`
            );
          }
        } else if (/\{(?:App ID|Amt):/i.test(expectedNote)) {
          const expectedAppIds = [...expectedNote.matchAll(/\{App ID:\s*([^}]+?)\s*\}/gi)].map(
            (m) => m[1].trim().toLowerCase()
          );
          const actualOutgLower = actualOutgNotesVal.toLowerCase();
          const hasAllAppIds =
            actualOutgNotesVal.length > 0 &&
            expectedAppIds.every((id) => !id || actualOutgLower.includes(id));
          if (!hasAllAppIds) {
            throw new Error(
              `[clientSheetBridge] Inbound contractor entry persistence verification failed for ${ctx.clientName} on Outgoings!${nChg.cellA1} (pulse_contractor_entries did not persist). Aborting baseline update to protect Google Sheet notes.`
            );
          }
        }
      }
    }
  }
}

/**
 * Commits all inbound merged tabs directly to Supabase relational tables,
 * runs Pure Relational calc recomputation and Master Comparisons, and executes
 * hard read-after-write verification directly against SQL.
 */
export async function commitInboundBridgeMergesDirect({
  ctx,
  mergeResults = [],
  inboundAppliedTabs = [],
  sheetNotesFetchFailed = false,
  areBridgeCellsEquivalent,
  isBridgeTextOnlyCell,
  isCellInEditableBridgePosition,
}) {
  if (!ctx?.clientId) throw new Error("commitInboundBridgeMergesDirect requires valid client context.");
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const inboundSet = new Set(inboundAppliedTabs);
  const preloadedGrids = Object.create(null);
  const allowClearAllNotesTabs = new Set();

  for (const item of mergeResults) {
    if (!inboundSet.has(item.tabName)) continue;
    const allowClearAllNotes =
      NOTE_TABS_SET.has(item.tabName) &&
      (item.merge.inboundNoteChanges || []).length > 0 &&
      !sheetNotesFetchFailed;
    if (allowClearAllNotes) allowClearAllNotesTabs.add(item.tabName);
    preloadedGrids[item.tabName] = {
      values: item.merge.mergedValues || [],
      values_grid: item.merge.mergedValues || [],
      formulas: item.merge.mergedFormulas || [],
      formulas_grid: item.merge.mergedFormulas || [],
      notes: item.merge.mergedNotes || {},
      notes_grid: item.merge.mergedNotes || {},
      _notesLoaded: !sheetNotesFetchFailed,
      ...(item.tabName === "Outgoings" && item.sheetTab?.colABoldRows instanceof Set
        ? { colABoldRows: item.sheetTab.colABoldRows }
        : {}),
    };
  }

  if (inboundSet.has("OutgNotes") && !preloadedGrids.Outgoings) {
    const outgItem = mergeResults.find((mr) => mr.tabName === "Outgoings");
    if (outgItem) {
      preloadedGrids.Outgoings = {
        values: outgItem.merge.mergedValues || [],
        values_grid: outgItem.merge.mergedValues || [],
        formulas: outgItem.merge.mergedFormulas || [],
        formulas_grid: outgItem.merge.mergedFormulas || [],
        notes: outgItem.merge.mergedNotes || {},
        notes_grid: outgItem.merge.mergedNotes || {},
        _notesLoaded: !sheetNotesFetchFailed,
        ...(outgItem.sheetTab?.colABoldRows instanceof Set
          ? { colABoldRows: outgItem.sheetTab.colABoldRows }
          : {}),
      };
    } else {
      const freshOutg = await projectRelationalTabForBridge(ctx, "Outgoings", { includeNotes: true });
      if (freshOutg) {
        preloadedGrids.Outgoings = {
          values: freshOutg.values_grid || [],
          values_grid: freshOutg.values_grid || [],
          formulas: freshOutg.formulas_grid || [],
          formulas_grid: freshOutg.formulas_grid || [],
          notes: freshOutg.notes_grid || {},
          notes_grid: freshOutg.notes_grid || {},
          _notesLoaded: true,
        };
      }
    }
  }

  const jobTabs = inboundAppliedTabs.filter((t) => t === "Confirmed" || t === "Pipeline");
  const tenantKeyInfo = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => ({}));

  if (jobTabs.length > 0) {
    const beforeConfirmedBundleForBookings = jobTabs.includes("Confirmed")
      ? await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: false }).catch(() => null)
      : null;
    for (const jt of jobTabs) {
      const calcsTab = jt === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
      const calcsGrid = synthesizeJobCalcsGrid({
        tabName: calcsTab,
        sourceValuesGrid: preloadedGrids[jt].values,
        tenantKeyInfo: tenantKeyInfo || {},
      });
      preloadedGrids[calcsTab] = { values: calcsGrid, formulas: calcsGrid, notes: {} };
    }
    await reconcileClientRelationalJobsFromGrids(ctx, jobTabs, {
      preloadedGrids,
      fromInboundSheetBridge: true,
    });
    if (beforeConfirmedBundleForBookings) {
      try {
        const afterConfirmedBundleForBookings = await preloadClientRelationalJobsBundle(ctx, {
          includeConfirmed: true,
          includePipeline: false,
        }).catch(() => null);
        if (afterConfirmedBundleForBookings) {
          const { reconcileInboundBridgeConfirmedBookings } = await import("../bookingAdjustmentsService.js");
          await reconcileInboundBridgeConfirmedBookings(supabase, ctx, {
            beforeBundle: beforeConfirmedBundleForBookings,
            afterBundle: afterConfirmedBundleForBookings,
            tenantKeyInfo: tenantKeyInfo || {},
          });
        }
      } catch (bkErr) {
        console.warn("[sheetBridgeInboundCommitter] booking delta reconcile warning:", bkErr?.message || bkErr);
      }
    }
    if (jobTabs.includes("Confirmed")) {
      try {
        const confMerge = mergeResults.find((mr) => mr.tabName === "Confirmed");
        const colKChangedRows1 = new Set(
          (confMerge?.merge?.inboundCellChanges || confMerge?.merge?.inboundChanges || [])
            .filter((ch) => ch && Number.isInteger(ch.col0) && ch.col0 === 10 && Number.isInteger(ch.row0) && ch.row0 >= 1)
            .map((ch) => ch.row0 + 1)
        );
        if (colKChangedRows1.size > 0) {
          const { data: lockedJobs } = await supabase
            .from("pulse_jobs")
            .select("id, sheet_row_num, extra_fields")
            .eq("client_id", ctx.clientId)
            .eq("tab_type", "confirmed")
            .in("sheet_row_num", [...colKChangedRows1]);
          for (const lj of lockedJobs || []) {
            if (lj?.extra_fields?._matchContractorToBills === true) {
              const nextExtra = { ...lj.extra_fields };
              delete nextExtra._matchContractorToBills;
              const { error: clrLockErr } = await supabase
                .from("pulse_jobs")
                .update({ extra_fields: nextExtra })
                .eq("id", lj.id)
                .eq("client_id", ctx.clientId);
              if (clrLockErr) {
                throw new Error(`Failed clearing Col K lock on job ${lj.id}: ${clrLockErr.message}`);
              }
            }
          }
        }
        // Record inbound Google Sheet expense days_to_pay edits (cols CB=79, CI=86, CP=93) as AP overrides
        const expDaysChanges = (confMerge?.merge?.inboundCellChanges || confMerge?.merge?.inboundChanges || []).filter(
          (ch) => ch && Number.isInteger(ch.col0) && (ch.col0 === 79 || ch.col0 === 86 || ch.col0 === 93) && Number.isInteger(ch.row0) && ch.row0 >= 1
        );
        if (expDaysChanges.length > 0) {
          const { checkApPhase1SchemaStatus, buildJobExpenseTimingPatch } = await import("../apTimingAndAllocationsSchemaStatus.js");
          const { addDaysYmd, normalizePaymentDateYmd } = await import("../../utils/expensePaymentDateEngine.js");
          const apStatus = await checkApPhase1SchemaStatus({ supabase });
          const nowIso = new Date().toISOString();
          const baseExpCols = "id, job_id, row_offset, slot_index, received_date, days_to_pay, status, field_notes";
          const expCols = apStatus.jobExpensesTimingReady ? `${baseExpCols}, terms_due_date, terms_days_to_pay` : baseExpCols;
          for (const ch of expDaysChanges) {
            const slotIdx = ch.col0 === 79 ? 0 : ch.col0 === 86 ? 1 : 2;
            const sheetRow1 = ch.row0 + 1;
            const { data: mapRow } = await supabase
              .from("pulse_sheet_bridge_layout_map")
              .select("entity_id")
              .eq("client_id", ctx.clientId)
              .eq("tab_name", "Confirmed")
              .eq("entity_type", "job_expense")
              .eq("sheet_row_num", sheetRow1)
              .eq("slot_index", slotIdx)
              .maybeSingle();
            if (!mapRow?.entity_id) continue;
            const { data: expRow } = await supabase
              .from("pulse_job_expenses")
              .select(expCols)
              .eq("client_id", ctx.clientId)
              .eq("id", mapRow.entity_id)
              .maybeSingle();
            if (!expRow || String(expRow.status || "").trim().toLowerCase() === "paid") continue;
            const recYmd = normalizePaymentDateYmd(expRow.received_date);
            const daysNum = Number(expRow.days_to_pay);
            if (!recYmd || !Number.isFinite(daysNum) || daysNum < 0) continue;
            const overrideYmd = addDaysYmd(recYmd, Math.round(daysNum));
            if (!overrideYmd) continue;
            const timingPatch = buildJobExpenseTimingPatch(
              {
                termsDueDate: expRow.terms_due_date || "",
                termsDaysToPay: expRow.terms_days_to_pay ?? null,
                overridePaymentDate: overrideYmd,
                overrideNote: "Updated in Google Sheet",
                overrideStatus: "active",
                overrideSetBy: "google_sheet_bridge",
                overrideSetAt: nowIso,
                paymentDateSource: "override",
              },
              { typedReady: apStatus.jobExpensesTimingReady, existingFieldNotes: expRow.field_notes }
            );
            const { error: expOvErr } = await supabase
              .from("pulse_job_expenses")
              .update(timingPatch)
              .eq("client_id", ctx.clientId)
              .eq("id", expRow.id);
            if (expOvErr) {
              console.warn(`[sheetBridgeInboundCommitter] Expense timing override warning (${expRow.id}):`, expOvErr.message);
            }
          }
        }
      } catch (err) {
        console.warn(`[sheetBridgeInboundCommitter] Confirmed Col K lock clear warning (${ctx.clientName}):`, err?.message);
      }
    }
    await compileAndPersistJobSemanticFormulas_(supabase, ctx, jobTabs, tenantKeyInfo).catch((err) => {
      console.warn(`[sheetBridgeInboundCommitter] Semantic formula compile warning (${ctx.clientName}):`, err?.message);
    });
    await syncRelationalJobCustomFormulasDirect_(supabase, ctx, jobTabs).catch((err) => {
      console.warn(`[sheetBridgeInboundCommitter] Custom job formula sync warning (${ctx.clientName}):`, err?.message);
    });
  }

  const inputTabs = inboundAppliedTabs.filter((t) => INPUT_TABS_SET.has(t));
  if (inputTabs.length > 0) {
    await reconcileClientOperatingInputsFromGrids(ctx, inputTabs, {
      preloadedGrids,
      allowClearAllNotes: inputTabs.some((t) => allowClearAllNotesTabs.has(t)),
    });
    if (inboundSet.has("Cash")) {
      const cashMerge = mergeResults.find((mr) => mr.tabName === "Cash");
      const taxAdjChanges = (cashMerge?.merge?.inboundCellChanges || cashMerge?.merge?.inboundChanges || []).filter(
        (ch) => ch && (ch.row0 === 19 || ch.row0 === 21) && Number.isInteger(ch.col0) && ch.col0 >= 1
      );
      if (taxAdjChanges.length > 0) {
        try {
          const { checkTaxBillsSchemaStatus } = await import("../taxBillsSchemaStatus.js");
          const tbSchema = await checkTaxBillsSchemaStatus(supabase);
          if (tbSchema?.cashManagedColsReady) {
            for (const ch of taxAdjChanges) {
              const { error: clrTaxErr } = await supabase
                .from("pulse_cash_adjustments")
                .update({ managed_by_tax_bills: false, managed_tax_bill_ids: [] })
                .eq("client_id", ctx.clientId)
                .eq("sheet_row_num", ch.row0 + 1)
                .eq("sheet_col_idx", ch.col0);
              if (clrTaxErr) {
                throw new Error(`Failed clearing tax bill lock on cash adjustment (${ch.row0 + 1}:${ch.col0}): ${clrTaxErr.message}`);
              }
            }
          }
        } catch { }
      }
    }
  }

  if (inboundSet.has("Performance") && preloadedGrids.Performance?.values?.length) {
    await commitPerformanceInboundRows_(
      supabase,
      ctx,
      preloadedGrids.Performance.values,
      tenantKeyInfo,
      preloadedGrids.Performance.formulas || []
    );
  }

  if (inboundSet.has("KeyInfo") && preloadedGrids.KeyInfo?.values?.length) {
    await commitKeyInfoInboundDirect_(supabase, ctx, preloadedGrids.KeyInfo);
    await syncRelationalJobCustomFormulasDirect_(supabase, ctx, ["Confirmed", "Pipeline"]);
  }

  let recalcRes = null;
  if (inboundAppliedTabs.length > 0) {
    await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
    recalcRes = await recalculateClientPureRelational({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      persist: true,
    });
    invalidateClientRelationalFinancialsCache(ctx.clientName);
  }
  const commSyncDirtyDomains = Array.isArray(recalcRes?.commSyncDirtyDomains) ? recalcRes.commSyncDirtyDomains : [];
  const commSyncOutboundTabs = [];
  for (const d of commSyncDirtyDomains) {
    if (d === "dir" && !commSyncOutboundTabs.includes("Salaries")) commSyncOutboundTabs.push("Salaries");
    else if (d === "pl" && !commSyncOutboundTabs.includes("Outgoings")) commSyncOutboundTabs.push("Outgoings");
  }

  const compAffectedTabs = inboundAppliedTabs.filter((t) => MASTER_COMP_AFFECTING_TABS.has(t));
  let masterCompRefreshed = false;
  if (
    compAffectedTabs.length > 0 &&
    (ctx.masterComputeMode === "native" || ctx.comparisonExecMode === "relational")
  ) {
    const domains = mapClientTabsToMasterCompDomains_(compAffectedTabs);
    invalidateClientNativeMasterCompCache(ctx.clientName);
    await computeAndPersistNativeMasterComparisons(ctx, {
      source: "db",
      ...(domains?.length ? { domains } : {}),
    }).catch((compErr) => {
      console.warn(
        `[sheetBridgeInboundCommitter] Bridge comparison refresh warning (${ctx.clientName}):`,
        compErr?.message
      );
    });
    masterCompRefreshed = true;
  }

  await verifyInboundBridgePersistenceDirect({
    ctx,
    mergeResults,
    inboundAppliedTabs,
    areBridgeCellsEquivalent,
    isBridgeTextOnlyCell,
    isCellInEditableBridgePosition,
  });

  return {
    committedTabs: [...inboundAppliedTabs],
    masterCompRefreshed,
    commSyncDirtyDomains,
    commSyncOutboundTabs,
  };
}
