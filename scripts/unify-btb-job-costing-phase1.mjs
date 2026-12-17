#!/usr/bin/env node
/**
 * ============================================================================
 * PULSE PHASE 1: BEYOND THE BLUEPRINT (BTB) JOB COSTING UNIFICATION
 * ============================================================================
 * Unifies `JobCosting` mode onto canonical columns `AG` (revenue), `AL`
 * (start_date), `AM` (end_date), `AN` (likelihood_pct) and retires legacy
 * columns `F:J`, `T:V`, `X:Y`, `AB` while preserving all active cost breakdown
 * columns (`K`, `M`, `N`, `O`, `Q`, `R`, `AH`, `AO`).
 *
 * Usage:
 *   node --env-file=.env.local scripts/unify-btb-job-costing-phase1.mjs            # --dry-run (default, read-only)
 *   node --env-file=.env.local scripts/unify-btb-job-costing-phase1.mjs --apply    # Execute Supabase + Sheet cutover (ONLY after Vercel has v2.840+)
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../services/supabaseClient.js";
import { getPrimaryRawGoogleClients, withRetry } from "../services/sheetsClient.js";
import { resolveSupabaseSheetContext, colIdx0ToLetter } from "../services/masterEngineService.js";
import { redisClient } from "../services/redisClient.js";
import {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
  recalculateClientPureRelational,
} from "../services/calcEngine/pureRelationalCalcEngine.js";
import { evaluateJobSemanticFormulasInMemory } from "../services/sheetBridge/sheetBridgeFormulaCompiler.js";
import { loadTenantConnectorConfig, patchTenantConnectorConfig } from "../services/stage6SchemaStatus.js";
import {
  withClientSheetBridgeLock,
  pushSupabaseClientToSheet,
  verifyBridgedClientsParity,
} from "../services/clientSheetBridgeService.js";

const BTB_CLIENT_ID = "08af3ed1-579d-483f-958e-e8840e33dcd1";
const BTB_CLIENT_NAME = "Beyond the Blueprint";

const RETIRED_COL0_INDICES = [5, 6, 7, 8, 9, 19, 20, 21, 23, 24, 27];
const RETIRED_COL0_SET = new Set(RETIRED_COL0_INDICES);
const RETIRED_JC_SQL_FIELDS = [
  "jc_start_date",
  "jc_end_date",
  "jc_fixed_variable",
  "jc_job_revenue",
  "jc_likelihood_input",
  "jc_prop_succ_fee_pct",
  "jc_prop_succ_fee_amt",
  "jc_prop_succ_fee_rec",
  "jc_col_x",
  "jc_col_y",
  "jc_inv_no",
];
const RETIRED_SEMANTIC_FIELDS = new Set(RETIRED_JC_SQL_FIELDS);

const CRM_COMP_LEGACY_JC_HEADER_INDICES = [66, 67, 69, 175, 176, 178];
const CRM_COMP_UNIFIED_IGNORE_INDICES = [93, 98, 99, 202, 207, 208];
const CRM_COMP_DIRECT_COST_IGNORE_INDICES = [94, 203];

function isNonEmptyVal_(v) {
  return v !== null && v !== undefined && String(v).trim() !== "";
}

function toNumStrict_(v) {
  if (v === null || v === undefined || String(v).trim() === "") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v).replace(/[£$€,\s%]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function datesMatch_(a, b) {
  const sa = String(a ?? "").trim();
  const sb = String(b ?? "").trim();
  if (sa === sb) return true;
  if (!sa || !sb) return false;
  return sa.slice(0, 10) === sb.slice(0, 10);
}

/**
 * Rewrite unqualified legacy JC A1 column references (`F/G/I/J`) inside a
 * custom formula string onto unified columns (`AL/AM/AG/AN`), skipping literals.
 */
function rewriteLegacyJcA1Refs_(formulaStr) {
  const s = String(formulaStr || "");
  if (!s.trim().startsWith("=")) return s;
  const MAP = { F: "AL", G: "AM", I: "AG", J: "AN" };
  // Split out quoted strings and sheet-prefixed refs so we never rewrite literal text or KeyInfo!F1 refs
  const tokenRe = /("(?:[^"]|"")*")|('(?:[^']|'')*'!\$?[A-Z]+\$?\d+|[A-Za-z0-9_]+!\$?[A-Z]+\$?\d+)|(\$?)([FGIJ])(\$?)(\d+)/g;
  return s.replace(tokenRe, (full, qStr, sheetRef, d1, col, d2, row, offset) => {
    if (qStr || sheetRef) return full;
    // Check character immediately before match isn't alphanumeric or underscore (e.g. DATE / IF / AI37)
    if (offset > 0 && /[A-Za-z0-9_!]/.test(s[offset - 1])) return full;
    const mapped = MAP[col];
    return mapped ? `${d1}${mapped}${d2}${row}` : full;
  });
}

function rewriteLegacyJcSemanticRefs_(expr) {
  const s = String(expr || "");
  if (!s.trim().startsWith("=")) return s;
  return s
    .replace(/(\b(?:job|job_ref\.[0-9a-f-]+)\.)jc_job_revenue\b/gi, "$1revenue")
    .replace(/(\b(?:job|job_ref\.[0-9a-f-]+)\.)jc_start_date\b/gi, "$1start_date")
    .replace(/(\b(?:job|job_ref\.[0-9a-f-]+)\.)jc_end_date\b/gi, "$1end_date")
    .replace(/(\b(?:job|job_ref\.[0-9a-f-]+)\.)jc_likelihood_input\b/gi, "$1likelihood_pct");
}

function isSimpleMirrorFormulaForField_(formulaStr, legacyLetter, sheetRow) {
  const norm = String(formulaStr || "").replace(/\s+/g, "").replace(/\$/g, "").toUpperCase();
  if (!norm.startsWith("=")) return false;
  if (sheetRow && norm === `=${legacyLetter}${sheetRow}`) return true;
  if (sheetRow && norm === `=IF(${legacyLetter}${sheetRow}=0,"",${legacyLetter}${sheetRow})`) return true;
  if (norm === `=@{JOB.${legacyLetter}}`) return true;
  return false;
}

function isSimpleLegacySemanticMirror_(semStr, legacyField) {
  const norm = String(semStr || "").replace(/\s+/g, "").toLowerCase();
  return (
    norm === `=@{job.${legacyField}}` ||
    norm === `=if(@{job.${legacyField}}=0,"",@{job.${legacyField}})`
  );
}

function cloneJson_(obj) {
  return obj && typeof obj === "object" ? JSON.parse(JSON.stringify(obj)) : {};
}

function transformBtbJobToPhase1_(job) {
  const next = cloneJson_(job);
  const sheetRow = Number(next.sheet_row_num) || 0;
  const customFormulas = next.custom_formulas && typeof next.custom_formulas === "object" ? { ...next.custom_formulas } : {};
  const fieldFormulas = next.field_formulas && typeof next.field_formulas === "object" ? { ...next.field_formulas } : {};
  const semanticFormulas = next.semantic_formulas && typeof next.semantic_formulas === "object" ? { ...next.semantic_formulas } : {};
  const rawScalars = next.raw_scalars && typeof next.raw_scalars === "object" ? { ...next.raw_scalars } : {};

  // Preserve exact floating values from legacy `jc_job_revenue` if `revenue` needs them
  const origExact = semanticFormulas._exact && typeof semanticFormulas._exact === "object"
    ? { ...semanticFormulas._exact }
    : {};

  // 1. Ensure unified SQL scalars carry values (backfilling from jc_* only when blank)
  if (!isNonEmptyVal_(next.revenue) && isNonEmptyVal_(next.jc_job_revenue)) {
    next.revenue = next.jc_job_revenue;
  }
  if (!isNonEmptyVal_(next.start_date) && isNonEmptyVal_(next.jc_start_date)) {
    next.start_date = next.jc_start_date;
  }
  if (!isNonEmptyVal_(next.end_date) && isNonEmptyVal_(next.jc_end_date)) {
    next.end_date = next.jc_end_date;
  }
  if (next.tab_type === "pipeline" && !isNonEmptyVal_(next.likelihood_pct) && isNonEmptyVal_(next.jc_likelihood_input)) {
    next.likelihood_pct = next.jc_likelihood_input;
  }
  if (origExact.jc_job_revenue !== undefined && origExact.revenue === undefined) {
    origExact.revenue = origExact.jc_job_revenue;
  }
  delete origExact.jc_job_revenue;
  delete origExact.jc_prop_succ_fee_amt;
  delete origExact.jc_prop_succ_fee_pct;
  if (Object.keys(origExact).length > 0) {
    semanticFormulas._exact = origExact;
  } else {
    delete semanticFormulas._exact;
  }

  // 2. Migrate any genuine custom formula on Col I (`0:8` / `jc_job_revenue`) onto Col AG (`0:32` / `revenue`)
  const legacyColICustom = customFormulas["0:8"] || customFormulas["8"] || "";
  const legacyColIField = fieldFormulas.jc_job_revenue || "";
  const legacyColISemantic = semanticFormulas.jc_job_revenue || "";

  const effectiveRevA1 = rewriteLegacyJcA1Refs_(
    customFormulas["0:32"] && !isSimpleMirrorFormulaForField_(customFormulas["0:32"], "I", sheetRow)
      ? customFormulas["0:32"]
      : (legacyColICustom && !isSimpleMirrorFormulaForField_(legacyColICustom, "AG", sheetRow)
          ? legacyColICustom
          : (legacyColIField && !isSimpleMirrorFormulaForField_(legacyColIField, "AG", sheetRow) ? legacyColIField : ""))
  );
  const effectiveRevSem = rewriteLegacyJcSemanticRefs_(
    semanticFormulas.revenue && !isSimpleLegacySemanticMirror_(semanticFormulas.revenue, "jc_job_revenue")
      ? semanticFormulas.revenue
      : (legacyColISemantic && !isSimpleLegacySemanticMirror_(legacyColISemantic, "revenue") ? legacyColISemantic : "")
  );

  if (effectiveRevA1) {
    customFormulas["0:32"] = effectiveRevA1;
    fieldFormulas.revenue = effectiveRevA1;
  } else {
    delete customFormulas["0:32"];
    delete fieldFormulas.revenue;
  }
  if (effectiveRevSem) {
    semanticFormulas.revenue = effectiveRevSem;
  } else {
    delete semanticFormulas.revenue;
  }

  // Remove mirror formulas on AL, AM, AN (`=F{r}`, `=G{r}`, `=J{r}`), keeping only genuine custom formulas (if any)
  for (const [colKey, fieldName, legacyLetter, legacyField] of [
    ["0:37", "start_date", "F", "jc_start_date"],
    ["0:38", "end_date", "G", "jc_end_date"],
    ["0:39", "likelihood_pct", "J", "jc_likelihood_input"],
  ]) {
    const curA1 = customFormulas[colKey] || fieldFormulas[fieldName] || "";
    if (!curA1 || isSimpleMirrorFormulaForField_(curA1, legacyLetter, sheetRow)) {
      delete customFormulas[colKey];
      delete fieldFormulas[fieldName];
    } else {
      const rw = rewriteLegacyJcA1Refs_(curA1);
      customFormulas[colKey] = rw;
      fieldFormulas[fieldName] = rw;
    }
    const curSem = semanticFormulas[fieldName] || "";
    if (!curSem || isSimpleLegacySemanticMirror_(curSem, legacyField)) {
      delete semanticFormulas[fieldName];
    } else {
      semanticFormulas[fieldName] = rewriteLegacyJcSemanticRefs_(curSem);
    }
  }

  // 3. Clean retired columns & child mirror/retired entries out of custom_formulas, field_formulas, semantic_formulas, raw_scalars
  for (const [k, v] of Object.entries({ ...customFormulas })) {
    const m = /^(\d+):(\d+)$/.exec(k);
    if (m) {
      const ro = Number(m[1]);
      const c0 = Number(m[2]);
      if (RETIRED_COL0_SET.has(c0)) {
        delete customFormulas[k];
        continue;
      }
      if (ro > 0 && sheetRow > 0) {
        const cRow = sheetRow + ro;
        if (c0 === 32 && isSimpleMirrorFormulaForField_(v, "I", cRow)) {
          delete customFormulas[k];
          continue;
        }
        if (c0 === 37 && isSimpleMirrorFormulaForField_(v, "F", cRow)) {
          delete customFormulas[k];
          continue;
        }
        if (c0 === 38 && isSimpleMirrorFormulaForField_(v, "G", cRow)) {
          delete customFormulas[k];
          continue;
        }
        if (c0 === 39 && isSimpleMirrorFormulaForField_(v, "J", cRow)) {
          delete customFormulas[k];
          continue;
        }
        if (c0 === 12) {
          const normM = String(v || "").replace(/\s+/g, "").toUpperCase();
          if (normM === `=I${cRow}/KEYINFO!$D$12` || normM === `=AG${cRow}/KEYINFO!$D$12`) {
            customFormulas[k] = `=AG${cRow}/KeyInfo!$D$12`;
            continue;
          }
        }
        if (c0 === 33) {
          const normAH = String(v || "").replace(/\s+/g, "").toUpperCase();
          if (
            normAH === `=IF(K${cRow}+Q${cRow}+U${cRow}=0,"",K${cRow}+Q${cRow}+U${cRow})` ||
            normAH === `=IF(K${cRow}+Q${cRow}=0,"",K${cRow}+Q${cRow})`
          ) {
            customFormulas[k] = `=if(K${cRow}+Q${cRow}=0,"",K${cRow}+Q${cRow})`;
            continue;
          }
        }
      }
    } else if (RETIRED_COL0_SET.has(Number(k))) {
      delete customFormulas[k];
    }
  }
  for (const c0 of RETIRED_COL0_INDICES) {
    delete rawScalars[`0:${c0}`];
    delete rawScalars[String(c0)];
  }
  if (semanticFormulas._child && typeof semanticFormulas._child === "object") {
    const nextChild = { ...semanticFormulas._child };
    for (const [ck, cv] of Object.entries(nextChild)) {
      const cm = /^(\d+):(\d+)$/.exec(ck);
      if (!cm) continue;
      const c0 = Number(cm[2]);
      if (RETIRED_COL0_SET.has(c0)) {
        delete nextChild[ck];
        continue;
      }
      if (c0 === 32 && isSimpleLegacySemanticMirror_(cv, "jc_job_revenue")) {
        delete nextChild[ck];
        continue;
      }
      if (c0 === 37 && isSimpleLegacySemanticMirror_(cv, "jc_start_date")) {
        delete nextChild[ck];
        continue;
      }
      if (c0 === 38 && isSimpleLegacySemanticMirror_(cv, "jc_end_date")) {
        delete nextChild[ck];
        continue;
      }
      if (c0 === 39 && isSimpleLegacySemanticMirror_(cv, "jc_likelihood_input")) {
        delete nextChild[ck];
        continue;
      }
      if (c0 === 12) {
        nextChild[ck] = rewriteLegacyJcSemanticRefs_(cv);
        continue;
      }
      if (c0 === 33) {
        const normSemAH = String(cv || "").replace(/\s+/g, "").toLowerCase();
        if (normSemAH === '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt})') {
          nextChild[ck] = '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs})';
          continue;
        }
      }
      if (typeof cv === "string" && cv.trim().startsWith("=")) {
        nextChild[ck] = rewriteLegacyJcSemanticRefs_(cv);
      }
    }
    if (Object.keys(nextChild).length > 0) semanticFormulas._child = nextChild;
    else delete semanticFormulas._child;
  }
  for (const rf of RETIRED_SEMANTIC_FIELDS) {
    delete fieldFormulas[rf];
    delete semanticFormulas[rf];
    delete rawScalars[rf];
    next[rf] = null;
  }

  // 4. Rewrite active Col M (`jc_equiv_days`, col0 12) & Col AH (`direct_costs`, col0 33) ONLY when formula-backed
  //    (never stamp a formula over historical static direct_costs rows that have no K/Q/AH formula!),
  //    and update any other active formula that still referenced F/G/I/J or jc_*.
  if (sheetRow > 0) {
    const canonicalM = `=AG${sheetRow}/KeyInfo!$D$12`;
    const canonicalAH = `=if(K${sheetRow}+Q${sheetRow}=0,"",K${sheetRow}+Q${sheetRow})`;

    const rawMA1 = customFormulas["0:12"] || fieldFormulas.jc_equiv_days || "";
    const rawMSem = semanticFormulas.jc_equiv_days || "";
    if (rawMA1 || rawMSem) {
      const prevM = String(rawMA1).replace(/\s+/g, "").toUpperCase();
      const isDefaultM = !prevM || prevM === `=I${sheetRow}/KEYINFO!$D$12` || prevM === `=AG${sheetRow}/KEYINFO!$D$12`;
      if (isDefaultM) {
        if (customFormulas["0:12"]) customFormulas["0:12"] = canonicalM;
        if (fieldFormulas.jc_equiv_days) fieldFormulas.jc_equiv_days = canonicalM;
        if (semanticFormulas.jc_equiv_days) semanticFormulas.jc_equiv_days = "=@{job.revenue}/@{keyinfo.standard_charge_out_rate}";
      } else {
        const rwM = rewriteLegacyJcA1Refs_(rawMA1);
        if (customFormulas["0:12"]) customFormulas["0:12"] = rwM;
        if (fieldFormulas.jc_equiv_days) fieldFormulas.jc_equiv_days = rwM;
        if (semanticFormulas.jc_equiv_days) semanticFormulas.jc_equiv_days = rewriteLegacyJcSemanticRefs_(rawMSem);
      }
    }

    const rawAHA1 = customFormulas["0:33"] || fieldFormulas.direct_costs || "";
    const rawAHSem = semanticFormulas.direct_costs || "";
    if (rawAHA1 || rawAHSem) {
      const prevAH = String(rawAHA1).replace(/\s+/g, "").toUpperCase();
      const isDefaultAH =
        !prevAH ||
        prevAH === `=IF(K${sheetRow}+Q${sheetRow}+U${sheetRow}=0,"",K${sheetRow}+Q${sheetRow}+U${sheetRow})` ||
        prevAH === `=IF(K${sheetRow}+Q${sheetRow}=0,"",K${sheetRow}+Q${sheetRow})`;
      if (isDefaultAH) {
        if (customFormulas["0:33"]) customFormulas["0:33"] = canonicalAH;
        if (fieldFormulas.direct_costs) fieldFormulas.direct_costs = canonicalAH;
        if (semanticFormulas.direct_costs) {
          semanticFormulas.direct_costs = '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs})';
        }
      } else {
        const rwAH = rewriteLegacyJcA1Refs_(rawAHA1);
        if (customFormulas["0:33"]) customFormulas["0:33"] = rwAH;
        if (fieldFormulas.direct_costs) fieldFormulas.direct_costs = rwAH;
        if (semanticFormulas.direct_costs) semanticFormulas.direct_costs = rewriteLegacyJcSemanticRefs_(rawAHSem);
      }
    }
  }

  for (const [k, v] of Object.entries(customFormulas)) {
    if (typeof v === "string" && v.trim().startsWith("=")) {
      customFormulas[k] = rewriteLegacyJcA1Refs_(v);
    }
  }
  for (const [k, v] of Object.entries(fieldFormulas)) {
    if (typeof v === "string" && v.trim().startsWith("=")) {
      fieldFormulas[k] = rewriteLegacyJcA1Refs_(v);
    }
  }
  for (const [k, v] of Object.entries(semanticFormulas)) {
    if (typeof v === "string" && v.trim().startsWith("=")) {
      semanticFormulas[k] = rewriteLegacyJcSemanticRefs_(v);
    }
  }

  // Keep raw_scalars synced for unified revenue/start_date/end_date/likelihood_pct if stored in raw_scalars
  if (rawScalars["32"] !== undefined || rawScalars["0:32"] !== undefined) {
    if (isNonEmptyVal_(next.revenue)) rawScalars["32"] = String(next.revenue);
  }
  if (rawScalars["37"] !== undefined && isNonEmptyVal_(next.start_date)) {
    rawScalars["37"] = String(next.start_date);
  }
  if (rawScalars["38"] !== undefined && isNonEmptyVal_(next.end_date)) {
    rawScalars["38"] = String(next.end_date);
  }
  if (rawScalars["39"] !== undefined && isNonEmptyVal_(next.likelihood_pct)) {
    rawScalars["39"] = String(next.likelihood_pct);
  }

  next.custom_formulas = customFormulas;
  next.field_formulas = fieldFormulas;
  next.semantic_formulas = semanticFormulas;
  next.raw_scalars = rawScalars;
  return next;
}

function buildPeerData_(jobs, invoices, expenses, retainerPeriods) {
  const jobsById = new Map();
  const periodsById = new Map();
  const invsById = new Map();
  const expsById = new Map();
  const invByOrderByJobId = new Map();
  const expByOrderByJobId = new Map();

  for (const j of jobs) jobsById.set(j.id, j);
  for (const p of retainerPeriods) periodsById.set(p.id, p);
  for (const i of invoices) {
    invsById.set(i.id, i);
    if (!invByOrderByJobId.has(i.job_id)) invByOrderByJobId.set(i.job_id, new Map());
    const ord = Number.isInteger(Number(i.slot_order)) && Number(i.slot_order) >= 0 ? Number(i.slot_order) : invByOrderByJobId.get(i.job_id).size;
    invByOrderByJobId.get(i.job_id).set(ord, i);
  }
  for (const e of expenses) {
    expsById.set(e.id, e);
    if (!expByOrderByJobId.has(e.job_id)) expByOrderByJobId.set(e.job_id, new Map());
    const ord = Number.isInteger(Number(e.slot_order)) && Number(e.slot_order) >= 0 ? Number(e.slot_order) : expByOrderByJobId.get(e.job_id).size;
    expByOrderByJobId.get(e.job_id).set(ord, e);
  }

  return { jobsById, periodsById, invsById, expsById, invByOrderByJobId, expByOrderByJobId };
}

function patchCrmCompControlsForPhase1_(crmCompControls) {
  if (!crmCompControls || typeof crmCompControls !== "object") return { next: crmCompControls, changes: [] };
  const next = cloneJson_(crmCompControls);
  const changes = [];
  const headerRows = Array.isArray(next.headerRows) ? next.headerRows : [];
  if (headerRows[4] && Array.isArray(headerRows[4])) {
    for (const idx of CRM_COMP_LEGACY_JC_HEADER_INDICES) {
      if (String(headerRows[4][idx] || "").trim() !== "") {
        changes.push({ row: 5, col0: idx, before: headerRows[4][idx], after: "" });
        headerRows[4][idx] = "";
      }
    }
  }
  if (headerRows[3] && Array.isArray(headerRows[3])) {
    for (const idx of CRM_COMP_UNIFIED_IGNORE_INDICES) {
      if (String(headerRows[3][idx] || "").trim() !== "") {
        changes.push({ row: 4, col0: idx, before: headerRows[3][idx], after: "" });
        headerRows[3][idx] = "";
      }
    }
    for (const idx of CRM_COMP_DIRECT_COST_IGNORE_INDICES) {
      if (String(headerRows[3][idx] || "").trim() !== "Ignore") {
        changes.push({ row: 4, col0: idx, before: headerRows[3][idx] || "", after: "Ignore" });
        headerRows[3][idx] = "Ignore";
      }
    }
  }
  next.headerRows = headerRows;
  return { next, changes };
}

function patchTabHeadersForPhase1_(tabHeadersObj) {
  if (!tabHeadersObj || typeof tabHeadersObj !== "object") return { next: tabHeadersObj, changedTabs: [] };
  const next = cloneJson_(tabHeadersObj);
  const changedTabs = [];
  for (const tabName of ["Confirmed", "Pipeline"]) {
    const arr = Array.isArray(next[tabName]) ? next[tabName] : null;
    if (!arr) continue;
    let tabChanged = false;
    for (const c0 of RETIRED_COL0_INDICES) {
      if (c0 < arr.length && String(arr[c0] || "").trim() !== "") {
        arr[c0] = "";
        tabChanged = true;
      }
    }
    if (tabChanged) changedTabs.push(tabName);
  }
  return { next, changedTabs };
}

async function main() {
  const args = process.argv.slice(2);
  const applyMode = args.includes("--apply");

  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }

  console.log(`\n==================================================================`);
  console.log(`PULSE PHASE 1 BTB UNIFICATION [${applyMode ? "APPLY MODE - LIVE WRITES" : "DRY-RUN MODE - READ ONLY"}]`);
  console.log(`Client: ${BTB_CLIENT_NAME} (${BTB_CLIENT_ID})`);
  console.log(`==================================================================\n`);

  const supabase = getSupabaseAdmin();
  const ctx = await resolveSupabaseSheetContext({ clientId: BTB_CLIENT_ID, clientName: BTB_CLIENT_NAME });
  if (!ctx) throw new Error(`Unable to resolve sheet context for ${BTB_CLIENT_NAME}`);

  // 1. Load full relational inputs from Supabase
  const preInputs = await loadPureRelationalInputs(supabase, BTB_CLIENT_ID);
  const activeJobs = (preInputs.jobs || []).filter((j) => j.is_deleted !== true);
  console.log(`Loaded ${activeJobs.length} active BTB jobs (Confirmed=${activeJobs.filter((j) => j.tab_type === "confirmed").length}, Pipeline=${activeJobs.filter((j) => j.tab_type === "pipeline").length}).`);

  // 2. Transform every active job cleanly in memory
  const postJobs = activeJobs.map((j) => transformBtbJobToPhase1_(j));
  const prePeer = buildPeerData_(activeJobs, preInputs.invoices || [], preInputs.expenses || [], preInputs.retainerPeriods || []);
  const postPeer = buildPeerData_(postJobs, preInputs.invoices || [], preInputs.expenses || [], preInputs.retainerPeriods || []);

  // Re-evaluate semantic formulas pre and post across all jobs
  const evalPreJobs = activeJobs.map((j) => {
    const jInvs = (preInputs.invoices || []).filter((i) => i.job_id === j.id);
    const jExps = (preInputs.expenses || []).filter((e) => e.job_id === j.id);
    const jPers = (preInputs.retainerPeriods || []).filter((p) => p.job_id === j.id);
    return evaluateJobSemanticFormulasInMemory({
      job: j,
      invoices: jInvs,
      expenses: jExps,
      retainerPeriods: jPers,
      tenantKeyInfo: preInputs.tenantKeyInfo,
      peerData: prePeer,
    }).job;
  });

  const evalPostJobs = postJobs.map((j) => {
    const jInvs = (preInputs.invoices || []).filter((i) => i.job_id === j.id);
    const jExps = (preInputs.expenses || []).filter((e) => e.job_id === j.id);
    const jPers = (preInputs.retainerPeriods || []).filter((p) => p.job_id === j.id);
    return evaluateJobSemanticFormulasInMemory({
      job: j,
      invoices: jInvs,
      expenses: jExps,
      retainerPeriods: jPers,
      tenantKeyInfo: preInputs.tenantKeyInfo,
      peerData: postPeer,
    }).job;
  });

  // 3. Per-job scalar parity verification across all 151 jobs
  const scalarDiffs = [];
  const customMigrated = [];
  let billMatchedCount = 0;

  for (let idx = 0; idx < evalPreJobs.length; idx++) {
    const pre = evalPreJobs[idx];
    const post = evalPostJobs[idx];
    if (post.extra_fields?._matchContractorToBills || /@\{exp\./.test(String(post.semantic_formulas?.jc_contractor_costs || ""))) {
      billMatchedCount++;
    }
    if (pre.custom_formulas?.["0:8"] && post.custom_formulas?.["0:32"]) {
      customMigrated.push({
        tab: pre.tab_type,
        row: pre.sheet_row_num,
        jobName: pre.job_name,
        beforeI: pre.custom_formulas["0:8"],
        afterAG: post.custom_formulas["0:32"],
      });
    }

    const preRev = toNumStrict_(isNonEmptyVal_(pre.jc_job_revenue) ? pre.jc_job_revenue : pre.revenue);
    const postRev = toNumStrict_(post.revenue);
    if (Math.abs(preRev - postRev) > 0.005) {
      scalarDiffs.push({ id: pre.id, row: pre.sheet_row_num, tab: pre.tab_type, field: "revenue", pre: preRev, post: postRev });
    }
    const preStart = isNonEmptyVal_(pre.jc_start_date) ? pre.jc_start_date : pre.start_date;
    if (!datesMatch_(preStart, post.start_date)) {
      scalarDiffs.push({ id: pre.id, row: pre.sheet_row_num, tab: pre.tab_type, field: "start_date", pre: preStart, post: post.start_date });
    }
    const preEnd = isNonEmptyVal_(pre.jc_end_date) ? pre.jc_end_date : pre.end_date;
    if (!datesMatch_(preEnd, post.end_date)) {
      scalarDiffs.push({ id: pre.id, row: pre.sheet_row_num, tab: pre.tab_type, field: "end_date", pre: preEnd, post: post.end_date });
    }
    for (const numField of ["direct_costs", "jc_contractor_costs", "jc_equiv_days", "jc_equiv_contractor_costs", "jc_contractor_costs_check", "jc_external_costs", "recharged_expenses", "likelihood_pct"]) {
      const a = toNumStrict_(pre[numField]);
      const b = toNumStrict_(post[numField]);
      if (Math.abs(a - b) > 0.005) {
        scalarDiffs.push({ id: pre.id, row: pre.sheet_row_num, tab: pre.tab_type, field: numField, pre: a, post: b });
      }
    }
  }

  console.log(`Per-job checks: ${evalPreJobs.length} jobs evaluated, ${billMatchedCount} bill-linked contractor rows preserved.`);
  console.log(`Migrated Col I -> Col AG custom formulas (${customMigrated.length}):`);
  for (const m of customMigrated) {
    console.log(`  - [${m.tab} row ${m.row}] ${m.jobName}: "${m.beforeI}" -> "${m.afterAG}"`);
  }
  console.log(`Per-job scalar diffs: ${scalarDiffs.length}`);
  if (scalarDiffs.length > 0) {
    console.error("FAIL scalar diffs:", scalarDiffs.slice(0, 10));
    process.exitCode = 1;
    return;
  }

  // 4. Full 36-month Pure Relational rollup parity comparison (pre vs post)
  const asOfIso = preInputs.existingRollups?.[0]?.updated_at
    ? String(preInputs.existingRollups[0].updated_at).slice(0, 10)
    : undefined;
  const preCalc = runPureRelationalCalculation({ ...preInputs, jobs: evalPreJobs }, { asOfDate: asOfIso });
  const postCalc = runPureRelationalCalculation({ ...preInputs, jobs: evalPostJobs }, { asOfDate: asOfIso });

  let maxRollupDelta = 0;
  let worstMetric = null;
  const preRollups = preCalc.calcsRollups || [];
  const postRollups = postCalc.calcsRollups || [];
  for (let m = 0; m < Math.max(preRollups.length, postRollups.length); m++) {
    const rA = preRollups[m] || {};
    const rB = postRollups[m] || {};
    for (const key of Object.keys(rA)) {
      if (typeof rA[key] !== "number" && typeof rB[key] !== "number") continue;
      const d = Math.abs((Number(rA[key]) || 0) - (Number(rB[key]) || 0));
      if (d > maxRollupDelta) {
        maxRollupDelta = d;
        worstMetric = { monthIndex: m, ym: rA.ym, key, pre: rA[key], post: rB[key] };
      }
    }
  }
  console.log(`36-month rollup parity max delta: £${maxRollupDelta.toFixed(6)}${worstMetric ? ` (${worstMetric.ym} ${worstMetric.key})` : ""}`);
  if (maxRollupDelta > 1e-6) {
    console.error("FAIL 36-month rollup delta exceeded 1e-6:", worstMetric);
    process.exitCode = 1;
    return;
  }

  // 5. Inspect crm_comp_controls and clients.metadata.relational_jobs_state.tabHeaders
  const connCfg = await loadTenantConnectorConfig(BTB_CLIENT_ID, { supabase });
  const { next: nextCrmCompControls, changes: crmCompChanges } = patchCrmCompControlsForPhase1_(connCfg?.crm_comp_controls);
  console.log(`crm_comp_controls pending updates (${crmCompChanges.length}):`);
  for (const ch of crmCompChanges) {
    console.log(`  - Header Row ${ch.row} col0=${ch.col0} (${colIdx0ToLetter(ch.col0)}): "${ch.before}" -> "${ch.after}"`);
  }

  const { data: clientRow, error: clientRowErr } = await supabase
    .from("clients")
    .select("id, client_name, client_sheet_id, metadata")
    .eq("id", BTB_CLIENT_ID)
    .single();
  if (clientRowErr) throw clientRowErr;
  const rawMeta = clientRow?.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
  const relState = rawMeta?.relational_jobs_state && typeof rawMeta.relational_jobs_state === "object" ? rawMeta.relational_jobs_state : {};
  const { next: nextTabHeaders, changedTabs: changedHeaderTabs } = patchTabHeadersForPhase1_(relState.tabHeaders);
  console.log(`clients.metadata.relational_jobs_state.tabHeaders pending cleanup tabs: ${changedHeaderTabs.join(", ") || "(none)"}`);

  // 6. Read live Google Sheet (read-only) to report legacy cells & direct migrations on apply
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) throw new Error("Primary Google Service Account rawSheets client unavailable.");
  const sheetId = clientRow.client_sheet_id;
  if (!sheetId) throw new Error(`Client "${BTB_CLIENT_NAME}" has no client_sheet_id.`);

  const metaResp = await withRetry(() =>
    rawSheets.spreadsheets.get({
      spreadsheetId: sheetId,
      includeGridData: false,
      fields: "sheets(properties(sheetId,title,gridProperties))",
    })
  );
  const sheetPropsByName = new Map();
  for (const sh of metaResp.data?.sheets || []) {
    if (sh?.properties?.title) sheetPropsByName.set(sh.properties.title, sh.properties);
  }

  const [formulaRangesResp, displayRangesResp] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["Confirmed!A1:AO300", "Pipeline!A1:AO300"],
        valueRenderOption: "FORMULA",
      })
    ),
    withRetry(() =>
      rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["Confirmed!A1:AO300", "Pipeline!A1:AO300"],
        valueRenderOption: "FORMATTED_VALUE",
      })
    ),
  ]);

  const formulaRanges = formulaRangesResp.data?.valueRanges || [];
  const displayRanges = displayRangesResp.data?.valueRanges || [];

  // Map transformed jobs by (tab_type, sheet_row_num) for custom AG formula lookup
  const postJobByTabRow = new Map();
  for (const j of evalPostJobs) {
    if (j.tab_type && j.sheet_row_num) {
      postJobByTabRow.set(`${j.tab_type}:${Number(j.sheet_row_num)}`, j);
    }
  }

  const sheetValueUpdatesByTab = new Map();
  for (let i = 0; i < 2; i++) {
    const tabName = i === 0 ? "Confirmed" : "Pipeline";
    const tabType = i === 0 ? "confirmed" : "pipeline";
    const fGrid = formulaRanges[i]?.values || [];
    const dGrid = displayRanges[i]?.values || [];
    const maxR = Math.max(fGrid.length, dGrid.length);
    const tabUpdates = [];
    let legacyCellsToClear = 0;
    let mirrorCellsToFlatten = 0;
    let activeFormulasToRewrite = 0;

    for (let r0 = 0; r0 < maxR; r0++) {
      const fRow = fGrid[r0] || [];
      const dRow = dGrid[r0] || [];
      const sheetRow1 = r0 + 1;

      for (const c0 of RETIRED_COL0_INDICES) {
        if (c0 < fRow.length && isNonEmptyVal_(fRow[c0])) {
          legacyCellsToClear++;
          tabUpdates.push({ range: `${tabName}!${colIdx0ToLetter(c0)}${sheetRow1}`, values: [[""]] });
        }
      }

      if (r0 === 0) continue; // Header row only clears retired headers above
      const postJob = postJobByTabRow.get(`${tabType}:${sheetRow1}`) || null;

      // Replace legacy mirror formulas on AG (32), AL (37), AM (38), AN (39)
      for (const [c0, legacyC0, legacyLetter, mirrorMatcher] of [
        [32, 8, "I", "revenue"],
        [37, 5, "F", "start_date"],
        [38, 6, "G", "end_date"],
        [39, 9, "J", "likelihood_pct"],
      ]) {
        const curF = String(fRow[c0] ?? "").trim();
        if (c0 === 32 && postJob?.custom_formulas?.["0:32"]) {
          const targetF = String(postJob.custom_formulas["0:32"]).trim();
          if (curF !== targetF) {
            mirrorCellsToFlatten++;
            tabUpdates.push({ range: `${tabName}!AG${sheetRow1}`, values: [[targetF]] });
          }
          continue;
        }
        if (curF.startsWith("=") && isSimpleMirrorFormulaForField_(curF, legacyLetter, sheetRow1)) {
          const dispVal = isNonEmptyVal_(dRow[c0]) ? dRow[c0] : (dRow[legacyC0] ?? "");
          mirrorCellsToFlatten++;
          tabUpdates.push({
            range: `${tabName}!${colIdx0ToLetter(c0)}${sheetRow1}`,
            values: [[dispVal]],
          });
        }
      }

      // Rewrite M{r} (=I{r}/KeyInfo!$D$12 -> =AG{r}/KeyInfo!$D$12)
      const curM = String(fRow[12] ?? "").trim();
      const normM = curM.replace(/\s+/g, "").toUpperCase();
      if (normM === `=I${sheetRow1}/KEYINFO!$D$12`) {
        activeFormulasToRewrite++;
        tabUpdates.push({ range: `${tabName}!M${sheetRow1}`, values: [[`=AG${sheetRow1}/KeyInfo!$D$12`]] });
      }

      // Rewrite AH{r} (=if(K{r}+Q{r}+U{r}=0,"",K{r}+Q{r}+U{r}) -> =if(K{r}+Q{r}=0,"",K{r}+Q{r}))
      const curAH = String(fRow[33] ?? "").trim();
      const normAH = curAH.replace(/\s+/g, "").toUpperCase();
      if (normAH === `=IF(K${sheetRow1}+Q${sheetRow1}+U${sheetRow1}=0,"",K${sheetRow1}+Q${sheetRow1}+U${sheetRow1})`) {
        activeFormulasToRewrite++;
        tabUpdates.push({
          range: `${tabName}!AH${sheetRow1}`,
          values: [[`=if(K${sheetRow1}+Q${sheetRow1}=0,"",K${sheetRow1}+Q${sheetRow1})`]],
        });
      }
    }

    sheetValueUpdatesByTab.set(tabName, tabUpdates);
    console.log(
      `Google Sheet [${tabName}]: ${maxR} rows scanned — clear ${legacyCellsToClear} retired cells, replace ${mirrorCellsToFlatten} mirror formulas, rewrite ${activeFormulasToRewrite} M/AH formulas (${tabUpdates.length} total cell updates).`
    );
  }

  if (!applyMode) {
    console.log(`\nDRY-RUN PASSED: 0 scalar diffs across ${evalPreJobs.length}/${evalPreJobs.length} jobs, max 36-month delta £${maxRollupDelta.toFixed(6)}.`);
    console.log(`No writes were made. Deploy v2.840 to Vercel first, then run with --apply.`);
    return;
  }

  // ============================================================================
  // LIVE APPLY PHASE (under client sheet bridge lock, released before pushSupabaseClientToSheet)
  // ============================================================================
  await withClientSheetBridgeLock(
    BTB_CLIENT_NAME,
    async () => {
      console.log("\n[APPLY] Acquired client sheet bridge lock. Persisting Supabase & Sheet updates...");

      // 1. Update pulse_jobs in chunks
      const CHUNK = 50;
      for (let i = 0; i < evalPostJobs.length; i += CHUNK) {
        const slice = evalPostJobs.slice(i, i + CHUNK).map((j) => {
          const payload = { id: j.id };
          payload.revenue = j.revenue;
          payload.start_date = j.start_date;
          payload.end_date = j.end_date;
          payload.likelihood_pct = j.likelihood_pct;
          for (const rf of RETIRED_JC_SQL_FIELDS) payload[rf] = null;
          payload.custom_formulas = j.custom_formulas;
          payload.field_formulas = j.field_formulas;
          payload.semantic_formulas = j.semantic_formulas;
          payload.raw_scalars = j.raw_scalars;
          return payload;
        });
        for (const item of slice) {
          const { id, ...patch } = item;
          const { error: uErr } = await supabase
            .from("pulse_jobs")
            .update(patch)
            .eq("id", id)
            .eq("client_id", BTB_CLIENT_ID);
          if (uErr) throw uErr;
        }
      }
      console.log(`[APPLY] Updated ${evalPostJobs.length} pulse_jobs rows.`);

      // 2. Patch crm_comp_controls
      if (crmCompChanges.length > 0) {
        await patchTenantConnectorConfig(BTB_CLIENT_ID, { crm_comp_controls: nextCrmCompControls }, { supabase });
        console.log(`[APPLY] Updated crm_comp_controls (${crmCompChanges.length} cells).`);
      }

      // 3. Patch clients.metadata.relational_jobs_state.tabHeaders
      if (changedHeaderTabs.length > 0) {
        const nextMeta = {
          ...rawMeta,
          relational_jobs_state: {
            ...relState,
            tabHeaders: nextTabHeaders,
          },
        };
        const { error: mErr } = await supabase
          .from("clients")
          .update({ metadata: nextMeta })
          .eq("id", BTB_CLIENT_ID);
        if (mErr) throw mErr;
        console.log(`[APPLY] Updated relational_jobs_state.tabHeaders for ${changedHeaderTabs.join(", ")}.`);
      }

      // 4. Recalculate rollups & financial statements in Supabase
      await recalculateClientPureRelational({
        clientId: BTB_CLIENT_ID,
        clientName: BTB_CLIENT_NAME,
        persist: true,
        forceRefreshHeaders: true,
      });
      console.log(`[APPLY] Pure relational recalculation persisted.`);

      // 5. Clear retired columns, flatten AG/AL/AM/AN mirror formulas, and rewrite M/AH formulas directly in Google Sheet
      const allValueUpdates = [];
      for (const tabUpdates of sheetValueUpdatesByTab.values()) {
        allValueUpdates.push(...tabUpdates);
      }
      const VALUE_CHUNK = 500;
      for (let i = 0; i < allValueUpdates.length; i += VALUE_CHUNK) {
        const dataSlice = allValueUpdates.slice(i, i + VALUE_CHUNK);
        await withRetry(() =>
          rawSheets.spreadsheets.values.batchUpdate({
            spreadsheetId: sheetId,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: dataSlice,
            },
          })
        );
      }
      console.log(`[APPLY] Applied ${allValueUpdates.length} Sheet value/formula updates.`);

      // 6. Hide retired columns F:J (5..10) & S:AD (18..30) on Confirmed & Pipeline in Google Sheet
      const hideRequests = [];
      for (const tabName of ["Confirmed", "Pipeline"]) {
        const props = sheetPropsByName.get(tabName);
        if (!props || props.sheetId === undefined) continue;
        for (const [startIndex, endIndex] of [
          [5, 10],
          [18, 30],
        ]) {
          hideRequests.push({
            updateDimensionProperties: {
              range: {
                sheetId: props.sheetId,
                dimension: "COLUMNS",
                startIndex,
                endIndex,
              },
              properties: { hiddenByUser: true },
              fields: "hiddenByUser",
            },
          });
        }
      }
      if (hideRequests.length > 0) {
        await withRetry(() =>
          rawSheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetId,
            requestBody: { requests: hideRequests },
          })
        );
        console.log(`[APPLY] Applied column hiding (F:J and S:AD) on Confirmed & Pipeline.`);
      }
    },
    { ttlSecs: 120, maxWaitMs: 30000 }
  );

  // 7. Re-anchor bridge & verify parity outside withClientSheetBridgeLock (pushSupabaseClientToSheet acquires its own lock)
  await pushSupabaseClientToSheet(BTB_CLIENT_NAME, {
    tabNames: ["Confirmed", "Pipeline"],
    waitForLockMs: 30000,
  });
  console.log(`[APPLY] Pushed Supabase state to Google Sheet Confirmed & Pipeline.`);

  const parity = await verifyBridgedClientsParity({ clientName: BTB_CLIENT_NAME });
  console.log(`[APPLY] Bridge parity check:`, JSON.stringify(parity));

  const errResp = await withRetry(() =>
    rawSheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: "ErrorCheck!A1:B4",
    })
  );
  console.log(`[APPLY] ErrorCheck!A1:B4:`, JSON.stringify(errResp.data?.values || []));
}

main()
  .catch((err) => {
    console.error("FATAL:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch {
      // ignore redis close error
    }
  });
