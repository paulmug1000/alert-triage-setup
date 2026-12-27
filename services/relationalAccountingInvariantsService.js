/**
 * ============================================================================
 * INDEPENDENT SQL ACCOUNTING INVARIANTS ORACLE
 * ============================================================================
 * Extracted from `nativeClientCalcService.js` (`Gate 4`).
 * Verifies core Dashboard, Cash, Performance, Year0Data, Calcs, and VAT
 * mathematical identities directly from normalized Supabase tables without
 * reading any Google Sheets or legacy AST blueprints.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import {
  preloadClientRelationalFinancialsBundle,
  reconstructRelationalFinancialTabFromBundle,
} from "./relationalFinancialsService.js";
import { fetchVatData } from "./vatService.js";
import { normalizeProviderNetGbp } from "./billLineAllocationService.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalAccountingInvariantsService.js must never run in browser code."
  );
}

export const ERROR_CELL_RE =
  /^#(?:REF!|NAME\?|VALUE!|DIV\/0!|NUM!|NULL!|CALC!|SPILL!|ERROR!|(?:N\/A|GETTING_DATA)\b)/i;

function isMissingOptionalTableErr_(err) {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err || "");
  return code === "42P01" || code === "PGRST205" || /does not exist|schema cache/i.test(msg);
}

async function fetchOptionalPagedRows_(supabase, table, selectCols, clientId) {
  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from(table)
      .select(selectCols)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) {
    if (isMissingOptionalTableErr_(error)) return { skipped: true, rows: [] };
    throw new Error(`${table} query failed: ${error.message}`);
  }
  return { skipped: false, rows: Array.isArray(data) ? data : [] };
}

function str_(v) {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

function toNumOrNull_(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (!s || s.startsWith("#") || s.startsWith("=")) return null;
  const cleaned = s.replace(/[£$€,\s]/g, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Verifies independent SQL accounting invariants across target (or all active) clients.
 */
export async function verifyRelationalAccountingInvariants({
  clientName = null,
  onlyActive = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, metadata")
    .order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const monthAndFyTotalCols = [];
  for (let c = 6; c <= 17; c++) monthAndFyTotalCols.push(c);
  for (let c = 21; c <= 32; c++) monthAndFyTotalCols.push(c);
  for (let c = 36; c <= 47; c++) monthAndFyTotalCols.push(c);
  const fyBands = [
    { startC: 6, endC: 17, totC: 19 },
    { startC: 21, endC: 32, totC: 34 },
    { startC: 36, endC: 47, totC: 49 },
  ];

  const errorScanBounds = [
    { tab: "Dashboard", maxR: 34, maxC: 50 },
    { tab: "Performance", maxR: 83, maxC: 50 },
    { tab: "Year0Data", maxR: 34, maxC: 20 },
    { tab: "Cash", maxR: 76, maxC: 37 },
    { tab: "VAT", maxR: 35, maxC: 50 },
    { tab: "Calcs", maxR: 37, maxC: 52 },
  ];

  const targetClients = (clients || []).filter((cl) => {
    if (clientName && cl.client_name !== clientName) return false;
    if (onlyActive && !isActiveClientRow(cl)) return false;
    return true;
  });

  const evalInvariantClient = async (cl) => {
    try {
      const ctx = { clientId: cl.id, clientName: cl.client_name };
      const bundle = await preloadClientRelationalFinancialsBundle(ctx, {
        source: "auto",
        includeFormulas: false,
      });
      const ki = reconstructRelationalFinancialTabFromBundle(bundle, "KeyInfo")?.values_grid || [];
      const dash = reconstructRelationalFinancialTabFromBundle(bundle, "Dashboard")?.values_grid || [];
      const perf = reconstructRelationalFinancialTabFromBundle(bundle, "Performance")?.values_grid || [];
      const y0 = reconstructRelationalFinancialTabFromBundle(bundle, "Year0Data")?.values_grid || [];
      const cash = reconstructRelationalFinancialTabFromBundle(bundle, "Cash")?.values_grid || [];
      const vat = reconstructRelationalFinancialTabFromBundle(bundle, "VAT")?.values_grid || [];
      const calcs = reconstructRelationalFinancialTabFromBundle(bundle, "Calcs")?.values_grid || [];

      const byTab = { Dashboard: dash, Performance: perf, Year0Data: y0, Cash: cash, VAT: vat, Calcs: calcs };
      const violations = [];
      const addViolation = (v) => {
        violations.push(v);
      };

      // 1. Scan core financial outputs for formula errors
      for (const b of errorScanBounds) {
        const g = byTab[b.tab] || [];
        for (let r = 0; r < Math.min(b.maxR, g.length); r++) {
          const row = g[r] || [];
          for (let c = 0; c < Math.min(b.maxC, row.length); c++) {
            const val = row[c];
            if (typeof val === "string" && ERROR_CELL_RE.test(val.trim())) {
              addViolation({
                kind: "formula_error_cell",
                tabName: b.tab,
                cellKey: `R${r + 1}C${c + 1}`,
                expected: "valid value",
                actual: val.trim().slice(0, 60),
              });
            }
          }
        }
      }

      // 2. Dashboard P&L accounting identities (tolerance 0.05 for floating-point accumulation)
      const b16No = str_(ki?.[15]?.[1]).toLowerCase() === "no";
      const valNum = (grid, r1, c0) => toNumOrNull_(grid?.[r1 - 1]?.[c0]) ?? 0;

      for (const c of [...monthAndFyTotalCols, 19, 34, 49]) {
        const revSum = valNum(dash, 4, c) + valNum(dash, 5, c) + valNum(dash, 6, c) + valNum(dash, 7, c) + valNum(dash, 8, c);
        const totalRev = valNum(dash, 9, c);
        if (Math.abs(revSum - totalRev) > 0.05) {
          addViolation({
            kind: "dashboard_revenue_sum",
            tabName: "Dashboard",
            cellKey: `R9C${c + 1}`,
            expected: Math.round(revSum * 100) / 100,
            actual: Math.round(totalRev * 100) / 100,
          });
        }

        const totalCos = valNum(dash, 16, c);
        const gp = valNum(dash, 18, c);
        if (!b16No) {
          const cosSum = valNum(dash, 12, c) + valNum(dash, 13, c) + valNum(dash, 14, c) + valNum(dash, 15, c);
          if (Math.abs(cosSum - totalCos) > 0.05) {
            addViolation({
              kind: "dashboard_cos_sum",
              tabName: "Dashboard",
              cellKey: `R16C${c + 1}`,
              expected: Math.round(cosSum * 100) / 100,
              actual: Math.round(totalCos * 100) / 100,
            });
          }
          if (Math.abs((totalRev - totalCos) - gp) > 0.05) {
            addViolation({
              kind: "dashboard_gross_profit",
              tabName: "Dashboard",
              cellKey: `R18C${c + 1}`,
              expected: Math.round((totalRev - totalCos) * 100) / 100,
              actual: Math.round(gp * 100) / 100,
            });
          }
        }

        const ohSum = valNum(dash, 23, c) + valNum(dash, 24, c) + valNum(dash, 25, c);
        const totalOh = valNum(dash, 26, c);
        if (Math.abs(ohSum - totalOh) > 0.05) {
          addViolation({
            kind: "dashboard_overheads_sum",
            tabName: "Dashboard",
            cellKey: `R26C${c + 1}`,
            expected: Math.round(ohSum * 100) / 100,
            actual: Math.round(totalOh * 100) / 100,
          });
        }
        const op = valNum(dash, 30, c);
        const expectedOp = (b16No ? totalRev : gp) - totalOh;
        if (Math.abs(expectedOp - op) > 0.05) {
          addViolation({
            kind: "dashboard_operating_profit",
            tabName: "Dashboard",
            cellKey: `R30C${c + 1}`,
            expected: Math.round(expectedOp * 100) / 100,
            actual: Math.round(op * 100) / 100,
          });
        }
      }

      // 3. Dashboard 12-month horizontal rollups == FY Totals
      for (const r1 of [4, 5, 6, 9, 16, 18, 26, 30]) {
        for (const band of fyBands) {
          let sum12 = 0;
          for (let c = band.startC; c <= band.endC; c++) sum12 += valNum(dash, r1, c);
          const fyTot = valNum(dash, r1, band.totC);
          if (Math.abs(sum12 - fyTot) > 0.05) {
            addViolation({
              kind: "dashboard_fy_horizontal_sum",
              tabName: "Dashboard",
              cellKey: `R${r1}C${band.totC + 1}`,
              expected: Math.round(sum12 * 100) / 100,
              actual: Math.round(fyTot * 100) / 100,
            });
          }
        }
      }

      // 4. Cash Table 1 (Excluding pipeline) & Table 2 (Including pipeline) 36-month continuity & vertical sums
      const cashAdjCheck = await fetchOptionalPagedRows_(
        supabase,
        "pulse_cash_adjustments",
        "id, sheet_row_num, sheet_col_idx",
        cl.id
      );
      const hasCashStartOverride_ = (rowNum, col1) =>
        col1 === 1 &&
        (cashAdjCheck.rows || []).some(
          (a) => Number(a?.sheet_row_num) === rowNum && Number(a?.sheet_col_idx) === 1
        );

      for (let c = 1; c <= 36; c++) {
        // Table 1 (Excluding pipeline)
        const open = valNum(cash, 4, c);
        let sumPrim = 0;
        for (let rn = 5; rn <= 31; rn++) {
          if (rn === 23) continue;
          sumPrim += valNum(cash, rn, c);
        }
        const net = valNum(cash, 32, c);
        const close = valNum(cash, 34, c);
        if (Math.abs(sumPrim - net) > 0.05) {
          addViolation({
            kind: "cash_primary_net_sum",
            tabName: "Cash",
            cellKey: `R32C${c + 1}`,
            expected: Math.round(sumPrim * 100) / 100,
            actual: Math.round(net * 100) / 100,
          });
        }
        if (Math.abs((open + net) - close) > 0.05) {
          addViolation({
            kind: "cash_closing_identity",
            tabName: "Cash",
            cellKey: `R34C${c + 1}`,
            expected: Math.round((open + net) * 100) / 100,
            actual: Math.round(close * 100) / 100,
          });
        }
        if (c >= 2 && !hasCashStartOverride_(4, c)) {
          const prevActual = toNumOrNull_(cash?.[35]?.[c - 1]); // Row 36
          const prevCalcClose = valNum(cash, 34, c - 1);
          const expectedOpen = prevActual !== null ? prevActual : prevCalcClose;
          if (Math.abs(expectedOpen - open) > 0.05) {
            addViolation({
              kind: "cash_opening_carryforward",
              tabName: "Cash",
              cellKey: `R4C${c + 1}`,
              expected: Math.round(expectedOpen * 100) / 100,
              actual: Math.round(open * 100) / 100,
            });
          }
        }

        // Table 2 (Including pipeline)
        const openSec = valNum(cash, 45, c);
        let sumSec = 0;
        for (let rn = 46; rn <= 73; rn++) {
          if (rn === 65) continue;
          sumSec += valNum(cash, rn, c);
        }
        const netSec = valNum(cash, 74, c);
        const closeSec = valNum(cash, 76, c);
        if (Math.abs(sumSec - netSec) > 0.05) {
          addViolation({
            kind: "cash_secondary_net_sum",
            tabName: "Cash",
            cellKey: `R74C${c + 1}`,
            expected: Math.round(sumSec * 100) / 100,
            actual: Math.round(netSec * 100) / 100,
          });
        }
        if (Math.abs((openSec + netSec) - closeSec) > 0.05) {
          addViolation({
            kind: "cash_secondary_closing_identity",
            tabName: "Cash",
            cellKey: `R76C${c + 1}`,
            expected: Math.round((openSec + netSec) * 100) / 100,
            actual: Math.round(closeSec * 100) / 100,
          });
        }
        if (c >= 2 && !hasCashStartOverride_(45, c)) {
          const prevActual = toNumOrNull_(cash?.[35]?.[c - 1]); // Row 36
          const prevCalcCloseSec = valNum(cash, 76, c - 1);
          const expectedOpenSec = prevActual !== null ? prevActual : prevCalcCloseSec;
          if (Math.abs(expectedOpenSec - openSec) > 0.05) {
            addViolation({
              kind: "cash_secondary_opening_carryforward",
              tabName: "Cash",
              cellKey: `R45C${c + 1}`,
              expected: Math.round(expectedOpenSec * 100) / 100,
              actual: Math.round(openSec * 100) / 100,
            });
          }
        }
      }

      // 4b. Cross-entity check: split supplier bill allocations must not exceed parent net GBP
      const allocsRes = await fetchOptionalPagedRows_(
        supabase,
        "pulse_direct_cost_allocations",
        "id, accounting_direct_cost_id, net_amount",
        cl.id
      );
      if (!allocsRes.skipped && allocsRes.rows.length > 0) {
        const sumByDcId = new Map();
        for (const al of allocsRes.rows) {
          if (!al?.accounting_direct_cost_id) continue;
          sumByDcId.set(
            al.accounting_direct_cost_id,
            (sumByDcId.get(al.accounting_direct_cost_id) || 0) + (Number(al.net_amount) || 0)
          );
        }
        const dcRes = await fetchOptionalPagedRows_(
          supabase,
          "accounting_direct_costs",
          "id, external_id, net_amount, vat_amount, currency_rate, bill_details",
          cl.id
        );
        if (!dcRes.skipped) {
          const dcById = new Map(dcRes.rows.map((r) => [r.id, r]));
          for (const [dcId, allocSum] of sumByDcId.entries()) {
            const parentDc = dcById.get(dcId);
            if (!parentDc) continue;
            const billNetGbp = Math.abs(normalizeProviderNetGbp(parentDc).netGbp);
            if (Math.abs(allocSum) > billNetGbp + 0.05) {
              addViolation({
                kind: "direct_cost_over_allocated",
                tabName: "DirectCosts",
                cellKey: String(parentDc.external_id || dcId),
                expected: `<= ${Math.round(billNetGbp * 100) / 100}`,
                actual: Math.round(Math.abs(allocSum) * 100) / 100,
              });
            }
          }
        }
      }

      // 4c. Cross-entity check: multi-tranche schedules (>=2 rows) must sum to parent amount
      const trRes = await fetchOptionalPagedRows_(
        supabase,
        "pulse_payment_tranches",
        "id, domain, job_invoice_id, job_expense_id, contractor_entry_id, amount_net",
        cl.id
      );
      if (!trRes.skipped && trRes.rows.length > 0) {
        const grouped = new Map();
        for (const tr of trRes.rows) {
          const dom = String(tr?.domain || "");
          const pId =
            dom === "ar_invoice"
              ? tr.job_invoice_id
              : dom === "ap_job_expense"
                ? tr.job_expense_id
                : tr.contractor_entry_id;
          if (!dom || !pId) continue;
          const k = `${dom}::${pId}`;
          let bucket = grouped.get(k);
          if (!bucket) {
            bucket = { dom, pId, count: 0, sumNet: 0 };
            grouped.set(k, bucket);
          }
          bucket.count++;
          bucket.sumNet += Number(tr.amount_net) || 0;
        }
        const multiGroups = [...grouped.values()].filter((g) => g.count >= 2);
        if (multiGroups.length > 0) {
          const needInv = multiGroups.some((g) => g.dom === "ar_invoice");
          const needExp = multiGroups.some((g) => g.dom === "ap_job_expense");
          const needCe = multiGroups.some((g) => g.dom === "ap_contractor_entry");
          const [invRes, expRes, ceRes] = await Promise.all([
            needInv ? fetchOptionalPagedRows_(supabase, "pulse_job_invoices", "id, amount", cl.id) : Promise.resolve({ skipped: true, rows: [] }),
            needExp ? fetchOptionalPagedRows_(supabase, "pulse_job_expenses", "id, amount", cl.id) : Promise.resolve({ skipped: true, rows: [] }),
            needCe ? fetchOptionalPagedRows_(supabase, "pulse_contractor_entries", "id, amount", cl.id) : Promise.resolve({ skipped: true, rows: [] }),
          ]);
          const amtByDomId = {
            ar_invoice: new Map(invRes.rows.map((r) => [r.id, Number(r.amount) || 0])),
            ap_job_expense: new Map(expRes.rows.map((r) => [r.id, Number(r.amount) || 0])),
            ap_contractor_entry: new Map(ceRes.rows.map((r) => [r.id, Number(r.amount) || 0])),
          };
          for (const g of multiGroups) {
            const pMap = amtByDomId[g.dom];
            if (!pMap || !pMap.has(g.pId)) continue;
            const parentAmt = pMap.get(g.pId);
            if (Math.abs(g.sumNet - parentAmt) > 0.05) {
              addViolation({
                kind: "payment_tranches_sum_mismatch",
                tabName: g.dom,
                cellKey: String(g.pId),
                expected: Math.round(parentAmt * 100) / 100,
                actual: Math.round(g.sumNet * 100) / 100,
              });
            }
          }
        }
      }

      // 5. VAT service quarter-rollup verification
      if (cl.client_sheet_id || cl.client_name) {
        const vatRes = await fetchVatData(cl.client_name, cl.client_sheet_id || null, true);
        if (!Array.isArray(vatRes?.sections) || vatRes.sections.length < 2) {
          addViolation({
            kind: "vat_sections_missing",
            tabName: "VAT",
            cellKey: "sections",
            expected: ">= 2",
            actual: vatRes?.sections?.length ?? 0,
          });
        } else {
          for (const sec of vatRes.sections) {
            for (const row of sec.rows || []) {
              for (const fyVal of Object.values(row.fyData || {})) {
                for (const mCell of fyVal.months || []) {
                  if (mCell?.isError) {
                    addViolation({
                      kind: "vat_service_cell_error",
                      tabName: "VAT",
                      cellKey: `${sec.key}:${row.label}`,
                      expected: "valid number",
                      actual: mCell.rawDisplay || "error",
                    });
                  }
                }
              }
            }
          }
        }
      }

      return {
        clientName: cl.client_name,
        source: bundle?.source || "unknown",
        matched: violations.length === 0,
        totalMismatchCount: violations.length,
        violationCount: violations.length,
        sampleMismatches: violations.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        totalMismatchCount: 0,
        violationCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  };

  const results = await mapWithConcurrency(targetClients, 6, evalInvariantClient);

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}
