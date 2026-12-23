import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = process.cwd();
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

const {
  formatCashPopoverMeta,
  buildDeepDiveData,
} = await import("../../services/deepDiveHelper.js");

const {
  resolveJobAddedBadgeInfo,
} = await import("../../utils/helpers.js");

test("Cat131.1: formatCashPopoverMeta orders <ref> | <status> | <date> and omits Expected on paid items", () => {
  const paid = formatCashPopoverMeta({
    name: "Website Build",
    desc: "0825",
    status: "Paid",
    payDateStr: "10-Dec-26",
    isPipeline: false,
  });
  assert.equal(paid.isPaid, true);
  assert.equal(paid.descPart, "0825");
  assert.equal(paid.statusLabel, "Paid");
  assert.equal(paid.dateLabel, "10-Dec-26");
  assert.equal(paid.tailText, "Paid | 10-Dec-26");
  assert.equal(paid.fullText, "0825 | Paid | 10-Dec-26");

  const sent = formatCashPopoverMeta({
    name: "Website Build",
    desc: "0852",
    status: "Sent",
    payDateStr: "17-Dec-26",
    isPipeline: false,
  });
  assert.equal(sent.isPaid, false);
  assert.equal(sent.descPart, "0852");
  assert.equal(sent.statusLabel, "Sent");
  assert.equal(sent.dateLabel, "Expected 17-Dec-26");
  assert.equal(sent.tailText, "Sent | Expected 17-Dec-26");
  assert.equal(sent.fullText, "0852 | Sent | Expected 17-Dec-26");

  const draft = formatCashPopoverMeta({
    name: "Retainer",
    desc: "0900",
    status: "Draft",
    payDateStr: "21-Dec-26",
    isPipeline: false,
  });
  assert.equal(draft.isPaid, false);
  assert.equal(draft.fullText, "0900 | Draft | Expected 21-Dec-26");

  const blankStatus = formatCashPopoverMeta({
    name: "Retainer",
    desc: "Invoice 1",
    status: "",
    payDateStr: "5-Dec-26",
    isPipeline: false,
  });
  assert.equal(blankStatus.isPaid, false);
  assert.equal(blankStatus.fullText, "Invoice 1 | Expected 5-Dec-26");

  const partPaidReceived = formatCashPopoverMeta({
    name: "Project X",
    desc: "0830 (part payment)",
    status: "Part-paid (received)",
    payDateStr: "10-Dec-26",
    isPipeline: false,
  });
  assert.equal(partPaidReceived.isPaid, true);
  assert.equal(partPaidReceived.fullText, "0830 (part payment) | Part-paid (received) | 10-Dec-26");

  const partPaidPaid = formatCashPopoverMeta({
    name: "Supplier",
    vendor: "Supplier",
    isDirectCost: true,
    desc: "Bill ref",
    status: "Part-paid (paid)",
    payDateStr: "10-Dec-26",
    isPipeline: false,
  });
  assert.equal(partPaidPaid.isPaid, true);
  assert.equal(partPaidPaid.descPart, "");
  assert.equal(partPaidPaid.fullText, "Part-paid (paid) | 10-Dec-26");

  const partPaidBalance = formatCashPopoverMeta({
    name: "Project X",
    desc: "0830 (balance)",
    status: "Part-paid (balance)",
    payDateStr: "24-Dec-26",
    isPipeline: false,
  });
  assert.equal(partPaidBalance.isPaid, false);
  assert.equal(partPaidBalance.fullText, "0830 (balance) | Part-paid (balance) | Expected 24-Dec-26");

  const paidPart = formatCashPopoverMeta({
    name: "Project X",
    desc: "0831 (part payment)",
    status: "Paid",
    isPartPayment: true,
    payDateStr: "10-Dec-26",
    isPipeline: false,
  });
  assert.equal(paidPart.isPaid, true);
  assert.equal(paidPart.fullText, "0831 (part payment) | Paid (part) | 10-Dec-26");

  const complete = formatCashPopoverMeta({
    name: "Contractor",
    isDirectCost: true,
    status: "Complete",
    payDateStr: "10-Dec-26",
    isPipeline: false,
  });
  assert.equal(complete.isPaid, true);
  assert.equal(complete.fullText, "Complete | 10-Dec-26");

  const receivedDirCost = formatCashPopoverMeta({
    name: "Contractor",
    isDirectCost: true,
    desc: "Bill 123",
    status: "Received",
    payDateStr: "17-Dec-26",
    isPipeline: false,
  });
  assert.equal(receivedDirCost.isPaid, false);
  assert.equal(receivedDirCost.descPart, "");
  assert.equal(receivedDirCost.fullText, "Received | Expected 17-Dec-26");

  const pipeline = formatCashPopoverMeta({
    name: "Lead Deal",
    desc: "Ignored",
    status: "",
    payDateStr: "17-Dec-26",
    isPipeline: true,
  });
  assert.equal(pipeline.isPaid, false);
  assert.equal(pipeline.fullText, "Expected 17-Dec-26");

  const sameDescAsName = formatCashPopoverMeta({
    name: "Website Build",
    desc: "Website Build",
    status: "Paid",
    payDateStr: "10-Dec-26",
    isPipeline: false,
  });
  assert.equal(sameDescAsName.descPart, "");
  assert.equal(sameDescAsName.fullText, "Paid | 10-Dec-26");

  const missingDate = formatCashPopoverMeta({
    name: "Website Build",
    desc: "0852",
    status: "Sent",
    payDateStr: "—",
    isPipeline: false,
  });
  assert.equal(missingDate.dateLabel, "");
  assert.equal(missingDate.fullText, "0852 | Sent");
});

test("Cat131.2: buildDeepDiveData for cashConfInflow and cashPipeInflow formats via formatCashPopoverMeta", () => {
  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    outgoingsMeta: { mode: "Revenue", directCostsMode: "Contractors" },
    jobs: {
      all: [
        {
          id: 1,
          jobUuid: "11111111-1111-4111-8111-111111111111",
          type: "Confirmed",
          client: "Acme Ltd",
          jobName: "Brand Refresh",
          projectRetainer: "Project",
          vat: "Yes",
          startDate: "2026-12-01",
          endDate: "2026-12-31",
          invoices: [
            {
              ref: "0825",
              desc: "0825",
              amount: 1000,
              sendDate: "2026-12-01",
              days: "9", // 10-Dec-26
              status: "Paid",
            },
            {
              ref: "0852",
              desc: "0852",
              amount: 2000,
              sendDate: "2026-12-02",
              days: "15", // 17-Dec-26
              status: "Sent",
            },
          ],
          directExpenses: [],
        },
        {
          id: 2,
          jobUuid: "22222222-2222-4222-8222-222222222222",
          type: "Pipeline",
          client: "Beta Corp",
          jobName: "Audit",
          projectRetainer: "Project",
          likelihood: "50%",
          vat: "Yes",
          startDate: "2026-12-01",
          endDate: "2026-12-31",
          invoices: [
            {
              ref: "P-1",
              amount: 4000,
              sendDate: "2026-12-03",
              days: "14", // 17-Dec-26
              status: "Draft",
            },
          ],
          directExpenses: [],
        },
      ],
    },
  };

  const decDate = new Date(2026, 11, 1);

  const confDd = buildDeepDiveData({
    ddType: "cashConfInflow",
    periodLabel: "Dec-26",
    monthIndex: 0,
    cellValue: "£3,600",
    yearIndex: 1,
    targetDate: decDate,
    aggregateCount: 1,
    keyData,
  });

  assert.equal(confDd.items.length, 2);
  assert.equal(formatCashPopoverMeta(confDd.items[0]).fullText, "0825 | Paid | 10-Dec-26");
  assert.equal(formatCashPopoverMeta(confDd.items[1]).fullText, "0852 | Sent | Expected 17-Dec-26");

  const pipeDd = buildDeepDiveData({
    ddType: "cashPipeInflow",
    periodLabel: "Dec-26",
    monthIndex: 0,
    cellValue: "£2,400",
    yearIndex: 1,
    targetDate: decDate,
    aggregateCount: 1,
    keyData,
  });

  assert.equal(pipeDd.items.length, 1);
  assert.equal(formatCashPopoverMeta(pipeDd.items[0]).fullText, "Expected 17-Dec-26");
});

test("Cat131.3: resolveJobAddedBadgeInfo preserves default dd-Mmm-yy and supports d-Mmm-yy formatter", () => {
  const now = new Date(2026, 11, 4, 12, 0, 0);
  const job = {
    type: "Confirmed",
    dateConfirmed: "2026-12-04",
    addedAt: new Date(2026, 11, 3, 9, 0, 0).toISOString(),
    addedSource: "promoted",
  };

  const defaultBadge = resolveJobAddedBadgeInfo(job, { now });
  assert.equal(defaultBadge.tooltip, "Confirmed on 04-Dec-26 · Promoted from pipeline");

  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dMmmYy = (val) => {
    const m = String(val || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return "—";
    return `${parseInt(m[3], 10)}-${monthNames[parseInt(m[2], 10) - 1]}-${m[1].slice(-2)}`;
  };
  const portalBadge = resolveJobAddedBadgeInfo(job, { now, formatDate: dMmmYy });
  assert.equal(portalBadge.tooltip, "Confirmed on 4-Dec-26 · Promoted from pipeline");
});

test("Cat131.4: DeepDivePopover and PortalJobsView source wiring", () => {
  const popoverSrc = readRel("components/portal/DeepDivePopover.jsx");
  assert.match(popoverSrc, /formatCashPopoverMeta/);
  assert.doesNotMatch(popoverSrc, /Expected:\s*\{item\.payDateStr\}/);

  const jobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.match(jobsSrc, /const formatDateDMmmYy\s*=/);
  assert.doesNotMatch(jobsSrc, /formatDateDdMmmYy/);
  assert.match(jobsSrc, /const day = d\.getDate\(\);/);
  assert.match(jobsSrc, /formatDate:\s*\(v\)\s*=>\s*\(isNoEndDateSentinel\(v\)\s*\?\s*"—"\s*:\s*formatDateDMmmYy\(v\)\)/);
});
