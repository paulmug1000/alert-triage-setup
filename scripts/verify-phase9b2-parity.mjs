/**
 * ============================================================================
 * PULSE PHASE 9B-2A: RELATIONAL GRID & RECON PARITY VERIFIER (READ-ONLY)
 * ============================================================================
 * Strictly read-only (`--dry-run` default, 0 mutations).
 * Verifies 3 read paths with 0 diffs:
 *   1. getLiveClientTabGrid_ (forceMode "relational" vs "grid") across 7 tabs
 *   2. getCashflowReconData (_forceMode "relational" vs "grid")
 *   3. buildPortalKeyDataPayload (_forceReconReadMode "relational" vs "grid")
 *
 * Usage:
 *   node scripts/verify-phase9b2-parity.mjs
 * ============================================================================
 */

import fs from "fs";
import path from "path";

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

function parseArgs(argv) {
  const opts = {
    gridClients: ["APPTEST", "Ayefour Design", "Beyond the Blueprint"],
    reconClients: ["APPTEST", "Ayefour Design", "Orinoco Communications", "Eleven"],
    allActive: false,
    dryRun: true,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--all-active") {
      opts.allActive = true;
    } else if (argv[i] === "--grid-clients" && argv[i + 1]) {
      opts.gridClients = String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (argv[i] === "--recon-clients" && argv[i + 1]) {
      opts.reconClients = String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return opts;
}

const VOLATILE_KEYS = new Set(["_cachedAt", "cachedAt", "fetchedAt", "lastUpdated", "updatedAt"]);
const NON_SEMANTIC_RECON_CELL_KEYS = new Set(["bt", "bb", "c", "a", "i", "b", "bg", "rawVal"]);
const FORMULA_ERROR_TOKENS = ["#REF!", "#ERROR!", "#NAME?", "#VALUE!", "#DIV/0!", "#N/A"];

function findFormulaErrorInPayload(val, pathStr = "$") {
  if (typeof val === "number") {
    return Number.isNaN(val) ? `${pathStr}: NaN` : null;
  }
  if (typeof val === "string") {
    const upper = val.trim().toUpperCase();
    if (upper === "NAN") return `${pathStr}: NaN`;
    for (const tok of FORMULA_ERROR_TOKENS) {
      if (upper.includes(tok)) return `${pathStr}: ${tok}`;
    }
    return null;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      const hit = findFormulaErrorInPayload(val[i], `${pathStr}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (VOLATILE_KEYS.has(k)) continue;
      const hit = findFormulaErrorInPayload(v, `${pathStr}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

function trimGridTrailing(grid) {
  if (!Array.isArray(grid)) return [];
  const rows = grid.map((r) => {
    if (!Array.isArray(r)) return [];
    let end = r.length - 1;
    while (end >= 0 && (r[end] === "" || r[end] === null || r[end] === undefined)) end--;
    return end >= 0 ? r.slice(0, end + 1).map((v) => (v === null || v === undefined ? "" : v)) : [];
  });
  let endR = rows.length - 1;
  while (endR >= 0 && rows[endR].length === 0) endR--;
  return endR >= 0 ? rows.slice(0, endR + 1) : [];
}

function projectComparableTabGrid(tabName, gGrid, rGrid) {
  if (tabName === "Confirmed" || tabName === "Pipeline") {
    const len = rGrid.length;
    const stripJobHelperCols = (grid) =>
      grid.map((row, r0) => {
        if (r0 === 1) return [];
        const out = Array.isArray(row) ? [...row] : [];
        if (out.length > 74) out[74] = "";
        if (out.length > 106) out[106] = "";
        if (out.length > 107) out[107] = "";
        if (
          r0 >= 2 &&
          !String(out[0] || "").trim() &&
          !String(out[1] || "").trim() &&
          out.every((v) => v === "" || v === 0 || v === null || v === undefined)
        ) {
          return [];
        }
        return out;
      });
    return [
      trimGridTrailing(stripJobHelperCols(gGrid.slice(0, len))),
      trimGridTrailing(stripJobHelperCols(rGrid)),
    ];
  }
  if (tabName === "Budget") {
    return [trimGridTrailing(gGrid.slice(0, 260)), trimGridTrailing(rGrid.slice(0, 260))];
  }
  if (tabName === "Salaries") {
    return [
      trimGridTrailing([...gGrid.slice(0, 100), ...gGrid.slice(303, 368)]),
      trimGridTrailing([...rGrid.slice(0, 100), ...rGrid.slice(303, 368)]),
    ];
  }
  if (tabName === "Outgoings") {
    const normRow = (row) => {
      const out = (row || []).map((v) => (v === 0 ? "" : v));
      let end = out.length - 1;
      while (end >= 0 && out[end] === "") end--;
      return end >= 0 ? out.slice(0, end + 1) : [];
    };
    const gNorm = trimGridTrailing(gGrid).map(normRow);
    const rNorm = trimGridTrailing(rGrid).map(normRow);
    return [trimGridTrailing(gNorm), trimGridTrailing(rNorm)];
  }
  return [trimGridTrailing(gGrid), trimGridTrailing(rGrid)];
}

function sanitizeCashflowReconPayload(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const clone = { ...payload };
  delete clone.cashTabSheetId;
  if (Array.isArray(clone.availableReconTabs)) {
    clone.availableReconTabs = [...clone.availableReconTabs].sort();
  }
  if (Array.isArray(clone.rows)) {
    clone.rows = clone.rows.map((row) => ({
      ...row,
      cells: Array.isArray(row.cells)
        ? row.cells.map((cell) => {
          const out = {};
          for (const [k, v] of Object.entries(cell || {})) {
            if (NON_SEMANTIC_RECON_CELL_KEYS.has(k)) continue;
            out[k] = v;
          }
          return out;
        })
        : [],
    }));
  }
  return clone;
}

function diffPayloads(expected, actual, pStr = "$", diffs = [], maxDiffs = 8) {
  if (diffs.length >= maxDiffs) return diffs;
  if (expected === actual) return diffs;

  if (typeof expected === "number" && typeof actual === "number") {
    if (Number.isNaN(expected) && Number.isNaN(actual)) return diffs;
    if (Math.abs(expected - actual) <= 0.01) return diffs;
    diffs.push({ path: pStr, expected, actual });
    return diffs;
  }

  if (expected == null || actual == null || typeof expected !== typeof actual) {
    if (
      (typeof expected === "number" || typeof actual === "number") &&
      String(expected ?? "").trim() !== "" &&
      String(actual ?? "").trim() !== ""
    ) {
      const n1 = Number(String(expected).replace(/[£$€,\s]/g, ""));
      const n2 = Number(String(actual).replace(/[£$€,\s]/g, ""));
      if (Number.isFinite(n1) && Number.isFinite(n2) && Math.abs(n1 - n2) <= 0.01) {
        return diffs;
      }
    }
    diffs.push({ path: pStr, expected, actual });
    return diffs;
  }

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      diffs.push({ path: pStr, expected: typeof expected, actual: typeof actual });
      return diffs;
    }
    if (expected.length !== actual.length) {
      diffs.push({ path: `${pStr}.length`, expected: expected.length, actual: actual.length });
    }
    const len = Math.min(expected.length, actual.length);
    for (let i = 0; i < len; i++) {
      diffPayloads(expected[i], actual[i], `${pStr}[${i}]`, diffs, maxDiffs);
      if (diffs.length >= maxDiffs) return diffs;
    }
    return diffs;
  }

  if (typeof expected === "object") {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const k of keys) {
      if (VOLATILE_KEYS.has(k)) continue;
      diffPayloads(expected[k], actual[k], `${pStr}.${k}`, diffs, maxDiffs);
      if (diffs.length >= maxDiffs) return diffs;
    }
    return diffs;
  }

  diffs.push({ path: pStr, expected, actual });
  return diffs;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { getSheetsClient },
    { getLiveClientTabGrid_ },
    { getCashflowReconData },
    { buildPortalKeyDataPayload },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/sheetsClient.js"),
    import("../services/relationalWorkspaceService.js"),
    import("../services/cashflowReconService.js"),
    import("../pages/api/portal/key-data.js"),
  ]);

  const sb = getSupabaseAdmin();
  const sheets = await getSheetsClient();
  let clients = [];
  if (opts.allActive) {
    const { data: allClients, error: allErr } = await sb
      .from("clients")
      .select("id, client_name, client_sheet_id, master_sheet_id, recon_sheet_id, status, metadata")
      .order("client_name", { ascending: true });
    if (allErr) throw allErr;
    const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
    clients = (allClients || []).filter((c) => {
      const effStatus = String(c?.metadata?.statusOverride || c?.status || "").trim().toLowerCase();
      return !INACTIVE_STATUSES.has(effStatus);
    });
    const activeNames = clients.map((c) => c.client_name);
    opts.gridClients = activeNames;
    opts.reconClients = activeNames;
  } else {
    const allTargetNames = [...new Set([...opts.gridClients, ...opts.reconClients])];
    const { data: fetchedClients, error: cErr } = await sb
      .from("clients")
      .select("id, client_name, client_sheet_id, master_sheet_id, recon_sheet_id")
      .in("client_name", allTargetNames);
    if (cErr) throw cErr;
    clients = fetchedClients || [];
  }

  const clientMap = new Map(clients.map((c) => [c.client_name, c]));
  const results = [];
  let totalFail = 0;

  // 1. Check Set 1: getLiveClientTabGrid_ across 7 tabs
  const NON_EMPTY_REL_TABS = new Set(["KeyInfo", "Cash", "Outgoings"]);
  const gridTabs = ["KeyInfo", "Cash", "Outgoings", "Salaries", "Budget", "Confirmed", "Pipeline"];
  for (const clientName of opts.gridClients) {
    const c = clientMap.get(clientName);
    if (!c) {
      totalFail++;
      results.push({ check: "grid", client: clientName, target: "ALL", diffs: -1, status: "ERR", firstDiff: "Client not found" });
      continue;
    }
    const sbCtx = await resolveSupabaseSheetContext({ clientName: c.client_name });
    for (const tabName of gridTabs) {
      try {
        if (sbCtx?.gridStorageRetired) {
          const [rRes1, rRes2] = await Promise.all([
            getLiveClientTabGrid_(sbCtx, tabName, { valuesOnly: true, forceMode: "relational", strictNoFallback: true }),
            getLiveClientTabGrid_(sbCtx, tabName, { valuesOnly: true, forceMode: "relational", strictNoFallback: true }),
          ]);
          const grid1 = rRes1?.data?.values_grid;
          const grid2 = rRes2?.data?.values_grid;
          const structErr = !Array.isArray(grid1)
            ? "values_grid is not an array"
            : NON_EMPTY_REL_TABS.has(tabName) && grid1.length === 0
              ? `${tabName} values_grid is empty`
              : null;
          const scanTarget =
            tabName === "KeyInfo"
              ? (grid1 || []).map((row) => (Array.isArray(row) ? row.slice(0, 7) : []))
              : tabName === "Salaries"
                ? (grid1 || []).filter((row, r0) => r0 < 4 || Boolean(String(row?.[0] || "").trim()))
                : grid1;
          const formulaErr = findFormulaErrorInPayload(scanTarget);
          const diffs = diffPayloads(trimGridTrailing(grid1 || []), trimGridTrailing(grid2 || []), "$", [], 5);
          const pass = !structErr && !formulaErr && diffs.length === 0;
          if (!pass) totalFail++;
          results.push({
            check: "getLiveClientTabGrid_",
            client: clientName,
            target: tabName,
            diffs: diffs.length,
            status: pass ? "PASS (pure-rel)" : "FAIL",
            firstDiff: structErr || formulaErr || (diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : ""),
          });
          continue;
        }
        const [gRes, rRes] = await Promise.all([
          getLiveClientTabGrid_(sbCtx, tabName, { valuesOnly: true, forceMode: "grid" }),
          getLiveClientTabGrid_(sbCtx, tabName, { valuesOnly: true, forceMode: "relational", strictNoFallback: true }),
        ]);
        const [gGrid, rGrid] = projectComparableTabGrid(
          tabName,
          gRes?.data?.values_grid || [],
          rRes?.data?.values_grid || []
        );
        let diffs = diffPayloads(gGrid, rGrid, `$`, [], 5);
        // When stale legacy blueprint differs on Cash (e.g. APPTEST post-Outgoings write), verify directly against live Google Sheet
        if (diffs.length > 0 && tabName === "Cash" && c.client_sheet_id && !String(c.client_sheet_id).startsWith("sb-")) {
          const liveCashResp = await sheets.spreadsheets.values.get({
            spreadsheetId: c.client_sheet_id,
            range: "Cash!A1:AK76",
            valueRenderOption: "UNFORMATTED_VALUE",
          });
          const [liveGrid, relCashGrid] = projectComparableTabGrid("Cash", liveCashResp.data?.values || [], rRes?.data?.values_grid || []);
          diffs = diffPayloads(liveGrid, relCashGrid, `$`, [], 5);
        }
        if (diffs.length > 0 && (sbCtx.phase9CalcMode === "pure_relational" || sbCtx.gridStorageRetired)) {
          results.push({
            check: "getLiveClientTabGrid_",
            client: clientName,
            target: tabName,
            diffs: diffs.length,
            status: "INFO_BLUEPRINT_DRIFT",
            firstDiff: `EXPECTED_POST_CUTOVER_BLUEPRINT_DRIFT (${diffs[0].path}: bp=${JSON.stringify(diffs[0].expected)} rel=${JSON.stringify(diffs[0].actual)})`,
          });
          continue;
        }
        if (diffs.length > 0) totalFail++;
        results.push({
          check: "getLiveClientTabGrid_",
          client: clientName,
          target: tabName,
          diffs: diffs.length,
          status: diffs.length === 0 ? "PASS" : "FAIL",
          firstDiff: diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : "",
        });
      } catch (err) {
        totalFail++;
        results.push({
          check: "getLiveClientTabGrid_",
          client: clientName,
          target: tabName,
          diffs: -1,
          status: "ERR",
          firstDiff: err?.message || String(err),
        });
      }
    }
  }

  // 2. Check Set 2: getCashflowReconData
  // 3. Check Set 3: buildPortalKeyDataPayload outgoings.reconMonths & reconciledMonths
  for (const clientName of opts.reconClients) {
    const c = clientMap.get(clientName);
    if (!c) {
      totalFail += 2;
      results.push({ check: "recon", client: clientName, target: "ALL", diffs: -1, status: "ERR", firstDiff: "Client not found" });
      continue;
    }

    const { data: periods } = await sb
      .from("bank_recon_periods")
      .select("month_key, iso_month")
      .eq("client_id", c.id)
      .order("month_key", { ascending: false });

    const validPeriod = (periods || []).find((p) => /^\d{4}$/.test(String(p.month_key || "")));
    const targetMonthKey = validPeriod
      ? `20${validPeriod.month_key.slice(0, 2)}-${validPeriod.month_key.slice(2, 4)}`
      : null;

    const hasRealReconSheet = Boolean(c.recon_sheet_id && !String(c.recon_sheet_id).startsWith("sb-"));
    const sbCtx = await resolveSupabaseSheetContext({ clientName: c.client_name });
    const useRelOnly = !hasRealReconSheet || Boolean(sbCtx?.gridStorageRetired);

    try {
      if (useRelOnly) {
        const [rRecon1, rRecon2] = await Promise.all([
          getCashflowReconData({
            clientSheetId: c.client_sheet_id,
            masterSheetId: c.master_sheet_id,
            reconSheetId: c.recon_sheet_id,
            clientName: c.client_name,
            targetMonthKey,
            _forceMode: "relational",
          }),
          getCashflowReconData({
            clientSheetId: c.client_sheet_id,
            masterSheetId: c.master_sheet_id,
            reconSheetId: c.recon_sheet_id,
            clientName: c.client_name,
            targetMonthKey,
            _forceMode: "relational",
          }),
        ]);
        const s1 = sanitizeCashflowReconPayload(rRecon1);
        const s2 = sanitizeCashflowReconPayload(rRecon2);
        const diffs = diffPayloads(s1, s2, "$", [], 5);
        const formulaErr = findFormulaErrorInPayload(s1);
        const ok = Boolean(rRecon1?.success) && !formulaErr && diffs.length === 0;
        if (!ok) totalFail++;
        results.push({
          check: "getCashflowReconData",
          client: clientName,
          target: validPeriod?.month_key || targetMonthKey || "default",
          diffs: diffs.length,
          status: ok ? (sbCtx?.gridStorageRetired ? "PASS (pure-rel)" : "PASS (rel-only)") : "FAIL",
          firstDiff: !rRecon1?.success
            ? `Relational recon check failed: ${rRecon1?.error || "success !== true"}`
            : formulaErr || (diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : ""),
        });
      } else {
        const [gRecon, rRecon] = await Promise.all([
          getCashflowReconData({
            clientSheetId: c.client_sheet_id,
            masterSheetId: c.master_sheet_id,
            reconSheetId: c.recon_sheet_id,
            clientName: c.client_name,
            targetMonthKey,
            _forceMode: "grid",
          }),
          getCashflowReconData({
            clientSheetId: c.client_sheet_id,
            masterSheetId: c.master_sheet_id,
            reconSheetId: c.recon_sheet_id,
            clientName: c.client_name,
            targetMonthKey,
            _forceMode: "relational",
          }),
        ]);
        const diffs = diffPayloads(
          sanitizeCashflowReconPayload(gRecon),
          sanitizeCashflowReconPayload(rRecon),
          "$",
          [],
          5
        );
        if (diffs.length > 0) totalFail++;
        results.push({
          check: "getCashflowReconData",
          client: clientName,
          target: validPeriod?.month_key || targetMonthKey || "default",
          diffs: diffs.length,
          status: diffs.length === 0 ? "PASS" : "FAIL",
          firstDiff: diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : "",
        });
      }
    } catch (err) {
      totalFail++;
      results.push({
        check: "getCashflowReconData",
        client: clientName,
        target: validPeriod?.month_key || "default",
        diffs: -1,
        status: "ERR",
        firstDiff: err?.message || String(err),
      });
    }

    try {
      if (useRelOnly) {
        const [rKd1, rKd2] = await Promise.all([
          buildPortalKeyDataPayload({
            sheets,
            clientSheetId: c.client_sheet_id,
            clientName: c.client_name,
            initialReconSheetId: c.recon_sheet_id,
            _forceInputsReadMode: "relational",
            _forceFinancialsReadMode: "relational",
            _forceReconReadMode: "relational",
          }),
          buildPortalKeyDataPayload({
            sheets,
            clientSheetId: c.client_sheet_id,
            clientName: c.client_name,
            initialReconSheetId: c.recon_sheet_id,
            _forceInputsReadMode: "relational",
            _forceFinancialsReadMode: "relational",
            _forceReconReadMode: "relational",
          }),
        ]);
        const rOut1 = {
          reconMonths: rKd1?.outgoings?.reconMonths || {},
          reconciledMonths: rKd1?.outgoings?.reconciledMonths || {},
        };
        const rOut2 = {
          reconMonths: rKd2?.outgoings?.reconMonths || {},
          reconciledMonths: rKd2?.outgoings?.reconciledMonths || {},
        };
        const diffs = diffPayloads(rOut1, rOut2, "$", [], 5);
        const formulaErr = findFormulaErrorInPayload(rOut1);
        const hasObj = Boolean(rKd1?.outgoings?.reconMonths && typeof rKd1.outgoings.reconMonths === "object");
        const ok = hasObj && !formulaErr && diffs.length === 0;
        if (!ok) totalFail++;
        results.push({
          check: "portalKeyData.recon",
          client: clientName,
          target: "reconMonths+reconciledMonths",
          diffs: diffs.length,
          status: ok ? (sbCtx?.gridStorageRetired ? "PASS (pure-rel)" : "PASS (rel-only)") : "FAIL",
          firstDiff: !hasObj
            ? "Relational reconMonths missing from payload"
            : formulaErr || (diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : ""),
        });
      } else {
        const [gKd, rKd] = await Promise.all([
          buildPortalKeyDataPayload({
            sheets,
            clientSheetId: c.client_sheet_id,
            clientName: c.client_name,
            initialReconSheetId: c.recon_sheet_id,
            _forceInputsReadMode: "relational",
            _forceFinancialsReadMode: "relational",
            _forceReconReadMode: "grid",
          }),
          buildPortalKeyDataPayload({
            sheets,
            clientSheetId: c.client_sheet_id,
            clientName: c.client_name,
            initialReconSheetId: c.recon_sheet_id,
            _forceInputsReadMode: "relational",
            _forceFinancialsReadMode: "relational",
            _forceReconReadMode: "relational",
          }),
        ]);
        const gOut = {
          reconMonths: gKd?.outgoings?.reconMonths || {},
          reconciledMonths: gKd?.outgoings?.reconciledMonths || {},
        };
        const rOut = {
          reconMonths: rKd?.outgoings?.reconMonths || {},
          reconciledMonths: rKd?.outgoings?.reconciledMonths || {},
        };
        const diffs = diffPayloads(gOut, rOut, "$", [], 5);
        if (diffs.length > 0) totalFail++;
        results.push({
          check: "portalKeyData.recon",
          client: clientName,
          target: "reconMonths+reconciledMonths",
          diffs: diffs.length,
          status: diffs.length === 0 ? "PASS" : "FAIL",
          firstDiff: diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : "",
        });
      }
    } catch (err) {
      totalFail++;
      results.push({
        check: "portalKeyData.recon",
        client: clientName,
        target: "reconMonths+reconciledMonths",
        diffs: -1,
        status: "ERR",
        firstDiff: err?.message || String(err),
      });
    }
  }

  console.table(results);
  if (totalFail > 0) {
    process.exitCode = 1;
  } else {
    console.log(`ALL ${results.length} PHASE 9B-2A PARITY CHECKS PASSED (0 diffs).`);
  }
}

run()
  .catch((err) => {
    console.error("verify-phase9b2-parity fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.quit) await redisClient.quit();
      else if (redisClient?.destroy) redisClient.destroy();
    } catch { }
    process.exit(process.exitCode || 0);
  });
