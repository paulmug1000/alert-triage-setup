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
