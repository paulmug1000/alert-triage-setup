// Split module from services/relationalComparisonEngine.js — verbatim extraction (no logic changes).

import { SYSTEM_VERSION } from "../config/version.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, invalidateSheetContextCache, getLastClientEditTimestamp, trimMasterCalcsGrid_, resolveStage1ReadMode_, resolveStage3AutomatorMode_ } from "./masterEngineService.js";
import { preloadClientRelationalJobsBundle, buildPhase8PlacedJobsList_ } from "./relationalJobsService.js";
import { computeDualFyCalendars, computeFyCalendar, loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } from "./tenantKeyInfoService.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { preloadClientRelationalMasterBundle, buildMasterComparisonSeedGridsFromBundle, buildMasterRowSourceKeyFns, assignSourceRecordKeys_, invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { preloadClientRelationalInputsBundle } from "./relationalInputsService.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import { checkStage4SchemaStatus, isMissingStage4SchemaError } from "./stage4SchemaStatus.js";
import { projectRelationalTabsForBridge } from "./sheetBridge/sheetBridgeProjector.js";
import { gsEq, setCell, clearRect, writeRect, compactGrid2D, compactGridInPlace } from "./utils/sheetPrimitives.js";
import { loadClientClosedMonthsMeta } from "./crmDataSanitizer.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import { DISCREPANCY_CACHE_TTL_MS, PHASE7A_REPLACED_COMP_TABS, VALID_COMPARISON_EXEC_MODES, _discrepancyCache, checkPhase7aDiscrepanciesSchemaStatus, clone2D_, evaluateRelationalCrmDomain, evaluateRelationalDirDomain, evaluateRelationalInvDomain, invalidateClientRelationalDiscrepanciesCache, runSerializedForClient_ } from "./relationalComparisonEngine.js";

if (typeof window !== "undefined") {
  throw new Error("relationalComparisonEngine is server-only.");
}

// ============================================================================
// 2. ON-DEMAND 2D GRID SERIALIZER (ADMIN INSPECTION & PARITY VERIFICATION)
// ============================================================================

export function serializeInvTab_(domainRes, tabName, seedTabs) {
  if (tabName === "InvAppList") {
    const g = clone2D_(seedTabs.InvAppList || []);
    setCell(g, 1, 75, domainRes.controls.sortHeader);
    setCell(g, 1, 77, domainRes.controls.bz2Col1);
    const maxExisting = Math.max(g.length - 1, 3);
    clearRect(g, 3, maxExisting, 0, 23);
    clearRect(g, 3, maxExisting, 72, 84);
    if (!domainRes.controls.isOff) {
      writeRect(g, 3, 0, domainRes.invAppLeftRows, 20);
      writeRect(g, 3, 72, domainRes.invAppSortedRows, 13);
      compactGridInPlace(g);
    }
    return g;
  }
  if (tabName === "InvDashList") {
    const g = clone2D_(seedTabs.InvDashList || []);
    setCell(g, 0, 79, domainRes.controls.sortHeader);
    setCell(g, 0, 81, domainRes.controls.cd1Col1);
    const maxExisting = Math.max(g.length - 1, 2);
    clearRect(g, 2, maxExisting, 0, 90);
    if (!domainRes.controls.isOff) {
      writeRect(g, 2, 0, domainRes.invDashSlot1, 14);
      writeRect(g, 2, 15, domainRes.invDashSlot2, 14);
      writeRect(g, 2, 30, domainRes.invDashSlot3, 14);
      writeRect(g, 2, 76, domainRes.invDashSorted, 14);
      compactGridInPlace(g);
    }
    return g;
  }
  const g = clone2D_(seedTabs.InvComp || []);
  setCell(g, 1, 3, domainRes.controls.d2EffectiveStart);
  const maxR = Math.max(g.length - 1, 5);
  clearRect(g, 5, maxR, 0, 24);
  clearRect(g, 5, maxR, 29, 31);
  clearRect(g, 5, maxR, 45, 70);
  clearRect(g, 5, maxR, 74, 76);
  if (domainRes.controls.isOff) {
    setCell(g, 1, 2, 0);
    return g;
  }
  writeRect(g, 5, 0, domainRes.leftBaseRows, 11);
  writeRect(g, 5, 45, domainRes.rightBaseRows, 11);
  setCell(g, 1, 2, domainRes.meta.app_snapshot.staleUnsentCount);
  for (let i = 0; i < domainRes.leftEvalRows.length; i++) {
    const r0 = 5 + i;
    writeRect(g, r0, 12, [domainRes.leftEvalRows[i].compareCells], 13);
    writeRect(g, r0, 29, [domainRes.leftEvalRows[i].summaryCells], 3);
  }
  for (let i = 0; i < domainRes.rightEvalRows.length; i++) {
    const r0 = 5 + i;
    writeRect(g, r0, 59, [domainRes.rightEvalRows[i].compareCells], 12);
    writeRect(g, r0, 74, [domainRes.rightEvalRows[i].summaryCells], 3);
  }
  const activeInvRows = Math.max(5, 5 + domainRes.leftBaseRows.length, 5 + domainRes.rightBaseRows.length);
  if (g.length > activeInvRows) g.length = activeInvRows;
  compactGridInPlace(g);
  return g;
}

export function serializeDirTab_(domainRes, tabName, seedTabs) {
  if (tabName === "JnlAppList") {
    const g = clone2D_(seedTabs.JnlAppList || []);
    const maxR = Math.max(g.length - 1, 3);
    clearRect(g, 3, maxR, 0, 14);
    clearRect(g, 3, maxR, 27, 41);
    clearRect(g, 3, maxR, 78, 92);
    if (!domainRes.controls.isOff) {
      writeRect(g, 3, 27, domainRes.jnlAbRows, 15);
      writeRect(g, 3, 0, domainRes.jnlAoRows, 15);
      writeRect(g, 3, 78, domainRes.jnlSortedRows, 15);
      compactGridInPlace(g);
    }
    return g;
  }
  if (tabName === "DirDashList") {
    const g = clone2D_(seedTabs.DirDashList || []);
    const ds = domainRes.dirDashState;
    setCell(g, 0, 210, domainRes.controls.hc1Col1);
    const maxR = Math.max(g.length - 1, 2);
    clearRect(g, 2, maxR, 0, 220);
    writeRect(g, 2, 0, ds.slot1.map((o) => o.cells), 14);
    writeRect(g, 2, 24, ds.slot2.map((o) => o.cells), 14);
    writeRect(g, 2, 48, ds.slot3.map((o) => o.cells), 14);
    writeRect(g, 2, 85, ds.ogRows, 8);
    writeRect(g, 2, 100, ds.cwRows, 6);
    writeRect(g, 2, 108, ds.deRows, 6);
    writeRect(g, 2, 116, ds.dmRows.map((o) => o.cells), 14);
    writeRect(g, 2, 132, ds.ecRows.map((o) => o.cells), 14);
    writeRect(g, 2, 149, ds.etObjs.map((o) => o.cells), 14);
    writeRect(g, 2, 204, ds.gwObjs.map((o) => o.cells), 14);
    compactGridInPlace(g);
    return g;
  }
  const g = clone2D_(seedTabs.DirComp || []);
  const maxR = Math.max(g.length - 1, 5);
  clearRect(g, 5, maxR, 0, 13);
  clearRect(g, 5, maxR, 23, 33);
  clearRect(g, 5, maxR, 40, 47);
  clearRect(g, 5, maxR, 110, 120);
  clearRect(g, 5, maxR, 145, 154);
  clearRect(g, 5, maxR, 165, 172);
  if (domainRes.controls.isOff) {
    setCell(g, 1, 3, domainRes.controls.d2EffectiveOff);
    setCell(g, 1, 1, 0);
    setCell(g, 1, 2, 0);
    return g;
  }
  setCell(g, 1, 3, domainRes.controls.d2Effective);
  writeRect(g, 5, 0, domainRes.leftBaseRows, 14);
  writeRect(g, 5, 110, domainRes.rightBaseRows, 11);
  setCell(g, 1, 1, domainRes.meta.app_snapshot.unreconGapCount);
  setCell(g, 1, 2, domainRes.meta.app_snapshot.manualEntryCount);
  for (let i = 0; i < domainRes.leftEvalRows.length; i++) {
    const r0 = 5 + i;
    writeRect(g, r0, 23, [domainRes.leftEvalRows[i].compareCells], 11);
    writeRect(g, r0, 40, [domainRes.leftEvalRows[i].flagCells], 8);
  }
  for (let i = 0; i < domainRes.rightEvalRows.length; i++) {
    const r0 = 5 + i;
    writeRect(g, r0, 145, [domainRes.rightEvalRows[i].compareCells], 10);
    writeRect(g, r0, 165, [domainRes.rightEvalRows[i].flagCells], 8);
  }
  const activeDirRows = Math.max(5, 5 + domainRes.leftBaseRows.length, 5 + domainRes.rightBaseRows.length);
  if (g.length > activeDirRows) g.length = activeDirRows;
  compactGridInPlace(g);
  return g;
}

export function serializeCrmTab_(domainRes, tabName, seedTabs) {
  if (tabName === "CRMList") {
    const g = clone2D_(seedTabs.CRMList || []);
    const st = domainRes.crmListState;
    const maxR = Math.max(g.length - 1, 3);
    clearRect(g, 3, maxR, 0, 14);
    clearRect(g, 3, maxR, 27, 41);
    clearRect(g, 3, maxR, 78, 92);
    clearRect(g, 3, maxR, 103, 117);
    clearRect(g, 3, maxR, 124, 138);
    if (!domainRes.controls.isOff) {
      writeRect(g, 3, 27, st.abRows, 15);
      writeRect(g, 3, 0, st.aoRows, 15);
      writeRect(g, 3, 78, st.caRows, 15);
      writeRect(g, 3, 103, st.czRows, 15);
      setCell(g, 1, 128, domainRes.controls.dy2PipeDef);
      setCell(g, 1, 130, domainRes.controls.ea2StatExcl);
      writeRect(g, 3, 124, st.duRows, 15);
      compactGridInPlace(g);
    }
    return g;
  }
  const g = clone2D_(seedTabs.CRMComp || []);
  setCell(g, 1, 1, domainRes.controls.b2Mode);
  setCell(g, 1, 2, domainRes.controls.c2Start);
  setCell(g, 1, 11, domainRes.controls.l2Count);
  while (g.length <= 4) g.push([]);
  g[3] = [...domainRes.controls.crmCompHeaderRow4];
  g[4] = [...domainRes.controls.crmCompHeaderRow5];

  const maxR = Math.max(g.length - 1, 5);
  clearRect(g, 5, maxR, 0, 57);
  clearRect(g, 5, maxR, 61, 101);
  clearRect(g, 5, maxR, 116, 167);
  clearRect(g, 5, maxR, 170, 210);
  if (domainRes.controls.isOff) return g;

  writeRect(g, 5, 0, domainRes.aRows, 13);
  writeRect(g, 5, 23, domainRes.xRows, 15);
  writeRect(g, 5, 116, domainRes.dmRows, 13);
  writeRect(g, 5, 135, domainRes.efRows, 13);

  for (let i = 0; i < domainRes.leftEvalRows.length; i++) {
    const r0 = 5 + i;
    const rowEval = domainRes.leftEvalRows[i];
    writeRect(g, r0, 40, [rowEval.aoRow], 10);
    writeRect(g, r0, 50, [rowEval.flagCells], 8);
    if (rowEval.actionLeft) {
      writeRect(g, r0, 61, [rowEval.actionLeft], 5);
    }
    if (rowEval.actionJC) {
      if (rowEval.actionJC.BO !== undefined) setCell(g, r0, 66, rowEval.actionJC.BO);
      if (rowEval.actionJC.BP !== undefined) setCell(g, r0, 67, rowEval.actionJC.BP);
      if (rowEval.actionJC.BR !== undefined) setCell(g, r0, 69, rowEval.actionJC.BR);
      if (rowEval.actionJC.BZ !== undefined) setCell(g, r0, 77, rowEval.actionJC.BZ);
    }
    if (rowEval.actionRight) {
      writeRect(g, r0, 93, [rowEval.actionRight], 9);
    } else if (rowEval.cxDeleteOnly) {
      setCell(g, r0, 101, "DELETE");
    }
  }

  for (let i = 0; i < domainRes.rightEvalRows.length; i++) {
    const r0 = 5 + i;
    const rowEval = domainRes.rightEvalRows[i];
    writeRect(g, r0, 150, [rowEval.euRow], 10);
    writeRect(g, r0, 160, [rowEval.flagCells], 8);
    if (rowEval.actionFO) {
      writeRect(g, r0, 170, [rowEval.actionFO], 5);
    }
    if (rowEval.actionJC) {
      if (rowEval.actionJC.FT !== undefined) setCell(g, r0, 175, rowEval.actionJC.FT);
      if (rowEval.actionJC.FU !== undefined) setCell(g, r0, 176, rowEval.actionJC.FU);
      if (rowEval.actionJC.FW !== undefined) setCell(g, r0, 178, rowEval.actionJC.FW);
      if (rowEval.actionJC.GE !== undefined) setCell(g, r0, 186, rowEval.actionJC.GE);
    }
    if (rowEval.actionGU) {
      writeRect(g, r0, 202, [rowEval.actionGU], 7);
    }
    if (rowEval.hasHB) setCell(g, r0, 209, rowEval.actionHB);
    if (rowEval.hasHC) setCell(g, r0, 210, rowEval.actionHC);
  }

  const activeCrmRows = Math.max(
    5,
    5 + domainRes.aRows.length,
    5 + domainRes.xRows.length,
    5 + domainRes.dmRows.length,
    5 + domainRes.efRows.length
  );
  if (g.length > activeCrmRows) g.length = activeCrmRows;
  compactGridInPlace(g);
  return g;
}

async function loadDomainContextData_(ctx, domainsSet, source = "db") {
  const needInv = domainsSet.has("inv");
  const needDir = domainsSet.has("dir");
  const needCrm = domainsSet.has("crm");
  const needJobs = needInv || needDir || needCrm;
  const useDirectEntity =
    resolveStage1ReadMode_(ctx) === "pure_entity" ||
    resolveStage3AutomatorMode_(ctx) === "pure_entity";

  const masterTables = [];
  if (needInv) masterTables.push("invoices");
  if (needDir) masterTables.push("directCosts");
  if (needCrm) masterTables.push("crmDeals");

  const supabase = getSupabaseAdmin();

  if (useDirectEntity && needJobs) {
    const [masterBundle, jobsBundle, inputsBundle, tki, crmOverridesByCode] = await Promise.all([
      preloadClientRelationalMasterBundle(ctx, { source, tables: masterTables }),
      preloadClientRelationalJobsBundle(ctx, {
        includeConfirmed: true,
        includePipeline: needCrm,
        source,
      }),
      needDir
        ? preloadClientRelationalInputsBundle(ctx, {
          source,
          includeSalaries: false,
          includeOutgoings: true,
          includeOutgNotes: true,
          includeNbToFind: true,
          includeBudget: false,
          includeCash: false,
        })
        : Promise.resolve(null),
      loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null),
      needCrm && ctx.clientId
        ? import("./crmOverridesService.js")
            .then(({ loadClientCrmOverrides }) => loadClientCrmOverrides(ctx.clientId, { supabase }))
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
    let keyInfoGrid = [];
    let dataChgAlertGrid = [];
    if (tki) {
      const patched = patchMasterGridsFromTenantKeyInfo(tki, {});
      if (Array.isArray(patched.masterKeyInfoGrid)) keyInfoGrid = patched.masterKeyInfoGrid;
      if (needCrm && Array.isArray(patched.dataChgAlertGrid)) dataChgAlertGrid = patched.dataChgAlertGrid;
    }
    if (tki && masterBundle) {
      masterBundle.tenantKeyInfo = tki;
    }

    const paymentTranchesBundle =
      (needInv || needDir) && ctx.clientId
        ? await loadClientPaymentTranchesBundle(supabase, ctx.clientId, { tki }).catch(() => ({ tranches: [] }))
        : { tranches: [] };

    const dualCal = tki ? computeDualFyCalendars(tki) : null;
    const fyCalendar =
      dualCal?.bridgeFyCalendar ||
      (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null);
    const entityInputs = {
      preferEntityInputs: true,
      confirmedJobs: jobsBundle?.jobsByTab?.Confirmed || [],
      pipelineJobs: jobsBundle?.jobsByTab?.Pipeline || [],
      invoicesByJobId: jobsBundle?.invoicesByJobId || new Map(),
      expensesByJobId: jobsBundle?.expensesByJobId || new Map(),
      retainerPeriodsByJobId: jobsBundle?.retainerPeriodsByJobId || new Map(),
      seriesById: jobsBundle?.relLookup?.seriesById || new Map(),
      bridgeLayoutByTab: jobsBundle?.bridgeLayoutByTab || {},
      outgoingItems: inputsBundle?.outgoingItems || [],
      contractorEntries: inputsBundle?.contractorEntries || [],
      outgoingsRollups: inputsBundle?.rollups?._outgoingsRollups || null,
      paymentTranches: paymentTranchesBundle?.tranches || jobsBundle?.paymentTranches || [],
      directCostOverheadAllocations: inputsBundle?.directCostOverheadAllocations || [],
      tenantKeyInfo: tki || {},
      fyCalendar,
      pulseFyCalendar: dualCal?.pulseFyCalendar || null,
    };
    const closedMonthsMeta = needCrm
      ? await loadClientClosedMonthsMeta(ctx, { keyInfoGrid }).catch(() => null)
      : null;

    return {
      masterBundle,
      clientCalcsMap: {},
      inputsBundle,
      seedTabs,
      keyInfoGrid,
      dataChgAlertGrid,
      confCalcsGrid: [],
      pipeCalcsGrid: [],
      outgoingsGrid: [],
      outgNotesGrid: [],
      confirmedJobsByRow: new Map(),
      jobsByRow: new Map(),
      closedMonthsMeta,
      entityInputs,
      crmOverridesByCode,
    };
  }

  const clientCalcTabs = [];
  if (needInv || needDir || needCrm) clientCalcTabs.push("ConfCalcs");
  if (needCrm) clientCalcTabs.push("PipeCalcs");

  const [masterBundle, clientCalcsMap, inputsBundle, jobRowsRes, layoutJobRowsRes] = await Promise.all([
    preloadClientRelationalMasterBundle(ctx, { source, tables: masterTables }),
    projectRelationalTabsForBridge(ctx, clientCalcTabs),
    needDir
      ? preloadClientRelationalInputsBundle(ctx, {
        includeSalaries: false,
        includeOutgoings: true,
        includeOutgNotes: true,
        includeNbToFind: false,
        includeBudget: false,
        includeCash: false,
      })
      : Promise.resolve(null),
    needJobs
      ? (async () => {
        const rows = [];
        const PAGE_SIZE = 1000;
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("pulse_jobs")
            .select("id, tab_type, sheet_row_num, sheet_child_row_count")
            .eq("client_id", ctx.clientId)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) throw new Error(`pulse_jobs paginated load failed: ${error.message}`);
          if (Array.isArray(data) && data.length > 0) rows.push(...data);
          if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
        }
        return { data: rows };
      })()
      : Promise.resolve({ data: [] }),
    needJobs
      ? (async () => {
        const rows = [];
        const PAGE_SIZE = 1000;
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .select("tab_name, entity_id, sheet_row_num")
            .eq("client_id", ctx.clientId)
            .eq("entity_type", "job")
            .in("tab_name", ["Confirmed", "Pipeline"])
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) return { data: [] };
          if (Array.isArray(data) && data.length > 0) rows.push(...data);
          if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
        }
        return { data: rows };
      })().catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] }),
  ]);

  const layoutRowByJobId = new Map();
  for (const lm of layoutJobRowsRes?.data || []) {
    if (lm?.entity_id && Number.isInteger(Number(lm.sheet_row_num)) && Number(lm.sheet_row_num) >= 2) {
      layoutRowByJobId.set(lm.entity_id, Number(lm.sheet_row_num));
    }
  }
  const confirmedJobsByRow = new Map();
  const jobsByRow = new Map();
  const unpinnedJobs = [];
  for (const jr of jobRowsRes?.data || []) {
    const rawR = jr.sheet_row_num !== null && jr.sheet_row_num !== undefined ? Number(jr.sheet_row_num) : null;
    const effR = (rawR !== null && Number.isInteger(rawR) && rawR >= 2) ? rawR : (layoutRowByJobId.get(jr.id) ?? null);
    if (effR === null) {
      unpinnedJobs.push(jr);
      continue;
    }
    const tabLower = String(jr.tab_type || "").toLowerCase();
    const childSpan = Math.max(0, Number(jr.sheet_child_row_count) || 0);
    for (let off = 0; off <= childSpan; off++) {
      const rTarget = effR + off;
      const key = `${tabLower}:${rTarget}`;
      if (off === 0 || !jobsByRow.has(key)) jobsByRow.set(key, jr);
      if (tabLower === "confirmed" && (off === 0 || !confirmedJobsByRow.has(rTarget))) {
        confirmedJobsByRow.set(rTarget, jr);
      }
    }
  }
  if (needJobs && unpinnedJobs.length > 0) {
    const {
      preloadClientRelationalJobsBundle,
      buildPhase8PlacedJobsList_,
    } = await import("./relationalJobsService.js");
    const jobsBundle = await preloadClientRelationalJobsBundle(ctx, {
      includeConfirmed: true,
      includePipeline: needCrm,
    }).catch(() => null);
    if (jobsBundle) {
      const placeTab_ = (tabName, tabLower) => {
        const list = jobsBundle.jobsByTab?.[tabName] || [];
        if (list.length === 0) return;
        const placed = buildPhase8PlacedJobsList_({
          jobs: list,
          invoicesByJobId: jobsBundle.invoicesByJobId,
          expensesByJobId: jobsBundle.expensesByJobId,
          retainerPeriodsByJobId: jobsBundle.retainerPeriodsByJobId,
          seriesById: jobsBundle.relLookup?.seriesById || null,
          bridgeLayoutByEntityKey: jobsBundle.bridgeLayoutByTab?.[tabName] || null,
        });
        for (const p of placed) {
          if (!p?.job?.id || !Number.isInteger(p.baseRow) || p.baseRow < 2) continue;
          const spanEnd = p.baseRow + Math.max(0, Number(p.maxChild) || 0);
          for (let rNum = p.baseRow; rNum <= spanEnd; rNum++) {
            const key = `${tabLower}:${rNum}`;
            if (!jobsByRow.has(key)) jobsByRow.set(key, p.job);
            if (tabLower === "confirmed" && !confirmedJobsByRow.has(rNum)) {
              confirmedJobsByRow.set(rNum, p.job);
            }
          }
        }
      };
      placeTab_("Confirmed", "confirmed");
      if (needCrm) placeTab_("Pipeline", "pipeline");
    } else {
      let nextUnpinnedVirtualRow = -1;
      for (const jr of unpinnedJobs) {
        const effR = nextUnpinnedVirtualRow--;
        const tabLower = String(jr.tab_type || "").toLowerCase();
        jobsByRow.set(`${tabLower}:${effR}`, jr);
        if (tabLower === "confirmed") confirmedJobsByRow.set(effR, jr);
      }
    }
  }

  const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  let keyInfoGrid = [];
  let dataChgAlertGrid = [];
  let tki = null;
  if (ctx.clientId) {
    const { loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } = await import("./tenantKeyInfoService.js");
    tki = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
    if (tki) {
      const patched = patchMasterGridsFromTenantKeyInfo(tki, {});
      if (Array.isArray(patched.masterKeyInfoGrid)) keyInfoGrid = patched.masterKeyInfoGrid;
      if (needCrm && Array.isArray(patched.dataChgAlertGrid)) dataChgAlertGrid = patched.dataChgAlertGrid;
    }
    if (tki && masterBundle) {
      masterBundle.tenantKeyInfo = tki;
    }
  }

  const confCalcsGrid = clientCalcsMap.ConfCalcs
    ? trimMasterCalcsGrid_((clientCalcsMap.ConfCalcs.values_grid || []).slice(0, 5001).map((r) => (r || []).slice(0, 267)))
    : [];
  const pipeCalcsGrid = clientCalcsMap.PipeCalcs
    ? trimMasterCalcsGrid_((clientCalcsMap.PipeCalcs.values_grid || []).slice(0, 1000).map((r) => (r || []).slice(0, 267)))
    : [];

  const isCollapsedCalcsGrid_ = (grid, tabLabel, hasJobs) => {
    if (!hasJobs) return false;
    if (!Array.isArray(grid) || grid.length === 0) return `${tabLabel} grid is empty while jobs exist`;
    const a1 = String(grid[0]?.[0] ?? "").trim();
    if (/^#(REF!|ERROR!|NAME\?|VALUE!)/i.test(a1)) return `${tabLabel}!A1 has error token ("${a1.slice(0, 40)}")`;
    if (!(grid[0] || []).some((cell) => String(cell ?? "").trim() !== "")) return `${tabLabel} row-0 headers are empty`;
    return false;
  };
  const hasConfJobs = confirmedJobsByRow.size > 0;
  const hasPipeJobs = [...jobsByRow.keys()].some((k) => k.startsWith("pipeline:"));
  const confCollapseErr = (needInv || needDir || needCrm) ? isCollapsedCalcsGrid_(confCalcsGrid, "ConfCalcs", hasConfJobs) : false;
  const pipeCollapseErr = needCrm ? isCollapsedCalcsGrid_(pipeCalcsGrid, "PipeCalcs", hasPipeJobs) : false;
  if (confCollapseErr || pipeCollapseErr) {
    throw new Error(`Collapsed/unhydrated ${confCollapseErr || pipeCollapseErr} — aborting discrepancy evaluation to prevent false missing flags.`);
  }

  const outgoingsGrid = [];
  const outgNotesGrid = [];
  const closedMonthsMeta = needCrm
    ? await loadClientClosedMonthsMeta(ctx, { keyInfoGrid }).catch(() => null)
    : null;
  if (tki && masterBundle) {
    masterBundle.tenantKeyInfo = tki;
  }

  let crmOverridesByCode = null;
  if (needCrm && ctx.clientId) {
    try {
      const { loadClientCrmOverrides } = await import("./crmOverridesService.js");
      crmOverridesByCode = await loadClientCrmOverrides(ctx.clientId, { supabase });
    } catch {
      crmOverridesByCode = null;
    }
  }

  return {
    masterBundle,
    clientCalcsMap,
    inputsBundle,
    seedTabs,
    keyInfoGrid,
    dataChgAlertGrid,
    confCalcsGrid,
    pipeCalcsGrid,
    outgoingsGrid,
    outgNotesGrid,
    confirmedJobsByRow,
    jobsByRow,
    closedMonthsMeta,
    crmOverridesByCode,
  };
}

/**
 * Synthesizes a batch of Phase 7A tabs dynamically as 2D `values_grid`s,
 * loading shared domain context data from Supabase at most once per call.
 */
export async function serializeRelationalComparisonsBatch(
  ctxOrClientName,
  tabNames = [],
  { requestedCrmMode = null, source = "db" } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) throw new Error("Valid client context is required.");

  const list = Array.isArray(tabNames) ? [...new Set(tabNames.filter(Boolean))] : [];
  if (list.length === 0) return {};

  const domainsSet = new Set();
  for (const tabName of list) {
    if (!PHASE7A_REPLACED_COMP_TABS.includes(tabName)) {
      throw new Error(`Tab "${tabName}" is not managed by Phase 7A relational comparison engine.`);
    }
    if (tabName.startsWith("Inv")) domainsSet.add("inv");
    else if (tabName.startsWith("Jnl") || tabName.startsWith("Dir")) domainsSet.add("dir");
    else domainsSet.add("crm");
  }

  const loaded = await loadDomainContextData_(ctx, domainsSet, source);

  const invRes = domainsSet.has("inv")
    ? evaluateRelationalInvDomain({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      masterBundle: loaded.masterBundle,
      confCalcsGrid: loaded.confCalcsGrid,
      keyInfoGrid: loaded.keyInfoGrid,
      invAppListSeed: loaded.seedTabs.InvAppList || [],
      invDashListSeed: loaded.seedTabs.InvDashList || [],
      invCompSeed: loaded.seedTabs.InvComp || [],
      confirmedJobsByRow: loaded.confirmedJobsByRow,
      entityInputs: loaded.entityInputs || null,
    })
    : null;

  const dirRes = domainsSet.has("dir")
    ? evaluateRelationalDirDomain({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      masterBundle: loaded.masterBundle,
      confCalcsGrid: loaded.confCalcsGrid,
      outgoingsGrid: loaded.outgoingsGrid,
      outgNotesGrid: loaded.outgNotesGrid,
      keyInfoGrid: loaded.keyInfoGrid,
      jnlAppListSeed: loaded.seedTabs.JnlAppList || [],
      dirDashListSeed: loaded.seedTabs.DirDashList || [],
      dirCompSeed: loaded.seedTabs.DirComp || [],
      confirmedJobsByRow: loaded.confirmedJobsByRow,
      entityInputs: loaded.entityInputs || null,
    })
    : null;

  const crmRes = domainsSet.has("crm")
    ? evaluateRelationalCrmDomain({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      masterBundle: loaded.masterBundle,
      confCalcsGrid: loaded.confCalcsGrid,
      pipeCalcsGrid: loaded.pipeCalcsGrid,
      dataChgAlertGrid: loaded.dataChgAlertGrid,
      keyInfoGrid: loaded.keyInfoGrid,
      crmListSeed: loaded.seedTabs.CRMList || [],
      crmCompSeed: loaded.seedTabs.CRMComp || [],
      crmMode: requestedCrmMode,
      jobsByRow: loaded.jobsByRow,
      closedMonthsMeta: loaded.closedMonthsMeta,
      entityInputs: loaded.entityInputs || null,
      crmOverridesByCode: loaded.crmOverridesByCode || null,
    })
    : null;

  const out = {};
  for (const tabName of list) {
    let grid = [];
    if (tabName.startsWith("Inv")) {
      grid = serializeInvTab_(invRes, tabName, loaded.seedTabs);
    } else if (tabName.startsWith("Jnl") || tabName.startsWith("Dir")) {
      grid = serializeDirTab_(dirRes, tabName, loaded.seedTabs);
    } else {
      grid = serializeCrmTab_(crmRes, tabName, loaded.seedTabs);
    }
    out[tabName] = compactGrid2D(grid);
  }
  return out;
}

export async function evaluateRelationalDomainPayload(
  ctxOrClientName,
  domain,
  { requestedCrmMode = null, source = "db" } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const cleanDomain = String(domain || "").trim().toLowerCase();
  if (!["inv", "dir", "crm"].includes(cleanDomain)) {
    throw new Error(`Unsupported relational comparison domain "${domain}".`);
  }

  const domainsSet = new Set([cleanDomain]);
  const loaded = await loadDomainContextData_(ctx, domainsSet, source);

  let domainRes = null;
  if (cleanDomain === "inv") {
    domainRes = evaluateRelationalInvDomain({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      masterBundle: loaded.masterBundle,
      confCalcsGrid: loaded.confCalcsGrid,
      keyInfoGrid: loaded.keyInfoGrid,
      invAppListSeed: loaded.seedTabs.InvAppList || [],
      invDashListSeed: loaded.seedTabs.InvDashList || [],
      invCompSeed: loaded.seedTabs.InvComp || [],
      confirmedJobsByRow: loaded.confirmedJobsByRow,
      entityInputs: loaded.entityInputs || null,
    });
  } else if (cleanDomain === "dir") {
    domainRes = evaluateRelationalDirDomain({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      masterBundle: loaded.masterBundle,
      confCalcsGrid: loaded.confCalcsGrid,
      outgoingsGrid: loaded.outgoingsGrid,
      outgNotesGrid: loaded.outgNotesGrid,
      keyInfoGrid: loaded.keyInfoGrid,
      jnlAppListSeed: loaded.seedTabs.JnlAppList || [],
      dirDashListSeed: loaded.seedTabs.DirDashList || [],
      dirCompSeed: loaded.seedTabs.DirComp || [],
      confirmedJobsByRow: loaded.confirmedJobsByRow,
      entityInputs: loaded.entityInputs || null,
    });
  } else {
    domainRes = evaluateRelationalCrmDomain({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      masterBundle: loaded.masterBundle,
      confCalcsGrid: loaded.confCalcsGrid,
      pipeCalcsGrid: loaded.pipeCalcsGrid,
      dataChgAlertGrid: loaded.dataChgAlertGrid,
      keyInfoGrid: loaded.keyInfoGrid,
      crmListSeed: loaded.seedTabs.CRMList || [],
      crmCompSeed: loaded.seedTabs.CRMComp || [],
      crmMode: requestedCrmMode,
      jobsByRow: loaded.jobsByRow,
      closedMonthsMeta: loaded.closedMonthsMeta,
      entityInputs: loaded.entityInputs || null,
      crmOverridesByCode: loaded.crmOverridesByCode || null,
    });
  }
  return { ctx, loaded, domainRes };
}

/**
 * Synthesizes any Phase 7A tab dynamically as a 2D `values_grid` without reading
 * or storing helper/comparison JSONB blobs in `pulse_master_comparisons`.
 */
export async function serializeRelationalComparisonToGrid(
  ctxOrClientName,
  tabName,
  { requestedCrmMode = null, source = "db" } = {}
) {
  const batch = await serializeRelationalComparisonsBatch(ctxOrClientName, [tabName], {
    requestedCrmMode,
    source,
  });
  return batch[tabName] || [];
}

// ============================================================================
// 3. PERSISTENCE, FAST QUERIES, PARITY VERIFIER & CUTOVER CONTROLS
// ============================================================================

function deriveDiscrepancyEntityType_(r = {}) {
  if (r.entity_type) return String(r.entity_type);
  if (r.side === "meta") return "meta";
  if (r.job_invoice_id) return "job_invoice";
  if (r.job_expense_id) return "job_expense";
  if (r.outgoing_item_id) return "outgoing_item";
  if (r.contractor_entry_id) return "contractor_entry";
  if (r.retainer_period_id) return "retainer_period";
  if (r.job_id) return "job";
  if (r.crm_deal_id) return "crm_deal";
  if (r.accounting_id) {
    if (r.domain === "inv") return "accounting_invoice";
    if (r.domain === "dir") return "accounting_direct_cost";
    return "accounting_record";
  }
  return null;
}

function deriveDiscrepancyPeriodYm_(r = {}) {
  if (r.period_ym) return String(r.period_ym);
  if (r.side === "meta") return null;
  const pSnap = r.pulse_snapshot && typeof r.pulse_snapshot === "object" ? r.pulse_snapshot : {};
  const aSnap = r.app_snapshot && typeof r.app_snapshot === "object" ? r.app_snapshot : {};
  const candidates = [
    pSnap.periodYm,
    pSnap.sentDate,
    pSnap.recDate,
    pSnap.startDate,
    pSnap.paidDate,
    aSnap.sentDate,
    aSnap.recDate,
    aSnap.startDate,
    aSnap.paidDate,
  ];
  for (const cand of candidates) {
    if (cand === null || cand === undefined || cand === "") continue;
    const str = String(cand).trim();
    const isoM = str.match(/^(\d{4}-\d{2})(?:-\d{2})?/);
    if (isoM) return isoM[1];
    const ser = parseDateToExcelSerial(cand);
    if (Number.isFinite(ser) && ser > 20000) {
      const dt = new Date(Math.round((ser - 25569) * 86400000));
      if (!Number.isNaN(dt.getTime())) {
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  return null;
}

function normalizeDiscrepancyRowForInsert_(r = {}, defaultComputedAt = new Date().toISOString(), { includeEntityCols = true } = {}) {
  const row = {
    client_id: r.client_id ?? null,
    client_name: String(r.client_name ?? ""),
    domain: String(r.domain ?? ""),
    crm_mode: String(r.crm_mode ?? ""),
    side: String(r.side ?? "meta"),
    row_index: Number(r.row_index ?? 0),
    entity_key: String(r.entity_key ?? ""),
    job_id: r.job_id ?? null,
    job_invoice_id: r.job_invoice_id ?? null,
    job_expense_id: r.job_expense_id ?? null,
    outgoing_item_id: r.outgoing_item_id ?? null,
    contractor_entry_id: r.contractor_entry_id ?? null,
    retainer_period_id: r.retainer_period_id ?? null,
    accounting_id: r.accounting_id ?? null,
    crm_deal_id: r.crm_deal_id ?? null,
    is_flagged: Boolean(r.is_flagged),
    discrepancy_flags: r.discrepancy_flags && typeof r.discrepancy_flags === "object" ? r.discrepancy_flags : {},
    app_snapshot: r.app_snapshot && typeof r.app_snapshot === "object" ? r.app_snapshot : {},
    pulse_snapshot: r.pulse_snapshot && typeof r.pulse_snapshot === "object" ? r.pulse_snapshot : {},
    action_payload: r.action_payload && typeof r.action_payload === "object" ? r.action_payload : {},
    ignored: Boolean(r.ignored),
    computed_at: r.computed_at || defaultComputedAt,
  };
  if (includeEntityCols) {
    row.entity_type = deriveDiscrepancyEntityType_(r);
    row.period_ym = deriveDiscrepancyPeriodYm_(r);
  }
  return row;
}

function buildDiscrepancyDomainWriteRows_(domainResult, computedAt) {
  const flaggedRows = Array.isArray(domainResult?.flaggedRows) ? domainResult.flaggedRows : [];
  const baseMeta = domainResult?.meta && typeof domainResult.meta === "object" ? domainResult.meta : {};
  const metaWithCount = {
    ...baseMeta,
    app_snapshot: {
      ...(baseMeta.app_snapshot && typeof baseMeta.app_snapshot === "object" ? baseMeta.app_snapshot : {}),
      persistedFlaggedCount: flaggedRows.length,
      systemVersion: SYSTEM_VERSION,
    },
  };
  // Write meta LAST so an interrupted chunk leaves meta missing and triggers automatic self-heal.
  return [...flaggedRows, metaWithCount].map((r) => ({ ...r, computed_at: computedAt }));
}

let _atomicDiscrepancyRpcState = { available: null, checkedAt: 0 };
const ATOMIC_RPC_REPROBE_MS = 5 * 60 * 1000;

export function _resetAtomicDiscrepancyRpcStateForTest() {
  _atomicDiscrepancyRpcState = { available: null, checkedAt: 0 };
}

export async function replaceDomainDiscrepanciesRows_(supabase, clientId, domain, crmMode, rows) {
  const s4 = await checkStage4SchemaStatus({ supabase });
  let includeEntityCols = Boolean(s4?.discrepancyEntityReady);
  const fallbackComputedAt = new Date().toISOString();
  const normalizedRows = Array.isArray(rows)
    ? rows.map((r) => normalizeDiscrepancyRowForInsert_(r, fallbackComputedAt, { includeEntityCols }))
    : [];

  // Prefer atomic transactional PostgreSQL RPC when Migration 0065 is installed
  const rpcCanTry =
    typeof supabase?.rpc === "function" &&
    includeEntityCols &&
    (_atomicDiscrepancyRpcState.available !== false ||
      Date.now() - _atomicDiscrepancyRpcState.checkedAt > ATOMIC_RPC_REPROBE_MS);

  if (rpcCanTry) {
    const { error: rpcErr } = await supabase.rpc("replace_client_domain_discrepancies_tx", {
      p_client_id: clientId,
      p_domain: domain,
      p_crm_mode: crmMode ?? null,
      p_rows: normalizedRows,
    });
    if (!rpcErr) {
      _atomicDiscrepancyRpcState = { available: true, checkedAt: Date.now() };
      return;
    }
    const errCode = String(rpcErr.code || "");
    const errMsg = String(rpcErr.message || "");
    const isMissingRpc =
      errCode === "PGRST202" ||
      errCode === "42883" ||
      /replace_client_domain_discrepancies_tx|schema cache|could not find the function|does not exist/i.test(errMsg);
    if (!isMissingRpc) {
      throw new Error(`Atomic pulse_discrepancies replace failed (${domain}/${crmMode}): ${errMsg}`);
    }
    _atomicDiscrepancyRpcState = { available: false, checkedAt: Date.now() };
  }

  let delQuery = supabase
    .from("pulse_discrepancies")
    .delete()
    .eq("client_id", clientId)
    .eq("domain", domain);
  if (crmMode !== null && crmMode !== undefined) {
    delQuery = delQuery.eq("crm_mode", crmMode);
  }
  const { error: delErr } = await delQuery;
  if (delErr) throw new Error(`Failed clearing pulse_discrepancies (${domain}/${crmMode}): ${delErr.message}`);

  if (normalizedRows.length === 0) return;
  const CHUNK_SIZE = 500;
  for (let i = 0; i < normalizedRows.length; i += CHUNK_SIZE) {
    let chunk = normalizedRows.slice(i, i + CHUNK_SIZE);
    let { error: insErr } = await supabase.from("pulse_discrepancies").insert(chunk);
    if (insErr && includeEntityCols && isMissingStage4SchemaError(insErr)) {
      includeEntityCols = false;
      chunk = rows.slice(i, i + CHUNK_SIZE).map((r) =>
        normalizeDiscrepancyRowForInsert_(r, fallbackComputedAt, { includeEntityCols: false })
      );
      const retryRes = await supabase.from("pulse_discrepancies").insert(chunk);
      insErr = retryRes.error;
    } else if (insErr) {
      await new Promise((r) => setTimeout(r, 300));
      const retryRes = await supabase.from("pulse_discrepancies").insert(chunk);
      insErr = retryRes.error;
    }
    if (insErr) throw new Error(`Failed inserting pulse_discrepancies (${domain}/${crmMode}): ${insErr.message}`);
  }
}

export async function computeAndPersistRelationalDiscrepancies(
  ctxOrClientName,
  { domains = ["inv", "dir", "crm"], crmModes = ["Pipeline", "Confirmed"], source = "db", skipClientMetadataUpdate = false } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) throw new Error("Valid client context is required.");

  const schema = await checkPhase7aDiscrepanciesSchemaStatus();
  if (!schema.schemaReady) {
    return { skipped: true, reason: "migration_0023_not_applied" };
  }

  const domainSet = new Set(
    (Array.isArray(domains) && domains.length > 0 ? domains : ["inv", "dir", "crm"])
      .map((d) => String(d || "").trim().toLowerCase())
      .filter((d) => ["inv", "dir", "crm"].includes(d))
  );
  if (domainSet.size === 0) return { skipped: true, reason: "no_phase7a_domains" };

  return runSerializedForClient_(ctx.clientId, async () => {
    const supabase = getSupabaseAdmin();
    const computedAt = new Date().toISOString();
    const loaded = await loadDomainContextData_(ctx, domainSet, source);

    const summaryStats = {};
    const writeTasks = [];

    if (domainSet.has("inv")) {
      const invRes = evaluateRelationalInvDomain({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        masterBundle: loaded.masterBundle,
        confCalcsGrid: loaded.confCalcsGrid,
        keyInfoGrid: loaded.keyInfoGrid,
        invAppListSeed: loaded.seedTabs.InvAppList || [],
        invDashListSeed: loaded.seedTabs.InvDashList || [],
        invCompSeed: loaded.seedTabs.InvComp || [],
        confirmedJobsByRow: loaded.confirmedJobsByRow,
        entityInputs: loaded.entityInputs || null,
      });
      const rowsToWrite = buildDiscrepancyDomainWriteRows_(invRes, computedAt);
      writeTasks.push(replaceDomainDiscrepanciesRows_(supabase, ctx.clientId, "inv", "", rowsToWrite));
      summaryStats.inv = invRes.meta.app_snapshot;
    }

    if (domainSet.has("dir")) {
      const dirRes = evaluateRelationalDirDomain({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        masterBundle: loaded.masterBundle,
        confCalcsGrid: loaded.confCalcsGrid,
        outgoingsGrid: loaded.outgoingsGrid,
        outgNotesGrid: loaded.outgNotesGrid,
        keyInfoGrid: loaded.keyInfoGrid,
        jnlAppListSeed: loaded.seedTabs.JnlAppList || [],
        dirDashListSeed: loaded.seedTabs.DirDashList || [],
        dirCompSeed: loaded.seedTabs.DirComp || [],
        confirmedJobsByRow: loaded.confirmedJobsByRow,
        entityInputs: loaded.entityInputs || null,
      });
      const rowsToWrite = buildDiscrepancyDomainWriteRows_(dirRes, computedAt);
      writeTasks.push(replaceDomainDiscrepanciesRows_(supabase, ctx.clientId, "dir", "", rowsToWrite));
      summaryStats.dir = dirRes.meta.app_snapshot;
    }

    if (domainSet.has("crm")) {
      const seenCrmModes = new Set();
      let syncedCrmTypedRows = false;
      for (const modeLabel of crmModes) {
        const cleanMode = gsEq(modeLabel, "Confirmed") ? "Confirmed" : "Pipeline";
        if (seenCrmModes.has(cleanMode)) continue;
        seenCrmModes.add(cleanMode);
        const crmRes = evaluateRelationalCrmDomain({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          masterBundle: loaded.masterBundle,
          confCalcsGrid: loaded.confCalcsGrid,
          pipeCalcsGrid: loaded.pipeCalcsGrid,
          dataChgAlertGrid: loaded.dataChgAlertGrid,
          keyInfoGrid: loaded.keyInfoGrid,
          crmListSeed: loaded.seedTabs.CRMList || [],
          crmCompSeed: loaded.seedTabs.CRMComp || [],
          crmMode: cleanMode,
          jobsByRow: loaded.jobsByRow,
          closedMonthsMeta: loaded.closedMonthsMeta,
          entityInputs: loaded.entityInputs || null,
          crmOverridesByCode: loaded.crmOverridesByCode || null,
        });
        if (
          !syncedCrmTypedRows &&
          source !== "in_memory" &&
          !crmRes?.controls?.isOff &&
          Array.isArray(crmRes?.crmListState?.aoObjs) &&
          Array.isArray(loaded.masterBundle?.crmDeals)
        ) {
          syncedCrmTypedRows = true;
          const byId = new Map(
            loaded.masterBundle.crmDeals.filter((d) => d?.id).map((d) => [d.id, d])
          );
          const crmKeyFns = buildMasterRowSourceKeyFns("crm_deals_raw");
          const strVal_ = (v) => String(v ?? "").trim();
          const numVal_ = (v) => {
            if (typeof v === "number") return Number.isFinite(v) ? v : 0;
            const s = strVal_(v).replace(/[£$€,\s]/g, "");
            if (!s) return 0;
            const n = Number(s);
            return Number.isFinite(n) ? n : 0;
          };
          const projectedForKeys = loaded.masterBundle.crmDeals.map((d) => {
            const ao = crmRes.crmListState.aoObjs.find((o) => o?.crmDealId === d?.id);
            const cells = Array.isArray(ao?.cells) ? ao.cells : [];
            return ao
              ? {
                  ...d,
                  company_name: strVal_(cells[0]),
                  deal_name: strVal_(cells[1]),
                  project_code: strVal_(cells[2]),
                }
              : d;
          });
          const keyedRows = assignSourceRecordKeys_(
            projectedForKeys,
            crmKeyFns.baseKeyFn,
            crmKeyFns.partitionFn
          );
          const nextKeyById = new Map(
            keyedRows.filter((k) => k?.id).map((k) => [k.id, k.source_record_key])
          );
          const updates = [];
          for (const aoObj of crmRes.crmListState.aoObjs) {
            if (!aoObj?.crmDealId || !byId.has(aoObj.crmDealId)) continue;
            const rec = byId.get(aoObj.crmDealId);
            const cells = Array.isArray(aoObj.cells) ? aoObj.cells.slice(0, 15) : [];
            const nextPatch = {
              company_name: strVal_(cells[0]),
              deal_name: strVal_(cells[1]),
              project_code: strVal_(cells[2]),
              revenue: numVal_(cells[3]),
              direct_costs: numVal_(cells[4]),
              start_date: strVal_(cells[5]),
              end_date: strVal_(cells[6]),
              likelihood: strVal_(cells[7]),
              status: strVal_(cells[8]),
              deal_type: strVal_(cells[9]) || "Project",
              lead_source: strVal_(cells[10]),
              date_added: strVal_(cells[11]),
              date_confirmed: strVal_(cells[11]),
              product_line: strVal_(cells[12]),
              crm_list_row: cells,
            };
            const prevListRow = Array.isArray(rec.crm_list_row) ? rec.crm_list_row.slice(0, 15) : [];
            const differs =
              strVal_(rec.company_name) !== nextPatch.company_name ||
              strVal_(rec.deal_name) !== nextPatch.deal_name ||
              strVal_(rec.project_code) !== nextPatch.project_code ||
              Math.abs((Number(rec.revenue) || 0) - nextPatch.revenue) > 0.005 ||
              Math.abs((Number(rec.direct_costs) || 0) - nextPatch.direct_costs) > 0.005 ||
              strVal_(rec.likelihood) !== nextPatch.likelihood ||
              strVal_(rec.status) !== nextPatch.status ||
              strVal_(rec.start_date) !== nextPatch.start_date ||
              strVal_(rec.end_date) !== nextPatch.end_date ||
              JSON.stringify(prevListRow) !== JSON.stringify(nextPatch.crm_list_row);
            if (differs) {
              const nextKey = nextKeyById.get(rec.id);
              updates.push({
                id: rec.id,
                patch: nextPatch,
                nextKey: nextKey && nextKey !== rec.source_record_key ? nextKey : null,
              });
            }
          }
          if (updates.length > 0) {
            for (const u of updates) {
              const payload = u.nextKey ? { ...u.patch, source_record_key: u.nextKey } : u.patch;
              const { error: updErr } = await supabase
                .from("crm_deals_raw")
                .update(payload)
                .eq("id", u.id)
                .eq("client_id", ctx.clientId);
              if (updErr && u.nextKey) {
                const { error: fbUpdErr } = await supabase
                  .from("crm_deals_raw")
                  .update(u.patch)
                  .eq("id", u.id)
                  .eq("client_id", ctx.clientId);
                if (fbUpdErr) {
                  throw new Error(`Failed updating crm_deals_raw row ${u.id}: ${fbUpdErr.message}`);
                }
              } else if (updErr) {
                throw new Error(`Failed updating crm_deals_raw row ${u.id}: ${updErr.message}`);
              }
            }
            invalidateClientRelationalMasterCache(ctx.clientName);
          }
        }
        const rowsToWrite = buildDiscrepancyDomainWriteRows_(crmRes, computedAt);
        writeTasks.push(replaceDomainDiscrepanciesRows_(supabase, ctx.clientId, "crm", cleanMode, rowsToWrite));
        summaryStats[`crm_${cleanMode.toLowerCase()}`] = crmRes.meta.app_snapshot;
      }
    }

    if (writeTasks.length > 0) {
      await Promise.all(writeTasks);
    }

    const phase7aStatePatch = {
      lastComputedAt: computedAt,
      domains: [...domainSet],
      stats: summaryStats,
    };

    if (!skipClientMetadataUpdate) {
      // Stamp client metadata state
      const { data: clRow } = await supabase
        .from("clients")
        .select("metadata")
        .eq("id", ctx.clientId)
        .maybeSingle();
      const prevMeta = clRow?.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
      const prev7a = prevMeta.phase7a_discrepancies_state && typeof prevMeta.phase7a_discrepancies_state === "object"
        ? prevMeta.phase7a_discrepancies_state
        : {};
      const { error: metaUpdErr } = await supabase
        .from("clients")
        .update({
          metadata: {
            ...prevMeta,
            phase7a_discrepancies_state: {
              ...prev7a,
              lastComputedAt: computedAt,
              domains: phase7aStatePatch.domains,
              stats: { ...(prev7a.stats || {}), ...summaryStats },
            },
          },
        })
        .eq("id", ctx.clientId);
      if (metaUpdErr) {
        console.warn(`[relationalComparisonPersistenceService] Failed updating phase7a_discrepancies_state (${ctx.clientName}): ${metaUpdErr.message}`);
      }
    }

    invalidateClientRelationalDiscrepanciesCache(ctx.clientName);
    return { success: true, computedAt, clientName: ctx.clientName, stats: summaryStats, phase7aStatePatch };
  });
}

/**
 * Fast indexed loader for relational discrepancies (`~5ms` per domain read).
 */
export async function loadRelationalDiscrepancies(
  ctxOrClientName,
  { domain = undefined, crmMode = "", side = null, onlyFlagged = true, bypassCache = false, _didSelfHeal = false } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) throw new Error("Valid client context is required.");

  const clientKey = String(ctx.clientName || "").trim().toLowerCase();
  const cacheKey = `${clientKey}::${domain}::${crmMode}::${side || "*"}::${onlyFlagged ? "1" : "0"}`;
  const lastEditMs = getLastClientEditTimestamp(clientKey);
  const now = Date.now();
  const cached = _discrepancyCache.get(cacheKey);
  if (!bypassCache && cached && now < cached.expiresAt && (!lastEditMs || cached.cachedAtMs >= lastEditMs)) {
    return cached.value;
  }

  const supabase = getSupabaseAdmin();
  const PAGE_SIZE = 1000;
  const allRows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = supabase
      .from("pulse_discrepancies")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("domain", domain)
      .eq("crm_mode", crmMode || "")
      .order("row_index", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (side) {
      query = query.in("side", [side, "meta"]);
    }
    if (onlyFlagged && side !== "meta") {
      query = query.or("is_flagged.eq.true,side.eq.meta");
    }

    const { data, error } = await query;
    if (error) throw new Error(`Failed loading pulse_discrepancies: ${error.message}`);
    const page = Array.isArray(data) ? data : [];
    allRows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }

  let metaRow = null;
  const rows = [];
  for (const r of allRows) {
    if (r.side === "meta") metaRow = r;
    else if (!side || r.side === side) rows.push(r);
  }

  // Fallback self-heal if table is empty for this domain/crmMode yet OR snapshot was partially truncated mid-chunk
  const snap = metaRow?.app_snapshot && typeof metaRow.app_snapshot === "object" ? metaRow.app_snapshot : {};
  const legacyMinFlagged =
    domain === "inv"
      ? Number(snap.invDiscrepancyCount || 0) + Number(snap.rightDiscrepancyCount || 0)
      : domain === "dir"
        ? Number(snap.dirDiscrepancyCount || 0) + Number(snap.rightDiscrepancyCount || 0)
        : domain === "crm"
          ? Number(snap.crmDiscrepancyCount || 0)
          : 0;
  const expectedMinFlagged = Number.isInteger(snap.persistedFlaggedCount)
    ? snap.persistedFlaggedCount
    : legacyMinFlagged;
  const isTruncatedSnapshot =
    !side &&
    onlyFlagged &&
    Number.isInteger(expectedMinFlagged) &&
    expectedMinFlagged > rows.length;
  if ((!metaRow || isTruncatedSnapshot) && !_didSelfHeal) {
    const computeRes = await computeAndPersistRelationalDiscrepancies(ctx, {
      domains: [domain],
      ...(domain === "crm" ? { crmModes: [crmMode || "Pipeline"] } : {}),
    });
    if (!computeRes?.skipped) {
      return loadRelationalDiscrepancies(ctx, {
        domain,
        crmMode,
        side,
        onlyFlagged,
        bypassCache: true,
        _didSelfHeal: true,
      });
    }
  }

  const value = {
    meta: metaRow,
    rows,
    computedAt: metaRow?.computed_at || null,
  };
  _discrepancyCache.set(cacheKey, { value, cachedAtMs: now, expiresAt: now + DISCREPANCY_CACHE_TTL_MS });
  return value;
}

export async function backfillRelationalDiscrepancies({ clientName = null, onlyActive = false } = {}) {
  const schema = await checkPhase7aDiscrepanciesSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0023 must be applied in Supabase SQL Editor before backfilling Phase 7A discrepancies.");
  }

  const supabase = getSupabaseAdmin();
  let query = supabase.from("clients").select("id, client_name, status, metadata").order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed listing clients: ${error.message}`);

  const targets = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targets, 4, async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      const res = await computeAndPersistRelationalDiscrepancies(ctx);
      return { clientName: cl.client_name, success: true, stats: res.stats || {}, error: null };
    } catch (err) {
      return { clientName: cl.client_name, success: false, stats: {}, error: err.message };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsProcessed: results.length,
    succeededCount: results.filter((r) => r.success).length,
    errorCount: results.filter((r) => !r.success).length,
    results,
  };
}

function diff2DGridsLocal_(tabName, gridA = [], gridB = [], maxDiffs = 6) {
  const a = compactGrid2D(gridA);
  const b = compactGrid2D(gridB);
  const maxR = Math.max(a.length, b.length);
  let mismatchCount = 0;
  const diffs = [];
  for (let r = 0; r < maxR; r++) {
    const rA = a[r] || [];
    const rB = b[r] || [];
    const maxC = Math.max(rA.length, rB.length);
    for (let c = 0; c < maxC; c++) {
      const va = rA[c] ?? "";
      const vb = rB[c] ?? "";
      if (va === vb) continue;
      if (typeof va === "number" && typeof vb === "number" && Math.abs(va - vb) <= 0.005) continue;
      const sa = va === null || va === undefined ? "" : String(va).trim();
      const sb = vb === null || vb === undefined ? "" : String(vb).trim();
      if (sa === sb) continue;
      mismatchCount++;
      if (diffs.length < maxDiffs) {
        diffs.push({
          tab: tabName,
          tabName,
          cellKey: `R${r + 1}C${c + 1}`,
          rowLabel: `Row ${r + 1}`,
          colLabel: `Col ${c + 1}`,
          sheetValue: sa === "" ? "(blank)" : sa.slice(0, 80),
          supabaseValue: sb === "" ? "(blank)" : sb.slice(0, 80),
        });
      }
    }
  }
  return { mismatchCount, diffs };
}

/**
 * Verifies 100% parity between Phase 7A relational discrepancy evaluators +
 * on-demand grid serializer and `masterFormulaEngine.js` across `InvComp`,
 * `DirComp`, and `CRMComp` (in BOTH `"Pipeline"` and `"Confirmed"` CRM modes).
 */
export async function verifyRelationalDiscrepanciesParity({
  clientName = null,
  onlyActive = false,
  onlyActiveOrShadow = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase7aDiscrepanciesSchemaStatus();
  let query = supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const { evaluateNativeMasterComparisonsInMemory } = await import("./nativeMasterComparisonService.js");

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    const mode = "relational";
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      const loaded = await loadDomainContextData_(ctx, new Set(["inv", "dir", "crm"]), "db");

      const invRes = evaluateRelationalInvDomain({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        masterBundle: loaded.masterBundle,
        confCalcsGrid: loaded.confCalcsGrid,
        keyInfoGrid: loaded.keyInfoGrid,
        invAppListSeed: loaded.seedTabs.InvAppList || [],
        invDashListSeed: loaded.seedTabs.InvDashList || [],
        invCompSeed: loaded.seedTabs.InvComp || [],
        confirmedJobsByRow: loaded.confirmedJobsByRow,
        entityInputs: loaded.entityInputs || null,
      });
      const dirRes = evaluateRelationalDirDomain({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        masterBundle: loaded.masterBundle,
        confCalcsGrid: loaded.confCalcsGrid,
        outgoingsGrid: loaded.outgoingsGrid,
        outgNotesGrid: loaded.outgNotesGrid,
        keyInfoGrid: loaded.keyInfoGrid,
        jnlAppListSeed: loaded.seedTabs.JnlAppList || [],
        dirDashListSeed: loaded.seedTabs.DirDashList || [],
        dirCompSeed: loaded.seedTabs.DirComp || [],
        confirmedJobsByRow: loaded.confirmedJobsByRow,
        entityInputs: loaded.entityInputs || null,
      });
      const crmPipeRes = evaluateRelationalCrmDomain({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        masterBundle: loaded.masterBundle,
        confCalcsGrid: loaded.confCalcsGrid,
        pipeCalcsGrid: loaded.pipeCalcsGrid,
        dataChgAlertGrid: loaded.dataChgAlertGrid,
        keyInfoGrid: loaded.keyInfoGrid,
        crmListSeed: loaded.seedTabs.CRMList || [],
        crmCompSeed: loaded.seedTabs.CRMComp || [],
        crmMode: "Pipeline",
        jobsByRow: loaded.jobsByRow,
        closedMonthsMeta: loaded.closedMonthsMeta,
        entityInputs: loaded.entityInputs || null,
        crmOverridesByCode: loaded.crmOverridesByCode || null,
      });
      const crmConfRes = evaluateRelationalCrmDomain({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        masterBundle: loaded.masterBundle,
        confCalcsGrid: loaded.confCalcsGrid,
        pipeCalcsGrid: loaded.pipeCalcsGrid,
        dataChgAlertGrid: loaded.dataChgAlertGrid,
        keyInfoGrid: loaded.keyInfoGrid,
        crmListSeed: loaded.seedTabs.CRMList || [],
        crmCompSeed: loaded.seedTabs.CRMComp || [],
        crmMode: "Confirmed",
        jobsByRow: loaded.jobsByRow,
        closedMonthsMeta: loaded.closedMonthsMeta,
        entityInputs: loaded.entityInputs || null,
        crmOverridesByCode: loaded.crmOverridesByCode || null,
      });

      const calcsMapOverride =
        Object.keys(loaded.clientCalcsMap || {}).length > 0 ? loaded.clientCalcsMap : undefined;

      const [refPipe, refConf] = await Promise.all([
        evaluateNativeMasterComparisonsInMemory(ctx, {
          source: "db",
          domains: ["inv", "dir", "crm"],
          requestedCrmMode: "Pipeline",
          masterBundleOverride: loaded.masterBundle,
          clientCalcsMapOverride: calcsMapOverride,
          inputsBundleOverride: loaded.inputsBundle,
          contextGridsOverride: {
            KeyInfo: loaded.keyInfoGrid,
            DataChgAlert: loaded.dataChgAlertGrid,
          },
        }),
        evaluateNativeMasterComparisonsInMemory(ctx, {
          source: "db",
          domains: ["crm"],
          requestedCrmMode: "Confirmed",
          masterBundleOverride: loaded.masterBundle,
          clientCalcsMapOverride: calcsMapOverride,
          contextGridsOverride: {
            KeyInfo: loaded.keyInfoGrid,
            DataChgAlert: loaded.dataChgAlertGrid,
          },
        }),
      ]);

      const relInvApp = serializeInvTab_(invRes, "InvAppList", loaded.seedTabs);
      const relInvDash = serializeInvTab_(invRes, "InvDashList", loaded.seedTabs);
      const relInvComp = serializeInvTab_(invRes, "InvComp", loaded.seedTabs);
      const relJnlApp = serializeDirTab_(dirRes, "JnlAppList", loaded.seedTabs);
      const relDirDash = serializeDirTab_(dirRes, "DirDashList", loaded.seedTabs);
      const relDirComp = serializeDirTab_(dirRes, "DirComp", loaded.seedTabs);
      const relCrmList = serializeCrmTab_(crmPipeRes, "CRMList", loaded.seedTabs);
      const relCrmPipeComp = serializeCrmTab_(crmPipeRes, "CRMComp", loaded.seedTabs);
      const relCrmConfComp = serializeCrmTab_(crmConfRes, "CRMComp", loaded.seedTabs);

      const gridPairs = [
        ["InvAppList", refPipe.grids.InvAppList, relInvApp],
        ["InvDashList", refPipe.grids.InvDashList, relInvDash],
        ["InvComp", refPipe.grids.InvComp, relInvComp],
        ["JnlAppList", refPipe.grids.JnlAppList, relJnlApp],
        ["DirDashList", refPipe.grids.DirDashList, relDirDash],
        ["DirComp", refPipe.grids.DirComp, relDirComp],
        ["CRMList", refPipe.grids.CRMList, relCrmList],
        ["CRMComp(Pipeline)", refPipe.grids.CRMComp, relCrmPipeComp],
        ["CRMComp(Confirmed)", refConf.grids.CRMComp, relCrmConfComp],
      ];

      let totalMismatchCount = 0;
      const sampleMismatches = [];
      for (const [tabLabel, refG, relG] of gridPairs) {
        const { mismatchCount, diffs } = diff2DGridsLocal_(tabLabel, /** @type {any} */ (refG), /** @type {any} */ (relG), 4);
        totalMismatchCount += mismatchCount;
        if (sampleMismatches.length < 10) sampleMismatches.push(...diffs);
      }

      // Check persisted pulse_discrepancies table if schema is ready and mode is shadow/relational
      if (schema.schemaReady && (/** @type {string} */ (mode) === "shadow" || mode === "relational")) {
        const [dbInv, dbDir, dbCrmPipe, dbCrmConf] = await Promise.all([
          loadRelationalDiscrepancies(ctx, { domain: "inv", crmMode: "", onlyFlagged: true, bypassCache: true }),
          loadRelationalDiscrepancies(ctx, { domain: "dir", crmMode: "", onlyFlagged: true, bypassCache: true }),
          loadRelationalDiscrepancies(ctx, { domain: "crm", crmMode: "Pipeline", onlyFlagged: true, bypassCache: true }),
          loadRelationalDiscrepancies(ctx, { domain: "crm", crmMode: "Confirmed", onlyFlagged: true, bypassCache: true }),
        ]);
        const pairs = [
          ["db_inv", invRes.meta.app_snapshot, dbInv.meta?.app_snapshot, invRes.flaggedRows.length, dbInv.rows.length],
          ["db_dir", dirRes.meta.app_snapshot, dbDir.meta?.app_snapshot, dirRes.flaggedRows.length, dbDir.rows.length],
          ["db_crm_pipeline", crmPipeRes.meta.app_snapshot, dbCrmPipe.meta?.app_snapshot, crmPipeRes.flaggedRows.length, dbCrmPipe.rows.length],
          ["db_crm_confirmed", crmConfRes.meta.app_snapshot, dbCrmConf.meta?.app_snapshot, crmConfRes.flaggedRows.length, dbCrmConf.rows.length],
        ];
        for (const [lbl, expMeta, actMeta, expCnt, actCnt] of pairs) {
          if (expCnt !== actCnt || Number(expMeta?.invDiscrepancyCount ?? expMeta?.dirDiscrepancyCount ?? expMeta?.crmDiscrepancyCount ?? 0) !== Number(actMeta?.invDiscrepancyCount ?? actMeta?.dirDiscrepancyCount ?? actMeta?.crmDiscrepancyCount ?? 0)) {
            totalMismatchCount++;
            if (sampleMismatches.length < 10) {
              sampleMismatches.push({
                tab: lbl,
                rowLabel: "Persisted count",
                colLabel: "Rows",
                sheetValue: String(expCnt),
                supabaseValue: String(actCnt),
              });
            }
          }
        }
      }

      return {
        clientName: cl.client_name,
        comparisonExecMode: mode,
        invDiscrepancyCount: invRes.meta.app_snapshot.invDiscrepancyCount,
        dirDiscrepancyCount: dirRes.meta.app_snapshot.dirDiscrepancyCount,
        crmPipelineDiscrepancyCount: crmPipeRes.meta.app_snapshot.crmDiscrepancyCount,
        crmConfirmedDiscrepancyCount: crmConfRes.meta.app_snapshot.crmDiscrepancyCount,
        totalMismatchCount,
        matched: totalMismatchCount === 0,
        sampleMismatches: sampleMismatches.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        comparisonExecMode: mode,
        totalMismatchCount: 0,
        matched: false,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

export async function setClientComparisonExecMode(clientName, mode) {
  if (!VALID_COMPARISON_EXEC_MODES.includes(mode)) {
    throw new Error(`Invalid comparison_exec_mode "${mode}". Expected one of ${VALID_COMPARISON_EXEC_MODES.join(", ")}.`);
  }

  const schema = await checkPhase7aDiscrepanciesSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0023 must be applied in Supabase SQL Editor before enabling Phase 7A comparison_exec_mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);

  if (mode === "relational") {
    const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
    await computeAndPersistRelationalDiscrepancies(ctx);
    const parity = await verifyRelationalDiscrepanciesParity({ clientName: cl.client_name });
    const rec = parity.results?.[0];
    if (!rec || rec.error || !rec.matched) {
      throw new Error(
        `Phase 7A parity gate failed for ${cl.client_name}: ${rec?.error || JSON.stringify(rec?.sampleMismatches || [])}`
      );
    }
  } else if (mode === "shadow") {
    const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
    await computeAndPersistRelationalDiscrepancies(ctx);
  }

  const prevMeta = cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {};
  const { error: updErr } = await supabase
    .from("clients")
    .update({
      metadata: {
        ...prevMeta,
        comparison_exec_mode: mode,
      },
    })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating comparison_exec_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  invalidateClientRelationalDiscrepanciesCache(cl.client_name);
  return { success: true, clientName: cl.client_name, comparisonExecMode: mode };
}

/**
 * Retired in Stage 4E (`pulse_master_comparisons` table dropped in 0037).
 */
export async function pruneLegacyComparisonGridBlobs(clientNameOrOpts = null) {
  const isOpts = clientNameOrOpts && typeof clientNameOrOpts === "object";
  const dryRun = isOpts ? Boolean(clientNameOrOpts.dryRun) : false;

  return {
    success: true,
    retired: true,
    dryRun,
    clientsPruned: 0,
    eligibleCount: 0,
    prunedCount: 0,
    deletedRowsTotal: 0,
    prunedClients: [],
  };
}
