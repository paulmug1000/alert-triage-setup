import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const {
  isCrmDrivenTab,
  sanitizeTriageOptionsForNonAdmin_,
  sanitizeNoActionResultsMapForNonAdmin_,
  sanitizeTriageAlertCollectionForNonAdmin_,
  sanitizeClientsWithFlagsForNonAdmin_,
} = await import("../../utils/helpers.js");
const { computeLiveJobParentAndChildRollupCols } = await import("../../services/relationalJobsService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(REPO_ROOT, relPath); }

describe("Cat69 — Phase 7–10 Forensic Audit Wave D (Automators, Bridge, Reads & Triage)", () => {
  it("Track F C4: isCrmDrivenTab supports Confirmed-only mode alongside Pipe & Conf and Pipeline", () => {
    assert.equal(isCrmDrivenTab("Confirmed", "Confirmed"), true);
    assert.equal(isCrmDrivenTab("Pipeline", "Confirmed"), false);
    assert.equal(isCrmDrivenTab("Confirmed", "Pipe & Conf"), true);
    assert.equal(isCrmDrivenTab("Pipeline", "Pipe & Conf"), true);
    assert.equal(isCrmDrivenTab("Pipeline", "Pipeline"), true);
    assert.equal(isCrmDrivenTab("Confirmed", "Pipeline"), false);
    assert.equal(isCrmDrivenTab("Confirmed", "NA"), false);

    const crmSrc = readRel("services/automators/pureCrmAutomatorService.js");
    assert.ok(crmSrc.includes('crmModeNorm === "pipeandconf"') && crmSrc.includes('crmModeNorm === "confirmed"'));
  });

  it("Track F C1, H2, H3, M3, M4, L1: Pure automator repo & outgoings automator preserve Bridge inbound sync, empty reconciliations, and retainer cascades", () => {
    const repoSrc = readRel("services/automators/relationalAutomatorRepo.js");
    const outgSrc = readRel("services/automators/pureOutgoingsAutomatorService.js");
    const nativeOutgSrc = readRel("services/nativeOutgoingsSyncService.js");

    assert.ok(repoSrc.includes("checkAndSyncClientSheetBridge"));
    assert.ok(repoSrc.includes("pulse_retainer_series"));
    assert.ok(repoSrc.includes("pulse_outgoing_period_transactions"));
    assert.ok(outgSrc.includes("forceBridgeInbound: !dryRun"));
    assert.ok(outgSrc.includes('values[299][c0] = "[]"'));
    assert.ok(outgSrc.includes("Array.isArray(injectedExpenseRows)") && outgSrc.includes("Array.isArray(fetchAllRes.rows)"));
    assert.ok(nativeOutgSrc.includes("isQbBreakdown") && nativeOutgSrc.includes("fxRate"));
    assert.ok(nativeOutgSrc.includes("isMonthComplete || monthTxns.length > 0"));
  });

  it("Track F H4, H6, M2, L2 & H1, M3, L2 (CRM): Bridge keeps Performance manual rows editable, expands Salaries notes, cleans Row 111 & multi-row retainers", () => {
    const bridgeSrc = readRel("services/clientSheetBridgeService.js");
    const committerSrc = readRel("services/sheetBridge/sheetBridgeInboundCommitter.js");
    const projectorSrc = readRel("services/sheetBridge/sheetBridgeProjector.js");
    const relInputsSrc = readRel("services/relationalInputsService.js");
    const crmSrc = readRel("services/automators/pureCrmAutomatorService.js");

    assert.ok(bridgeSrc.includes("isManualPerfRow"));
    assert.ok(bridgeSrc.includes("CURRENT_NOTE_BOUNDS_VERSION = 6"));
    assert.ok(committerSrc.includes("formulas_grid"));
    assert.ok(projectorSrc.includes("formulas_grid"));
    assert.ok(relInputsSrc.includes("making_up_cos") && relInputsSrc.includes("rowNum === 111"));
    assert.ok(crmSrc.includes("_formulaOverrides"));
    assert.ok(crmSrc.includes("placedListByCode"));
    assert.ok(crmSrc.includes("automation_config"));
  });

  it("Track F C2, H7, M5, M6: Accounting & CRM connectors reconcile empty sweeps, retry with backoff, paginate with safety bounds & store External Row ID", () => {
    const acctSrc = readRel("services/nativeAccountingPullService.js");
    const connUtilSrc = readRel("services/nativeConnectorUtils.js");
    const crmPullSrc = readRel("services/nativeCrmPullService.js");

    assert.ok(acctSrc.includes("year0_pl_headers"));
    assert.ok(acctSrc.includes("fetchQuickBooksWithRetry_"));
    assert.ok(acctSrc.includes("page > 200") && acctSrc.includes("maxPages = 40"));
    assert.ok(connUtilSrc.includes("fetchConnectorWithRetry_"));
    assert.ok(crmPullSrc.includes("fetchConnectorWithRetry_"));
    assert.ok(crmPullSrc.includes("System ID (Do Not Edit)"));
    assert.ok(crmPullSrc.includes("external_row_id"));
  });

  it("Track E F-06: computeLiveJobParentAndChildRollupCols computes live leftToInvoice (Col 74) and costsOutstanding (Col 106)", () => {
    const cols = computeLiveJobParentAndChildRollupCols({
      tabName: "Confirmed",
      off: 0,
      job: {
        customer_name: "Acme Ltd",
        job_name: "Brand Refresh",
        job_type: "Project",
        start_date: "2026-01-15",
        revenue: 10000,
        recharged_expenses: 500,
        direct_costs: 4000,
      },
      mappedInvMeta: [{ item: { raw_cells: [3000], amount: 3000 } }],
      mappedExpMeta: [{ item: { raw_cells: ["1200", 1200], amount: 1200 } }],
      headerRow: [],
    });
    assert.equal(cols[74], 7500);
    assert.equal(cols[106], 2800);

    const childCols = computeLiveJobParentAndChildRollupCols({ tabName: "Confirmed", off: 1, job: {} });
    assert.equal(childCols[74], "-");
    assert.equal(childCols[106], "-");
  });

  it("Track E F-01..F-05, F-07, F-09: Workspace, triage, job reads & proactive checks enforce Pipeline bounds, ordering, formulas/notes & row spans", () => {
    const wsJobsSrc = readRel("services/workspacesJobsService.js");
    const relTriageSrc = readRel("services/relationalTriageService.js");
    const jobReadSrc = readRel("services/relationalJobReadService.js");
    const relProactiveSrc = readRel("services/relationalProactiveService.js");
    const proactiveSrc = readRel("services/proactiveChecks.js");
    const triageNoActSrc = readRel("services/triageNoActionService.js");

    assert.ok(wsJobsSrc.includes("usedRelationalReadPath"));
    assert.ok(relTriageSrc.includes('const minTabRow = tabType === "pipeline" ? 6 : 2;'));
    assert.ok(relTriageSrc.includes("monthly_ym_amounts"));
    assert.ok(jobReadSrc.includes('import("./accountingCatalogService.js")'));
    assert.ok(jobReadSrc.includes("ym:"));
    assert.ok(proactiveSrc.includes('pr[39] ?? ""'));
    assert.ok(relProactiveSrc.includes("pj.maxChild"));
    assert.ok(relProactiveSrc.includes("making_up_cos"));
    assert.ok(triageNoActSrc.includes("fallback") || triageNoActSrc.includes("actualRowNum"));
  });

  it("Track E F-08: Non-admin triage helpers scrub spreadsheet terminology & sheet IDs without mutating cache or machine action fields", () => {
    const cachedOption = {
      title: "Update job in Confirmed tab (Row 14) on Master Sheet",
      explanation: "Checked InvComp!A1:Z50 and Confirmed tab Row 14",
      warning: "Mismatch vs Client sheet Row 14",
      tabName: "Confirmed",
      jobRow: 14,
      jobUuid: "11111111-1111-1111-1111-111111111111",
      recommendedActions: ["Write 500 to BW14"],
      cellUpdates: [{ cell: "AP14", value: 500 }],
      diagnosis: {
        summary: "Found in Confirmed tab Row 14",
        details: "Compare Master Sheet vs Client spreadsheet",
      },
      matchAnalysis: {
        reasonForChoice: "Exact match in Pipeline tab Row 9",
        discrepancyExplanation: "Differs from KeyInfo!B2",
      },
    };

    const scrubbedOpts = sanitizeTriageOptionsForNonAdmin_([cachedOption]);
    assert.equal(cachedOption.title, "Update job in Confirmed tab (Row 14) on Master Sheet");
    assert.equal(scrubbedOpts[0].tabName, "Confirmed");
    assert.equal(scrubbedOpts[0].jobRow, 14);
    assert.equal(scrubbedOpts[0].jobUuid, "11111111-1111-1111-1111-111111111111");
    assert.deepEqual(scrubbedOpts[0].recommendedActions, ["Write 500 to BW14"]);
    assert.deepEqual(scrubbedOpts[0].cellUpdates, [{ cell: "AP14", value: 500 }]);
    assert.equal(/\bRow\s+14\b|\btab\b|InvComp!|KeyInfo!|\bMaster Sheet\b/i.test(scrubbedOpts[0].title), false);
    assert.equal(/\bRow\s+14\b|InvComp!|\btab\b/i.test(scrubbedOpts[0].explanation), false);
    assert.equal(/\bRow\s+14\b|\bClient sheet\b/i.test(scrubbedOpts[0].warning), false);
    assert.equal(/\bRow\s+14\b|\btab\b/i.test(scrubbedOpts[0].diagnosis.summary), false);
    assert.equal(/KeyInfo!|\bRow\s+9\b/i.test(scrubbedOpts[0].matchAnalysis.discrepancyExplanation), false);

    const uuid = "22222222-2222-2222-2222-222222222222";
    const cachedAlert = {
      clientName: "Acme Ltd",
      clientId: "1abcGoogleSheetIdXYZ",
      pulseClientId: uuid,
      clientSheetId: "1abcGoogleSheetIdXYZ",
      masterSheetId: "1defMasterSheetIdXYZ",
      heading: "Outgoings tab Row 12 discrepancy",
      detail: "Variance in Confirmed sheet Row 7",
      analysisResult: {
        overallOk: false,
        results: [{ message: "Outgoings tab Row 111 mismatch", detail: "KeyInfo!A1 diff" }],
      },
    };

    const scrubbedAlerts = sanitizeTriageAlertCollectionForNonAdmin_([cachedAlert]);
    assert.equal(cachedAlert.clientSheetId, "1abcGoogleSheetIdXYZ");
    assert.equal(scrubbedAlerts[0].clientSheetId, undefined);
    assert.equal(scrubbedAlerts[0].masterSheetId, undefined);
    assert.equal(scrubbedAlerts[0].clientId, uuid);
    assert.equal(/\bRow\s+12\b|\btab\b/i.test(scrubbedAlerts[0].heading), false);
    assert.equal(/\bRow\s+111\b|\btab\b/i.test(scrubbedAlerts[0].analysisResult.results[0].message), false);

    const scrubbedMap = sanitizeNoActionResultsMapForNonAdmin_({
      "Acme Ltd___contractorsDashboardDiscr": cachedAlert.analysisResult,
    });
    assert.equal(/\bRow\s+111\b|KeyInfo!/i.test(scrubbedMap["Acme Ltd___contractorsDashboardDiscr"].results[0].detail), false);

    const scrubbedClients = sanitizeClientsWithFlagsForNonAdmin_([
      { clientName: "Acme Ltd", clientId: uuid, clientSheetId: "sheet-1", masterSheetId: "sheet-2" },
    ]);
    assert.equal(scrubbedClients[0].clientId, uuid);
    assert.equal(scrubbedClients[0].clientSheetId, undefined);
    assert.equal(scrubbedClients[0].masterSheetId, undefined);
  });
});
