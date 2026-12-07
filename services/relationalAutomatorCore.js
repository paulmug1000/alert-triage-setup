/**
 * ============================================================================
 * PULSE PHASE 8D — DIRECT-SQL RELATIONAL AUTOMATOR CORE
 * ============================================================================
 * Eliminates `NativeGridTab` 2D-grid Virtual Sheets Proxy round-trips and
 * `reconcileClientRelationalJobsFromGrids` / `reconcileClientOperatingInputsFromGrids`
 * heuristic re-parses from the live Phase 7E automator sequences
 * (`Invoices`, `Expenses`, `CRM`, `Outgoings`).
 *
 * Architecture:
 *   1. `loadRelationalAutomatorWorkspace`: loads typed relational Postgres state
 *      (`pulse_jobs`, `pulse_job_invoices`, `pulse_job_expenses`,
 *      `pulse_retainer_series`, `pulse_retainer_periods`, `pulse_outgoing_items`,
 *      `pulse_contractor_entries`, `pulse_nb_to_find`, `pulse_sheet_bridge_layout_map`)
 *      projected via `projectPhase8ModelToTabGrid` / `projectOutgoingItemsToGrid`
 *      into identity-tracked in-memory `NativeGridTab` workspaces (`isRemote: false`).
 *   2. Wraps `insertRowsAfter` / `moveRows` on `Confirmed` & `Pipeline` tabs to
 *      track row-to-UUID bindings dynamically across row insertions and moves
 *      without heuristic matching churn (fixing shared-project_code Variable Retainer
 *      and simultaneous-rename UUID churn).
 *   3. `refreshRelationalAutomatorCalcsInMemory`: refreshes `ConfCalcs`, `PipeCalcs`,
 *      and optionally `Outgoings` Row 111 ("Making up CoS") strictly IN-PLACE
 *      without replacing tab object references (fixing detached CRM Right-Pass
 *      and stale Row 111 bugs).
 *   4. `computeRelationalJobsTabDelta_` / `computeRelationalOutgoingsTabDelta_`:
 *      computes deterministic minimal Postgres SQL deltas (`insert`/`update`/`delete`
 *      + `pulse_sheet_bridge_layout_map` + `pulse_retainer_periods` +
 *      `pulse_contractor_entries` + `pulse_nb_to_find.outgoings_rollups`) with
 *      strict UUID preservation for jobs, placeholder/real invoices, part-paid
 *      split expenses, and `topAuditText`-prepended contractor entries.
 *   5. `commitRelationalAutomatorWorkspace` + direct helpers for
 *      `nativeOutgoingsSyncService.js` & `masterSyncEngine.js`: applies SQL deltas
 *      and calls `commitDirectRelationalProjectionToEngine_` once (bypassing
 *      `flushClientNativeTabs` and legacy grid reconcilers on `clientMode === "supabase"`).
 * ============================================================================
 */

import crypto from "crypto";
import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  NativeGridTab,
  loadClientNativeTabs,
  refreshClientCalcTabsInMemory,
  evaluateJobCostingTabFormulasInMemory,
  flushClientNativeTabs,
} from "./nativeGridWorkspace.js";
import {
  loadNativeClientTabRecordsBatch,
  saveNativeClientTabBlueprint,
  invalidateClientNativeCalcCache,
} from "./nativeClientCalcService.js";
import {
  preloadClientRelationalJobsBundle,
  parseTabGridToRelationalModel,
  mergePreservedGridExtraFields,
} from "./relationalJobsService.js";
import {
  preloadClientRelationalInputsBundle,
  parseOutgoingsTabToItems,
  parseOutgNotesTabToContractorEntries,
  extractOutgoingsRollups_,
  MONTHLY_48_COLS,
  MONTHLY_48_COL_SET,
} from "./relationalInputsService.js";
import {
  parseOutgoingsNotePartsLocal_,
  syncOutgoingsContractorEntriesForCells_,
} from "./relationalWorkspaceService.js";
import {
  splitEntityFormulasAndNotes,
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  extractFixedRetainerPeriodsForJob,
  isFixedScheduleRetainerJob,
} from "./phase8BridgeLayoutService.js";
import { sanitizeSheetCell_ } from "./nativeConnectorUtils.js";
import { buildJobAddedMeta } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalAutomatorCore.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeTextKey_(val) {
  return String(val ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function clone2D_(grid) {
  return Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
}

function cloneNotes_(notes) {
  if (!notes || typeof notes !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(notes)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (k === "__bg_colors" || k === "__dateCells") {
      if (v && typeof v === "object") {
        const sub = {};
        for (const [sk, sv] of Object.entries(v)) {
          if (!PROTOTYPE_KEYS.has(sk)) sub[sk] = sv;
        }
        out[k] = sub;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

function stableJsonEq_(a, b) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function hasRecordChanged_(existing, candidate, numericKeys = [], jsonKeys = []) {
  if (!existing) return true;
  const numSet = new Set(numericKeys);
  const jsonSet = new Set(jsonKeys);
  for (const [k, val] of Object.entries(candidate)) {
    if (k === "id" || k === "client_id" || k === "created_at" || k === "updated_at") continue;
    const prev = existing[k];
    if (numSet.has(k)) {
      if ((prev == null || prev === "" ? null : Number(prev)) !== (val == null || val === "" ? null : Number(val))) {
        return true;
      }
      continue;
    }
    if (jsonSet.has(k)) {
      if (!stableJsonEq_(prev ?? null, val ?? null)) return true;
      continue;
    }
    if (String(prev ?? "") !== String(val ?? "")) return true;
  }
  return false;
}

function shiftTrackedRowMapAfterInsert_(rowToJobId, afterRow1, numRows) {
  if (!(rowToJobId instanceof Map) || numRows <= 0) return;
  const next = new Map();
  for (const [r1, id] of rowToJobId.entries()) {
    next.set(r1 > afterRow1 ? r1 + numRows : r1, id);
  }
  rowToJobId.clear();
  for (const [r1, id] of next.entries()) rowToJobId.set(r1, id);
}

function shiftTrackedRowMapAfterMove_(rowToJobId, startRow1, numRows, destIndex0) {
  if (!(rowToJobId instanceof Map) || numRows <= 0) return;
  const startIdx0 = startRow1 - 1;
  const endIdx0 = startIdx0 + numRows - 1;
  const targetIdx0 = destIndex0 > startIdx0 ? destIndex0 - numRows : destIndex0;
  const next = new Map();
  for (const [r1, id] of rowToJobId.entries()) {
    const idx0 = r1 - 1;
    let newIdx0 = idx0;
    if (idx0 >= startIdx0 && idx0 <= endIdx0) {
      newIdx0 = targetIdx0 + (idx0 - startIdx0);
    } else if (destIndex0 > startIdx0) {
      // Block moved down: items in (endIdx0, destIndex0) shift up by numRows
      if (idx0 > endIdx0 && idx0 < destIndex0) newIdx0 = idx0 - numRows;
    } else if (destIndex0 < startIdx0) {
      // Block moved up: items in [destIndex0, startIdx0) shift down by numRows
      if (idx0 >= destIndex0 && idx0 < startIdx0) newIdx0 = idx0 + numRows;
    }
    next.set(newIdx0 + 1, id);
  }
  rowToJobId.clear();
  for (const [r1, id] of next.entries()) rowToJobId.set(r1, id);
}

function installOutgoingsBgWrapper_(tabObj) {
  if (!tabObj || tabObj._hasOutgoingsBgWrapper) return;
  tabObj._hasOutgoingsBgWrapper = true;
  const origSetBg = typeof tabObj.setBackground === "function" ? tabObj.setBackground.bind(tabObj) : null;
  tabObj.setBackground = (startRow1, startCol1, numRows = 1, numCols = 1, hexColor = null) => {
    if (origSetBg) {
      return origSetBg(startRow1, startCol1, numRows, numCols, hexColor);
    }
    return tabObj;
  };
}

function installRowTrackingWrappers_(tabObj, getRowToJobId, structuralRequests, sheetGid) {
  if (!tabObj || tabObj._hasRowTrackingWrapper) return;
  tabObj._hasRowTrackingWrapper = true;

  const origInsert = tabObj.insertRowsAfter.bind(tabObj);
  tabObj.insertRowsAfter = (afterPosition1Based, howMany = 1) => {
    const res = origInsert(afterPosition1Based, howMany);
    if (howMany > 0) {
      const rowToJobId = typeof getRowToJobId === "function" ? getRowToJobId() : getRowToJobId;
      shiftTrackedRowMapAfterInsert_(rowToJobId, afterPosition1Based, howMany);
      if (sheetGid != null && Array.isArray(structuralRequests)) {
        structuralRequests.push({
          insertDimension: {
            range: {
              sheetId: sheetGid,
              dimension: "ROWS",
              startIndex: afterPosition1Based,
              endIndex: afterPosition1Based + howMany,
            },
            inheritFromBefore: afterPosition1Based > 1,
          },
        });
      }
    }
    return res;
  };

  const origMove = tabObj.moveRows.bind(tabObj);
  tabObj.moveRows = (startRow1, numRows, destinationIndex1Based) => {
    const res = origMove(startRow1, numRows, destinationIndex1Based);
    if (numRows > 0) {
      const rowToJobId = typeof getRowToJobId === "function" ? getRowToJobId() : getRowToJobId;
      shiftTrackedRowMapAfterMove_(rowToJobId, startRow1, numRows, destinationIndex1Based - 1);
      if (sheetGid != null && Array.isArray(structuralRequests)) {
        structuralRequests.push({
          moveDimension: {
            source: {
              sheetId: sheetGid,
              dimension: "ROWS",
              startIndex: startRow1 - 1,
              endIndex: startRow1 - 1 + numRows,
            },
            destinationIndex: destinationIndex1Based - 1,
          },
        });
      }
    }
    return res;
  };

  const origShiftGroup = typeof tabObj.shiftRowGroupDepth === "function" ? tabObj.shiftRowGroupDepth.bind(tabObj) : null;
  if (origShiftGroup) {
    tabObj.shiftRowGroupDepth = (startRow1, numRows, delta) => {
      const res = origShiftGroup(startRow1, numRows, delta);
      if (delta !== 0 && numRows > 0 && sheetGid != null && Array.isArray(structuralRequests)) {
        const range = {
          sheetId: sheetGid,
          dimension: "ROWS",
          startIndex: startRow1 - 1,
          endIndex: startRow1 - 1 + numRows,
        };
        if (delta > 0) {
          for (let d = 0; d < delta; d++) structuralRequests.push({ addDimensionGroup: { range } });
        } else {
          for (let d = 0; d < Math.abs(delta); d++) structuralRequests.push({ deleteDimensionGroup: { range } });
        }
      }
      return res;
    };
  }

  const origUnhide = typeof tabObj.unhideRow === "function" ? tabObj.unhideRow.bind(tabObj) : null;
  if (origUnhide) {
    tabObj.unhideRow = (row1, numRows = 1) => {
      const res = origUnhide(row1, numRows);
      const cnt = Math.max(1, Number(numRows) || 1);
      if (row1 > 0) {
        tabObj.dirty = true;
        if (sheetGid != null && Array.isArray(structuralRequests)) {
          structuralRequests.push({
            updateDimensionProperties: {
              range: {
                sheetId: sheetGid,
                dimension: "ROWS",
                startIndex: row1 - 1,
                endIndex: row1 - 1 + cnt,
              },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          });
        }
      }
      return res;
    };
  }
}

function buildTrackingEntryFromJobsBundle_(tabName, jobsBundle, layoutRows = []) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const allJobs = Array.isArray(jobsBundle?.jobsByTab?.[tabName])
    ? [...jobsBundle.jobsByTab[tabName]]
    : (jobsBundle?.jobs || []).filter((j) => j.tab_type === tabType);
  const jobIds = new Set(allJobs.map((j) => j.id).filter(Boolean));

  const allInvs = [];
  if (jobsBundle?.invoicesByJobId instanceof Map) {
    for (const j of allJobs) {
      const list = jobsBundle.invoicesByJobId.get(j.id);
      if (Array.isArray(list)) allInvs.push(...list);
    }
  } else if (Array.isArray(jobsBundle?.invoices)) {
    for (const inv of jobsBundle.invoices) {
      if (jobIds.has(inv.job_id)) allInvs.push(inv);
    }
  }

  const allExps = [];
  if (jobsBundle?.expensesByJobId instanceof Map) {
    for (const j of allJobs) {
      const list = jobsBundle.expensesByJobId.get(j.id);
      if (Array.isArray(list)) allExps.push(...list);
    }
  } else if (Array.isArray(jobsBundle?.expenses)) {
    for (const exp of jobsBundle.expenses) {
      if (jobIds.has(exp.job_id)) allExps.push(exp);
    }
  }

  const allPeriods = [];
  if (jobsBundle?.retainerPeriodsByJobId instanceof Map) {
    for (const j of allJobs) {
      const list = jobsBundle.retainerPeriodsByJobId.get(j.id);
      if (Array.isArray(list)) allPeriods.push(...list);
    }
  } else if (Array.isArray(jobsBundle?.retainerPeriods)) {
    for (const p of jobsBundle.retainerPeriods) {
      if (p.tab_type === tabType || jobIds.has(p.job_id)) allPeriods.push(p);
    }
  }

  const allSeries = [];
  if (jobsBundle?.relLookup?.seriesById instanceof Map) {
    for (const s of jobsBundle.relLookup.seriesById.values()) {
      if (s?.tab_type === tabType) allSeries.push(s);
    }
  } else if (Array.isArray(jobsBundle?.retainerSeries)) {
    for (const s of jobsBundle.retainerSeries) {
      if (s.tab_type === tabType) allSeries.push(s);
    }
  }

  const tabLayoutRows =
    Array.isArray(layoutRows) && layoutRows.length > 0
      ? layoutRows.filter((l) => l.tab_name === tabName)
      : jobsBundle?.bridgeLayoutByTab?.[tabName] instanceof Map
        ? [...jobsBundle.bridgeLayoutByTab[tabName].values()]
        : [];

  const parseValidRow_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 2 ? n : null;
  };

  const rowToJobId = new Map();
  // Prioritize authoritative Bridge layout_map rows first (Phase 8), then pulse_jobs.sheet_row_num
  for (const l of tabLayoutRows) {
    const lRow = parseValidRow_(l.sheet_row_num);
    if (l.entity_type === "job" && l.entity_id && lRow !== null && !rowToJobId.has(lRow)) {
      rowToJobId.set(lRow, l.entity_id);
    }
  }
  for (const j of allJobs) {
    const jRow = parseValidRow_(j.sheet_row_num);
    if (jRow !== null && j.id && !rowToJobId.has(jRow)) {
      rowToJobId.set(jRow, j.id);
    }
  }

  return {
    tabName,
    tabType,
    originalJobs: allJobs,
    originalInvoices: allInvs,
    originalExpenses: allExps,
    originalSeries: allSeries,
    originalPeriods: allPeriods,
    originalLayoutRows: tabLayoutRows,
    rowToJobId,
  };
}

function buildTrackingOutgoings_(inputsBundle, outValuesGrid, outNotesGrid) {
  const originalItems = [...(inputsBundle?.outgoingItems || [])];
  const originalItemsByRow = new Map();
  for (const it of originalItems) {
    if (Number.isInteger(Number(it.sheet_row_num))) {
      originalItemsByRow.set(Number(it.sheet_row_num), it);
    }
  }

  const originalEntries = [...(inputsBundle?.contractorEntries || [])];
  const originalEntriesByCell = new Map();
  for (const ce of originalEntries) {
    const r1 = ce.sheet_row_num !== null && ce.sheet_row_num !== undefined && ce.sheet_row_num !== "" ? Number(ce.sheet_row_num) : NaN;
    const c0 = ce.sheet_col_idx !== null && ce.sheet_col_idx !== undefined && ce.sheet_col_idx !== "" ? Number(ce.sheet_col_idx) : NaN;
    if (!Number.isInteger(r1) || r1 < 13 || !Number.isInteger(c0) || c0 < 1) continue;
    const ck = `${r1}:${c0}`;
    if (!originalEntriesByCell.has(ck)) originalEntriesByCell.set(ck, []);
    originalEntriesByCell.get(ck).push(ce);
  }

  const ymLookups = buildClientHeaderYmLookups({
    inputsBundle,
    rollups: inputsBundle?.rollups || {},
  });

  // Snapshot original row 13..111 monthly note strings so we only re-sync modified note cells
  const origNoteByCell = new Map();
  const nObj = outNotesGrid && typeof outNotesGrid === "object" ? outNotesGrid : {};
  for (const [k, v] of Object.entries(nObj)) {
    if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k) || !v) continue;
    const colon = k.indexOf(":");
    if (colon <= 0) continue;
    const r0 = parseInt(k.slice(0, colon), 10);
    const c0 = parseInt(k.slice(colon + 1), 10);
    if (Number.isInteger(r0) && r0 >= 12 && r0 <= 110 && MONTHLY_48_COL_SET.has(c0)) {
      origNoteByCell.set(`${r0 + 1}:${c0}`, String(v));
    }
  }

  return {
    originalItems,
    originalItemsByRow,
    originalEntries,
    originalEntriesByCell,
    originalNbRecord: inputsBundle?.nbRecord || null,
    ymLookups,
    headerRow: Array.isArray(outValuesGrid?.[0]) ? [...outValuesGrid[0]] : [],
    origNoteByCell,
    originalBgColors: cloneNotes_(nObj.__bg_colors || {}),
  };
}

/**
 * Loads a pure-relational Phase 8D workspace containing identity-tracked
 * `NativeGridTab` representations of the requested client tabs (without any
 * remote Virtual Sheets Proxy writes).
 * Falls back cleanly to `loadClientNativeTabs` if `ctx.clientMode !== "supabase"`.
 */
export async function loadRelationalAutomatorWorkspace(
  ctx,
  tabNames = [],
  { sheetsApi = null, clientTabsOverride = null } = {}
) {
  if (!ctx?.clientId) {
    return loadClientNativeTabs(sheetsApi, ctx, tabNames);
  }
  if (clientTabsOverride) return clientTabsOverride;
  if (ctx.clientMode !== "supabase") {
    return loadClientNativeTabs(sheetsApi, ctx, tabNames);
  }

  const reqTabs = [...new Set((Array.isArray(tabNames) ? tabNames : [tabNames]).filter(Boolean))];
  const needJobs = reqTabs.some((t) => t === "Confirmed" || t === "Pipeline");
  const needOutgoings = reqTabs.some((t) => t === "Outgoings" || t === "OutgNotes");
  const loadTabNames = [...new Set([...reqTabs, "KeyInfo"])];

  const bundleOut = {};
  const supabase = getSupabaseAdmin();
  const isPureRel = ctx.phase9CalcMode === "pure_relational";
  const [{ loadTenantKeyInfo, projectTenantKeyInfoToClientKeyInfoGrid }, loadedMap, clientMetaRes, tkiLoaded] = await Promise.all([
    import("./tenantKeyInfoService.js"),
    loadNativeClientTabRecordsBatch(ctx, loadTabNames, {
      source: "db",
      valuesOnly: false,
      includeNotes: true,
      skipBlueprints: isPureRel,
      bundleOut,
    }),
    supabase
      ? Promise.resolve(
        supabase
          .from("clients")
          .select("metadata")
          .eq("id", ctx.clientId)
          .maybeSingle()
      )
        .then((r) => r?.data?.metadata || {})
        .catch(() => ({}))
      : Promise.resolve({}),
    isPureRel ? null : null,
  ]);
  const resolvedTki = tkiLoaded || (await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null));

  let jobsBundle = bundleOut.jobsBundle || null;
  let inputsBundle = bundleOut.inputsBundle || null;
  if (needJobs && !jobsBundle) {
    jobsBundle = await preloadClientRelationalJobsBundle(ctx, { source: "db" });
  }
  const hasFullOutgoingsInputs =
    Boolean(inputsBundle?._loadedFlags?.includeOutgoings) &&
    Boolean(inputsBundle?._loadedFlags?.includeOutgNotes) &&
    Boolean(inputsBundle?._loadedFlags?.needNbRollups || inputsBundle?._loadedFlags?.includeNbToFind);
  if (needOutgoings && !hasFullOutgoingsInputs) {
    inputsBundle = await preloadClientRelationalInputsBundle(ctx, {
      source: "db",
      includeOutgoings: true,
      includeOutgNotes: true,
      includeNbToFind: true,
    });
  }
  const layoutRowsRes = jobsBundle
    ? [
      ...(jobsBundle.bridgeLayoutByTab?.Confirmed instanceof Map ? jobsBundle.bridgeLayoutByTab.Confirmed.values() : []),
      ...(jobsBundle.bridgeLayoutByTab?.Pipeline instanceof Map ? jobsBundle.bridgeLayoutByTab.Pipeline.values() : []),
    ]
    : [];

  const rawGids = clientMetaRes?.sheet_bridge_tab_gids || clientMetaRes?.tab_gids || {};
  const sheetGidByTabName = new Map();
  if (rawGids && typeof rawGids === "object") {
    for (const [k, v] of Object.entries(rawGids)) {
      if (!PROTOTYPE_KEYS.has(k) && (typeof v === "number" || typeof v === "string")) {
        sheetGidByTabName.set(k, v);
      }
    }
  }

  const jobsByTab = {};
  const structuralRequests = [];
  const workspace = {
    _isDirectSqlWorkspace: true,
    _ctx: ctx,
    _relationalTracking: {
      jobsByTab,
      outgoings: null,
      structuralRequests,
      sheetGidByTabName,
    },
  };

  let kiRec = loadedMap?.KeyInfo || { values_grid: [], formulas_grid: [], notes_grid: {} };
  if ((!Array.isArray(kiRec.values_grid) || kiRec.values_grid.length === 0) && resolvedTki) {
    const kiGrid = projectTenantKeyInfoToClientKeyInfoGrid(resolvedTki, []);
    kiRec = { values_grid: kiGrid, formulas_grid: kiGrid, notes_grid: {} };
  }
  workspace._keyInfoRec = kiRec;
  if (resolvedTki) workspace._tenantKeyInfo = resolvedTki;

  for (const tName of reqTabs) {
    const rec = loadedMap?.[tName] || { values_grid: [], formulas_grid: [], notes_grid: {} };
    const vGrid = clone2D_(rec.values_grid || []);
    const fGrid = clone2D_(Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0 ? rec.formulas_grid : vGrid);
    const nGrid = cloneNotes_(rec.notes_grid || {});
    const isCalc = tName === "ConfCalcs" || tName === "PipeCalcs";

    let tabSheetKey = sheetGidByTabName.get(tName);
    if (tabSheetKey === null || tabSheetKey === undefined || tabSheetKey === "") {
      tabSheetKey = `__virtual_tab__:${tName}`;
      sheetGidByTabName.set(tName, tabSheetKey);
    }

    const tabObj = new NativeGridTab({
      sheetRole: "client",
      name: tName,
      valuesGrid: vGrid,
      formulasGrid: fGrid,
      notesGrid: nGrid,
      sheetId: typeof tabSheetKey === "number" ? tabSheetKey : 0,
      maxRows: Math.max(isCalc ? 500 : 300, vGrid.length + 25),
      maxCols: Math.max(isCalc ? 267 : 120, vGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
      isRemote: false,
    });

    if ((tName === "Confirmed" || tName === "Pipeline") && jobsBundle) {
      const trackingEntry = buildTrackingEntryFromJobsBundle_(tName, jobsBundle, layoutRowsRes);
      jobsByTab[tName] = trackingEntry;
      installRowTrackingWrappers_(
        tabObj,
        () => jobsByTab[tName]?.rowToJobId,
        structuralRequests,
        tabSheetKey
      );
    }

    if (tName === "Outgoings") {
      installOutgoingsBgWrapper_(tabObj);
      if (inputsBundle) {
        workspace._relationalTracking.outgoings = buildTrackingOutgoings_(inputsBundle, vGrid, nGrid);
      }
    }

    workspace[tName] = tabObj;
  }

  return workspace;
}

/**
 * Refreshes `ConfCalcs`, `PipeCalcs`, and optionally `Outgoings` Row 111
 * ("Making up CoS") strictly in-place on `workspace` without losing live tab references.
 */
export async function refreshRelationalAutomatorCalcsInMemory(
  ctx,
  workspace,
  {
    includeConf = true,
    includePipe = true,
    includeOutgoingsRow111 = false,
  } = {}
) {
  if (!ctx?.clientId || !workspace) return;
  await refreshClientCalcTabsInMemory(ctx, workspace, { includeConf, includePipe });

  if (!includeOutgoingsRow111 || !workspace.Outgoings || !workspace.ConfCalcs) {
    return;
  }

  if (ctx.phase9CalcMode === "pure_relational") {
    try {
      const { computeOutgoingsRow111InMemory } = await import("./calcEngine/jobCalcsGridSynthesizer.js");
      const outTab = workspace.Outgoings;
      const res111 = await computeOutgoingsRow111InMemory({
        ctx,
        supabase: getSupabaseAdmin(),
        workspace,
      });
      if (res111?.r111) {
        while (outTab.valuesGrid.length <= 110) outTab.valuesGrid.push([]);
        for (let m = 0; m < 36; m++) {
          const c = res111.colIdxForMonth36(m);
          while (outTab.valuesGrid[110].length <= c) outTab.valuesGrid[110].push("");
          outTab.valuesGrid[110][c] = res111.r111[m] ?? "";
        }
      }
    } catch (row111Err) {
      console.warn(`[relationalAutomatorCore] Pure-relational Row 111 refresh warning (${ctx.clientName}):`, row111Err?.message);
    }
    return;
  }

  try {
    const outTab = workspace.Outgoings;
    const outNotesObj = outTab.notesGrid || {};
    const outgNotesValues = Array.from({ length: 111 }, (_, r0) => {
      const row = new Array(48).fill("");
      for (let c0 = 0; c0 < 48; c0++) {
        const n = outNotesObj[`${r0}:${c0}`];
        if (n) row[c0] = sanitizeSheetCell_(n);
      }
      return row;
    });

    const preloadedRecordsByTab = {
      KeyInfo: workspace._keyInfoRec || { values_grid: [], formulas_grid: [], notes_grid: {} },
      Confirmed: {
        values_grid: workspace.Confirmed?.valuesGrid || [],
        formulas_grid: workspace.Confirmed?.formulasGrid || [],
        notes_grid: workspace.Confirmed?.notesGrid || {},
      },
      ConfCalcs: {
        values_grid: workspace.ConfCalcs?.valuesGrid || [],
        formulas_grid: workspace.ConfCalcs?.formulasGrid || [],
        notes_grid: workspace.ConfCalcs?.notesGrid || {},
      },
      Outgoings: {
        values_grid: outTab.valuesGrid || [],
        formulas_grid: outTab.formulasGrid || [],
        notes_grid: outTab.notesGrid || {},
      },
      OutgNotes: {
        values_grid: outgNotesValues,
        formulas_grid: outgNotesValues,
        notes_grid: {},
      },
    };
    if (workspace.Pipeline) {
      preloadedRecordsByTab.Pipeline = {
        values_grid: workspace.Pipeline.valuesGrid || [],
        formulas_grid: workspace.Pipeline.formulasGrid || [],
        notes_grid: workspace.Pipeline.notesGrid || {},
      };
    }
    if (workspace.PipeCalcs) {
      preloadedRecordsByTab.PipeCalcs = {
        values_grid: workspace.PipeCalcs.valuesGrid || [],
        formulas_grid: workspace.PipeCalcs.formulasGrid || [],
        notes_grid: workspace.PipeCalcs.notesGrid || {},
      };
    }

    const { evaluateIncrementalFinancialCore } = await import("./relationalCalcService.js");
    const incRes = await evaluateIncrementalFinancialCore(ctx, ["Confirmed", "Outgoings"], {
      preloadedRecordsByTab,
      source: "db",
    });
    const evalOut = incRes?.grids?.Outgoings?.values || incRes?.grids?.Outgoings?.values_grid;
    if (Array.isArray(evalOut) && Array.isArray(evalOut[110])) {
      while (outTab.valuesGrid.length <= 110) outTab.valuesGrid.push([]);
      for (const c of MONTHLY_48_COLS) {
        if (evalOut[110][c] !== undefined) {
          while (outTab.valuesGrid[110].length <= c) outTab.valuesGrid[110].push("");
          outTab.valuesGrid[110][c] = evalOut[110][c];
        }
      }
    }
  } catch (row111Err) {
    console.warn(`[relationalAutomatorCore] In-memory Row 111 refresh warning (${ctx.clientName}):`, row111Err?.message);
  }
}

/**
 * Computes deterministic, UUID-preserving SQL deltas for a `Confirmed` or `Pipeline`
 * `NativeGridTab` against its tracked relational baseline.
 * Exported for both live SQL commits and `verifyPhase8dAutomatorParity`.
 */
export function computeRelationalJobsTabDelta_(ctx, tabName, tabObj, trackingEntry, { calcsTab = null, commitSource = "" } = {}) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const parsed = parseTabGridToRelationalModel({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    tabName,
    valuesGrid: tabObj?.valuesGrid || [],
    formulasGrid: tabObj?.formulasGrid || tabObj?.valuesGrid || [],
    notesGrid: tabObj?.notesGrid || {},
    calcsValuesGrid: calcsTab?.valuesGrid || null,
    calcsNotesGrid: calcsTab?.notesGrid || null,
  });

  const existingJobs = trackingEntry?.originalJobs || [];
  const existingInvs = trackingEntry?.originalInvoices || [];
  const existingExps = trackingEntry?.originalExpenses || [];
  const existingSeries = trackingEntry?.originalSeries || [];
  const existingPeriods = trackingEntry?.originalPeriods || [];
  const existingLayoutRows = trackingEntry?.originalLayoutRows || [];
  const rowToJobId = trackingEntry?.rowToJobId instanceof Map ? trackingEntry.rowToJobId : new Map();

  const existingJobById = new Map(existingJobs.map((j) => [j.id, j]));
  const existingLayoutByKey = new Map(existingLayoutRows.map((l) => [`${l.entity_type}:${l.entity_id}`, l]));
  const existingInvsByJobId = new Map();
  for (const inv of existingInvs) {
    if (!existingInvsByJobId.has(inv.job_id)) existingInvsByJobId.set(inv.job_id, []);
    existingInvsByJobId.get(inv.job_id).push(inv);
  }
  const existingExpsByJobId = new Map();
  for (const exp of existingExps) {
    if (!existingExpsByJobId.has(exp.job_id)) existingExpsByJobId.set(exp.job_id, []);
    existingExpsByJobId.get(exp.job_id).push(exp);
  }
  const existingSeriesByKey = new Map(existingSeries.map((s) => [s.series_key, s]));
  const existingSeriesById = new Map(existingSeries.map((s) => [s.id, s]));
  const existingPeriodByJobIdx = new Map(existingPeriods.map((p) => [`${p.job_id}:${p.period_index}`, p]));

  // Pre-match parsed jobs -> existing jobs BEFORE resolving retainer series so fixed-retainer
  // rows preserve their row-tracked `retainer_series_id` UUID across sheet row shifts (`B1-M4`).
  const usedJobIds = new Set();
  const preMatchedJobs = [];
  const trackedFixedSeriesIdByKey = new Map();
  let preservedJobUuids = 0;
  let newJobUuids = 0;

  const matchFallbackJob = (j) => {
    const pcK = normalizeTextKey_(j.project_code);
    const nmK = `${normalizeTextKey_(j.customer_name)}|${normalizeTextKey_(j.job_name)}`;
    let m = null;
    if (pcK && !j.retainer_period_ym) {
      m = existingJobs.find((ej) => !usedJobIds.has(ej.id) && normalizeTextKey_(ej.project_code) === pcK) || null;
    }
    if (!m && nmK !== "|") {
      m =
        existingJobs.find(
          (ej) =>
            !usedJobIds.has(ej.id) &&
            `${normalizeTextKey_(ej.customer_name)}|${normalizeTextKey_(ej.job_name)}` === nmK &&
            (!j.retainer_period_ym || ej.retainer_period_ym === j.retainer_period_ym)
        ) || null;
    }
    return m;
  };

  for (const j of parsed.jobs || []) {
    const trackedId = rowToJobId.get(Number(j.sheet_row_num));
    let matched = trackedId && !usedJobIds.has(trackedId) ? existingJobById.get(trackedId) || null : null;
    if (!matched) matched = matchFallbackJob(j);
    const jobId = matched?.id || (trackedId && UUID_REGEX.test(trackedId) && !usedJobIds.has(trackedId) ? trackedId : crypto.randomUUID());
    usedJobIds.add(jobId);
    if (matched) preservedJobUuids++;
    else newJobUuids++;
    if (matched?.retainer_series_id && j.series_key && String(j.series_key).startsWith("fr::")) {
      if (!trackedFixedSeriesIdByKey.has(j.series_key) && existingSeriesById.has(matched.retainer_series_id)) {
        trackedFixedSeriesIdByKey.set(j.series_key, matched.retainer_series_id);
      }
    }
    preMatchedJobs.push({ j, matched, jobId });
  }

  // 1. Retainer Series deltas (prefer row-tracked series UUID on fixed retainers)
  const seriesUpserts = [];
  const seriesIdByKey = new Map();
  const seriesById = new Map(existingSeries.map((s) => [s.id, s]));
  const usedSeriesIds = new Set();
  for (const rs of parsed.retainerSeries || []) {
    let existing = null;
    if (rs.series_type === "fixed") {
      const trackedSid = trackedFixedSeriesIdByKey.get(rs.series_key);
      if (trackedSid && !usedSeriesIds.has(trackedSid)) {
        existing = existingSeriesById.get(trackedSid) || null;
      }
    }
    if (!existing) {
      const byKey = existingSeriesByKey.get(rs.series_key);
      if (byKey && !usedSeriesIds.has(byKey.id)) {
        existing = byKey;
      }
    }
    const sid = existing?.id || crypto.randomUUID();
    usedSeriesIds.add(sid);
    seriesIdByKey.set(rs.series_key, sid);
    const payload = {
      id: sid,
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_type: tabType,
      series_type: rs.series_type,
      series_key: rs.series_key,
      customer_name: rs.customer_name,
      series_name: rs.series_name,
      project_code: rs.project_code,
      lead_source: rs.lead_source,
      product_line: rs.product_line,
      vat_applicable: rs.vat_applicable,
      base_revenue: rs.base_revenue,
      base_direct_costs: rs.base_direct_costs,
      billing_interval_months: rs.billing_interval_months,
      invoice_send_day: rs.invoice_send_day,
      start_date: rs.start_date,
      end_date: rs.end_date,
      no_end_date: rs.no_end_date,
      metadata: rs.metadata,
    };
    seriesById.set(sid, payload);
    if (
      !existing ||
      hasRecordChanged_(
        existing,
        payload,
        ["base_revenue", "base_direct_costs", "billing_interval_months", "invoice_send_day"],
        ["metadata"]
      )
    ) {
      seriesUpserts.push(payload);
    }
  }
  const seriesDeleteIds = existingSeries
    .filter((es) => !usedSeriesIds.has(es.id))
    .map((es) => es.id);

  // 2. Jobs deltas using pre-matched UUID resolution
  const jobInserts = [];
  const jobUpdates = [];
  const desiredJobById = new Map();
  const plannedJobs = [];

  for (const { j, matched, jobId } of preMatchedJobs) {

    const resolvedSeriesId = j.series_key ? seriesIdByKey.get(j.series_key) || null : null;
    const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: j, tabName });
    const rowPayload = {
      id: jobId,
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_type: tabType,
      retainer_series_id: resolvedSeriesId,
      retainer_period_ym: j.retainer_period_ym,
      sort_order: j.sort_order,
      sheet_row_num: j.sheet_row_num,
      sheet_child_row_count: j.sheet_child_row_count,
      customer_name: j.customer_name,
      job_name: j.job_name,
      project_code: j.project_code,
      lead_owner: j.lead_owner,
      date_confirmed: j.date_confirmed,
      lead_source: j.lead_source,
      uneven_split: j.uneven_split,
      revenue: j.revenue,
      direct_costs: j.direct_costs,
      recharged_expenses: j.recharged_expenses,
      vat_applicable: j.vat_applicable,
      job_type: j.job_type,
      product_line: j.product_line,
      start_date: j.start_date,
      end_date: j.end_date,
      no_end_date: j.no_end_date,
      likelihood_pct: j.likelihood_pct,
      copied_to_confirmed: j.copied_to_confirmed,
      is_job_costing: j.is_job_costing,
      jc_start_date: j.jc_start_date,
      jc_end_date: j.jc_end_date,
      jc_fixed_variable: j.jc_fixed_variable,
      jc_job_revenue: j.jc_job_revenue,
      jc_likelihood_input: j.jc_likelihood_input,
      jc_contractor_costs: j.jc_contractor_costs,
      jc_external_costs: j.jc_external_costs,
      jc_prop_succ_fee_pct: j.jc_prop_succ_fee_pct,
      jc_prop_succ_fee_rec: j.jc_prop_succ_fee_rec,
      jc_inv_no: j.jc_inv_no,
      raw_scalars: j.raw_scalars,
      custom_formulas: j.custom_formulas,
      field_formulas: jobSplit.fieldFormulas,
      extra_fields: matched
        ? mergePreservedGridExtraFields(matched.extra_fields, j.extra_fields)
        : (commitSource === "crm"
          ? { ...(j.extra_fields || {}), _addedMeta: buildJobAddedMeta("crm") }
          : j.extra_fields),
      cell_notes: j.cell_notes,
      field_notes: jobSplit.fieldNotes,
    };

    desiredJobById.set(jobId, { payload: rowPayload, split: jobSplit });
    plannedJobs.push({ jobId, sourceJob: j, matched, rowPayload, jobSplit });

    if (!matched) {
      jobInserts.push(rowPayload);
    } else if (
      hasRecordChanged_(
        matched,
        rowPayload,
        [
          "sort_order",
          "sheet_row_num",
          "sheet_child_row_count",
          "revenue",
          "direct_costs",
          "recharged_expenses",
          "likelihood_pct",
          "jc_job_revenue",
          "jc_likelihood_input",
          "jc_contractor_costs",
          "jc_external_costs",
          "jc_prop_succ_fee_pct",
        ],
        ["raw_scalars", "custom_formulas", "field_formulas", "extra_fields", "cell_notes", "field_notes"]
      )
    ) {
      jobUpdates.push(rowPayload);
    }
  }
  const jobDeleteIds = existingJobs.filter((ej) => !usedJobIds.has(ej.id)).map((ej) => ej.id);

  // 3. Retainer Periods, Invoices, Expenses, and Bridge Layout Map deltas
  const periodUpserts = [];
  const usedPeriodIds = new Set();
  const invInserts = [];
  const invUpdates = [];
  const usedInvIds = new Set();
  const expInserts = [];
  const expUpdates = [];
  const usedExpIds = new Set();
  const desiredLayoutRows = [];
  const desiredLayoutKeys = new Set();
  let preservedInvUuids = 0;
  let newInvUuids = 0;
  let preservedExpUuids = 0;
  let newExpUuids = 0;

  for (const { jobId, sourceJob, rowPayload, jobSplit } of plannedJobs) {
    const parentRow = Number(rowPayload.sheet_row_num) || 2;
    const isFixedRet = isFixedScheduleRetainerJob(rowPayload, seriesById);

    const { periods } = extractFixedRetainerPeriodsForJob({
      job: rowPayload,
      seriesById,
      invoicesForJob: sourceJob.invoices,
      expensesForJob: sourceJob.expenses,
    });
    const periodIdByIdx = new Map();
    for (const p of periods) {
      const prevP = existingPeriodByJobIdx.get(`${jobId}:${p.period_index}`);
      const pid = prevP?.id || crypto.randomUUID();
      usedPeriodIds.add(pid);
      periodIdByIdx.set(Number(p.period_index), pid);
      const pPayload = { ...p, id: pid, job_id: jobId };
      if (
        !prevP ||
        hasRecordChanged_(
          prevP,
          pPayload,
          ["period_index", "revenue", "direct_costs", "likelihood_pct"],
          ["field_formulas", "field_notes", "metadata"]
        )
      ) {
        periodUpserts.push(pPayload);
      }

      const off = Number(p.period_index || 0) + 1;
      const prevLayout = existingLayoutByKey.get(`retainer_period:${pid}`);
      desiredLayoutKeys.add(`retainer_period:${pid}`);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "retainer_period",
        entity_id: pid,
        parent_entity_id: jobId,
        sheet_row_num: parentRow + off,
        child_row_count: 0,
        row_offset: off,
        slot_index: null,
        sheet_cell_formulas: p.metadata?.sheetCellFormulas || {},
        sheet_cell_notes: p.metadata?.sheetCellNotes || {},
        needs_repack: Boolean(prevLayout?.needs_repack),
        last_human_edit_at: prevLayout?.last_human_edit_at || null,
        layout_metadata: {},
      });
    }

    const prevJobLayout = existingLayoutByKey.get(`job:${jobId}`);
    desiredLayoutKeys.add(`job:${jobId}`);
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: tabName,
      entity_type: "job",
      entity_id: jobId,
      parent_entity_id: null,
      sheet_row_num: parentRow,
      child_row_count: Math.max(0, Number(rowPayload.sheet_child_row_count) || 0),
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: jobSplit.sheetCellFormulas,
      sheet_cell_notes: jobSplit.sheetCellNotes,
      needs_repack: Boolean(prevJobLayout?.needs_repack),
      last_human_edit_at: prevJobLayout?.last_human_edit_at || null,
      layout_metadata: {},
    });

    // Invoices for job: match exact ref (incl. PLACE-INV/MANUAL-INV!), then slot coord
    const jobExistingInvs = existingInvsByJobId.get(jobId) || [];
    for (const inv of sourceJob.invoices || []) {
      const refK = normalizeTextKey_(inv.invoice_ref);
      let matchedInv = null;
      if (refK) {
        matchedInv =
          jobExistingInvs.find((e) => !usedInvIds.has(e.id) && normalizeTextKey_(e.invoice_ref) === refK) || null;
      }
      if (!matchedInv) {
        matchedInv =
          jobExistingInvs.find(
            (e) =>
              !usedInvIds.has(e.id) &&
              Number(e.row_offset) === Number(inv.row_offset) &&
              Number(e.slot_index) === Number(inv.slot_index)
          ) || null;
      }
      const invId = matchedInv?.id || crypto.randomUUID();
      usedInvIds.add(invId);
      if (matchedInv) preservedInvUuids++;
      else newInvUuids++;

      const invSplit = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: inv, tabName });
      const periodId = isFixedRet && Number(inv.row_offset) >= 1 ? periodIdByIdx.get(Number(inv.row_offset) - 1) || null : null;
      const rec = {
        id: invId,
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        job_id: jobId,
        retainer_period_id: periodId,
        accounting_invoice_id:
          !inv.is_placeholder &&
            matchedInv?.accounting_invoice_id &&
            normalizeTextKey_(matchedInv.invoice_ref) === normalizeTextKey_(inv.invoice_ref)
            ? matchedInv.accounting_invoice_id
            : null,
        slot_order: inv.slot_order,
        row_offset: inv.row_offset,
        slot_index: inv.slot_index,
        amount: inv.amount,
        invoice_ref: inv.invoice_ref,
        send_date: inv.send_date,
        days_to_pay: inv.days_to_pay,
        status: inv.status,
        of_which_recharged: inv.of_which_recharged,
        cost_month: inv.cost_month,
        description: inv.description,
        is_placeholder: inv.is_placeholder,
        raw_cells: inv.raw_cells,
        custom_formulas: inv.custom_formulas,
        field_formulas: invSplit.fieldFormulas,
        cell_notes: inv.cell_notes,
        field_notes: invSplit.fieldNotes,
      };
      if (!matchedInv) {
        invInserts.push(rec);
      } else if (
        (matchedInv.retainer_period_id || null) !== (rec.retainer_period_id || null) ||
        hasRecordChanged_(
          matchedInv,
          rec,
          ["slot_order", "row_offset", "slot_index", "amount", "days_to_pay", "of_which_recharged"],
          ["raw_cells", "custom_formulas", "field_formulas", "cell_notes", "field_notes"]
        )
      ) {
        invUpdates.push(rec);
      }

      const prevInvLayout = existingLayoutByKey.get(`job_invoice:${invId}`);
      desiredLayoutKeys.add(`job_invoice:${invId}`);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job_invoice",
        entity_id: invId,
        parent_entity_id: jobId,
        sheet_row_num: parentRow + Number(inv.row_offset || 0),
        child_row_count: 0,
        row_offset: Number(inv.row_offset || 0),
        slot_index: Number(inv.slot_index || 0),
        sheet_cell_formulas: invSplit.sheetCellFormulas,
        sheet_cell_notes: invSplit.sheetCellNotes,
        needs_repack: Boolean(prevInvLayout?.needs_repack),
        last_human_edit_at: prevInvLayout?.last_human_edit_at || null,
        layout_metadata: {},
      });
    }

    // Expenses for job: match (extId, amount, received_date) for split bills, then extId/PLACE-EXP, then slot coord
    const jobExistingExps = existingExpsByJobId.get(jobId) || [];
    for (const exp of sourceJob.expenses || []) {
      const extK = normalizeTextKey_(exp.external_app_id);
      const descK = normalizeTextKey_(exp.description);
      const amtR = round2_(exp.amount);
      const recDateK = String(exp.received_date || "").trim();

      let matchedExp = null;
      if (extK) {
        matchedExp =
          jobExistingExps.find(
            (e) =>
              !usedExpIds.has(e.id) &&
              normalizeTextKey_(e.external_app_id) === extK &&
              Math.abs(round2_(e.amount) - amtR) <= 0.01 &&
              String(e.received_date || "").trim() === recDateK
          ) ||
          jobExistingExps.find((e) => !usedExpIds.has(e.id) && normalizeTextKey_(e.external_app_id) === extK) ||
          null;
      }
      if (!matchedExp && (descK.includes("place-exp") || descK.includes("manual-exp"))) {
        matchedExp =
          jobExistingExps.find((e) => !usedExpIds.has(e.id) && normalizeTextKey_(e.description) === descK) || null;
      }
      if (!matchedExp) {
        matchedExp =
          jobExistingExps.find(
            (e) =>
              !usedExpIds.has(e.id) &&
              Number(e.row_offset) === Number(exp.row_offset) &&
              Number(e.slot_index) === Number(exp.slot_index)
          ) || null;
      }
      const expId = matchedExp?.id || crypto.randomUUID();
      usedExpIds.add(expId);
      if (matchedExp) preservedExpUuids++;
      else newExpUuids++;

      const expSplit = splitEntityFormulasAndNotes({ entityType: "job_expense", record: exp, tabName });
      const periodId = isFixedRet && Number(exp.row_offset) >= 1 ? periodIdByIdx.get(Number(exp.row_offset) - 1) || null : null;
      const rec = {
        id: expId,
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        job_id: jobId,
        retainer_period_id: periodId,
        accounting_direct_cost_id:
          !exp.is_placeholder &&
            matchedExp?.accounting_direct_cost_id &&
            normalizeTextKey_(matchedExp.external_app_id) === normalizeTextKey_(exp.external_app_id)
            ? matchedExp.accounting_direct_cost_id
            : null,
        slot_order: exp.slot_order,
        row_offset: exp.row_offset,
        slot_index: exp.slot_index,
        description: exp.description,
        amount: exp.amount,
        vat_applicable: exp.vat_applicable,
        received_date: exp.received_date,
        days_to_pay: exp.days_to_pay,
        status: exp.status,
        external_app_id: exp.external_app_id,
        is_placeholder: exp.is_placeholder,
        raw_cells: exp.raw_cells,
        custom_formulas: exp.custom_formulas,
        field_formulas: expSplit.fieldFormulas,
        cell_notes: exp.cell_notes,
        field_notes: expSplit.fieldNotes,
      };
      if (!matchedExp) {
        expInserts.push(rec);
      } else if (
        (matchedExp.retainer_period_id || null) !== (rec.retainer_period_id || null) ||
        hasRecordChanged_(
          matchedExp,
          rec,
          ["slot_order", "row_offset", "slot_index", "amount", "days_to_pay"],
          ["raw_cells", "custom_formulas", "field_formulas", "cell_notes", "field_notes"]
        )
      ) {
        expUpdates.push(rec);
      }

      const prevExpLayout = existingLayoutByKey.get(`job_expense:${expId}`);
      desiredLayoutKeys.add(`job_expense:${expId}`);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job_expense",
        entity_id: expId,
        parent_entity_id: jobId,
        sheet_row_num: parentRow + Number(exp.row_offset || 0),
        child_row_count: 0,
        row_offset: Number(exp.row_offset || 0),
        slot_index: Number(exp.slot_index || 0),
        sheet_cell_formulas: expSplit.sheetCellFormulas,
        sheet_cell_notes: expSplit.sheetCellNotes,
        needs_repack: Boolean(prevExpLayout?.needs_repack),
        last_human_edit_at: prevExpLayout?.last_human_edit_at || null,
        layout_metadata: {},
      });
    }
  }

  const periodDeleteIds = existingPeriods.filter((p) => !usedPeriodIds.has(p.id)).map((p) => p.id);
  const invDeleteIds = existingInvs.filter((r) => !usedInvIds.has(r.id)).map((r) => r.id);
  const expDeleteIds = existingExps.filter((r) => !usedExpIds.has(r.id)).map((r) => r.id);

  const layoutUpserts = desiredLayoutRows.filter((lr) => {
    const prev = existingLayoutByKey.get(`${lr.entity_type}:${lr.entity_id}`);
    return (
      !prev ||
      hasRecordChanged_(
        prev,
        lr,
        ["sheet_row_num", "child_row_count", "row_offset", "slot_index"],
        ["sheet_cell_formulas", "sheet_cell_notes", "layout_metadata"]
      )
    );
  });
  const layoutDeleteIds = existingLayoutRows
    .filter((lr) => !desiredLayoutKeys.has(`${lr.entity_type}:${lr.entity_id}`))
    .map((lr) => lr.id);

  const didJobIdentityOrRowChange =
    jobInserts.length > 0 ||
    jobDeleteIds.length > 0 ||
    jobUpdates.some((u) => {
      const m = existingJobById.get(u.id);
      return (
        !m ||
        Number(m.sheet_row_num) !== Number(u.sheet_row_num) ||
        String(m.customer_name || "") !== String(u.customer_name || "") ||
        String(m.job_name || "") !== String(u.job_name || "") ||
        String(m.project_code || "") !== String(u.project_code || "")
      );
    });

  return {
    tabName,
    tabType,
    seriesUpserts,
    seriesDeleteIds,
    jobInserts,
    jobUpdates,
    jobDeleteIds,
    periodUpserts,
    periodDeleteIds,
    invInserts,
    invUpdates,
    invDeleteIds,
    expInserts,
    expUpdates,
    expDeleteIds,
    layoutUpserts,
    layoutDeleteIds,
    didJobIdentityOrRowChange,
    stats: {
      preservedJobUuids,
      newJobUuids,
      preservedInvUuids,
      newInvUuids,
      preservedExpUuids,
      newExpUuids,
    },
  };
}

async function queryInChunksPaged_(values = [], fetchPageFn) {
  const rows = [];
  for (let i = 0; i < values.length; i += 200) {
    const chunk = values.slice(i, i + 200);
    for (let from = 0; ; from += 1000) {
      const { data, error } = await fetchPageFn(chunk, from);
      if (error || !Array.isArray(data) || data.length === 0) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }
  }
  return rows;
}

/**
 * Resolves and validates external accounting FK references (`accounting_invoices`,
 * `accounting_direct_costs`) for invoice, job expense, and contractor entry deltas.
 * Always verifies any pre-populated FKs against live parent IDs so mid-sequence
 * accounting pulls (which may replace stale parent rows) never cause FK errors.
 */
export async function attachAccountingFksToJobDeltas_(supabase, clientId, invRecs = [], expRecs = []) {
  const refSet = new Set();
  const existingInvIds = new Set();
  for (const r of invRecs) {
    if (r.is_placeholder) {
      r.accounting_invoice_id = null;
      continue;
    }
    const ref = String(r.invoice_ref || "").trim();
    if (ref) refSet.add(ref);
    const curId = String(r.accounting_invoice_id || "").trim();
    if (curId) existingInvIds.add(curId);
  }

  const extSet = new Set();
  const existingCostIds = new Set();
  for (const r of expRecs) {
    if (r.is_placeholder) {
      r.accounting_direct_cost_id = null;
      continue;
    }
    const ext = String(r.external_app_id || "").trim();
    if (ext) extSet.add(ext);
    const curId = String(r.accounting_direct_cost_id || "").trim();
    if (curId) existingCostIds.add(curId);
  }

  if (refSet.size === 0 && existingInvIds.size === 0 && extSet.size === 0 && existingCostIds.size === 0) {
    return;
  }

  const invByRef = new Map();
  const liveInvIds = new Set();
  const costByExt = new Map();
  const liveCostIds = new Set();

  await Promise.all([
    (async () => {
      if (refSet.size > 0) {
        const keyRows = await queryInChunksPaged_([...refSet], (chunk, from) =>
          supabase
            .from("accounting_invoices")
            .select("id, invoice_number")
            .eq("client_id", clientId)
            .eq("record_kind", "invoice")
            .in("invoice_number", chunk)
            .order("id", { ascending: true })
            .range(from, from + 999)
        );
        for (const ai of keyRows) {
          if (ai.id) liveInvIds.add(ai.id);
          const k = normalizeTextKey_(ai.invoice_number);
          if (k && !invByRef.has(k)) invByRef.set(k, ai.id);
        }
      }
      const unverifiedInvIds = [...existingInvIds].filter((id) => !liveInvIds.has(id));
      if (unverifiedInvIds.length > 0) {
        const idRows = await queryInChunksPaged_(unverifiedInvIds, (chunk, from) =>
          supabase
            .from("accounting_invoices")
            .select("id")
            .eq("client_id", clientId)
            .eq("record_kind", "invoice")
            .in("id", chunk)
            .order("id", { ascending: true })
            .range(from, from + 999)
        );
        for (const ai of idRows) {
          if (ai.id) liveInvIds.add(ai.id);
        }
      }
    })(),
    (async () => {
      if (extSet.size > 0) {
        const keyRows = await queryInChunksPaged_([...extSet], (chunk, from) =>
          supabase
            .from("accounting_direct_costs")
            .select("id, external_id")
            .eq("client_id", clientId)
            .in("external_id", chunk)
            .order("id", { ascending: true })
            .range(from, from + 999)
        );
        for (const ac of keyRows) {
          if (ac.id) liveCostIds.add(ac.id);
          const k = normalizeTextKey_(ac.external_id);
          if (k && !costByExt.has(k)) costByExt.set(k, ac.id);
        }
      }
      const unverifiedCostIds = [...existingCostIds].filter((id) => !liveCostIds.has(id));
      if (unverifiedCostIds.length > 0) {
        const idRows = await queryInChunksPaged_(unverifiedCostIds, (chunk, from) =>
          supabase
            .from("accounting_direct_costs")
            .select("id")
            .eq("client_id", clientId)
            .in("id", chunk)
            .order("id", { ascending: true })
            .range(from, from + 999)
        );
        for (const ac of idRows) {
          if (ac.id) liveCostIds.add(ac.id);
        }
      }
    })(),
  ]);

  for (const r of invRecs) {
    if (r.is_placeholder) {
      r.accounting_invoice_id = null;
    } else if (r.accounting_invoice_id && liveInvIds.has(r.accounting_invoice_id)) {
      // Preserved FK verified live
    } else {
      r.accounting_invoice_id = invByRef.get(normalizeTextKey_(r.invoice_ref)) || null;
    }
  }
  for (const r of expRecs) {
    if (r.is_placeholder) {
      r.accounting_direct_cost_id = null;
    } else if (r.accounting_direct_cost_id && liveCostIds.has(r.accounting_direct_cost_id)) {
      // Preserved FK verified live
    } else {
      r.accounting_direct_cost_id = costByExt.get(normalizeTextKey_(r.external_app_id)) || null;
    }
  }
}

async function applyRelationalJobsTabDeltasDirectSQL_(supabase, ctx, deltas = []) {
  if (!deltas.length) return;

  // Remap pulse_notes & _externalLinks across Pipeline -> Confirmed promotions on same commit
  const confInserts = deltas.filter((d) => d.tabType === "confirmed").flatMap((d) => d.jobInserts);
  const pipeDeletes = deltas.filter((d) => d.tabType === "pipeline").flatMap((d) => d.jobDeleteIds);
  const promotedPipeList = deltas.filter((d) => d.tabType === "pipeline").flatMap((d) => d._promotedPipelineJobs || []);
  const obsoletePipeJobs = [];
  if (confInserts.length > 0 && pipeDeletes.length > 0) {
    const delSet = new Set(pipeDeletes);
    // Collect from deleted pipeline job records stored if passed alongside
    for (const d of deltas) {
      if (d._deletedPipelineJobs) obsoletePipeJobs.push(...d._deletedPipelineJobs.filter((j) => delSet.has(j.id)));
    }
    for (const oldPipe of obsoletePipeJobs) {
      const pcK = normalizeTextKey_(oldPipe.project_code);
      const nmK = `${normalizeTextKey_(oldPipe.customer_name)}|${normalizeTextKey_(oldPipe.job_name)}`;
      const newConf =
        (pcK && confInserts.find((c) => normalizeTextKey_(c.project_code) === pcK)) ||
        (nmK !== "|" && confInserts.find((c) => `${normalizeTextKey_(c.customer_name)}|${normalizeTextKey_(c.job_name)}` === nmK));
      if (newConf?.id && newConf.id !== oldPipe.id) {
        if (oldPipe.extra_fields?._externalLinks) {
          newConf.extra_fields = { ...(newConf.extra_fields || {}), _externalLinks: oldPipe.extra_fields._externalLinks };
        }
        if (newConf.extra_fields?._addedMeta?.source === "crm") {
          newConf.extra_fields = { ...(newConf.extra_fields || {}), _addedMeta: buildJobAddedMeta("crm_promoted") };
        }
        await supabase.from("pulse_notes").update({ job_id: newConf.id }).eq("client_id", ctx.clientId).eq("job_id", oldPipe.id);
      }
    }
  }
  if (confInserts.length > 0 && promotedPipeList.length > 0) {
    for (const promoPipe of promotedPipeList) {
      const pcK = normalizeTextKey_(promoPipe.project_code);
      const nmK = `${normalizeTextKey_(promoPipe.customer_name)}|${normalizeTextKey_(promoPipe.job_name)}`;
      const newConf =
        (pcK && confInserts.find((c) => normalizeTextKey_(c.project_code) === pcK)) ||
        (nmK !== "|" && confInserts.find((c) => `${normalizeTextKey_(c.customer_name)}|${normalizeTextKey_(c.job_name)}` === nmK));
      if (newConf?.extra_fields?._addedMeta?.source === "crm") {
        newConf.extra_fields = { ...(newConf.extra_fields || {}), _addedMeta: buildJobAddedMeta("crm_promoted") };
      }
    }
  }

  for (const delta of deltas) {
    await attachAccountingFksToJobDeltas_(
      supabase,
      ctx.clientId,
      [...delta.invInserts, ...delta.invUpdates],
      [...delta.expInserts, ...delta.expUpdates]
    );

    if (delta.seriesUpserts.length > 0) {
      for (let i = 0; i < delta.seriesUpserts.length; i += 200) {
        const { error } = await supabase
          .from("pulse_retainer_series")
          .upsert(delta.seriesUpserts.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed upserting pulse_retainer_series (${delta.tabName}): ${error.message}`);
      }
    }

    if (delta.jobInserts.length > 0) {
      for (let i = 0; i < delta.jobInserts.length; i += 200) {
        const { error } = await supabase.from("pulse_jobs").insert(delta.jobInserts.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_jobs (${delta.tabName}): ${error.message}`);
      }
    }
    if (delta.jobUpdates.length > 0) {
      for (let i = 0; i < delta.jobUpdates.length; i += 200) {
        const { error } = await supabase.from("pulse_jobs").upsert(delta.jobUpdates.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_jobs (${delta.tabName}): ${error.message}`);
      }
    }

    if (delta.periodDeleteIds.length > 0) {
      for (let i = 0; i < delta.periodDeleteIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_retainer_periods")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", delta.periodDeleteIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_retainer_periods (${delta.tabName}): ${error.message}`);
      }
    }
    if (delta.periodUpserts.length > 0) {
      for (let i = 0; i < delta.periodUpserts.length; i += 200) {
        const { error } = await supabase
          .from("pulse_retainer_periods")
          .upsert(delta.periodUpserts.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed upserting pulse_retainer_periods (${delta.tabName}): ${error.message}`);
      }
    }

    if (delta.invDeleteIds.length > 0) {
      for (let i = 0; i < delta.invDeleteIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_job_invoices")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", delta.invDeleteIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_job_invoices (${delta.tabName}): ${error.message}`);
      }
    }
    if (delta.invUpdates.length > 0) {
      for (let i = 0; i < delta.invUpdates.length; i += 200) {
        const { error } = await supabase.from("pulse_job_invoices").upsert(delta.invUpdates.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_job_invoices (${delta.tabName}): ${error.message}`);
      }
    }
    if (delta.invInserts.length > 0) {
      for (let i = 0; i < delta.invInserts.length; i += 200) {
        const { error } = await supabase.from("pulse_job_invoices").insert(delta.invInserts.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_job_invoices (${delta.tabName}): ${error.message}`);
      }
    }

    if (delta.expDeleteIds.length > 0) {
      for (let i = 0; i < delta.expDeleteIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_job_expenses")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", delta.expDeleteIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_job_expenses (${delta.tabName}): ${error.message}`);
      }
    }
    if (delta.expUpdates.length > 0) {
      for (let i = 0; i < delta.expUpdates.length; i += 200) {
        const { error } = await supabase.from("pulse_job_expenses").upsert(delta.expUpdates.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_job_expenses (${delta.tabName}): ${error.message}`);
      }
    }
    if (delta.expInserts.length > 0) {
      for (let i = 0; i < delta.expInserts.length; i += 200) {
        const { error } = await supabase.from("pulse_job_expenses").insert(delta.expInserts.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_job_expenses (${delta.tabName}): ${error.message}`);
      }
    }

    if (delta.jobDeleteIds.length > 0) {
      for (let i = 0; i < delta.jobDeleteIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_jobs")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", delta.jobDeleteIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_jobs (${delta.tabName}): ${error.message}`);
      }
    }

    if (delta.seriesDeleteIds.length > 0) {
      for (let i = 0; i < delta.seriesDeleteIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_retainer_series")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", delta.seriesDeleteIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_retainer_series (${delta.tabName}): ${error.message}`);
      }
    }

    // Sync Bridge layout map gracefully (table added in Migration 0028)
    try {
      if (delta.layoutDeleteIds.length > 0) {
        for (let i = 0; i < delta.layoutDeleteIds.length; i += 200) {
          const { error: delLmErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .delete()
            .eq("client_id", ctx.clientId)
            .in("id", delta.layoutDeleteIds.slice(i, i + 200));
          if (delLmErr) throw delLmErr;
        }
      }
      if (delta.layoutUpserts.length > 0) {
        for (let i = 0; i < delta.layoutUpserts.length; i += 250) {
          const { error: upLmErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .upsert(delta.layoutUpserts.slice(i, i + 250), {
              onConflict: "client_id,tab_name,entity_type,entity_id",
            });
          if (upLmErr) throw upLmErr;
        }
      }
    } catch (layoutErr) {
      const m = String(layoutErr?.message || "");
      if (!/does not exist|schema cache|42P01/i.test(m)) {
        console.warn(`[relationalAutomatorCore] Bridge layout_map sync warning (${ctx.clientName}):`, m);
      }
    }
  }
}

/**
 * Computes UUID-preserving contractor entries delta for changed `Outgoings` cells
 * (rows 13..111, cols MONTHLY_48_COLS) so prepending `topAuditText` never churns UUIDs.
 */
function reconcileContractorEntriesForCellList_(
  ctx,
  cellPayloads,
  headerRow,
  ymLookups,
  originalEntriesByCell,
  itemByRowNum,
  accCostFkByExtId = new Map()
) {
  const inserts = [];
  const updates = [];
  const deleteIds = [];
  let preservedCount = 0;
  let newCount = 0;

  for (const p of cellPayloads) {
    const ck = `${p.rowNum}:${p.colIdx}`;
    const existingList = originalEntriesByCell.get(ck) || [];
    const cleanNote = String(p.noteStr || "");
    if (!cleanNote.trim()) {
      for (const e of existingList) deleteIds.push(e.id);
      continue;
    }

    const vGrid = [];
    const fGrid = [];
    vGrid[0] = Array.isArray(headerRow) ? headerRow : [];
    vGrid[p.rowNum - 1] = [];
    vGrid[p.rowNum - 1][p.colIdx] = cleanNote;

    const desiredList = parseOutgNotesTabToContractorEntries({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: vGrid,
      formulasGrid: fGrid,
      outgoingItemByRow: itemByRowNum,
      accCostFkByExtId,
      colToYm: ymLookups?.Outgoings?.colToYm || null,
    });

    const usedIds = new Set();
    for (const ce of desiredList) {
      const extK = normalizeTextKey_(ce.external_app_id);
      const amtR = round2_(ce.amount);
      const rawK = String(ce.raw_block || "").trim();

      let matched =
        existingList.find(
          (e) =>
            !usedIds.has(e.id) &&
            normalizeTextKey_(e.external_app_id) === extK &&
            Math.abs(round2_(e.amount) - amtR) <= 0.01 &&
            String(e.raw_block || "").trim() === rawK
        ) ||
        (extK ? existingList.find((e) => !usedIds.has(e.id) && normalizeTextKey_(e.external_app_id) === extK) : null) ||
        (rawK ? existingList.find((e) => !usedIds.has(e.id) && String(e.raw_block || "").trim() === rawK) : null) ||
        existingList.find((e) => !usedIds.has(e.id) && Number(e.block_order) === Number(ce.block_order)) ||
        null;

      const entryId = matched?.id || crypto.randomUUID();
      if (matched) {
        usedIds.add(matched.id);
        preservedCount++;
      } else {
        newCount++;
      }

      const payload = {
        ...ce,
        id: entryId,
        outgoing_item_id: p.outgoingItemId || ce.outgoing_item_id || matched?.outgoing_item_id || null,
        accounting_direct_cost_id: ce.accounting_direct_cost_id || matched?.accounting_direct_cost_id || null,
      };
      if (!matched) {
        inserts.push(payload);
      } else if (
        hasRecordChanged_(
          matched,
          payload,
          ["sheet_row_num", "sheet_col_idx", "fy_index", "month_index", "block_order", "amount"]
        ) ||
        (matched.outgoing_item_id || null) !== (payload.outgoing_item_id || null)
      ) {
        updates.push(payload);
      }
    }

    for (const e of existingList) {
      if (!usedIds.has(e.id)) deleteIds.push(e.id);
    }
  }

  return { inserts, updates, deleteIds, preservedCount, newCount };
}

/**
 * Computes deterministic SQL deltas for `Outgoings` (`pulse_outgoing_items`,
 * `pulse_nb_to_find.outgoings_rollups`, and `pulse_contractor_entries`).
 */
export function computeRelationalOutgoingsTabDelta_(
  ctx,
  outgoingsTab,
  trackingOutgoings,
  { syncNotes = true, forceAllNotes = false } = {}
) {
  const vGrid = outgoingsTab?.valuesGrid || [];
  const fGrid = outgoingsTab?.formulasGrid || vGrid;
  const nGrid = outgoingsTab?.notesGrid || {};
  const ymLookups = trackingOutgoings?.ymLookups || buildClientHeaderYmLookups({});

  const desiredItems = parseOutgoingsTabToItems({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: nGrid,
  });

  const existingByRow = trackingOutgoings?.originalItemsByRow || new Map();
  const occupiedRows = new Set();
  const itemInserts = [];
  const itemUpdates = [];
  const itemByRowNum = new Map();

  for (const item of desiredItems) {
    const rowNum = Number(item.sheet_row_num);
    occupiedRows.add(rowNum);
    const existing = existingByRow.get(rowNum);
    const id = existing?.id || crypto.randomUUID();
    item.monthly_ym_amounts = convertColMapToYmMap(item.monthly_amounts, ymLookups.Outgoings?.colToYm);
    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: item,
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings?.colToYm,
    });
    const payload = {
      ...item,
      id,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    };
    itemByRowNum.set(rowNum, payload);

    if (!existing) {
      itemInserts.push(payload);
    } else if (
      hasRecordChanged_(
        existing,
        payload,
        ["sort_order", "sheet_row_num", "delivery_pct", "making_up_cos_pct"],
        [
          "monthly_amounts",
          "monthly_ym_amounts",
          "fy_totals",
          "raw_scalars",
          "custom_formulas",
          "field_formulas",
          "cell_notes",
          "field_notes",
        ]
      )
    ) {
      itemUpdates.push(payload);
    }
  }
  const itemDeleteIds = [...existingByRow.values()]
    .filter((it) => !occupiedRows.has(Number(it.sheet_row_num)))
    .map((it) => it.id);

  // Extract Outgoings rollups outside pulse_outgoing_items (Non-Op, Row 125, Row 300, Rows 304-305, bgColors)
  const nextOutgoingsRollups = extractOutgoingsRollups_(vGrid, nGrid, occupiedRows, fGrid);
  const prevRollups = trackingOutgoings?.originalNbRecord?.outgoings_rollups || {};
  const rollupsChanged = !stableJsonEq_(prevRollups, nextOutgoingsRollups);
  const bgColorsChanged = !stableJsonEq_(prevRollups.bgColors || {}, nextOutgoingsRollups.bgColors || {});

  // Detect changed notes in Outgoings rows 13..111 for OutgNotes / pulse_contractor_entries sync
  const changedNoteCells = [];
  const origNoteByCell = trackingOutgoings?.origNoteByCell || new Map();
  const seenKeys = new Set();
  for (const [k, v] of Object.entries(nGrid)) {
    if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k)) continue;
    const colon = k.indexOf(":");
    if (colon <= 0) continue;
    const r0 = parseInt(k.slice(0, colon), 10);
    const c0 = parseInt(k.slice(colon + 1), 10);
    if (!Number.isInteger(r0) || r0 < 12 || r0 > 110 || !MONTHLY_48_COL_SET.has(c0)) continue;
    const rowNum = r0 + 1;
    const cellKey = `${rowNum}:${c0}`;
    seenKeys.add(cellKey);
    const newStr = String(v || "");
    const oldStr = origNoteByCell.get(cellKey) || "";
    const noDbEntries = (trackingOutgoings?.originalEntries?.length || 0) === 0;
    if (syncNotes && (forceAllNotes || (noDbEntries && newStr !== "") || newStr !== oldStr)) {
      changedNoteCells.push({
        rowNum,
        colIdx: c0,
        noteStr: newStr,
        customFormula: null,
        outgoingItemId: itemByRowNum.get(rowNum)?.id || null,
      });
    }
  }
  if (syncNotes) {
    for (const [cellKey, oldStr] of origNoteByCell.entries()) {
      if (seenKeys.has(cellKey) || !oldStr) continue;
      const [rStr, cStr] = cellKey.split(":");
      const rowNum = parseInt(rStr, 10);
      const c0 = parseInt(cStr, 10);
      changedNoteCells.push({
        rowNum,
        colIdx: c0,
        noteStr: "",
        customFormula: null,
        outgoingItemId: itemByRowNum.get(rowNum)?.id || null,
      });
    }
  }

  const headerRow = Array.isArray(vGrid?.[0]) ? vGrid[0] : trackingOutgoings?.headerRow || [];
  const contractorDelta = reconcileContractorEntriesForCellList_(
    ctx,
    changedNoteCells,
    headerRow,
    ymLookups,
    trackingOutgoings?.originalEntriesByCell || new Map(),
    itemByRowNum
  );

  return {
    itemInserts,
    itemUpdates,
    itemDeleteIds,
    nextOutgoingsRollups,
    rollupsChanged,
    bgColorsChanged,
    changedNoteCells,
    contractorDelta,
  };
}

async function applyRelationalOutgoingsTabDeltaDirectSQL_(supabase, ctx, outDelta, existingNbRecord) {
  if (!outDelta) return;

  if (outDelta.itemDeleteIds.length > 0) {
    for (let i = 0; i < outDelta.itemDeleteIds.length; i += 200) {
      const { error } = await supabase
        .from("pulse_outgoing_items")
        .delete()
        .eq("client_id", ctx.clientId)
        .in("id", outDelta.itemDeleteIds.slice(i, i + 200));
      if (error) throw new Error(`Failed deleting pulse_outgoing_items: ${error.message}`);
    }
  }
  if (outDelta.itemUpdates.length > 0) {
    for (let i = 0; i < outDelta.itemUpdates.length; i += 200) {
      const { error } = await supabase
        .from("pulse_outgoing_items")
        .upsert(outDelta.itemUpdates.slice(i, i + 200), { onConflict: "id" });
      if (error) throw new Error(`Failed updating pulse_outgoing_items: ${error.message}`);
    }
  }
  if (outDelta.itemInserts.length > 0) {
    for (let i = 0; i < outDelta.itemInserts.length; i += 200) {
      const { error } = await supabase
        .from("pulse_outgoing_items")
        .insert(outDelta.itemInserts.slice(i, i + 200));
      if (error) throw new Error(`Failed inserting pulse_outgoing_items: ${error.message}`);
    }
  }

  if (outDelta.rollupsChanged) {
    let nbRow = existingNbRecord;
    if (!nbRow?.id) {
      const { data } = await supabase
        .from("pulse_nb_to_find")
        .select("id, reconciled_rollups, outgoings_rollups")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      nbRow = data || null;
    }
    if (nbRow?.id) {
      const prevRec = nbRow.reconciled_rollups && typeof nbRow.reconciled_rollups === "object" ? nbRow.reconciled_rollups : {};
      const nextRec = { ...prevRec, _outgoingsRollups: outDelta.nextOutgoingsRollups };
      const { error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .update({
          outgoings_rollups: outDelta.nextOutgoingsRollups,
          reconciled_rollups: nextRec,
        })
        .eq("client_id", ctx.clientId)
        .eq("id", nbRow.id);
      if (nbErr) throw new Error(`Failed updating pulse_nb_to_find.outgoings_rollups: ${nbErr.message}`);
    }
  }

  const cd = outDelta.contractorDelta;
  if (cd && (cd.deleteIds.length > 0 || cd.updates.length > 0 || cd.inserts.length > 0)) {
    // Validate preserved FKs and re-resolve stale/missing accounting_direct_cost_id references
    await attachAccountingFksToJobDeltas_(supabase, ctx.clientId, [], [...cd.inserts, ...cd.updates]);

    if (cd.deleteIds.length > 0) {
      for (let i = 0; i < cd.deleteIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", cd.deleteIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_contractor_entries: ${error.message}`);
      }
    }
    if (cd.updates.length > 0) {
      for (let i = 0; i < cd.updates.length; i += 200) {
        const { error } = await supabase
          .from("pulse_contractor_entries")
          .upsert(cd.updates.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_contractor_entries: ${error.message}`);
      }
    }
    if (cd.inserts.length > 0) {
      for (let i = 0; i < cd.inserts.length; i += 200) {
        const { error } = await supabase
          .from("pulse_contractor_entries")
          .insert(cd.inserts.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_contractor_entries: ${error.message}`);
      }
    }
  }
}

function parseHexToRgbFloat_(hexStr) {
  const clean = String(hexStr || "").trim().replace(/^#/, "");
  if (clean.length !== 6) return null;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (![r, g, b].every(Number.isFinite)) return null;
  return { red: r / 255, green: g / 255, blue: b / 255 };
}

function collectBgColorBridgeRequests_(outgoingsTab, prevBgColors = {}, nextBgColors = {}, sheetGid = null) {
  if (sheetGid == null) return [];
  const reqs = [];
  for (const [key, color] of Object.entries(nextBgColors || {})) {
    if (PROTOTYPE_KEYS.has(key) || !color || prevBgColors?.[key] === color) continue;
    const colon = key.indexOf(":");
    if (colon <= 0) continue;
    const r0 = parseInt(key.slice(0, colon), 10);
    const c0 = parseInt(key.slice(colon + 1), 10);
    const rgb = parseHexToRgbFloat_(color);
    if (!Number.isInteger(r0) || !Number.isInteger(c0) || !rgb) continue;
    reqs.push({
      repeatCell: {
        range: {
          sheetId: sheetGid,
          startRowIndex: r0,
          endRowIndex: r0 + 1,
          startColumnIndex: c0,
          endColumnIndex: c0 + 1,
        },
        cell: { userEnteredFormat: { backgroundColor: rgb } },
        fields: "userEnteredFormat.backgroundColor",
      },
    });
  }
  return reqs;
}

/**
 * Commits all pending Phase 8D mutations in `workspace` directly to normalized
 * Postgres tables + `commitDirectRelationalProjectionToEngine_`, retiring
 * `flushClientNativeTabs` and 2D-to-relational reconcile round-trips on live
 * `ctx.clientMode === "supabase"` workspaces.
 */
export async function commitRelationalAutomatorWorkspace(
  ctx,
  workspace,
  targetTabs = null,
  {
    sheetsApi = null,
    dryRun = false,
    skipRecompute = false,
    skipPostCommitReload = false,
    syncOutgNotes = false,
    notesChangedTabs = null,
    allowClearAllNotesTabs = null,
    commitSource = "",
  } = {}
) {
  if (!workspace || dryRun) {
    return { committedTabs: [], flushedPhases: 0, directSql: Boolean(workspace?._isDirectSqlWorkspace) };
  }

  const allTabObjs = Array.isArray(targetTabs)
    ? targetTabs.filter(Boolean)
    : [workspace.Confirmed, workspace.Pipeline, workspace.Outgoings].filter((t) => t && (t.dirty || (syncOutgNotes && t.name === "Outgoings")));

  if (allTabObjs.length === 0 && !syncOutgNotes) {
    return { committedTabs: [], flushedPhases: 0, directSql: Boolean(workspace?._isDirectSqlWorkspace) };
  }

  if (ctx.clientMode !== "supabase" || !workspace._isDirectSqlWorkspace) {
    const legacyTabs = allTabObjs.filter((t) => Array.isArray(t.mutationPhases) && t.mutationPhases.length > 0);
    if (legacyTabs.length === 0) return { committedTabs: [], flushedPhases: 0, directSql: false };
    const fRes = await flushClientNativeTabs(sheetsApi, ctx, legacyTabs, { dryRun, skipRecompute });
    return { committedTabs: legacyTabs.map((t) => t.name), flushedPhases: fRes.flushedPhases || 0, directSql: false };
  }

  const supabase = getSupabaseAdmin();
  if (!supabase || !isSupabaseConfigured()) {
    throw new Error("Supabase not configured for Phase 8D direct SQL automator commit.");
  }

  const tracking = workspace._relationalTracking || {};
  const structuralRequests = [...(tracking.structuralRequests || [])];
  if (Array.isArray(tracking.structuralRequests)) tracking.structuralRequests.length = 0;

  // Collect any explicit structural phases queued on tabs via non-wrapper mutations
  for (const t of allTabObjs) {
    if (!Array.isArray(t.mutationPhases)) continue;
    for (const p of t.mutationPhases) {
      if (p?.type === "structural" && Array.isArray(p.requests) && p.requests.length > 0) {
        structuralRequests.push(...p.requests);
      }
    }
    t.mutationPhases.length = 0;
  }

  const jobsDeltas = [];
  const affectedTabs = [];
  const notesChangedSet = new Set(Array.isArray(notesChangedTabs) ? notesChangedTabs : notesChangedTabs instanceof Set ? notesChangedTabs : []);
  const allowClearNotesSet = new Set(Array.isArray(allowClearAllNotesTabs) ? allowClearAllNotesTabs : allowClearAllNotesTabs instanceof Set ? allowClearAllNotesTabs : []);

  for (const tabObj of allTabObjs) {
    if (tabObj.name === "Confirmed" || tabObj.name === "Pipeline") {
      if (!tabObj.dirty) continue;
      if (ctx?.phase9CalcMode === "pure_relational") {
        await evaluateJobCostingTabFormulasInMemory(ctx, workspace, tabObj);
      }
      const tr = tracking.jobsByTab?.[tabObj.name];
      const calcsTab = tabObj.name === "Pipeline" ? workspace.PipeCalcs : workspace.ConfCalcs;
      const delta = computeRelationalJobsTabDelta_(ctx, tabObj.name, tabObj, tr, { calcsTab, commitSource });
      if (tabObj.name === "Pipeline") {
        delta._deletedPipelineJobs = tr?.originalJobs || [];
        const origById = new Map((tr?.originalJobs || []).map((oj) => [oj.id, oj]));
        delta._promotedPipelineJobs = (delta.jobUpdates || []).filter((upd) => {
          const prev = origById.get(upd.id);
          const prevCopied = String(prev?.copied_to_confirmed || "").trim().toLowerCase();
          const nextCopied = String(upd.copied_to_confirmed || "").trim().toLowerCase();
          return (nextCopied === "yes" || nextCopied === "y") && prevCopied !== "yes" && prevCopied !== "y";
        });
      }
      const anyJobsMutation =
        delta.seriesUpserts.length > 0 ||
        delta.seriesDeleteIds.length > 0 ||
        delta.jobInserts.length > 0 ||
        delta.jobUpdates.length > 0 ||
        delta.jobDeleteIds.length > 0 ||
        delta.periodUpserts.length > 0 ||
        delta.periodDeleteIds.length > 0 ||
        delta.invInserts.length > 0 ||
        delta.invUpdates.length > 0 ||
        delta.invDeleteIds.length > 0 ||
        delta.expInserts.length > 0 ||
        delta.expUpdates.length > 0 ||
        delta.expDeleteIds.length > 0 ||
        delta.layoutUpserts.length > 0 ||
        delta.layoutDeleteIds.length > 0;
      if (anyJobsMutation) {
        jobsDeltas.push(delta);
        affectedTabs.push(tabObj.name);
      }
      tabObj.dirty = false;
    }
  }

  let outDelta = null;
  const outTab = allTabObjs.find((t) => t.name === "Outgoings") || (syncOutgNotes ? workspace.Outgoings : null);
  if (outTab && (outTab.dirty || syncOutgNotes)) {
    outDelta = computeRelationalOutgoingsTabDelta_(ctx, outTab, tracking.outgoings, { syncNotes: true });
    const anyOutgMut =
      outDelta.itemInserts.length > 0 ||
      outDelta.itemUpdates.length > 0 ||
      outDelta.itemDeleteIds.length > 0 ||
      outDelta.rollupsChanged;
    const cd = outDelta.contractorDelta;
    const anyNotesMut = cd && (cd.inserts.length > 0 || cd.updates.length > 0 || cd.deleteIds.length > 0);

    if (anyOutgMut) affectedTabs.push("Outgoings");
    if (anyNotesMut) {
      affectedTabs.push("OutgNotes");
      notesChangedSet.add("OutgNotes");
      if (!affectedTabs.includes("Outgoings")) affectedTabs.push("Outgoings");
      notesChangedSet.add("Outgoings");
    }
    if (outDelta.bgColorsChanged) {
      let outSheetKey = tracking.sheetGidByTabName?.get("Outgoings");
      if (outSheetKey === null || outSheetKey === undefined || outSheetKey === "") {
        outSheetKey = "__virtual_tab__:Outgoings";
        tracking.sheetGidByTabName?.set?.("Outgoings", outSheetKey);
      }
      const bgReqs = collectBgColorBridgeRequests_(
        outTab,
        tracking.outgoings?.originalBgColors || {},
        outDelta.nextOutgoingsRollups?.bgColors || {},
        outSheetKey
      );
      if (bgReqs.length > 0) structuralRequests.push(...bgReqs);
      notesChangedSet.add("Outgoings");
    }
    outTab.dirty = false;
  }

  if (jobsDeltas.length > 0) {
    await applyRelationalJobsTabDeltasDirectSQL_(supabase, ctx, jobsDeltas);
    if (jobsDeltas.some((d) => d.didJobIdentityOrRowChange)) {
      const { syncPulseNotesJobIdsForClient_ } = await import("./relationalJobsService.js").catch(() => ({}));
      if (typeof syncPulseNotesJobIdsForClient_ === "function") {
        await syncPulseNotesJobIdsForClient_(supabase, ctx.clientId).catch(() => { });
      }
    }
  }

  if (outDelta) {
    await applyRelationalOutgoingsTabDeltaDirectSQL_(supabase, ctx, outDelta, tracking.outgoings?.originalNbRecord);
  }

  const dedupTabs = [...new Set(affectedTabs)];
  if (dedupTabs.length > 0) {
    try {
      const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
      await commitDirectRelationalProjectionToEngine_(ctx, dedupTabs, {
        notesChangedTabs: [...notesChangedSet],
        allowClearAllNotesTabs: [...allowClearNotesSet],
        structuralRequests,
        sheetGidByTabName: tracking.sheetGidByTabName,
        deferBackgroundRecompute: Boolean(skipRecompute),
        skipPrimaryRelationalInputsSync: true,
        skipJobCustomFormulaSync: true,
      });
      invalidateClientNativeCalcCache(ctx.clientName);
    } catch (projErr) {
      if (projErr && typeof projErr === "object") {
        projErr.afterEntityCommit = true;
        projErr.recomputeOnlyError = true;
      }
      throw projErr;
    }
  } else if (
    structuralRequests.length > 0 &&
    ctx.clientMode === "supabase" &&
    !ctx._suppressBridgeOutbound &&
    ctx.sheetBridgeMode &&
    ctx.sheetBridgeMode !== "off"
  ) {
    const metaBySheetId = new Map();
    if (tracking.sheetGidByTabName instanceof Map) {
      for (const [k, v] of tracking.sheetGidByTabName.entries()) {
        if (v && typeof v === "object" && v.tab_name) metaBySheetId.set(k, v);
        else if (typeof k === "string" && (typeof v === "number" || typeof v === "string")) {
          metaBySheetId.set(v, { tab_name: k });
        }
      }
    }
    const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
    await recordBridgeStructuralRequests(ctx.clientName, structuralRequests, metaBySheetId);
  }

  // Refresh tracking baseline in case subsequent steps run against the same workspace instance
  if (!skipPostCommitReload && jobsDeltas.length > 0 && dedupTabs.some((t) => t === "Confirmed" || t === "Pipeline")) {
    const freshJobsBundle = await preloadClientRelationalJobsBundle(ctx, { source: "db" });
    const freshLayoutRes = freshJobsBundle
      ? [
        ...(freshJobsBundle.bridgeLayoutByTab?.Confirmed instanceof Map ? freshJobsBundle.bridgeLayoutByTab.Confirmed.values() : []),
        ...(freshJobsBundle.bridgeLayoutByTab?.Pipeline instanceof Map ? freshJobsBundle.bridgeLayoutByTab.Pipeline.values() : []),
      ]
      : [];
    for (const d of jobsDeltas) {
      tracking.jobsByTab[d.tabName] = buildTrackingEntryFromJobsBundle_(d.tabName, freshJobsBundle, freshLayoutRes);
    }
  }
  if (!skipPostCommitReload && outDelta && outTab) {
    const freshInputs = await preloadClientRelationalInputsBundle(ctx, {
      source: "db",
      includeOutgoings: true,
      includeOutgNotes: true,
      includeNbToFind: true,
    });
    tracking.outgoings = buildTrackingOutgoings_(freshInputs, outTab.valuesGrid, outTab.notesGrid);
  }

  return {
    committedTabs: dedupTabs,
    flushedPhases: dedupTabs.length,
    directSql: true,
    jobsDeltas,
    outDelta,
  };
}

/**
 * Direct-SQL Outgoings persistence for `nativeOutgoingsSyncService.js`
 * (`pushOutgoingsToClientSheetDirect`, `syncExpenseTransactionBreakdownDirect`),
 * eliminating Virtual Sheets Proxy `values.batchUpdate`/`batchClear` round-trips.
 */
export async function applyOutgoingsEditsDirectSQL_(
  ctx,
  { nextValues = [], nextFormulas = [], nextNotes = {} } = {}
) {
  if (!ctx?.clientId) return { committed: false };
  const supabase = getSupabaseAdmin();
  if (!supabase || !isSupabaseConfigured()) {
    throw new Error("Supabase not configured for direct Outgoings SQL write.");
  }

  const inputsBundle = await preloadClientRelationalInputsBundle(ctx, {
    source: "db",
    includeOutgoings: true,
    includeOutgNotes: true,
    includeNbToFind: true,
  });
  const tracking = buildTrackingOutgoings_(inputsBundle, nextValues, nextNotes);
  const fakeTab = { valuesGrid: nextValues, formulasGrid: nextFormulas, notesGrid: nextNotes };
  const outDelta = computeRelationalOutgoingsTabDelta_(ctx, fakeTab, tracking, { syncNotes: false });

  await applyRelationalOutgoingsTabDeltaDirectSQL_(supabase, ctx, outDelta, tracking.originalNbRecord);

  const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
  await commitDirectRelationalProjectionToEngine_(ctx, ["Outgoings"], {
    skipPrimaryRelationalInputsSync: true,
  });
  invalidateClientNativeCalcCache(ctx.clientName);

  return { committed: true, outDelta };
}

/**
 * Direct-SQL `OutgNotes` sync for `pullOutgoingsNotesDirect`, syncing rows `13..111`
 * notes directly into `pulse_contractor_entries` with UUID preservation and calling
 * `commitDirectRelationalProjectionToEngine_(["OutgNotes"])` (zero Virtual Proxy writes).
 */
export async function syncOutgNotesFromOutgoingsDirectSQL_(
  ctx,
  { outgoingsRec = null, dryRun = false, triggerRecompute = true } = {}
) {
  if (!ctx?.clientId) return { success: false, error: `Missing Client ID for "${ctx?.clientName}".` };

  const bundleOut = {};
  const loadedOut = outgoingsRec
    ? { Outgoings: outgoingsRec }
    : await loadNativeClientTabRecordsBatch(ctx, ["Outgoings", "OutgNotes"], { source: "db", valuesOnly: false, includeNotes: true, bundleOut });
  const hasFullInputsBundle =
    Boolean(bundleOut.inputsBundle?._loadedFlags?.includeOutgoings) &&
    Boolean(bundleOut.inputsBundle?._loadedFlags?.includeOutgNotes) &&
    Boolean(bundleOut.inputsBundle?._loadedFlags?.includeNbToFind);
  const inputsBundle = hasFullInputsBundle
    ? bundleOut.inputsBundle
    : await preloadClientRelationalInputsBundle(ctx, {
      source: "db",
      includeOutgoings: true,
      includeOutgNotes: true,
      includeNbToFind: true,
    });

  const outRec = outgoingsRec || loadedOut?.Outgoings;
  if (!outRec?.values_grid?.length) {
    return { success: false, error: "Tab 'Outgoings' not found in source." };
  }

  const nGrid = outRec.notes_grid || {};
  const vGrid = outRec.values_grid || [];
  const headerRow = Array.isArray(vGrid[0]) ? vGrid[0] : [];
  const ymLookups = buildClientHeaderYmLookups({ inputsBundle, rollups: inputsBundle?.rollups || {} });

  const trackingOut = buildTrackingOutgoings_(inputsBundle, vGrid, nGrid);
  const itemByRowNum = trackingOut.originalItemsByRow;

  // Build payloads for ALL 13..111 x MONTHLY_48_COLS cells so deletions + additions are exact
  const allNoteCells = [];
  let nonEmptyCount = 0;
  for (let r0 = 12; r0 <= 110; r0++) {
    const rowNum = r0 + 1;
    const outItemId = itemByRowNum.get(rowNum)?.id || null;
    for (const c0 of MONTHLY_48_COLS) {
      const rawNote = nGrid[`${r0}:${c0}`];
      const safeStr = rawNote ? sanitizeSheetCell_(rawNote) : "";
      if (safeStr) nonEmptyCount++;
      allNoteCells.push({
        rowNum,
        colIdx: c0,
        noteStr: safeStr,
        customFormula: null,
        outgoingItemId: outItemId,
      });
    }
  }

  const supabase = getSupabaseAdmin();
  const accCostFkByExtId = new Map();
  if (supabase) {
    let offset = 0;
    while (true) {
      const { data: accBatch, error: accErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, external_id")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
        .range(offset, offset + 999);
      if (accErr || !Array.isArray(accBatch) || accBatch.length === 0) break;
      for (const r of accBatch) {
        const k = normalizeTextKey_(r.external_id);
        if (k) accCostFkByExtId.set(k, r.id);
      }
      if (accBatch.length < 1000) break;
      offset += 1000;
    }
  }

  const contractorDelta = reconcileContractorEntriesForCellList_(
    ctx,
    allNoteCells,
    headerRow,
    ymLookups,
    trackingOut.originalEntriesByCell,
    itemByRowNum,
    accCostFkByExtId
  );

  if (!dryRun) {
    await applyRelationalOutgoingsTabDeltaDirectSQL_(
      supabase,
      ctx,
      { itemInserts: [], itemUpdates: [], itemDeleteIds: [], rollupsChanged: false, contractorDelta },
      trackingOut.originalNbRecord
    );
    const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
    await commitDirectRelationalProjectionToEngine_(ctx, ["OutgNotes"], {
      notesChangedTabs: ["OutgNotes"],
      deferBackgroundRecompute: !triggerRecompute,
      skipPrimaryRelationalInputsSync: true,
    });
    invalidateClientNativeCalcCache(ctx.clientName);
  }

  return { success: true, notesCount: nonEmptyCount, contractorDelta };
}

/**
 * Direct blueprint cell-range updater replacing direct `sheets.spreadsheets.values.update`
 * calls in `masterSyncEngine.js` (`KeyInfo!AW2:AW201`, `Delivered!D81`).
 */
export async function saveClientBlueprintCellRangeDirect_(
  ctx,
  { tabName, startRow0 = 0, startCol0 = 0, values2D = [], triggerRecompute = false } = {}
) {
  if (!ctx?.clientId || !tabName) return { updated: false };

  const loaded = await loadNativeClientTabRecordsBatch(ctx, [tabName], {
    source: "db",
    valuesOnly: false,
    includeNotes: true,
    skipDerivedHydration: true,
  });
  const rec = loaded?.[tabName] || { values_grid: [], formulas_grid: [], notes_grid: {} };
  const nextVals = clone2D_(rec.values_grid || []);
  const nextForms = clone2D_(rec.formulas_grid?.length ? rec.formulas_grid : nextVals);

  for (let dr = 0; dr < values2D.length; dr++) {
    const rowVals = Array.isArray(values2D[dr]) ? values2D[dr] : [values2D[dr]];
    const r0 = startRow0 + dr;
    while (nextVals.length <= r0) nextVals.push([]);
    while (nextForms.length <= r0) nextForms.push([]);
    for (let dc = 0; dc < rowVals.length; dc++) {
      const c0 = startCol0 + dc;
      while (nextVals[r0].length <= c0) nextVals[r0].push("");
      while (nextForms[r0].length <= c0) nextForms[r0].push("");
      const v = rowVals[dc] ?? "";
      nextVals[r0][c0] = v;
      nextForms[r0][c0] = v;
    }
  }

  await saveNativeClientTabBlueprint(ctx, tabName, nextVals, nextForms, rec.notes_grid || {});

  const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
  await commitDirectRelationalProjectionToEngine_(ctx, [tabName], {
    deferBackgroundRecompute: !triggerRecompute,
    skipPrimaryRelationalInputsSync: true,
  });
  invalidateClientNativeCalcCache(ctx.clientName);

  return { updated: true, tabName };
}

// Re-export helpers for consumers so modules share one single source of truth
export { parseOutgoingsNotePartsLocal_, syncOutgoingsContractorEntriesForCells_, waitUntil };
