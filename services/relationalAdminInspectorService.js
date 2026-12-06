/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 1: DIRECT RELATIONAL & SHEET BRIDGE ADMIN INSPECTORS
 * ============================================================================
 * Powers the `/pma?nav=db` direct inspection modal without loading virtual
 * sheet blueprints or `master_sheet_grids`:
 *   1. Relational domain table browser (`pulse_jobs`, `pulse_job_invoices`, ...)
 *   2. Master comparison direct inspector (`InvComp`, `DirComp`, `CRMComp`,
 *      `PLComp`, `TimeComp`, `Outgoings`)
 *   3. Sheet Bridge diagnostics (`projectRelationalTabForBridge` dry-run +
 *      `pulse_sheet_bridge_layout_map` + `pulse_sheet_bridge_baselines`)
 *   4. Execution & automation log viewer (`pulse_execution_logs`,
 *      `pulse_automation_logs`)
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadPersistedOrEvaluateMasterComparisonTab } from "./nativeMasterComparisonService.js";
import { evaluateStage1MasterComparisonTabDirect, STAGE1_RELATIONAL_COMP_TABS } from "./relationalMasterPlTimeService.js";
import { projectRelationalTabForBridge } from "./sheetBridge/sheetBridgeProjector.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalAdminInspectorService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function escapeIlikePattern_(val) {
  return String(val ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/[(),]/g, " ")
    .trim();
}

function clampPagination_(limit, offset) {
  const cleanLimit = Math.min(200, Math.max(1, Number.parseInt(limit ?? 50, 10) || 50));
  const cleanOffset = Math.max(0, Number.parseInt(offset ?? 0, 10) || 0);
  return { limit: cleanLimit, offset: cleanOffset };
}

function sliceGridWindow_(grid, maxRows = 200, maxCols = 60) {
  const safeGrid = Array.isArray(grid) ? grid : [];
  const rowCap = Math.min(500, Math.max(1, Number.parseInt(maxRows, 10) || 200));
  const colCap = Math.min(120, Math.max(1, Number.parseInt(maxCols, 10) || 60));
  const totalRows = safeGrid.length;
  let totalCols = 0;
  const rows = [];
  for (let r = 0; r < totalRows; r++) {
    const row = Array.isArray(safeGrid[r]) ? safeGrid[r] : [];
    if (row.length > totalCols) totalCols = row.length;
    if (r < rowCap) {
      rows.push(row.slice(0, colCap).map((v) => (v === null || v === undefined ? "" : v)));
    }
  }
  return {
    rows,
    totalRows,
    totalCols,
    truncatedRows: totalRows > rowCap,
    truncatedCols: totalCols > colCap,
  };
}

export const INSPECTABLE_RELATIONAL_TABLES = Object.freeze({
  pulse_jobs: Object.freeze({
    label: "Jobs & retainers",
    cols: "id, client_id, tab_type, sort_order, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, job_type, product_line, lead_source, start_date, end_date, likelihood_pct, copied_to_confirmed, is_job_costing, updated_at",
    orderBy: [{ col: "tab_type", ascending: true }, { col: "sheet_row_num", ascending: true }],
    searchCols: ["customer_name", "job_name", "project_code"],
  }),
  pulse_job_invoices: Object.freeze({
    label: "Job invoices",
    cols: "id, client_id, job_id, accounting_invoice_id, slot_order, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, is_placeholder, updated_at",
    orderBy: [{ col: "job_id", ascending: true }, { col: "slot_order", ascending: true }],
    searchCols: ["invoice_ref", "status"],
  }),
  pulse_job_expenses: Object.freeze({
    label: "Job expenses",
    cols: "id, client_id, job_id, accounting_direct_cost_id, slot_order, row_offset, slot_index, description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, is_placeholder, updated_at",
    orderBy: [{ col: "job_id", ascending: true }, { col: "slot_order", ascending: true }],
    searchCols: ["description", "external_app_id"],
  }),
  pulse_retainer_series: Object.freeze({
    label: "Retainer series",
    cols: "id, client_id, tab_type, series_type, series_key, customer_name, series_name, project_code, base_revenue, base_direct_costs, billing_interval_months, start_date, end_date, no_end_date, updated_at",
    orderBy: [{ col: "customer_name", ascending: true }, { col: "series_name", ascending: true }],
    searchCols: ["customer_name", "series_name", "project_code"],
  }),
  pulse_retainer_periods: Object.freeze({
    label: "Retainer periods",
    cols: "id, client_id, tab_type, retainer_series_id, job_id, period_index, period_ym, customer_name, job_name, start_date, end_date, revenue, direct_costs, updated_at",
    orderBy: [{ col: "period_ym", ascending: true }, { col: "period_index", ascending: true }],
    searchCols: ["customer_name", "job_name", "period_ym"],
  }),
  pulse_employees: Object.freeze({
    label: "Employees & salaries",
    cols: "id, client_id, sort_order, sheet_row_num, employee_name, role_title, fte_salary, fte, start_date, end_date, delivery_pct, pension_pct, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["employee_name", "role_title"],
  }),
  pulse_outgoing_items: Object.freeze({
    label: "Outgoings items",
    cols: "id, client_id, section, sort_order, sheet_row_num, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, is_hidden, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["name", "section"],
  }),
  pulse_contractor_entries: Object.freeze({
    label: "Contractor entries",
    cols: "id, client_id, outgoing_item_id, accounting_direct_cost_id, entry_type, sheet_row_num, sheet_col_idx, period_ym, external_app_id, amount, status, received_date, description, is_placeholder, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }, { col: "sheet_row_num", ascending: true }],
    searchCols: ["description", "external_app_id", "period_ym"],
  }),
  pulse_budget_items: Object.freeze({
    label: "Budget items",
    cols: "id, client_id, section, sort_order, sheet_row_num, name, equiv_salary, start_date, end_date, delivery_pct, fy_totals, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sort_order", ascending: true }],
    searchCols: ["name", "section"],
  }),
  pulse_nb_to_find: Object.freeze({
    label: "New business targets",
    cols: "id, client_id, use_targets, use_budget_for_targets, direct_costs_pct, updated_at",
    orderBy: [{ col: "updated_at", ascending: false }],
    searchCols: [],
  }),
  pulse_cash_adjustments: Object.freeze({
    label: "Cash adjustments",
    cols: "id, client_id, sheet_row_num, sheet_col_idx, period_ym, line_key, numeric_value, formula, cell_note, updated_at",
    orderBy: [{ col: "sheet_row_num", ascending: true }, { col: "sheet_col_idx", ascending: true }],
    searchCols: ["line_key", "period_ym"],
  }),
  pulse_cash_bank_balances: Object.freeze({
    label: "Cash bank balances",
    cols: "id, client_id, period_ym, source, basis, total_balance, updated_at",
    orderBy: [{ col: "period_ym", ascending: false }],
    searchCols: ["period_ym", "source"],
  }),
  pulse_job_monthly_rollups: Object.freeze({
    label: "Monthly rollups",
    cols: "id, client_id, month_index, iso_month, confirmed_revenue, confirmed_net_income, confirmed_direct_costs, pipeline_revenue, pipeline_income, confirmed_cash_in, updated_at",
    orderBy: [{ col: "month_index", ascending: true }],
    searchCols: ["iso_month"],
  }),
  pulse_financial_statements: Object.freeze({
    label: "Financial statements",
    cols: "id, client_id, statement_type, row_index, section, line_label, fy1_total, fy2_total, fy3_total, updated_at",
    orderBy: [{ col: "statement_type", ascending: true }, { col: "row_index", ascending: true }],
    searchCols: ["line_label", "statement_type"],
  }),
  accounting_invoices: Object.freeze({
    label: "Accounting invoices",
    cols: "id, client_id, external_id, invoice_number, contact_name, issue_date, due_date, fully_paid_date, status, sub_total, tax_total, total, amount_due, currency_code, updated_at",
    orderBy: [{ col: "issue_date", ascending: false }],
    searchCols: ["invoice_number", "contact_name"],
  }),
  accounting_direct_costs: Object.freeze({
    label: "Accounting direct costs",
    cols: "id, client_id, external_id, cost_type, supplier_name, description, account_name, txn_date, net_amount, vat_amount, gross_amount, status, reference, updated_at",
    orderBy: [{ col: "txn_date", ascending: false }],
    searchCols: ["supplier_name", "external_id", "reference"],
  }),
  accounting_pl_lines: Object.freeze({
    label: "Accounting P&L lines",
    cols: "id, client_id, month_date, section, account_name, basis, net_amount, updated_at",
    orderBy: [{ col: "month_date", ascending: false }, { col: "account_name", ascending: true }],
    searchCols: ["account_name", "section"],
  }),
  crm_deals_raw: Object.freeze({
    label: "CRM deals",
    cols: "id, client_id, external_id, deal_name, company_name, project_code, revenue, direct_costs, start_date, end_date, likelihood, status, deal_type, updated_at",
    orderBy: [{ col: "start_date", ascending: false }],
    searchCols: ["deal_name", "company_name", "project_code"],
  }),
  time_entries_raw: Object.freeze({
    label: "Time entries",
    cols: "id, client_id, month_date, staff_name, client_label, job_label, hours_logged, billable_amount, cost_amount, updated_at",
    orderBy: [{ col: "month_date", ascending: false }, { col: "staff_name", ascending: true }],
    searchCols: ["staff_name", "job_label"],
  }),
  pulse_discrepancies: Object.freeze({
    label: "Discrepancies",
    cols: "id, client_id, domain, crm_mode, side, row_index, entity_key, is_flagged, ignored, computed_at, updated_at",
    orderBy: [{ col: "domain", ascending: true }, { col: "row_index", ascending: true }],
    searchCols: ["entity_key", "domain"],
  }),
});

export function getInspectableRelationalCatalog() {
  return Object.entries(INSPECTABLE_RELATIONAL_TABLES).map(([table, cfg]) => ({
    table,
    label: cfg.label,
    searchable: cfg.searchCols.length > 0,
  }));
}

export async function inspectRelationalDomain({
  clientName = "APPTEST",
  domainTable = "pulse_jobs",
  search = "",
  limit = 50,
  offset = 0,
  _deps = {},
} = {}) {
  const cleanTable = String(domainTable || "pulse_jobs").trim();
  if (PROTOTYPE_KEYS.has(cleanTable) || !Object.prototype.hasOwnProperty.call(INSPECTABLE_RELATIONAL_TABLES, cleanTable)) {
    throw new Error(`Unsupported inspectable table: ${cleanTable}`);
  }
  const spec = INSPECTABLE_RELATIONAL_TABLES[cleanTable];
  const { limit: cleanLimit, offset: cleanOffset } = clampPagination_(limit, offset);

  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  const supabase = _deps.supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) throw new Error("Supabase is not configured.");

  let query = supabase
    .from(cleanTable)
    .select(spec.cols, { count: "exact" })
    .eq("client_id", ctx.clientId);

  const escSearch = escapeIlikePattern_(search);
  if (escSearch && spec.searchCols.length > 0) {
    const orExpr = spec.searchCols.map((c) => `${c}.ilike.%${escSearch}%`).join(",");
    query = query.or(orExpr);
  }

  for (const ord of spec.orderBy || []) {
    query = query.order(ord.col, { ascending: ord.ascending !== false });
  }
  query = query.range(cleanOffset, cleanOffset + cleanLimit - 1);

  const { data, count, error } = await query;
  if (error) {
    throw new Error(`Failed querying ${cleanTable}: ${error.message}`);
  }

  const rows = Array.isArray(data) ? data : [];
  const columns = spec.cols.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    table: cleanTable,
    label: spec.label,
    columns,
    rows,
    totalCount: count ?? rows.length,
    limit: cleanLimit,
    offset: cleanOffset,
    catalog: getInspectableRelationalCatalog(),
  };
}

export async function inspectMasterComparisonDirect({
  clientName = "APPTEST",
  tabName = "InvComp",
  maxRows = 200,
  maxCols = 60,
  refresh = false,
  _deps = {},
} = {}) {
  const ALLOWED_TABS = new Set(["InvComp", "DirComp", "CRMComp", "PLComp", "TimeComp", "Outgoings"]);
  const cleanTab = String(tabName || "InvComp").trim();
  if (!ALLOWED_TABS.has(cleanTab)) {
    throw new Error(`Unsupported Master comparison tab: ${cleanTab}`);
  }
  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  let grid = [];
  let evaluationMode = "relational_discrepancies";
  if (STAGE1_RELATIONAL_COMP_TABS.includes(cleanTab)) {
    evaluationMode = "pure_entity_direct";
    grid = refresh
      ? await evaluateStage1MasterComparisonTabDirect(ctx, cleanTab)
      : await loadPersistedOrEvaluateMasterComparisonTab(ctx, cleanTab, {
        allowRecompute: true,
        _forceStage1ReadMode: "pure_entity",
      });
  } else {
    grid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, cleanTab, {
      maxAgeMs: refresh ? 1 : 0,
      allowRecompute: true,
    });
  }

  const sliced = sliceGridWindow_(grid, maxRows, maxCols);
  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    tabName: cleanTab,
    evaluationMode,
    ...sliced,
  };
}

export async function inspectSheetBridgeDiagnostics({
  clientName = "APPTEST",
  tabName = "Confirmed",
  maxRows = 150,
  maxCols = 60,
  limit = 50,
  offset = 0,
  _deps = {},
} = {}) {
  const ALLOWED_BRIDGE_TABS = new Set(["Confirmed", "Pipeline", "Outgoings", "OutgNotes", "NBtoFind", "Salaries", "Budget", "Cash", "KeyInfo"]);
  const cleanTab = String(tabName || "Confirmed").trim();
  if (!ALLOWED_BRIDGE_TABS.has(cleanTab)) {
    throw new Error(`Unsupported Sheet Bridge tab: ${cleanTab}`);
  }
  const { limit: cleanLimit, offset: cleanOffset } = clampPagination_(limit, offset);
  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  const supabase = _deps.supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) throw new Error("Supabase is not configured.");

  const [projectedRes, layoutRes, baselineRes] = await Promise.all([
    (_deps.projectTab || projectRelationalTabForBridge)(ctx, cleanTab, { includeNotes: true })
      .then((res) => ({ ok: true, res }))
      .catch((err) => ({ ok: false, error: err?.message || String(err) })),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .select(
        "id, tab_name, entity_type, entity_id, parent_entity_id, sheet_row_num, child_row_count, row_offset, slot_index, needs_repack, last_human_edit_at, updated_at",
        { count: "exact" }
      )
      .eq("client_id", ctx.clientId)
      .eq("tab_name", cleanTab)
      .order("sheet_row_num", { ascending: true })
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true, nullsFirst: true })
      .range(cleanOffset, cleanOffset + cleanLimit - 1),
    supabase
      .from("pulse_sheet_bridge_baselines")
      .select("client_id, drive_version, note_bounds_version, updated_at")
      .eq("client_id", ctx.clientId)
      .maybeSingle(),
  ]);

  const rawValues = projectedRes.ok ? (projectedRes.res?.valuesGrid || projectedRes.res?.rows || []) : [];
  const preview = sliceGridWindow_(rawValues, maxRows, maxCols);
  const layoutRows = layoutRes?.error ? [] : (Array.isArray(layoutRes?.data) ? layoutRes.data : []);
  const layoutWarning = layoutRes?.error ? layoutRes.error.message : null;
  const baseline = baselineRes?.error ? null : (baselineRes?.data || null);

  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    tabName: cleanTab,
    bridgeCodecMode: ctx.bridgeCodecMode || "legacy_virtual",
    stage1ReadMode: ctx.stage1ReadMode || "legacy_grid",
    phase9CalcMode: ctx.phase9CalcMode || "blueprint_ast",
    sheetBridgeMode: ctx.sheetBridgeMode || "off",
    preview: {
      ok: Boolean(projectedRes.ok),
      error: projectedRes.ok ? null : projectedRes.error,
      codecSource: projectedRes.res?.source || projectedRes.res?.codecSource || "direct_sql",
      noteCount: Object.keys(projectedRes.res?.notesGrid || {}).length,
      ...preview,
    },
    layoutMap: {
      rows: layoutRows,
      totalCount: layoutRes?.count ?? layoutRows.length,
      repackPendingCount: layoutRows.filter((r) => Boolean(r.needs_repack)).length,
      limit: cleanLimit,
      offset: cleanOffset,
      warning: layoutWarning,
    },
    baseline,
  };
}

export async function inspectExecutionLogsDirect({
  clientName = "APPTEST",
  logSource = "execution",
  search = "",
  limit = 50,
  offset = 0,
  _deps = {},
} = {}) {
  const cleanSource = String(logSource || "execution").trim().toLowerCase() === "automation" ? "automation" : "execution";
  const { limit: cleanLimit, offset: cleanOffset } = clampPagination_(limit, offset);
  const ctx =
    _deps.ctx ||
    (await resolveSupabaseSheetContext({ clientName: String(clientName || "APPTEST").trim() }));
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" was not found in Supabase.`);

  const supabase = _deps.supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) throw new Error("Supabase is not configured.");

  const table = cleanSource === "automation" ? "pulse_automation_logs" : "pulse_execution_logs";
  const cols =
    cleanSource === "automation"
      ? "id, sort_seq, logged_at, timestamp_display, category, summary, details, source"
      : "id, sort_seq, executed_at, timestamp_display, function_name, trigger_source, duration_text, status, summary, transcript";

  let query = supabase
    .from(table)
    .select(cols, { count: "exact" })
    .eq("client_id", ctx.clientId);

  const escSearch = escapeIlikePattern_(search);
  if (escSearch) {
    const searchCols = cleanSource === "automation" ? ["category", "summary", "details"] : ["function_name", "summary", "status"];
    query = query.or(searchCols.map((c) => `${c}.ilike.%${escSearch}%`).join(","));
  }

  query = query.order("sort_seq", { ascending: false }).range(cleanOffset, cleanOffset + cleanLimit - 1);
  const { data, count, error } = await query;
  if (error) {
    throw new Error(`Failed loading ${table}: ${error.message}`);
  }
  return {
    clientName: ctx.clientName,
    clientId: ctx.clientId,
    logSource: cleanSource,
    table,
    rows: Array.isArray(data) ? data : [],
    totalCount: count ?? (Array.isArray(data) ? data.length : 0),
    limit: cleanLimit,
    offset: cleanOffset,
  };
}
