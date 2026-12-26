import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { fetchAllPagedRows } = await import("../../services/supabaseClient.js");
const {
  compileWeeklyCashflowModel,
  extractUpcomingUnpaidInvoices,
} = await import("../../services/weeklyCashflowEngine.js");

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat159.1: WeeklyCashflowView fits 13-week chart within mobile portrait viewport without horizontal chart scroll", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");

  assert.ok(!src.includes('minWidth: "600px"'), "must remove fixed 600px minWidth from 13-week chart container");
  assert.ok(src.includes("chartContainerRef"), "must measure live chart container width with ref");
  assert.ok(src.includes("ResizeObserver"), "must react to viewport/container width changes via ResizeObserver");
  assert.ok(src.includes("const isMobileChart = effectiveW < 520"), "must detect mobile portrait chart widths");
  assert.ok(src.includes("const labelStep = isMobileChart ? 3 : isTabletChart ? 2 : 1"), "must thin X-axis date labels on narrow viewports");
  assert.ok(src.includes("showLabel && ("), "must conditionally render thinned X-axis labels while keeping all data points");
  assert.ok(src.includes("formatPulseDateDmy(w.startYmd)"), "must retain canonical d-Mmm-yy formatting");
  assert.ok(src.includes('repeat(auto-fit, minmax(150px, 1fr))'), "WeeklyKpiStrip must collapse cleanly on mobile portrait without overflowing");
  assert.ok(!src.includes("cashflow-kpi-strip"), "must not reference .cashflow-kpi-strip outside Cat96.9 allowlist");
  assert.ok(src.includes("minWidth: 0"), "flex/grid wrappers must allow shrinking inside mobile portrait viewport");
  assert.ok(src.includes('left: isMobileChart ? "50%" : clampedLeft'), "mobile tap tooltip must center safely within viewport");
  assert.ok(src.includes('maxWidth: "calc(100% - 8px)"'), "mobile tap tooltip must clamp within chart width");
  assert.ok(src.includes('maxWidth: "calc(100vw - 32px)"'), "reserve tooltips must clamp within viewport width");
  assert.ok(!src.includes("padLeftOrDefault"), "unused helper should be removed cleanly");
});

test("Cat159.2: WeeklyCashflowView preserves zero emojis and zero spreadsheet jargon", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(src), "zero decorative emojis allowed");
  assert.ok(!/google\s*sheets|importrange/i.test(src), "zero spreadsheet terms allowed");
});

test("Cat159.3: fetchAllPagedRows supports both sync PostgrestFilterBuilder and async (from, to) callbacks", async () => {
  const makeRows = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));
  const source = makeRows(5);

  // Sync builder (0-arg factory returning object with .range())
  const syncRes = await fetchAllPagedRows(
    () => ({
      range(from, to) {
        return Promise.resolve({ data: source.slice(from, to + 1), error: null });
      },
    }),
    2
  );
  assert.equal(syncRes.error, null);
  assert.equal(syncRes.data.length, 5);

  // Async factory (handles .range(from, to) internally and returns Promise)
  const asyncRes = await fetchAllPagedRows(async (from, to) => {
    return { data: source.slice(from, to + 1), error: null };
  }, 2);
  assert.equal(asyncRes.error, null);
  assert.equal(asyncRes.data.length, 5);
  assert.deepEqual(asyncRes.data, syncRes.data);

  // Error propagation from async factory
  const errRes = await fetchAllPagedRows(async () => ({
    data: null,
    error: { message: "boom" },
  }));
  assert.equal(errRes.data, null);
  assert.equal(errRes.error.message, "boom");
});

test("Cat159.4: Weekly engine expands recurring pipeline retainer slots without rolling elapsed months and preserves event timing meta", () => {
  const jobs = [
    {
      id: "pipe_ret",
      tab_type: "pipeline",
      job_type: "Retainer",
      customer_name: "Retainer Co",
      job_name: "Monthly SEO",
      vat_applicable: "No",
      likelihood_pct: 1,
      copied_to_confirmed: "",
      start_date: "2026-10-01",
      end_date: "2027-06-30",
      no_end_date: false,
    },
    {
      id: "conf_ov",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Override Co",
      job_name: "Build",
      vat_applicable: "No",
    },
  ];
  const invoices = [
    {
      id: "pr_inv",
      job_id: "pipe_ret",
      row_offset: 0,
      slot_index: 0,
      amount: 2000,
      invoice_ref: "PLACE-RET",
      send_date: "2026-10-01",
      days_to_pay: 30,
      status: "",
      is_placeholder: true,
    },
    {
      id: "ov_inv",
      job_id: "conf_ov",
      row_offset: 0,
      slot_index: 0,
      amount: 5000,
      invoice_ref: "INV-OV",
      send_date: "2026-12-15",
      days_to_pay: 30,
      status: "Sent",
      override_payment_date: "2027-01-20",
      override_status: "active",
      payment_date_source: "override",
    },
  ];

  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-23",
    basisKey: "weighted",
    vatRate: 0,
    defaultDaysToPay: 30,
    jobs,
    invoices,
    jobExpenses: [
      {
        id: "pr_exp",
        job_id: "pipe_ret",
        row_offset: 0,
        slot_index: 0,
        description: "Delivery cost",
        amount: 500,
        vat_applicable: "No",
        received_date: "2026-10-15",
        days_to_pay: 15,
        status: "",
      },
    ],
  });

  const allItems = model.weeks.flatMap((w) => w.items || []);
  const retInflows = allItems.filter((it) => it.id.startsWith("inv_pr_inv"));
  // Oct-26+30d (Oct-31 past), Nov-26+30d (Dec-01 past), Dec-26+30d (Dec-31), Jan-27+30d (Jan-31), Feb-27+30d (Mar-03)
  assert.deepEqual(
    retInflows.map((it) => it.dateYmd),
    ["2026-12-31", "2027-01-31", "2027-03-03"],
    "only in-window recurring pipeline retainer months appear; elapsed months do not roll into Week 1"
  );
  const retExpenses = allItems.filter((it) => it.id.startsWith("jexp_pr_exp"));
  assert.deepEqual(
    retExpenses.map((it) => it.dateYmd),
    ["2026-12-30", "2027-01-30", "2027-03-02"],
    "recurring pipeline retainer expenses expand across active months"
  );

  const ovEvt = allItems.find((it) => it.id === "inv_ov_inv");
  assert.ok(ovEvt);
  assert.equal(ovEvt.hasActiveOverride, true, "pushEvent must preserve hasActiveOverride");
  assert.equal(ovEvt.paymentDateSource, "override", "pushEvent must preserve paymentDateSource");

  const upcoming = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-12-23",
    horizonDays: 400,
    vatRate: 0,
    defaultDaysToPay: 30,
    jobs,
    invoices,
  });
  const upcomingRet = upcoming.filter((it) => it.id.startsWith("inv_pr_inv"));
  assert.equal(upcomingRet.length, 7, "Dec-26 through Jun-27 occurrences emitted inside 400-day horizon");
});

test("Cat159.5: WeeklyCashflowView aligns chart balances with dates and renders mobile portrait zero-scroll table", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");
  assert.ok(src.includes("isOpeningPoint: true"), "chart anchors Day 0 opening balance");
  assert.ok(src.includes("dateYmd: weeks[0].startYmd"), "opening anchor aligns to first week start date");
  assert.ok(src.includes("dateYmd: w.endYmd"), "weekly closing points align to week end date");
  assert.ok(src.includes("(closing)"), "legend explicitly marks solid line as closing balance");
  assert.ok(src.includes("Closing ({formatPulseDateDmy(hoveredWeek.endYmd)})"), "tooltip labels closing balance with end date");
  assert.ok(src.includes("weekly-cf-desktop-table"), "desktop 8-column table kept in dedicated wrapper");
  assert.ok(src.includes("weekly-cf-mobile-table"), "mobile portrait 4-column table rendered separately");
  assert.ok(src.includes('tableLayout: "fixed"'), "mobile portrait table uses fixed layout to fit without horizontal scroll");
  assert.ok(src.includes("@media (max-width: 640px)"), "switches to mobile portrait table at <= 640px");
  assert.ok(!/fontSize:\s*["']16px["']/.test(src), "must not inflate font size to 16px");
});

test("Cat159.6: cash-weekly API and CashflowView validate WEEKLY_CASHFLOW_SCHEMA_V (4) to bypass pre-fix caches", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/cash-weekly.js"), "utf8");
  const engineSrc = fs.readFileSync(path.join(ROOT, "services/weeklyCashflowEngine.js"), "utf8");
  const viewSrc = fs.readFileSync(path.join(ROOT, "components/portal/CashflowView.jsx"), "utf8");
  assert.ok(engineSrc.includes("WEEKLY_CASHFLOW_SCHEMA_V = 4"), "weeklyCashflowEngine exports WEEKLY_CASHFLOW_SCHEMA_V = 4");
  assert.ok(engineSrc.includes("_schemaV: WEEKLY_CASHFLOW_SCHEMA_V"), "weeklyCashflowEngine stamps _schemaV: WEEKLY_CASHFLOW_SCHEMA_V");
  assert.ok(apiSrc.includes("p._schemaV === WEEKLY_CASHFLOW_SCHEMA_V"), "cash-weekly API validates WEEKLY_CASHFLOW_SCHEMA_V");
  assert.ok(viewSrc.includes("WEEKLY_SCHEMA_V = 4") && viewSrc.includes("_schemaV === WEEKLY_SCHEMA_V"), "CashflowView validates WEEKLY_SCHEMA_V on cached entries");
});
