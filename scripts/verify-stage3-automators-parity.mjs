/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 3: READ-ONLY AUTOMATORS & COMPARISON PARITY ORACLE
 * ============================================================================
 * 100% read-only against live Supabase (`--dry-run` default, zero DB/Sheet writes).
 * Compares `legacy_grid` vs `pure_entity` across all active tenants for:
 *   1. Comparison Engine (`entityInputs` vs 2D ConfCalcs/PipeCalcs/Outgoings/OutgNotes)
 *   2. 3A Outgoings Automator (push PLComp, pull notes, Recon breakdown)
 *   3. 3B Invoice Automator (retainer audit, manual gaps, stale/overdue, part-paid, push, sequence)
 *   4. 3C Expense Automator (manual gaps, stale, overdue, part-paid, push, sequence)
 *   5. 3D CRM Automator (CRM workflow sequence with skipPull: true)
 *
 * Usage:
 *   node --env-file=.env.local scripts/verify-stage3-automators-parity.mjs --client APPTEST --client "Orinoco Communications"
 *   node --env-file=.env.local scripts/verify-stage3-automators-parity.mjs --all-active
 *   node --env-file=.env.local scripts/verify-stage3-automators-parity.mjs --all-active --json
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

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
  const opts = { clients: [], allActive: false, json: false, dryRun: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all-active") opts.allActive = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--client" && argv[i + 1]) opts.clients.push(argv[++i]);
  }
  return opts;
}

function isClientActive_(c) {
  const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  return !["inactive", "archived", "suspended"].includes(st);
}

function resolveMatchedClient_(allClients, query) {
  const cleanQ = String(query || "").trim().toLowerCase();
  if (!cleanQ) return null;
  const exact = allClients.find((c) => String(c.client_name || "").trim().toLowerCase() === cleanQ);
  if (exact) return exact;
  const partial = allClients.filter((c) => String(c.client_name || "").trim().toLowerCase().includes(cleanQ));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(
      `Ambiguous client filter "${query}" matched ${partial.length} clients: ${partial.map((c) => c.client_name).join(", ")}`
    );
  }
  return null;
}

function stableStringify_(val) {
  if (val === null || val === undefined || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((v) => stableStringify_(v)).join(",")}]`;
  }
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify_(val[k])}`).join(",")}}`;
}

function normalizeFlaggedRows_(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({
      side: String(r?.side || ""),
      entity_key: String(r?.entity_key || ""),
      is_flagged: Boolean(r?.is_flagged),
      discrepancy_flags: r?.discrepancy_flags || {},
    }))
    .sort((a, b) => {
      const s = a.side.localeCompare(b.side);
      if (s !== 0) return s;
      return stableStringify_(a).localeCompare(stableStringify_(b));
    });
}

function diffComparisonPayloads_(label, legacyRes, pureRes) {
  const diffs = [];
  const lMeta = legacyRes?.meta?.app_snapshot || {};
  const pMeta = pureRes?.meta?.app_snapshot || {};
  if (stableStringify_(lMeta) !== stableStringify_(pMeta)) {
    diffs.push(`${label} meta.app_snapshot mismatch:\n    legacy=${JSON.stringify(lMeta)}\n    pure=${JSON.stringify(pMeta)}`);
  }
  const lFlags = normalizeFlaggedRows_(legacyRes?.flaggedRows);
  const pFlags = normalizeFlaggedRows_(pureRes?.flaggedRows);
  if (lFlags.length !== pFlags.length) {
    diffs.push(`${label} flaggedRows count mismatch: legacy=${lFlags.length}, pure=${pFlags.length}`);
  } else {
    for (let i = 0; i < lFlags.length; i++) {
      if (stableStringify_(lFlags[i]) !== stableStringify_(pFlags[i])) {
        diffs.push(
          `${label} flaggedRows[${i}] mismatch:\n    legacy=${stableStringify_(lFlags[i])}\n    pure=${stableStringify_(pFlags[i])}`
        );
        break;
      }
    }
  }
  return diffs;
}

function compareScalarShapes_(label, legacyObj, pureObj) {
  const diffs = [];
  const ls = stableStringify_(legacyObj);
  const ps = stableStringify_(pureObj);
  if (ls !== ps) {
    diffs.push(`${label} mismatch:\n    legacy=${ls}\n    pure=${ps}`);
  }
  return diffs;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.allActive && opts.clients.length === 0) {
    console.error("Usage: node --env-file=.env.local scripts/verify-stage3-automators-parity.mjs (--all-active | --client <Name>) [--json]");
    setTimeout(() => process.exit(1), 50);
    return;
  }

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { evaluateRelationalDomainPayload },
    {
      pushOutgoingsToClientSheetDirect,
      pullOutgoingsNotesDirect,
      syncExpenseTransactionBreakdownDirect,
    },
    {
      runRetainerInvoiceFixDirect,
      runManualInvoiceGapScanDirect,
      updateStaleUnsentInvoicesDirect,
      updateOverdueInvoicesInConfirmedDirect,
      processPartPaidInvoicesDirect,
      pushMatchedInvoicesToConfirmedDirect,
      runNativeInvoiceSequenceDirect,
    },
    {
      runManualExpenseGapScanDirect,
      updateStaleExpensesInConfirmedDirect,
      updateOverdueExpensesInOutgoingsDirect,
      processPartPaidExpensesDirect,
      pushMatchedDirectCostsDirect,
      runNativeExpenseSequenceDirect,
    },
    { runNativeCrmSequenceDirect },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/relationalComparisonEngine.js"),
    import("../services/nativeOutgoingsSyncService.js"),
    import("../services/nativeInvoiceAutomatorService.js"),
    import("../services/nativeExpenseAutomatorService.js"),
    import("../services/nativeCrmAutomatorService.js"),
  ]);

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const allClients = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("clients")
      .select("id, client_name, status, client_mode, phase9_calc_mode, metadata")
      .order("client_name", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed reading clients: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    allClients.push(...data);
    if (data.length < 1000) break;
  }

  let targets = [];
  if (opts.allActive) {
    targets = allClients.filter(isClientActive_);
  } else {
    for (const q of opts.clients) {
      const m = resolveMatchedClient_(allClients, q);
      if (!m) throw new Error(`Client "${q}" not found.`);
      targets.push(m);
    }
  }

  const results = [];
  const allFailures = [];
  const fixedPlStub = async () => ({ categories: new Map(), depreciation: 0 });

  for (const clientRow of targets) {
    const cname = clientRow.client_name;
    const nowDate = new Date();
    const ctx = await resolveSupabaseSheetContext({ clientName: cname });
    const gridCompCtx = { ...ctx, stage1ReadMode: "legacy_grid", stage3AutomatorMode: "legacy_grid" };
    const pureCompCtx = { ...ctx, stage1ReadMode: "pure_entity", stage3AutomatorMode: "pure_entity" };
    const legacyCtx = { ...ctx, stage3AutomatorMode: "legacy_grid" };
    const pureCtx = { ...ctx, stage3AutomatorMode: "pure_entity" };

    const clientDiffs = [];
    try {
      // 1. Comparison Engine (inv, dir, crm Pipeline, crm Confirmed)
      const [invL, invP, dirL, dirP, crmPipeL, crmPipeP, crmConfL, crmConfP] = await Promise.all([
        evaluateRelationalDomainPayload(gridCompCtx, "inv", { source: "db" }),
        evaluateRelationalDomainPayload(pureCompCtx, "inv", { source: "db" }),
        evaluateRelationalDomainPayload(gridCompCtx, "dir", { source: "db" }),
        evaluateRelationalDomainPayload(pureCompCtx, "dir", { source: "db" }),
        evaluateRelationalDomainPayload(gridCompCtx, "crm", { requestedCrmMode: "Pipeline", source: "db" }),
        evaluateRelationalDomainPayload(pureCompCtx, "crm", { requestedCrmMode: "Pipeline", source: "db" }),
        evaluateRelationalDomainPayload(gridCompCtx, "crm", { requestedCrmMode: "Confirmed", source: "db" }),
        evaluateRelationalDomainPayload(pureCompCtx, "crm", { requestedCrmMode: "Confirmed", source: "db" }),
      ]);
      clientDiffs.push(...diffComparisonPayloads_(`${cname} [comp:inv]`, invL, invP));
      clientDiffs.push(...diffComparisonPayloads_(`${cname} [comp:dir]`, dirL, dirP));
      clientDiffs.push(...diffComparisonPayloads_(`${cname} [comp:crm:Pipeline]`, crmPipeL, crmPipeP));
      clientDiffs.push(...diffComparisonPayloads_(`${cname} [comp:crm:Confirmed]`, crmConfL, crmConfP));

      // 2. 3A Outgoings Automator
      const [outPushL, outPushP, outPullL, outPullP, outBdL, outBdP] = await Promise.all([
        pushOutgoingsToClientSheetDirect(legacyCtx, { dryRun: true }),
        pushOutgoingsToClientSheetDirect(pureCtx, { dryRun: true }),
        pullOutgoingsNotesDirect(legacyCtx, { dryRun: true, skipComparisonRecompute: true }),
        pullOutgoingsNotesDirect(pureCtx, { dryRun: true, skipComparisonRecompute: true }),
        syncExpenseTransactionBreakdownDirect(legacyCtx, {
          dryRun: true,
          skipBankAutoRecon: true,
          skipComparisonRecompute: true,
          nowDate,
          fetchSingleMonthPlFnOverride: fixedPlStub,
        }),
        syncExpenseTransactionBreakdownDirect(pureCtx, {
          dryRun: true,
          skipBankAutoRecon: true,
          skipComparisonRecompute: true,
          nowDate,
          fetchSingleMonthPlFnOverride: fixedPlStub,
        }),
      ]);
      clientDiffs.push(
        ...compareScalarShapes_(
          `${cname} [3A:pushOutgoings]`,
          {
            success: Boolean(outPushL?.success),
            changedSectionsCount: outPushL?.changedSectionsCount || 0,
            newRowsCount: outPushL?.newRowsCount || 0,
            error: outPushL?.error || "",
          },
          {
            success: Boolean(outPushP?.success),
            changedSectionsCount: outPushP?.changedSectionsCount || 0,
            newRowsCount: outPushP?.newRowsCount || 0,
            error: outPushP?.error || "",
          }
        ),
        ...compareScalarShapes_(
          `${cname} [3A:pullNotes]`,
          { success: Boolean(outPullL?.success), notesCount: outPullL?.notesCount || 0, error: outPullL?.error || "" },
          { success: Boolean(outPullP?.success), notesCount: outPullP?.notesCount || 0, error: outPullP?.error || "" }
        ),
        ...compareScalarShapes_(
          `${cname} [3A:breakdown]`,
          {
            success: Boolean(outBdL?.success),
            updated: outBdL?.updated || 0,
            skipped: outBdL?.skipped || 0,
            error: outBdL?.error || "",
          },
          {
            success: Boolean(outBdP?.success),
            updated: outBdP?.updated || 0,
            skipped: outBdP?.skipped || 0,
            error: outBdP?.error || "",
          }
        )
      );

      // 3. 3B Invoice Automator
      const [
        invRetL,
        invRetP,
        invGapL,
        invGapP,
        invStaleL,
        invStaleP,
        invOvdL,
        invOvdP,
        invPartL,
        invPartP,
        invPushL,
        invPushP,
        invSeqL,
        invSeqP,
      ] = await Promise.all([
        runRetainerInvoiceFixDirect(legacyCtx, { dryRun: true, nowDate }),
        runRetainerInvoiceFixDirect(pureCtx, { dryRun: true, nowDate }),
        runManualInvoiceGapScanDirect(legacyCtx, { dryRun: true, nowDate }),
        runManualInvoiceGapScanDirect(pureCtx, { dryRun: true, nowDate }),
        updateStaleUnsentInvoicesDirect(legacyCtx, { dryRun: true, nowDate }),
        updateStaleUnsentInvoicesDirect(pureCtx, { dryRun: true, nowDate }),
        updateOverdueInvoicesInConfirmedDirect(legacyCtx, { dryRun: true, nowDate }),
        updateOverdueInvoicesInConfirmedDirect(pureCtx, { dryRun: true, nowDate }),
        processPartPaidInvoicesDirect(legacyCtx, { dryRun: true, nowDate }),
        processPartPaidInvoicesDirect(pureCtx, { dryRun: true, nowDate }),
        pushMatchedInvoicesToConfirmedDirect(legacyCtx, { dryRun: true, nowDate }),
        pushMatchedInvoicesToConfirmedDirect(pureCtx, { dryRun: true, nowDate }),
        runNativeInvoiceSequenceDirect(legacyCtx, { dryRun: true, skipPull: true, nowDate }),
        runNativeInvoiceSequenceDirect(pureCtx, { dryRun: true, skipPull: true, nowDate }),
      ]);
      for (const [subName, lR, pR] of [
        ["retainer", invRetL, invRetP],
        ["manualGaps", invGapL, invGapP],
        ["staleUnsent", invStaleL, invStaleP],
        ["overdue", invOvdL, invOvdP],
        ["partPaid", invPartL, invPartP],
        ["pushMatched", invPushL, invPushP],
      ]) {
        clientDiffs.push(
          ...compareScalarShapes_(
            `${cname} [3B:${subName}]`,
            { ok: lR?.success !== false, count: lR?.count || 0 },
            { ok: pR?.success !== false, count: pR?.count || 0 }
          )
        );
      }
      clientDiffs.push(
        ...compareScalarShapes_(
          `${cname} [3B:sequence]`,
          { success: Boolean(invSeqL?.success), updateCount: invSeqL?.updateCount || 0 },
          { success: Boolean(invSeqP?.success), updateCount: invSeqP?.updateCount || 0 }
        )
      );

      // 4. 3C Expense Automator
      const [
        expGapL,
        expGapP,
        expStaleL,
        expStaleP,
        expOvdL,
        expOvdP,
        expPartL,
        expPartP,
        expPushL,
        expPushP,
        expSeqL,
        expSeqP,
      ] = await Promise.all([
        runManualExpenseGapScanDirect(legacyCtx, { dryRun: true, nowDate }),
        runManualExpenseGapScanDirect(pureCtx, { dryRun: true, nowDate }),
        updateStaleExpensesInConfirmedDirect(legacyCtx, { dryRun: true, nowDate }),
        updateStaleExpensesInConfirmedDirect(pureCtx, { dryRun: true, nowDate }),
        updateOverdueExpensesInOutgoingsDirect(legacyCtx, { dryRun: true, nowDate }),
        updateOverdueExpensesInOutgoingsDirect(pureCtx, { dryRun: true, nowDate }),
        processPartPaidExpensesDirect(legacyCtx, { dryRun: true, nowDate }),
        processPartPaidExpensesDirect(pureCtx, { dryRun: true, nowDate }),
        pushMatchedDirectCostsDirect(legacyCtx, { dryRun: true, nowDate }),
        pushMatchedDirectCostsDirect(pureCtx, { dryRun: true, nowDate }),
        runNativeExpenseSequenceDirect(legacyCtx, { dryRun: true, skipPull: true, nowDate }),
        runNativeExpenseSequenceDirect(pureCtx, { dryRun: true, skipPull: true, nowDate }),
      ]);
      for (const [subName, lR, pR, includeCreated] of [
        ["manualGaps", expGapL, expGapP, false],
        ["stale", expStaleL, expStaleP, false],
        ["overdue", expOvdL, expOvdP, false],
        ["partPaid", expPartL, expPartP, false],
        ["pushMatched", expPushL, expPushP, true],
      ]) {
        const norm = (r) =>
          includeCreated
            ? { ok: r?.success !== false, count: r?.count || 0, createdCount: r?.createdCount || 0 }
            : { ok: r?.success !== false, count: r?.count || 0 };
        clientDiffs.push(...compareScalarShapes_(`${cname} [3C:${subName}]`, norm(lR), norm(pR)));
      }
      clientDiffs.push(
        ...compareScalarShapes_(
          `${cname} [3C:sequence]`,
          { success: Boolean(expSeqL?.success), updateCount: expSeqL?.updateCount || 0 },
          { success: Boolean(expSeqP?.success), updateCount: expSeqP?.updateCount || 0 }
        )
      );

      // 5. 3D CRM Automator
      const [crmSeqL, crmSeqP] = await Promise.all([
        runNativeCrmSequenceDirect(legacyCtx, { dryRun: true, skipPull: true, nowDate }),
        runNativeCrmSequenceDirect(pureCtx, { dryRun: true, skipPull: true, nowDate }),
      ]);
      clientDiffs.push(
        ...compareScalarShapes_(
          `${cname} [3D:sequence]`,
          {
            success: Boolean(crmSeqL?.success),
            updateCount: crmSeqL?.updateCount || 0,
            crmDealsPulled: crmSeqL?.crmDealsPulled || 0,
            summary: crmSeqL?.summary || "",
            ah2_ak2: crmSeqL?.ah2_ak2 || [],
            an2_ap2: crmSeqL?.an2_ap2 || [],
          },
          {
            success: Boolean(crmSeqP?.success),
            updateCount: crmSeqP?.updateCount || 0,
            crmDealsPulled: crmSeqP?.crmDealsPulled || 0,
            summary: crmSeqP?.summary || "",
            ah2_ak2: crmSeqP?.ah2_ak2 || [],
            an2_ap2: crmSeqP?.an2_ap2 || [],
          }
        )
      );
    } catch (err) {
      clientDiffs.push(`${cname} threw error: ${err?.message || err}`);
    }

    const passed = clientDiffs.length === 0;
    results.push({ clientName: cname, passed, diffs: clientDiffs });
    if (!passed) allFailures.push(...clientDiffs);
    if (!opts.json) {
      if (passed) {
        console.log(`  PASS  ${cname} — 0 diffs across Comparison Engine, 3A Outgoings, 3B Invoices, 3C Expenses, 3D CRM`);
      } else {
        console.error(`  FAIL  ${cname} (${clientDiffs.length} diff(s))`);
        for (const d of clientDiffs.slice(0, 5)) console.error(`    - ${d}`);
      }
    }
  }

  const exitCode = allFailures.length === 0 ? 0 : 1;
  if (opts.json) {
    console.log(JSON.stringify({ total: targets.length, passed: results.filter((r) => r.passed).length, results }, null, 2));
  } else if (exitCode === 0) {
    console.log(`\nSTAGE 3 AUTOMATOR PARITY PASSED: ${targets.length}/${targets.length} active clients verified with 0 diffs.`);
  } else {
    console.error(`\nSTAGE 3 AUTOMATOR PARITY FAILED (${allFailures.length} total diff(s) across ${results.filter((r) => !r.passed).length} client(s)).`);
  }

  setTimeout(() => process.exit(exitCode), 200);
}

main().catch((err) => {
  console.error("verify-stage3-automators-parity fatal error:", err);
  setTimeout(() => process.exit(1), 200);
});
