// 100% anonymized Format v2 snapshots and grid fixtures modeled on the 5 M1 archetypes.
// Zero PII, zero secrets, zero real client names, sheet IDs, or emails.

export function makeSyntheticUuid(n) {
  const hex = Number(n || 1).toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

export function makeConfirmedHeaders(colCount = 107) {
  const row = new Array(colCount).fill("");
  row[0] = "Client";
  row[1] = "Job name";
  row[2] = "Project code";
  row[5] = "Start date";
  row[6] = "End date";
  row[30] = "Notes";
  row[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  row[33] = "Recharged expenses (excl VAT)";
  row[34] = "VAT?";
  row[35] = "Project / retainer";
  row[36] = "Start date";
  row[37] = "End date";
  row[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  row[42] = "Inv 1 of which rechgd";
  row[43] = "Inv 1 SEND date";
  row[44] = "Inv 1 days to pay";
  row[45] = "Inv 1 status";
  return row;
}

export function makeTemplateBlankRow(row1, colCount = 107) {
  const vals = new Array(colCount).fill("");
  const forms = new Array(colCount).fill("");
  vals[32] = 0;
  forms[32] = `=SUM(AP${row1}:AP${row1})`;
  vals[34] = "Yes";
  vals[44] = 30;
  return { vals, forms };
}

export function makePopulatedJobRow(row1, { client, jobName, projectCode = "", revenue = 1000, isRetainer = false, colCount = 107, wipeApFormula = false, wipeAlFormula = false } = {}) {
  const vals = new Array(colCount).fill("");
  const forms = new Array(colCount).fill("");
  vals[0] = client;
  vals[1] = jobName;
  vals[2] = projectCode;
  vals[5] = 46023;
  vals[6] = 46053;
  vals[32] = revenue;
  vals[34] = "Yes";
  vals[35] = isRetainer ? "Retainer" : "Project";
  vals[36] = 46023;
  vals[37] = 46053;
  if (!wipeAlFormula) {
    forms[37] = `=F${row1}`;
  }
  vals[41] = revenue;
  if (!wipeApFormula) {
    forms[41] = `=AG${row1}`;
  }
  vals[43] = 46030;
  vals[44] = 30;
  return { vals, forms };
}

export function makeClientRowRecord({
  clientId,
  clientName,
  clientSheetId,
  masterSheetId,
  reconSheetId = "",
  modes = {},
}) {
  const normKey = clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return {
    id: clientId,
    client_name: clientName,
    normalized_key: normKey,
    status: "live",
    client_sheet_id: clientSheetId,
    master_sheet_id: masterSheetId,
    recon_sheet_id: reconSheetId || null,
    client_mode: modes.client_mode || "supabase",
    master_mode: modes.master_mode || "supabase",
    jobs_mode: modes.jobs_mode || "relational",
    jobs_read_mode: modes.jobs_read_mode || "relational",
    inputs_mode: modes.inputs_mode || "relational",
    inputs_read_mode: modes.inputs_read_mode || "relational",
    client_compute_mode: modes.client_compute_mode || "native",
    master_compute_mode: modes.master_compute_mode || "native",
    calc_exec_mode: modes.calc_exec_mode || "relational",
    comparison_exec_mode: modes.comparison_exec_mode || "relational",
    jobs_write_mode: modes.jobs_write_mode || "grid_virtual",
    phase8_mode: modes.phase8_mode || "legacy_hybrid",
    sheet_bridge_mode: modes.sheet_bridge_mode || "live",
    grid_storage_retired: modes.grid_storage_retired ?? true,
    metadata: {
      setupMode: false,
      pulseLive: true,
      accountingTool: "Xero",
      crmTool: "HubSpot",
      crmDrives: "Pipeline",
      sheet_bridge_mode: modes.sheet_bridge_mode || "live",
      client_compute_mode: modes.client_compute_mode || "native",
      master_compute_mode: modes.master_compute_mode || "native",
      comparison_exec_mode: modes.comparison_exec_mode || "relational",
      jobs_write_mode: modes.jobs_write_mode || "grid_virtual",
      jobs_mode: modes.jobs_mode || "relational",
      jobs_read_mode: modes.jobs_read_mode || "relational",
    },
  };
}

export function makeFormatV2Snapshot({
  clientId,
  clientName,
  snapshotId = "snap_1796086295927_00000001",
  tables = {},
}) {
  const tableCounts = {};
  let totalRelationalRows = 0;
  for (const [k, rows] of Object.entries(tables)) {
    const count = Array.isArray(rows) ? rows.length : 0;
    tableCounts[k] = count;
    totalRelationalRows += count;
  }
  return {
    formatVersion: 2,
    snapshotId,
    clientName,
    clientId,
    createdAt: "2026-12-01T00:50:00.000Z",
    createdBy: "System",
    triggerType: "daily_auto",
    label: "",
    config: null,
    tables,
    tableCounts,
    totalRelationalRows,
    tabs: [],
  };
}

/**
 * Archetype A: 5,012-row bloated `pulse_jobs` tenant (4,933 Confirmed / 79 Pipeline,
 * 4,872 blank template rows via AI="Yes"/AS=30/AG 0-formula, ConfCalcs/PipeCalcs stripped,
 * Monthly!M1="#REF!" while ErrorCheck!B3:B4=["No","No"], Pipeline!AL56 static serial wipe).
 */
export function buildBloated5012TenantFixture({
  clientName = "Client Alpha",
  clientId = makeSyntheticUuid(1),
  clientSheetId = "sheet-alpha-client",
  masterSheetId = "sheet-alpha-master",
} = {}) {
  const pulseJobs = [];
  const layoutMap = [];

  // 84 active + 4849 blank Confirmed = 4933 rows
  for (let i = 0; i < 4933; i++) {
    const rowNum = i + 2;
    const isBlank = i >= 84;
    const id = makeSyntheticUuid(10000 + i);
    pulseJobs.push({
      id,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: rowNum,
      sheet_child_row_count: 0,
      customer_name: isBlank ? "" : `Customer ${(i % 15) + 1}`,
      job_name: isBlank ? "" : `Confirmed Project ${i + 1}`,
      project_code: isBlank ? "" : `ALP-${String(i + 1).padStart(3, "0")}`,
      revenue: isBlank ? 0 : 2500,
      status: "Confirmed",
      extra_fields: isBlank ? { _templateDefault: true } : i % 10 === 0 ? { _externalLinks: { 32: { url: "https://example.test/ext" } } } : {},
    });
    layoutMap.push({
      id: makeSyntheticUuid(90000 + i),
      client_id: clientId,
      tab_type: "confirmed",
      entity_key: `job:${id}`,
      sheet_row_num: rowNum,
      child_row_count: 0,
    });
  }

  // 56 active + 23 blank Pipeline = 79 rows
  for (let i = 0; i < 79; i++) {
    const rowNum = i + 2;
    const isBlank = i >= 56;
    const id = makeSyntheticUuid(20000 + i);
    pulseJobs.push({
      id,
      client_id: clientId,
      client_name: clientName,
      tab_type: "pipeline",
      sheet_row_num: rowNum,
      sheet_child_row_count: 0,
      customer_name: isBlank ? "" : `Prospect ${(i % 10) + 1}`,
      job_name: isBlank ? "" : `Pipeline Deal ${i + 1}`,
      project_code: isBlank ? "" : `PIP-${String(i + 1).padStart(3, "0")}`,
      revenue: isBlank ? 0 : 1800,
      status: "Pipeline",
      extra_fields: {},
    });
  }

  // Confirmed sample grid (first 120 rows compact for quick tests, full metadata row_count=5002)
  const confirmedVals = [makeConfirmedHeaders(107), new Array(107).fill("")];
  const confirmedForms = [new Array(107).fill(""), new Array(107).fill("")];
  for (let r = 2; r < 120; r++) {
    if (r < 86) {
      const pop = makePopulatedJobRow(r + 1, {
        client: `Customer ${((r - 2) % 15) + 1}`,
        jobName: `Confirmed Project ${r - 1}`,
        projectCode: `ALP-${String(r - 1).padStart(3, "0")}`,
        colCount: 107,
      });
      confirmedVals.push(pop.vals);
      confirmedForms.push(pop.forms);
    } else {
      const blank = makeTemplateBlankRow(r + 1, 107);
      confirmedVals.push(blank.vals);
      confirmedForms.push(blank.forms);
    }
  }

  // Pipeline sample grid with AL56 static serial wipe (r0 = 55)
  const pipelineVals = [makeConfirmedHeaders(108), new Array(108).fill("")];
  const pipelineForms = [new Array(108).fill(""), new Array(108).fill("")];
  for (let r = 2; r < 80; r++) {
    const isRow56 = r === 55;
    const pop = makePopulatedJobRow(r + 1, {
      client: `Prospect ${((r - 2) % 10) + 1}`,
      jobName: `Pipeline Deal ${r - 1}`,
      colCount: 108,
      wipeAlFormula: isRow56,
    });
    pipelineVals.push(pop.vals);
    pipelineForms.push(pop.forms);
  }

  const blueprints = [
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      row_count: 5002,
      col_count: 107,
      base_values_grid: confirmedVals,
      formulas_blueprint: confirmedForms,
      notes_meta: { __compact_meta: { totalRows: 5002, templateRowIdx: 86 } },
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:50:00.000Z",
    },
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "Pipeline",
      row_count: 1000,
      col_count: 108,
      base_values_grid: pipelineVals,
      formulas_blueprint: pipelineForms,
      notes_meta: { __compact_meta: { totalRows: 1000, templateRowIdx: 70 } },
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:50:00.000Z",
    },
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "ConfCalcs",
      row_count: 5002,
      col_count: 263,
      base_values_grid: [],
      formulas_blueprint: [["Start month", "End month"]],
      notes_meta: { __derived_values_stripped: true },
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:50:00.000Z",
    },
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "PipeCalcs",
      row_count: 1001,
      col_count: 263,
      base_values_grid: [],
      formulas_blueprint: [["Start month", "End month"]],
      notes_meta: { __derived_values_stripped: true },
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:50:00.000Z",
    },
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "Monthly",
      row_count: 2773,
      col_count: 168,
      base_values_grid: [["", "", "", "", "", "", "", "", "", "", "", "", "#REF!"]],
      formulas_blueprint: [],
      notes_meta: { __derived_values_stripped: true },
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:50:00.000Z",
    },
    {
      client_id: clientId,
      client_name: clientName,
      tab_name: "ErrorCheck",
      row_count: 4,
      col_count: 2,
      base_values_grid: [
        ["Check", "Flag"],
        ["", ""],
        ["Client errors", "No"],
        ["Master errors", "No"],
      ],
      formulas_blueprint: [],
      notes_meta: {},
      blueprint_format_version: 2,
      updated_at: "2026-12-01T00:50:00.000Z",
    },
  ];

  const clientRow = makeClientRowRecord({
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
  });

  const tables = {
    clients: [clientRow],
    pulse_jobs: pulseJobs,
    pulse_client_tab_blueprints: blueprints,
    pulse_sheet_bridge_layout_map: layoutMap,
  };

  return {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    clientRow,
    tables,
    snapshot: makeFormatV2Snapshot({ clientId, clientName, tables }),
  };
}

/**
 * Archetype B: 1,178-row + 2 orphan-child fixture (194 Confirmed / 984 Pipeline,
 * 881 blank Pipeline rows, 2 unnamed Pipeline child rows with slot data in cols 41..59/75..95,
 * >2,000 layout map entries, 4 Confirmed!AP wipes).
 */
export function buildOrphanChild1178TenantFixture({
  clientName = "Client Beta",
  clientId = makeSyntheticUuid(2),
  clientSheetId = "sheet-beta-client",
  masterSheetId = "sheet-beta-master",
} = {}) {
  const pulseJobs = [];
  for (let i = 0; i < 194; i++) {
    pulseJobs.push({
      id: makeSyntheticUuid(30000 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: i + 2,
      sheet_child_row_count: 0,
      customer_name: `Beta Client ${(i % 12) + 1}`,
      job_name: `Beta Confirmed ${i + 1}`,
      project_code: `BET-C${i + 1}`,
      revenue: 1500,
      status: "Confirmed",
      extra_fields: {},
    });
  }
  for (let i = 0; i < 984; i++) {
    const isBlank = i >= 103;
    pulseJobs.push({
      id: makeSyntheticUuid(40000 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "pipeline",
      sheet_row_num: i + 2,
      sheet_child_row_count: 0,
      customer_name: isBlank ? "" : `Beta Prospect ${(i % 8) + 1}`,
      job_name: isBlank ? "" : `Beta Pipeline ${i + 1}`,
      project_code: isBlank ? "" : `BET-P${i + 1}`,
      revenue: isBlank ? 0 : 1200,
      status: "Pipeline",
      extra_fields: {},
    });
  }

  // Pipeline grid with 2 orphan child rows (unnamed cols 0..1, slot data in cols 41..59 and 75..95)
  const pipelineVals = [makeConfirmedHeaders(108), new Array(108).fill("")];
  for (let r = 2; r < 115; r++) {
    const row = new Array(108).fill("");
    if (r === 110 || r === 111) {
      // Orphan child rows with no parent job span
      row[41] = 750;
      row[43] = 46040;
      row[75] = 200;
    } else {
      row[0] = `Beta Prospect ${((r - 2) % 8) + 1}`;
      row[1] = `Beta Pipeline ${r - 1}`;
      row[32] = 1200;
    }
    pipelineVals.push(row);
  }

  const confirmedVals = [makeConfirmedHeaders(107), new Array(107).fill("")];
  const confirmedForms = [new Array(107).fill(""), new Array(107).fill("")];
  const apWipeRows = new Set([39, 40, 45, 52]); // AP40, AP41, AP46, AP53 (0-based)
  for (let r = 2; r < 60; r++) {
    const pop = makePopulatedJobRow(r + 1, {
      client: `Beta Client ${(r % 12) + 1}`,
      jobName: `Beta Confirmed ${r - 1}`,
      wipeApFormula: apWipeRows.has(r),
      colCount: 107,
    });
    confirmedVals.push(pop.vals);
    confirmedForms.push(pop.forms);
  }

  const layoutMap = [];
  for (let i = 0; i < 2002; i++) {
    layoutMap.push({
      id: makeSyntheticUuid(50000 + i),
      client_id: clientId,
      tab_type: i < 200 ? "Confirmed" : "Pipeline",
      entity_key: `slot:${i}`,
      sheet_row_num: (i % 1000) + 2,
      child_row_count: 0,
    });
  }

  const tables = {
    clients: [makeClientRowRecord({ clientId, clientName, clientSheetId, masterSheetId })],
    pulse_jobs: pulseJobs,
    pulse_sheet_bridge_layout_map: layoutMap,
  };

  return {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    tables,
    confirmedGrid: { values: confirmedVals, formulas: confirmedForms },
    pipelineGrid: { values: pipelineVals },
    orphanRowNums: [111, 112],
    snapshot: makeFormatV2Snapshot({ clientId, clientName, tables }),
  };
}

/**
 * Archetype C: #REF! / #VALUE! / #DIV/0! error-cell fixture
 * (Salaries!I360="#REF!", KeyInfo!I32="#REF!", Monthly!M1="#REF!", Dashboard!AP109="#DIV/0!",
 * Confirmed!AP static overrides, bpVsSnapWipes).
 */
export function buildRefValueErrorTenantFixture({
  clientName = "Client Gamma",
  clientId = makeSyntheticUuid(3),
  clientSheetId = "sheet-gamma-client",
  masterSheetId = "sheet-gamma-master",
} = {}) {
  const salariesVals = Array.from({ length: 362 }, () => new Array(15).fill(""));
  salariesVals[359][8] = "#REF!"; // Salaries!I360

  const keyInfoVals = Array.from({ length: 50 }, () => new Array(30).fill(""));
  keyInfoVals[31][8] = "#REF!"; // KeyInfo!I32
  keyInfoVals[27][23] = "Client Gamma"; // KeyInfo!X28

  const monthlyVals = Array.from({ length: 10 }, () => new Array(20).fill(""));
  monthlyVals[0][12] = "#REF!"; // Monthly!M1

  const dashboardVals = Array.from({ length: 120 }, () => new Array(50).fill(""));
  dashboardVals[108][41] = "#DIV/0!"; // Dashboard!AP109

  const confirmedVals = [makeConfirmedHeaders(107), new Array(107).fill("")];
  const confirmedForms = [new Array(107).fill(""), new Array(107).fill("")];
  for (let r = 2; r < 12; r++) {
    const pop = makePopulatedJobRow(r + 1, {
      client: `Gamma Client ${r - 1}`,
      jobName: `Gamma Project ${r - 1}`,
      isRetainer: true,
      wipeApFormula: true, // Confirmed!AP wiped to static override
      colCount: 107,
    });
    confirmedVals.push(pop.vals);
    confirmedForms.push(pop.forms);
  }

  const tables = {
    clients: [makeClientRowRecord({ clientId, clientName, clientSheetId, masterSheetId })],
    pulse_client_tab_blueprints: [
      {
        client_id: clientId,
        client_name: clientName,
        tab_name: "Salaries",
        row_count: 362,
        col_count: 15,
        base_values_grid: salariesVals,
        formulas_blueprint: [],
        notes_meta: {},
      },
      {
        client_id: clientId,
        client_name: clientName,
        tab_name: "KeyInfo",
        row_count: 50,
        col_count: 30,
        base_values_grid: keyInfoVals,
        formulas_blueprint: [],
        notes_meta: {},
      },
      {
        client_id: clientId,
        client_name: clientName,
        tab_name: "Monthly",
        row_count: 10,
        col_count: 20,
        base_values_grid: monthlyVals,
        formulas_blueprint: [],
        notes_meta: { __derived_values_stripped: true },
      },
      {
        client_id: clientId,
        client_name: clientName,
        tab_name: "Dashboard",
        row_count: 120,
        col_count: 50,
        base_values_grid: dashboardVals,
        formulas_blueprint: [],
        notes_meta: {},
      },
    ],
  };

  return {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    salariesVals,
    keyInfoVals,
    monthlyVals,
    dashboardVals,
    confirmedGrid: { values: confirmedVals, formulas: confirmedForms },
    tables,
    snapshot: makeFormatV2Snapshot({ clientId, clientName, tables }),
  };
}

/**
 * Archetype D: Formula-wipe zone fixture (Confirmed!AP static overrides vs =AG<row>,
 * Pipeline!AL static serial vs =F<row>, OutgNotes!CH:HG parser formulas vs wiped,
 * Outgoings Row 300 JSON & Row 304:305 VAT).
 */
export function buildFormulaWipeZoneFixture({
  clientName = "Client Delta",
  clientId = makeSyntheticUuid(4),
  clientSheetId = "sheet-delta-client",
  masterSheetId = "sheet-delta-master",
} = {}) {
  const outgoingsVals = Array.from({ length: 306 }, () => new Array(50).fill(""));
  const outgoingsForms = Array.from({ length: 306 }, () => new Array(50).fill(""));
  outgoingsVals[0][0] = "Category";
  outgoingsVals[0][6] = "2026-01";
  outgoingsVals[0][7] = "2026-02";
  outgoingsVals[125][0] = "Other expenses";
  outgoingsVals[126][0] = "Software";
  outgoingsVals[126][6] = 240;
  outgoingsVals[127][0] = "Formula Rent";
  outgoingsVals[127][6] = 1000;
  outgoingsForms[127][6] = "=G128";
  outgoingsVals[223][0] = "Total other expenses";
  // Row 300 (r0=299) JSON & Rows 304:305 (r0=303,304) Cash/Accrual VAT
  outgoingsVals[299][6] = JSON.stringify([{ id: "exp-1", amount: 240 }]);
  outgoingsVals[303][6] = 48;
  outgoingsVals[304][6] = 48;

  const outgNotesVals = Array.from({ length: 120 }, () => new Array(215).fill(""));
  const outgNotesFormsWiped = Array.from({ length: 120 }, () => new Array(215).fill(""));
  const outgNotesFormsIntact = Array.from({ length: 120 }, () => new Array(215).fill(""));
  for (let r = 2; r < 20; r++) {
    outgNotesFormsIntact[r][85] = `=IF(A${r + 1}="","",A${r + 1})`; // CH column (c0=85)
  }

  return {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    outgoings: { values: outgoingsVals, formulas: outgoingsForms },
    outgNotes: {
      values: outgNotesVals,
      formulasIntact: outgNotesFormsIntact,
      formulasWiped: outgNotesFormsWiped,
    },
    confirmedAp: {
      intact: makePopulatedJobRow(5, { client: "Delta Client", jobName: "Delta Retainer", wipeApFormula: false }),
      wiped: makePopulatedJobRow(5, { client: "Delta Client", jobName: "Delta Retainer", wipeApFormula: true }),
    },
    pipelineAl: {
      intact: makePopulatedJobRow(5, { client: "Delta Prospect", jobName: "Delta Deal", wipeAlFormula: false }),
      wiped: makePopulatedJobRow(5, { client: "Delta Prospect", jobName: "Delta Deal", wipeAlFormula: true }),
    },
  };
}

/**
 * Archetype E: Virtual client_mode="supabase", sheet_bridge_mode="off" fixture
 * (17 Confirmed jobs, 0 Pipeline, 0 bridge baselines, __derived_values_stripped: true on derived blueprints).
 */
export function buildVirtualSupabaseOnlyTenantFixture({
  clientName = "Client Epsilon",
  clientId = makeSyntheticUuid(5),
  clientSheetId = "sb-client-epsilon",
  masterSheetId = "sb-master-epsilon",
} = {}) {
  const pulseJobs = [];
  for (let i = 0; i < 17; i++) {
    pulseJobs.push({
      id: makeSyntheticUuid(60000 + i),
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: i + 2,
      sheet_child_row_count: 0,
      customer_name: `Epsilon Client ${(i % 5) + 1}`,
      job_name: `Epsilon Job ${i + 1}`,
      project_code: `EPS-${i + 1}`,
      revenue: 3000 + i * 100,
      status: "Confirmed",
      extra_fields: {},
    });
  }

  const strippedDerivedTabs = [
    "ConfCalcs",
    "PipeCalcs",
    "Monthly",
    "InvoicesSent",
    "RevenueConf",
    "RevenuePipe",
    "CashIncomingConf",
    "CashIncomingPipe",
    "ContrPayments",
  ].map((tabName) => ({
    client_id: clientId,
    client_name: clientName,
    tab_name: tabName,
    row_count: tabName === "ConfCalcs" ? 5002 : tabName === "Monthly" ? 2773 : 216,
    col_count: tabName === "ConfCalcs" ? 263 : 95,
    base_values_grid: [],
    formulas_blueprint: [],
    notes_meta: { __derived_values_stripped: true },
    blueprint_format_version: 2,
    updated_at: "2026-12-01T00:50:00.000Z",
  }));

  const clientRow = makeClientRowRecord({
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    modes: {
      client_mode: "supabase",
      master_mode: "supabase",
      sheet_bridge_mode: "off",
      grid_storage_retired: true,
    },
  });

  const tables = {
    clients: [clientRow],
    pulse_jobs: pulseJobs,
    pulse_sheet_bridge_baselines: [],
    pulse_client_tab_blueprints: strippedDerivedTabs,
    crm_deals_raw: [],
    time_entries_raw: [],
  };

  return {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    clientRow,
    tables,
    snapshot: makeFormatV2Snapshot({ clientId, clientName, tables }),
  };
}

/**
 * Pure-relational Phase 9 tenant fixture (`phase9_calc_mode: "pure_relational"`,
 * `grid_storage_retired: true`, `sheet_bridge_mode: "off"`, zero `pulse_client_tab_blueprints`).
 * All records strictly conform to `supabase/migrations/*.sql` columns for `strictSchema: true`.
 */
export function buildPureRelationalPhase9TenantFixture({
  clientId = makeSyntheticUuid(9501),
  clientName = "Pure Rel Phase9 Tenant",
  clientSheetId = "sb-client-pure-rel-phase9",
  masterSheetId = "sb-master-pure-rel-phase9",
  reconSheetId = "sb-recon-pure-rel-phase9",
  includeTabHeaders = false,
  taxPaymentMethod = "Standard",
  phase9CalcMode = "pure_relational",
} = {}) {
  const normKey = clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const MONTH_LABELS = [];
  const SHORT_M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  for (let i = 0; i < 36; i++) {
    const dt = new Date(Date.UTC(2025, 3 + i, 1));
    MONTH_LABELS.push(`${SHORT_M[dt.getUTCMonth()]} ${String(dt.getUTCFullYear()).slice(-2)}`);
  }

  const clientRow = {
    id: clientId,
    client_name: clientName,
    normalized_key: normKey,
    status: "live",
    client_sheet_id: clientSheetId,
    master_sheet_id: masterSheetId,
    recon_sheet_id: reconSheetId,
    client_mode: "supabase",
    master_mode: "supabase",
    jobs_mode: "relational",
    jobs_read_mode: "relational",
    jobs_write_mode: "relational_direct",
    inputs_mode: "relational",
    inputs_read_mode: "relational",
    financials_mode: "relational",
    financials_read_mode: "relational",
    recon_mode: "relational",
    recon_read_mode: "relational",
    master_ingestion_mode: "relational",
    master_read_mode: "relational",
    client_compute_mode: "native",
    master_compute_mode: "native",
    comparison_exec_mode: "relational",
    proactive_exec_mode: "relational",
    calc_exec_mode: "relational",
    automator_exec_mode: "relational",
    sync_orchestrator_mode: "relational",
    phase8_mode: "pure_relational",
    phase9_calc_mode: phase9CalcMode,
    bridge_codec_mode: "direct_sql",
    stage1_read_mode: "pure_entity",
    stage2_write_mode: "pure_entity",
    stage3_automator_mode: "pure_entity",
    grid_storage_retired: true,
    metadata: {
      setupMode: false,
      pulseLive: true,
      accountingTool: "Xero",
      crmTool: "HubSpot",
      crmDrives: "Pipeline",
      sheet_bridge_mode: "off",
      bridge_codec_mode: "direct_sql",
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      grid_storage_retired: true,
      ...(includeTabHeaders
        ? {
            relational_jobs_state: {
              tabHeaders: {
                Confirmed: makeConfirmedHeaders(107),
                Pipeline: makeConfirmedHeaders(107),
              },
            },
          }
        : {}),
    },
  };

  const clientKeyInfoGrid = Array.from({ length: 30 }, () => []);
  clientKeyInfoGrid[0][0] = "v2.458";
  clientKeyInfoGrid[3][1] = 46387; // Corp tax deadline
  clientKeyInfoGrid[4][3] = "£";
  clientKeyInfoGrid[5][3] = ",";
  clientKeyInfoGrid[6][1] = "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec";
  clientKeyInfoGrid[8][1] = "Accrual";
  clientKeyInfoGrid[9][1] = taxPaymentMethod === "Standard" ? "" : taxPaymentMethod;
  clientKeyInfoGrid[7][3] = "Contractors";
  clientKeyInfoGrid[14][1] = "Revenue";
  clientKeyInfoGrid[15][1] = "Yes";
  clientKeyInfoGrid[19][1] = "Notes metadata";
  clientKeyInfoGrid[11][7] = "Main Bank";

  const perfHeaderRaw = new Array(50).fill("");
  perfHeaderRaw[0] = "P&L";
  for (let i = 0; i < 12; i++) perfHeaderRaw[6 + i] = MONTH_LABELS[i];
  perfHeaderRaw[18] = "FY1";
  for (let i = 0; i < 12; i++) perfHeaderRaw[21 + i] = MONTH_LABELS[12 + i];
  perfHeaderRaw[33] = "FY2";
  for (let i = 0; i < 12; i++) perfHeaderRaw[36 + i] = MONTH_LABELS[24 + i];
  perfHeaderRaw[48] = "FY3";

  const makeStmtRow = (type, rowIdx, label, section = "", val = 0) => ({
    id: makeSyntheticUuid(9600 + rowIdx + (type === "dashboard" ? 100 : type === "gp_by_pl" ? 200 : 0)),
    client_id: clientId,
    client_name: clientName,
    statement_type: type,
    row_index: rowIdx,
    section,
    line_label: label,
    fy1_months: new Array(12).fill(val),
    fy1_total: val * 12,
    fy2_months: new Array(12).fill(val),
    fy2_total: val * 12,
    fy3_months: new Array(12).fill(val),
    fy3_total: val * 12,
    raw_row: rowIdx === 1 ? perfHeaderRaw : [label, "", "", "", "", "", ...new Array(12).fill(val), val * 12],
  });

  const cashHeaderRaw = ["Cashflow", ...MONTH_LABELS];
  const makeCashRow = (rowIdx, label, fillVal = 0) => ({
    client_id: clientId,
    client_name: clientName,
    row_index: rowIdx,
    section: "cash",
    line_label: label,
    monthly_values: new Array(36).fill(fillVal),
    raw_row: rowIdx === 1 ? cashHeaderRaw : [label, ...new Array(36).fill(fillVal)],
  });

  const calcsRollups = Array.from({ length: 36 }, (_, i) => {
    const dt = new Date(Date.UTC(2025, 3 + i, 1));
    const serial = Math.round((dt.getTime() - Date.UTC(1899, 11, 30)) / 86400000);
    return {
      id: makeSyntheticUuid(9700 + i),
      client_id: clientId,
      client_name: clientName,
      month_index: i + 1,
      month_serial: serial,
      iso_month: `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`,
      confirmed_revenue: 5000,
      confirmed_net_income: 5000,
      confirmed_direct_costs: 1000,
      pipeline_revenue: 1000,
      pipeline_income: 1000,
      pipeline_direct_costs: 0,
      confirmed_cash_in: 5000,
      pipeline_cash_in: 0,
      confirmed_direct_costs_out: 1000,
      pipeline_direct_costs_out: 0,
      raw_row: [serial],
    };
  });

  const jobConfId = makeSyntheticUuid(9801);
  const jobPipeId = makeSyntheticUuid(9802);
  const empId = makeSyntheticUuid(9810);
  const outgId = makeSyntheticUuid(9820);
  const budId = makeSyntheticUuid(9830);
  const period2611Id = makeSyntheticUuid(9840);

  const salHeader0 = [];
  salHeader0[0] = "Name";
  salHeader0[1] = "Role";
  for (let m = 0; m < 36; m++) salHeader0[11 + m * 7] = MONTH_LABELS[m];

  const outgHeader0 = [];
  outgHeader0[0] = "Category";
  for (let i = 0; i < 12; i++) outgHeader0[7 + i] = MONTH_LABELS[i];
  for (let i = 0; i < 12; i++) outgHeader0[22 + i] = MONTH_LABELS[12 + i];
  for (let i = 0; i < 12; i++) outgHeader0[37 + i] = MONTH_LABELS[24 + i];

  const reconKiGrid = Array.from({ length: 30 }, () => []);
  reconKiGrid[11][7] = "Main Bank";

  const plCompRows = Array.from({ length: 120 }, () => []);
  plCompRows[88][4] = "600 - Office";

  const tables = {
    clients: [clientRow],
    tenant_key_info: [
      {
        client_id: clientId,
        client_name: clientName,
        normalized_key: normKey,
        fy_start_date: 45748,
        revenue_or_income_mode: "Revenue",
        direct_costs_mode: "Contractors",
        accounting_tool: "Xero",
        crm_tool: "HubSpot",
        crm_drives: "Pipeline",
        primary_currency: "GBP",
        currency_symbol: "£",
        vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
        vat_payment_scheme: "Accrual",
        vat_rate: 0.2,
        tax_payment_method: taxPaymentMethod,
        use_gross_profit_method: "Yes",
        cashflow_contractors_method: "Notes metadata",
        thousands_separator: ",",
        job_costing_style: "Standard",
        standard_charge_out_rate: 0,
        contractor_day_rate: 0,
        no_end_date_retainer_months: 18,
        bank_account_details: [{ name: "Main Bank", id: "acc-main-1" }],
      },
    ],
    pulse_financial_configs: [
      {
        client_id: clientId,
        client_name: clientName,
        client_key_info_grid: clientKeyInfoGrid,
        client_key_info_notes: {},
        error_check_grid: [],
        tab_meta: {
          KeyInfo: { present: true, row_count: 30, col_count: 10, notes_grid: {} },
          Cash: { present: true, row_count: 77, col_count: 37, notes_grid: { "3:1": "Opening note" } },
          Performance: { present: true, row_count: 70, col_count: 50, notes_grid: {} },
          Dashboard: { present: true, row_count: 200, col_count: 50, notes_grid: {} },
          GPbyPL: { present: true, row_count: 120, col_count: 50, notes_grid: {} },
          VAT: { present: true, row_count: 40, col_count: 45, notes_grid: {} },
          Year0Data: { present: true, row_count: 50, col_count: 20, notes_grid: {} },
        },
        formula_blueprints: {},
      },
    ],
    pulse_financial_statements: [
      makeStmtRow("performance", 1, "P&L", "header", 0),
      makeStmtRow("performance", 6, "Pipeline revenue", "revenue", 1000),
      makeStmtRow("performance", 8, "Manual revenue adj", "revenue", 0),
      makeStmtRow("performance", 63, "Corporation tax", "tax", -500),
      makeStmtRow("dashboard", 1, "Dashboard", "header", 0),
      makeStmtRow("dashboard", 15, "Total Revenue", "revenue", 5000),
      makeStmtRow("gp_by_pl", 1, "GP by PL", "header", 0),
    ],
    pulse_cashflow_lines: [
      makeCashRow(1, "Cashflow", 0),
      makeCashRow(4, "Opening bank balance", 50000),
      makeCashRow(6, "Confirmed revenue incoming", 5000),
      makeCashRow(8, "Direct costs outgoing", -1000),
      makeCashRow(10, "Salaries outgoing", -2000),
      makeCashRow(12, "Contractors", 0),
      makeCashRow(14, "Dividends", 0),
      makeCashRow(16, "Other expenses", -500),
      makeCashRow(19, "Corporation tax", 0),
      makeCashRow(21, "VAT", 0),
      makeCashRow(34, "Closing bank balance", 51500),
      makeCashRow(36, "Actual closing balance", 51500),
    ],
    pulse_cash_adjustments: [
      {
        client_id: clientId,
        client_name: clientName,
        sheet_row_num: 14,
        sheet_col_idx: 2,
        period_ym: "2025-05",
        line_key: "dividends",
        numeric_value: null,
        raw_value: "",
        formula: "",
        cell_note: "Preserved core note",
        section_key: "cash",
        semantic_line_key: "dividends",
        semantic_formula: "",
      },
      {
        client_id: clientId,
        client_name: clientName,
        sheet_row_num: 21,
        sheet_col_idx: 20,
        period_ym: "2026-11",
        line_key: "vat",
        numeric_value: null,
        raw_value: "",
        formula: "",
        cell_note: "",
        section_key: "cash",
        semantic_line_key: "vat",
        semantic_formula: "",
      },
    ],
    pulse_vat_schedules: [
      {
        client_id: clientId,
        client_name: clientName,
        row_index: 1,
        scheme: "Accrual",
        line_label: "VAT",
        fy1_months: MONTH_LABELS.slice(0, 12),
        fy2_months: MONTH_LABELS.slice(12, 24),
        fy3_months: MONTH_LABELS.slice(24, 36),
        raw_row: ["VAT", ...MONTH_LABELS],
      },
      {
        client_id: clientId,
        client_name: clientName,
        row_index: 8,
        scheme: "Accrual",
        line_label: "VAT payable",
        fy1_months: new Array(12).fill(0),
        fy2_months: new Array(12).fill(0),
        fy3_months: new Array(12).fill(0),
        raw_row: ["VAT payable"],
      },
    ],
    pulse_year0_lines: [
      {
        client_id: clientId,
        client_name: clientName,
        row_index: 1,
        section: "header",
        line_label: "Year 0",
        fy0_months: new Array(12).fill(""),
        fy0_total: 0,
        raw_row: ["Year 0"],
      },
    ],
    pulse_job_monthly_rollups: calcsRollups,
    pulse_employees: [
      {
        id: empId,
        client_id: clientId,
        client_name: clientName,
        sort_order: 4,
        sheet_row_num: 4,
        employee_name: "Alice Director",
        role_title: "Director",
        fte_salary: 60000,
        fte: 1,
        start_date: "1-Apr-2025",
        end_date: "",
        delivery_pct: 0.5,
        student_loan_plan: "None",
        pension_pct: "5%",
        monthly_overrides: {},
        monthly_ym_overrides: {},
        monthly_forecasts: {},
        monthly_ym_forecasts: {},
        monthly_effective: {},
        monthly_ym_effective: {},
        raw_scalars: { "0": "Alice Director", "1": "Director", "2": 60000, "3": 1 },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
    ],
    pulse_outgoing_items: [
      {
        id: outgId,
        client_id: clientId,
        client_name: clientName,
        section: "expense",
        sort_order: 126,
        sheet_row_num: 126,
        name: "600 - Office",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 0,
        is_hidden: false,
        is_system_row: false,
        monthly_amounts: { "26": 500 },
        monthly_ym_amounts: { "2026-11": 500 },
        fy_totals: {},
        raw_scalars: { "0": "600 - Office", "1": "Yes" },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
    ],
    pulse_contractor_entries: [],
    pulse_budget_items: [
      {
        id: budId,
        client_id: clientId,
        client_name: clientName,
        section: "expense",
        sort_order: 149,
        sheet_row_num: 149,
        name: "600 - Office",
        equiv_salary: 0,
        delivery_pct: 0,
        making_up_cos_pct: 0,
        monthly_values: {},
        monthly_ym_values: {},
        fy_totals: {},
        raw_scalars: { "0": "600 - Office" },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
    ],
    pulse_nb_to_find: [
      {
        id: makeSyntheticUuid(9850),
        client_id: clientId,
        client_name: clientName,
        use_targets: false,
        use_budget_for_targets: false,
        direct_costs_pct: 0,
        manual_revenue_targets: {},
        manual_direct_costs: {},
        total_income_targets: {},
        budget_targets: {},
        dc_calc_row: {},
        use_nb_flags: {},
        reconciled_rollups: { rowCount: 30, rows: { "0": { "0": "NB to find" } } },
        salaries_rollups: { rowCount: 368, rows: { "0": Object.fromEntries(salHeader0.map((v, idx) => [String(idx), v]).filter(([, v]) => v)) } },
        outgoings_rollups: { rowCount: 305, rows: { "0": Object.fromEntries(outgHeader0.map((v, idx) => [String(idx), v]).filter(([, v]) => v)) } },
        budget_rollups: { rowCount: 260, rows: { "0": { "0": "Budget" } } },
        raw_cells: {},
        custom_formulas: {},
        cell_notes: {},
        ym_manual_revenue_targets: {},
        ym_manual_direct_costs: {},
        ym_total_income_targets: {},
        ym_budget_targets: {},
        ym_use_nb_flags: {},
        field_formulas: {},
        field_notes: {},
      },
    ],
    pulse_retainer_series: [],
    pulse_jobs: [
      {
        id: jobConfId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "confirmed",
        retainer_series_id: null,
        sort_order: 3,
        sheet_row_num: 3,
        sheet_child_row_count: 0,
        customer_name: "Alpha Ltd",
        job_name: "Phase 9 Core Build",
        project_code: "P9-001",
        date_confirmed: "1-Nov-2026",
        lead_source: "Direct",
        uneven_split: "",
        revenue: 5000,
        direct_costs: 1000,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        job_type: "Project",
        product_line: "",
        start_date: "1-Nov-2026",
        end_date: "30-Nov-2026",
        likelihood_pct: null,
        copied_to_confirmed: "",
        is_job_costing: false,
        raw_scalars: { "0": "Alpha Ltd", "1": "Phase 9 Core Build", "2": "P9-001", "32": 5000, "34": "Yes", "35": "Project", "36": "1-Nov-2026", "37": "30-Nov-2026" },
        custom_formulas: {},
        extra_fields: { _externalLinks: { sheetUrl: "https://docs.google.com/spreadsheets/d/ext1", tabName: "Alpha" } },
        cell_notes: { "0:32": "Preserved job note" },
        field_formulas: {},
        field_notes: { revenue: "Preserved job note" },
      },
      {
        id: jobPipeId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "pipeline",
        retainer_series_id: null,
        sort_order: 3,
        sheet_row_num: 3,
        sheet_child_row_count: 0,
        customer_name: "Beta Co",
        job_name: "Pipeline Opportunity",
        project_code: "P9-P1",
        date_confirmed: "15-Nov-2026",
        lead_source: "Referral",
        uneven_split: "",
        revenue: 3000,
        direct_costs: 0,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        job_type: "Project",
        product_line: "",
        start_date: "1-Dec-2026",
        end_date: "31-Dec-2026",
        likelihood_pct: 0.75,
        copied_to_confirmed: "",
        is_job_costing: false,
        raw_scalars: { "0": "Beta Co", "1": "Pipeline Opportunity", "2": "P9-P1", "32": 3000, "34": "Yes", "35": "Project", "36": "1-Dec-2026", "37": "31-Dec-2026", "39": 0.75 },
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
    ],
    pulse_job_invoices: [
      {
        id: makeSyntheticUuid(9860),
        client_id: clientId,
        client_name: clientName,
        job_id: jobConfId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: 5000,
        invoice_ref: "INV-9001",
        send_date: "15-Nov-2026",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: false,
        raw_cells: { "0": 5000, "2": "15-Nov-2026", "3": 30, "4": "Sent", "6": "INV-9001" },
        custom_formulas: {},
        cell_notes: { "0": "Preserved inv note" },
        field_formulas: {},
        field_notes: { amount: "Preserved inv note" },
      },
    ],
    pulse_job_expenses: [],
    pulse_retainer_periods: [],
    pulse_sheet_bridge_layout_map: [],
    pulse_client_tab_blueprints: [], // CRITICAL: zero blueprints!
    bank_recon_periods: [
      {
        id: period2611Id,
        client_id: clientId,
        client_name: clientName,
        month_key: "2611",
        iso_month: "2026-11",
        accounting_platform: "Xero",
        is_complete: true,
        actuals_summary: {
          "Other expenses": { out: "500.00", in: "", net: -500, formattedNet: "-£500.00" },
        },
        comparisons_json: [{ rowNum: 20, cells: ["Opening bank balance", "50000", "50000", "0"] }],
        breakdowns_json: { revenue: [], contractors: [], directCosts: [] },
        pl_adds_json: [{ rowNum: 3, accountName: "600 - Office", amount: 500 }],
        row_count: 10,
        col_count: 105,
        raw_da1: "Xero",
        raw_cr2: { value: true },
        period_frame: {
          hasDa1: true,
          headerRows: [[], []],
          sparseCells: [
            [0, 104, "Xero"],
            [1, 95, true],
            [2, 20, "Other expenses"],
            [2, 21, 500],
            [2, 23, -500],
            [2, 103, "600 - Office"],
            [2, 104, 500],
          ],
        },
        notes_grid: {
          __bg_colors: {
            "2:1": { red: 0.8509804, green: 0.91764706, blue: 0.827451 },
          },
        },
      },
    ],
    bank_recon_items: [
      {
        id: makeSyntheticUuid(9870),
        client_id: clientId,
        client_name: clientName,
        period_id: period2611Id,
        month_key: "2611",
        item_type: "reconciled",
        row_index: 3,
        is_reconciled: true,
        txn_date: "12-Nov-26",
        account_name: "Main Bank",
        payee: "Stationery Shop",
        particulars: "Paper & ink",
        reference: "REF-1",
        out_amount: 500,
        in_amount: 0,
        net_amount: -500,
        vat_amount: 0,
        category: "600 - Office",
        vat_applies: "No",
        is_new: true,
        is_excluded: false,
        matched_cell_coord: "",
        is_resolved: false,
        metadata: {},
        raw_row: ["", 46338, "Main Bank", "Stationery Shop", "Paper & ink", "", "REF-1", "", 500, "", "", "", "", "", "", "", "600 - Office"],
        raw_cp: { value: null },
      },
      {
        id: makeSyntheticUuid(9871),
        client_id: clientId,
        client_name: clientName,
        period_id: period2611Id,
        month_key: "2611",
        item_type: "unreconciled",
        row_index: 4,
        is_reconciled: false,
        txn_date: "20-Nov-26",
        account_name: "",
        payee: "Courier Ltd",
        particulars: "Delivery",
        reference: "",
        out_amount: 120,
        in_amount: 0,
        net_amount: 100,
        vat_amount: 20,
        category: "600 - Office",
        vat_applies: "Yes",
        is_new: false,
        is_excluded: false,
        matched_cell_coord: "",
        is_resolved: false,
        metadata: {},
        raw_row: ["", "", 46346, "Courier Ltd", "Delivery", -120, "", "", "", "600 - Office", "Yes"],
        raw_cp: { value: null },
      },
    ],
    pulse_recon_configs: [
      {
        client_id: clientId,
        client_name: clientName,
        pl_adds_grid: [],
        data_grid: [],
        key_info_grid: reconKiGrid,
        template_meta: { values_grid: [["Header"]] },
        tab_list: [{ tab_name: "KeyInfo" }, { tab_name: "2611" }, { tab_name: "Template" }],
      },
    ],
    pulse_master_comparisons: [
      {
        id: makeSyntheticUuid(9880),
        client_id: clientId,
        client_name: clientName,
        comparison_type: "pl_comp",
        mode_label: "native",
        discrepancy_count: 0,
        secondary_discrepancy_count: 0,
        scanned_count: 1,
        rows_grid: plCompRows,
        summary_meta: {},
      },
    ],
  };

  return {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    reconSheetId,
    jobConfId,
    jobPipeId,
    tables,
  };
}
