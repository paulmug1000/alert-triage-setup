import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { invalidateTemplateStylesCache } = await import("../../services/mgmtRepEngine.js");
const { saveIntegrationTokens } = await import("../../services/vaultService.js");
const { anthropic } = await import("../../services/claudeClient.js");

const {
  handleEomGetOverheadExpenses,
  handleEomPreviewOverheadExpenses,
  handleEomAddZeroBudgetCategory,
  handleEomConfirmOverheadExpenses,
  handleEomRunReportingAction,
  handleEomGetTemplateStyles,
  handleEomSaveTemplateStyles,
  handleEomPreviewMgmtReport,
  handleEomResetTemplateStyles,
  handleEomGetRevenueCheck,
  handleEomRunRevenueComparison,
  handleEomSaveRevenueCheckNotes,
} = await import("../../services/eomTools.js");
const {
  handleEomGetNarrativeWorkbench,
  handleEomSaveNarrativeDraft,
  handleEomGenerateNarrative,
  handleEomApplyNarrativeToDeck,
} = await import("../../services/eomNarrativeService.js");

const ADMIN_USER = {
  email: "admin@example.com",
  name: "Admin",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
  assignedClients: ["*"],
};

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateTemplateStylesCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
}

function makeStrictHarness(fixture, extra = {}) {
  clearAllCaches();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    ...extra,
  });
}

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ -1) >>> 0;
}

/**
 * Builds a minimal valid PKZIP/.pptx archive in memory with deflated entries
 * compatible with `unzipBufferToMap_` + `parsePptxBuffer`.
 */
function buildZipBuffer(entriesMap) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entriesMap)) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0, 8);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt16LE(0, 12);
    cdHdr.writeUInt16LE(0, 14);
    cdHdr.writeUInt32LE(crc, 16);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt16LE(0, 34);
    cdHdr.writeUInt16LE(0, 36);
    cdHdr.writeUInt32LE(0, 38);
    cdHdr.writeUInt32LE(offset, 42);

    cdParts.push(cdHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const entryCount = Object.keys(entriesMap).length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildSamplePptx({ overheadsText, takeawaysText }) {
  const mkSlideXml = (title, bodyLines) => {
    const parasXml = bodyLines
      .map(
        (line) =>
          `<a:p><a:pPr lvl="0"><a:buChar char="■"/></a:pPr><a:r><a:rPr sz="900"/><a:t>${line}</a:t></a:r></a:p>`
      )
      .join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="400000" y="200000"/><a:ext cx="6000000" cy="400000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"/><a:t>${title}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Narrative Box"/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="5000000" y="1200000"/><a:ext cx="2000000" cy="2000000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/>${parasXml}</p:txBody>
    </p:sp>
    <a:tbl>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Category</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Actual</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>600 - Office</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>£500</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
    </a:tbl>
  </p:spTree></p:cSld>
</p:sld>`;
  };

  const mkNotesXml = (pageId, text) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="Google Shape;1;${pageId}:notes"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  return buildZipBuffer({
    "ppt/slides/slide1.xml": mkSlideXml("Overheads", overheadsText),
    "ppt/slides/_rels/slide1.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    "ppt/notesSlides/notesSlide1.xml": mkNotesXml("gPageOverheads1", "[Overheads20]"),
    "ppt/slides/slide2.xml": mkSlideXml("Business performance", takeawaysText),
    "ppt/slides/_rels/slide2.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>`,
    "ppt/notesSlides/notesSlide2.xml": mkNotesXml("gPageTakeaways2", "[BusinessPerformance]"),
  });
}

test("Cat19.1: Overheads sorting, toggling preview, zero-budget category creation, confirm persistence & reload (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(19010),
    clientName: "Overheads E2E Co",
    clientSheetId: "sb-client-ovh-19010",
    masterSheetId: "sb-master-ovh-19010",
    reconSheetId: "sb-recon-ovh-19010",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.users = [
    { email: ADMIN_USER.email, full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-10-01T00:00:00.000Z",
        configsByClient: {},
        reportsLogByClient: {},
        narrativeDrafts: {},
      },
    },
  ];
  // Month col0 = 10 matches FY Month 5 (Aug 2025 in Apr-start FY Calendar)
  const fyCal = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date);
  const reportMonthKey = fyCal.months[4].ym; // col0 = 10 in Outgoings & Budget
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(19011),
      client_id: f.clientId,
      client_name: f.clientName,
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
      monthly_amounts: { 10: 500 },
      monthly_ym_amounts: { [reportMonthKey]: 500 },
      fy_totals: {},
      raw_scalars: { 0: "600 - Office", 1: "Yes", 4: 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(19012),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 127,
      sheet_row_num: 127,
      name: "620 - Unbudgeted Travel",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { 10: 250.5 },
      monthly_ym_amounts: { [reportMonthKey]: 250.5 },
      fy_totals: {},
      raw_scalars: { 0: "620 - Unbudgeted Travel", 1: "Yes", 4: 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(19013),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 128,
      sheet_row_num: 128,
      name: "510 - Freelance Delivery",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { 10: 800 },
      monthly_ym_amounts: { [reportMonthKey]: 800 },
      fy_totals: {},
      raw_scalars: { 0: "510 - Freelance Delivery", 1: "Yes", 4: 1 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(19019),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 130,
      sheet_row_num: 130,
      name: "Total other expenses - non-del",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: { 10: 750.5 },
      monthly_ym_amounts: { [reportMonthKey]: 750.5 },
      fy_totals: {},
      raw_scalars: { 0: "Total other expenses - non-del", 4: 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_budget_items = [
    {
      id: makeSyntheticUuid(19014),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 150,
      sheet_row_num: 150,
      name: "600 - Office",
      equiv_salary: 0,
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: { 10: 600 },
      monthly_ym_values: { [reportMonthKey]: 600 },
      fy_totals: {},
      raw_scalars: { 0: "600 - Office" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  // Align Dashboard!A26 non-delivery total with 600 - Office + 620 - Unbudgeted Travel (= 750.5)
  const baseDashStmt = f.tables.pulse_financial_statements.find((s) => s.statement_type === "dashboard" && s.row_index === 15);
  if (baseDashStmt) {
    f.tables.pulse_financial_statements.push({
      ...baseDashStmt,
      row_index: 26,
      section: "expenses",
      line_label: "Total non-delivery costs",
      fy1_months: new Array(12).fill(750.5),
      fy1_total: 750.5 * 12,
      raw_row: ["Total non-delivery costs", "", "", "", "", "", ...new Array(12).fill(750.5), 750.5 * 12],
    });
  }

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Overheads E2E") });

  // 1. Load initial overheads modal
  const { req: getReq, res: getRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { clientName: f.clientName, masterSheetId: f.masterSheetId, reportMonthKey },
  });
  await handleEomGetOverheadExpenses(getReq, getRes, null);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.success, true);

  const officeRow = getRes.body.leftRows.find((r) => r.category === "600 - Office");
  const unbudRow = getRes.body.leftRows.find((r) => r.category === "620 - Unbudgeted Travel");
  const delivRow = getRes.body.leftRows.find((r) => r.category === "510 - Freelance Delivery");
  assert.ok(officeRow && officeRow.actualNum === 500, "Loads unrounded Office actual (500)");
  assert.ok(unbudRow && unbudRow.budgetNum === null && unbudRow.budgetFormatted === "", "Flags 620 - Unbudgeted Travel as missing from Budget (null budgetNum)");
  assert.ok(delivRow && delivRow.isDelivery === true, "Identifies 510 - Freelance Delivery as 100% delivery");

  // 2. Preview toggle: check Office + Unbudgeted Travel vs uncheck Office -> check rightRows & suggestions
  const toggledRows = getRes.body.leftRows.map((r) => {
    if (r.category === "600 - Office") return { ...r, checked: false };
    if (r.category === "620 - Unbudgeted Travel") return { ...r, checked: true };
    return r;
  });
  const { req: prevReq, res: prevRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { leftRows: toggledRows },
  });
  await handleEomPreviewOverheadExpenses(prevReq, prevRes);
  assert.equal(prevRes.statusCode, 200);
  assert.equal(prevRes.body.rightRows.some((r) => r.category === "620 - Unbudgeted Travel"), true);
  assert.equal(prevRes.body.rightRows.some((r) => r.category === "600 - Office"), false);
  assert.ok(prevRes.body.analysis.divZeroCategories.includes("620 - Unbudgeted Travel"), "Preview detects #DIV/0! risk for unbudgeted checked row");
  assert.ok(Math.abs(prevRes.body.analysis.differenceNum - 500) < 0.05, "Preview computes £500 shortfall when Office is unchecked");

  // 3. Add missing £0 budget category ("620 - Unbudgeted Travel")
  const checkboxOverrides = {};
  for (const r of getRes.body.leftRows) {
    if (!r.isTotalRow) {
      checkboxOverrides[r.sheetRow] = r.category === "600 - Office" || r.category === "620 - Unbudgeted Travel";
    }
  }
  const { req: addBudReq, res: addBudRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      reportMonthKey,
      categories: ["620 - Unbudgeted Travel"],
      checkboxOverrides,
    },
  });
  await handleEomAddZeroBudgetCategory(addBudReq, addBudRes, null);
  assert.equal(addBudRes.statusCode, 200);
  assert.equal(addBudRes.body.success, true);
  const budItemsAfter = h.supabase.__getRows("pulse_budget_items");
  assert.ok(budItemsAfter.some((b) => b.name === "620 - Unbudgeted Travel"), "Added £0 budget item to pulse_budget_items");
  const unbudAfterAdd = addBudRes.body.leftRows.find((r) => r.category === "620 - Unbudgeted Travel");
  assert.equal(unbudAfterAdd?.budgetNum, 0, "Refreshed row now resolves £0 Budget");
  assert.equal(unbudAfterAdd?.budgetFormatted, "£0", "Refreshed row formats £0 Budget cleanly");
  assert.equal(addBudRes.body.analysis.divZeroCategories.includes("620 - Unbudgeted Travel"), false, "Cleared #DIV/0! after adding £0 budget");

  // 4. Confirm overheads -> persists checked categories & finalised timestamp
  const { req: confReq, res: confRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      reportMonthKey,
      checkboxOverrides,
    },
  });
  await handleEomConfirmOverheadExpenses(confReq, confRes, null);
  assert.equal(confRes.statusCode, 200);
  assert.equal(confRes.body.success, true);
  assert.ok(confRes.body.finalisedAt, "Records overheadFinalisedAt timestamp");

  // 5. Reload overheads modal and verify confirmed checked state + AB371:AG493 survived
  const { req: reloadReq, res: reloadRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { clientName: f.clientName, masterSheetId: f.masterSheetId, reportMonthKey },
  });
  await handleEomGetOverheadExpenses(reloadReq, reloadRes, null);
  assert.equal(reloadRes.statusCode, 200);
  assert.equal(reloadRes.body.leftRows.find((r) => r.category === "600 - Office")?.checked, true);
  assert.equal(reloadRes.body.leftRows.find((r) => r.category === "620 - Unbudgeted Travel")?.checked, true);
  assert.equal(reloadRes.body.leftRows.find((r) => r.category === "510 - Freelance Delivery")?.checked, false);

  assert.equal(h.rawSheets.__calls.length, 0, "Overheads E2E made strictly 0 Google Sheets calls");
});

test("Cat19.1B: Overhead checkboxes stay anchored to category names when new accounting categories shift row positions, survive MgmtRep cache reset, handle duplicates & empty selection (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(19110),
    clientName: "Overheads Anchor Co",
    clientSheetId: "sb-client-ovh-19110",
    masterSheetId: "sb-master-ovh-19110",
    reconSheetId: "sb-recon-ovh-19110",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.users = [
    { email: ADMIN_USER.email, full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-10-01T00:00:00.000Z",
        configsByClient: {},
        reportsLogByClient: {},
        narrativeDrafts: {},
      },
    },
  ];
  const fyCal = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date);
  const month1Key = fyCal.months[4].ym; // col0 = 10
  const month2Key = fyCal.months[5].ym; // col0 = 11

  const mkOutgoing = (uuidSuffix, rowNum, name, delPct, amt1, amt2 = amt1, isSystem = false) => ({
    id: makeSyntheticUuid(uuidSuffix),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "expense",
    sort_order: rowNum,
    sheet_row_num: rowNum,
    name,
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: delPct,
    is_hidden: false,
    is_system_row: isSystem,
    monthly_amounts: { 10: amt1, 11: amt2 },
    monthly_ym_amounts: { [month1Key]: amt1, [month2Key]: amt2 },
    fy_totals: {},
    raw_scalars: { 0: name, 1: "Yes", 4: delPct },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  f.tables.pulse_outgoing_items = [
    mkOutgoing(19111, 128, "600 - Office", 0, 500),
    mkOutgoing(19112, 130, "Depreciation expense", 0, 100), // 1st duplicate (unchecked)
    mkOutgoing(19113, 134, "620 - Unbudgeted Travel", 0, 250),
    mkOutgoing(19114, 136, "510 - Freelance Delivery", 1, 800),
    mkOutgoing(19115, 224, "Depreciation expense", 0, 480), // 2nd duplicate (checked)
    mkOutgoing(19116, 227, "Total other expenses - non-del", 0, 1330, 1330, true),
  ];
  f.tables.pulse_budget_items = [
    {
      id: makeSyntheticUuid(19120),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "expense",
      sort_order: 150,
      sheet_row_num: 150,
      name: "600 - Office",
      equiv_salary: 0,
      delivery_pct: 0,
      making_up_cos_pct: 0,
      monthly_values: { 10: 600, 11: 600 },
      monthly_ym_values: { [month1Key]: 600, [month2Key]: 600 },
      fy_totals: {},
      raw_scalars: { 0: "600 - Office" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Overheads Anchor E2E") });

  // 1. Month 1: load modal and verify distinct categoryAnchorKey values including duplicate occurrence suffix
  const { req: m1GetReq, res: m1GetRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { clientName: f.clientName, masterSheetId: f.masterSheetId, reportMonthKey: month1Key },
  });
  await handleEomGetOverheadExpenses(m1GetReq, m1GetRes, null);
  assert.equal(m1GetRes.statusCode, 200);
  const depRowsM1 = m1GetRes.body.leftRows.filter((r) => r.category === "Depreciation expense");
  assert.equal(depRowsM1.length, 2, "Both duplicate Depreciation expense rows returned");
  assert.equal(depRowsM1[0].categoryAnchorKey, "depreciation expense");
  assert.equal(depRowsM1[1].categoryAnchorKey, "depreciation expense::2");

  // Confirm selections using checkedCategoriesByName
  const checkedByNameM1 = {};
  for (const r of m1GetRes.body.leftRows) {
    if (r.isTotalRow) continue;
    checkedByNameM1[r.categoryAnchorKey] =
      r.categoryAnchorKey === "600 - office" ||
      r.categoryAnchorKey === "620 - unbudgeted travel" ||
      r.categoryAnchorKey === "depreciation expense::2";
  }
  const { req: m1ConfReq, res: m1ConfRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      reportMonthKey: month1Key,
      checkedCategoriesByName: checkedByNameM1,
    },
  });
  await handleEomConfirmOverheadExpenses(m1ConfReq, m1ConfRes, null);
  assert.equal(m1ConfRes.statusCode, 200);
  assert.equal(m1ConfRes.body.rightRows.length, 3);

  const eomStateRow = h.supabase.__getRows("system_config").find((r) => r.key === "eom_reporting_control_state");
  const savedCats = eomStateRow?.value?.configsByClient?.[f.clientName]?.overheadCheckedCategories;
  assert.ok(Array.isArray(savedCats), "Persisted overheadCheckedCategories array in eom_reporting_control_state");
  assert.deepEqual(
    savedCats.map((s) => s.toLowerCase()),
    ["600 - office", "620 - unbudgeted travel", "depreciation expense::2"]
  );

  // 2. Month 2: insert 3 new categories at top & middle of Outgoings, shifting every row's sheetRow!
  await h.supabase.from("pulse_outgoing_items").insert([
    mkOutgoing(19131, 126, "000 - Brand New Top Category", 0, 0, 75),
    mkOutgoing(19132, 127, "605 - Mid Inserted Marketing", 0, 0, 120),
    mkOutgoing(19133, 132, "615 - Mid Inserted Legal", 0, 0, 90),
  ]);

  const { req: m2GetReq, res: m2GetRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { clientName: f.clientName, masterSheetId: f.masterSheetId, reportMonthKey: month2Key },
  });
  await handleEomGetOverheadExpenses(m2GetReq, m2GetRes, null);
  assert.equal(m2GetRes.statusCode, 200);

  const byAnchorM2 = new Map(m2GetRes.body.leftRows.map((r) => [r.categoryAnchorKey, r]));
  // Verify sheetRow actually shifted compared to Month 1
  const officeM1Row = m1GetRes.body.leftRows.find((r) => r.categoryAnchorKey === "600 - office").sheetRow;
  assert.notEqual(byAnchorM2.get("600 - office").sheetRow, officeM1Row, "Row index shifted after top insertion");
  assert.equal(byAnchorM2.get("600 - office").checked, true, "600 - Office stayed checked despite row shift");
  assert.equal(byAnchorM2.get("620 - unbudgeted travel").checked, true, "620 - Unbudgeted Travel stayed checked despite row shift");
  assert.equal(byAnchorM2.get("depreciation expense").checked, false, "1st Depreciation expense stayed unchecked");
  assert.equal(byAnchorM2.get("depreciation expense::2").checked, true, "2nd Depreciation expense stayed checked despite row shift");
  assert.equal(byAnchorM2.get("510 - freelance delivery").checked, false, "Delivery item stayed unchecked");
  assert.equal(byAnchorM2.get("000 - brand new top category").checked, false, "New top category defaults unchecked");
  assert.equal(byAnchorM2.get("605 - mid inserted marketing").checked, false, "New mid category defaults unchecked");
  assert.equal(byAnchorM2.get("615 - mid inserted legal").checked, false, "New mid category 2 defaults unchecked");

  // 3. Wipe cached master_mgmt_rep_grid (forcing template fallback) and reload -> selections still survive!
  await h.supabase
    .from("pulse_master_sync_configs")
    .update({ master_mgmt_rep_grid: [] })
    .eq("client_id", f.clientId);
  const { req: wipeGetReq, res: wipeGetRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { clientName: f.clientName, masterSheetId: f.masterSheetId, reportMonthKey: month2Key },
  });
  await handleEomGetOverheadExpenses(wipeGetReq, wipeGetRes, null);
  assert.equal(wipeGetRes.statusCode, 200);
  const byAnchorWipe = new Map(wipeGetRes.body.leftRows.map((r) => [r.categoryAnchorKey, r]));
  assert.equal(byAnchorWipe.get("600 - office").checked, true, "Restored from durable state after grid wipe");
  assert.equal(byAnchorWipe.get("620 - unbudgeted travel").checked, true, "Restored from durable state after grid wipe");
  assert.equal(byAnchorWipe.get("depreciation expense::2").checked, true, "Restored duplicate::2 after grid wipe");
  assert.equal(byAnchorWipe.get("000 - brand new top category").checked, false);

  // 4. Add £0 budget category while another new category concurrently shifts rows -> checkedCategoriesByName preserves state
  const preShiftByName = {};
  for (const r of wipeGetRes.body.leftRows) {
    if (!r.isTotalRow) preShiftByName[r.categoryAnchorKey] = Boolean(r.checked);
  }
  await h.supabase.from("pulse_outgoing_items").insert([
    mkOutgoing(19134, 129, "0000 - Concurrent Top Shift", 0, 0, 10),
  ]);

  const { req: addBudReq, res: addBudRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      clientSheetId: f.clientSheetId,
      reportMonthKey: month2Key,
      categories: ["620 - Unbudgeted Travel"],
      checkedCategoriesByName: preShiftByName,
    },
  });
  await handleEomAddZeroBudgetCategory(addBudReq, addBudRes, null);
  assert.equal(addBudRes.statusCode, 200);
  const byAnchorPostBud = new Map(addBudRes.body.leftRows.map((r) => [r.categoryAnchorKey, r]));
  assert.equal(byAnchorPostBud.get("600 - office").checked, true);
  assert.equal(byAnchorPostBud.get("620 - unbudgeted travel").checked, true);
  assert.equal(byAnchorPostBud.get("depreciation expense::2").checked, true);
  assert.equal(byAnchorPostBud.get("0000 - concurrent top shift").checked, false);

  // 5. Confirm ALL unchecked -> persists explicit [] and reload shows 0 checked
  const allUnchecked = {};
  for (const r of addBudRes.body.leftRows) {
    if (!r.isTotalRow) allUnchecked[r.categoryAnchorKey] = false;
  }
  const { req: unchkConfReq, res: unchkConfRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      reportMonthKey: month2Key,
      checkedCategoriesByName: allUnchecked,
    },
  });
  await handleEomConfirmOverheadExpenses(unchkConfReq, unchkConfRes, null);
  assert.equal(unchkConfRes.statusCode, 200);
  assert.equal(unchkConfRes.body.rightRows.length, 0);
  const latestEomStateRow = h.supabase.__getRows("system_config").find((r) => r.key === "eom_reporting_control_state");
  assert.deepEqual(
    latestEomStateRow?.value?.configsByClient?.[f.clientName]?.overheadCheckedCategories,
    [],
    "Explicit empty array persisted when all categories unchecked"
  );

  const { req: finalGetReq, res: finalGetRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { clientName: f.clientName, masterSheetId: f.masterSheetId, reportMonthKey: month2Key },
  });
  await handleEomGetOverheadExpenses(finalGetReq, finalGetRes, null);
  assert.equal(finalGetRes.statusCode, 200);
  assert.equal(finalGetRes.body.leftRows.filter((r) => r.checked).length, 0, "All checkboxes stay unchecked after reload");

  // 6. Verify ReportingTab.jsx Overhead Expenses modal has single vertical scroller, tall height, and tall Non-delivery section
  const reportingTabSrc = readModuleFamilySource(process.cwd(), "components/ReportingTab.jsx");
  const ovhModalStart = reportingTabSrc.indexOf("OVERHEAD EXPENSES MODAL");
  const ovhModalEnd = reportingTabSrc.indexOf("NARRATIVE WORKBENCH MODAL");
  assert.ok(ovhModalStart > 0 && ovhModalEnd > ovhModalStart, "Located Overhead Expenses modal block");
  const ovhModalSrc = reportingTabSrc.slice(ovhModalStart, ovhModalEnd);
  assert.ok(ovhModalSrc.includes('height: "min(96vh, 100%)"'), "Modal height is capped at 96vh within safe area");
  assert.ok(ovhModalSrc.includes('minHeight: "calc(96vh - 140px)"'), "Non-delivery section minHeight forces scrolling to reach Delivery expenses");
  assert.equal(ovhModalSrc.includes('maxHeight: "34vh"'), false, "Removed inner 34vh scroller on Non-delivery table");
  assert.equal(ovhModalSrc.includes('maxHeight: "22vh"'), false, "Removed inner 22vh scroller on Delivery table");
  assert.equal(ovhModalSrc.includes('maxHeight: "62vh"'), false, "Removed inner 62vh scroller on Report overhead table");

  assert.equal(h.rawSheets.__calls.length, 0, "Overheads Anchor E2E made strictly 0 Google Sheets calls");
});

test("Cat19.2: Full GENERATE -> SLIDES_BATCH (cached + stale month recompute) -> FINALIZE -> UPDATE -> EMAIL reporting pipeline (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(19020),
    clientName: "Reporting Pipeline Co",
    clientSheetId: "sb-client-rep-19020",
    masterSheetId: "sb-master-rep-19020",
    reconSheetId: "sb-recon-rep-19020",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    reconMode: "relational",
    mgmtReportsFolderUrl: "https://drive.google.com/drive/folders/folderPipe1234567890",
  };
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.users = [
    { email: ADMIN_USER.email, full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  f.tables.bank_recon_periods = [];
  f.tables.bank_recon_items = [];
  f.tables.pulse_recon_configs = [
    { client_id: f.clientId, client_name: f.clientName, template_meta: { values_grid: [["Template"]], notes_grid: {} } },
  ];
  f.tables.eom_cycles_and_tasks = [
    {
      work_month_key: "__global__",
      client_name: "__system__",
      record_type: "template",
      tasks_payload: {
        schemaVersion: 2,
        seededAt: "2026-10-01T00:00:00.000Z",
        templates: [
          { templateId: "tpl-rep", name: "Monthly management report" },
          { templateId: "tpl-email", name: "Data request email" },
        ],
      },
    },
    {
      work_month_key: "__definitions__",
      client_name: f.clientName,
      record_type: "client_tasks",
      tasks_payload: {
        tasks: [
          { taskId: "task-rep-1", clientName: f.clientName, templateId: "tpl-rep", active: true },
          { taskId: "task-email-1", clientName: f.clientName, templateId: "tpl-email", active: true },
        ],
      },
    },
    {
      work_month_key: "2026-11",
      client_name: f.clientName,
      record_type: "client_tasks",
      tasks_payload: { statuses: {} },
    },
  ];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-10-01T00:00:00.000Z",
        configsByClient: {
          "Reporting Pipeline Co": {
            folderUrl: "https://drive.google.com/drive/folders/folderPipe1234567890",
            emailTo: "client@example.com",
            emailSubj: "End of month queries",
          },
        },
        reportsLogByClient: {},
        narrativeDrafts: {},
      },
    },
  ];

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Reporting Pipeline E2E") });

  let copiedCount = 0;
  const folderFiles = [
    {
      id: "1Template2609Deck1234567890",
      name: "Reporting Pipeline Co 2609 Management Report Sep26",
      webViewLink: "https://docs.google.com/presentation/d/1Template2609Deck1234567890/edit",
    },
  ];

  globalThis._pulseSheetsCredPool[0].rawDrive = {
    files: {
      list: async () => ({ data: { files: [...folderFiles] } }),
      copy: async ({ requestBody }) => {
        copiedCount++;
        const newFile = {
          id: "1Generated2610Deck1234567890",
          name: requestBody.name,
          webViewLink: "https://docs.google.com/presentation/d/1Generated2610Deck1234567890/edit",
        };
        folderFiles.unshift(newFile);
        return { data: newFile };
      },
      get: async ({ fileId }) => ({
        data: { id: fileId, trashed: false, parents: ["folderPipe1234567890"] },
      }),
    },
  };

  const slidesBatchOps = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async ({ presentationId }) => ({
        data: {
          title: `Deck ${presentationId}`,
          slides: [
            {
              objectId: "s1",
              pageElements: [
                {
                  objectId: "tbl1",
                  table: {
                    rows: 17,
                    columns: 8,
                    tableRows: Array.from({ length: 17 }, () => ({
                      tableCells: Array.from({ length: 8 }, () => ({
                        text: { textElements: [{ textRun: { content: "old" } }] },
                      })),
                    })),
                  },
                },
              ],
              slideProperties: {
                notesPage: {
                  pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[MonthSnapshot]" } }] } } }],
                },
              },
            },
            {
              objectId: "s2",
              pageElements: [
                {
                  objectId: "ch1",
                  size: { width: { magnitude: 1000000, unit: "EMU" }, height: { magnitude: 600000, unit: "EMU" } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 0, translateY: 0, unit: "EMU" },
                  sheetsChart: { chartId: 854929283 },
                },
              ],
              slideProperties: {
                notesPage: {
                  pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[Bookings12]" } }] } } }],
                },
              },
            },
          ],
        },
      }),
      batchUpdate: async ({ presentationId, requestBody }) => {
        slidesBatchOps.push({ presentationId, requests: requestBody.requests || [] });
        return { data: {} };
      },
    },
  };

  const removedStorage = [];
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async () => ({ error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async (paths) => {
        removedStorage.push(...paths);
        return { error: null };
      },
    }),
  };

  const clientArg = {
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
  };

  // Stage 1: PREPARE_MASTER for 2026-10
  const { req: prepReq, res: prepRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      action: "eom_run_reporting_action",
      step: "PREPARE_MASTER",
      mode: "GENERATE",
      clients: [clientArg],
      reportMonthKey: "2026-10",
      eomMonthKey: "2026-11",
    },
  });
  await handleEomRunReportingAction(prepReq, prepRes, null);
  assert.equal(prepRes.statusCode, 200);
  assert.equal(prepRes.body.success, true);
  assert.ok(prepRes.body.activeChartRefs.length > 0);

  // Stage 2: SLIDES_BATCH batchIndex 0 (GENERATE -> copies deck, creates recon 2610, updates chart & table, logs to reportsLog)
  const { req: b0Req, res: b0Res } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      action: "eom_run_reporting_action",
      step: "SLIDES_BATCH",
      batchIndex: 0,
      mode: "GENERATE",
      clients: [clientArg],
      reportMonthKey: "2026-10",
      eomMonthKey: "2026-11",
      chartMapOverride: { "[MonthSnapshot]": "C31:J47" },
    },
  });
  await handleEomRunReportingAction(b0Req, b0Res, null);
  assert.equal(b0Res.statusCode, 200);
  assert.equal(b0Res.body.results[0].success, true);
  assert.equal(b0Res.body.results[0].presentationId, "1Generated2610Deck1234567890");
  assert.equal(copiedCount, 1, "Copied prior template presentation to 2610");
  assert.ok(h.supabase.__getRows("bank_recon_periods").some((p) => p.month_key === "2610"), "GENERATE created 2610 recon period");
  assert.ok(removedStorage.length > 0, "Cleaned up temp chart PNGs in Storage");

  // Stage 3: SLIDES_BATCH batchIndex 1 with DIFFERENT monthKey (2026-11) -> rejects 2026-10 cached grid and recomputes cleanly
  const { req: b1Req, res: b1Res } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      action: "eom_run_reporting_action",
      step: "SLIDES_BATCH",
      batchIndex: 1,
      mode: "GENERATE",
      clients: [clientArg],
      reportMonthKey: "2026-10",
      eomMonthKey: "2026-11",
      chartMapOverride: { "[Cashflow]": "A831:H843" },
    },
  });
  await handleEomRunReportingAction(b1Req, b1Res, null);
  assert.equal(b1Res.statusCode, 200);
  assert.equal(b1Res.body.results[0].success, true);

  // Also prove month-mismatch triggers recompute of master_mgmt_rep_grid when reportMonthKey changes
  folderFiles.push({
    id: "1Deck2611Existing1234567890",
    name: "Reporting Pipeline Co 2611 Management Report Nov26",
    webViewLink: "https://docs.google.com/presentation/d/1Deck2611Existing1234567890/edit",
  });
  const { req: staleReq, res: staleRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      action: "eom_run_reporting_action",
      step: "SLIDES_BATCH",
      batchIndex: 1,
      mode: "UPDATE",
      clients: [clientArg],
      reportMonthKey: "2026-11",
      eomMonthKey: "2026-12",
      chartMapOverride: { "[MonthSnapshot]": "C31:J47" },
    },
  });
  await handleEomRunReportingAction(staleReq, staleRes, null);
  assert.equal(staleRes.statusCode, 200);
  assert.equal(staleRes.body.results[0].success, true);
  const { computeNativeMgmtRepForClient } = await import("../../services/mgmtRepEngine.js");
  const staleComputed = await computeNativeMgmtRepForClient({
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-11",
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(staleComputed?.mgmtGrid?.[0]?.[1], "Nov 2026", "Stale cached 2026-10 report recomputed cleanly for 2026-11");

  // Stage 4: FINALIZE does NOT auto-complete "Monthly management report" task (manual-only)
  const { req: finReq, res: finRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      action: "eom_run_reporting_action",
      step: "FINALIZE",
      mode: "GENERATE",
      clients: [clientArg],
      clientResults: b0Res.body.results,
      reportMonthKey: "2026-10",
      eomMonthKey: "2026-11",
    },
  });
  await handleEomRunReportingAction(finReq, finRes, null);
  assert.equal(finRes.statusCode, 200);
  assert.equal(finRes.body.tasksCompletedCount, 0, "FINALIZE must not auto-complete Monthly management report task");
  const getEomStatusRow = () =>
    h.supabase
      .__getRows("eom_cycles_and_tasks")
      .find((r) => r.work_month_key === "2026-11" && r.client_name === f.clientName);
  assert.equal(
    getEomStatusRow()?.tasks_payload?.statuses?.["task-rep-1"]?.status,
    undefined,
    "Monthly management report task remains unmarked after GENERATE FINALIZE"
  );

  // Stage 5: UPDATE single-step mode on 2026-10 does not copy deck again or auto-complete report task
  const { req: updReq, res: updRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      action: "eom_run_reporting_action",
      mode: "UPDATE",
      clients: [clientArg],
      reportMonthKey: "2026-10",
      eomMonthKey: "2026-11",
      chartMapOverride: { "[MonthSnapshot]": "C31:J47" },
    },
  });
  await handleEomRunReportingAction(updReq, updRes, null);
  assert.equal(updRes.statusCode, 200);
  assert.equal(updRes.body.results[0].success, true);
  assert.equal(copiedCount, 1, "UPDATE mode reuses existing 2610 presentation without copying");
  assert.equal(
    getEomStatusRow()?.tasks_payload?.statuses?.["task-rep-1"]?.status,
    undefined,
    "Monthly management report task remains unmarked after UPDATE"
  );

  // Stage 6: EMAIL mode dispatches to locked GAS Web App & auto-completes Data request email task
  const prevSecret = process.env.REPORTING_WEBAPP_SECRET;
  const prevUrl = process.env.REPORTING_WEBAPP_URL;
  const prevFetch = globalThis.fetch;
  try {
    process.env.REPORTING_WEBAPP_SECRET = "test-secret";
    process.env.REPORTING_WEBAPP_URL = "https://script.google.com/macros/s/LOCKED_E2E/exec";
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init?.body || "{}");
      assert.equal(payload.action, "EMAIL");
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, results: [{ clientName: f.clientName, success: true }] }),
      };
    };
    const { req: emailReq, res: emailRes } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: {
        action: "eom_run_reporting_action",
        mode: "EMAIL",
        clients: [{ ...clientArg, emailTo: "client@example.com" }],
        reportMonthKey: "2026-10",
        eomMonthKey: "2026-11",
      },
    });
    await handleEomRunReportingAction(emailReq, emailRes, null);
    assert.equal(emailRes.statusCode, 200);
    assert.equal(emailRes.body.success, true);
    assert.equal(
      getEomStatusRow()?.tasks_payload?.statuses?.["task-email-1"]?.status,
      "done",
      "EMAIL mode still auto-completes Data request email task"
    );
    assert.equal(
      getEomStatusRow()?.tasks_payload?.statuses?.["task-rep-1"]?.status,
      undefined,
      "Monthly management report task remains unmarked after EMAIL mode"
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSecret === undefined) delete process.env.REPORTING_WEBAPP_SECRET;
    else process.env.REPORTING_WEBAPP_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.REPORTING_WEBAPP_URL;
    else process.env.REPORTING_WEBAPP_URL = prevUrl;
  }

  const sheetCalls = h.rawSheets.__calls.filter((c) => !String(c.method || "").startsWith("drive."));
  assert.equal(sheetCalls.length, 0, "Full reporting pipeline E2E made strictly 0 Google Sheets calls");
});

test("Cat19.3: Template styles get/save, Preview Mgmt Report & reset to bundled defaults (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(19030),
    clientName: "Style Preview E2E Co",
    clientSheetId: "sb-client-sty-19030",
    masterSheetId: "sb-master-sty-19030",
    reconSheetId: "sb-recon-sty-19030",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, (_, i) => (i === 30 ? ["Metric"] : [])) } },
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-10-01T00:00:00.000Z",
        configsByClient: {},
        reportsLogByClient: {
          "Style Preview E2E Co": [
            { month: "2026-10", reportUrl: "https://docs.google.com/presentation/d/1OwnedPreviewDeck1234567890/edit" },
          ],
        },
        narrativeDrafts: {},
      },
    },
  ];

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Style/Preview E2E") });
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: { get: async () => ({ data: { slides: [] } }) },
  };

  // 1. Get template styles
  const { req: getReq, res: getRes } = createMockReqRes({ sessionUser: ADMIN_USER, body: {} });
  await handleEomGetTemplateStyles(getReq, getRes, null);
  assert.equal(getRes.statusCode, 200);
  const firstBlock = getRes.body.styles.blocks[0];
  assert.ok(firstBlock?.range && Array.isArray(firstBlock.rows), "Loads bundled template style blocks");

  // 2. Save customised cell style
  const customRows = structuredClone(firstBlock.rows);
  customRows[0][0] = { ...(customRows[0][0] || {}), bg: "#123456", bold: true };
  const { req: saveReq, res: saveRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: { blockRange: firstBlock.range, rows: customRows },
  });
  await handleEomSaveTemplateStyles(saveReq, saveRes, null);
  assert.equal(saveRes.statusCode, 200);
  assert.equal(saveRes.body.isCustomised, true);

  // 3. Preview Management Report applies saved style + returns SVG charts
  const { req: prevReq, res: prevRes } = createMockReqRes({
    sessionUser: ADMIN_USER,
    body: {
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      reportUrl: "https://docs.google.com/presentation/d/1OwnedPreviewDeck1234567890/edit",
    },
  });
  await handleEomPreviewMgmtReport(prevReq, prevRes, null);
  assert.equal(prevRes.statusCode, 200);
  assert.ok(prevRes.body.charts.length >= 6 && prevRes.body.charts.every((c) => String(c.svg || "").startsWith("<svg")));
  const matchingTbl = prevRes.body.tables.find((t) => t.rangeA1.includes(firstBlock.range) || firstBlock.range.includes(t.rangeA1));
  assert.equal(matchingTbl?.rows?.[0]?.[0]?.bg, "#123456", "Customised template style applied to preview table");

  // 4. Reset back to bundled defaults
  const { req: rstReq, res: rstRes } = createMockReqRes({ sessionUser: ADMIN_USER, body: {} });
  await handleEomResetTemplateStyles(rstReq, rstRes, null);
  assert.equal(rstRes.statusCode, 200);
  assert.equal(rstRes.body.isCustomised, false);

  assert.equal(h.rawSheets.__calls.length, 0, "Template style & preview E2E made strictly 0 Sheets calls");
});

test("Cat19.4: Narrative workbench .pptx load, clone detection, draft save, Claude detail->takeaways order & native Slides apply (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(19040),
    clientName: "Narrative E2E Co",
    clientSheetId: "sb-client-nar-19040",
    masterSheetId: "sb-master-nar-19040",
    reconSheetId: "sb-recon-nar-19040",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    reconMode: "relational",
    mgmtReportsFolderUrl: "https://drive.google.com/drive/folders/folderNar1234567890",
  };
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.users = [
    { email: ADMIN_USER.email, full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  const fyStart = f.tables.tenant_key_info[0].fy_start_date;
  const reportMonthKey = computeFyCalendar(fyStart).months[0].ym; // col0 = 6
  const [rY, rM] = reportMonthKey.split("-").map(Number);
  const prevY = rM === 1 ? rY - 1 : rY;
  const prevM = rM === 1 ? 12 : rM - 1;
  const curCode = `${String(rY).slice(-2)}${String(rM).padStart(2, "0")}`;
  const prevCode = `${String(prevY).slice(-2)}${String(prevM).padStart(2, "0")}`;
  const curPresId = "1CurNarDeck1234567890123456";
  const prevPresId = "1PrevNarDeck123456789012345";

  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: {
      299: { 6: JSON.stringify([{ d: `${reportMonthKey}-08`, s: "Adobe UK", c: "600 - Office", n: 500, g: 600 }]) },
    },
  };
  f.tables.system_config = [
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-10-01T00:00:00.000Z",
        configsByClient: {
          "Narrative E2E Co": { folderUrl: "https://drive.google.com/drive/folders/folderNar1234567890" },
        },
        reportsLogByClient: {
          "Narrative E2E Co": [
            { month: reportMonthKey, reportUrl: `https://docs.google.com/presentation/d/${curPresId}/edit` },
          ],
        },
        narrativeDrafts: {},
      },
    },
  ];

  const prevPptx = buildSamplePptx({
    overheadsText: [
      "• Overheads came in £80 under budget across core software and office costs during the prior trading month.",
      "• The flag: Keep monitoring discretionary software subscriptions ahead of annual renewal.",
    ],
    takeawaysText: ["Month in review", "Solid performance across retainers.", "Key takeaways from this report", "Maintain cost discipline."],
  });
  const curPptx = buildSamplePptx({
    overheadsText: [
      "• Overheads came in £80 under budget across core software and office costs during the prior trading month.",
      "• The flag: Keep monitoring discretionary software subscriptions ahead of annual renewal.",
    ], // cloned from prev month!
    takeawaysText: ["Month in review", "Placeholder"],
  });

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Narrative E2E") });

  globalThis._pulseSheetsCredPool[0].rawDrive = {
    files: {
      list: async () => ({
        data: {
          files: [
            { id: curPresId, name: `Narrative E2E Co ${curCode} Management Report`, modifiedTime: "2026-10-02T00:00:00Z" },
            { id: prevPresId, name: `Narrative E2E Co ${prevCode} Management Report`, modifiedTime: "2026-09-02T00:00:00Z" },
          ],
        },
      }),
      get: async ({ fileId }) => ({ data: { id: fileId, trashed: false, parents: ["folderNar1234567890"] } }),
      export: async ({ fileId }) => ({ data: fileId === curPresId ? curPptx : prevPptx }),
    },
  };

  const slidesRequests = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          slides: [
            {
              objectId: "gPageOverheads1",
              pageElements: [
                {
                  objectId: "narShape1",
                  size: { width: { magnitude: 1800000, unit: "EMU" }, height: { magnitude: 1800000, unit: "EMU" } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 5000000, translateY: 1200000, unit: "EMU" },
                  shape: { text: { textElements: [{ textRun: { content: "Overheads stayed flat" } }] } },
                },
              ],
            },
            {
              objectId: "gPageTakeaways2",
              pageElements: [
                {
                  objectId: "narShape2",
                  size: { width: { magnitude: 1800000, unit: "EMU" }, height: { magnitude: 1800000, unit: "EMU" } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 5000000, translateY: 1200000, unit: "EMU" },
                  shape: { text: { textElements: [{ textRun: { content: "Placeholder" } }] } },
                },
              ],
            },
          ],
        },
      }),
      pages: {
        getThumbnail: async () => ({ data: { contentUrl: "https://lh3.googleusercontent.com/mock-preview.png" } }),
      },
      batchUpdate: async ({ requestBody }) => {
        slidesRequests.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  const prevFetch = globalThis.fetch;
  const prevCreate = anthropic.messages.create;
  const prevSecret = process.env.REPORTING_WEBAPP_SECRET;
  const promptCalls = [];
  try {
    delete process.env.REPORTING_WEBAPP_SECRET; // force clean native applyNarrativeToSlidesNative_ path
    globalThis.fetch = async (url) => {
      if (String(url).includes("googleusercontent.com")) {
        const pngStub = Buffer.alloc(600, 1);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-length": String(pngStub.length) }),
          arrayBuffer: async () => pngStub.buffer.slice(pngStub.byteOffset, pngStub.byteOffset + pngStub.byteLength),
        };
      }
      throw new Error(`Unexpected fetch in Narrative E2E: ${url}`);
    };
    anthropic.messages.create = async (opts) => {
      assert.equal("temperature" in (opts || {}), false, "temperature must not be sent under Anthropic API 2026-10-21");
      assert.equal("top_p" in (opts || {}), false, "top_p must not be sent under Anthropic API 2026-10-21");
      assert.equal("top_k" in (opts || {}), false, "top_k must not be sent under Anthropic API 2026-10-21");
      const rawContent = opts?.messages?.[0]?.content;
      const userPrompt = Array.isArray(rawContent)
        ? rawContent.filter((b) => b?.type === "text").map((b) => b.text).join("\n")
        : String(rawContent || "");
      promptCalls.push(userPrompt);
      const isTakeaways = userPrompt.includes("Key takeaways from this report") || userPrompt.includes("Slide 2");
      return {
        content: [
          {
            type: "text",
            text: isTakeaways
              ? "Month in review\n• Strong overhead control kept margin resilient (see slide 1).\n\nKey takeaways from this report\n• The flag: Review Adobe UK renewal terms."
              : "• Overheads came in £100 under budget due to timing on Adobe UK.\n• The flag: Monitor office software spend next month.",
          },
        ],
        usage: { input_tokens: 100, output_tokens: 40 },
      };
    };

    // 1. Load narrative workbench
    const { req: wbReq, res: wbRes } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: { clientName: f.clientName, reportMonthKey, masterSheetId: f.masterSheetId },
    });
    await handleEomGetNarrativeWorkbench(wbReq, wbRes, null);
    assert.equal(wbRes.statusCode, 200);
    const slides = wbRes.body.slides;
    assert.equal(slides.length, 2);
    assert.equal(slides[0].isUneditedClone, true, "Detects unedited clone on Slide 1 vs prior month");
    assert.ok(slides[0].slideTransactions?.matchedByCategory?.["600 - Office"]?.length === 1, "Matched Adobe UK tx onto Overheads slide");

    // 2. Save manual draft with flag toggle
    const { req: saveReq, res: saveRes } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: {
        clientName: f.clientName,
        reportMonthKey,
        presentationId: curPresId,
        draftsMap: { 1: { text: "Manual edit", hasFlag: true, slideTitle: "Overheads" } },
      },
    });
    await handleEomSaveNarrativeDraft(saveReq, saveRes, null);
    assert.equal(saveRes.statusCode, 200);

    // 3. Generate ALL narratives -> verifies detail slide drafts BEFORE takeaways slide
    const { req: genReq, res: genRes } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: {
        mode: "all",
        clientName: f.clientName,
        reportMonthKey,
        presentationId: curPresId,
        slides: slides.map((s) => ({ ...s, steerText: s.slideNumber === 1 ? "Mention Adobe UK" : "" })),
      },
    });
    await handleEomGenerateNarrative(genReq, genRes, null);
    assert.equal(genRes.statusCode, 200);
    assert.equal(promptCalls.length, 2);
    assert.ok(promptCalls[0].includes("Slide 1"), "Detail slide drafted first");
    assert.ok(promptCalls[1].includes("Adobe UK"), "Takeaways prompt includes newly drafted detail commentary");

    // 4. Apply narratives natively via Slides API
    const { req: appReq, res: appRes } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: {
        clientName: f.clientName,
        reportMonthKey,
        presentationId: curPresId,
        slideUpdates: [
          { slideNumber: 1, newText: genRes.body.draftsBySlide[1].text, hasFlag: true, isTakeawaysSlide: false },
          { slideNumber: 2, newText: genRes.body.draftsBySlide[2].text, hasFlag: false, isTakeawaysSlide: true },
        ],
      },
    });
    await handleEomApplyNarrativeToDeck(appReq, appRes, null);
    assert.equal(appRes.statusCode, 200);
    assert.equal(appRes.body.status, "applied");
    assert.ok(slidesRequests.some((r) => r.createParagraphBullets?.bulletPreset === "BULLET_DISC_CIRCLE_SQUARE"), "Uses native createParagraphBullets");
    assert.ok(slidesRequests.some((r) => r.updateTextStyle?.style?.foregroundColor?.opaqueColor?.themeColor === "DARK1"), "Uses DARK1 theme foreground color");
    assert.ok(slidesRequests.some((r) => r.insertText?.text === "🚩"), "Creates red flag box when hasFlag=true");
  } finally {
    globalThis.fetch = prevFetch;
    anthropic.messages.create = prevCreate;
    if (prevSecret === undefined) delete process.env.REPORTING_WEBAPP_SECRET;
    else process.env.REPORTING_WEBAPP_SECRET = prevSecret;
  }

  const sheetCalls = h.rawSheets.__calls.filter((c) => !String(c.method || "").startsWith("drive."));
  assert.equal(sheetCalls.length, 0, "Narrative Workbench E2E made strictly 0 Sheets calls");
});

test("Cat19.5: Revenue comparison get -> run (Xero invoices + recharged expenses + task auto-complete) -> notes save/clear (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(19050),
    clientName: "Revenue Check E2E Co",
    clientSheetId: "sb-client-rev-19050",
    masterSheetId: "sb-master-rev-19050",
    reconSheetId: "sb-recon-rev-19050",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.tenant_key_info[0].accounting_tool = "Xero";
  f.tables.tenant_key_info[0].xero_tenant_id = "11111111-1111-4111-8111-111111111111";
  // Seed Confirmed job + invoice in Nov 2026 so Monthly revenue = 5000
  const baseInv = f.tables.pulse_job_invoices[0];
  f.tables.pulse_job_invoices = [
    {
      ...baseInv,
      id: makeSyntheticUuid(19055),
      slot_index: 1,
      invoice_ref: "INV-1001",
      send_date: "15-Nov-2026",
      status: "Sent",
      amount: 5000,
    },
  ];
  f.tables.eom_cycles_and_tasks = [
    {
      work_month_key: "__global__",
      client_name: "__system__",
      record_type: "template",
      tasks_payload: {
        schemaVersion: 2,
        seededAt: "2026-10-01T00:00:00.000Z",
        templates: [{ templateId: "tpl-rev", name: "Compare dashboard month to Xero", linkedFunction: "revenue_check" }],
      },
    },
    {
      work_month_key: "__definitions__",
      client_name: f.clientName,
      record_type: "client_tasks",
      tasks_payload: {
        tasks: [{ taskId: "task-rev-1", clientName: f.clientName, templateId: "tpl-rev", active: true }],
      },
    },
    {
      work_month_key: "2026-12",
      client_name: f.clientName,
      record_type: "client_tasks",
      tasks_payload: { statuses: {} },
    },
  ];

  f.tables.system_config = [
    {
      key: "eom_revenue_checks_state",
      value: { checks: {}, seededAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" },
    },
  ];

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Revenue Check E2E") });

  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  const prevFetch = globalThis.fetch;
  try {
    process.env.INTEGRATION_ENCRYPTION_KEY = "0".repeat(64);
    await saveIntegrationTokens({
      clientKey: f.clientName,
      clientName: f.clientName,
      masterSheetId: f.masterSheetId,
      tool: "xero",
      tokens: {
        accessToken: "mock-xero-tok",
        refreshToken: "mock-xero-ref",
        expiresAt: Date.now() + 3600_000,
      },
      metadata: {
        tenantId: "11111111-1111-4111-8111-111111111111",
        tenantName: "Revenue Check E2E Co",
      },
    });

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("api.xero.com/api.xro/2.0/CreditNotes")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ CreditNotes: [] }),
          json: async () => ({ CreditNotes: [] }),
        };
      }
      assert.ok(u.includes("api.xero.com/api.xro/2.0/Invoices"), `Unexpected fetch URL: ${url}`);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            Invoices: [
              {
                InvoiceID: "xero-inv-1",
                InvoiceNumber: "INV-1001",
                Reference: "P9-001",
                Status: "AUTHORISED",
                DateString: "2026-11-15T00:00:00",
                Total: 5000,
                AmountCredited: 0,
                CurrencyRate: 1,
                LineAmountTypes: "Exclusive",
                Contact: { Name: "Alpha Ltd" },
                LineItems: [{ Description: "Phase 9 Core Build", LineAmount: 5000, TaxAmount: 0, AccountCode: "200" }],
              },
            ],
          }),
        json: async () => ({}),
      };
    };

    // 1. Initial get returns notRunYet: true
    const { req: g1Req, res: g1Res } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: { clientName: f.clientName, monthKey: "2026-11" },
    });
    await handleEomGetRevenueCheck(g1Req, g1Res, null);
    assert.equal(g1Res.statusCode, 200);
    assert.equal(g1Res.body.notRunYet, true);

    // 2. Run comparison -> matches INV-1001 (£5,000 == £5,000, £0 variance) & auto-completes EoM task
    const { req: runReq, res: runRes } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: { clientName: f.clientName, monthKey: "2026-11" },
    });
    await handleEomRunRevenueComparison(runReq, runRes, null);
    assert.equal(runRes.statusCode, 200);
    assert.equal(runRes.body.success, true);
    assert.ok(Math.abs(runRes.body.comparison.totalVariance) < 0.01, "Total variance reconciles to £0");

    // Verify EoM task for work month 2026-12 was auto-completed
    const taskRows = h.supabase.__getRows("eom_cycles_and_tasks");
    const mStatusRow = taskRows.find((r) => r.work_month_key === "2026-12" && r.client_name === f.clientName);
    assert.equal(mStatusRow?.tasks_payload?.statuses?.["task-rev-1"]?.status, "done", "Auto-completed revenue_check EoM task");

    // 3. Reload get -> returns persisted comparison
    const { req: g2Req, res: g2Res } = createMockReqRes({
      sessionUser: ADMIN_USER,
      body: { clientName: f.clientName, monthKey: "2026-11" },
    });
    await handleEomGetRevenueCheck(g2Req, g2Res, null);
    assert.equal(g2Res.statusCode, 200);
    assert.equal(g2Res.body.notRunYet, undefined);
    assert.ok(g2Res.body.comparison?.comparedAt);

    // 4. Save & clear revenue check note
    const sampleItem =
      g2Res.body.comparison.comparisonData?.clientVariances?.[0] ||
      g2Res.body.comparison.comparisonData?.matchedPairs?.[0];
    if (sampleItem?.itemKey || sampleItem?.id) {
      const k = sampleItem.itemKey || sampleItem.id;
      const { req: n1Req, res: n1Res } = createMockReqRes({
        sessionUser: ADMIN_USER,
        body: { clientName: f.clientName, monthKey: "2026-11", notes: { [k]: { reasonTag: "Timing", noteText: "Checked" } } },
      });
      await handleEomSaveRevenueCheckNotes(n1Req, n1Res, null);
      assert.equal(n1Res.statusCode, 200);
      assert.equal(n1Res.body.comparison.notes[k].reasonTag, "Timing");

      const { req: n2Req, res: n2Res } = createMockReqRes({
        sessionUser: ADMIN_USER,
        body: { clientName: f.clientName, monthKey: "2026-11", notes: { [k]: { reasonTag: "", noteText: "" } } },
      });
      await handleEomSaveRevenueCheckNotes(n2Req, n2Res, null);
      assert.equal(n2Res.statusCode, 200);
      assert.equal(n2Res.body.comparison.notes[k].reasonTag, "");
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }

  assert.equal(h.rawSheets.__calls.length, 0, "Revenue check E2E made strictly 0 Google Sheets calls");
});
