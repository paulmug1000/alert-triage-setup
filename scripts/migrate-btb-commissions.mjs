/**
 * ============================================================================
 * BEYOND THE BLUEPRINT (BTB) COMMISSIONS CUTOVER SCRIPT (DEFAULT --dry-run)
 * ============================================================================
 * Executes Option A cutover for client "Beyond the Blueprint"
 * (`08af3ed1-579d-483f-958e-e8840e33dcd1`):
 *   1. Pre-flight verification of `Other costs of sale` mapping for
 *      `Successful proposal development fees` (`403`) and Outgoings Row 153
 *      (`e64a6e56-870e-4b95-9c5f-cd868d4ae547`).
 *   2. Cleans legacy `jc_prop_succ_fee_pct` (`10%`) and ONLY strict `403`
 *      win-fee slots (72 slots / £57,361.98) across Confirmed jobs while
 *      leaving all 104 delivery contractor & external supplier bills
 *      (£452,599.18) 100% untouched.
 *      Resizes combined 2025 `Paid` placeholders and open placeholders cleanly.
 *      Stamps `_commissionCrmSkip: true` on closed historical jobs (including
 *      skipped Row 147 Jane Barrett Coaching Q2 2026).
 *   3. Seeds the 14 open / Dec-2026 Confirmed commission jobs with exact
 *      `paid`, `invoiced` (`AUTHORISED` Xero 403 bills), `payable`, and
 *      `scheduled` instalments (`crmLocked: true`).
 *   4. Strips the hardcoded `+(Revenue * 10%)` term from BtB's `JobCosting`
 *      Pipeline `direct_costs` formulas and resizes Pipeline placeholders.
 *   5. Removes stale `403` rows from `accounting_direct_costs`, syncs
 *      Outgoings actuals (`<= 2026-11`), runs Commissions + pure relational
 *      recalculation, flushes the outbound Google Sheet Bridge, and runs a
 *      full before/after balance & Cross-Check audit.
 *
 * Security & Safety (`AGENTS.md` Rule 15 & Rule 16):
 *   - Strictly READ-ONLY by default (`--dry-run`): clones live Supabase rows into
 *     an in-memory Supabase harness so ZERO writes occur against production.
 *   - Requires explicit `--apply` flag to mutate live Supabase / Google Sheet.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "../services/supabaseClient.js";
import { invalidateTenantKeyInfoCache, loadTenantKeyInfo } from "../services/tenantKeyInfoService.js";
import { resolveDirectWriteContext_ } from "../services/relationalWorkspaceCore.js";
import { syncJobBridgeLayoutAfterDirectWrite } from "../services/phase8BridgeLayoutService.js";
import { pushOutgoingsAndExpenseBreakdownDirect } from "../services/nativeOutgoingsSyncService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { evaluateClientAccountingCrossCheck } from "../services/accountingCrossCheckService.js";
import { del2TierCache, invalidatePmaClientCache } from "../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../services/portalDataService.js";
import { scheduleOutboundSheetBridgeSync, waitForPendingOutboundSheetBridge } from "../services/clientSheetBridgeService.js";
import {
  loadClientCommissionsPayload,
  syncClientCommissionsBeforeRecalc,
  upsertClientJobCommission,
} from "../services/commissionsService.js";
import { getJobCostingRowFormulasMap } from "../utils/helpers.js";

const BTB_CLIENT_ID = "08af3ed1-579d-483f-958e-e8840e33dcd1";
const BTB_CLIENT_NAME = "Beyond the Blueprint";
const BTB_CLIENT_SHEET_ID = "1MNsDQzTSuVylNCL2MUTqLjmQfd1NtkLhWsmrebyyqhE";
const BTB_MASTER_SHEET_ID = "1myVZVUCZ_0OxeZFPkbBQMA1RuE-r0NgqvzhPIgH8pS4";
const BTB_OUTGOING_PROPOSAL_ID = "e64a6e56-870e-4b95-9c5f-cd868d4ae547";

const EXPECTED_NON403_REAL_COUNT = 104;
const EXPECTED_NON403_REAL_SUM = 452599.18;
const EXPECTED_403_SLOTS_COUNT = 72;
const EXPECTED_403_SLOTS_SUM = 57361.98;

const OCT_2025_DELIVERY_EXT_IDS = new Set([
  "aa5fda72-fd16-4937-b9c3-816718ba69bd",
  "aa5fda72-fd16-4937-b9c3-816718ba69bd-2",
  "aa5fda72-fd16-4937-b9c3-816718ba69bd-3",
  "3086ff77-6d75-4a3b-9472-1047065a05a3",
  "4f73fcfa-3d65-44ef-9306-8651c5b4486b",
  "4f73fcfa-3d65-44ef-9306-8651c5b4486b-2",
  "4f73fcfa-3d65-44ef-9306-8651c5b4486b-3",
]);
const EXTRA_403_CODED_EXT_IDS = new Set(["4a341312-1976-4c5f-9c68-a7c3933bc6b2-2"]);
const WIN_FEE_DESC_RE = /win\s*fee|proposal|bd\s*fee|success\s*fee|referral/i;

const COMM_JC_PIPELINE_DC_SEMANTIC_FORMULA =
  "=if(@{job.revenue}=\"\",\"\",((@{job.revenue}/@{keyinfo.standard_charge_out_rate})*@{keyinfo.contractor_day_rate}))";

const ROW_147_SKIP_JOB_ID = "fbf1062c-b4bf-4738-a61c-3c3e924aecc3";

// 14 Confirmed jobs to seed into Commissions
const BTB_SEEDED_JOBS = [
  {
    jobId: "76d2bf90-d114-449c-acdc-227d8f108018",
    label: "Row 104: Transform UK — Kirsty 121 Coaching",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0069",
            amount: 58.33,
            status: "paid",
            scheduledYm: "2026-07",
            triggerDate: "2026-06-01",
            paymentDate: "2026-07-04",
            paidDate: "2026-07-04",
            paidMonthYm: "2026-07",
            externalBillId: "8bd41fbe-83a1-43d5-bc33-d3a8b9b8c028",
          },
          {
            invRef: "0077",
            amount: 38.89,
            status: "paid",
            scheduledYm: "2026-07",
            triggerDate: "2026-07-11",
            paymentDate: "2026-07-04",
            paidDate: "2026-07-04",
            paidMonthYm: "2026-07",
            externalBillId: "8bd41fbe-83a1-43d5-bc33-d3a8b9b8c028",
          },
        ],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0069",
            amount: 57.11,
            status: "paid",
            scheduledYm: "2026-07",
            triggerDate: "2026-06-01",
            paymentDate: "2026-07-06",
            paidDate: "2026-07-06",
            paidMonthYm: "2026-07",
            externalBillId: "209c98f4-9557-4ff1-b414-49743e054037-2",
          },
          {
            invRef: "0077",
            amount: 38.89,
            status: "paid",
            scheduledYm: "2026-07",
            triggerDate: "2026-07-11",
            paymentDate: "2026-07-06",
            paidDate: "2026-07-06",
            paidMonthYm: "2026-07",
            externalBillId: "209c98f4-9557-4ff1-b414-49743e054037-2",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0077",
            amount: 38.89,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-07-11",
            paymentDate: "2026-10-20",
            paidDate: "2026-10-20",
            paidMonthYm: "2026-10",
            externalBillId: "111eed26-1a07-41bb-a69a-329e10ec1cf5-2",
          },
        ],
      },
    ],
  },
  {
    jobId: "b4f1a11c-fc56-457a-84e8-12879aa19e9f",
    label: "Row 108: Transform UK — Additional Prophet reports & debriefs",
    agreements: [
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0063",
            amount: 223,
            status: "paid",
            scheduledYm: "2026-05",
            triggerDate: "2026-05-01",
            paymentDate: "2026-04-30",
            paidDate: "2026-04-30",
            paidMonthYm: "2026-04",
            externalBillId: "0e907513-eb10-462c-aeee-44bebd5bf525-5",
          },
        ],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0063",
            amount: 223,
            status: "invoiced",
            scheduledYm: "2026-05",
            triggerDate: "2026-05-01",
            paymentDate: "2026-05-31",
            paidDate: "",
            paidMonthYm: "",
            externalBillId: "2ca03583-a3b0-41d2-aee8-53b96df5c930",
          },
        ],
      },
    ],
  },
  {
    jobId: "25dcfa46-b615-4856-aabb-dddf4d93c270",
    label: "Row 114: Transform UK — Ben 121 Coaching",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0076",
            amount: 97.22,
            status: "paid",
            scheduledYm: "2026-07",
            triggerDate: "2026-07-11",
            paymentDate: "2026-07-04",
            paidDate: "2026-07-04",
            paidMonthYm: "2026-07",
            externalBillId: "8bd41fbe-83a1-43d5-bc33-d3a8b9b8c028-2",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0076",
            amount: 97.22,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-07-11",
            paymentDate: "2026-10-20",
            paidDate: "2026-10-20",
            paidMonthYm: "2026-10",
            externalBillId: "111eed26-1a07-41bb-a69a-329e10ec1cf5",
          },
        ],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0076",
            amount: 96,
            status: "paid",
            scheduledYm: "2026-07",
            triggerDate: "2026-07-11",
            paymentDate: "2026-07-06",
            paidDate: "2026-07-06",
            paidMonthYm: "2026-07",
            externalBillId: "209c98f4-9557-4ff1-b414-49743e054037",
          },
        ],
      },
    ],
  },
  {
    jobId: "ea7f7147-8ae8-4948-92ef-06cd0d6e3cf3",
    label: "Row 117: Transform UK — Domains team way forward",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0081",
            amount: 275,
            status: "paid",
            scheduledYm: "2026-09",
            triggerDate: "2026-08-13",
            paymentDate: "2026-08-31",
            paidDate: "2026-08-31",
            paidMonthYm: "2026-08",
            externalBillId: "dd920fa0-0781-483e-9c1a-31491c001330",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0081",
            amount: 275,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-08-13",
            paymentDate: "2026-10-20",
            paidDate: "2026-10-20",
            paidMonthYm: "2026-10",
            externalBillId: "456e8a4a-eff2-45db-a596-8cb63a486914",
          },
        ],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0081",
            amount: 275,
            status: "paid",
            scheduledYm: "2026-09",
            triggerDate: "2026-08-13",
            paymentDate: "2026-09-08",
            paidDate: "2026-09-08",
            paidMonthYm: "2026-09",
            externalBillId: "7af1213b-43b0-4807-8b70-5eec91acccb8-2",
          },
        ],
      },
    ],
  },
  {
    jobId: "4ad2087b-ea1c-4969-9094-b2ddf5dd9757",
    label: "Row 132: DC Thomson — Exec team coaching for 8 female leaders",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0073",
            amount: 900,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-09-04",
            paymentDate: "2026-10-07",
            paidDate: "2026-10-07",
            paidMonthYm: "2026-10",
            externalBillId: "baa9720e-c8d6-43c3-bb26-a58b60744538",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0073",
            amount: 900,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-09-04",
            paymentDate: "2026-10-20",
            paidDate: "2026-10-20",
            paidMonthYm: "2026-10",
            externalBillId: "00d6286e-609e-43fc-8e8b-9d325c7122cd",
          },
        ],
      },
    ],
  },
  {
    jobId: "b32dcce3-a8e5-4b44-8b3a-dd2e469f3c46",
    label: "Row 145: Google — Presentation to partners in Dec",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.1,
        fixedAmount: 0,
        lockedInstalments: [],
      },
    ],
  },
  {
    jobId: "b7a5f248-04d3-42ba-90dd-a1619972b066",
    label: "Row 149: Transform UK — Jane Barrett Coaching (Q3 2026)",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "fixed_amount",
        ratePct: 0,
        fixedAmount: 233.33,
        notes: "Patrick 1st half (£58.33) + 2nd half (£175.00) already billed & paid",
        lockedInstalments: [
          {
            invRef: "0084",
            amount: 58.33,
            status: "paid",
            scheduledYm: "2026-08",
            triggerDate: "2026-08-13",
            paymentDate: "2026-08-31",
            paidDate: "2026-08-31",
            paidMonthYm: "2026-08",
            externalBillId: "dd920fa0-0781-483e-9c1a-31491c001330-4",
          },
          {
            invRef: "0097",
            amount: 175,
            status: "paid",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-21",
            paymentDate: "2026-12-13",
            paidDate: "2026-12-13",
            paidMonthYm: "2026-12",
            externalBillId: "a6bcee39-4c74-40f8-927f-bb84aa67e73c",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "fixed_amount",
        ratePct: 0,
        fixedAmount: 58.33,
        notes: "Remaining 1st-half 1/3 split due to Gareth",
        lockedInstalments: [],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "fixed_amount",
        ratePct: 0,
        fixedAmount: 58.34,
        notes: "Remaining 1st-half 1/3 split due to Will",
        lockedInstalments: [],
      },
    ],
  },
  {
    jobId: "4db0cd8c-2336-4789-9f00-aa1ca001f4ed",
    label: "Row 152: Transform UK — Leadership/Op model with top team (Jan)",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0083",
            amount: 750,
            status: "paid",
            scheduledYm: "2026-09",
            triggerDate: "2026-08-13",
            paymentDate: "2026-08-31",
            paidDate: "2026-08-31",
            paidMonthYm: "2026-08",
            externalBillId: "dd920fa0-0781-483e-9c1a-31491c001330-3",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0083",
            amount: 750,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-08-13",
            paymentDate: "2026-10-20",
            paidDate: "2026-10-20",
            paidMonthYm: "2026-10",
            externalBillId: "456e8a4a-eff2-45db-a596-8cb63a486914-2",
          },
        ],
      },
    ],
  },
  {
    jobId: "cdb61d70-dcff-479d-af5c-e83d8295ba0d",
    label: "Row 154: Transform UK — GTM Model Upgrade",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0082",
            amount: 333.33,
            status: "paid",
            scheduledYm: "2026-09",
            triggerDate: "2026-08-13",
            paymentDate: "2026-08-31",
            paidDate: "2026-08-31",
            paidMonthYm: "2026-08",
            externalBillId: "dd920fa0-0781-483e-9c1a-31491c001330-2",
          },
          {
            invRef: "0098",
            amount: 416.46,
            status: "paid",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-21",
            paymentDate: "2026-12-13",
            paidDate: "2026-12-13",
            paidMonthYm: "2026-12",
            externalBillId: "51ff684d-2bae-4fc2-bc3e-e2ad444d5564",
          },
        ],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0082",
            amount: 333.33,
            status: "paid",
            scheduledYm: "2026-09",
            triggerDate: "2026-08-13",
            paymentDate: "2026-09-08",
            paidDate: "2026-09-08",
            paidMonthYm: "2026-09",
            externalBillId: "7af1213b-43b0-4807-8b70-5eec91acccb8",
          },
          {
            invRef: "0098",
            amount: 416.46,
            status: "paid",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-21",
            paymentDate: "2026-12-13",
            paidDate: "2026-12-13",
            paidMonthYm: "2026-12",
            externalBillId: "7d8000c8-a979-4196-b35e-e0b4bbc3a33b",
          },
        ],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0082",
            amount: 333.33,
            status: "paid",
            scheduledYm: "2026-10",
            triggerDate: "2026-08-13",
            paymentDate: "2026-10-20",
            paidDate: "2026-10-20",
            paidMonthYm: "2026-10",
            externalBillId: "456e8a4a-eff2-45db-a596-8cb63a486914-3",
          },
          {
            invRef: "0098",
            amount: 416.46,
            status: "invoiced",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-21",
            paymentDate: "2026-12-21",
            paidDate: "",
            paidMonthYm: "",
            externalBillId: "dee2bde9-0068-48e2-b36b-92634f501943",
          },
        ],
      },
    ],
  },
  {
    jobId: "da732100-5d0a-4855-b9e8-f8103779aac1",
    label: "Row 167: Channel 4 — Commercial Transformation (Phase 1 + extra session)",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0092",
            amount: 3200,
            status: "paid",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-24",
            paymentDate: "2026-12-13",
            paidDate: "2026-12-13",
            paidMonthYm: "2026-12",
            externalBillId: "6a0d61c3-8463-4402-bb2b-fb482b718031",
          },
        ],
      },
      {
        payeeName: "Charli Kumar",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0092",
            amount: 3200,
            status: "paid",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-24",
            paymentDate: "2026-12-15",
            paidDate: "2026-12-15",
            paidMonthYm: "2026-12",
            externalBillId: "ce8651a7-48fa-4b8b-a5bc-94884c257b7e",
          },
        ],
      },
    ],
  },
  {
    jobId: "6fa327e3-2e74-4b18-9ecd-c9d8d1070936",
    label: "Row 172: Channel 4 — Facilitation of Commercial Leadership session",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [],
      },
      {
        payeeName: "Charli Kumar",
        calcBasis: "pct_gross_margin",
        ratePct: 0.05,
        fixedAmount: 0,
        lockedInstalments: [],
      },
    ],
  },
  {
    jobId: "07f4caa6-7636-4807-9214-3b3e1838fbde",
    label: "Row 173: Channel 4 — Exec Session Facilitation",
    agreements: [
      {
        payeeName: "Charli Kumar",
        calcBasis: "pct_gross_margin",
        ratePct: 0.1,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0099",
            amount: 700,
            status: "paid",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-21",
            paymentDate: "2026-12-15",
            paidDate: "2026-12-15",
            paidMonthYm: "2026-12",
            externalBillId: "ce8651a7-48fa-4b8b-a5bc-94884c257b7e-2",
          },
        ],
      },
    ],
  },
  {
    jobId: "e6dc42af-a8da-4df5-b904-17485ae5351a",
    label: "Row 175: Nevine El-Warraky — Transition 121 coaching (self funding)",
    agreements: [
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.1,
        fixedAmount: 0,
        lockedInstalments: [
          {
            invRef: "0095",
            amount: 175,
            status: "invoiced",
            scheduledYm: "2026-12",
            triggerDate: "2026-11-10",
            paymentDate: "2026-12-21",
            paidDate: "",
            paidMonthYm: "",
            externalBillId: "ed8fd5c1-6a9c-477c-b06f-9253bc795f0d",
          },
        ],
      },
    ],
  },
  {
    jobId: "44863a82-7ef9-4709-b227-5c10c247732d",
    label: "Row 177: Transform UK — Key relationship coaching Jane/Ben",
    agreements: [
      {
        payeeName: "FutureSmart Media Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [],
      },
      {
        payeeName: "Tune In Limited",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [],
      },
      {
        payeeName: "Growth Perspective Ltd",
        calcBasis: "pct_gross_margin",
        ratePct: 0.03333333,
        fixedAmount: 0,
        lockedInstalments: [],
      },
    ],
  },
];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function fmtMoney(n) {
  return `£${(Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function createInMemorySupabaseClone(initialTables = {}) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = Array.isArray(v) ? structuredClone(v) : [];
  }
  let seq = 1;
  const ensureTable = (name) => {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  };

  function makeQuery(tableName) {
    const filters = [];
    const orders = [];
    let limitCount = null;
    let rangeBounds = null;
    let op = "select";
    let patchObj = null;
    let insertPayload = null;
    let upsertCols = [];

    const matches = (row) => {
      for (const f of filters) {
        if (f.op === "eq" && row?.[f.col] !== f.val) return false;
        if (f.op === "neq" && row?.[f.col] === f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
        if (f.op === "lte" && String(row?.[f.col] ?? "") > String(f.val ?? "")) return false;
        if (f.op === "gte" && String(row?.[f.col] ?? "") < String(f.val ?? "")) return false;
        if (f.op === "lt" && String(row?.[f.col] ?? "") >= String(f.val ?? "")) return false;
        if (f.op === "gt" && String(row?.[f.col] ?? "") <= String(f.val ?? "")) return false;
        if (f.op === "is" && (row?.[f.col] ?? null) !== f.val) return false;
      }
      return true;
    };

    const exec = async () => {
      const tbl = ensureTable(tableName);
      if (op === "insert") {
        const items = (Array.isArray(insertPayload) ? insertPayload : [insertPayload]).map((r) => ({
          id: r.id || `b7b00000-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
          created_at: r.created_at || new Date().toISOString(),
          ...structuredClone(r),
        }));
        tbl.push(...items);
        return { data: items, error: null };
      }
      if (op === "upsert") {
        const incoming = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const out = [];
        for (const row of incoming) {
          const idx =
            upsertCols.length > 0
              ? tbl.findIndex((existing) => upsertCols.every((c) => existing?.[c] === row?.[c]))
              : -1;
          if (idx !== -1) {
            tbl[idx] = { ...tbl[idx], ...structuredClone(row) };
            out.push(tbl[idx]);
          } else {
            const inserted = {
              id: row.id || `b7b00001-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
              created_at: row.created_at || new Date().toISOString(),
              ...structuredClone(row),
            };
            tbl.push(inserted);
            out.push(inserted);
          }
        }
        return { data: out, error: null };
      }
      if (op === "update") {
        const matched = [];
        for (const r of tbl) {
          if (matches(r)) {
            Object.assign(r, structuredClone(patchObj));
            matched.push(r);
          }
        }
        return { data: matched, error: null };
      }
      if (op === "delete") {
        tables[tableName] = tbl.filter((r) => !matches(r));
        return { data: null, error: null };
      }
      let out = tbl.filter(matches);
      if (orders.length > 0) {
        out = [...out].sort((a, b) => {
          for (const ord of orders) {
            const av = a?.[ord.col] ?? "";
            const bv = b?.[ord.col] ?? "";
            if (av < bv) return ord.ascending ? -1 : 1;
            if (av > bv) return ord.ascending ? 1 : -1;
          }
          return 0;
        });
      }
      if (rangeBounds) out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (limitCount !== null) out = out.slice(0, limitCount);
      return { data: out, error: null };
    };

    const q = {
      select: () => q,
      insert: (rows) => {
        op = "insert";
        insertPayload = rows;
        return q;
      },
      upsert: (rows, opts = {}) => {
        op = "upsert";
        insertPayload = rows;
        upsertCols = String(opts?.onConflict || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return q;
      },
      update: (patch) => {
        op = "update";
        patchObj = patch;
        return q;
      },
      delete: () => {
        op = "delete";
        return q;
      },
      eq: (col, val) => {
        filters.push({ op: "eq", col, val });
        return q;
      },
      neq: (col, val) => {
        filters.push({ op: "neq", col, val });
        return q;
      },
      in: (col, val) => {
        filters.push({ op: "in", col, val });
        return q;
      },
      lte: (col, val) => {
        filters.push({ op: "lte", col, val });
        return q;
      },
      gte: (col, val) => {
        filters.push({ op: "gte", col, val });
        return q;
      },
      lt: (col, val) => {
        filters.push({ op: "lt", col, val });
        return q;
      },
      gt: (col, val) => {
        filters.push({ op: "gt", col, val });
        return q;
      },
      is: (col, val) => {
        filters.push({ op: "is", col, val });
        return q;
      },
      order: (col, opts = {}) => {
        orders.push({ col, ascending: opts?.ascending !== false });
        return q;
      },
      range: (a, b) => {
        rangeBounds = [a, b];
        return q;
      },
      limit: (n) => {
        limitCount = n;
        return q;
      },
      maybeSingle: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.error })),
      single: () =>
        exec().then((r) => ({
          data: r.data?.[0] ?? null,
          error: r.data?.[0] ? null : { code: "PGRST116", message: "Row not found" },
        })),
      then: (res, rej) => exec().then(res, rej),
    };
    return q;
  }

  return { tables, from: (t) => makeQuery(t) };
}

async function lockSeededInstalments({
  supabase,
  agreementId,
  spec,
  invoicesForJob,
  agreementRow,
}) {
  if (!Array.isArray(spec.lockedInstalments) || spec.lockedInstalments.length === 0) return;

  // Clear auto-generated unlocked instalments first so we can stamp locked actuals cleanly
  const { error: delErr } = await supabase
    .from("pulse_job_commission_instalments")
    .delete()
    .eq("client_id", BTB_CLIENT_ID)
    .eq("commission_id", agreementId);
  if (delErr) throw new Error(`Failed clearing initial instalments for ${agreementId}: ${delErr.message}`);

  const rowsToInsert = spec.lockedInstalments.map((lk, idx) => {
    const matchedInv = (invoicesForJob || []).find(
      (iv) => String(iv.invoice_ref || "").trim() === String(lk.invRef || "").trim()
    );
    return {
      client_id: BTB_CLIENT_ID,
      client_name: BTB_CLIENT_NAME,
      commission_id: agreementId,
      job_id: agreementRow.job_id,
      retainer_period_id: null,
      job_invoice_id: matchedInv?.id || null,
      accounting_direct_cost_id: null,
      instalment_index: idx,
      status: lk.status,
      trigger_date: lk.triggerDate,
      scheduled_ym: lk.scheduledYm,
      payment_date: lk.paymentDate || lk.paidDate || lk.triggerDate,
      unweighted_amount: round2(lk.amount),
      likelihood_pct: 1,
      effective_amount: round2(lk.amount),
      external_bill_id: lk.externalBillId || "",
      paid_date: lk.paidDate || "",
      paid_month_ym: lk.paidMonthYm || "",
      is_manual_override: true,
      override_ym: "",
      description: `${spec.payeeName} — ${spec.jobLabel || "Win fee"} (${lk.status === "paid" ? "Paid 403" : "Authorised 403"} inv ${lk.invRef})`,
    };
  });

  const { error: insErr } = await supabase.from("pulse_job_commission_instalments").insert(rowsToInsert);
  if (insErr) throw new Error(`Failed inserting locked instalments for ${agreementId}: ${insErr.message}`);
}

async function run() {
  const args = new Set(process.argv.slice(2));
  const applyMode = args.has("--apply");

  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are not configured.");
  }

  const liveSb = getSupabaseAdmin();
  console.log(`\n========================================================================`);
  console.log(`Beyond the Blueprint Commissions Cutover (${applyMode ? "LIVE --apply" : "READ-ONLY --dry-run"})`);
  console.log(`========================================================================`);

  // 1. Pre-flight verification
  const tki = await loadTenantKeyInfo(BTB_CLIENT_ID, { supabase: liveSb });
  if (!tki) throw new Error("BtB tenant_key_info row not found.");
  const otherCos = tki.accounting_category_mappings?.otherCostOfSale || [];
  const contractorCats = tki.contractor_categories || [];
  const hasProposalInOtherCos = otherCos.some((c) => /successful proposal development fees/i.test(String(c)));
  const has403InContractorCats = contractorCats.some((c) => /\b403\b|proposal/i.test(String(c)));

  if (!hasProposalInOtherCos) {
    throw new Error("PRE-FLIGHT ABORT: 'Successful proposal development fees' is not mapped under 'Other costs of sale'.");
  }
  if (has403InContractorCats) {
    throw new Error("PRE-FLIGHT ABORT: '403 - Successful proposal development fees' is still under contractor_categories.");
  }

  const [
    jobsRes,
    expsRes,
    invsRes,
    dcRes,
    outItemsRes,
    agrRes,
    instRes,
    aliasesRes,
    empRes,
    periodTxnsRes,
    vatRes,
  ] = await Promise.all([
    fetchAllPagedRows(() => liveSb.from("pulse_jobs").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("pulse_job_expenses").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("pulse_job_invoices").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("accounting_direct_costs").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("pulse_outgoing_items").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("pulse_job_commissions").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("pulse_job_commission_instalments").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    liveSb.from("pulse_commission_payee_aliases").select("*").eq("client_id", BTB_CLIENT_ID),
    liveSb.from("pulse_employees").select("*").eq("client_id", BTB_CLIENT_ID),
    fetchAllPagedRows(() => liveSb.from("pulse_outgoing_period_transactions").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    liveSb.from("pulse_vat_period_actuals").select("*").eq("client_id", BTB_CLIENT_ID),
  ]);

  if (outItemsRes?.error) throw new Error(`Failed loading pulse_outgoing_items: ${outItemsRes.error.message || outItemsRes.error}`);
  if (dcRes?.error) throw new Error(`Failed loading accounting_direct_costs: ${dcRes.error.message || dcRes.error}`);
  if (instRes?.error) throw new Error(`Failed loading pulse_job_commission_instalments: ${instRes.error.message || instRes.error}`);
  if (periodTxnsRes?.error) throw new Error(`Failed loading pulse_outgoing_period_transactions: ${periodTxnsRes.error.message || periodTxnsRes.error}`);
  const propOutItem = (outItemsRes.data || []).find((o) => o.id === BTB_OUTGOING_PROPOSAL_ID);
  if (!propOutItem) {
    throw new Error(`PRE-FLIGHT ABORT: Outgoing item ${BTB_OUTGOING_PROPOSAL_ID} not found.`);
  }

  const allDc = dcRes.data || [];
  const dc403Rows = allDc.filter(
    (b) => String(b.account_code || "").trim() === "403" || /proposal/i.test(String(b.account_name || ""))
  );
  const dc403Ids = new Set(dc403Rows.map((b) => b.id));
  const dc403ExtIds = new Set(dc403Rows.map((b) => String(b.external_id || "").trim()).filter(Boolean));
  const non403DcRows = allDc.filter((b) => !dc403Ids.has(b.id));
  const non403DcIds = new Set(non403DcRows.map((b) => b.id));
  const non403ExtIds = new Set(non403DcRows.map((b) => String(b.external_id || "").trim()).filter(Boolean));
  const overlapExts = [...dc403ExtIds].filter((x) => non403ExtIds.has(x));
  if (overlapExts.length > 0) {
    throw new Error(`PRE-FLIGHT ABORT: Exact external_id overlap detected between 403 and non-403 bills: ${overlapExts.join(", ")}`);
  }

  const classifyConfirmedRealSlot = (e) => {
    const ext = String(e.external_app_id || "").trim();
    if (
      (e.accounting_direct_cost_id && non403DcIds.has(e.accounting_direct_cost_id)) ||
      (ext && non403ExtIds.has(ext)) ||
      (ext && OCT_2025_DELIVERY_EXT_IDS.has(ext))
    ) {
      return "delivery";
    }
    if (
      (e.accounting_direct_cost_id && dc403Ids.has(e.accounting_direct_cost_id)) ||
      (ext && dc403ExtIds.has(ext)) ||
      (ext && EXTRA_403_CODED_EXT_IDS.has(ext)) ||
      WIN_FEE_DESC_RE.test(String(e.description || ""))
    ) {
      return "403";
    }
    throw new Error(`PRE-FLIGHT ABORT: Unclassified Confirmed expense slot ${e.id} (${e.description || ext})`);
  };

  const seededJobIdSet = new Set(BTB_SEEDED_JOBS.map((s) => s.jobId));
  const allJobs = jobsRes.data || [];
  const allExps = expsRes.data || [];
  const allInvs = invsRes.data || [];

  const expsByJob = new Map();
  for (const e of allExps) {
    if (!expsByJob.has(e.job_id)) expsByJob.set(e.job_id, []);
    expsByJob.get(e.job_id).push(e);
  }
  const invsByJob = new Map();
  for (const inv of allInvs) {
    if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
    invsByJob.get(inv.job_id).push(inv);
  }

  // Baseline non-403 delivery bill invariant
  let beforeNon403Count = 0;
  let beforeNon403Sum = 0;
  let before403Count = 0;
  let before403Sum = 0;
  for (const j of allJobs.filter((x) => x.tab_type === "confirmed")) {
    for (const e of expsByJob.get(j.id) || []) {
      if ((Number(e.amount) || 0) === 0 && !e.external_app_id && !e.accounting_direct_cost_id && !e.description) continue;
      if (e.is_placeholder) continue;
      if (classifyConfirmedRealSlot(e) === "403") {
        before403Count++;
        before403Sum += Number(e.amount) || 0;
      } else {
        beforeNon403Count++;
        beforeNon403Sum += Number(e.amount) || 0;
      }
    }
  }
  beforeNon403Sum = round2(beforeNon403Sum);
  before403Sum = round2(before403Sum);
  console.log(
    `\nPre-flight checks passed:\n` +
      `  - Outgoings target row: ${propOutItem.name} (row ${propOutItem.sheet_row_num})\n` +
      `  - 403 Xero bills in accounting_direct_costs: ${dc403Rows.length} rows; 403 slots on Confirmed jobs: ${before403Count} (${fmtMoney(before403Sum)})\n` +
      `  - Baseline non-403 delivery bills on Confirmed jobs: ${beforeNon403Count} slots, ${fmtMoney(beforeNon403Sum)}`
  );
  const isAlreadyCleaned403 = before403Count === 0 && before403Sum === 0;
  if (
    beforeNon403Count !== EXPECTED_NON403_REAL_COUNT ||
    beforeNon403Sum !== EXPECTED_NON403_REAL_SUM ||
    (!isAlreadyCleaned403 &&
      (before403Count !== EXPECTED_403_SLOTS_COUNT || before403Sum !== EXPECTED_403_SLOTS_SUM))
  ) {
    throw new Error(
      `PRE-FLIGHT ABORT: Confirmed slot baseline mismatch! Delivery expected ${EXPECTED_NON403_REAL_COUNT} / ${EXPECTED_NON403_REAL_SUM}, got ${beforeNon403Count} / ${beforeNon403Sum}; 403 expected ${EXPECTED_403_SLOTS_COUNT} / ${EXPECTED_403_SLOTS_SUM} (or 0/0 on resume), got ${before403Count} / ${before403Sum}`
    );
  }

  // Set up target DB client (in-memory clone for --dry-run, real liveSb for --apply)
  const cloneClient = applyMode
    ? null
    : createInMemorySupabaseClone({
        tenant_key_info: [tki],
        pulse_jobs: allJobs,
        pulse_job_expenses: allExps,
        pulse_job_invoices: allInvs,
        accounting_direct_costs: allDc,
        pulse_outgoing_items: outItemsRes.data || [],
        pulse_job_commissions: agrRes.data || [],
        pulse_job_commission_instalments: instRes.data || [],
        pulse_commission_payee_aliases: aliasesRes.data || [],
        pulse_employees: empRes.data || [],
        pulse_outgoing_period_transactions: periodTxnsRes.data || [],
        pulse_vat_period_actuals: vatRes.data || [],
      });
  const sb = applyMode ? liveSb : cloneClient;

  // 2. Clean Confirmed jobs (jc_prop_succ_fee_pct > 0 OR strict 403 slots OR Row 147)
  const confirmedJobs = allJobs.filter((j) => j.tab_type === "confirmed");
  const touchedConfJobIds = [];
  let deleted403SlotsCount = 0;
  let deleted403SlotsSum = 0;
  let updatedPaidPlaceholdersCount = 0;
  let resizedOpenPlaceholdersCount = 0;
  let deletedOpenPlaceholdersCount = 0;
  let totalConfDcRemoved = 0;

  for (const job of confirmedJobs) {
    const jExps = expsByJob.get(job.id) || [];
    const strict403Exps = [];
    const non403RealExps = [];
    const placeholders = [];

    for (const e of jExps) {
      if ((Number(e.amount) || 0) === 0 && !e.external_app_id && !e.accounting_direct_cost_id && !e.description) continue;
      if (e.is_placeholder) {
        placeholders.push(e);
        continue;
      }
      if (classifyConfirmedRealSlot(e) === "403") strict403Exps.push(e);
      else non403RealExps.push(e);
    }

    const oldPct = Number(job.jc_prop_succ_fee_pct) || 0;
    const isTarget = oldPct > 0 || strict403Exps.length > 0 || job.id === ROW_147_SKIP_JOB_ID;
    if (!isTarget) continue;

    // Safety assertion: no non-403 slot is in strict403Exps
    for (const badCheck of strict403Exps) {
      if (non403RealExps.includes(badCheck)) {
        throw new Error(`SAFETY ABORT: Overlap detected on job ${job.id} slot ${badCheck.id}`);
      }
    }

    const oldDc = round2(job.direct_costs);
    const newDc = round2((Number(job.jc_contractor_costs) || 0) + (Number(job.jc_external_costs) || 0));
    totalConfDcRemoved += round2(oldDc - newDc);

    const nextRawScalars = { ...(job.raw_scalars || {}) };
    delete nextRawScalars["19"];
    delete nextRawScalars["20"];
    delete nextRawScalars["21"];
    nextRawScalars["33"] = newDc === 0 ? "" : newDc;

    const nextSemantic = { ...(job.semantic_formulas || {}) };
    if (nextSemantic._exact && typeof nextSemantic._exact === "object") {
      nextSemantic._exact = { ...nextSemantic._exact, direct_costs: newDc };
    }
    if (nextSemantic._computed && typeof nextSemantic._computed === "object") {
      nextSemantic._computed = { ...nextSemantic._computed, jc_prop_succ_fee_amt: 0 };
    }

    const nextExtra = { ...(job.extra_fields || {}) };
    if (!seededJobIdSet.has(job.id)) {
      nextExtra._commissionCrmSkip = true;
    }

    const { error: jUpdErr } = await sb
      .from("pulse_jobs")
      .update({
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        direct_costs: newDc,
        raw_scalars: nextRawScalars,
        semantic_formulas: nextSemantic,
        extra_fields: nextExtra,
      })
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", job.id);
    if (jUpdErr) throw new Error(`Failed updating Confirmed job ${job.id}: ${jUpdErr.message}`);

    if (strict403Exps.length > 0) {
      const idsToDel = strict403Exps.map((x) => x.id);
      const { error: del403Err } = await sb
        .from("pulse_job_expenses")
        .delete()
        .eq("client_id", BTB_CLIENT_ID)
        .in("id", idsToDel);
      if (del403Err) throw new Error(`Failed deleting 403 expense slots for ${job.id}: ${del403Err.message}`);
      deleted403SlotsCount += strict403Exps.length;
      deleted403SlotsSum = round2(deleted403SlotsSum + strict403Exps.reduce((s, e) => s + (Number(e.amount) || 0), 0));
    }

    const non403RealSum = round2(non403RealExps.reduce((s, e) => s + (Number(e.amount) || 0), 0));
    for (const ph of placeholders) {
      const stLower = String(ph.status || "").trim().toLowerCase();
      if (stLower === "paid") {
        // Early-2025 pre-Xero combined Paid placeholders
        if (non403RealExps.length === 0 && round2(ph.amount) > newDc + 0.01) {
          const nextRawCells = Array.isArray(ph.raw_cells) ? [...ph.raw_cells] : [];
          if (nextRawCells.length > 1) nextRawCells[1] = newDc;
          const { error: phErr } = await sb
            .from("pulse_job_expenses")
            .update({ amount: newDc, raw_cells: nextRawCells })
            .eq("client_id", BTB_CLIENT_ID)
            .eq("id", ph.id);
          if (phErr) throw new Error(`Failed resizing Paid placeholder ${ph.id}: ${phErr.message}`);
          updatedPaidPlaceholdersCount++;
        }
      } else {
        // Open unpaid placeholder
        const expectedOpenAmt = Math.max(0, round2(newDc - non403RealSum));
        if (expectedOpenAmt < 0.01) {
          const { error: delPhErr } = await sb
            .from("pulse_job_expenses")
            .delete()
            .eq("client_id", BTB_CLIENT_ID)
            .eq("id", ph.id);
          if (delPhErr) throw new Error(`Failed deleting zeroed open placeholder ${ph.id}: ${delPhErr.message}`);
          deletedOpenPlaceholdersCount++;
        } else if (Math.abs(round2(ph.amount) - expectedOpenAmt) > 0.005) {
          const nextRawCells = Array.isArray(ph.raw_cells) ? [...ph.raw_cells] : [];
          if (nextRawCells.length > 1) nextRawCells[1] = expectedOpenAmt;
          const { error: phErr } = await sb
            .from("pulse_job_expenses")
            .update({ amount: expectedOpenAmt, raw_cells: nextRawCells })
            .eq("client_id", BTB_CLIENT_ID)
            .eq("id", ph.id);
          if (phErr) throw new Error(`Failed resizing open placeholder ${ph.id}: ${phErr.message}`);
          resizedOpenPlaceholdersCount++;
        }
      }
    }

    touchedConfJobIds.push(job.id);
  }

  console.log(
    `\nConfirmed jobs cleanup summary:\n` +
      `  - Confirmed jobs updated: ${touchedConfJobIds.length} (Removed ${fmtMoney(totalConfDcRemoved)} from direct_costs)\n` +
      `  - 403 expense slots detached: ${deleted403SlotsCount} (${fmtMoney(deleted403SlotsSum)})\n` +
      `  - Early-2025 Paid placeholders reduced: ${updatedPaidPlaceholdersCount}\n` +
      `  - Open placeholders resized: ${resizedOpenPlaceholdersCount}, deleted: ${deletedOpenPlaceholdersCount}`
  );

  // 3. Clean Pipeline jobs (+10% formula & legacy jc_prop_succ_fee_pct)
  const chargeOutRate = Number(tki.standard_charge_out_rate) || 2750;
  const contractorRate = Number(tki.contractor_day_rate) || 2000;
  const pipelineJobs = allJobs.filter((j) => j.tab_type === "pipeline");
  let updatedPipeJobsCount = 0;
  let activePipeDcDelta = 0;

  for (const pj of pipelineJobs) {
    const rev = Number(pj.jc_job_revenue ?? pj.revenue) || 0;
    const oldDc = round2(pj.direct_costs);
    const oldPct = Number(pj.jc_prop_succ_fee_pct) || 0;
    const oldSfDc = String(pj.semantic_formulas?.direct_costs || "");
    const oldCfDc = String(pj.custom_formulas?.["0:33"] || "");
    const hasLegacyPlus01 = /0\.1/.test(oldSfDc) || /0\.1/.test(oldCfDc);
    if (oldPct <= 0 && !hasLegacyPlus01) continue;

    const rNum = Number(pj.sheet_row_num) >= 2 ? Number(pj.sheet_row_num) : 2;
    const fMap = getJobCostingRowFormulasMap("Pipeline", rNum, { commissionsEnabled: true });
    const newAhFormula = fMap[33];

    const newPipeDc = rev > 0 ? round2((rev / chargeOutRate) * contractorRate) : 0;
    const isActivePipe =
      Number(pj.likelihood_pct || 0) > 0 &&
      String(pj.copied_to_confirmed || "").trim().toLowerCase() !== "yes";
    if (isActivePipe) {
      activePipeDcDelta = round2(activePipeDcDelta + (oldDc - newPipeDc) * Number(pj.likelihood_pct || 0));
    }

    const nextSemantic = { ...(pj.semantic_formulas || {}) };
    if (nextSemantic.direct_costs || hasLegacyPlus01) {
      nextSemantic.direct_costs = COMM_JC_PIPELINE_DC_SEMANTIC_FORMULA;
    }
    if (nextSemantic._exact && typeof nextSemantic._exact === "object") {
      nextSemantic._exact = { ...nextSemantic._exact, direct_costs: newPipeDc };
    }

    const nextCustom = { ...(pj.custom_formulas || {}) };
    if (nextCustom["0:33"] || hasLegacyPlus01) {
      nextCustom["0:33"] = newAhFormula;
    }

    const nextFieldFormulas = { ...(pj.field_formulas || {}) };
    if (nextFieldFormulas.direct_costs) {
      nextFieldFormulas.direct_costs = newAhFormula;
    }

    const nextRawScalars = { ...(pj.raw_scalars || {}) };
    delete nextRawScalars["19"];
    delete nextRawScalars["20"];
    delete nextRawScalars["21"];
    nextRawScalars["33"] = newPipeDc === 0 ? "" : newPipeDc;

    const { error: pjErr } = await sb
      .from("pulse_jobs")
      .update({
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        direct_costs: newPipeDc,
        raw_scalars: nextRawScalars,
        semantic_formulas: nextSemantic,
        custom_formulas: nextCustom,
        field_formulas: nextFieldFormulas,
      })
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", pj.id);
    if (pjErr) throw new Error(`Failed updating Pipeline job ${pj.id}: ${pjErr.message}`);

    const pjExps = expsByJob.get(pj.id) || [];
    const realNonPhSum = round2(
      pjExps.filter((e) => !e.is_placeholder).reduce((s, e) => s + (Number(e.amount) || 0), 0)
    );
    const pipePhs = pjExps.filter((e) => e.is_placeholder);
    for (const ph of pipePhs) {
      const targetPh = Math.max(0, round2(newPipeDc - realNonPhSum));
      if (Math.abs(round2(ph.amount) - targetPh) > 0.005) {
        const nextRawCells = Array.isArray(ph.raw_cells) ? [...ph.raw_cells] : [];
        if (nextRawCells.length > 1) nextRawCells[1] = targetPh;
        const { error: phErr } = await sb
          .from("pulse_job_expenses")
          .update({ amount: targetPh, raw_cells: nextRawCells })
          .eq("client_id", BTB_CLIENT_ID)
          .eq("id", ph.id);
        if (phErr) throw new Error(`Failed resizing Pipeline placeholder ${ph.id}: ${phErr.message}`);
      }
    }
    updatedPipeJobsCount++;
  }

  console.log(
    `\nPipeline jobs cleanup summary:\n` +
      `  - Pipeline jobs updated (stripped +10% & legacy fee): ${updatedPipeJobsCount}\n` +
      `  - Active weighted duplicate direct_costs removed: ${fmtMoney(activePipeDcDelta)}`
  );

  // 4. Seed the 14 Confirmed Commission Agreements & lock paid / authorised 403 slices
  const existingAgrByKey = new Map();
  for (const ea of agrRes.data || []) {
    if (ea?.job_id && ea?.payee_display_name) {
      existingAgrByKey.set(`${ea.job_id}::${String(ea.payee_display_name).trim().toLowerCase()}`, ea);
    }
  }
  let seededAgreementsCount = 0;
  for (const jobSpec of BTB_SEEDED_JOBS) {
    const invs = invsByJob.get(jobSpec.jobId) || [];
    const jobRow = confirmedJobs.find((j) => j.id === jobSpec.jobId);
    const jobLabel = `${jobRow?.customer_name || ""} — ${jobRow?.job_name || ""}`;

    for (const agrSpec of jobSpec.agreements) {
      const existingMatch = existingAgrByKey.get(
        `${jobSpec.jobId}::${String(agrSpec.payeeName).trim().toLowerCase()}`
      );
      const payloadBase = {
        jobId: jobSpec.jobId,
        tabType: "confirmed",
        payeeType: "contractor",
        outgoingItemId: BTB_OUTGOING_PROPOSAL_ID,
        payeeDisplayName: agrSpec.payeeName,
        externalPayeeName: agrSpec.payeeName,
        calcBasis: agrSpec.calcBasis,
        ratePct: agrSpec.ratePct,
        fixedAmount: agrSpec.fixedAmount,
        paymentTrigger: "on_client_invoice",
        retainerDurationMode: "ongoing",
        crmLocked: true,
        notes: agrSpec.notes || `Migrated 403 win fee (${agrSpec.payeeName})`,
      };

      // Pass 1: create or reuse agreement
      const firstRes = await upsertClientJobCommission({
        clientId: BTB_CLIENT_ID,
        clientName: BTB_CLIENT_NAME,
        payload: existingMatch ? { id: existingMatch.id, ...payloadBase } : payloadBase,
        userEmail: "system@pulsedashboard.co.uk",
        supabase: sb,
      });
      const agrId = firstRes?.commissionId || existingMatch?.id;
      if (!agrId) throw new Error(`Failed creating agreement for ${jobSpec.label} / ${agrSpec.payeeName}`);

      // Lock exact paid / invoiced instalments
      if (agrSpec.lockedInstalments?.length > 0) {
        await lockSeededInstalments({
          supabase: sb,
          agreementId: agrId,
          spec: { ...agrSpec, jobLabel },
          invoicesForJob: invs,
          agreementRow: { id: agrId, job_id: jobSpec.jobId },
        });
        // Pass 2: recompute remaining unlocked slices cleanly around locked ones
        await upsertClientJobCommission({
          clientId: BTB_CLIENT_ID,
          clientName: BTB_CLIENT_NAME,
          payload: { id: agrId, ...payloadBase },
          userEmail: "system@pulsedashboard.co.uk",
          supabase: sb,
        });
      }
      seededAgreementsCount++;
    }
  }
  console.log(`\nSeeded ${seededAgreementsCount} Confirmed Commission agreements across ${BTB_SEEDED_JOBS.length} jobs.`);

  if (!applyMode) {
    // Verify in-memory clone post-invariants
    const postExps = cloneClient.tables.pulse_job_expenses || [];
    const postJobs = cloneClient.tables.pulse_jobs || [];
    let postNon403Count = 0;
    let postNon403Sum = 0;
    let remaining403Count = 0;
    for (const j of postJobs.filter((x) => x.tab_type === "confirmed")) {
      for (const e of postExps.filter((x) => x.job_id === j.id)) {
        if ((Number(e.amount) || 0) === 0 && !e.external_app_id && !e.accounting_direct_cost_id && !e.description) continue;
        if (e.is_placeholder) continue;
        if (classifyConfirmedRealSlot(e) === "403") remaining403Count++;
        else {
          postNon403Count++;
          postNon403Sum += Number(e.amount) || 0;
        }
      }
    }
    postNon403Sum = round2(postNon403Sum);
    const remainingConfPctGt0 = postJobs.filter(
      (x) => x.tab_type === "confirmed" && Number(x.jc_prop_succ_fee_pct || 0) > 0
    ).length;

    const { data: postAgrs, error: postAgrsErr } = await fetchAllPagedRows(() =>
      sb.from("pulse_job_commissions").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    );
    if (postAgrsErr) throw new Error(`Failed loading clone pulse_job_commissions: ${postAgrsErr.message}`);
    const { data: postInsts, error: postInstsErr } = await fetchAllPagedRows(() =>
      sb.from("pulse_job_commission_instalments").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    );
    if (postInstsErr) throw new Error(`Failed loading clone pulse_job_commission_instalments: ${postInstsErr.message}`);
    const byStatus = {};
    for (const inst of postInsts || []) {
      const st = inst.status || "unknown";
      if (!byStatus[st]) byStatus[st] = { count: 0, unweighted: 0, effective: 0 };
      byStatus[st].count++;
      byStatus[st].unweighted = round2(byStatus[st].unweighted + (Number(inst.unweighted_amount) || 0));
      byStatus[st].effective = round2(byStatus[st].effective + (Number(inst.effective_amount) || 0));
    }

    console.log(`\nIn-memory DRY-RUN post-check:`);
    console.log(`  - Non-403 delivery bills preserved: ${postNon403Count} / ${fmtMoney(postNon403Sum)} (expected ${EXPECTED_NON403_REAL_COUNT} / ${fmtMoney(EXPECTED_NON403_REAL_SUM)})`);
    console.log(`  - Remaining 403 slots on Confirmed jobs: ${remaining403Count}`);
    console.log(`  - Remaining Confirmed jobs with jc_prop_succ_fee_pct > 0: ${remainingConfPctGt0}`);
    console.log(`  - Total Commissions agreements in clone: ${(postAgrs || []).length}`);
    console.log(`  - Instalment summary by status:`, byStatus);

    if (postNon403Count !== EXPECTED_NON403_REAL_COUNT || postNon403Sum !== EXPECTED_NON403_REAL_SUM) {
      throw new Error("DRY-RUN POST-CHECK FAILED: Non-403 delivery bills total altered!");
    }
    if (remaining403Count !== 0 || remainingConfPctGt0 !== 0) {
      throw new Error("DRY-RUN POST-CHECK FAILED: Unmigrated 403 slots or proposal fee % remain.");
    }
    console.log(`\nDRY-RUN COMPLETE: 0 live DB/Sheet writes executed. Pass --apply to execute.\n`);
    setTimeout(() => process.exit(0), 150);
    return;
  }

  // LIVE --apply continuation
  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: BTB_CLIENT_SHEET_ID,
    clientName: BTB_CLIENT_NAME,
  });
  sbCtx.masterSheetId = BTB_MASTER_SHEET_ID;

  // 5. Repack bridge layout on modified Confirmed jobs
  const bridgeSyncJobIds = [
    ...new Set([
      ...touchedConfJobIds,
      ...(isAlreadyCleaned403
        ? confirmedJobs
            .filter((j) => seededJobIdSet.has(j.id) || Boolean(j.extra_fields?._commissionCrmSkip))
            .map((j) => j.id)
        : []),
    ]),
  ];
  console.log(`\nSyncing bridge layout on ${bridgeSyncJobIds.length} modified Confirmed jobs...`);
  for (const jobId of bridgeSyncJobIds) {
    await syncJobBridgeLayoutAfterDirectWrite(liveSb, sbCtx, {
      tabName: "Confirmed",
      jobId,
      repackSlots: true,
    });
  }

  // 6. Remove stale account_code = '403' rows from accounting_direct_costs
  if (dc403Rows.length > 0) {
    const dc403IdList = dc403Rows.map((r) => r.id);
    for (let i = 0; i < dc403IdList.length; i += 200) {
      const { error: delDcErr } = await liveSb
        .from("accounting_direct_costs")
        .delete()
        .eq("client_id", BTB_CLIENT_ID)
        .in("id", dc403IdList.slice(i, i + 200));
      if (delDcErr) throw new Error(`Failed clearing stale accounting_direct_costs 403 rows: ${delDcErr.message}`);
    }
    console.log(`Cleared ${dc403IdList.length} stale '403' rows from accounting_direct_costs.`);
  }

  // 7. Sync Outgoings actuals (<= 2026-11 P&L actuals + breakdown onto Row 153)
  console.log(`\nRunning pushOutgoingsAndExpenseBreakdownDirect for BtB...`);
  const outSyncRes = await pushOutgoingsAndExpenseBreakdownDirect(sbCtx, { includeUnreconciled: true });
  console.log(`Outgoings sync finished:`, {
    pushSuccess: outSyncRes?.pushRes?.success,
    pushError: outSyncRes?.pushRes?.error || null,
    breakdownSuccess: outSyncRes?.breakdownRes?.success,
    breakdownError: outSyncRes?.breakdownRes?.error || null,
  });

  // 8. Sync Commissions & Recalculate Pure Relational
  console.log(`\nRunning syncClientCommissionsBeforeRecalc + recalculateClientPureRelational...`);
  await syncClientCommissionsBeforeRecalc(liveSb, BTB_CLIENT_ID, { clientName: BTB_CLIENT_NAME });
  await recalculateClientPureRelational({
    clientId: BTB_CLIENT_ID,
    clientName: BTB_CLIENT_NAME,
    persist: true,
    forceRefreshHeaders: true,
  });

  // 9. Cache invalidation & Google Sheet Bridge flush
  await Promise.all([
    invalidateTenantKeyInfoCache(BTB_CLIENT_ID),
    invalidatePmaClientCache(BTB_CLIENT_ID, null, ["all"]),
    del2TierCache(`pma:commissions:${BTB_CLIENT_ID}`).catch(() => {}),
  ]);
  clearPortalFeatureFlagsMemoryCache(BTB_CLIENT_ID);

  scheduleOutboundSheetBridgeSync(BTB_CLIENT_NAME);
  await waitForPendingOutboundSheetBridge(BTB_CLIENT_NAME);
  console.log(`Outbound Google Sheet Bridge flushed.`);

  // 10. Post-apply live verification
  const [postExpsRes, postJobsRes, postRow153Res, postPayload, postCrossCheck] = await Promise.all([
    fetchAllPagedRows(() => liveSb.from("pulse_job_expenses").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    fetchAllPagedRows(() => liveSb.from("pulse_jobs").select("id, tab_type, jc_prop_succ_fee_pct, direct_costs").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })),
    liveSb.from("pulse_outgoing_items").select("sheet_row_num, name, monthly_ym_amounts, fy_totals").eq("client_id", BTB_CLIENT_ID).eq("id", BTB_OUTGOING_PROPOSAL_ID).single(),
    loadClientCommissionsPayload({ clientId: BTB_CLIENT_ID, supabase: liveSb }),
    evaluateClientAccountingCrossCheck(BTB_CLIENT_ID, { supabase: liveSb }),
  ]);
  if (postExpsRes?.error) throw new Error(`Failed loading post-apply pulse_job_expenses: ${postExpsRes.error.message}`);
  if (postJobsRes?.error) throw new Error(`Failed loading post-apply pulse_jobs: ${postJobsRes.error.message}`);

  let afterNon403Count = 0;
  let afterNon403Sum = 0;
  let after403Count = 0;
  for (const j of (postJobsRes.data || []).filter((x) => x.tab_type === "confirmed")) {
    for (const e of (postExpsRes.data || []).filter((x) => x.job_id === j.id)) {
      if ((Number(e.amount) || 0) === 0 && !e.external_app_id && !e.accounting_direct_cost_id && !e.description) continue;
      if (e.is_placeholder) continue;
      if (classifyConfirmedRealSlot(e) === "403") after403Count++;
      else {
        afterNon403Count++;
        afterNon403Sum += Number(e.amount) || 0;
      }
    }
  }
  afterNon403Sum = round2(afterNon403Sum);

  console.log(`\n==================== POST-APPLY BALANCE AUDIT ====================`);
  console.log(`  - Non-403 delivery bills on Confirmed jobs: ${afterNon403Count} slots / ${fmtMoney(afterNon403Sum)} (expected ${EXPECTED_NON403_REAL_COUNT} / ${fmtMoney(EXPECTED_NON403_REAL_SUM)})`);
  console.log(`  - Remaining 403 slots on Confirmed jobs: ${after403Count}`);
  console.log(`  - Commissions agreements total: ${postPayload.agreements?.length}, summary:`, postPayload.summary);
  console.log(`  - Outgoings Row 153 (${postRow153Res.data?.name}) monthly_ym_amounts:`, postRow153Res.data?.monthly_ym_amounts);
  console.log(`  - Outgoings Row 153 fy_totals:`, postRow153Res.data?.fy_totals);
  console.log(`  - CrossCheck closed months (direct_costs_billed variance):`);
  for (const m of postCrossCheck?.months || []) {
    if (!m.hasPl || m.ym < "2025-09") continue;
    console.log(
      `      ${m.ym}: dcPulse=${m.cells?.direct_costs_billed?.pulseAmount}, dcAcct=${m.cells?.direct_costs_billed?.accountingAmount}, dcVar=${m.cells?.direct_costs_billed?.variance}, opResidualVar=${m.cells?.operating_profit_residual?.variance}`
    );
  }

  if (afterNon403Count !== EXPECTED_NON403_REAL_COUNT || afterNon403Sum !== EXPECTED_NON403_REAL_SUM || after403Count !== 0) {
    throw new Error("POST-APPLY AUDIT FAILED: Delivery bill count/sum mismatch or 403 rows remain!");
  }

  console.log(`\nLIVE CUTOVER COMPLETE & VERIFIED!\n`);
  setTimeout(() => process.exit(0), 250);
}

run().catch((err) => {
  console.error("\nFATAL:", err);
  setTimeout(() => process.exit(1), 250);
});
