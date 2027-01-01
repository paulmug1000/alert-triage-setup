import test from "node:test";
import assert from "node:assert/strict";

import { normalizeDateToYmd_ } from "../../services/nativeConnectorUtils.js";
import { valuesAreDifferent_ } from "../../services/nativeCrmAutomatorService.js";
import { findPreviousIgnoreReason } from "../../services/alertMemory.js";
import {
  formatCrmAlertDisplayTitle,
  computeInlineStringDiffSegments,
  shouldSkipInlineDiff,
} from "../../components/triage/triageFieldDiffUtils.js";

test("Cat279.1: normalizeDateToYmd_ and valuesAreDifferent_ reject arbitrary year-suffix text while preserving real dates", () => {
  assert.equal(normalizeDateToYmd_("GC: Support & Maintenance 2027"), "");
  assert.equal(normalizeDateToYmd_("GC : Support & Maintenance 2027"), "");
  assert.equal(normalizeDateToYmd_("Old Retainer 2027"), "");
  assert.equal(normalizeDateToYmd_("2027 Retainer Plan"), "");
  assert.equal(normalizeDateToYmd_("12 Support 2027"), "");

  assert.equal(valuesAreDifferent_("GC: Support & Maintenance 2027", "GC : Support & Maintenance 2027"), true);
  assert.equal(
    valuesAreDifferent_("GC: Support & Maintenance 2027", "GC : Support & Maintenance 2027", "Europe/London", {
      textOnly: true,
    }),
    true
  );
  assert.equal(valuesAreDifferent_("Old Retainer 2027", "New Retainer 2027"), true);
  assert.equal(valuesAreDifferent_("2027 Retainer Plan", "2027 Support Plan"), true);

  // Genuine dates still normalize to yyyy-MM-dd and compare equal across formats
  assert.equal(normalizeDateToYmd_("2027-01-01"), "2027-01-01");
  assert.equal(normalizeDateToYmd_("1-Jan-27"), "2027-01-01");
  assert.equal(normalizeDateToYmd_("01/01/2027"), "2027-01-01");
  assert.equal(normalizeDateToYmd_("Jan 1, 2027"), "2027-01-01");
  assert.equal(normalizeDateToYmd_("Fri, 01 Jan 2027 00:00:00 GMT"), "2027-01-01");
  assert.equal(normalizeDateToYmd_(46388), "2027-01-01");

  assert.equal(valuesAreDifferent_("1-Jan-27", "2027-01-01"), false);
  assert.equal(valuesAreDifferent_("1-Jan-27", "2027-01-01", "Europe/London", { textOnly: true }), true);

  assert.equal(valuesAreDifferent_("12 Marketing 2027 Plan A", "12 Market 2027 Plan B"), true);
  assert.equal(normalizeDateToYmd_("04/25/2026"), "2026-04-25");
  assert.equal(normalizeDateToYmd_("15.04.2026"), "2026-04-15");
  assert.equal(valuesAreDifferent_(25000, 25000.75), true);
  assert.equal(valuesAreDifferent_(45000, "45000"), false);
});

test("Cat279.2: findPreviousIgnoreReason blocks sibling ignored-row theft and uses (Pulse) wording", async () => {
  const row171LegacyIgnored = {
    rowIndex: 1,
    fingerprintHash: "fp-legacy-sep",
    alertType: "crmConfAppDiscr",
    clientName: "Rascal Ventures",
    status: "ignored",
    ignoreReason: "Correct in confirmed",
    lastSeen: "2026-10-15T10:00:00.000Z",
    dataSnapshot: JSON.stringify({
      type: "crm",
      flagType: "crmConfAppDiscr",
      clientName: "Rascal Ventures",
      crmJobName: "GC : S&M : Sep",
      crmEndClient: "Gong cha Ltd",
      crmFields: { startDate: { crm: "1-Sep-26", dashboard: "1-Sep-26" } },
      data: {
        sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "1-Sep-26", "30-Sep-26", "1"],
        crmData: ["RSC-296", "Gong cha Ltd", "GC : S&M : Sep", "2500", "0", "1-Sep-26", "30-Sep-26", "1"],
      },
    }),
  };

  const row171CurrentIgnored = {
    rowIndex: 2,
    fingerprintHash: "fp-current-sep",
    alertType: "crmConfAppDiscr",
    clientName: "Rascal Ventures",
    status: "ignored",
    ignoreReason: "Correct in confirmed",
    lastSeen: "2026-12-30T10:00:00.000Z",
    dataSnapshot: JSON.stringify({
      type: "crm",
      flagType: "crmConfAppDiscr",
      clientName: "Rascal Ventures",
      entityMeta: { jobId: "b7687ea9-4aa4-4d54-bc31-a6d0094f2b4f" },
      crmJobName: "GC : S&M : Sep",
      crmEndClient: "Gong cha Ltd",
      crmFields: { startDate: { crm: "1-Sep-26", dashboard: "1-Sep-26" } },
      data: {
        sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "1-Sep-26", "30-Sep-26", "1"],
        crmData: ["RSC-296", "Gong cha Ltd", "GC : S&M : Sep", "2500", "0", "1-Sep-26", "30-Sep-26", "1"],
      },
    }),
  };

  const row172Alert = {
    type: "crm",
    flagType: "crmConfAppDiscr",
    clientName: "Rascal Ventures",
    subjectKey: "job_crm:conf:f9774377-a6e8-4610-97bf-d435ffe4de84",
    fingerprintHash: "fp-current-oct",
    data: {
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "1-Oct-26", "31-Oct-26", "1"],
      crmData: ["RSC-296", "Gong cha Ltd", "GC : S&M : Sep", "2500", "0", "1-Oct-26", "31-Oct-26", "1"],
    },
  };

  // Sibling Row 172 (1-Oct-26) must NOT steal Row 171's (1-Sep-26) ignore history
  const stolen = await findPreviousIgnoreReason([row171LegacyIgnored, row171CurrentIgnored], row172Alert);
  assert.equal(stolen, null);

  // Genuine single-job Pulse start-date edit against a lone legacy snapshot still matches and uses (Pulse)
  const singleJobUpdated = {
    type: "crm",
    flagType: "crmConfAppDiscr",
    clientName: "Rascal Ventures",
    fingerprintHash: "fp-single-moved",
    data: {
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "0", "15-Sep-26", "30-Sep-26", "1"],
      crmData: ["RSC-296", "Gong cha Ltd", "GC : S&M : Sep", "2500", "0", "1-Sep-26", "30-Sep-26", "1"],
    },
  };
  const legitimate = await findPreviousIgnoreReason([row171LegacyIgnored], singleJobUpdated);
  assert.equal(legitimate?.ignoreReason, "Correct in confirmed");
  assert.equal(
    legitimate?.changeReason,
    'Start date (Pulse) changed from "1-Sep-26" to "15-Sep-26"'
  );
  assert.doesNotMatch(legitimate?.changeReason || "", /\(dashboard\)/i);
});

test("Cat279.3: formatCrmAlertDisplayTitle and computeInlineStringDiffSegments handle blank client and whitespace diffs", () => {
  assert.equal(formatCrmAlertDisplayTitle("", "GC : Support & Maintenance 2027"), "GC : Support & Maintenance 2027");
  assert.equal(formatCrmAlertDisplayTitle("   ", "GC : Support & Maintenance 2027"), "GC : Support & Maintenance 2027");
  assert.equal(formatCrmAlertDisplayTitle("Gong cha Ltd", "GC : S&M : Sep"), "Gong cha Ltd - GC : S&M : Sep");
  assert.equal(formatCrmAlertDisplayTitle("Gong cha Ltd", ""), "Gong cha Ltd");
  assert.equal(formatCrmAlertDisplayTitle("", ""), "(Untitled job)");

  const seg = computeInlineStringDiffSegments(
    "GC : Support & Maintenance 2027",
    "GC: Support & Maintenance 2027"
  );
  assert.deepEqual(seg, {
    prefix: "GC",
    aMid: " ",
    bMid: "",
    suffix: ": Support & Maintenance 2027",
    hasDiff: true,
  });

  const same = computeInlineStringDiffSegments("Identical", "Identical");
  assert.equal(same.hasDiff, false);
  assert.equal(shouldSkipInlineDiff("(blank)"), true);
  assert.equal(shouldSkipInlineDiff("—"), true);
  assert.equal(shouldSkipInlineDiff('Unmapped CRM value ("Foo")'), true);
  assert.equal(shouldSkipInlineDiff("GC : Support & Maintenance 2027"), false);
});
