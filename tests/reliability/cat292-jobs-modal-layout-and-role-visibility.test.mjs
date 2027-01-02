import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveLeadSourceRelevant_,
  sanitizeCrmOverridesForPortalClient_,
} from "../../services/portalJobsMetaHelpers.js";
import { canUserOverrideCrm } from "../../utils/crmSyncPermissions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

function readRel(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
}

test("Cat292.1: PortalJobEditModal layout places Invoicing frequency under Type, Date confirmed/added (+ Ignore) & Project code on Row 2, Recharged in Row 3, Lead source on Row 4", () => {
  const modalSrc = readRel("components/portal/PortalJobEditModal.jsx");
  const dcSrc = readRel("components/portal/jobs/PortalJobDirectCostsSection.jsx");
  const stripSrc = readRel("components/portal/jobs/JobBookingsAdjustmentStrip.jsx");
  const itemsSrc = readRel("components/portal/PortalJobModalItemsSection.jsx");
  const invNewSrc = readRel("components/InvoicesNewJobModal.jsx");

  // Row 2 layout
  const row2Start = modalSrc.indexOf("modal-form-row-2");
  const row3Start = modalSrc.indexOf("<PortalJobDirectCostsSection");
  assert.ok(row2Start > 0 && row3Start > row2Start, "Row 2 must precede Row 3");
  assert.ok(modalSrc.includes('repeat(5, minmax(0, 1fr))'), "Row 2 uses equal-width 5 columns on Pipeline");
  assert.ok(modalSrc.includes('repeat(4, minmax(0, 1fr))'), "Row 2 uses equal-width 4 columns on Confirmed");
  const row2Block = modalSrc.slice(row2Start, row3Start);
  assert.ok(row2Block.includes("Type *"), "Row 2 contains Type");
  assert.ok(row2Block.includes("Invoicing frequency"), "Invoicing frequency sits below Type in Row 2");
  assert.ok(row2Block.includes("Status *"), "Row 2 contains Status");
  assert.ok(row2Block.includes("% likelihood"), "Row 2 contains % likelihood for Pipeline");
  assert.ok(row2Block.includes("Date confirmed") && row2Block.includes("Date added"), "Row 2 contains Date confirmed/added");
  assert.ok(row2Block.includes("JobExcludeBookingsCheckbox") && row2Block.includes("compact"), "Ignore checkbox sits compactly above Date confirmed/added");
  assert.ok(stripSrc.includes('const label = "Ignore";'), "Ignore checkbox displays short Ignore label");
  assert.ok(stripSrc.includes("Ignore in pipeline additions:") && stripSrc.includes("Ignore in bookings:"), "Ignore checkbox keeps explainer tooltip text");
  assert.ok(stripSrc.includes("if (!hasLoaded || (items.length === 0 && !errorMsg)) return null;"), "Bookings history hides when empty");
  assert.ok(stripSrc.includes("useEffect(() => {\n    loadHistory();\n  }, [loadHistory]);"), "Bookings history fetches eagerly on mount");
  const phasingSrc = readRel("components/portal/jobs/JobPhasingScheduleSection.jsx");
  assert.ok(phasingSrc.includes("Revenue phasing") && phasingSrc.includes("Direct-cost phasing"), "Phasing tabs use Revenue phasing and cost phasing labels");
  assert.ok(!phasingSrc.includes("Delivery phasing") && !phasingSrc.includes("Delivery &"), "Old Delivery phasing heading removed");
  assert.ok(phasingSrc.includes("{showCostTab && (") && phasingSrc.includes("effectiveTab"), "Single-tab Revenue phasing selector button hidden when only revenue is shown");
  assert.ok(phasingSrc.includes("Phasing:") && phasingSrc.includes("Straight line") && phasingSrc.includes('expanded ? "Hide" : "Edit"'), "Phasing shows subtle inline Phasing: Straight line indicator + Edit button");
  assert.ok(phasingSrc.includes("const isNewJob = !jobUuid;") && phasingSrc.includes("onDraftChange"), "Phasing supports new unsaved jobs and emits draft state");
  assert.ok(phasingSrc.includes("Saved when you save this job"), "New or modified-draft jobs defer phasing save to the main job Save button");

  // Legacy Uneven revenue split checkbox completely removed; phasing embedded inside Row 3 and gated by uneven split setting
  assert.ok(!modalSrc.includes('id="enable-split"') && !modalSrc.includes('id="split-revenue-section"') && !modalSrc.includes("Uneven revenue split?"), "Legacy Uneven revenue split? checkbox and section must be removed");
  assert.ok(!modalSrc.includes("SplitMonthCard"), "Unused SplitMonthCard import removed from PortalJobEditModal");
  assert.ok(modalSrc.includes("phasingSection={phasingSectionNode}"), "Dual direct costs Row 3 renders phasing inside its box");
  assert.ok(dcSrc.includes("phasingSection = null") && dcSrc.includes("{phasingSection}"), "PortalJobDirectCostsSection renders phasingSection inside its box");
  assert.ok((modalSrc.match(/^\s*\{phasingSectionNode\}\s*$/gm) || []).length === 2, "Legacy JobCosting and Standard Row 3 boxes both render phasingSectionNode inside the box");

  const jobsViewSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(jobsViewSrc.includes("const isPhasingSectionVisible = isProject && (clientSplitEnabled || hasExistingCustomPhasing);"), "Phasing section is gated on the existing client uneven split setting");
  assert.ok(!jobsViewSrc.includes("enableSplit") && !jobsViewSrc.includes("lockedMonthsRef"), "Legacy split state removed from PortalJobsView");

  const saveJobApiSrc = readRel("pages/api/portal/save-job.js");
  assert.ok(saveJobApiSrc.includes("job.phasingSchedule.rows.length > 240"), "save-job API bounds phasingSchedule row count");
  const relSaveSrc = readRel("services/relationalPortalJobsService.js");
  assert.ok(relSaveSrc.includes("incomingPhasingSchedule") && relSaveSrc.includes("saveJobRecognitionSchedule"), "savePortalJobDirect persists incoming phasingSchedule via saveJobRecognitionSchedule");
  const schedApiSrc = readRel("pages/api/portal/job-recognition-schedule.js");
  assert.ok(!schedApiSrc.includes("skipClosedMonthLockForNewJob") && !schedApiSrc.includes("skipRecalcAndBridge"), "Internal save options must never be exposed on HTTP API");
  assert.ok(row2Block.includes("Project code"), "Row 2 contains Project code");
  assert.ok(row2Block.includes("title={freqLockedTooltip}"), "Invoicing frequency lock message is tooltip-only");
  assert.ok(modalSrc.includes("Locked because real invoices have already been recorded."), "Invoicing frequency keeps lock message in tooltip");
  // Ensure it's NOT rendered inside a visible div tag
  assert.ok(
    !/<div[^>]*>\s*Locked because real invoices have already been recorded\./.test(modalSrc),
    "Locked because real invoices message must NOT render inline as visible text"
  );

  // Order within Row 2: Type -> Invoicing frequency -> Status -> % likelihood -> Date confirmed/added -> Project code
  const idxType = row2Block.indexOf("Type *");
  const idxFreq = row2Block.indexOf("Invoicing frequency");
  const idxStatus = row2Block.indexOf("Status *");
  const idxLik = row2Block.indexOf("% likelihood");
  const idxDate = row2Block.indexOf("Date confirmed");
  const idxCode = row2Block.indexOf("Project code");
  assert.ok(idxType < idxFreq && idxFreq < idxStatus && idxStatus < idxLik && idxLik < idxDate && idxDate < idxCode, "Row 2 field order must match spec");

  // Recharged expenses moved inside Row 3 across all 3 branches
  assert.ok(dcSrc.includes("showRechargedToggle") && dcSrc.includes("Recharged expenses?"), "PortalJobDirectCostsSection renders Recharged expenses? inside Row 3");
  assert.ok(modalSrc.includes("showRechargedToggle={editingJob.type === \"Confirmed\""), "Modal passes showRechargedToggle to PortalJobDirectCostsSection");
  assert.ok(modalSrc.includes("canToggleRechargedJc"), "Legacy JobCosting Row 3 includes Recharged expenses?");
  assert.ok(modalSrc.includes("canToggleRechargedStd"), "Legacy Standard Row 3 includes Recharged expenses?");
  assert.ok(!modalSrc.includes("Recharged expenses toggle (Confirmed jobs only)"), "Standalone Recharged expenses row must be removed");

  // Row 4 includes conditional Product line and conditional Lead source; old Row 5 removed
  assert.ok(!modalSrc.includes("modal-form-row-5"), "Old Row 5 must be removed");
  assert.ok(modalSrc.includes("showProductLineField"), "Row 4 computes conditional Product line visibility");
  assert.ok(modalSrc.includes("showLeadSourceField = Boolean(isLeadSourceRelevant || String(editingJob.leadSource || \"\").trim())"), "Row 4 computes conditional Lead source visibility");
  assert.ok(stripSrc.includes("compact = false"), "JobExcludeBookingsCheckbox supports compact header placement");

  // Admin spreadsheet diagnostics removed; >3 pipeline items banner preserved
  assert.ok(!modalSrc.includes("AdminDeleteJobDiagnostics"), "AdminDeleteJobDiagnostics must be removed from PortalJobEditModal");
  assert.ok(!dcSrc.includes("Col K") && !dcSrc.includes("Col Q"), "Col K / Col Q badges must be removed");
  assert.ok(!/\(col [A-Z]{1,2}\)|col AG|col AH|col R & invoice|written into slot 1/.test(invNewSrc), "InvoicesNewJobModal must have zero column/slot diagnostic labels");
  assert.ok(itemsSrc.includes("Paired Google Sheets only display the first 3 invoices per pipeline row."), "Keep >3 pipeline invoices warning banner");
  assert.ok(itemsSrc.includes("Paired Google Sheets only display the first 3 direct costs per pipeline row."), "Keep >3 pipeline direct costs warning banner");
});

test("Cat292.2: Lead source relevance helper and portal CRM override sanitizer", () => {
  // Only standard lead sources -> NOT relevant
  assert.equal(
    resolveLeadSourceRelevant_({
      tki: {
        standard_lead_sources: ["Direct", "Referral"],
        lead_sources: ["Direct", "Referral"],
        portal_feature_flags: { showLeadSourceAnalysis: "No" },
      },
      crmTool: "None",
    }),
    false
  );

  // showLeadSourceAnalysis = Yes -> relevant
  assert.equal(
    resolveLeadSourceRelevant_({
      tki: { standard_lead_sources: ["Direct"], lead_sources: ["Direct"] },
      crmTool: "None",
      portalFeatureFlags: { showLeadSourceAnalysis: "Yes" },
    }),
    true
  );

  // Client-specific lead source -> relevant
  assert.equal(
    resolveLeadSourceRelevant_({
      tki: {
        standard_lead_sources: ["Direct"],
        lead_sources: ["Direct", "Trade show"],
        portal_feature_flags: { showLeadSourceAnalysis: "No" },
      },
      crmTool: "None",
    }),
    true
  );

  // CRM lead source mapping -> relevant
  assert.equal(
    resolveLeadSourceRelevant_({
      tki: {
        standard_lead_sources: ["Direct"],
        lead_sources: ["Direct"],
        crm_field_mappings: { leadSource: { crmField: "hs_analytics_source", formatRule: "from crm" } },
      },
      crmTool: "HubSpot",
    }),
    true
  );

  // Portal override sanitizer strips staff emails & supersededEvents while keeping modal metadata
  const sanitized = sanitizeCrmOverridesForPortalClient_({
    "HS-101": {
      projectCode: "HS-101",
      hasActiveOverride: true,
      stale: false,
      fieldOverrides: {
        revenue: {
          fieldLabel: "Revenue",
          forcedValue: "1000",
          crmBaselineValue: "900",
          forcedBy: "admin@thrive.co.uk",
          note: "Updated Master sheet note",
          daysRemaining: 10,
          isStale: false,
        },
      },
      stageOverride: {
        forcedStage: "confirmed",
        forcedBy: "admin@thrive.co.uk",
        overriddenBy: "admin@thrive.co.uk",
        note: "Client signed off",
        daysRemaining: 12,
        isStale: false,
      },
      conflictState: { kind: "crm_marked_lost", message: "Lost in CRM" },
      supersededEvents: [{ id: "evt1" }],
      note: "Top note",
    },
  });
  assert.equal(sanitized["HS-101"].fieldOverrides.revenue.forcedBy, undefined);
  assert.equal(sanitized["HS-101"].stageOverride.forcedBy, undefined);
  assert.equal(sanitized["HS-101"].stageOverride.overriddenBy, undefined);
  assert.equal(sanitized["HS-101"].supersededEvents, undefined);
  assert.equal(sanitized["HS-101"].fieldOverrides.revenue.fieldLabel, "Revenue");
  assert.equal(sanitized["HS-101"].stageOverride.forcedStage, "confirmed");
  assert.equal(sanitized["HS-101"].conflictState.kind, "crm_marked_lost");
});

test("Cat292.3: Role permissions, Client Manager external sheet refs, and hardened portal routes", () => {
  assert.equal(canUserOverrideCrm({ role: "ClientUser" }), true);
  assert.equal(canUserOverrideCrm({ role: "Standard" }), true);
  assert.equal(canUserOverrideCrm({ role: "ClientUser", isReadOnly: true }), false);
  assert.equal(canUserOverrideCrm(null), false);

  const extSrc = readRel("components/jobs/JobsRoleExtensions.jsx");
  assert.ok(extSrc.includes('fetch("/api/portal/resolve-crm-override"'), "CrmModalOverrideBanner calls portal resolve-crm-override route");
  assert.ok(extSrc.includes('fetch("/api/portal/mark-pipeline-already-confirmed"'), "MarkPipelineAlreadyConfirmedButton calls portal mark-pipeline-already-confirmed route");
  assert.ok(extSrc.includes("canManageAdvanced && link.sheetName && link.cellRef"), "ExternalSheetFieldTrigger shows sheet/cell refs to Client Managers and Admins");

  const modalSrc = readRel("components/portal/PortalJobEditModal.jsx");
  assert.ok(modalSrc.includes("canOverrideCrm={canOverrideCrm}"), "Modal passes canOverrideCrm to CrmModalOverrideBanner");
  assert.ok(modalSrc.includes("canMarkAlreadyConfirmed={!isReadOnly}"), "Modal shows Mark as already confirmed to Client Users");

  const surfaceSrc = readRel("components/portal/jobs/PortalJobsSurfaceSection.jsx");
  assert.ok(surfaceSrc.includes("<CrmRowStatusPills override={rowOverride} />"), "CrmRowStatusPills renders for all users");

  // Hardened new portal API routes
  for (const rel of [
    "pages/api/portal/resolve-crm-override.js",
    "pages/api/portal/mark-pipeline-already-confirmed.js",
  ]) {
    const src = readRel(rel);
    for (const guard of [
      "assertTrustedOrigin",
      "resolveLiveSessionUser",
      "installSheetIdBoundary",
      "isReadOnlySession",
      "checkRateLimit",
      "resolveAuthorizedApiTenant",
      "assertClientPortalLive",
    ]) {
      assert.ok(src.includes(guard), `${rel} must enforce ${guard}`);
    }
  }

  // Delete-job CRM force-delete stays Admin-only
  const delSrc = readRel("pages/api/portal/delete-job.js");
  assert.ok(
    delSrc.includes("const allowAdminCrmOverride = Boolean(isPortalAdmin && !isReadOnlySession(sessionUser) && crmOverride === true);"),
    "delete-job CRM force-delete must stay strictly Admin-only"
  );

  // savePortalJobDirect enforces Admin-only projectCode override server-side
  const saveSvcSrc = readRel("services/relationalPortalJobsService.js");
  assert.ok(
    saveSvcSrc.includes('!isAdmin && Object.prototype.hasOwnProperty.call(changedLocked, "projectCode")'),
    "savePortalJobDirect must reject non-admin projectCode overrides on CRM deals"
  );

  // key-data.js promotes external sheet links for Client Managers and sanitizes overrides for Client Users
  const kdSrc = readRel("pages/api/portal/key-data.js");
  assert.ok(kdSrc.includes("canManageExtPeriodLinks && staffLinks"), "key-data promotes full external sheet links for Client Managers");
  assert.ok(kdSrc.includes("sanitizeCrmOverridesForPortalClient_(_sc)"), "key-data exposes sanitized CRM overrides to Client Users");
  assert.ok(kdSrc.includes("leadSourceRelevant: resolveLeadSourceRelevant_"), "key-data emits leadSourceRelevant in formOptions");
});
