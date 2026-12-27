import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PROACTIVE_REVIVAL_NUMERIC_TOLERANCE,
  evaluateProactiveAcceptedSituationChange_,
} from "../../services/triageSweepService.js";
import {
  checkUninvoicedNewJobs_,
  checkUninvoicedRevenue_,
  checkUnreceivedExpenses_,
} from "../../services/proactiveChecks.js";
import { mergeActionedSnapshotJson_ } from "../../services/alertState.js";
import { sanitizeTriageAlertCollectionForNonAdmin_ } from "../../utils/helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function makeConfirmedRow({
  client = "Acme Ltd",
  jobName = "Brand Sprint",
  code = "PRJ-01",
  recharged = "",
  revenue = "",
  directCosts = "",
  jobType = "Project",
  startDate = "1-Jan-25",
  endDate = "1-Feb-25",
  invAmt = "",
  invRef = "",
  expAmt = "",
  expRef = "",
} = {}) {
  const row = Array(100).fill("");
  row[0] = client;
  row[1] = jobName;
  row[2] = code;
  row[17] = recharged;
  row[32] = revenue;
  row[33] = directCosts;
  row[35] = jobType;
  row[37] = startDate;
  row[38] = endDate;
  if (invAmt !== "") row[41] = invAmt;
  if (invRef !== "") row[42] = invRef;
  if (expAmt !== "") row[76] = expAmt;
  if (expRef !== "") row[81] = expRef;
  return row;
}

test("Cat165.1: evaluateProactiveAcceptedSituationChange_ ignores IEEE-754 float drift", () => {
  const c4 = evaluateProactiveAcceptedSituationChange_(
    { directCosts: "48680.01", unreceivedAmount: "1028.78" },
    { directCosts: "48680.009999999995", unreceivedAmount: "1028.78" }
  );
  assert.equal(c4.situationChanged, false);
  assert.deepEqual(c4.changes, []);

  const repeated = evaluateProactiveAcceptedSituationChange_(
    { directCosts: "2545.45", unreceivedAmount: "500.00" },
    { directCosts: "2545.4545454545455", unreceivedAmount: "500.00" }
  );
  assert.equal(repeated.situationChanged, false);
  assert.deepEqual(repeated.changes, []);
});

test("Cat165.2: evaluateProactiveAcceptedSituationChange_ ignores sub-£1.00 rounding shifts and exact £1.00 boundary", () => {
  assert.equal(PROACTIVE_REVIVAL_NUMERIC_TOLERANCE, 1.00);

  const benCoaching = evaluateProactiveAcceptedSituationChange_(
    { revenue: "5833.34", uninvoicedAmount: "2916.67", totalInvoiced: "2916.67" },
    { revenue: "5833", uninvoicedAmount: "2916.33", totalInvoiced: "2916.67" }
  );
  assert.equal(benCoaching.situationChanged, false);
  assert.deepEqual(benCoaching.changes, []);

  const exactBoundary = evaluateProactiveAcceptedSituationChange_(
    { revenue: "1001.00" },
    { revenue: "1000.00" }
  );
  assert.equal(exactBoundary.situationChanged, false);

  const overBoundary = evaluateProactiveAcceptedSituationChange_(
    { revenue: "1001.01" },
    { revenue: "1000.00" }
  );
  assert.equal(overBoundary.situationChanged, true);
  assert.equal(overBoundary.changes.length, 1);
  assert.match(overBoundary.changes[0], /revenue changed from £1,000\.00 to £1,001\.01/i);
});

test("Cat165.3: evaluateProactiveAcceptedSituationChange_ flags material figure changes, date shifts, and unverified legacy rows", () => {
  const material = evaluateProactiveAcceptedSituationChange_(
    { revenue: "6500.00", unreceivedAmount: "1500.00" },
    { revenue: "5833.00", unreceivedAmount: "1028.78" }
  );
  assert.equal(material.situationChanged, true);
  assert.equal(material.changes.length, 2);
  assert.match(material.changes[0], /revenue changed from £5,833\.00 to £6,500\.00/);
  assert.match(material.changes[1], /unreceived amount changed from £1,028\.78 to £1,500\.00/);

  const dateShift = evaluateProactiveAcceptedSituationChange_(
    { expectedByDate: "15-Feb-26", revenue: "2000.00" },
    { expectedByDate: "01-Feb-26", revenue: "2000.00" }
  );
  assert.equal(dateShift.situationChanged, true);
  assert.match(dateShift.changes[0], /expected invoice date changed from 01-Feb-26 to 15-Feb-26/);

  const legacyEmpty = evaluateProactiveAcceptedSituationChange_(
    { revenue: "2000.00" },
    {},
    { isLegacyMatch: true }
  );
  assert.equal(legacyEmpty.situationChanged, true);
  assert.match(legacyEmpty.changes[0], /did not record saved figures/i);

  const metadataFormatted = evaluateProactiveAcceptedSituationChange_(
    { directCosts: "48680.01", metadata: {} },
    { metadata: { directCosts: "£48,680.01" } }
  );
  assert.equal(metadataFormatted.situationChanged, false);
});

test("Cat165.4: proactive checks emit 2-dp numeric strings for revenue, fees, recharged, and directCosts", async () => {
  const header = Array(100).fill("");
  const startPast = "1-Jan-25";
  const endPast = "1-Feb-25";

  // 1) checkUnreceivedExpenses_
  const expRow = makeConfirmedRow({
    client: "Channel 4",
    jobName: "Exec Facilitation",
    revenue: "10000",
    directCosts: "2545.4545454545455",
    startDate: startPast,
    endDate: endPast,
    expAmt: "500",
    expRef: "BILL-1",
  });
  const unrecAlerts = await checkUnreceivedExpenses_("BTB", "sheet-1", { confirmedData: [header, expRow] });
  assert.equal(unrecAlerts.length, 1);
  assert.equal(unrecAlerts[0].directCosts, "2545.45");
  assert.equal(unrecAlerts[0].metadata.directCosts, "2545.45");

  // 2) checkUninvoicedRevenue_
  const revRow = makeConfirmedRow({
    client: "Transform UK",
    jobName: "Ben 121 Coaching",
    revenue: "5833.335",
    recharged: "100",
    startDate: startPast,
    endDate: endPast,
    invAmt: "2916.67",
    invRef: "INV-0100",
  });
  const uninvAlerts = await checkUninvoicedRevenue_("BTB", "sheet-1", { confirmedData: [header, revRow] });
  assert.equal(uninvAlerts.length, 1);
  assert.equal(uninvAlerts[0].revenue, "5933.34");
  assert.equal(uninvAlerts[0].feeRevenue, "5833.34");
  assert.equal(uninvAlerts[0].rechargedExpenses, "100.00");
  assert.equal(uninvAlerts[0].billableBudget, "5933.34");
  assert.equal(uninvAlerts[0].metadata.revenue, "5933.34");
  assert.equal(uninvAlerts[0].metadata.feeRevenue, "5833.34");
  assert.equal(uninvAlerts[0].metadata.rechargedExpenses, "100.00");
  assert.equal(uninvAlerts[0].metadata.billableBudget, "5933.34");

  // 3) checkUninvoicedNewJobs_
  const futureEnd = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtFuture = `${futureEnd.getDate()}-${months[futureEnd.getMonth()]}-${String(futureEnd.getFullYear()).slice(-2)}`;
  const newJobRow = makeConfirmedRow({
    client: "New Co",
    jobName: "Active Launch",
    revenue: "3000",
    recharged: "250.5",
    startDate: startPast,
    endDate: fmtFuture,
  });
  const newJobAlerts = await checkUninvoicedNewJobs_("BTB", "sheet-1", { confirmedData: [header, newJobRow] });
  assert.equal(newJobAlerts.length, 1);
  assert.equal(newJobAlerts[0].revenue, "3250.50");
  assert.equal(newJobAlerts[0].feeRevenue, "3000.00");
  assert.equal(newJobAlerts[0].rechargedExpenses, "250.50");
  assert.equal(newJobAlerts[0].billableBudget, "3250.50");
  assert.equal(newJobAlerts[0].metadata.revenue, "3250.50");
  assert.equal(newJobAlerts[0].metadata.feeRevenue, "3000.00");
  assert.equal(newJobAlerts[0].metadata.rechargedExpenses, "250.50");
  assert.equal(newJobAlerts[0].metadata.billableBudget, "3250.50");
});

test("Cat165.5: mergeActionedSnapshotJson_ clears stale previousAckInfo without mutating input", () => {
  const input = {
    alertKey: "k1",
    previousAckInfo: { acknowledgedAt: "2026-12-09T09:00:00.000Z", changeReason: "Revenue changed" },
    metadata: {
      jobName: "Ben 121 Coaching",
      previousAckInfo: { acknowledgedAt: "2026-12-09T09:00:00.000Z", changeReason: "Revenue changed" },
    },
  };
  const out = JSON.parse(mergeActionedSnapshotJson_(input, {}, { email: "ops@example.com", name: "Ops" }, { actionKind: "acknowledged", actionTaken: "Acknowledged" }));
  assert.equal("previousAckInfo" in out, false);
  assert.equal("previousAckInfo" in out.metadata, false);
  assert.equal(out.metadata.jobName, "Ben 121 Coaching");
  assert.equal(Boolean(input.previousAckInfo), true);
  assert.equal(Boolean(input.metadata.previousAckInfo), true);
});

test("Cat165.6: sanitizeTriageAlertCollectionForNonAdmin_ clones and sanitizes previousAckInfo", () => {
  const original = [
    {
      alertType: "uninvoiced_revenue",
      detail: "Confirmed tab row 12 changed",
      previousAckInfo: {
        acknowledgedAt: "2026-12-09T09:00:00.000Z",
        acknowledgedBy: "Alex",
        changeReason: "Client sheet cell updated",
      },
      metadata: {
        previousAckInfo: {
          acknowledgedAt: "2026-12-09T09:00:00.000Z",
          changeReason: "Master sheet total changed",
        },
      },
    },
  ];
  const sanitized = sanitizeTriageAlertCollectionForNonAdmin_(original);
  assert.notEqual(sanitized[0].previousAckInfo, original[0].previousAckInfo);
  assert.notEqual(sanitized[0].metadata.previousAckInfo, original[0].metadata.previousAckInfo);
  assert.equal(/sheet/i.test(sanitized[0].previousAckInfo.changeReason), false);
  assert.equal(/sheet/i.test(sanitized[0].metadata.previousAckInfo.changeReason), false);
  assert.match(sanitized[0].previousAckInfo.changeReason, /Pulse/);
  assert.match(sanitized[0].metadata.previousAckInfo.changeReason, /Pulse/);
  assert.match(original[0].previousAckInfo.changeReason, /sheet/i);
});

test("Cat165.7: static contracts verify rollback UX, unmarkProactiveAlertDismissed, Case 4 preservation, and banners", () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, "hooks/useTriageEngine.js"), "utf8");
  assert.match(hookSrc, /const unmarkProactiveAlertDismissed = useCallback\(/);
  assert.match(hookSrc, /unmarkProactiveAlertDismissed,/);

  const viewSrc = readModuleFamilySource(ROOT, "components/AlertSelectionView.jsx");
  assert.match(viewSrc, /unmarkProactiveAlertDismissed/);
  assert.match(viewSrc, /if \(!res\.ok \|\| !data\?\.success\)/);
  assert.match(viewSrc, /toast\.error\(displayMsg\)/);
  assert.match(viewSrc, /Previously acknowledged/);
  assert.equal(viewSrc.includes("Previously acknowledged</strong>"), true);

  // Confirm single acknowledge gates remove_alert after response verification
  const ackFnMatch = viewSrc.match(/const acknowledgeProactiveAlert =[\s\S]*?\r?\n  \};\r?\n/);
  assert.ok(ackFnMatch, "acknowledgeProactiveAlert function block should exist");
  const ackFn = ackFnMatch[0];
  const okCheckIdx = ackFn.indexOf("if (!res.ok || !data?.success)");
  const removeAlertIdx = ackFn.indexOf('action: "remove_alert"');
  assert.ok(okCheckIdx > 0 && removeAlertIdx > okCheckIdx, "remove_alert must run after acknowledge success check");
  assert.match(ackFn, /clearTimeout\(removeTimer\)/);
  assert.match(ackFn, /unmarkProactiveAlertDismissed/);

  // Confirm bulk acknowledge awaits response and rolls back on failure
  const bulkFnMatch = viewSrc.match(/const bulkAcknowledgeProactive = async[\s\S]*?\r?\n  \};\r?\n/);
  assert.ok(bulkFnMatch, "bulkAcknowledgeProactive function block should exist");
  const bulkFn = bulkFnMatch[0];
  assert.match(bulkFn, /await Promise\.all\(/);
  assert.match(bulkFn, /if \(!res\.ok \|\| !data\?\.success\)/);
  assert.match(bulkFn, /unmarkProactiveAlertDismissed/);
  assert.match(bulkFn, /toast\.error/);

  const nonAdminSrc = fs.readFileSync(path.join(ROOT, "components/NonAdminAlertListView.jsx"), "utf8");
  assert.equal((nonAdminSrc.match(/Previously acknowledged/g) || []).length, 1, "NonAdminAlertListView should render banner only on proactive cards");
  assert.equal((viewSrc.match(/Previously acknowledged/g) || []).length, 1, "AlertSelectionView should render banner only on proactive cards");

  const sweepSrc = readModuleFamilySource(ROOT, "services/triageSweepService.js");
  assert.match(sweepSrc, /if \(oldSnap\.previousAckInfo && !snapshotToSave\.previousAckInfo\)/);
  assert.match(sweepSrc, /"previousAckInfo"\]/);
});

test("Cat165.8: sub_zero_cash_dip only resurfaces on material worsening or pipeline coverage escalation", () => {
  // Minor worsening below max(£2,500, 20%) must NOT resurface
  const minorWorsen = evaluateProactiveAcceptedSituationChange_(
    { alertType: "sub_zero_cash_dip", worstBalance: -26500, dipsEvenWithPipeline: true },
    { alertType: "sub_zero_cash_dip", worstBalance: -25000, dipsEvenWithPipeline: true }
  );
  assert.equal(minorWorsen.situationChanged, false);

  // Small-deficit minor worsening below £2,500 floor must NOT resurface
  const smallFloorHold = evaluateProactiveAcceptedSituationChange_(
    { alertType: "sub_zero_cash_dip", worstBalance: -3999, dipsEvenWithPipeline: true },
    { alertType: "sub_zero_cash_dip", worstBalance: -1500, dipsEvenWithPipeline: true }
  );
  assert.equal(smallFloorHold.situationChanged, false);

  // Improvement (less negative) or pipeline now covering dip (true -> false) must NOT resurface
  const improved = evaluateProactiveAcceptedSituationChange_(
    { alertType: "sub_zero_cash_dip", worstBalance: -10000, dipsEvenWithPipeline: false },
    { alertType: "sub_zero_cash_dip", worstBalance: -25000, dipsEvenWithPipeline: true }
  );
  assert.equal(improved.situationChanged, false);

  // Material 20% worsening on large deficit MUST resurface
  const pctWorsen = evaluateProactiveAcceptedSituationChange_(
    { alertType: "sub_zero_cash_dip", worstBalance: -30000, dipsEvenWithPipeline: true },
    { alertType: "sub_zero_cash_dip", worstBalance: -25000, dipsEvenWithPipeline: true }
  );
  assert.equal(pctWorsen.situationChanged, true);
  assert.match(pctWorsen.changes[0], /worsened from -£25,000\.00 to -£30,000\.00/i);

  // Material £2,500 floor worsening on small deficit MUST resurface
  const absWorsen = evaluateProactiveAcceptedSituationChange_(
    { alertType: "sub_zero_cash_dip", worstBalance: -4000, dipsEvenWithPipeline: true },
    { alertType: "sub_zero_cash_dip", worstBalance: -1500, dipsEvenWithPipeline: true }
  );
  assert.equal(absWorsen.situationChanged, true);
  assert.match(absWorsen.changes[0], /worsened from -£1,500\.00 to -£4,000\.00/i);

  // Pipeline coverage escalation (false -> true) MUST resurface even if worstBalance is unchanged
  const pipeEsc = evaluateProactiveAcceptedSituationChange_(
    { alertType: "sub_zero_cash_dip", worstBalance: -5000, dipsEvenWithPipeline: true },
    { alertType: "sub_zero_cash_dip", worstBalance: -5000, dipsEvenWithPipeline: false }
  );
  assert.equal(pipeEsc.situationChanged, true);
  assert.match(pipeEsc.changes[0], /including weighted pipeline/i);
});
