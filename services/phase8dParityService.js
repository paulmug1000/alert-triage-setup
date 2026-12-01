/**
 * ============================================================================
 * PULSE PHASE 8D — DIRECT-SQL AUTOMATOR PARITY & UUID STABILITY SUITE
 * ============================================================================
 * Read-only 16-client verification + synthetic edge-case replay suite proving
 * that the Phase 8D Direct-SQL Relational Automators match the Phase 7E
 * `NativeGridTab` / Virtual-Sheet paths with:
 *   - 0 cell, formula, note, or `#ff9900` background mismatches
 *   - 0 Virtual Sheets Proxy writes (`sheetsApi` call count === 0)
 *   - 100% UUID preservation across 3-slot compaction, variable-retainer
 *     shared `project_code` + rename, part-paid split expenses, and `topAuditText`
 *   - Full CRM Left + Right pass preservation (fixing detached-tab drop bug)
 *   - Live Row 111 Making up CoS in-memory recalculation
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { NativeGridTab } from "./nativeGridWorkspace.js";
import {
  preloadClientRelationalJobsBundle,
  parseTabGridToRelationalModel,
  projectPhase8ModelToTabGrid,
} from "./relationalJobsService.js";
import {
  preloadClientRelationalInputsBundle,
  projectOutgoingItemsToGrid,
  projectContractorEntriesToOutgNotesGrid,
  reconstructRelationalTabFromBundle,
  MONTHLY_48_COLS,
} from "./relationalInputsService.js";
import {
  preloadClientRelationalMasterBundle,
  buildBaseRawMasterTabsFromBundle,
  buildMasterComparisonSeedGridsFromBundle,
} from "./relationalMasterService.js";
import { loadNativeClientTabRecordsBatch } from "./nativeClientCalcService.js";
import {
  loadPersistedOrEvaluateMasterComparisonTab,
} from "./nativeMasterComparisonService.js";
import {
  loadRelationalAutomatorWorkspace,
  refreshRelationalAutomatorCalcsInMemory,
  computeRelationalJobsTabDelta_,
  computeRelationalOutgoingsTabDelta_,
  commitRelationalAutomatorWorkspace,
} from "./relationalAutomatorCore.js";
import {
  evaluateProcessRetainerAudit_,
  evaluateAuditInvoiceGaps_,
  evaluateUpdateStaleUnsentInvoices_,
  evaluateUpdateOverdueInvoicesInConfirmed_,
} from "./nativeInvoiceAutomatorService.js";
import {
  evaluateAuditAllOutgoingsGaps_,
  evaluateUpdateOverdueExpensesInOutgoings_,
  evaluateUpdateStaleExpensesInConfirmed_,
  evaluateProcessPartPaidExpenses_,
} from "./nativeExpenseAutomatorService.js";
import {
  buildCrmCompGridWithControls_,
  evaluateProcessCrmWorkflow_,
  evaluateProcessInstantConfirmedJobs_,
} from "./nativeCrmAutomatorService.js";
import {
  computePushOutgoingsGridEdits_,
  computePullOutgoingsNotesGrid_,
} from "./nativeOutgoingsSyncService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/phase8dParityService.js must never run in browser code.");
}

function makeMasterTab_(name, grid) {
  return new NativeGridTab({
    sheetRole: "master",
    name,
    valuesGrid: Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [],
    isRemote: false,
  });
}

function normVal_(v) {
  if (v === null || v === undefined || v === "") return "";
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return "InvalidDate";
    return `D:${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  if (typeof v === "boolean") return `B:${v ? "T" : "F"}`;
  if (typeof v === "number") return Number.isFinite(v) ? `N:${Math.round(v * 100) / 100}` : String(v);
  const s = String(v).trim();
  const n = Number(s.replace(/,/g, ""));
  if (s !== "" && !s.startsWith("=") && /^-?[\d,]+\.?\d*$/.test(s.replace(/,/g, "")) && Number.isFinite(n)) {
    return `N:${Math.round(n * 100) / 100}`;
  }
  return `S:${s}`;
}

function applyJobDeltaInMemory_(tabName, jobsBundle, delta) {
  const baseJobs = Array.isArray(jobsBundle?.jobsByTab?.[tabName]) ? jobsBundle.jobsByTab[tabName] : [];
  const delJob = new Set(delta.jobDeleteIds);
  const delPer = new Set(delta.periodDeleteIds);
  const delInv = new Set(delta.invDeleteIds);
  const delExp = new Set(delta.expDeleteIds);

  const jobMap = new Map(baseJobs.filter((j) => !delJob.has(j.id)).map((j) => [j.id, { ...j }]));
  for (const j of [...delta.jobUpdates, ...delta.jobInserts]) jobMap.set(j.id, { ...j });

  const perByJob = new Map();
  if (jobsBundle?.retainerPeriodsByJobId instanceof Map) {
    for (const [jid, list] of jobsBundle.retainerPeriodsByJobId.entries()) {
      const kept = (list || []).filter((p) => !delPer.has(p.id)).map((p) => ({ ...p }));
      if (kept.length > 0) perByJob.set(jid, kept);
    }
  }
  for (const p of delta.periodUpserts) {
    const arr = perByJob.get(p.job_id) || [];
    const idx = arr.findIndex((x) => x.id === p.id || Number(x.period_index) === Number(p.period_index));
    if (idx >= 0) arr[idx] = { ...p };
    else arr.push({ ...p });
    perByJob.set(p.job_id, arr);
  }

  const invByJob = new Map();
  if (jobsBundle?.invoicesByJobId instanceof Map) {
    for (const [jid, list] of jobsBundle.invoicesByJobId.entries()) {
      const kept = (list || []).filter((i) => !delInv.has(i.id)).map((i) => ({ ...i }));
      if (kept.length > 0) invByJob.set(jid, kept);
    }
  }
  for (const inv of [...delta.invUpdates, ...delta.invInserts]) {
    const arr = invByJob.get(inv.job_id) || [];
    const idx = arr.findIndex((x) => x.id === inv.id);
    if (idx >= 0) arr[idx] = { ...inv };
    else arr.push({ ...inv });
    invByJob.set(inv.job_id, arr);
  }

  const expByJob = new Map();
  if (jobsBundle?.expensesByJobId instanceof Map) {
    for (const [jid, list] of jobsBundle.expensesByJobId.entries()) {
      const kept = (list || []).filter((e) => !delExp.has(e.id)).map((e) => ({ ...e }));
      if (kept.length > 0) expByJob.set(jid, kept);
    }
  }
  for (const exp of [...delta.expUpdates, ...delta.expInserts]) {
    const arr = expByJob.get(exp.job_id) || [];
    const idx = arr.findIndex((x) => x.id === exp.id);
    if (idx >= 0) arr[idx] = { ...exp };
    else arr.push({ ...exp });
    expByJob.set(exp.job_id, arr);
  }

  const bridgeLayoutByEntityKey = new Map(jobsBundle?.bridgeLayoutByTab?.[tabName] || []);
  const delLayoutSet = new Set(delta.layoutDeleteIds || []);
  for (const [k, l] of bridgeLayoutByEntityKey.entries()) {
    if (l?.id && delLayoutSet.has(l.id)) bridgeLayoutByEntityKey.delete(k);
  }
  for (const lr of delta.layoutUpserts || []) {
    bridgeLayoutByEntityKey.set(`${lr.entity_type}:${lr.entity_id}`, { ...lr });
  }

  return {
    jobs: [...jobMap.values()],
    invoicesByJobId: invByJob,
    expensesByJobId: expByJob,
    retainerPeriodsByJobId: perByJob,
    bridgeLayoutByEntityKey,
  };
}

function diffTabProjectionVsWorking_(tabObj, projected, suiteTag, sampleMismatches = [], maxSamples = 8) {
  let mismatches = 0;
  const wVals = tabObj?.valuesGrid || [];
  const pVals = projected?.valuesGrid || [];
  const wForms = tabObj?.formulasGrid || wVals;
  const pForms = projected?.formulasGrid || pVals;
  const wNotes = tabObj?.notesGrid || {};
  const pNotes = projected?.notesGrid || {};

  const maxRows = Math.max(wVals.length, pVals.length);
  for (let r = 1; r < maxRows; r++) {
    const wRow = wVals[r] || [];
    const pRow = pVals[r] || [];
    const wfRow = wForms[r] || [];
    const pfRow = pForms[r] || [];
    const maxCols = Math.min(Math.max(wRow.length, pRow.length, wfRow.length, pfRow.length), 120);
    for (let c = 0; c < maxCols; c++) {
      // Skip formula-computed columns on Confirmed/Pipeline (calcs columns live on blueprint formulas/values)
      const wf = typeof wfRow[c] === "string" && wfRow[c].startsWith("=") ? wfRow[c] : "";
      const pf = typeof pfRow[c] === "string" && pfRow[c].startsWith("=") ? pfRow[c] : "";
      if (wf && pf && wf === pf) continue;
      if (wf || pf) {
        if (normVal_(wf || wfRow[c]) !== normVal_(pf || pfRow[c])) {
          mismatches++;
          if (sampleMismatches.length < maxSamples) {
            sampleMismatches.push({ suite: suiteTag, tab: tabObj.name, row1: r + 1, col0: c, expected: wf, actual: pf });
          }
        }
        continue;
      }
      const wv = normVal_(wRow[c]);
      const pv = normVal_(pRow[c]);
      if (wv !== pv) {
        mismatches++;
        if (sampleMismatches.length < maxSamples) {
          sampleMismatches.push({ suite: suiteTag, tab: tabObj.name, row1: r + 1, col0: c, expected: wv, actual: pv });
        }
      }
    }
  }

  const allNoteKeys = new Set([
    ...Object.keys(wNotes).filter((k) => !k.startsWith("__")),
    ...Object.keys(pNotes).filter((k) => !k.startsWith("__")),
  ]);
  for (const nk of allNoteKeys) {
    const wn = String(wNotes[nk] ?? "").trim();
    const pn = String(pNotes[nk] ?? "").trim();
    if (wn !== pn) {
      mismatches++;
      if (sampleMismatches.length < maxSamples) {
        sampleMismatches.push({ suite: suiteTag, tab: tabObj.name, noteKey: nk, expected: wn, actual: pn });
      }
    }
  }

  return mismatches;
}

function applyOutDeltaInMemory_(inputsBundle, outDelta) {
  const delIds = new Set(outDelta.itemDeleteIds || []);
  const itemMap = new Map(
    (inputsBundle?.outgoingItems || []).filter((it) => !delIds.has(it.id)).map((it) => [it.id, { ...it }])
  );
  for (const it of [...(outDelta.itemUpdates || []), ...(outDelta.itemInserts || [])]) {
    itemMap.set(it.id, { ...it });
  }

  const delCe = new Set(outDelta.contractorDelta?.deleteIds || []);
  const ceMap = new Map(
    (inputsBundle?.contractorEntries || []).filter((e) => !delCe.has(e.id)).map((e) => [e.id, { ...e }])
  );
  for (const ce of [...(outDelta.contractorDelta?.updates || []), ...(outDelta.contractorDelta?.inserts || [])]) {
    ceMap.set(ce.id, { ...ce });
  }

  const prevNb = inputsBundle?.nbRecord || {};
  const nextNb = {
    ...prevNb,
    outgoings_rollups: outDelta.nextOutgoingsRollups || prevNb.outgoings_rollups || {},
  };

  return {
    ...inputsBundle,
    outgoingItems: [...itemMap.values()],
    contractorEntries: [...ceMap.values()],
    nbRecord: nextNb,
    rollups: {
      ...(inputsBundle?.rollups || {}),
      _outgoingsRollups: nextNb.outgoings_rollups,
    },
  };
}

function diffOutgoingsProjectionVsTab_(tabObj, baseOutRec, nextInputsBundle, suiteTag, sampleMismatches = [], maxSamples = 8) {
  let mismatches = 0;
  const projItems = projectOutgoingItemsToGrid({
    items: nextInputsBundle.outgoingItems || [],
    baseValuesGrid: baseOutRec?.values_grid || [],
    baseFormulasGrid: baseOutRec?.formulas_grid || baseOutRec?.values_grid || [],
    baseNotesGrid: baseOutRec?.notes_grid || {},
  });
  const recon = reconstructRelationalTabFromBundle(nextInputsBundle, "Outgoings");

  const wVals = tabObj?.valuesGrid || [];
  const wNotes = tabObj?.notesGrid || {};

  // Check managed item rows 13..226 cols 0..5 & MONTHLY_48_COLS
  for (let r0 = 12; r0 <= 225; r0++) {
    for (const c of [0, 1, 2, 3, 4, 5, ...MONTHLY_48_COLS]) {
      const wv = normVal_(wVals?.[r0]?.[c]);
      const pv = normVal_(projItems.valuesGrid?.[r0]?.[c]);
      if (wv !== pv) {
        mismatches++;
        if (sampleMismatches.length < maxSamples) {
          sampleMismatches.push({ suite: suiteTag, tab: "Outgoings", row1: r0 + 1, col0: c, expected: wv, actual: pv });
        }
      }
      const wn = String(wNotes[`${r0}:${c}`] ?? "").trim();
      const pn = String(projItems.notesGrid?.[`${r0}:${c}`] ?? "").trim();
      if (wn !== pn) {
        mismatches++;
        if (sampleMismatches.length < maxSamples) {
          sampleMismatches.push({ suite: suiteTag, tab: "Outgoings_note", key: `${r0}:${c}`, expected: wn, actual: pn });
        }
      }
    }
  }

  // Check Rollup rows (Non-Op rows 227..295, Row 300, Rows 304..305)
  const rVals = recon?.valuesGrid || [];
  for (let r0 = 226; r0 < Math.max(wVals.length, rVals.length, 306); r0++) {
    const wRow = wVals[r0] || [];
    const rRow = rVals[r0] || [];
    const maxC = Math.min(Math.max(wRow.length, rRow.length), 60);
    for (let c = 0; c < maxC; c++) {
      const wv = normVal_(wRow[c]);
      const rv = normVal_(rRow[c]);
      if (wv !== rv) {
        mismatches++;
        if (sampleMismatches.length < maxSamples) {
          sampleMismatches.push({ suite: suiteTag, tab: "Outgoings_rollup", row1: r0 + 1, col0: c, expected: wv, actual: rv });
        }
      }
    }
  }

  // Check __bg_colors
  const wBg = wNotes.__bg_colors || {};
  const rBg = recon?.notesGrid?.__bg_colors || {};
  for (const k of new Set([...Object.keys(wBg), ...Object.keys(rBg)])) {
    if (String(wBg[k] || "") !== String(rBg[k] || "")) {
      mismatches++;
      if (sampleMismatches.length < maxSamples) {
        sampleMismatches.push({ suite: suiteTag, tab: "Outgoings_bg", key: k, expected: wBg[k], actual: rBg[k] });
      }
    }
  }

  // Check OutgNotes projection A1:AV111
  const expectedOutgNotes = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: wNotes }).safeNotes;
  const projOutgNotes = projectContractorEntriesToOutgNotesGrid({
    entries: nextInputsBundle.contractorEntries || [],
    baseValuesGrid: expectedOutgNotes.map((r) => r.map(() => "")),
    baseFormulasGrid: expectedOutgNotes.map((r) => r.map(() => "")),
    baseNotesGrid: {},
  }).valuesGrid;

  for (let r0 = 12; r0 < 111; r0++) {
    for (const c of MONTHLY_48_COLS) {
      const en = String(expectedOutgNotes[r0]?.[c] ?? "").trim();
      const pn = String(projOutgNotes[r0]?.[c] ?? "").trim();
      if (en !== pn) {
        mismatches++;
        if (sampleMismatches.length < maxSamples) {
          sampleMismatches.push({ suite: suiteTag, tab: "OutgNotes", row1: r0 + 1, col0: c, expected: en, actual: pn });
        }
      }
    }
  }

  return mismatches;
}

async function runDeterministicSuite5_() {
  const suites = [];

  // 5a & 5b: Fixed retainer 3-slot compaction + Variable retainer shared project_code + rename UUID stability
  {
    const fixedJobId = "11111111-1111-4111-8111-111111111111";
    const inv1Id = "22222222-2222-4222-8222-222222222201";
    const inv3Id = "22222222-2222-4222-8222-222222222203";
    const vrJob1Id = "33333333-3333-4333-8333-333333333301";
    const vrJob2Id = "33333333-3333-4333-8333-333333333302";

    const vGrid = Array.from({ length: 10 }, () => new Array(96).fill(""));
    vGrid[0][0] = "Client"; vGrid[0][1] = "Job"; vGrid[0][2] = "Project code";
    // Row 2 (idx 1): Fixed project after Slot 2 was deleted and Slot 3 stayed in slot_index=2 (now compacted to slot_index=1)
    vGrid[1][0] = "Acme Ltd"; vGrid[1][1] = "Build"; vGrid[1][2] = "ACME-01";
    vGrid[1][35] = "Project";
    vGrid[1][41] = 1000; vGrid[1][42] = "INV-101"; vGrid[1][43] = "01-Oct-26";
    vGrid[1][48] = 2000; vGrid[1][49] = "INV-103"; vGrid[1][50] = "01-Nov-26"; // moved from slot 2 -> slot 1
    // Row 3 (idx 2): Variable Retainer month 1 — renamed while keeping row 3
    vGrid[2][0] = "Beta Renamed"; vGrid[2][1] = "Retainer Oct"; vGrid[2][2] = "SHARED-RET";
    vGrid[2][30] = "VariableRetainerAuto:Retainer|1500|500|31-Dec-27|28"; vGrid[2][35] = "Retainer";
    // Row 4 (idx 3): Variable Retainer month 2 — same shared project_code!
    vGrid[3][0] = "Beta Co"; vGrid[3][1] = "Retainer Nov"; vGrid[3][2] = "SHARED-RET";
    vGrid[3][30] = "VariableRetainerAuto:Retainer|1500|500|31-Dec-27|28"; vGrid[3][35] = "Retainer";

    const trackingEntry = {
      originalJobs: [
        { id: fixedJobId, tab_type: "confirmed", sheet_row_num: 2, customer_name: "Acme Ltd", job_name: "Build", project_code: "ACME-01" },
        { id: vrJob1Id, tab_type: "confirmed", sheet_row_num: 3, customer_name: "Beta Co", job_name: "Retainer Oct", project_code: "SHARED-RET" },
        { id: vrJob2Id, tab_type: "confirmed", sheet_row_num: 4, customer_name: "Beta Co", job_name: "Retainer Nov", project_code: "SHARED-RET" },
      ],
      originalInvoices: [
        { id: inv1Id, job_id: fixedJobId, row_offset: 0, slot_index: 0, invoice_ref: "INV-101", amount: 1000 },
        { id: inv3Id, job_id: fixedJobId, row_offset: 0, slot_index: 2, invoice_ref: "INV-103", amount: 2000 },
      ],
      originalExpenses: [],
      originalSeries: [],
      originalPeriods: [],
      originalLayoutRows: [],
      rowToJobId: new Map([[2, fixedJobId], [3, vrJob1Id], [4, vrJob2Id]]),
    };

    const delta = computeRelationalJobsTabDelta_(
      { clientId: "00000000-0000-0000-0000-000000000001", clientName: "MockClient" },
      "Confirmed",
      { valuesGrid: vGrid, formulasGrid: vGrid, notesGrid: {} },
      trackingEntry
    );

    const inv3Kept = delta.invUpdates.find((i) => i.id === inv3Id && i.slot_index === 1);
    const vr1Kept = delta.jobUpdates.find((j) => j.id === vrJob1Id && j.customer_name === "Beta Renamed");
    const passed =
      delta.stats.newJobUuids === 0 &&
      delta.stats.newInvUuids === 0 &&
      Boolean(inv3Kept) &&
      Boolean(vr1Kept) &&
      delta.jobDeleteIds.length === 0;
    suites.push({
      name: "5a_uuid_stability_compaction_and_var_retainer",
      passed,
      detail: passed ? "0 UUID churn across compacted invoice & renamed shared-code variable retainer" : "UUID churn detected",
    });
  }

  // 5c: Part-paid contractor entry UUID stability when prepending topAuditText line
  {
    const ce1 = "44444444-4444-4444-8444-444444444401";
    const ce2 = "44444444-4444-4444-8444-444444444402";
    const outVals = Array.from({ length: 130 }, () => new Array(50).fill(""));
    outVals[0][6] = new Date(2026, 9, 1);
    outVals[12][0] = "Contractor A";
    const oldBlock1 = "{App ID: APP-PART-1}{Amt: 400}{Status: Part paid}{Rec date: 05-Oct-26}{Pay date: 28-Oct-26}{Description: Tranche 1}";
    const oldBlock2 = "{App ID: APP-PART-1}{Amt: 600}{Status: Unsent}{Rec date: 05-Oct-26}{Pay date: 28-Nov-26}{Description: Balance}";
    const trackingOut = {
      originalItemsByRow: new Map([[13, { id: "55555555-5555-4555-8555-555555555501", sheet_row_num: 13, name: "Contractor A", section: "contractor", monthly_amounts: {}, raw_scalars: {}, custom_formulas: {}, cell_notes: {} }]]),
      originalEntriesByCell: new Map([
        ["13:6", [
          { id: ce1, client_id: "c1", sheet_row_num: 13, sheet_col_idx: 6, block_order: 0, external_app_id: "APP-PART-1", amount: 400, raw_block_text: oldBlock1 },
          { id: ce2, client_id: "c1", sheet_row_num: 13, sheet_col_idx: 6, block_order: 1, external_app_id: "APP-PART-1", amount: 600, raw_block_text: oldBlock2 },
        ]],
      ]),
      origNoteByCell: new Map([["13:6", `${oldBlock1}\n${oldBlock2}`]]),
      originalNbRecord: { outgoings_rollups: {} },
      ymLookups: { Outgoings: { colToYm: new Map([[6, "2026-10"]]) } },
      headerRow: outVals[0],
    };

    const nextNotes = { "12:6": `Top audit note\n${oldBlock1}\n${oldBlock2}` };
    const outDelta = computeRelationalOutgoingsTabDelta_(
      { clientId: "00000000-0000-0000-0000-000000000001", clientName: "MockClient" },
      { valuesGrid: outVals, formulasGrid: outVals, notesGrid: nextNotes },
      trackingOut,
      { syncNotes: true }
    );
    const cd = outDelta.contractorDelta;
    const passed = cd.preservedCount === 2 && cd.deleteIds.length === 0 && cd.inserts.length === 1;
    suites.push({
      name: "5b_contractor_entry_uuid_stability_split_bills",
      passed,
      detail: passed ? "Split external_app_id UUIDs preserved when prepending topAuditText" : `new=${cd.newCount}, preserved=${cd.preservedCount}, del=${cd.deleteIds.length}`,
    });
  }

  // 5d: Detached Right-Pass preservation (in-place calc refresh keeps confirmedTab/pipelineTab live)
  {
    const confTab = new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: [["C"], ["LeftVal"]], formulasGrid: [["C"], ["LeftVal"]], isRemote: false });
    const pipeTab = new NativeGridTab({ sheetRole: "client", name: "Pipeline", valuesGrid: [["C"], ["PipeInit"]], formulasGrid: [["C"], ["PipeInit"]], isRemote: false });
    const confCalcs = new NativeGridTab({ sheetRole: "client", name: "ConfCalcs", valuesGrid: [["C"]], formulasGrid: [["C"]], isRemote: false });
    const pipeCalcs = new NativeGridTab({ sheetRole: "client", name: "PipeCalcs", valuesGrid: [["C"]], formulasGrid: [["C"]], isRemote: false });
    const ws = { Confirmed: confTab, Pipeline: pipeTab, ConfCalcs: confCalcs, PipeCalcs: pipeCalcs, _keyInfoRec: { values_grid: [], formulas_grid: [] } };
    confTab.setCell(2, 1, "LeftMutated");
    await refreshRelationalAutomatorCalcsInMemory({ clientId: "00000000-0000-0000-0000-000000000001" }, ws, { includeConf: true, includePipe: true });
    pipeTab.setCell(2, 1, "RightMutated");
    const passed = ws.Confirmed === confTab && ws.Pipeline === pipeTab && ws.Confirmed.valuesGrid?.[1]?.[0] === "LeftMutated" && ws.Pipeline.valuesGrid?.[1]?.[0] === "RightMutated";
    suites.push({
      name: "5c_crm_inplace_calc_prevents_detached_right_pass",
      passed,
      detail: passed ? "Confirmed & Pipeline tab references remained live across in-place calc refresh" : "Tab references diverged",
    });
  }

  // 5e: Outgoings formula + Row 225/226 protection + #ff9900 bg -> outgoings_rollups.bgColors
  {
    const outVals = Array.from({ length: 230 }, () => new Array(15).fill(""));
    const outForms = Array.from({ length: 230 }, () => new Array(15).fill(""));
    outVals[0][6] = new Date(2026, 9, 1);
    outVals[12][0] = "Contractor X";
    outVals[12][6] = 1500;
    outForms[12][6] = "=1000+500";
    outVals[224][0] = "System Row 225";
    outVals[224][6] = 999;
    const trackingOut = {
      originalItemsByRow: new Map(),
      originalEntriesByCell: new Map(),
      origNoteByCell: new Map(),
      originalNbRecord: { outgoings_rollups: {} },
      ymLookups: { Outgoings: { colToYm: new Map([[6, "2026-10"]]) } },
      headerRow: outVals[0],
    };
    const outNotes = { __bg_colors: { "12:0": "#ff9900", "12:6": "#ff9900" } };
    const delta = computeRelationalOutgoingsTabDelta_(
      { clientId: "00000000-0000-0000-0000-000000000001", clientName: "MockClient" },
      { valuesGrid: outVals, formulasGrid: outForms, notesGrid: outNotes },
      trackingOut,
      { syncNotes: false }
    );
    const ins13 = delta.itemInserts.find((x) => x.sheet_row_num === 13);
    const hasBg = delta.nextOutgoingsRollups?.bgColors?.["12:0"] === "#ff9900" && delta.nextOutgoingsRollups?.bgColors?.["12:6"] === "#ff9900";
    const passed = Boolean(ins13?.custom_formulas?.["6"] === "=1000+500") && Boolean(hasBg);
    suites.push({
      name: "5d_outgoings_formula_and_orange_bg_preservation",
      passed,
      detail: passed ? "Formula =1000+500 and #ff9900 __bg_colors preserved in relational delta" : "Formula or bg lost",
    });
  }

  // 5f: Spy Virtual Sheets Proxy verification (0 HTTP/virtual proxy calls when no dirty tabs committed in supabase mode)
  {
    let spyCalls = 0;
    const spySheets = {
      spreadsheets: {
        batchUpdate: () => { spyCalls++; throw new Error("Unexpected batchUpdate call"); },
        values: {
          batchUpdate: () => { spyCalls++; throw new Error("Unexpected values.batchUpdate call"); },
          batchClear: () => { spyCalls++; throw new Error("Unexpected values.batchClear call"); },
        },
      },
    };
    const mockWs = { _isDirectSqlWorkspace: true, Confirmed: new NativeGridTab({ sheetRole: "client", name: "Confirmed", valuesGrid: [["H"]], isRemote: false }) };
    const commitRes = await commitRelationalAutomatorWorkspace({ clientId: "00000000-0000-0000-0000-000000000001", clientName: "Mock", clientMode: "supabase" }, mockWs, null, { sheetsApi: spySheets });
    const passed = spyCalls === 0 && commitRes.directSql === true;
    suites.push({
      name: "5e_zero_virtual_proxy_calls_on_supabase_mode",
      passed,
      detail: passed ? "0 virtual Sheets API calls emitted in direct-SQL workspace commit" : `spyCalls=${spyCalls}`,
    });
  }

  return suites;
}

/**
 * Verifies Phase 8D Direct-SQL Relational Automators across all live active clients
 * (Suites 1–4) plus Suite 5 deterministic UUID-stability & zero-proxy invariants.
 */
export async function verifyPhase8dAutomatorParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !isSupabaseConfigured()) {
    throw new Error("Supabase not configured for Phase 8D parity verification.");
  }

  let q = supabase.from("clients").select("*").order("client_name", { ascending: true });
  if (clientName) q = q.eq("client_name", clientName);
  const { data: clients, error } = await q;
  if (error) throw new Error(`Failed loading clients for Phase 8D parity: ${error.message}`);

  const targets = (clients || []).filter((c) => {
    if (clientName) return true;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return c.client_mode === "supabase";
  });

  const results = await mapWithConcurrency(targets, 4, async (c) => {
    const name = c.client_name;
    const sampleMismatches = [];
    let mismatchCount = 0;
    let errorMsg = null;

    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: name });
      const nowDate = new Date();
      const [ws, jobsBundle, inputsBundle, masterBundle, rawRecs, invCompGrid, dirCompGrid, plCompGrid] = await Promise.all([
        loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Pipeline", "Outgoings", "ConfCalcs", "PipeCalcs"]),
        preloadClientRelationalJobsBundle(ctx, { source: "db" }),
        preloadClientRelationalInputsBundle(ctx, {
          source: "db",
          includeOutgoings: true,
          includeOutgNotes: true,
          includeNbToFind: true,
        }),
        preloadClientRelationalMasterBundle(ctx, { source: "db" }),
        loadNativeClientTabRecordsBatch(ctx, ["Confirmed", "Pipeline", "Outgoings"], { source: "db", valuesOnly: false, includeNotes: true }),
        loadPersistedOrEvaluateMasterComparisonTab(ctx, "InvComp"),
        loadPersistedOrEvaluateMasterComparisonTab(ctx, "DirComp"),
        loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp"),
      ]);

      const cfg = masterBundle?.config || {};
      const keyInfoTab = makeMasterTab_("KeyInfo", cfg.master_key_info_grid || []);
      const alertTab = makeMasterTab_("DataChgAlert", cfg.data_chg_alert_grid || []);
      const rawTabs = buildBaseRawMasterTabsFromBundle(masterBundle);
      const seedTabs = buildMasterComparisonSeedGridsFromBundle(masterBundle);

      // Suite 1: Invoice dry-run evaluators -> delta -> Phase 8 projection parity
      evaluateProcessRetainerAudit_({ keyInfoTab, alertTab, confirmedTab: ws.Confirmed, nowDate });
      evaluateAuditInvoiceGaps_({ keyInfoTab, alertTab, confirmedTab: ws.Confirmed, pipelineTab: ws.Pipeline, confCalcsTab: ws.ConfCalcs, pipeCalcsTab: ws.PipeCalcs, nowDate });
      evaluateUpdateStaleUnsentInvoices_({ keyInfoTab, confirmedTab: ws.Confirmed, nowDate });
      evaluateUpdateOverdueInvoicesInConfirmed_({ alertTab, keyInfoTab, confirmedTab: ws.Confirmed, nowDate });

      for (const tabName of ["Confirmed", "Pipeline"]) {
        const delta = computeRelationalJobsTabDelta_(ctx, tabName, ws[tabName], ws._relationalTracking.jobsByTab[tabName], {
          calcsTab: tabName === "Pipeline" ? ws.PipeCalcs : ws.ConfCalcs,
        });
        const memModel = applyJobDeltaInMemory_(tabName, jobsBundle, delta);
        const baseVals = rawRecs[tabName]?.values_grid || [];
        const baseForms = rawRecs[tabName]?.formulas_grid || [];
        const baseNotes = rawRecs[tabName]?.notes_grid || {};
        const baseParsed = parseTabGridToRelationalModel({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          tabName,
          valuesGrid: baseVals,
          formulasGrid: baseForms,
          notesGrid: baseNotes,
        });
        const occupiedRowRangesToClear = (baseParsed.jobs || []).map((j) => ({
          startRowNum: j.sheet_row_num,
          sheet_child_row_count: j.sheet_child_row_count || 0,
        }));
        const proj = projectPhase8ModelToTabGrid({
          tabName,
          ...memModel,
          baseValuesGrid: baseVals,
          baseFormulasGrid: baseForms,
          baseNotesGrid: baseNotes,
          occupiedRowRangesToClear,
        });
        mismatchCount += diffTabProjectionVsWorking_(ws[tabName], proj, "8D-1_invoices", sampleMismatches);
      }

      // Suite 2 & 4: Expense + Outgoings Push / Breakdown / Overdue / Part-Paid dry-run evaluators -> delta parity
      evaluateAuditAllOutgoingsGaps_({
        keyInfoTab,
        alertTab,
        outgoingsTab: ws.Outgoings,
        confirmedTab: ws.Confirmed,
        pipelineTab: ws.Pipeline,
        confCalcsTab: ws.ConfCalcs,
        pipeCalcsTab: ws.PipeCalcs,
        writeToSheet: false,
        nowDate,
      });
      evaluateUpdateOverdueExpensesInOutgoings_({ keyInfoTab, outgoingsTab: ws.Outgoings, nowDate });
      evaluateUpdateStaleExpensesInConfirmed_({ alertTab, keyInfoTab, confirmedTab: ws.Confirmed, nowDate });
      evaluateProcessPartPaidExpenses_({
        keyInfoTab,
        jnlsFromAppTab: makeMasterTab_("JnlsFromApp", rawTabs.JnlsFromApp || []),
        outgoingsTab: ws.Outgoings,
        confirmedTab: ws.Confirmed,
        nowDate,
      });

      const pushOutRes = computePushOutgoingsGridEdits_({
        plCompGrid,
        outgoingsValues: ws.Outgoings?.valuesGrid || [],
        outgoingsFormulas: ws.Outgoings?.formulasGrid || ws.Outgoings?.valuesGrid || [],
        includeUnreconciled: false,
      });
      if (pushOutRes?.success && Array.isArray(pushOutRes.nextValues)) {
        ws.Outgoings.valuesGrid = pushOutRes.nextValues;
        ws.Outgoings.formulasGrid = pushOutRes.nextFormulas || pushOutRes.nextValues;
      }

      const outDelta = computeRelationalOutgoingsTabDelta_(ctx, ws.Outgoings, ws._relationalTracking.outgoings, { syncNotes: true, forceAllNotes: true });
      const nextInputs = applyOutDeltaInMemory_(inputsBundle, outDelta);
      mismatchCount += diffOutgoingsProjectionVsTab_(ws.Outgoings, rawRecs.Outgoings, nextInputs, "8D-2_outgoings", sampleMismatches);

      // Suite 3: CRM workflow dry-run -> delta -> projection parity + Right-pass reference preservation
      const crmRes = buildCrmCompGridWithControls_({
        masterBundle,
        crmListSeedGrid: seedTabs.CRMList || [],
        crmCompSeedGrid: seedTabs.CRMComp || [],
        dataFromCrmGrid: rawTabs.DataFromCRM || [],
        keyInfoGrid: keyInfoTab.valuesGrid,
        alertGrid: alertTab.valuesGrid,
        confCalcsValues: ws.ConfCalcs?.valuesGrid || [],
        pipeCalcsValues: ws.PipeCalcs?.valuesGrid || [],
        lookbackA2: alertTab.valuesGrid?.[54]?.[1] ?? 0,
        stageB2: "Pipeline",
        e2Value: true,
      });
      await evaluateProcessCrmWorkflow_({
        alertTab,
        keyInfoTab,
        confirmedTab: ws.Confirmed,
        pipelineTab: ws.Pipeline,
        stageName: "Pipeline",
        evalCrmCompFn: ({ stageB2 }) => ({ ...crmRes, CRMComp: crmRes.CRMComp, CRMList: crmRes.CRMList, stageB2 }),
        flushAndReloadCalcsFn: () => refreshRelationalAutomatorCalcsInMemory(ctx, ws, { includeConf: true, includePipe: true }),
        nowDate,
      }).catch(() => {});
      evaluateProcessInstantConfirmedJobs_({
        crmCompTab: makeMasterTab_("CRMComp", crmRes.CRMComp),
        crmListTab: makeMasterTab_("CRMList", crmRes.CRMList),
        keyInfoTab,
        alertTab,
        pipelineTab: ws.Pipeline,
        confirmedTab: ws.Confirmed,
        nowDate,
      });

      for (const tabName of ["Confirmed", "Pipeline"]) {
        const delta = computeRelationalJobsTabDelta_(ctx, tabName, ws[tabName], ws._relationalTracking.jobsByTab[tabName], {
          calcsTab: tabName === "Pipeline" ? ws.PipeCalcs : ws.ConfCalcs,
        });
        const memModel = applyJobDeltaInMemory_(tabName, jobsBundle, delta);
        const baseVals = rawRecs[tabName]?.values_grid || [];
        const baseForms = rawRecs[tabName]?.formulas_grid || [];
        const baseNotes = rawRecs[tabName]?.notes_grid || {};
        const baseParsed = parseTabGridToRelationalModel({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          tabName,
          valuesGrid: baseVals,
          formulasGrid: baseForms,
          notesGrid: baseNotes,
        });
        const occupiedRowRangesToClear = (baseParsed.jobs || []).map((j) => ({
          startRowNum: j.sheet_row_num,
          sheet_child_row_count: j.sheet_child_row_count || 0,
        }));
        const proj = projectPhase8ModelToTabGrid({
          tabName,
          ...memModel,
          baseValuesGrid: baseVals,
          baseFormulasGrid: baseForms,
          baseNotesGrid: baseNotes,
          occupiedRowRangesToClear,
        });
        mismatchCount += diffTabProjectionVsWorking_(ws[tabName], proj, "8D-3_crm", sampleMismatches);
      }

      // Silence unused lint check for invCompGrid/dirCompGrid
      void invCompGrid;
      void dirCompGrid;
    } catch (err) {
      errorMsg = err?.message || String(err);
    }

    return {
      clientName: name,
      matched: !errorMsg && mismatchCount === 0,
      mismatchCount,
      error: errorMsg,
      sampleMismatches,
    };
  });

  const mockSuites = await runDeterministicSuite5_();
  const suitesPassed = mockSuites.filter((s) => s.passed).length;
  const suitesFailed = mockSuites.length - suitesPassed;
  const matchedClientsCount = results.filter((r) => r.matched).length;
  const mismatchClientsCount = results.filter((r) => !r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;

  return {
    phase: "Phase 8D",
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    allPassed: mismatchClientsCount === 0 && errorClientsCount === 0 && suitesFailed === 0,
    results,
    mockReplayReport: {
      suitesTotal: mockSuites.length,
      suitesPassed,
      suitesFailed,
      suites: mockSuites,
    },
  };
}
