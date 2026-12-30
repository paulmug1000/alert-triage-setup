// Pure-relational multi-FY (>3 FY) & overflow (sheet_row_num = null) test fixture.
// Zero PII, zero secrets, zero real client names or sheet IDs.

function makeUuid(n) {
  return `00000000-0000-4000-8000-${Number(n || 1).toString(16).padStart(12, "0")}`;
}

export const DEFAULT_MULTI_FY_OVERFLOW_YMS = Object.freeze({
  inWindowYm: "2026-06",
  fy4OutOfWindowYm: "2029-06",
  fy5OutOfWindowYm: "2030-11",
});

/**
 * Builds deterministic rows for a pure-relational multi-FY overflow tenant.
 * Every entity row uses `sheet_row_num: null`, `sheet_bridge_mode: "off"`,
 * and `jobs_write_mode: "direct"`.
 */
export function makeMultiFyOverflowTenant({
  seed = 26200,
  fyCount = 5,
  fyStartDate = "2026-04-01",
  currency = "EUR",
  thousandsSeparator = ".",
} = {}) {
  const base = Number(seed) || 26200;
  const cleanFyCount = Math.max(4, Number(fyCount) || 5);
  const currencySymbol = currency === "EUR" ? "€" : currency === "USD" ? "$" : "£";

  const clientId = makeUuid(base);
  const clientName = `MultiFyOverflow${base}`;
  const normalizedKey = clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const clientSheetId = `synth_multify_client_${base}`;
  const masterSheetId = `synth_multify_master_${base}`;

  const confirmedJobId = makeUuid(base + 1);
  const pipelineJobId = makeUuid(base + 2);
  const employeeId = makeUuid(base + 3);
  const contractorItemId = makeUuid(base + 4);
  const expenseItemId = makeUuid(base + 5);
  const budgetItemId = makeUuid(base + 6);

  const { inWindowYm, fy4OutOfWindowYm, fy5OutOfWindowYm } = DEFAULT_MULTI_FY_OVERFLOW_YMS;

  const client = {
    id: clientId,
    client_name: clientName,
    normalized_key: normalizedKey,
    status: "live",
    client_sheet_id: clientSheetId,
    master_sheet_id: masterSheetId,
    jobs_mode: "relational",
    jobs_read_mode: "relational",
    inputs_mode: "relational",
    inputs_read_mode: "relational",
    metadata: {
      setupMode: false,
      pulseLive: true,
      accountingTool: "Xero",
      crmTool: "HubSpot",
      crmDrives: "Pipeline",
      sheet_bridge_mode: "off",
      client_compute_mode: "native",
      master_compute_mode: "native",
      comparison_exec_mode: "relational",
      jobs_write_mode: "direct",
      jobs_mode: "relational",
      jobs_read_mode: "relational",
      inputs_mode: "relational",
      inputs_read_mode: "relational",
      fy_count: cleanFyCount,
    },
  };

  const tenantKeyInfo = {
    client_id: clientId,
    client_name: clientName,
    normalized_key: normalizedKey,
    fy_start_date: fyStartDate,
    sheet_fy_start_date: fyStartDate,
    fy_count: cleanFyCount,
    primary_currency: currency,
    currency_symbol: currencySymbol,
    thousands_separator: thousandsSeparator,
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    accounting_tool: "Xero",
    crm_tool: "HubSpot",
    crm_drives: "Pipeline",
    invoice_method: "Whole",
    extended_fy_meta: { fyCount: cleanFyCount, startDate: fyStartDate },
  };

  const jobs = [
    {
      id: confirmedJobId, client_id: clientId, client_name: clientName, tab_type: "confirmed", sort_order: 1,
      sheet_row_num: null, sheet_child_row_count: 0, customer_name: "Northstar Studio",
      job_name: "Multi-year platform build", project_code: `MFO-${base}-C`, revenue: 120000, direct_costs: 24000,
      recharged_expenses: 0, vat_applicable: "Yes", job_type: "Project",
      start_date: `${inWindowYm}-01`, end_date: `${fy5OutOfWindowYm}-30`, no_end_date: false,
    },
    {
      id: pipelineJobId, client_id: clientId, client_name: clientName, tab_type: "pipeline", sort_order: 1,
      sheet_row_num: null, sheet_child_row_count: 0, customer_name: "Harbour Labs",
      job_name: "FY4 expansion retainer", project_code: `MFO-${base}-P`, revenue: 60000, direct_costs: 12000,
      recharged_expenses: 0, vat_applicable: "Yes", job_type: "Project",
      start_date: `${fy4OutOfWindowYm}-01`, end_date: `${fy5OutOfWindowYm}-30`, no_end_date: false, likelihood_pct: 0.75,
    },
  ];

  const employees = [
    {
      id: employeeId,
      client_id: clientId,
      client_name: clientName,
      sort_order: 1,
      sheet_row_num: null,
      employee_name: "Alex Morgan",
      role_title: "Principal Engineer",
      fte_salary: 84000,
      fte: 1,
      start_date: `${inWindowYm}-01`,
      end_date: "",
      delivery_pct: 0.8,
      student_loan_plan: "None",
      pension_pct: "5%",
      monthly_overrides: {},
      monthly_forecasts: {},
      monthly_effective: { [inWindowYm]: 7000, [fy4OutOfWindowYm]: 7500, [fy5OutOfWindowYm]: 8000 },
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];

  const outgoingItems = [
    {
      id: contractorItemId,
      client_id: clientId,
      client_name: clientName,
      section: "contractor",
      sort_order: 1,
      sheet_row_num: null,
      name: "Apex Delivery Contractor",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { [inWindowYm]: 2500, [fy4OutOfWindowYm]: 2800, [fy5OutOfWindowYm]: 3100 },
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
    },
    {
      id: expenseItemId,
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sort_order: 1,
      sheet_row_num: null,
      name: "Cloud Infrastructure",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { [inWindowYm]: 1200, [fy4OutOfWindowYm]: 1500, [fy5OutOfWindowYm]: 1800 },
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];

  const budgetItems = [
    {
      id: budgetItemId,
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sort_order: 1,
      sheet_row_num: null,
      fy_start_ym: "2029-04",
      name: "Cloud Infrastructure",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: {},
      monthly_ym_values: { [inWindowYm]: 1200, [fy4OutOfWindowYm]: 1600, [fy5OutOfWindowYm]: 1900 },
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];

  const ids = {
    clientId, clientName, clientSheetId, masterSheetId,
    confirmedJobId, pipelineJobId, employeeId, contractorItemId, expenseItemId, budgetItemId,
    inWindowYm, fy4OutOfWindowYm, fy5OutOfWindowYm,
  };
  return { client, tenantKeyInfo, jobs, employees, outgoingItems, budgetItems, ids };
}

/**
 * Seeds a multi-FY overflow tenant into a Supabase client or in-memory stub.
 */
export async function seedMultiFyOverflowTenant(supabase, opts = {}) {
  const fixture = makeMultiFyOverflowTenant(opts);
  const inserts = [
    ["clients", [fixture.client]],
    ["tenant_key_info", [fixture.tenantKeyInfo]],
    ["pulse_jobs", fixture.jobs],
    ["pulse_employees", fixture.employees],
    ["pulse_outgoing_items", fixture.outgoingItems],
    ["pulse_budget_items", fixture.budgetItems],
  ];
  for (const [table, rows] of inserts) {
    const { error } = await supabase.from(table).insert(rows);
    if (error) throw new Error(`seedMultiFyOverflowTenant failed inserting ${table}: ${error.message || error}`);
  }
  return fixture.ids;
}
