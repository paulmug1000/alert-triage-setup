import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  parseOutgoingsHeaderMonthDate_,
  repairCrossMonthPlaceholderNote_,
} = await import("../../services/nativeExpenseAutomatorService.js");
const { auditAllOutgoingsGapsOnRepo } = await import(
  "../../services/automators/pureExpenseAutomatorService.js"
);
const { normalizeInboundOutgoingsCopiedPlaceholders_ } = await import(
  "../../services/clientSheetBridgeService.js"
);
const { colIdxForMonth36 } = await import("../../services/calcEngine/outgoingsCalc.js");

const appRoot = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

async function loadContractorModalHelpers() {
  const src = fs.readFileSync(
    path.join(appRoot, "components/portal/ContractorExpenseModal.jsx"),
    "utf8"
  );
  const startIdx = src.indexOf("const MONTH_NAMES =");
  const endIdx = src.indexOf("function generatePlaceholderId(");
  assert.ok(startIdx >= 0 && endIdx > startIdx, "Expected date helper block in ContractorExpenseModal.jsx");
  const helperCode = src.slice(startIdx, endIdx);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(helperCode, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);
  return { src, ...mod };
}

test("Cat97.1: ContractorExpenseModal reads invoiceTiming, paymentTiming, and vat from key-data schema with legacy fallbacks", async () => {
  const { src, resolveContractorExpenseDefaults } = await loadContractorModalHelpers();

  assert.ok(
    src.includes("const defaults = resolveContractorExpenseDefaults(contractor, monthLabel, item);"),
    "ContractorExpenseModal useEffect must delegate to resolveContractorExpenseDefaults"
  );

  // Portal key-data.js shape (`invoiceTiming`, `paymentTiming`, `vat`) for Dec 26 when today is 13-Dec-2026
  const fixedNow = new Date(2026, 11, 13);
  const portalRes = resolveContractorExpenseDefaults(
    {
      name: "Bobby Ashman",
      invoiceTiming: "Next",
      paymentTiming: "Next",
      vat: "No",
    },
    "Dec 26",
    null,
    fixedNow
  );
  assert.equal(portalRes.invTiming, "Next");
  assert.equal(portalRes.payTiming, "Next");
  assert.equal(portalRes.vat, "No");
  assert.equal(portalRes.recDate, "5-Jan-27");
  assert.equal(portalRes.payDate, "28-Jan-27");

  // Mixed timing (`Curr` invoice, `Next` payment, `Yes` VAT)
  const mixedRes = resolveContractorExpenseDefaults(
    {
      name: "Digilytiks Ltd",
      invoiceTiming: "Curr",
      paymentTiming: "Next",
      vat: "Yes",
    },
    "Dec 26",
    null,
    fixedNow
  );
  assert.equal(mixedRes.recDate, "5-Dec-26");
  assert.equal(mixedRes.payDate, "28-Jan-27");
  assert.equal(mixedRes.vat, "Yes");

  // Legacy / PMA fallback shape (`invTiming`, `payTiming`, `vatSetting`)
  const legacyRes = resolveContractorExpenseDefaults(
    {
      name: "Legacy Contractor",
      invTiming: "Next",
      payTiming: "Curr",
      vatSetting: "No",
    },
    "Dec 26",
    null,
    fixedNow
  );
  assert.equal(legacyRes.recDate, "5-Jan-27");
  assert.equal(legacyRes.payDate, "28-Dec-26");
  assert.equal(legacyRes.vat, "No");

  // Existing item overrides keep item's own dates and VAT
  const editRes = resolveContractorExpenseDefaults(
    {
      name: "Bobby Ashman",
      invoiceTiming: "Next",
      paymentTiming: "Next",
      vat: "No",
    },
    "Dec 26",
    {
      recDate: "10-Jan-27",
      payDate: "31-Jan-27",
      vat: "Yes",
    },
    fixedNow
  );
  assert.equal(editRes.recDate, "10-Jan-27");
  assert.equal(editRes.payDate, "31-Jan-27");
  assert.equal(editRes.vat, "Yes");
});

test("Cat97.2: parseOutgoingsHeaderMonthDate_ parses Excel serials, ISO, DMY, and MMM-YY formats without V8 2001 bug", () => {
  const assertYm = (val, expYear, expMonthIdx, label) => {
    const d = parseOutgoingsHeaderMonthDate_(val);
    assert.ok(d instanceof Date && !Number.isNaN(d.getTime()), `${label} should parse to valid Date`);
    assert.equal(d.getFullYear(), expYear, `${label} year`);
    assert.equal(d.getMonth(), expMonthIdx, `${label} monthIdx`);
    assert.equal(d.getDate(), 1, `${label} day`);
  };

  assertYm(46357, 2026, 11, "Excel serial Dec 2026");
  assertYm("46357", 2026, 11, "String Excel serial Dec 2026");
  assertYm("Dec-26", 2026, 11, "Dec-26");
  assertYm("Dec 26", 2026, 11, "Dec 26");
  assertYm("Dec '26", 2026, 11, "Dec '26");
  assertYm("December 2026", 2026, 11, "December 2026");
  assertYm("1-Dec-26", 2026, 11, "1-Dec-26");
  assertYm("2026-12", 2026, 11, "2026-12");
  assertYm("2026-12-01", 2026, 11, "2026-12-01");
  assertYm("01/12/2026", 2026, 11, "01/12/2026");
  assertYm(new Date(2026, 11, 15), 2026, 11, "Date instance");
  assert.equal(parseOutgoingsHeaderMonthDate_("Total"), null);
  assert.equal(parseOutgoingsHeaderMonthDate_(""), null);
});

test("Cat97.3: repairCrossMonthPlaceholderNote_ repairs copied cross-month placeholders and preserves same-month, paid, real, and un-stamped entries", () => {
  // 1. Eleven / Bobby Ashman Dec 2026 scenario: PLACE-EXP-Nov-26-Bobby-1792 copied into Dec-26
  const bobbyNote =
    "{App ID: PLACE-EXP-Nov-26-Bobby-1792}{Amt: 3307.50}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Bobby Ashman}";
  const bobbyRes = repairCrossMonthPlaceholderNote_(bobbyNote, {
    headerDate: "Dec-26",
    recTiming: "Next",
    payTiming: "Next",
    contractorName: "Bobby Ashman",
    randomFn: () => 0.5,
  });
  assert.equal(bobbyRes.changed, true);
  assert.equal(bobbyRes.repairedIds.length, 1);
  assert.equal(bobbyRes.repairedIds[0].oldId, "PLACE-EXP-Nov-26-Bobby-1792");
  assert.equal(bobbyRes.repairedIds[0].newId, "PLACE-EXP-Dec-26-Bobby-5500");
  assert.equal(
    bobbyRes.note,
    "{App ID: PLACE-EXP-Dec-26-Bobby-5500}{Amt: 3307.50}{Status: }{Rec date: 5-Jan-27}{Pay date: 28-Jan-27}{Description: Placeholder Entry - Bobby Ashman}"
  );

  // 2. Same-month placeholder with custom dates stays untouched
  const sameMonthCustom =
    "{App ID: PLACE-EXP-Dec-26-Bobby-1111}{Amt: 3307.50}{Status: }{Rec date: 12-Jan-27}{Pay date: 15-Feb-27}{Description: Placeholder Entry - Bobby Ashman}";
  const sameRes = repairCrossMonthPlaceholderNote_(sameMonthCustom, {
    headerDate: new Date(2026, 11, 1),
    recTiming: "Next",
    payTiming: "Next",
    contractorName: "Bobby Ashman",
  });
  assert.equal(sameRes.changed, false);
  assert.equal(sameRes.note, sameMonthCustom);

  // 3. Paid / Complete / Part-paid (paid) placeholders stay untouched
  for (const st of ["Paid", "Complete", "Part-paid (paid)"]) {
    const paidNote = `{App ID: PLACE-EXP-Nov-26-Bobby-1792}{Amt: 3307.50}{Status: ${st}}{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry}`;
    const paidRes = repairCrossMonthPlaceholderNote_(paidNote, {
      headerDate: "Dec-26",
      recTiming: "Next",
      payTiming: "Next",
      contractorName: "Bobby Ashman",
    });
    assert.equal(paidRes.changed, false, `Status ${st} should not be overwritten`);
    assert.equal(paidRes.note, paidNote);
  }

  // 4. Mixed multi-block note + top audit text: real UUID bill & audit text preserved, copied placeholder repaired
  const mixedNote = [
    "11/12/2026 15:19: Updated manually",
    "{App ID: 923421a8-b0b6-4db0-a766-58c3404ae946}{Amt: 3412.5}{Status: Received}{Rec date: 4-Dec-26}{Pay date: 28-Dec-26}{Description: Robert Ashman – November 2026}",
    "{App ID: PLACE-EXP-Nov-26-Bobby-1792}{Amt: 500.00}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Bobby Ashman}",
  ].join("\n\n");
  const mixedRes = repairCrossMonthPlaceholderNote_(mixedNote, {
    headerDate: "Dec-26",
    recTiming: "Next",
    payTiming: "Next",
    contractorName: "Bobby Ashman",
    randomFn: () => 0.25,
  });
  assert.equal(mixedRes.changed, true);
  assert.ok(mixedRes.note.startsWith("11/12/2026 15:19: Updated manually\n\n"));
  assert.ok(
    mixedRes.note.includes(
      "{App ID: 923421a8-b0b6-4db0-a766-58c3404ae946}{Amt: 3412.5}{Status: Received}{Rec date: 4-Dec-26}{Pay date: 28-Dec-26}"
    )
  );
  assert.ok(
    mixedRes.note.includes(
      "{App ID: PLACE-EXP-Dec-26-Bobby-3250}{Amt: 500.00}{Status: }{Rec date: 5-Jan-27}{Pay date: 28-Jan-27}"
    )
  );

  // 5. Non-month-stamped placeholder (`PLACE-EXP-1`) stays untouched
  const unstamped =
    "{App ID: PLACE-EXP-1}{Amt: 500}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Manual}";
  const unstampedRes = repairCrossMonthPlaceholderNote_(unstamped, {
    headerDate: "Dec-26",
    recTiming: "Next",
    payTiming: "Next",
    contractorName: "Bobby Ashman",
  });
  assert.equal(unstampedRes.changed, false);

  // 6. UNRECON-GAP copied across months regenerates cleanly
  const gapNote =
    "{App ID: UNRECON-GAP-Nov-26-Bobby-9012}{Amt: 250.00}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Manual/Unaccounted balance (Gap)}";
  const gapRes = repairCrossMonthPlaceholderNote_(gapNote, {
    headerDate: "Dec-26",
    recTiming: "Next",
    payTiming: "Next",
    contractorName: "Bobby Ashman",
    randomFn: () => 0.1,
  });
  assert.equal(gapRes.changed, true);
  assert.match(gapRes.note, /^\{App ID: UNRECON-GAP-Dec-26-Bobby-1900\}\{Amt: 250\.00\}\{Status: \}\{Rec date: 5-Jan-27\}\{Pay date: 28-Jan-27\}/);
});

test("Cat97.4: auditAllOutgoingsGapsOnRepo repairs cross-month copied placeholders (including when amount also changed) and keeps same-month custom dates", () => {
  const months = [];
  const colToYm = new Map();
  const ymToCol = new Map();
  for (let m = 0; m < 36; m++) {
    const d = new Date(2025, 3 + m, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const colIdx = colIdxForMonth36(m);
    const startSerial = Math.round((Date.UTC(d.getFullYear(), d.getMonth(), 1) - Date.UTC(1899, 11, 30)) / 86400000);
    months.push({ ym, startSerial });
    colToYm.set(colIdx, ym);
    ymToCol.set(ym, colIdx);
  }

  const decCol = ymToCol.get("2026-12"); // 29
  const janCol = ymToCol.get("2027-01"); // 30
  const febCol = ymToCol.get("2027-02"); // 31

  const bobbySameAmt = {
    id: "item-bobby-1",
    section: "contractor",
    sort_order: 15,
    sheet_row_num: 15,
    name: "Bobby Ashman",
    invoice_timing: "Next",
    payment_timing: "Next",
    monthly_amounts: { [String(decCol)]: 3307.5, [String(janCol)]: 4000 },
    monthly_ym_amounts: { "2026-12": 3307.5, "2027-01": 4000 },
    cell_notes: {
      [String(decCol)]:
        "{App ID: PLACE-EXP-Nov-26-Bobby-1792}{Amt: 3307.50}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Bobby Ashman}",
      [String(janCol)]:
        "{App ID: PLACE-EXP-Jan-27-Bobby-6406}{Amt: 4000}{Status: }{Rec date: 12-Feb-27}{Pay date: 25-Feb-27}{Description: Placeholder Entry - Bobby Ashman}",
    },
    field_notes: {
      "ym:2026-12":
        "{App ID: PLACE-EXP-Nov-26-Bobby-1792}{Amt: 3307.50}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Bobby Ashman}",
      "ym:2027-01":
        "{App ID: PLACE-EXP-Jan-27-Bobby-6406}{Amt: 4000}{Status: }{Rec date: 12-Feb-27}{Pay date: 25-Feb-27}{Description: Placeholder Entry - Bobby Ashman}",
    },
  };

  // Second contractor: copied Nov-26 note into Feb-27 AND edited cell value from 3307.50 to 4500
  const copiedAndEdited = {
    id: "item-bobby-2",
    section: "contractor",
    sort_order: 16,
    sheet_row_num: 16,
    name: "Alex Dev",
    invoice_timing: "Next",
    payment_timing: "Next",
    monthly_amounts: { [String(febCol)]: 4500 },
    monthly_ym_amounts: { "2027-02": 4500 },
    cell_notes: {
      [String(febCol)]:
        "{App ID: PLACE-EXP-Nov-26-AlexD-1234}{Amt: 3307.50}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Alex Dev}",
    },
    field_notes: {
      "ym:2027-02":
        "{App ID: PLACE-EXP-Nov-26-AlexD-1234}{Amt: 3307.50}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Alex Dev}",
    },
  };

  const reconciledIds = [];
  const repo = {
    clientId: "00000000-0000-4000-8000-000000000011",
    clientName: "Eleven",
    bridgeFyCalendar: { months },
    outgoingItems: [bobbySameAmt, copiedAndEdited],
    confirmedJobs: [],
    pipelineJobs: [],
    nbToFindRow: { id: "nb-1", outgoings_rollups: {}, reconciled_rollups: {} },
    getA112Value: () => 0,
    getColIdxForYm: (ym) => ymToCol.get(ym) ?? null,
    getYmForColIdx: (c) => colToYm.get(c) ?? null,
    getJobs: () => [],
    computeJobCalcMeta: () => new Map(),
    upsertOutgoingItem: () => {},
    markOutgoingItemsDirty: () => {},
    reconcileContractorEntriesFromItemNotes: (ids) => {
      reconciledIds.push(...ids);
    },
  };

  const res = auditAllOutgoingsGapsOnRepo(repo, {
    nowDate: new Date(2026, 11, 13),
  });

  assert.ok(res.count >= 2);
  assert.ok(
    res.logs.some((l) => l.includes("Regenerated cross-month copied placeholder") && l.includes("Bobby Ashman")),
    "Audit log must record cross-month placeholder regeneration"
  );

  // Dec 2026 note repaired to Dec-26 ID & Jan-27 Next/Next dates
  const fixedDec = bobbySameAmt.field_notes["ym:2026-12"];
  assert.match(fixedDec, /^\{App ID: PLACE-EXP-Dec-26-Bobby-\d{4}\}/);
  assert.ok(fixedDec.includes("{Amt: 3307.50}"));
  assert.ok(fixedDec.includes("{Rec date: 5-Jan-27}"));
  assert.ok(fixedDec.includes("{Pay date: 28-Jan-27}"));

  // Jan 2027 same-month custom dates untouched
  assert.equal(
    bobbySameAmt.field_notes["ym:2027-01"],
    "{App ID: PLACE-EXP-Jan-27-Bobby-6406}{Amt: 4000}{Status: }{Rec date: 12-Feb-27}{Pay date: 25-Feb-27}{Description: Placeholder Entry - Bobby Ashman}"
  );

  // Feb 2027 note had both cross-month ID/dates repaired AND amount adjusted in one pass
  const fixedFeb = copiedAndEdited.field_notes["ym:2027-02"];
  assert.match(fixedFeb, /^\{App ID: PLACE-EXP-Feb-27-AlexD-\d{4}\}/);
  assert.ok(fixedFeb.includes("{Amt: 4500.00}"));
  assert.ok(fixedFeb.includes("{Rec date: 5-Mar-27}"));
  assert.ok(fixedFeb.includes("{Pay date: 28-Mar-27}"));

  assert.deepEqual(new Set(reconciledIds), new Set(["item-bobby-1", "item-bobby-2"]));
});

test("Cat97.5: normalizeInboundOutgoingsCopiedPlaceholders_ rewrites copied contractor notes on inbound sync and stages outbound writeback", () => {
  const originalSheetNote =
    "{App ID: PLACE-EXP-Nov-26-Bobby-1792}{Amt: 3307.50}{Status: }{Rec date: 5-Dec-26}{Pay date: 28-Dec-26}{Description: Placeholder Entry - Bobby Ashman}";

  const supaValues = [];
  supaValues[0] = [];
  supaValues[0][29] = 46357; // Dec 2026 Excel serial
  supaValues[0][18] = "FY2 Total";
  supaValues[14] = ["Bobby Ashman", "No", "Next", "Next", 1];
  supaValues[125] = ["Software Subscriptions", "Yes", "Curr", "Curr", 0];

  // Mode 1: Bidirectional live (`wantsOutbound: true, effectiveMode: "live"`)
  const mergeLive = {
    mergedValues: structuredClone(supaValues),
    mergedNotes: {
      "14:29": originalSheetNote,
      "14:18": originalSheetNote,
      "125:29": originalSheetNote,
    },
    nextBaselineNotes: {
      "14:29": originalSheetNote,
    },
    inboundNoteChanges: [
      { tabName: "Outgoings", row0: 14, col0: 29, cellA1: "AD15", from: "", to: originalSheetNote },
      // Non-monthly col 18 and expense row 125 must be ignored
      { tabName: "Outgoings", row0: 14, col0: 18, cellA1: "S15", from: "", to: originalSheetNote },
      { tabName: "Outgoings", row0: 125, col0: 29, cellA1: "AD126", from: "", to: originalSheetNote },
    ],
    outboundNoteChanges: [],
  };

  const liveRes = normalizeInboundOutgoingsCopiedPlaceholders_(mergeLive, {
    supaValues,
    wantsOutbound: true,
    effectiveMode: "live",
    nowDate: new Date(2026, 11, 13),
    randomFn: () => 0.42,
  });

  assert.equal(liveRes.repairedCount, 1);
  const expectedFixed =
    "{App ID: PLACE-EXP-Dec-26-Bobby-4780}{Amt: 3307.50}{Status: }{Rec date: 5-Jan-27}{Pay date: 28-Jan-27}{Description: Placeholder Entry - Bobby Ashman}";
  assert.equal(mergeLive.inboundNoteChanges[0].to, expectedFixed);
  assert.equal(mergeLive.mergedNotes["14:29"], expectedFixed);
  assert.equal(mergeLive.nextBaselineNotes["14:29"], expectedFixed);
  assert.equal(mergeLive.outboundNoteChanges.length, 1);
  assert.deepEqual(mergeLive.outboundNoteChanges[0], {
    tabName: "Outgoings",
    row0: 14,
    col0: 29,
    cellA1: "AD15",
    from: originalSheetNote,
    to: expectedFixed,
  });

  // Non-monthly col 18 and expense row 125 were untouched
  assert.equal(mergeLive.inboundNoteChanges[1].to, originalSheetNote);
  assert.equal(mergeLive.inboundNoteChanges[2].to, originalSheetNote);

  // Mode 2: Inbound-only (`wantsOutbound: false`) keeps originalSheetNote in nextBaselineNotes so next outbound pass writes back
  const mergeInboundOnly = {
    mergedValues: structuredClone(supaValues),
    mergedNotes: { "14:29": originalSheetNote },
    nextBaselineNotes: { "14:29": originalSheetNote },
    inboundNoteChanges: [
      { tabName: "Outgoings", row0: 14, col0: 29, cellA1: "AD15", from: "", to: originalSheetNote },
    ],
    outboundNoteChanges: [],
  };

  const inOnlyRes = normalizeInboundOutgoingsCopiedPlaceholders_(mergeInboundOnly, {
    supaValues,
    wantsOutbound: false,
    effectiveMode: "live",
    nowDate: new Date(2026, 11, 13),
    randomFn: () => 0.42,
  });
  assert.equal(inOnlyRes.repairedCount, 1);
  assert.equal(mergeInboundOnly.inboundNoteChanges[0].to, expectedFixed);
  assert.equal(mergeInboundOnly.mergedNotes["14:29"], expectedFixed);
  assert.equal(mergeInboundOnly.outboundNoteChanges.length, 0);
  assert.equal(mergeInboundOnly.nextBaselineNotes["14:29"], originalSheetNote);
});
