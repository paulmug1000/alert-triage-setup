import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { enrichStaleCrmOverrideAlerts } = await import(
  "../../services/crmOverrideStaleEnrichmentHelper.js"
);
const {
  hydrateCrmOverrideStaleJobInfo_,
  hydrateRevenueMismatchPlaceholderInfo_,
} = await import("../../services/precomputedAlertHydrationService.js");
const { deriveAlertSubjectAndCondition } = await import(
  "../../services/relationalAlertsIdentityService.js"
);

const ROOT = process.cwd();

function createMockSupabase(tableData, queryLog = []) {
  return {
    from(table) {
      const filters = [];
      const q = {
        select(cols) {
          queryLog.push({ table, cols });
          return q;
        },
        eq(col, val) {
          filters.push((row) => String(row?.[col] ?? "") === String(val ?? ""));
          return q;
        },
        in(col, vals) {
          const allowed = new Set((vals || []).map((v) => String(v ?? "")));
          filters.push((row) => allowed.has(String(row?.[col] ?? "")));
          return q;
        },
        order() {
          return q;
        },
        limit(n) {
          const rows = (tableData[table] || []).filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: rows.slice(0, n), error: null });
        },
        range(from, to) {
          const rows = (tableData[table] || []).filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
        },
        maybeSingle() {
          const rows = (tableData[table] || []).filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: rows[0] || null, error: null });
        },
      };
      return q;
    },
  };
}

test("Cat290.1: enrichStaleCrmOverrideAlerts enriches Project, Pipeline, Fixed Retainer, Variable Retainer, and Job Costing via relBundle", async () => {
  const clientId = "00000000-0000-4000-8000-000000002900";
  const jobConfProj = "00000000-0000-4000-8000-000000002901";
  const jobPipeProj = "00000000-0000-4000-8000-000000002902";
  const jobFixedRet = "00000000-0000-4000-8000-000000002903";
  const jobVarRet = "00000000-0000-4000-8000-000000002904";
  const jobCosting = "00000000-0000-4000-8000-000000002905";
  const varSeriesId = "00000000-0000-4000-8000-000000002910";

  const staleAlerts = [
    {
      alertType: "crm_override_stale",
      clientName: "Acme Agency",
      projectCode: "PRJ-CONF",
      metadata: {
        projectCode: "PRJ-CONF",
        staleFields: [{ fieldKey: "revenue", forcedValue: 15000, discrepancyFirstSeenAt: "2026-11-10T09:00:00Z" }],
      },
    },
    {
      alertType: "crm_override_stale",
      clientName: "Acme Agency",
      projectCode: "PRJ-PIPE",
      metadata: {
        projectCode: "PRJ-PIPE",
        staleFields: [{ fieldKey: "startDate", forcedValue: "1-Feb-27", discrepancyFirstSeenAt: "2026-11-11T09:00:00Z" }],
      },
    },
    {
      alertType: "crm_override_stale",
      clientName: "Acme Agency",
      projectCode: "RET-FIX",
      metadata: {
        projectCode: "RET-FIX",
        staleFields: [{ fieldKey: "revenue", forcedValue: 2000, discrepancyFirstSeenAt: "2026-11-12T09:00:00Z" }],
      },
    },
    {
      alertType: "crm_override_stale",
      clientName: "Acme Agency",
      projectCode: "RET-VAR",
      metadata: {
        projectCode: "RET-VAR",
        staleFields: [{ fieldKey: "revenue", forcedValue: 3000, discrepancyFirstSeenAt: "2026-11-13T09:00:00Z" }],
      },
    },
    {
      alertType: "crm_override_stale",
      clientName: "Acme Agency",
      projectCode: "JC-01",
      metadata: {
        projectCode: "JC-01",
        staleFields: [{ fieldKey: "revenue", forcedValue: 8000, discrepancyFirstSeenAt: "2026-11-14T09:00:00Z" }],
      },
    },
  ];

  const overridesMap = new Map([
    ["PRJ-CONF", { job_id: jobConfProj }],
    ["PRJ-PIPE", { job_id: jobPipeProj }],
    ["RET-FIX", { job_id: jobFixedRet }],
    ["RET-VAR", { job_id: jobVarRet }],
    ["JC-01", { job_id: jobCosting }],
  ]);

  const relBundle = {
    tenantKeyInfo: { currency_symbol: "£" },
    seriesById: new Map([
      [
        varSeriesId,
        {
          id: varSeriesId,
          series_type: "variable",
          start_date: "2026-01-01",
          end_date: "2050-12-31",
          no_end_date: true,
        },
      ],
    ]),
    invoicesByJobId: new Map([
      [
        jobConfProj,
        [
          { invoice_ref: "INV-201", status: "Sent", amount: 6000 },
          { invoice_ref: "INV-202", status: "Draft", amount: 4000 },
        ],
      ],
    ]),
    confirmedJobs: [
      {
        id: jobConfProj,
        project_code: "PRJ-CONF",
        tab_type: "confirmed",
        job_type: "Project",
        revenue: 15000,
        start_date: "2026-10-01",
        end_date: "2026-12-31",
        no_end_date: false,
      },
      {
        id: jobFixedRet,
        project_code: "RET-FIX",
        tab_type: "confirmed",
        job_type: "Retainer",
        revenue: 2000,
        start_date: "2026-03-01",
        end_date: "2050-12-31",
        no_end_date: true,
      },
      {
        id: jobVarRet,
        project_code: "RET-VAR",
        tab_type: "confirmed",
        retainer_series_id: varSeriesId,
        job_type: "Retainer",
        uneven_split: "[VarRetainer]",
        revenue: 3000,
        start_date: "2026-12-01",
        end_date: "2026-12-31",
        no_end_date: false,
      },
    ],
    pipelineJobs: [
      {
        id: jobPipeProj,
        project_code: "PRJ-PIPE",
        tab_type: "pipeline",
        job_type: "Project",
        revenue: 9000,
        start_date: "2027-02-01",
        end_date: "2027-04-30",
        no_end_date: false,
        likelihood_pct: 0.75,
      },
      {
        id: jobCosting,
        project_code: "JC-01",
        tab_type: "pipeline",
        job_type: "Project",
        is_job_costing: true,
        revenue: 0,
        jc_job_revenue: 8000,
        start_date: "",
        end_date: "",
        jc_start_date: "2027-01-15",
        jc_end_date: "2027-03-15",
        likelihood_pct: null,
        jc_likelihood_input: "60%",
      },
    ],
  };

  await enrichStaleCrmOverrideAlerts({
    supabase: createMockSupabase({}),
    clientId,
    staleAlerts,
    overridesMap,
    relBundle,
  });

  // Confirmed project (also verifies invoicesByJobId Map fallback)
  assert.equal(staleAlerts[0].jobType, "Project");
  assert.equal(staleAlerts[0].isRetainer, false);
  assert.equal(staleAlerts[0].jobStage, "Confirmed");
  assert.equal(staleAlerts[0].jobStartDate, "1-Oct-26");
  assert.equal(staleAlerts[0].jobEndDate, "31-Dec-26");
  assert.equal(staleAlerts[0].jobNoEndDate, false);
  assert.equal(staleAlerts[0].totalInvoiced, "6000.00");
  assert.equal(staleAlerts[0].metadata.jobStartDate, "1-Oct-26");

  // Pipeline project with fractional likelihood
  assert.equal(staleAlerts[1].jobType, "Project");
  assert.equal(staleAlerts[1].jobStage, "Pipeline");
  assert.equal(staleAlerts[1].jobLikelihoodPct, 75);
  assert.equal(staleAlerts[1].jobStartDate, "1-Feb-27");
  assert.equal(staleAlerts[1].jobEndDate, "30-Apr-27");

  // Fixed retainer with no_end_date / sentinel
  assert.equal(staleAlerts[2].jobType, "Retainer");
  assert.equal(staleAlerts[2].isRetainer, true);
  assert.equal(staleAlerts[2].jobNoEndDate, true);
  assert.equal(staleAlerts[2].jobEndDate, "No end date");
  assert.equal(staleAlerts[2].jobStartDate, "1-Mar-26");

  // Variable retainer prefers series bounds over single-month job row
  assert.equal(staleAlerts[3].jobType, "Retainer");
  assert.equal(staleAlerts[3].isRetainer, true);
  assert.equal(staleAlerts[3].jobStartDate, "1-Jan-26");
  assert.equal(staleAlerts[3].jobEndDate, "No end date");
  assert.equal(staleAlerts[3].jobNoEndDate, true);

  // Job-costing fallback fields
  assert.equal(staleAlerts[4].jobType, "Project");
  assert.equal(staleAlerts[4].jobStage, "Pipeline");
  assert.equal(staleAlerts[4].jobLikelihoodPct, 60);
  assert.equal(staleAlerts[4].jobStartDate, "15-Jan-27");
  assert.equal(staleAlerts[4].jobEndDate, "15-Mar-27");
  assert.equal(staleAlerts[4].jobRevenue, "8000.00");
});

test("Cat290.2: enrichStaleCrmOverrideAlerts direct DB path fetches pulse_retainer_series scoped by client_id", async () => {
  const clientId = "00000000-0000-4000-8000-000000002920";
  const otherClientId = "00000000-0000-4000-8000-000000002999";
  const jobId = "00000000-0000-4000-8000-000000002921";
  const seriesId = "00000000-0000-4000-8000-000000002922";
  const queryLog = [];

  const mockSb = createMockSupabase(
    {
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          project_code: "DB-RET-1",
          tab_type: "confirmed",
          retainer_series_id: seriesId,
          job_type: "Retainer",
          uneven_split: "[VarRetainer]",
          revenue: 4500,
          start_date: "2026-12-01",
          end_date: "2026-12-31",
          no_end_date: false,
          is_job_costing: false,
        },
        {
          id: "00000000-0000-4000-8000-000000002998",
          client_id: otherClientId,
          project_code: "DB-RET-1",
          tab_type: "confirmed",
          job_type: "Project",
          revenue: 99999,
          start_date: "2020-01-01",
          end_date: "2020-01-02",
        },
      ],
      pulse_retainer_series: [
        {
          id: seriesId,
          client_id: clientId,
          series_type: "variable",
          start_date: "2026-06-01",
          end_date: "2027-05-31",
          no_end_date: false,
        },
      ],
      pulse_job_invoices: [
        { job_id: jobId, client_id: clientId, invoice_ref: "INV-900", status: "Paid", amount: 4500 },
      ],
      tenant_key_info: [{ client_id: clientId, currency_symbol: "£" }],
    },
    queryLog
  );

  const staleAlerts = [
    {
      alertType: "crm_override_stale",
      clientName: "Beta Studio",
      projectCode: "DB-RET-1",
      metadata: {
        projectCode: "DB-RET-1",
        staleFields: [{ fieldKey: "revenue", forcedValue: 4500, discrepancyFirstSeenAt: "2026-11-01T00:00:00Z" }],
      },
    },
  ];
  await enrichStaleCrmOverrideAlerts({
    supabase: mockSb,
    clientId,
    staleAlerts,
    overridesMap: new Map([["DB-RET-1", { job_id: jobId }]]),
    relBundle: null,
  });

  assert.ok(queryLog.some((q) => q.table === "pulse_retainer_series"), "Expected pulse_retainer_series query");
  assert.equal(staleAlerts[0].jobType, "Retainer");
  assert.equal(staleAlerts[0].jobStage, "Confirmed");
  assert.equal(staleAlerts[0].jobStartDate, "1-Jun-26");
  assert.equal(staleAlerts[0].jobEndDate, "31-May-27");
  assert.equal(staleAlerts[0].jobNoEndDate, false);
  assert.equal(staleAlerts[0].jobRevenue, "4500.00");
  assert.equal(staleAlerts[0].totalInvoiced, "4500.00");
});

test("Cat290.3: adding job detail fields to crm_override_stale does not change conditionHash", () => {
  const baseAlert = {
    alertType: "crm_override_stale",
    alertKey: "crm_override_stale|Acme|PRJ-1",
    clientName: "Acme",
    projectCode: "PRJ-1",
    detail: "HubSpot has not caught up after 14 days (Revenue).",
    metadata: {
      clientName: "Acme",
      projectCode: "PRJ-1",
      tabName: "Confirmed",
      staleFields: [{ fieldKey: "revenue", fieldLabel: "Revenue", forcedValue: 12000 }],
    },
  };
  const enrichedAlert = {
    ...baseAlert,
    jobType: "Retainer",
    isRetainer: true,
    jobStage: "Pipeline",
    jobLikelihoodPct: 75,
    jobStartDate: "1-Jan-26",
    jobEndDate: "No end date",
    jobNoEndDate: true,
    metadata: {
      ...baseAlert.metadata,
      jobType: "Retainer",
      isRetainer: true,
      jobStage: "Pipeline",
      jobLikelihoodPct: 75,
      jobStartDate: "1-Jan-26",
      jobEndDate: "No end date",
      jobNoEndDate: true,
    },
  };
  const d1 = deriveAlertSubjectAndCondition(baseAlert, { clientName: "Acme", categoryOverride: "proactive" });
  const d2 = deriveAlertSubjectAndCondition(enrichedAlert, { clientName: "Acme", categoryOverride: "proactive" });
  assert.equal(d1.subjectKey, d2.subjectKey);
  assert.equal(d1.conditionHash, d2.conditionHash, "conditionHash must remain stable after attaching job details");
});

test("Cat290.4: hydrateCrmOverrideStaleJobInfo_ hydrates legacy alerts without mutation and skips DB when already populated", async () => {
  const clientId = "00000000-0000-4000-8000-000000002930";
  const pipeJobId = "00000000-0000-4000-8000-000000002931";
  const retJobId = "00000000-0000-4000-8000-000000002932";
  const seriesId = "00000000-0000-4000-8000-000000002933";

  const queryLog = [];
  const mockSb = createMockSupabase(
    {
      clients: [{ id: clientId, client_name: "Gamma Ltd" }],
      pulse_crm_overrides: [
        { id: "ov-1", client_id: clientId, project_code_norm: "PIPE-1", job_id: pipeJobId },
        { id: "ov-2", client_id: clientId, project_code_norm: "RET-2", job_id: retJobId },
      ],
      pulse_jobs: [
        {
          id: pipeJobId,
          client_id: clientId,
          project_code: "PIPE-1",
          tab_type: "pipeline",
          job_type: "Project",
          revenue: 5000,
          start_date: "2027-02-01",
          end_date: "2027-06-30",
          no_end_date: false,
          likelihood_pct: 50,
          is_job_costing: false,
        },
        {
          id: retJobId,
          client_id: clientId,
          project_code: "RET-2",
          tab_type: "confirmed",
          retainer_series_id: seriesId,
          job_type: "Retainer",
          uneven_split: "[VarRetainer]",
          revenue: 2500,
          start_date: "2026-11-01",
          end_date: "2026-11-30",
          no_end_date: false,
          is_job_costing: false,
        },
      ],
      pulse_retainer_series: [
        {
          id: seriesId,
          client_id: clientId,
          series_type: "variable",
          start_date: "2026-04-01",
          end_date: "2050-12-31",
          no_end_date: true,
        },
      ],
    },
    queryLog
  );

  const original = [
    {
      alertType: "crm_override_stale",
      clientName: "Gamma Ltd",
      projectCode: "PIPE-1",
      metadata: { projectCode: "PIPE-1" },
    },
    {
      alertType: "crm_override_stale",
      clientName: "Gamma Ltd",
      projectCode: "RET-2",
      metadata: { projectCode: "RET-2" },
    },
  ];
  const hydrated = await hydrateRevenueMismatchPlaceholderInfo_(original, { supabase: mockSb });

  // Original array and objects untouched
  assert.equal(original[0].jobType, undefined);
  assert.equal(original[0].metadata.jobType, undefined);

  assert.equal(hydrated[0].jobType, "Project");
  assert.equal(hydrated[0].jobStage, "Pipeline");
  assert.equal(hydrated[0].jobLikelihoodPct, 50);
  assert.equal(hydrated[0].jobStartDate, "1-Feb-27");
  assert.equal(hydrated[0].jobEndDate, "30-Jun-27");
  assert.equal(hydrated[0].jobRevenue, "5000.00");
  assert.equal(hydrated[0].hasMatchedJob, true);

  assert.equal(hydrated[1].jobType, "Retainer");
  assert.equal(hydrated[1].jobStage, "Confirmed");
  assert.equal(hydrated[1].jobStartDate, "1-Apr-26");
  assert.equal(hydrated[1].jobEndDate, "No end date");
  assert.equal(hydrated[1].jobNoEndDate, true);

  // Zero DB queries when already populated or explicitly unmatched
  const skipLog = [];
  const skipSb = createMockSupabase({}, skipLog);
  await hydrateCrmOverrideStaleJobInfo_(
    [
      ...hydrated,
      { alertType: "crm_override_stale", clientName: "Gamma Ltd", projectCode: "MISS-1", hasMatchedJob: false },
    ],
    { supabase: skipSb }
  );
  assert.equal(skipLog.length, 0, "Expected zero DB queries for already-hydrated or unmatched alerts");
});

test("Cat290.5: CrmOverrideAlertCard displays Stage, Job type, Start date, End date cleanly without yellow boxes or jargon", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/CrmOverrideAlertCard.jsx"), "utf8");
  assert.match(src, /<strong>Stage:<\/strong>/);
  assert.match(src, /<strong>Job type:<\/strong>/);
  assert.match(src, /<strong>Start date:<\/strong>/);
  assert.match(src, /<strong>End date:<\/strong>/);
  assert.match(src, /NO_END_DATE_DISPLAY_LABEL/);
  assert.match(src, /isNoEndDateSentinel/);
  assert.match(src, /!staleStage && stageDisplay/);
  assert.match(src, /!hasStaleJobTypeField && jobTypeDisplay/);
  assert.match(src, /!hasStaleStartDateField && startDateDisplay/);
  assert.match(src, /!hasStaleEndDateField && endDateDisplay/);
  assert.doesNotMatch(src, /#fffbeb/i);
  assert.doesNotMatch(src, /#fde68a/i);
  assert.doesNotMatch(src, /\b(spreadsheet|IMPORTRANGE|sheetRow|Confirmed tab|Pipeline tab)\b/i);
});
