import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const {
  DEFAULT_BTB_CONVERSATIONS_CELL,
  buildBdFeesRowFormulas,
  buildPotentialInvoiceDefaultLine,
  buildPotentialInvoicesEmailText,
  buildSafeNegatedSumFormula,
  buildSafePositiveSumFormula,
  buildWinFeesEmailText,
  findDashNosMonthColumn,
  formatBdFeesInvoiceDate,
  formatBdFeesMonthHeader,
  formatNumberTabAsOfText,
  formatUkOrdinalDate,
  parseBtbConversationsCell,
  resolvePartnerKeyFromName,
  ymdToExcelSerial,
} = await import("../../utils/btbTasksHelpers.js");

const { isCellInEditableBridgePosition } = await import("../../services/clientSheetBridgeService.js");
const { extractBeyondTheBlueprintConversationsFromGrid } = await import("../../services/masterSyncEngine.js");
const { parseBdFeesSheetGrid } = await import("../../services/btbTasksService.js");

test("parseBtbConversationsCell validates coordinates and blocks formula injection", () => {
  const def = parseBtbConversationsCell("");
  assert.equal(def.ok, true);
  assert.equal(def.fullRef, DEFAULT_BTB_CONVERSATIONS_CELL);
  assert.equal(def.tabName, "Delivered");
  assert.equal(def.row0, 80);
  assert.equal(def.col0, 3);

  const custom = parseBtbConversationsCell("Delivered!E85");
  assert.equal(custom.ok, true);
  assert.equal(custom.fullRef, "Delivered!E85");
  assert.equal(custom.row0, 84);
  assert.equal(custom.col0, 4);

  const bare = parseBtbConversationsCell("B81");
  assert.equal(bare.ok, true);
  assert.equal(bare.fullRef, "Delivered!B81");
  assert.equal(bare.row0, 80);
  assert.equal(bare.col0, 1);

  assert.equal(parseBtbConversationsCell("=CMD|calc!A1").ok, false);
  assert.equal(parseBtbConversationsCell("Delivered!A1:B2").ok, false);
  assert.equal(parseBtbConversationsCell("Delivered!ZZZ9999").ok, false);
});

test("BtB date helpers, ordinal text, and DashNos month lookup match sheet conventions", () => {
  assert.equal(ymdToExcelSerial("2026-11-01"), 46327);
  assert.equal(formatUkOrdinalDate("2026-11-30"), "30th November 2026");
  assert.equal(formatUkOrdinalDate("2026-12-31"), "31st December 2026");
  assert.equal(formatUkOrdinalDate("2026-08-02"), "2nd August 2026");
  assert.equal(formatUkOrdinalDate("2026-08-03"), "3rd August 2026");
  assert.equal(formatUkOrdinalDate("2026-08-11"), "11th August 2026");
  assert.equal(formatNumberTabAsOfText("2026-11"), "As of 30th November 2026");
  assert.equal(formatBdFeesMonthHeader("2026-11"), "Nov-26");
  assert.equal(formatBdFeesInvoiceDate("2026-11-21"), "21 Nov 2026");

  const row14 = ["", 45901, 45931, 45962, "Dec 2025", "Jan 2026", "Nov 2026"];
  const novCol = findDashNosMonthColumn(row14, "2025-11");
  assert.deepEqual(novCol, { col0: 3, colLetter: "D" });
  const nov26Col = findDashNosMonthColumn(row14, "2026-11");
  assert.deepEqual(nov26Col, { col0: 6, colLetter: "G" });
});

test("safe balance sheet & DashNos formula builders preserve exact format", () => {
  assert.equal(buildSafePositiveSumFormula([]), 0);
  assert.equal(buildSafePositiveSumFormula([4298.96]), 4298.96);
  assert.equal(buildSafePositiveSumFormula([57477.39, 1498.69, 11094.09]), "=57477.39+1498.69+11094.09");
  assert.equal(buildSafeNegatedSumFormula([13075.45, 13580.33, 8176]), "=-13075.45-13580.33-8176");
  assert.equal(buildSafeNegatedSumFormula([10000, -500]), "=-10000+500");
});

test("BD fees row formulas & partner resolution handle single and split commissions", () => {
  assert.equal(resolvePartnerKeyFromName("FutureSmart Media Ltd"), "patrick");
  assert.equal(resolvePartnerKeyFromName("Tune In Limited"), "gareth");
  assert.equal(resolvePartnerKeyFromName("Growth Perspective"), "will");
  assert.equal(resolvePartnerKeyFromName("Charli Kumar"), "charli");

  const single = buildBdFeesRowFormulas(198, { ratePct: 10, partnerKeys: ["gareth"] });
  assert.equal(single.colJ, "Gareth");
  assert.equal(single.colKFormula, "=F198*0.1");
  assert.equal(single.partnerFormulas.M, "=K198");
  assert.equal(single.partnerFormulas.L, "");

  const split3 = buildBdFeesRowFormulas(202, { ratePct: 10, partnerKeys: ["gareth", "patrick", "will"] });
  assert.equal(split3.colKFormula, "=F202*0.1");
  assert.equal(split3.partnerFormulas.L, "=$K202/3");
  assert.equal(split3.partnerFormulas.M, "=$K202/3");
  assert.equal(split3.partnerFormulas.N, "=$K202/3");
});

test("win fees email & potential invoices email match expected copy format", () => {
  const winEmail = buildWinFeesEmailText({
    monthYm: "2026-11",
    deadlineText: "by COB on Thursday (10th)",
    rows: [
      {
        displayClientName: "Channel 4",
        displayJobName: "Commercial Transformation planning",
        netFeeExclRecharged: 64000,
        ratePct: 10,
        partnerKeys: ["patrick", "charli"],
      },
      {
        displayClientName: "Transform UK",
        displayJobName: "Support with GTM prioritisation",
        netFeeExclRecharged: 12493.75,
        ratePct: 10,
        partnerKeys: ["patrick", "gareth", "will"],
      },
    ],
  });

  assert.ok(winEmail.includes("based on the invoices that we sent to clients during November:"));
  assert.ok(winEmail.includes("Patrick\n£3,200 - Channel 4 - Commercial Transformation planning\n£416.46 - Transform UK - Support with GTM prioritisation"));
  assert.ok(winEmail.includes("Please send me your invoices to cover these win fees by COB on Thursday (10th)."));

  const draftLine = buildPotentialInvoiceDefaultLine({
    customerName: "Transform UK",
    jobName: "Key relationship coaching Jane/Ben",
    amount: 583,
    jobRevenue: 583,
    draftInvoiceNumber: "INV-0100",
  });
  assert.equal(draftLine, "Transform UK - Key relationship coaching Jane/Ben - full £583 revenue (invoice 0100 still a draft in Xero)");

  const potEmail = buildPotentialInvoicesEmailText({
    items: [{ lineText: draftLine, included: true }],
  });
  assert.ok(potEmail.startsWith("Hi both\n\nHere's the list of invoices we could potentially send at the end of the month:\n\n- Transform UK"));
});

test("Bridge Delivered cell check honors dynamic deliveredTargetCoord and CRM conversation extractor lists items", () => {
  assert.equal(isCellInEditableBridgePosition("Delivered", 80, 3), true);
  assert.equal(isCellInEditableBridgePosition("Delivered", 80, 1, { deliveredTargetCoord: { row0: 80, col0: 1 } }), true);
  assert.equal(isCellInEditableBridgePosition("Delivered", 80, 3, { deliveredTargetCoord: { row0: 80, col0: 1 } }), false);
  assert.equal(isCellInEditableBridgePosition("Delivered", 80, 3, { deliveredTargetCoord: null }), false);

  const mockGrid = [
    ["", "Client", "Opportunity", "Value"],
    ["", "In Active Dialogue", "", ""],
    ["", "Acme Corp", "Leadership coaching", "15000"],
    ["", "Proposal Sent", "", ""],
    ["", "Beta Ltd", "Strategy project", "25000"],
    ["", "Won", "", ""],
    ["", "Gamma Inc", "Already won", "50000"],
  ];
  const extracted = extractBeyondTheBlueprintConversationsFromGrid(mockGrid);
  assert.equal(extracted.count, 2);
  assert.equal(extracted.items[0].client, "Acme Corp");
  assert.equal(extracted.items[1].client, "Beta Ltd");
});

test("NavShell, triage, and /api/pma/btb-tasks enforce admin-only Tools navigation and origin guards", () => {
  const navSrc = fs.readFileSync(path.join(ROOT, "components/NavShell.jsx"), "utf8");
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/btb-tasks.js"), "utf8");

  assert.equal(navSrc.includes('label: "Tools"'), true);
  assert.equal(navSrc.includes('label: "Cross-check"'), true);
  assert.equal(navSrc.includes('label: "Client-specific tasks"'), true);
  assert.equal(apiSrc.includes("resolveLiveSessionUser(req, res)"), true);
  assert.equal(apiSrc.includes("isReadOnlySession(sessionUser)"), true);
  assert.equal(apiSrc.includes("assertTrustedOrigin(req, res)"), true);

  const svcSrc = fs.readFileSync(path.join(ROOT, "services/btbTasksService.js"), "utf8");
  assert.equal(/pulseJobsRes\?\.data/.test(svcSrc) && /jobsRes\?\.data/.test(svcSrc), true);
});

test("parseBdFeesSheetGrid parses month blocks, invoice rows, partner fees, and totals", () => {
  const fmt = [
    [], [], [], [], [], [],
    ["Nov-26"],
    ["", "", "", "", "", "", "", "", "", "", "Total proposal success fee", "Owed to Patrick", "Owed to Gareth", "Owed to Will", "Owed to Charli", "Owed to other", "", "Patrick paid?", "Gareth paid?", "Will paid?", "Charli paid?", "Other paid?"],
    ["21 Nov 2026", "Receivable Invoice", "Transform UK - GTM", "GTM", "0", "12,493.75", "81,243.75", "14,992.50", "2,498.75", "Gareth + Patrick + Will", "£1,249.38", "£416.46", "£416.46", "£416.46", "", "", "", "No (bill created)", "No (bill created)", "No (bill created)", "", ""],
    ["", "", "", "", "", "", "", "", "", "", "£1,249.38", "£416.46", "£416.46", "£416.46", "£0.00", "£0.00"],
  ];
  const parsed = parseBdFeesSheetGrid(fmt, fmt);
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].monthYm, "2026-11");
  assert.equal(parsed.blocks[0].rows.length, 1);
  assert.equal(parsed.blocks[0].rows[0].amountExclVat, 12493.75);
  assert.equal(parsed.blocks[0].rows[0].amountInclVat, 14992.5);
  assert.equal(parsed.blocks[0].rows[0].feesByPartner.patrick, 416.46);
  assert.equal(parsed.blocks[0].rows[0].paidStatusByPartner.patrick, "No (bill created)");
  assert.equal(parsed.blocks[0].totals.totalWinFee, 1249.38);
});
