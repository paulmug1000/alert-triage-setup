/**
 * ============================================================================
 * TRACK 4 — 100% READ-ONLY SHADOW DRY-RUN EXECUTION SUITE
 * ============================================================================
 * Strictly 100% read-only (`--dry-run` default; ZERO DB/Redis/Sheet/Email writes).
 *
 * Exercises all major runtime pipelines across all 13 active clients:
 *   4.1  Pure Automators (Invoice, Expense, CRM, Outgoings Push/PullNotes/Breakdown)
 *   4.2  Comparison Engine (Inv/Dir/CRM/PL/Time) + Accounting Cross-Check
 *   4.3  Proactive Checks (all 23 checks), Triage Summaries & Digest Classifiers
 *   4.4  EoM / Recon / Management Reporting / Revenue Check / Portal Payloads
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/audit-track4-shadow-dry-run.mjs
 *   node --env-file=.env.local scripts/audit-track4-shadow-dry-run.mjs --client "APPTEST"
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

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
    client: null,
    withLiveOauth: false,
    outFile: path.resolve(process.cwd(), "scratch/track4-shadow-report.json"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
    else if (a.startsWith("--client=")) opts.client = a.slice("--client=".length).trim();
    else if (a === "--with-live-oauth") opts.withLiveOauth = true;
    else if (a === "--out" && argv[i + 1]) opts.outFile = path.resolve(process.cwd(), argv[++i]);
  }
  return opts;
}

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const CRIT_ERR_RE = /#(REF!|ERROR!|NAME\?|VALUE!|NUM!)/i;

function scanForCriticalErrors(val, pathStr = "$", hits = [], maxHits = 10) {
  if (hits.length >= maxHits || val === null || val === undefined) return hits;
  if (typeof val === "number") {
    if (Number.isNaN(val)) hits.push(`${pathStr}: NaN`);
    return hits;
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (s.toUpperCase() === "NAN") hits.push(`${pathStr}: NaN`);
    else if (CRIT_ERR_RE.test(s)) hits.push(`${pathStr}: ${s.slice(0, 60)}`);
    return hits;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      scanForCriticalErrors(val[i], `${pathStr}[${i}]`, hits, maxHits);
      if (hits.length >= maxHits) break;
    }
    return hits;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (k === "formula" || k === "formulas_grid" || k === "raw_row") continue;
      scanForCriticalErrors(v, `${pathStr}.${k}`, hits, maxHits);
      if (hits.length >= maxHits) break;
    }
  }
  return hits;
}

function defaultCompletedMonthKey() {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { isClientRecordInSetupMode },
    { loadPureAutomatorRepo },
    { runPureInvoiceSequenceDirect },
    { runPureExpenseSequenceDirect },
    { runPureCrmSequenceDirect },
    { pushOutgoingsPureEntity, pullOutgoingsNotesPureEntity, syncExpenseTransactionBreakdownPureEntity },
    { evaluateNativeMasterComparisonsInMemory },
    { evaluateClientAccountingCrossCheck },
    { preloadClientRelationalProactiveBundle, runRelationalProactiveChecksForClient },
    { readRelationalSequenceLocksForClient },
    { computeNativeMgmtRepForClient },
    { getCashflowReconData },
    { extractDashboardRevenueDataFromRelationalJobs, runNativeRevenueComparisonDirect },
    { fetchAndBuildPortalHomeAndPerformance },
    { buildPortalKeyDataPayload },
    { filterAlertMemoryRowsForDigestFallback, classifyDigestAlertCategory, extractDigestAlertSummary },
    { extractCrmSanitizerTenantConfig, sanitizeCrmListRow_ },
    { fetchOverheadTransactionContext_ },
    { buildOutgoingsLookupGridFromBundle_ },
    { preloadClientRelationalInputsBundle },
    { hasActiveCrmIntegration },
    { loadTenantKeyInfo },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/masterSyncEngine.js"),
    import("../services/automators/relationalAutomatorRepo.js"),
    import("../services/automators/pureInvoiceAutomatorService.js"),
    import("../services/automators/pureExpenseAutomatorService.js"),
    import("../services/automators/pureCrmAutomatorService.js"),
    import("../services/automators/pureOutgoingsAutomatorService.js"),
    import("../services/nativeMasterComparisonService.js"),
    import("../services/accountingCrossCheckService.js"),
    import("../services/relationalProactiveService.js"),
    import("../services/automators/sequenceLockService.js"),
    import("../services/mgmtRepEngine.js"),
    import("../services/cashflowReconService.js"),
    import("../services/nativeAccountingPullService.js"),
    import("../services/portalDataService.js"),
    import("../pages/api/portal/key-data.js"),
    import("../services/dailyAlertsNotifier.js"),
    import("../services/crmDataSanitizer.js"),
    import("../services/eomNarrativeService.js"),
    import("../services/triageAnalyzerService.js"),
    import("../services/relationalInputsService.js"),
    import("../utils/helpers.js"),
    import("../services/tenantKeyInfoService.js"),
  ]);

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const [{ data: allClients, error: cErr }, { data: setupStates }] = await Promise.all([
    sb.from("clients").select("*").order("client_name", { ascending: true }),
    sb.from("client_setup_state").select("client_name, setup_status"),
  ]);
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  const setupByName = new Map((setupStates || []).map((s) => [String(s.client_name || "").trim().toLowerCase(), s]));
  let activeClients = (allClients || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "").trim().toLowerCase();
    return !INACTIVE_STATUSES.has(effStatus) && !isClientRecordInSetupMode(c, setupByName.get(String(c.client_name || "").trim().toLowerCase()));
  });
  if (opts.client) {
    activeClients = activeClients.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === opts.client.toLowerCase()
    );
  }
  if (activeClients.length === 0) throw new Error("No active clients matched.");

  console.log(`\n🧪 Track 4 Shadow Dry-Run Execution (${activeClients.length} active client(s), 100% read-only)...`);

  const targetYm = defaultCompletedMonthKey();
  const clientResults = [];

  for (const client of activeClients) {
    const cname = client.client_name;
    const cid = client.id;
    console.log(`  -> Shadow executing pipelines for ${cname}...`);

    const ctx = await resolveSupabaseSheetContext({ clientName: cname });
    const tki = await loadTenantKeyInfo(cid, { supabase: sb }).catch(() => null);
    const hasCRM = hasActiveCrmIntegration(tki?.crm_tool || "");
    const hasAcc = Boolean(tki?.accounting_tool && !/^none$/i.test(String(tki.accounting_tool)));

    const rec = {
      clientName: cname,
      hasCRM,
      hasAcc,
      automators: {},
      comparisons: {},
      crossCheck: {},
      proactive: {},
      builders: {},
    };

    // 4.1 Pure Automators (fresh repo per automator, skipBridgeInboundCheck: true, dryRun: true, skipPull: true)
    try {
      const repoInv = await loadPureAutomatorRepo(ctx, {
        includeConfirmed: true,
        includePipeline: true,
        includeOutgoings: false,
        includeMasterTables: ["invoices"],
        skipBridgeInboundCheck: true,
      });
      const r = await runPureInvoiceSequenceDirect(ctx, {
        dryRun: true,
        skipPull: true,
        evalOnly: true,
        repoOverride: repoInv,
      });
      rec.automators.invoice = {
        ok: Boolean(r?.success) && !r?.hadError,
        updateCount: r?.updateCount || 0,
        summary: r?.summary || "",
        error: r?.error || null,
      };
    } catch (e) {
      rec.automators.invoice = { ok: false, error: e?.message || String(e) };
    }

    try {
      const repoExp = await loadPureAutomatorRepo(ctx, {
        includeConfirmed: true,
        includePipeline: true,
        includeOutgoings: true,
        includeMasterTables: ["directCosts"],
        skipBridgeInboundCheck: true,
      });
      const r = await runPureExpenseSequenceDirect(ctx, {
        dryRun: true,
        skipPull: true,
        evalOnly: true,
        repoOverride: repoExp,
      });
      rec.automators.expense = {
        ok: Boolean(r?.success) && !r?.hadError,
        updateCount: r?.updateCount || 0,
        summary: r?.summary || "",
        error: r?.error || null,
      };
    } catch (e) {
      rec.automators.expense = { ok: false, error: e?.message || String(e) };
    }

    if (hasCRM) {
      try {
        const repoCrm = await loadPureAutomatorRepo(ctx, {
          includeConfirmed: true,
          includePipeline: true,
          includeOutgoings: true,
          includeMasterTables: ["crmDeals"],
          skipBridgeInboundCheck: true,
        });
        const r = await runPureCrmSequenceDirect(ctx, {
          dryRun: true,
          skipPull: true,
          repoOverride: repoCrm,
        });
        rec.automators.crm = {
          ok: Boolean(r?.success) && !r?.hadError,
          updateCount: r?.updateCount || 0,
          circuitBreakerTripped: Boolean(r?.circuitBreakerTripped),
          summary: r?.summary || "",
          error: r?.logs?.find((l) => /^Error:/i.test(String(l))) || null,
        };
      } catch (e) {
        rec.automators.crm = { ok: false, error: e?.message || String(e) };
      }
    } else {
      rec.automators.crm = { ok: true, skipped: true };
    }

    try {
      const repoOut = await loadPureAutomatorRepo(ctx, {
        includeConfirmed: false,
        includePipeline: false,
        includeOutgoings: true,
        includeMasterTables: ["plLines", "directCosts"],
        skipBridgeInboundCheck: true,
      });
      const [pushR, notesR, bdR] = await Promise.all([
        pushOutgoingsPureEntity(ctx, { dryRun: true, repoOverride: repoOut }),
        pullOutgoingsNotesPureEntity(ctx, { dryRun: true, repoOverride: repoOut }),
        syncExpenseTransactionBreakdownPureEntity(ctx, {
          dryRun: true,
          skipBankAutoRecon: true,
          repoOverride: repoOut,
        }),
      ]);
      rec.automators.outgoings = {
        ok: Boolean(pushR?.success !== false && notesR?.success !== false && bdR?.success !== false),
        pushMsg: pushR?.message || "",
        notesCount: notesR?.notesCount || 0,
        bdUpdated: bdR?.updated || 0,
        error: pushR?.error || bdR?.error || null,
      };
    } catch (e) {
      rec.automators.outgoings = { ok: false, error: e?.message || String(e) };
    }

    // 4.2 Comparison Engine + Accounting Cross-Check
    try {
      const compRes = await evaluateNativeMasterComparisonsInMemory(ctx, {
        source: "db",
        domains: ["inv", "dir", "crm", "pl", "time"],
      });
      const errHits = [];
      for (const tName of ["InvComp", "DirComp", "CRMComp", "PLComp", "TimeComp"]) {
        const g = compRes?.grids?.[tName] || compRes?.[tName];
        if (Array.isArray(g)) {
          scanForCriticalErrors(g, tName, errHits, 8);
        }
      }
      rec.comparisons = {
        ok: errHits.length === 0,
        errHits,
        rowsByTab: {
          InvComp: compRes?.grids?.InvComp?.length || 0,
          DirComp: compRes?.grids?.DirComp?.length || 0,
          CRMComp: compRes?.grids?.CRMComp?.length || 0,
          PLComp: compRes?.grids?.PLComp?.length || 0,
          TimeComp: compRes?.grids?.TimeComp?.length || 0,
        },
      };
    } catch (e) {
      rec.comparisons = { ok: false, errHits: [e?.message || String(e)] };
    }

    try {
      const cc = await evaluateClientAccountingCrossCheck(ctx, { supabase: sb });
      const errHits = scanForCriticalErrors(cc?.summary || cc?.checks || [], "CrossCheck", [], 5);
      rec.crossCheck = {
        ok: Boolean(cc) && errHits.length === 0,
        status: cc?.overallStatus || cc?.status || "ok",
        errHits,
      };
    } catch (e) {
      rec.crossCheck = { ok: false, errHits: [e?.message || String(e)] };
    }

    // 4.3 Proactive Checks & Digest Classification
    try {
      const [bundle, gasLocks] = await Promise.all([
        preloadClientRelationalProactiveBundle(ctx),
        readRelationalSequenceLocksForClient(ctx),
      ]);
      const proRes = await runRelationalProactiveChecksForClient(ctx, {
        hasCRM,
        hasInvoice: hasAcc,
        hasExpense: hasAcc,
        gasLocks,
        bundle,
      });
      const alerts = proRes?.allAlerts || [];
      const errHits = [];
      for (const a of alerts) {
        const cat = classifyDigestAlertCategory(a);
        const sum = extractDigestAlertSummary(a);
        if (!cat) errHits.push(`Missing digest category for ${a.alertType}`);
        if (CRIT_ERR_RE.test(sum) || /\bNaN\b/.test(sum)) errHits.push(`Bad summary (${a.alertType}): ${sum}`);
      }
      rec.proactive = {
        ok: errHits.length === 0,
        totalAlerts: alerts.length,
        standardAlerts: proRes?.standardAlerts?.length || 0,
        errHits,
      };
    } catch (e) {
      rec.proactive = { ok: false, errHits: [e?.message || String(e)] };
    }

    // 4.4 Builders: MgmtRep, CashflowRecon, RevenueComparison, Portal Payload, Portal KeyData
    try {
      const mr = await computeNativeMgmtRepForClient({
        sheets: null,
        clientId: cid,
        clientName: cname,
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        reportMonthKey: targetYm,
        persistToSupabase: false,
      });
      const mgmtRows = mr?.mgmtGrid || mr?.mgmtRepGrid || [];
      const errHits = scanForCriticalErrors(mgmtRows, "MgmtRep", [], 8);
      rec.builders.mgmtRep = {
        ok: Boolean(mgmtRows.length > 0) && errHits.length === 0,
        rows: mgmtRows.length || 0,
        errHits,
      };
    } catch (e) {
      rec.builders.mgmtRep = { ok: false, errHits: [e?.message || String(e)] };
    }

    try {
      const { data: periods } = await sb
        .from("bank_recon_periods")
        .select("month_key")
        .eq("client_id", cid)
        .order("month_key", { ascending: false })
        .limit(5);
      const validP = (periods || []).find((p) => /^\d{4}$/.test(String(p.month_key || "")));
      const mk = validP ? `20${validP.month_key.slice(0, 2)}-${validP.month_key.slice(2, 4)}` : targetYm;
      const reconRes = await getCashflowReconData({
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        reconSheetId: client.recon_sheet_id,
        clientName: cname,
        targetMonthKey: mk,
        _forceMode: "relational",
      });
      const errHits = scanForCriticalErrors(reconRes?.rows || [], "CashflowRecon", [], 5);
      rec.builders.cashflowRecon = {
        ok: Boolean(reconRes?.success) && errHits.length === 0,
        rows: reconRes?.rows?.length || 0,
        errHits,
      };
    } catch (e) {
      rec.builders.cashflowRecon = { ok: false, errHits: [e?.message || String(e)] };
    }

    try {
      if (opts.withLiveOauth) {
        const revRes = await runNativeRevenueComparisonDirect(ctx, {
          customTargetMonth: targetYm,
          persistToDb: false,
        });
        const errHits = scanForCriticalErrors(revRes?.dashboardData || [], "RevComp", [], 5);
        rec.builders.revenueCheck = {
          ok: Boolean(revRes?.success !== false) && errHits.length === 0,
          mode: "live_oauth",
          variance: revRes?.variance ?? null,
          errHits,
        };
      } else {
        const [ty, tm] = targetYm.split("-").map(Number);
        const targetDate = new Date(Date.UTC(ty, tm - 1, 1));
        const dashRev = await extractDashboardRevenueDataFromRelationalJobs(ctx, targetDate);
        const { data: plRows } = await sb
          .from("accounting_pl_lines")
          .select("row_kind, section, account_name, monthly_amounts")
          .eq("client_id", cid)
          .limit(500);
        const errHits = scanForCriticalErrors(dashRev?.dashboardData || [], "RevCompRel", [], 5);
        rec.builders.revenueCheck = {
          ok: Array.isArray(dashRev?.dashboardData) && errHits.length === 0,
          mode: "db_readonly",
          jobsCount: dashRev?.dashboardData?.length || 0,
          plLinesCount: plRows?.length || 0,
          errHits,
        };
      }
    } catch (e) {
      rec.builders.revenueCheck = { ok: false, errHits: [e?.message || String(e)] };
    }

    try {
      const [inputsBundle, overheadCtx, crmDealsRes] = await Promise.all([
        preloadClientRelationalInputsBundle(cid),
        fetchOverheadTransactionContext_(null, {
          clientName: cname,
          reconSheetId: client.recon_sheet_id,
          clientSheetId: client.client_sheet_id,
          masterSheetId: client.master_sheet_id,
          reportMonthKey: targetYm,
        }),
        hasCRM
          ? sb.from("crm_deals_raw").select("raw_row, project_code, deal_name, company_name, start_date, end_date, revenue, direct_costs, likelihood").eq("client_id", cid).limit(50)
          : Promise.resolve({ data: [] }),
      ]);
      const outGrid = buildOutgoingsLookupGridFromBundle_(inputsBundle);
      const sanHits = [];
      if (hasCRM && Array.isArray(crmDealsRes?.data)) {
        const sanCtx = extractCrmSanitizerTenantConfig({ tki });
        for (const d of crmDealsRes.data.slice(0, 20)) {
          const rowVals = Array.isArray(d.raw_row) && d.raw_row.length >= 8
            ? d.raw_row
            : [d.company_name || "", d.deal_name || "", d.project_code || "", d.start_date || "", d.end_date || "", d.revenue ?? "", d.direct_costs ?? "", d.likelihood || ""];
          const sanRes = sanitizeCrmListRow_({
            rowValues: rowVals,
            rawStart: rowVals[3] ?? "",
            rawEnd: rowVals[4] ?? "",
            rawRevenue: rowVals[5] ?? "",
            rawDirectCosts: rowVals[6] ?? "",
            rawLikelihood: rowVals[7] ?? "",
            crmSanitizerContext: sanCtx,
          });
          scanForCriticalErrors(sanRes?.rowValues || [], "CrmSanitizer", sanHits, 4);
        }
      }
      const nErrs = [
        ...scanForCriticalErrors(overheadCtx?.categorisedTransactions || [], "EomOverhead", [], 4),
        ...scanForCriticalErrors(outGrid?.valuesGrid?.slice(0, 40) || [], "TriageOutGrid", [], 4),
        ...sanHits,
      ];
      rec.builders.sanitizerAndTriage = {
        ok: Boolean(overheadCtx && Array.isArray(outGrid?.valuesGrid)) && nErrs.length === 0,
        crmRowsChecked: hasCRM ? Math.min(20, crmDealsRes?.data?.length || 0) : 0,
        errHits: nErrs,
      };
    } catch (e) {
      rec.builders.sanitizerAndTriage = { ok: false, errHits: [e?.message || String(e)] };
    }

    try {
      const [pPayload, pKeyData] = await Promise.all([
        fetchAndBuildPortalHomeAndPerformance(null, client.client_sheet_id, cname, { saveToCache: false }),
        buildPortalKeyDataPayload({
          sheets: null,
          clientSheetId: client.client_sheet_id,
          clientName: cname,
          initialReconSheetId: client.recon_sheet_id,
          _forceInputsReadMode: "relational",
          _forceFinancialsReadMode: "relational",
          _forceReconReadMode: "relational",
        }),
      ]);
      const pErrs = [
        ...scanForCriticalErrors(pPayload?.performance || {}, "PortalPerf", [], 4),
        ...scanForCriticalErrors(pKeyData?.jobs || [], "PortalJobs", [], 4),
        ...scanForCriticalErrors(pKeyData?.outgoings || {}, "PortalOutgoings", [], 4),
        ...scanForCriticalErrors(pKeyData?.salaries || {}, "PortalSalaries", [], 4),
      ];
      rec.builders.portal = {
        ok: Boolean(pPayload && pKeyData) && pErrs.length === 0,
        errHits: pErrs,
      };
    } catch (e) {
      rec.builders.portal = { ok: false, errHits: [e?.message || String(e)] };
    }

    clientResults.push(rec);
  }

  // Global AlertMemory digest fallback check (paginated in <= 1000 chunks)
  const memRows = [];
  for (let from = 0; ; from += 1000) {
    const { data: memPage, error: memErr } = await sb
      .from("alert_memory")
      .select("*")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (memErr) throw new Error(`alert_memory paged read failed: ${memErr.message}`);
    if (!Array.isArray(memPage) || memPage.length === 0) break;
    memRows.push(...memPage);
    if (memPage.length < 1000) break;
  }
  const filteredMem = filterAlertMemoryRowsForDigestFallback(memRows, new Set());
  const digestErrors = [];
  for (const a of filteredMem) {
    const row = /** @type {any} */ (a);
    const cat = classifyDigestAlertCategory(row);
    const sum = extractDigestAlertSummary(row);
    if (!cat) digestErrors.push(`Missing cat for alert_memory ${row.id}`);
    if (CRIT_ERR_RE.test(sum)) digestErrors.push(`Error token in digest summary ${row.id}: ${sum}`);
  }

  const out = {
    generatedAt: new Date().toISOString(),
    durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
    readOnly: true,
    targetYm,
    digestAlertMemoryChecked: filteredMem.length,
    digestErrors,
    clientsScanned: clientResults.length,
    clients: clientResults,
  };

  fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });
  fs.writeFileSync(opts.outFile, JSON.stringify(out, null, 2), "utf8");

  console.log("\n=== TRACK 4 SHADOW DRY-RUN SUMMARY ===");
  console.table(
    clientResults.map((r) => ({
      client: r.clientName,
      invAuto: r.automators.invoice?.ok ? `OK(${r.automators.invoice.updateCount})` : "FAIL",
      expAuto: r.automators.expense?.ok ? `OK(${r.automators.expense.updateCount})` : "FAIL",
      crmAuto: r.automators.crm?.skipped ? "SKIP" : r.automators.crm?.ok ? `OK(${r.automators.crm.updateCount})` : "FAIL",
      outgAuto: r.automators.outgoings?.ok ? "OK" : "FAIL",
      comp: r.comparisons?.ok ? "OK" : "FAIL",
      xCheck: r.crossCheck?.ok ? "OK" : "FAIL",
      proactive: r.proactive?.ok ? `OK(${r.proactive.totalAlerts})` : "FAIL",
      mgmtRep: r.builders.mgmtRep?.ok ? "OK" : "FAIL",
      recon: r.builders.cashflowRecon?.ok ? "OK" : "FAIL",
      revChk: r.builders.revenueCheck?.ok ? "OK" : "FAIL",
      sanTriage: r.builders.sanitizerAndTriage?.ok ? "OK" : "FAIL",
      portal: r.builders.portal?.ok ? "OK" : "FAIL",
    }))
  );
  console.log(`Digest fallback rows checked: ${filteredMem.length}, errors: ${digestErrors.length}`);
  console.log(`Report saved to: ${opts.outFile}`);

  const hasShadowFail =
    digestErrors.length > 0 ||
    clientResults.some(
      (r) =>
        !r.automators.invoice?.ok ||
        !r.automators.expense?.ok ||
        !r.automators.crm?.ok ||
        !r.automators.outgoings?.ok ||
        !r.comparisons?.ok ||
        !r.crossCheck?.ok ||
        !r.proactive?.ok ||
        !r.builders.mgmtRep?.ok ||
        !r.builders.cashflowRecon?.ok ||
        !r.builders.revenueCheck?.ok ||
        !r.builders.sanitizerAndTriage?.ok ||
        !r.builders.portal?.ok
    );
  if (hasShadowFail) {
    process.exitCode = 1;
  }
}

run()
  .catch((err) => {
    console.error("Track 4 fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen && typeof redisClient.quit === "function") await redisClient.quit();
    } catch {}
    process.exit(process.exitCode || 0);
  });
