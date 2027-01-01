/**
 * ============================================================================
 * PULSE CLI — BACKFILL UNIFIED DUAL DIRECT COSTS (WAVE 10 / MIGRATION 0096)
 * ============================================================================
 * Migrates active tenants from legacy `direct_costs_mode` / `job_costing_style`
 * to unified `use_direct_contractor_costs`, `use_direct_passthrough_costs`,
 * and high-precision `job_costing_pct` (`NUMERIC(12,8)`).
 *
 * Strictly defaults to `--dry-run` (0 Supabase writes, 0 Google Sheet writes).
 * Pass `--apply` only after Migration 0096 is applied in Supabase AND
 * approved by the user (`APPTEST` first per `AGENTS.md` Rule 8!).
 *
 * Approved 13-client matrix:
 *   - Beyond the Blueprint: Yes / Yes, job_costing_pct = 2000/2750 (0.72727273)
 *   - Ayefour Design: No / Yes, 0% (jobs, retainers, NBtoFind & CRM -> pass-through)
 *   - Orinoco Communications (Option A): Yes / No, 0%, jobs & Capsule CRM ->
 *     contractor, clear "327 - Project Location Hire" from passthrough_categories,
 *     keep "Project Location Hire" in accounting_category_mappings.otherCostOfSale
 *   - Advance Online, Get Better, Measurable Marketing Consultancy: No / No, 0%
 *   - All other active clients with DC jobs: Yes / No, 0%
 *
 * Usage:
 *   node --env-file=.env.local scripts/backfill-unified-direct-costs.mjs --all
 *   node --env-file=.env.local scripts/backfill-unified-direct-costs.mjs --client "APPTEST" --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { classifyExpenseCostCategoryFromCoa } from "../utils/directCostCategoryHelper.js";
import { isActiveClientRow } from "../utils/helpers.js";
import { WAVE10_TEMPLATE_VERSION } from "../services/calcEngine/wave10DirectCostsVersion.js";
import { buildWave10JobRowFormulas } from "../services/sheetBridge/wave10SheetFormulas.js";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  for (const fp of [path.join(process.cwd(), ".env.local"), path.join(process.cwd(), "pulse-management-system", ".env.local")]) {
    if (!fs.existsSync(fp)) continue;
    for (const line of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[k]) process.env[k] = v;
    }
    break;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, all: false, client: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--all") opts.all = true;
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

const ZERO_DC_NO_NO_CLIENTS = new Set([
  "advance online",
  "get better",
  "measurable marketing consultancy",
]);

function isFormulaStr(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function isLegacyDayRateColKFormula(f) {
  if (!isFormulaStr(f)) return false;
  const s = f.trim().replace(/\s+/g, "").toLowerCase();
  return /^=m\d+\*keyinfo!\$?d\$?13$/.test(s) || /^=@\{job\.jc_equiv_days\}\*@\{keyinfo\.contractor_day_rate\}$/.test(s);
}

function isLegacySumAhFormula(f) {
  if (!isFormulaStr(f)) return false;
  const s = f.trim().replace(/\s+/g, "").toLowerCase();
  return /k\d+\+.*q\d+/.test(s) || /@\{job\.jc_contractor_costs\}.*\+.*@\{job\.jc_external_costs\}/.test(s);
}

function isZeroPctStr(raw) {
  if (raw === null || raw === undefined || raw === "") return true;
  const s = String(raw).replace(/%/g, "").trim();
  if (!s) return true;
  const n = Number(s);
  return !Number.isFinite(n) || Math.abs(n) <= 1e-9;
}

function planClientMigration(tki, jobs, exps, accDcById, retSeries, retTiers, nbRow, layoutRows) {
  const nameLower = String(tki.client_name || "").trim().toLowerCase();
  const alreadyMigrated = Boolean(tki.key_info_extra?.wave10DirectCostsMigrated);
  const isLegacyJc = String(tki.job_costing_style || "").trim().toLowerCase() === "jobcosting";
  const isIncome = String(tki.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isLegacyPt = isIncome || String(tki.direct_costs_mode || "Contractors").trim().toLowerCase() === "pass-through";
  const dcJobs = jobs.filter(
    (j) =>
      Math.abs(Number(j.direct_costs) || 0) > 0.005 ||
      Math.abs(Number(j.jc_contractor_costs) || 0) > 0.005 ||
      Math.abs(Number(j.jc_external_costs) || 0) > 0.005
  );

  let useContr = "Yes";
  let usePt = "No";
  let jcPct = 0;
  let defaultJobBucket = "contractor";
  let note = "";

  if (isLegacyJc) {
    useContr = "Yes";
    usePt = "Yes";
    const std = Number(tki.standard_charge_out_rate || 0);
    const con = Number(tki.contractor_day_rate || 0);
    jcPct = std > 0 && con > 0 ? Math.round((con / std) * 1e8) / 1e8 : Number(tki.job_costing_pct || 0);
    note = `JobCosting -> dual Yes/Yes, pct=${con}/${std} (${jcPct})`;
  } else if (nameLower === "orinoco communications") {
    useContr = "Yes";
    usePt = "No";
    jcPct = 0;
    defaultJobBucket = "contractor";
    note = "Option A: Yes/No, clear 327 from passthrough_categories, keep in otherCostOfSale, CRM -> directContractorCosts";
  } else if (isLegacyPt) {
    useContr = "No";
    usePt = "Yes";
    jcPct = 0;
    defaultJobBucket = "passthrough";
    note = "Pass-through -> No/Yes, jobs/retainers/NBtoFind/CRM -> pass-through";
  } else if (ZERO_DC_NO_NO_CLIENTS.has(nameLower) || (dcJobs.length === 0 && (tki.passthrough_categories || []).length === 0 && !isLegacyJc)) {
    useContr = "No";
    usePt = "No";
    jcPct = 0;
    note = "0 DC jobs -> No/No (monthly Outgoings contractor_categories untouched)";
  } else {
    useContr = "Yes";
    usePt = "No";
    jcPct = 0;
    defaultJobBucket = "contractor";
    note = "Contractors -> Yes/No, 0%";
  }

  // Orinoco CoA cleanup
  let nextPtCats = Array.isArray(tki.passthrough_categories) ? [...tki.passthrough_categories] : [];
  let nextAccMappings = tki.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
    ? JSON.parse(JSON.stringify(tki.accounting_category_mappings))
    : {};
  if (nameLower === "orinoco communications") {
    nextPtCats = nextPtCats.filter((c) => !/327\s*-\s*project location hire/i.test(String(c)));
    const otherCos = Array.isArray(nextAccMappings.otherCostOfSale) ? [...nextAccMappings.otherCostOfSale] : [];
    if (!otherCos.some((c) => /project location hire/i.test(String(c)))) {
      otherCos.push("Project Location Hire");
    }
    nextAccMappings.otherCostOfSale = otherCos;
  }

  // CRM mapping migration
  const rawCrm = tki.crm_field_mappings && typeof tki.crm_field_mappings === "object" ? { ...tki.crm_field_mappings } : {};
  let crmAction = "none";
  if (rawCrm.directCosts && typeof rawCrm.directCosts === "object" && String(rawCrm.directCosts.crmField || "").trim()) {
    const targetKey = defaultJobBucket === "passthrough" ? "directPassthroughCosts" : "directContractorCosts";
    if (!alreadyMigrated || !rawCrm[targetKey]?.crmField) {
      rawCrm[targetKey] = { ...rawCrm.directCosts };
      crmAction = `directCosts ("${rawCrm.directCosts.crmField}") -> ${targetKey}`;
    } else {
      crmAction = `already mapped (${targetKey})`;
    }
  }

  // Job row patches (values, opt-outs, and formula migrations)
  const jobPatches = [];
  let optOutCount = 0;
  let formulaRewrites = 0;
  let movedAhFormulas = 0;
  const targetColKey = defaultJobBucket === "passthrough" ? "0:16" : "0:10";
  const targetFieldKey = defaultJobBucket === "passthrough" ? "jc_external_costs" : "jc_contractor_costs";

  for (const j of jobs) {
    const cf = j.custom_formulas && typeof j.custom_formulas === "object" ? { ...j.custom_formulas } : {};
    const ff = j.field_formulas && typeof j.field_formulas === "object" ? { ...j.field_formulas } : {};
    const sf = j.semantic_formulas && typeof j.semantic_formulas === "object" ? { ...j.semantic_formulas } : {};
    const extra = j.extra_fields && typeof j.extra_fields === "object" ? { ...j.extra_fields } : {};
    const rowNum = Number(j.sheet_row_num) || 2;
    const rowF = buildWave10JobRowFormulas(rowNum);
    let dirty = false;
    const update = {};

    if (isLegacyJc) {
      const kForm = cf["0:10"] || cf["10"] || ff.jc_contractor_costs || sf.jc_contractor_costs || "";
      const hasColKFormula = isFormulaStr(kForm);
      const isNullK = j.jc_contractor_costs === null || j.jc_contractor_costs === undefined;

      // Preserve 24 cleared-Col-K opt-out jobs at £0
      if (!alreadyMigrated && isNullK && !hasColKFormula) {
        if (j.job_costing_opt_out !== true || extra.job_costing_opt_out !== true) {
          update.job_costing_opt_out = true;
          extra.job_costing_opt_out = true;
          update.extra_fields = extra;
          optOutCount++;
          dirty = true;
        }
      }

      // Rewrite legacy day-rate formulas -> job_costing_pct formulas; keep custom formulas (=BY173) intact
      let cfDirty = false;
      let ffDirty = false;
      let sfDirty = false;
      if (isLegacyDayRateColKFormula(cf["0:10"])) {
        cf["0:10"] = rowF.autoContractorFormula;
        cfDirty = true;
        formulaRewrites++;
      }
      if (isLegacyDayRateColKFormula(cf["10"])) {
        cf["10"] = rowF.autoContractorFormula;
        cfDirty = true;
      }
      if (isLegacyDayRateColKFormula(ff.jc_contractor_costs)) {
        ff.jc_contractor_costs = rowF.autoContractorFormula;
        ffDirty = true;
      }
      if (isLegacyDayRateColKFormula(sf.jc_contractor_costs)) {
        sf.jc_contractor_costs = "=IF(@{job.revenue}=\"\",\"\",MAX(0,@{job.revenue}-MAX(0,N(@{job.jc_external_costs})))*@{keyinfo.job_costing_pct})";
        sfDirty = true;
      }
      // Repair corrupted Wave 10 KeyInfo!$D$12 semantic formulas compiled as standard_charge_out_rate (2750) instead of job_costing_pct
      let repairedStdRate = false;
      for (const sfKey of ["jc_contractor_costs", "jc_equiv_contractor_costs"]) {
        if (typeof sf[sfKey] === "string" && sf[sfKey].includes("@{keyinfo.standard_charge_out_rate}")) {
          sf[sfKey] = sf[sfKey].replace(/@\{keyinfo\.standard_charge_out_rate\}/g, "@{keyinfo.job_costing_pct}");
          sfDirty = true;
          repairedStdRate = true;
        }
      }
      if (repairedStdRate) {
        if (sf._computed && typeof sf._computed === "object") {
          sf._computed = { ...sf._computed };
          delete sf._computed.jc_equiv_contractor_costs;
          delete sf._computed.jc_contractor_costs_check;
          delete sf._computed.jc_contractor_costs;
        }
        if (sf._exact && typeof sf._exact === "object") {
          sf._exact = { ...sf._exact };
          delete sf._exact.jc_equiv_contractor_costs;
          delete sf._exact.jc_contractor_costs_check;
          delete sf._exact.jc_contractor_costs;
        }
        const revNum = Number(j.revenue) || 0;
        const extNum = Number(j.jc_external_costs) || 0;
        const kFormNorm = String(cf["0:10"] || ff.jc_contractor_costs || "").trim().replace(/\s+/g, "").toLowerCase();
        const isAutoColK =
          kFormNorm === `=if(ag${rowNum}="","",ag${rowNum}*keyinfo!$d$12)` ||
          kFormNorm === `=if(ag${rowNum}="","",max(0,ag${rowNum}-n(q${rowNum}))*keyinfo!$d$12)` ||
          kFormNorm === `=if(ag${rowNum}="","",max(0,ag${rowNum}-max(0,n(q${rowNum})))*keyinfo!$d$12)`;
        if (isAutoColK && jcPct > 0) {
          const fixedK = Math.round(Math.max(0, revNum - Math.max(0, extNum)) * jcPct * 100) / 100;
          update.jc_contractor_costs = fixedK;
          update.direct_costs = Math.round((fixedK + extNum) * 100) / 100;
          formulaRewrites++;
          dirty = true;
        } else if ((j.job_costing_opt_out === true || extra.job_costing_opt_out === true) && !kFormNorm) {
          update.jc_contractor_costs = null;
          update.direct_costs = Math.round(extNum * 100) / 100;
          dirty = true;
        }
      }

      // Delete retired Col M (idx 12) formulas (parent + child offsets) and update N/O/AH
      for (const mk of Object.keys(cf)) {
        if (/^(?:fg:)?\d+:12$|^12$/.test(mk)) {
          delete cf[mk];
          cfDirty = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(ff, "jc_equiv_days")) {
        delete ff.jc_equiv_days;
        ffDirty = true;
      }
      if (Object.prototype.hasOwnProperty.call(sf, "jc_equiv_days")) {
        delete sf.jc_equiv_days;
        sfDirty = true;
      }
      if (sf._child && typeof sf._child === "object") {
        for (const ck of Object.keys(sf._child)) {
          if (/^\d+:12$/.test(ck)) {
            delete sf._child[ck];
            sfDirty = true;
          } else if (typeof sf._child[ck] === "string" && sf._child[ck].includes("@{keyinfo.standard_charge_out_rate}")) {
            sf._child[ck] = sf._child[ck].replaceAll("@{keyinfo.standard_charge_out_rate}", "@{keyinfo.job_costing_pct}");
            sfDirty = true;
          }
        }
      }
      let extraDirty = false;
      for (const ek of Object.keys(extra)) {
        if (/^\d+:12$/.test(ek)) {
          delete extra[ek];
          extraDirty = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(cf, "0:13") && cf["0:13"] !== rowF.equivContractorFormula) {
        cf["0:13"] = rowF.equivContractorFormula;
        cfDirty = true;
      }
      if (Object.prototype.hasOwnProperty.call(cf, "0:14") && cf["0:14"] !== rowF.contractorCheckFormula) {
        cf["0:14"] = rowF.contractorCheckFormula;
        cfDirty = true;
      }
      if (Object.prototype.hasOwnProperty.call(cf, "0:33") && cf["0:33"] !== rowF.totalDirectCostsFormula) {
        cf["0:33"] = rowF.totalDirectCostsFormula;
        cfDirty = true;
      }
      if (cfDirty) { update.custom_formulas = cf; dirty = true; }
      if (ffDirty) { update.field_formulas = ff; dirty = true; }
      if (sfDirty) { update.semantic_formulas = sf; dirty = true; }
      if (extraDirty) { update.extra_fields = extra; dirty = true; }

      // Keep legacy `raw_scalars` mirror synced with repaired K/AH and clear retired Col M (`12`)
      const rs = j.raw_scalars && typeof j.raw_scalars === "object" ? { ...j.raw_scalars } : {};
      let rsDirty = false;
      if (Object.prototype.hasOwnProperty.call(rs, "12")) {
        delete rs["12"];
        rsDirty = true;
      }
      const effK = Object.prototype.hasOwnProperty.call(update, "jc_contractor_costs") ? update.jc_contractor_costs : j.jc_contractor_costs;
      const effDc = Object.prototype.hasOwnProperty.call(update, "direct_costs") ? update.direct_costs : j.direct_costs;
      if (effK === null || effK === undefined) {
        if (Object.prototype.hasOwnProperty.call(rs, "10") && rs["10"] !== "" && rs["10"] !== null) {
          delete rs["10"];
          rsDirty = true;
        }
      } else if (Object.prototype.hasOwnProperty.call(rs, "10") && (!Number.isFinite(Number(rs["10"])) || Math.abs(Number(rs["10"]) - Number(effK)) > 0.01)) {
        rs["10"] = effK;
        rsDirty = true;
      }
      if (effDc !== null && effDc !== undefined && Object.prototype.hasOwnProperty.call(rs, "33") && (!Number.isFinite(Number(rs["33"])) || Math.abs(Number(rs["33"]) - Number(effDc)) > 0.01)) {
        rs["33"] = effDc;
        rsDirty = true;
      }
      if (rsDirty) { update.raw_scalars = rs; dirty = true; }
    } else {
      // Standard client: migrate non-zero direct_costs -> K (contractor) or Q (passthrough)
      const dc = Number(j.direct_costs) || 0;
      const curK = Number(j.jc_contractor_costs) || 0;
      const curQ = Number(j.jc_external_costs) || 0;
      if (!alreadyMigrated && Math.abs(dc) > 0.005) {
        const wantK = defaultJobBucket === "passthrough" ? 0 : dc;
        const wantQ = defaultJobBucket === "passthrough" ? dc : 0;
        if (Math.abs(curK - wantK) > 0.005 || Math.abs(curQ - wantQ) > 0.005 || j.jc_contractor_costs === null || j.jc_external_costs === null) {
          update.jc_contractor_costs = wantK;
          update.jc_external_costs = wantQ;
          dirty = true;
        }
      }

      // Move any user (non-sum) Col AH formula onto K (0:10) or Q (0:16)
      let cfDirty = false;
      let ffDirty = false;
      let sfDirty = false;
      for (const ahKey of ["0:33", "33"]) {
        if (isFormulaStr(cf[ahKey]) && !isLegacySumAhFormula(cf[ahKey])) {
          if (!isFormulaStr(cf[targetColKey])) cf[targetColKey] = cf[ahKey];
          delete cf[ahKey];
          cfDirty = true;
          movedAhFormulas++;
        }
      }
      if (isFormulaStr(ff.direct_costs) && !isLegacySumAhFormula(ff.direct_costs)) {
        if (!isFormulaStr(ff[targetFieldKey])) ff[targetFieldKey] = ff.direct_costs;
        delete ff.direct_costs;
        ffDirty = true;
      }
      if (isFormulaStr(sf.direct_costs) && !isLegacySumAhFormula(sf.direct_costs)) {
        if (!isFormulaStr(sf[targetFieldKey])) sf[targetFieldKey] = sf.direct_costs;
        delete sf.direct_costs;
        sfDirty = true;
      }
      if (cfDirty) { update.custom_formulas = cf; dirty = true; }
      if (ffDirty) { update.field_formulas = ff; dirty = true; }
      if (sfDirty) { update.semantic_formulas = sf; dirty = true; }
    }

    if (dirty) jobPatches.push({ id: j.id, update });
  }

  // Sheet Bridge layout_map sheet_cell_formulas cleanup
  const layoutPatches = [];
  for (const lm of layoutRows || []) {
    const scf = lm.sheet_cell_formulas && typeof lm.sheet_cell_formulas === "object" ? { ...lm.sheet_cell_formulas } : null;
    if (!scf || Object.keys(scf).length === 0) continue;
    const rowNum = Number(lm.sheet_row_num) || 2;
    const rowF = buildWave10JobRowFormulas(rowNum);
    let lmDirty = false;
    if (isLegacyJc) {
      for (const mk of Object.keys(scf)) {
        if (/^(?:fg:)?\d+:12$|^12$/.test(mk)) {
          delete scf[mk];
          lmDirty = true;
          continue;
        }
        const mOff = mk.match(/^(\d+):(10|13|14|33)$/);
        if (!mOff) continue;
        const childOffset = Number(mOff[1]);
        const colIdx = Number(mOff[2]);
        const targetF = childOffset === 0 ? rowF : buildWave10JobRowFormulas(rowNum + childOffset);
        if (colIdx === 10 && isLegacyDayRateColKFormula(scf[mk])) {
          scf[mk] = targetF.autoContractorFormula;
          lmDirty = true;
        } else if (colIdx === 13 && scf[mk] !== targetF.equivContractorFormula) {
          scf[mk] = targetF.equivContractorFormula;
          lmDirty = true;
        } else if (colIdx === 14 && scf[mk] !== targetF.contractorCheckFormula) {
          scf[mk] = targetF.contractorCheckFormula;
          lmDirty = true;
        } else if (colIdx === 33 && scf[mk] !== targetF.totalDirectCostsFormula) {
          scf[mk] = targetF.totalDirectCostsFormula;
          lmDirty = true;
        }
      }
    } else if (isFormulaStr(scf["0:33"]) && !isLegacySumAhFormula(scf["0:33"])) {
      if (!isFormulaStr(scf[targetColKey])) scf[targetColKey] = scf["0:33"];
      delete scf["0:33"];
      lmDirty = true;
    }
    if (lmDirty) layoutPatches.push({ id: lm.id, sheet_cell_formulas: scf });
  }

  // Expense row category patches
  const expPatches = [];
  for (const ex of exps) {
    const acc = accDcById.get(ex.accounting_direct_cost_id);
    const cat = acc
      ? classifyExpenseCostCategoryFromCoa({
          accountName: acc.account_name || "",
          accountCode: acc.account_code || "",
          contractorCategories: tki.contractor_categories || [],
          passthroughCategories: nextPtCats,
          defaultCategory: defaultJobBucket,
        })
      : defaultJobBucket;
    if (!alreadyMigrated || ex.cost_category !== cat) {
      expPatches.push({ id: ex.id, cost_category: cat });
    }
  }

  // Retainer series & rate tiers backfill
  const retSeriesPatches = [];
  for (const rs of retSeries || []) {
    const baseDc = Number(rs.base_direct_costs) || 0;
    const baseC = Number(rs.base_contractor_costs) || 0;
    const baseP = Number(rs.base_passthrough_costs) || 0;
    if (Math.abs(baseDc) > 0.005 && Math.abs(baseC) <= 0.005 && Math.abs(baseP) <= 0.005) {
      retSeriesPatches.push({
        id: rs.id,
        base_contractor_costs: defaultJobBucket === "passthrough" ? 0 : baseDc,
        base_passthrough_costs: defaultJobBucket === "passthrough" ? baseDc : 0,
      });
    }
  }
  const retTierPatches = [];
  for (const rt of retTiers || []) {
    const mDc = Number(rt.monthly_direct_costs) || 0;
    const mC = Number(rt.monthly_contractor_costs) || 0;
    const mP = Number(rt.monthly_passthrough_costs) || 0;
    if (Math.abs(mDc) > 0.005 && Math.abs(mC) <= 0.005 && Math.abs(mP) <= 0.005) {
      retTierPatches.push({
        id: rt.id,
        monthly_contractor_costs: defaultJobBucket === "passthrough" ? 0 : mDc,
        monthly_passthrough_costs: defaultJobBucket === "passthrough" ? mDc : 0,
      });
    }
  }

  // NBtoFind direct_costs_pct backfill (e.g. Ayefour Design 0.04 -> direct_passthrough_costs_pct)
  let nbPatch = null;
  if (nbRow && !isZeroPctStr(nbRow.direct_costs_pct) && isZeroPctStr(nbRow.direct_contractor_costs_pct) && isZeroPctStr(nbRow.direct_passthrough_costs_pct)) {
    const pctVal = String(nbRow.direct_costs_pct).trim();
    nbPatch = {
      id: nbRow.id,
      direct_contractor_costs_pct: defaultJobBucket === "passthrough" ? "0%" : pctVal,
      direct_passthrough_costs_pct: defaultJobBucket === "passthrough" ? pctVal : "0%",
    };
  }

  const prevExtra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? { ...tki.key_info_extra } : {};
  const nextExtra = {
    ...prevExtra,
    use_direct_contractor_costs: useContr,
    use_direct_passthrough_costs: usePt,
    job_costing_pct: jcPct,
    wave10DirectCostsMigrated: true,
    templateVersion: WAVE10_TEMPLATE_VERSION,
    wave10MigratedAt: prevExtra.wave10MigratedAt || new Date().toISOString(),
  };

  return {
    clientName: tki.client_name,
    clientId: tki.client_id,
    alreadyMigrated,
    useContr,
    usePt,
    jcPct,
    note,
    crmAction,
    dcJobsCount: dcJobs.length,
    optOutCount,
    formulaRewrites,
    movedAhFormulas,
    jobPatchCount: jobPatches.length,
    layoutPatchCount: layoutPatches.length,
    expPatchCount: expPatches.length,
    retSeriesPatchCount: retSeriesPatches.length,
    retTierPatchCount: retTierPatches.length,
    nbPatch,
    ptCatsBefore: (tki.passthrough_categories || []).length,
    ptCatsAfter: nextPtCats.length,
    tkiUpdate: {
      use_direct_contractor_costs: useContr,
      use_direct_passthrough_costs: usePt,
      job_costing_pct: jcPct,
      passthrough_categories: nextPtCats,
      accounting_category_mappings: nextAccMappings,
      crm_field_mappings: rawCrm,
      key_info_extra: nextExtra,
    },
    jobPatches,
    layoutPatches,
    expPatches,
    retSeriesPatches,
    retTierPatches,
  };
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.all && !opts.client) {
    console.log("Usage: node --env-file=.env.local scripts/backfill-unified-direct-costs.mjs (--all | --client <name>) [--apply]");
    process.exit(1);
  }

  const { getSupabaseAdmin, fetchAllPagedRows } = await import("../services/supabaseClient.js");
  const { checkDirectCostsV2SchemaStatus } = await import("../services/directCostsV2SchemaStatus.js");
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase not configured.");

  const schemaSt = await checkDirectCostsV2SchemaStatus({ supabase: sb, forceRefresh: true });
  if (opts.apply && !schemaSt.schemaReady) {
    console.error("REFUSING --apply: Migration 0096 columns are not yet applied in Supabase!", schemaSt);
    process.exit(1);
  }

  const { data: clients, error: clErr } = await fetchAllPagedRows((from, to) =>
    sb
      .from("clients")
      .select("id, client_name, status, metadata")
      .order("client_name", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (clErr) throw new Error(clErr.message);

  const selected = (clients || []).filter(
    (c) => isActiveClientRow(c) && (!opts.client || c.client_name === opts.client)
  );
  console.log(`\nWave 10 Unified Direct Costs Backfill (${opts.apply ? "APPLY" : "DRY-RUN"}) — schemaReady=${schemaSt.schemaReady} — ${selected.length} client(s)\n`);

  for (const c of selected) {
    const [
      { data: tki },
      jobsRes,
      expsRes,
      accDcsRes,
      retSeriesRes,
      retTiersRes,
      nbRes,
      layoutRes,
    ] = await Promise.all([
      sb
        .from("tenant_key_info")
        .select("client_id, client_name, revenue_or_income_mode, direct_costs_mode, job_costing_style, job_costing_pct, standard_charge_out_rate, contractor_day_rate, contractor_categories, passthrough_categories, accounting_category_mappings, crm_field_mappings, key_info_extra")
        .eq("client_id", c.id)
        .single(),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select("id, sheet_row_num, revenue, direct_costs, jc_contractor_costs, jc_external_costs, job_costing_opt_out, raw_scalars, extra_fields, field_formulas, custom_formulas, semantic_formulas")
          .eq("client_id", c.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_job_expenses")
          .select("id, accounting_direct_cost_id, cost_category")
          .eq("client_id", c.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("accounting_direct_costs")
          .select("id, account_name, account_code")
          .eq("client_id", c.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_retainer_series")
          .select("id, base_direct_costs, base_contractor_costs, base_passthrough_costs")
          .eq("client_id", c.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_retainer_rate_tiers")
          .select("id, monthly_direct_costs, monthly_contractor_costs, monthly_passthrough_costs")
          .eq("client_id", c.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      sb
        .from("pulse_nb_to_find")
        .select("id, direct_costs_pct, direct_contractor_costs_pct, direct_passthrough_costs_pct")
        .eq("client_id", c.id)
        .maybeSingle(),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_sheet_bridge_layout_map")
          .select("id, sheet_row_num, sheet_cell_formulas")
          .eq("client_id", c.id)
          .eq("entity_type", "job")
          .order("id", { ascending: true })
          .range(from, to)
      ),
    ]);
    if (jobsRes.error) throw new Error(`Failed loading pulse_jobs for ${c.client_name}: ${jobsRes.error.message}`);
    if (expsRes.error) throw new Error(`Failed loading pulse_job_expenses for ${c.client_name}: ${expsRes.error.message}`);
    if (accDcsRes.error) throw new Error(`Failed loading accounting_direct_costs for ${c.client_name}: ${accDcsRes.error.message}`);
    if (retSeriesRes.error) throw new Error(`Failed loading pulse_retainer_series for ${c.client_name}: ${retSeriesRes.error.message}`);
    if (retTiersRes.error) throw new Error(`Failed loading pulse_retainer_rate_tiers for ${c.client_name}: ${retTiersRes.error.message}`);
    if (layoutRes.error) throw new Error(`Failed loading pulse_sheet_bridge_layout_map for ${c.client_name}: ${layoutRes.error.message}`);
    if (!tki) continue;

    const accDcById = new Map((accDcsRes.data || []).map((a) => [a.id, a]));
    const plan = planClientMigration(
      tki,
      jobsRes.data || [],
      expsRes.data || [],
      accDcById,
      retSeriesRes.data || [],
      retTiersRes.data || [],
      nbRes?.data || null,
      layoutRes.data || []
    );
    console.log(
      `  [${plan.clientName}] ${plan.alreadyMigrated ? "(re-check) " : ""}${plan.useContr}/${plan.usePt} jcPct=${plan.jcPct} | dcJobs=${plan.dcJobsCount} jobPatches=${plan.jobPatchCount} (optOut=${plan.optOutCount} fRewrite=${plan.formulaRewrites} ahMoved=${plan.movedAhFormulas}) layoutPatches=${plan.layoutPatchCount} expPatches=${plan.expPatchCount} retSeries=${plan.retSeriesPatchCount} retTiers=${plan.retTierPatchCount} nbPatch=${plan.nbPatch ? `${plan.nbPatch.direct_contractor_costs_pct}/${plan.nbPatch.direct_passthrough_costs_pct}` : "none"} ptCats=${plan.ptCatsBefore}->${plan.ptCatsAfter} crm=${plan.crmAction}\n      ${plan.note}`
    );

    if (opts.apply) {
      const { error: tkiErr } = await sb.from("tenant_key_info").update(plan.tkiUpdate).eq("client_id", c.id);
      if (tkiErr) throw new Error(`Failed updating tenant_key_info for ${c.client_name}: ${tkiErr.message}`);
      for (const jp of plan.jobPatches) {
        const { error: jErr } = await sb.from("pulse_jobs").update(jp.update).eq("client_id", c.id).eq("id", jp.id);
        if (jErr) throw new Error(`Failed updating job ${jp.id}: ${jErr.message}`);
      }
      for (const lp of plan.layoutPatches) {
        const { error: lErr } = await sb.from("pulse_sheet_bridge_layout_map").update({ sheet_cell_formulas: lp.sheet_cell_formulas }).eq("client_id", c.id).eq("id", lp.id);
        if (lErr) throw new Error(`Failed updating layout ${lp.id}: ${lErr.message}`);
      }
      for (const ep of plan.expPatches) {
        const { error: eErr } = await sb.from("pulse_job_expenses").update({ cost_category: ep.cost_category }).eq("client_id", c.id).eq("id", ep.id);
        if (eErr) throw new Error(`Failed updating expense ${ep.id}: ${eErr.message}`);
      }
      for (const rsp of plan.retSeriesPatches) {
        const { error: rsErr } = await sb
          .from("pulse_retainer_series")
          .update({ base_contractor_costs: rsp.base_contractor_costs, base_passthrough_costs: rsp.base_passthrough_costs })
          .eq("client_id", c.id)
          .eq("id", rsp.id);
        if (rsErr) throw new Error(`Failed updating retainer series ${rsp.id}: ${rsErr.message}`);
      }
      for (const rtp of plan.retTierPatches) {
        const { error: rtErr } = await sb
          .from("pulse_retainer_rate_tiers")
          .update({ monthly_contractor_costs: rtp.monthly_contractor_costs, monthly_passthrough_costs: rtp.monthly_passthrough_costs })
          .eq("client_id", c.id)
          .eq("id", rtp.id);
        if (rtErr) throw new Error(`Failed updating retainer tier ${rtp.id}: ${rtErr.message}`);
      }
      if (plan.nbPatch) {
        const { error: nbErr } = await sb
          .from("pulse_nb_to_find")
          .update({
            direct_contractor_costs_pct: plan.nbPatch.direct_contractor_costs_pct,
            direct_passthrough_costs_pct: plan.nbPatch.direct_passthrough_costs_pct,
          })
          .eq("client_id", c.id)
          .eq("id", plan.nbPatch.id);
        if (nbErr) throw new Error(`Failed updating pulse_nb_to_find ${plan.nbPatch.id}: ${nbErr.message}`);
      }

      const [
        { invalidateTenantKeyInfoCache },
        { recalculateClientPureRelational },
        { computeAndPersistNativeMasterComparisons },
        { invalidatePmaClientCache },
      ] = await Promise.all([
        import("../services/tenantKeyInfoService.js"),
        import("../services/calcEngine/pureRelationalCalcEngine.js"),
        import("../services/nativeMasterComparisonService.js"),
        import("../services/cacheService.js"),
      ]);
      invalidateTenantKeyInfoCache(c.client_name, c.id);
      await recalculateClientPureRelational({
        clientId: c.id,
        clientName: c.client_name,
        persist: true,
        dirtyDomains: null,
        forceRefreshHeaders: true,
      });
      await computeAndPersistNativeMasterComparisons(c.client_name, { source: "wave10_backfill" }).catch((err) => {
        console.warn(`      (non-fatal master comparison warning for ${c.client_name}: ${err?.message || err})`);
      });
      await invalidatePmaClientCache(c.client_name).catch(() => {});
      console.log(`      APPLIED & recalculated cleanly for ${c.client_name}.`);
    }
  }
  console.log(`\nDone (${opts.apply ? "applied" : "dry-run only — 0 writes performed"}).\n`);
}

main()
  .then(() => setTimeout(() => process.exit(0), 50))
  .catch((err) => {
    console.error("FATAL:", err?.message || err);
    setTimeout(() => process.exit(1), 50);
  });
