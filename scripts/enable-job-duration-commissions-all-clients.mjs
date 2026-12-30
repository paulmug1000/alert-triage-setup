/**
 * ============================================================================
 * SWITCH ALL CLIENTS TO JOB-DURATION COMMISSIONS & BACKFILL BTB HISTORICAL 403
 * ============================================================================
 * 1. Updates ALL 16 rows in `tenant_key_info` so
 *    `key_info_extra.commissions.pnlRecognitionMode === "job_duration"`
 *    (preserving `enabled: false` on clients without commissions).
 * 2. On Beyond the Blueprint (`08af3ed1-579d-483f-958e-e8840e33dcd1`):
 *    - Repairs the 5 misaligned seeded instalments (`Rows 108, 117, 152, 154`),
 *      splits Growth Perspective's `Row 117` paid `£275` into Xero's exact `£187`
 *      (`2026-07`) + `£88` (`2026-09`) bills, reverts the 2 falsely double-matched
 *      second-half `Row 117` instalments (`£274.99` each) back to `payable`, and
 *      normalizes seeded `external_bill_id`s to canonical Xero `lineId`s.
 *    - Seeds locked historical `fixed_amount` Commission agreements and locked
 *      `paid` instalments across all 23 historical `Oct 2025 – Nov 2026` Confirmed
 *      jobs (`Rows 43..147`) so Xero `403` costs spread evenly across job dates
 *      and closed Xero months remain £0.00 balanced.
 *    - Ensures `Rascal Ventures` is registered in `externalPayees`.
 * 3. Recalculates & flushes Google Sheet Bridge across all 3 active commission
 *    clients (`Beyond the Blueprint`, `Eleven`, `ANRPR`) and verifies Dashboard
 *    P&L parity (`<= £0.05`) across all 7 P&L lines and 3 financial years.
 *
 * Security & Safety (`AGENTS.md` Rule 15 & Rule 16):
 *   - Strictly READ-ONLY by default (`--dry-run`): zero DB or Google Sheet writes.
 *   - Requires explicit `--apply` flag to mutate live state.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "../services/supabaseClient.js";
import { getPrimaryRawGoogleClients } from "../services/sheetsClient.js";
import { invalidateTenantKeyInfoCache } from "../services/tenantKeyInfoService.js";
import {
  checkAndSyncClientSheetBridge,
  waitForPendingOutboundSheetBridge,
} from "../services/clientSheetBridgeService.js";
import {
  syncClientCommissionsBeforeRecalc,
  reconcileClientContractorCommissionBills,
} from "../services/commissionsService.js";
import { normalizeClientCommissionsConfig } from "../services/commissionsScheduleEngine.js";
import { fetchNativeAllCostTransactions } from "../services/nativeAccountingPullService.js";
import { resolveDirectWriteContext_ } from "../services/relationalWorkspaceCore.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { del2TierCache, invalidatePmaClientCache } from "../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../services/portalDataService.js";

const BTB_CLIENT_ID = "08af3ed1-579d-483f-958e-e8840e33dcd1";
const BTB_CLIENT_NAME = "Beyond the Blueprint";
const BTB_CLIENT_SHEET_ID = "1MNsDQzTSuVylNCL2MUTqLjmQfd1NtkLhWsmrebyyqhE";
const BTB_MASTER_SHEET_ID = "1myVZVUCZ_0OxeZFPkbBQMA1RuE-r0NgqvzhPIgH8pS4";
const BTB_OUTGOING_PROPOSAL_ID = "e64a6e56-870e-4b95-9c5f-cd868d4ae547";

const ELEVEN_CLIENT_ID = "e6851a1c-f35e-40d7-ad64-95313bce3294";
const ELEVEN_CLIENT_NAME = "Eleven";
const ELEVEN_SHEET_ID = "14UO5eBNuV-F7pSiPokcIMT3y63EkppeHQgiTU7eqM1Y";

const ANRPR_CLIENT_ID = "5914639e-2a51-4c2a-aad4-b974a44f9672";
const ANRPR_CLIENT_NAME = "ANRPR";
const ANRPR_SHEET_ID = "1bqfLyBEJFBGzy3yRvZsXFLqSLPWHdM7CsWNjSlvJeuo";

const DASHBOARD_PARITY_ROWS = [9, 12, 13, 16, 18, 26, 30];

// Existing seeded instalments on BtB: canonical Xero lineId mapping + accrual fixes
const SEEDED_INST_FIXES = [
  // Row 104
  { id: "26ee3b52-84fe-4d1b-b574-3a216325cf0b", lineId: "94204409-ea04-42a0-b952-f70a8fe86a37" },
  { id: "4a2281eb-1c15-465c-b377-a85b1fce8c84", lineId: "94204409-ea04-42a0-b952-f70a8fe86a37" },
  { id: "1f60de8d-81a8-4d91-95f6-eb4feb231b55", lineId: "93e5fbfe-1014-456e-b60b-0c8bb855fc0b" },
  { id: "c9f14916-972e-4f59-9011-77bab490fff7", lineId: "93e5fbfe-1014-456e-b60b-0c8bb855fc0b" },
  { id: "1ce5fbe8-d049-451f-a9f6-ebc59033f6e9", lineId: "acc2771f-55fa-4c3e-8179-caeb4ee57eff" },
  // Row 108 (fix Tune In accrual month 2026-05 -> 2026-04)
  { id: "2f3541ad-4710-4221-9d50-bf35a6ae5d13", lineId: "7915e9d0-0892-47a3-8eca-a86a6765e05d", alignScheduledToXero: true },
  { id: "a2a4131f-f6d8-4fc7-8c20-ac77d1ffde61", lineId: "d943424d-783c-4976-99fc-fae89b268f64" },
  // Row 114
  { id: "9cad00d5-28a4-42c0-bd6a-ffd942631036", lineId: "cc622d53-a7d2-42fd-8108-76876b5fe2a2" },
  { id: "e5f7ed1e-abc6-4f8b-a8b4-a2b248dd9d3e", lineId: "4a90ba92-6f28-476e-a10f-88efbad8f35e" },
  { id: "2c57db73-3b4e-4c66-a11d-2f008708a6e3", lineId: "80520763-ef1b-4d48-b076-b626a264f97e" },
  // Row 117 (fix FutureSmart accrual month 2026-09 -> 2026-08)
  { id: "22550745-a0d1-45e0-809e-255711e55a9c", lineId: "dd7d7ba6-598f-435f-afb0-0ae81504e1f2", alignScheduledToXero: true },
  { id: "6dfa5381-df20-429a-9972-490f7e63773c", lineId: "27c7629d-081f-451a-b2a7-8ef6348632a3" },
  // Row 132
  { id: "bba9d369-58cb-4eab-a148-68c744d2d40b", lineId: "a405835b-591a-4c7c-a550-579c6c4f4a84" },
  { id: "ba90f597-9d5b-44ec-a8b9-8e3c2e3f551f", lineId: "a817e73d-0464-4a02-8881-5af8bfceaed7" },
  // Row 149
  { id: "83e4efcb-890f-421d-b0cc-4cf89a581ee8", lineId: "bc305af7-fca7-4115-be03-e42d841038e9" },
  { id: "7fa3d12f-492a-41f7-a0b9-1325cf0175a9", lineId: "a6bcee39-4c74-40f8-927f-bb84aa67e73c" },
  // Row 152 (fix FutureSmart accrual month 2026-09 -> 2026-08)
  { id: "3758afcc-f698-4eea-a277-dd209aab569f", lineId: "4b119dc2-9fed-447b-b652-fa4d92813cc7", alignScheduledToXero: true },
  { id: "b7e7388c-25f9-40a1-98f5-101a1cf777b6", lineId: "8233de26-39f9-4e31-9f37-e53210620bc7" },
  // Row 154 (fix FutureSmart accrual month 2026-09 -> 2026-08)
  { id: "a5855760-065d-496d-a8de-862cef39df62", lineId: "911a9451-bbbf-4ca0-b91b-d46a8d45ccea", alignScheduledToXero: true },
  { id: "9daac2ec-a793-43ae-a93c-0c6e0704d438", lineId: "86d59757-015f-49e0-ad49-7e616490a202" },
  { id: "37489f06-b108-4f75-be6b-e178f0304f92", lineId: "d44cf778-f63b-4f1a-ba03-a8880f1bedf6" },
  { id: "5a2b2b58-6b0b-47ec-8e6e-b42b0c255f70", lineId: "51ff684d-2bae-4fc2-bc3e-e2ad444d5564" },
  { id: "857c0958-e75c-4830-9b01-7f8995b04b9f", lineId: "7d8000c8-a979-4196-b35e-e0b4bbc3a33b" },
  { id: "d229f2c0-28ca-4c4e-a3a7-edde2bfcd30c", lineId: "dee2bde9-0068-48e2-b36b-92634f501943" },
  // Row 167
  { id: "f762be8e-b998-4707-b23b-27bf44bae162", lineId: "6a0d61c3-8463-4402-bb2b-fb482b718031" },
  { id: "079eaee5-aee4-4c0f-9101-350ea61c9db1", lineId: "77f354f3-9dee-48e1-bfbb-3b791382671c" },
  // Row 173
  { id: "be93b147-033c-416f-8a3b-76bc20438612", lineId: "4ef8c392-d9cb-4a34-8945-4c1c9a14c5b0" },
  // Row 175
  { id: "feca6d2d-7b11-407b-875d-354da632fd03", lineId: "ed8fd5c1-6a9c-477c-b06f-9253bc795f0d" },
];

// Two falsely double-matched Row 117 second-half (`Inv 0093`) instalments to revert back to `payable`
const FALSE_DOUBLE_MATCH_REVERTS = [
  { id: "6f878fd5-85c0-4681-88ab-a97db56ef26d", payee: "FutureSmart Media Ltd", expectedAmt: 274.99 },
  { id: "736394b9-9ebe-4412-9ccc-b8d06edd0a05", payee: "Tune In Limited", expectedAmt: 274.99 },
];

// Row 117 Growth Perspective (£275 paid) split into exact Xero lines (£187 + £88)
const R117_GP_SPLIT = {
  commissionId: "d140d30b-773e-467d-9bad-810871516002",
  jobId: "ea7f7147-8ae8-4948-92ef-06cd0d6e3cf3",
  paidInstId: "4820be71-5e56-4656-85b3-cffd23aa901d",
  payableInstId: "9f1c6f16-b616-4fa5-943b-34227a1a4a44",
  line1Id: "267b5e7e-994a-4cba-aab5-137f63dfe3cb", // £187.00 (2026-07-06)
  line2Id: "40e0ed5e-1160-49b4-a9a9-26cfad96372c", // £88.00 (2026-09-08)
};

// 23 Historical Oct 2025 – Nov 2026 Confirmed jobs & exact Xero 403 bill line items
const HISTORICAL_BTB_AGREEMENTS = [
  {
    row: 43,
    jobId: "39b59d50-a2b5-4ee6-aff6-c2e834cebc4f",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "b5e8c27c-f341-4959-bdfa-72204dcc540a", amt: 1375.0 }],
  },
  {
    row: 43,
    jobId: "39b59d50-a2b5-4ee6-aff6-c2e834cebc4f",
    payee: "Charli Kumar",
    lines: [{ lineId: "dd67834f-fccf-4771-b613-32c2b9c082c1", amt: 1375.0 }],
  },
  {
    row: 48,
    jobId: "7b0bfc62-e5bc-4248-9a39-b834e19d97d1",
    payee: "Charli Kumar",
    lines: [{ lineId: "09d19221-c3ca-4159-8856-b3acda17c8dc", amt: 3762.5 }],
  },
  {
    row: 48,
    jobId: "7b0bfc62-e5bc-4248-9a39-b834e19d97d1",
    payee: "FutureSmart Media Ltd",
    lines: [
      { lineId: "3881eeb5-3660-457a-a4b0-ccdbb83b0b37", amt: 2187.5 },
      { lineId: "42509d63-2eda-4017-81a0-9b649a8ffea6", amt: 1575.0 },
    ],
  },
  {
    row: 53,
    jobId: "ef688192-862d-453e-8053-b299828c908d",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "5cf64c1d-5031-43e2-8315-60894c017919", amt: 2750.0 }],
  },
  {
    row: 53,
    jobId: "ef688192-862d-453e-8053-b299828c908d",
    payee: "Charli Kumar",
    lines: [{ lineId: "ec2d5eca-13f1-4ad6-8c9c-8a2e1f9fa0e7", amt: 2750.0 }],
  },
  {
    row: 57,
    jobId: "43d352eb-ffc2-4227-9ad0-169ece229285",
    payee: "Charli Kumar",
    lines: [{ lineId: "6b44326b-0a26-4f64-851d-1d2718e09d50", amt: 2182.03 }],
  },
  {
    row: 57,
    jobId: "43d352eb-ffc2-4227-9ad0-169ece229285",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "b5754e42-a52b-47fb-aeaf-ebaf989a54f0", amt: 2182.03 }],
  },
  {
    row: 61,
    jobId: "2b6c76a8-774e-4f26-9cf4-acd23698389b",
    payee: "Charli Kumar",
    lines: [{ lineId: "2dc38d28-265f-4207-ae55-360dcc48b566", amt: 609.56 }], // Split £1,209.56 combined Xero line
  },
  {
    row: 61,
    jobId: "2b6c76a8-774e-4f26-9cf4-acd23698389b",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "229650fa-9d7e-412c-8c63-7cf432a1d2bd", amt: 609.56 }],
  },
  {
    row: 65,
    jobId: "a2b5611c-28c2-4b5e-ab73-92971a8e68fd",
    payee: "Charli Kumar",
    lines: [{ lineId: "2dc38d28-265f-4207-ae55-360dcc48b566", amt: 600.0 }], // Remaining £600 of £1,209.56 combined line
  },
  {
    row: 65,
    jobId: "a2b5611c-28c2-4b5e-ab73-92971a8e68fd",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "f1367a95-3cf1-499c-ba6c-d277e7fcb243", amt: 600.0 }],
  },
  {
    row: 69,
    jobId: "09360f68-d683-4227-a5e9-4fc8f050c171",
    payee: "Rascal Ventures",
    lines: [{ lineId: "e40aef30-5952-4ad1-97f5-5292777a69d6", amt: 800.0 }],
  },
  {
    row: 71,
    jobId: "35d85fde-3c49-4c98-85c6-ea7353bf8d7e",
    payee: "Tune In Limited",
    lines: [{ lineId: "bbe18a4a-548d-4b64-8020-945454e529f6", amt: 295.0 }],
  },
  {
    row: 71,
    jobId: "35d85fde-3c49-4c98-85c6-ea7353bf8d7e",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "df4c251f-ef65-4edf-a5db-2b18cb8c7bd3", amt: 295.0 }],
  },
  {
    row: 75,
    jobId: "cdb5634d-641d-48b4-9567-de4c89e5c052",
    payee: "Tune In Limited",
    lines: [{ lineId: "0e95efb6-43ab-485f-8761-39d88fabaf54", amt: 250.0 }],
  },
  {
    row: 75,
    jobId: "cdb5634d-641d-48b4-9567-de4c89e5c052",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "171b884a-60bf-480e-80bf-084d0ae654a5", amt: 250.0 }],
  },
  {
    row: 84,
    jobId: "f235da02-4dba-4c3a-b760-5b75099d6a74",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "6e6460ce-42f6-470f-a1fb-61b895cb0a91", amt: 120.31 }],
  },
  {
    row: 84,
    jobId: "f235da02-4dba-4c3a-b760-5b75099d6a74",
    payee: "Tune In Limited",
    lines: [{ lineId: "d9766163-9d04-492f-be77-15288a0c9d42", amt: 120.31 }],
  },
  {
    row: 86,
    jobId: "f602c436-6dcf-4b5e-b000-57cacfb47ebf",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "8f8b3ec2-1577-49ac-a77e-f8b6d9ae2722", amt: 1500.0 }],
  },
  {
    row: 86,
    jobId: "f602c436-6dcf-4b5e-b000-57cacfb47ebf",
    payee: "Tune In Limited",
    lines: [{ lineId: "a88f57f6-9a19-4e37-bdb7-4672a4d3f064", amt: 1500.0 }],
  },
  {
    row: 91,
    jobId: "38204bc8-9b25-4d62-8a9f-126d7c5f5c21",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "74301fa4-02f7-4a8c-86d4-ca7d58370ebd", amt: 1065.63 }],
  },
  {
    row: 91,
    jobId: "38204bc8-9b25-4d62-8a9f-126d7c5f5c21",
    payee: "Tune In Limited",
    lines: [{ lineId: "ca801ae8-e2c6-4482-972b-731ca0260261", amt: 1065.63 }],
  },
  {
    row: 97,
    jobId: "347e7bea-b0ca-4078-b0fe-2aaf99c90594",
    payee: "Tune In Limited",
    lines: [{ lineId: "5c27a8b6-8238-44d2-ba69-5a11effdf49f", amt: 137.5 }],
  },
  {
    row: 97,
    jobId: "347e7bea-b0ca-4078-b0fe-2aaf99c90594",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "bb4317b7-7d7f-4d0e-a1f6-d6e816bcdacd", amt: 137.5 }],
  },
  {
    row: 99,
    jobId: "1c746733-ae67-4bec-b6eb-8a8d924c2b34",
    payee: "Tune In Limited",
    lines: [{ lineId: "bf23f204-5227-4f38-95d4-1dfb097b93c9", amt: 147.5 }],
  },
  {
    row: 99,
    jobId: "1c746733-ae67-4bec-b6eb-8a8d924c2b34",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "50709de1-e679-4696-8594-f658806b4553", amt: 147.5 }],
  },
  {
    row: 111,
    jobId: "d55e438d-ba59-4604-9be4-d611088ff2a8",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "32fdebe2-e4f5-4035-bb21-a52da8cfce07", amt: 1125.0 }],
  },
  {
    row: 111,
    jobId: "d55e438d-ba59-4604-9be4-d611088ff2a8",
    payee: "Tune In Limited",
    lines: [{ lineId: "f725e61f-0a57-4e56-a8eb-5fa2bfd2eae2", amt: 1125.0 }],
  },
  {
    row: 121,
    jobId: "3c9ff622-117b-404f-ba76-19fdac5610f8",
    payee: "Tune In Limited",
    lines: [{ lineId: "2effcc5e-a1db-4359-9548-713632faaee1", amt: 1375.0 }],
  },
  {
    row: 121,
    jobId: "3c9ff622-117b-404f-ba76-19fdac5610f8",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "3d720b35-34f8-4e67-b51c-071f64a045d4", amt: 1375.0 }],
  },
  {
    row: 125,
    jobId: "b5c0c72c-0fb6-42f3-a514-291671498d55",
    payee: "FutureSmart Media Ltd",
    lines: [
      { lineId: "1e4e008d-e6ce-4c61-a1d5-0edf13c096c3", amt: 350.0 },
      { lineId: "1fe810cc-29ec-4a43-a46f-ca047dddb1eb", amt: 175.0 },
    ],
  },
  {
    row: 129,
    jobId: "5f9ce8e6-8c9f-4d4f-afce-34daa2d2063f",
    payee: "FutureSmart Media Ltd",
    lines: [
      { lineId: "3e65dd35-3d64-4064-9f02-dac487acee71", amt: 175.0 },
      { lineId: "cb5ba29e-e9ea-4dea-b617-db0482c24dec", amt: -58.33 },
    ],
  },
  {
    row: 137,
    jobId: "cf90ef2b-f710-4f3f-8550-de517cf8c5f8",
    payee: "FutureSmart Media Ltd",
    lines: [{ lineId: "36781003-013a-49ef-9042-4495aeb1368c", amt: 450.0 }],
  },
  {
    row: 138,
    jobId: "d16aaf2f-3626-498d-a7ea-707114303dc5",
    payee: "Rascal Ventures",
    lines: [{ lineId: "d58e8e0d-370d-4e60-afdd-6c5ae143f631", amt: 2166.0 }],
  },
  {
    row: 138,
    jobId: "d16aaf2f-3626-498d-a7ea-707114303dc5",
    payee: "Tune In Limited",
    lines: [{ lineId: "c7b714ed-d6b3-48a7-a6b9-9f3a37aa8daa", amt: 668.0 }],
  },
  {
    row: 141,
    jobId: "696cc5be-a221-4e92-aee5-9f382f2ee84a",
    payee: "Tune In Limited",
    lines: [
      { lineId: "0d9324ae-5eba-4ce2-9906-7fc50af19a79", amt: 1375.0 },
      { lineId: "2a0881c3-93ad-4c30-8e88-af9239544ef5", amt: 1375.0 },
    ],
  },
  {
    row: 143,
    jobId: "452bb358-6a0d-4e9e-8ecf-250ee305fbdd",
    payee: "Rascal Ventures",
    lines: [{ lineId: "3e470cba-a2d8-47ea-911a-5193cdd409ce", amt: 150.0 }],
  },
  {
    row: 147,
    jobId: "fbf1062c-b4bf-4738-a61c-3c3e924aecc3",
    payee: "FutureSmart Media Ltd",
    lines: [
      { lineId: "7e4dd12c-010b-408f-b102-a87fe8aaa3e0", amt: 350.0 },
      { lineId: "54315c39-9f7b-41fa-a47b-141409239ae3", amt: -55.0 },
    ],
  },
];

function round2(n) {
  const num = Number(n) || 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function fmtMoney(n) {
  const v = round2(n);
  return `${v < 0 ? "-" : ""}£${Math.abs(v).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

async function verifyClientDashboardParity(liveSb, rawSheets, { clientId, clientName, sheetId, labelFy = ["FY1", "FY2", "FY3"] }) {
  if (!sheetId) {
    console.log(`  [${clientName}] Skipping sheet parity check (no client sheet ID).`);
    return { ok: true, skippedSheet: true };
  }
  const [stmtsRes, dashSheetRes] = await Promise.all([
    liveSb
      .from("pulse_financial_statements")
      .select("row_index, line_label, fy1_total, fy2_total, fy3_total")
      .eq("client_id", clientId)
      .eq("statement_type", "dashboard")
      .in("row_index", DASHBOARD_PARITY_ROWS)
      .order("row_index"),
    rawSheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: "Dashboard!T1:AX31",
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
  ]);
  if (stmtsRes.error) throw new Error(`Failed loading statements for ${clientName}: ${stmtsRes.error.message}`);
  const dashRows = dashSheetRes.data?.values || [];
  const colT = 0;
  const colAI = 15;
  const colAX = 30;
  const failures = [];
  console.log(`\n  --- ${clientName} Dashboard Pulse vs Sheet Parity ---`);
  for (const st of stmtsRes.data || []) {
    const sheetRow = dashRows[st.row_index - 1] || [];
    const s1 = round2(sheetRow[colT]);
    const s2 = round2(sheetRow[colAI]);
    const s3 = round2(sheetRow[colAX]);
    const p1 = round2(st.fy1_total);
    const p2 = round2(st.fy2_total);
    const p3 = round2(st.fy3_total);
    console.log(
      `    R${st.row_index} ${st.line_label}: ` +
        `${labelFy[0]} P=${fmtMoney(p1)}/S=${fmtMoney(s1)} | ` +
        `${labelFy[1]} P=${fmtMoney(p2)}/S=${fmtMoney(s2)} | ` +
        `${labelFy[2]} P=${fmtMoney(p3)}/S=${fmtMoney(s3)}`
    );
    if (Math.abs(p1 - s1) > 0.05 || Math.abs(p2 - s2) > 0.05 || Math.abs(p3 - s3) > 0.05) {
      failures.push(`R${st.row_index} ${st.line_label}: (${p1}/${p2}/${p3}) vs (${s1}/${s2}/${s3})`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`${clientName} Dashboard parity failed:\n  - ${failures.join("\n  - ")}`);
  }
  return { ok: true };
}

async function run() {
  const applyMode = new Set(process.argv.slice(2)).has("--apply");
  if (!isSupabaseConfigured()) throw new Error("Supabase environment variables are not configured.");

  const liveSb = getSupabaseAdmin();
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) throw new Error("Google Sheets service account client unavailable.");

  console.log(`\n========================================================================`);
  console.log(`Switch All Clients -> Job-Duration Commissions & BtB Backfill (${applyMode ? "LIVE --apply" : "READ-ONLY --dry-run"})`);
  console.log(`========================================================================`);

  // --------------------------------------------------------------------------
  // STEP 1: Switch all tenant_key_info rows to pnlRecognitionMode = "job_duration"
  // --------------------------------------------------------------------------
  const { data: allTkiRows, error: tkiErr } = await fetchAllPagedRows(() =>
    liveSb.from("tenant_key_info").select("client_id, client_name, key_info_extra").order("client_name")
  );
  if (tkiErr) throw new Error(`Failed loading tenant_key_info: ${tkiErr.message}`);

  console.log(`\n[1] Updating pnlRecognitionMode = "job_duration" across ${allTkiRows.length} tenant_key_info rows:`);
  const tkiUpdates = [];
  for (const row of allTkiRows) {
    const rawExtra =
      row.key_info_extra && typeof row.key_info_extra === "object" && !Array.isArray(row.key_info_extra)
        ? { ...row.key_info_extra }
        : {};
    const prevComm =
      rawExtra.commissions && typeof rawExtra.commissions === "object" && !Array.isArray(rawExtra.commissions)
        ? { ...rawExtra.commissions }
        : null;
    const keepEnabled = prevComm ? prevComm.enabled !== false : false;
    const nextPayees =
      row.client_id === BTB_CLIENT_ID
        ? (() => {
            const list = Array.isArray(prevComm?.externalPayees) ? [...prevComm.externalPayees] : [];
            if (!list.some((ep) => String(ep?.name || "").toLowerCase().includes("rascal"))) {
              list.push({
                id: "ext_rascal_ventures",
                name: "Rascal Ventures",
                vatApplicable: "Yes",
                defaultCostType: "delivery",
              });
            }
            return list;
          })()
        : prevComm?.externalPayees;

    const nextComm = normalizeClientCommissionsConfig({
      ...(prevComm || {}),
      enabled: keepEnabled,
      ...(nextPayees ? { externalPayees: nextPayees } : {}),
      pnlRecognitionMode: "job_duration",
    });

    const prevMode = prevComm?.pnlRecognitionMode || "(unset)";
    const needsPayeePatch =
      row.client_id === BTB_CLIENT_ID &&
      JSON.stringify(prevComm?.externalPayees || []) !== JSON.stringify(nextComm.externalPayees);
    const needsWrite =
      !prevComm || prevComm.pnlRecognitionMode !== "job_duration" || needsPayeePatch;

    console.log(
      `  - ${row.client_name}: enabled=${nextComm.enabled}, mode ${prevMode} -> ${nextComm.pnlRecognitionMode}` +
        (needsWrite ? " [UPDATE]" : " [OK]")
    );
    if (needsWrite) {
      tkiUpdates.push({
        clientId: row.client_id,
        clientName: row.client_name,
        nextExtra: { ...rawExtra, commissions: nextComm },
      });
    }
  }

  // --------------------------------------------------------------------------
  // STEP 2: Fetch Live Xero 403 Lines & Inspect Beyond the Blueprint DB State
  // --------------------------------------------------------------------------
  console.log(`\n[2] Fetching live Xero 403 bills & Beyond the Blueprint commissions state...`);
  const ctx = await resolveDirectWriteContext_({
    spreadsheetId: BTB_CLIENT_SHEET_ID,
    clientName: BTB_CLIENT_NAME,
  });
  ctx.masterSheetId = BTB_MASTER_SHEET_ID;
  const [xeroRes1, xeroRes2, btbJobsRes, btbAgrsRes, btbInstsRes, btbOut153Res] = await Promise.all([
    fetchNativeAllCostTransactions(ctx, { nowDate: new Date("2025-12-01T00:00:00Z") }),
    fetchNativeAllCostTransactions(ctx),
    fetchAllPagedRows(() =>
      liveSb
        .from("pulse_jobs")
        .select("id, sheet_row_num, customer_name, job_name, tab_type")
        .eq("client_id", BTB_CLIENT_ID)
        .eq("tab_type", "confirmed").order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      liveSb.from("pulse_job_commissions").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      liveSb.from("pulse_job_commission_instalments").select("*").eq("client_id", BTB_CLIENT_ID).order("id", { ascending: true })
    ),
    liveSb
      .from("pulse_outgoing_items")
      .select("monthly_ym_amounts, fy_totals")
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", BTB_OUTGOING_PROPOSAL_ID)
      .single(),
  ]);

  if (btbJobsRes?.error) throw new Error(`Failed loading BTB pulse_jobs: ${btbJobsRes.error.message || btbJobsRes.error}`);
  if (btbAgrsRes?.error) throw new Error(`Failed loading BTB pulse_job_commissions: ${btbAgrsRes.error.message || btbAgrsRes.error}`);
  if (btbInstsRes?.error) throw new Error(`Failed loading BTB pulse_job_commission_instalments: ${btbInstsRes.error.message || btbInstsRes.error}`);
  if (btbOut153Res?.error) throw new Error(`Failed loading BTB proposal outgoing item: ${btbOut153Res.error.message || btbOut153Res.error}`);

  const rawLiveExpenses = [];
  const seenExpenseKeys = new Set();
  for (const r of [...(xeroRes1.rows || []), ...(xeroRes2.rows || [])]) {
    if (!Array.isArray(r)) continue;
    const k = `${String(r[8] || "")}\0${String(r[0] || "")}\0${String(r[2] || "")}`;
    if (!seenExpenseKeys.has(k)) {
      seenExpenseKeys.add(k);
      rawLiveExpenses.push(r);
    }
  }

  const xero403ByLineId = new Map();
  const xero403YmByMonth = {};
  for (const r of rawLiveExpenses) {
    if (!String(r[6] || "").trim().startsWith("403")) continue;
    const dt = String(r[0] || "").slice(0, 10);
    const ym = dt.slice(0, 7);
    const net = round2(r[2]);
    const paid = String(r[9] || "").slice(0, 10);
    const invRef = String(r[5] || "").trim();
    const status = String(r[7] || "").trim();
    const lineId = String(r[8] || "").trim();
    const desc = String(r[1] || "").trim();
    xero403ByLineId.set(lineId, { dt, ym, net, paid, invRef, status, lineId, desc });
    if (dt >= "2025-10-01" && dt <= "2026-12-31") {
      xero403YmByMonth[ym] = round2((xero403YmByMonth[ym] || 0) + net);
    }
  }

  console.log(`  Unique Xero 403 lines mapped: ${xero403ByLineId.size}`);
  const btbJobsById = new Map((btbJobsRes.data || []).map((j) => [j.id, j]));
  const btbAgrs = btbAgrsRes.data || [];
  const btbInsts = btbInstsRes.data || [];
  const btbInstById = new Map(btbInsts.map((i) => [i.id, i]));

  // Verify all required Xero lineIds exist before planning edits
  const requireLine = (lineId) => {
    const rec = xero403ByLineId.get(lineId);
    if (!rec) throw new Error(`PRE-FLIGHT ABORT: Missing Xero 403 lineId ${lineId}`);
    return rec;
  };
  for (const fix of SEEDED_INST_FIXES) requireLine(fix.lineId);
  requireLine(R117_GP_SPLIT.line1Id);
  requireLine(R117_GP_SPLIT.line2Id);
  for (const spec of HISTORICAL_BTB_AGREEMENTS) {
    if (!btbJobsById.has(spec.jobId)) {
      throw new Error(`PRE-FLIGHT ABORT: Missing Confirmed job ${spec.jobId} (Row ${spec.row})`);
    }
    for (const ln of spec.lines) requireLine(ln.lineId);
  }

  // Compute simulated final paid/invoiced sum by scheduled_ym (`2025-10`..`2026-12`) to verify £0.00 balance
  const simInstById = new Map(btbInsts.map((i) => [i.id, { ...i }]));
  const plannedSeededUpdates = [];
  for (const rev of FALSE_DOUBLE_MATCH_REVERTS) {
    const cur = simInstById.get(rev.id);
    if (cur && cur.status === "paid" && Math.abs(Number(cur.effective_amount) - rev.expectedAmt) < 0.02) {
      const patch = {
        status: "payable",
        scheduled_ym: "2026-09",
        is_manual_override: false,
        override_ym: "",
        paid_date: "",
        paid_month_ym: "",
        external_bill_id: "",
        accounting_direct_cost_id: null,
      };
      Object.assign(simInstById.get(rev.id), patch);
      plannedSeededUpdates.push({ id: rev.id, reason: `Revert false Inv 0093 double-match (${rev.payee})`, patch });
    }
  }

  const r117GpPaid = simInstById.get(R117_GP_SPLIT.paidInstId);
  let planSplitR117Gp = false;
  if (r117GpPaid && round2(r117GpPaid.effective_amount) === 275) {
    planSplitR117Gp = true;
    const x1 = requireLine(R117_GP_SPLIT.line1Id);
    const x2 = requireLine(R117_GP_SPLIT.line2Id);
    Object.assign(simInstById.get(R117_GP_SPLIT.paidInstId), {
      unweighted_amount: x1.net,
      effective_amount: x1.net,
      override_amount: x1.net,
      scheduled_ym: x1.ym,
      override_ym: x1.ym,
      is_manual_override: true,
      trigger_date: x1.dt,
      payment_date: x1.paid || x1.dt,
      paid_date: x1.paid || x1.dt,
      paid_month_ym: (x1.paid || x1.dt).slice(0, 7),
      external_bill_id: x1.lineId,
    });
    simInstById.set("sim-r117-gp-split-2", {
      id: "sim-r117-gp-split-2",
      commission_id: R117_GP_SPLIT.commissionId,
      job_id: R117_GP_SPLIT.jobId,
      instalment_index: 1,
      status: "paid",
      unweighted_amount: x2.net,
      effective_amount: x2.net,
      scheduled_ym: x2.ym,
      paid_date: x2.paid || x2.dt,
      paid_month_ym: (x2.paid || x2.dt).slice(0, 7),
      external_bill_id: x2.lineId,
    });
  }

  for (const fix of SEEDED_INST_FIXES) {
    const cur = simInstById.get(fix.id);
    if (!cur) continue;
    const xl = requireLine(fix.lineId);
    const patch = {};
    if (cur.external_bill_id !== xl.lineId) patch.external_bill_id = xl.lineId;
    if (fix.alignScheduledToXero && cur.scheduled_ym !== xl.ym) {
      patch.scheduled_ym = xl.ym;
      patch.override_ym = xl.ym;
      patch.is_manual_override = true;
    }
    if (xl.status === "PAID" && cur.status === "paid" && xl.paid) {
      const paidYm = xl.paid.slice(0, 7);
      if (cur.paid_date !== xl.paid) patch.paid_date = xl.paid;
      if (cur.paid_month_ym !== paidYm) patch.paid_month_ym = paidYm;
    }
    if (Object.keys(patch).length > 0) {
      Object.assign(cur, patch);
      plannedSeededUpdates.push({
        id: fix.id,
        reason: fix.alignScheduledToXero ? `Align scheduled_ym -> ${xl.ym} & link Xero lineId` : `Normalize Xero lineId`,
        patch,
      });
    }
  }

  const existingAgrByJobPayee = new Map(
    btbAgrs.map((a) => [`${a.job_id}:${String(a.payee_display_name || "").trim().toLowerCase()}`, a])
  );
  const plannedHistoricalInserts = [];
  for (const spec of HISTORICAL_BTB_AGREEMENTS) {
    const key = `${spec.jobId}:${spec.payee.trim().toLowerCase()}`;
    if (existingAgrByJobPayee.has(key)) continue;
    const fixedAmt = round2(spec.lines.reduce((s, l) => s + l.amt, 0));
    plannedHistoricalInserts.push({ ...spec, fixedAmt });
    spec.lines.forEach((ln, idx) => {
      const xl = requireLine(ln.lineId);
      simInstById.set(`sim-hist-${spec.row}-${spec.payee}-${idx}`, {
        status: xl.status === "PAID" ? "paid" : "invoiced",
        effective_amount: round2(ln.amt),
        scheduled_ym: xl.ym,
      });
    });
  }

  const simulatedByYm = {};
  for (const inst of simInstById.values()) {
    if (inst.status !== "paid" && inst.status !== "invoiced") continue;
    if (inst.scheduled_ym >= "2025-10" && inst.scheduled_ym <= "2026-12") {
      simulatedByYm[inst.scheduled_ym] = round2((simulatedByYm[inst.scheduled_ym] || 0) + round2(inst.effective_amount));
    }
  }

  console.log(`\n  Planned seeded instalment updates: ${plannedSeededUpdates.length}${planSplitR117Gp ? " + Row 117 GP £275 -> £187 + £88 split" : ""}`);
  console.log(`  Planned new historical agreements: ${plannedHistoricalInserts.length} across 23 Confirmed jobs`);
  console.log(`\n  Monthly 403 Balance Check (Paid/Invoiced Commission Instalments by scheduled_ym vs Xero 403 / Row 153):`);
  const checkYms = [...new Set([...Object.keys(xero403YmByMonth), ...Object.keys(simulatedByYm)])].sort();
  let mismatchCount = 0;
  for (const ym of checkYms) {
    const xAmt = round2(xero403YmByMonth[ym] || 0);
    const iAmt = round2(simulatedByYm[ym] || 0);
    const diff = round2(iAmt - xAmt);
    const r153Amt = round2(btbOut153Res.data?.monthly_ym_amounts?.[ym] || 0);
    if (Math.abs(diff) > 0.05) mismatchCount++;
    console.log(
      `    ${ym}: Instalments=${fmtMoney(iAmt)} | Xero403=${fmtMoney(xAmt)} | Diff=${fmtMoney(diff)}` +
        (ym <= "2026-11" ? ` | Row153=${fmtMoney(r153Amt)}` : ` (open forecast month)`)
    );
  }
  if (mismatchCount > 0) {
    throw new Error(`PRE-FLIGHT ABORT: ${mismatchCount} months have Instalments != Xero403 (> £0.05).`);
  }

  if (!applyMode) {
    console.log(`\n[DRY RUN COMPLETE] Zero writes performed. Re-run with --apply to execute.`);
    setTimeout(() => process.exit(0), 250);
    return;
  }

  // --------------------------------------------------------------------------
  // STEP 3: APPLY MUTATIONS
  // --------------------------------------------------------------------------
  console.log(`\n[3] Applying tenant_key_info updates (${tkiUpdates.length} rows)...`);
  for (const u of tkiUpdates) {
    const { error: upErr } = await liveSb
      .from("tenant_key_info")
      .update({ key_info_extra: u.nextExtra })
      .eq("client_id", u.clientId);
    if (upErr) throw new Error(`Failed updating tenant_key_info for ${u.clientName}: ${upErr.message}`);
  }
  invalidateTenantKeyInfoCache();

  console.log(`\n[4] Applying BtB seeded instalment fixes & Row 117 GP split...`);
  if (planSplitR117Gp) {
    const x1 = requireLine(R117_GP_SPLIT.line1Id);
    const x2 = requireLine(R117_GP_SPLIT.line2Id);
    const { error: idxErr } = await liveSb
      .from("pulse_job_commission_instalments")
      .update({ instalment_index: 2 })
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", R117_GP_SPLIT.payableInstId);
    if (idxErr) throw new Error(`Failed bumping Row 117 GP payable instalment_index: ${idxErr.message}`);

    const { error: p1Err } = await liveSb
      .from("pulse_job_commission_instalments")
      .update({
        unweighted_amount: x1.net,
        effective_amount: x1.net,
        override_amount: x1.net,
        scheduled_ym: x1.ym,
        override_ym: x1.ym,
        is_manual_override: true,
        trigger_date: x1.dt,
        payment_date: x1.paid || x1.dt,
        paid_date: x1.paid || x1.dt,
        paid_month_ym: (x1.paid || x1.dt).slice(0, 7),
        external_bill_id: x1.lineId,
        description: "Growth Perspective Ltd — Transform UK — Domains team way forward (1st 50% Jul 26)",
      })
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", R117_GP_SPLIT.paidInstId);
    if (p1Err) throw new Error(`Failed updating Row 117 GP first £187 slice: ${p1Err.message}`);

    const { error: p2Err } = await liveSb.from("pulse_job_commission_instalments").insert({
      client_id: BTB_CLIENT_ID,
      client_name: BTB_CLIENT_NAME,
      commission_id: R117_GP_SPLIT.commissionId,
      job_id: R117_GP_SPLIT.jobId,
      instalment_index: 1,
      status: "paid",
      trigger_date: x2.dt,
      scheduled_ym: x2.ym,
      payment_date: x2.paid || x2.dt,
      unweighted_amount: x2.net,
      likelihood_pct: 1,
      effective_amount: x2.net,
      is_manual_override: true,
      override_ym: x2.ym,
      override_payment_date: x2.paid || x2.dt,
      override_amount: x2.net,
      paid_date: x2.paid || x2.dt,
      paid_month_ym: (x2.paid || x2.dt).slice(0, 7),
      external_bill_id: x2.lineId,
      description: "Growth Perspective Ltd — Transform UK — Domains team way forward (1st 50% Sep 26)",
    });
    if (p2Err) throw new Error(`Failed inserting Row 117 GP £88 slice: ${p2Err.message}`);
    console.log(`  Split Row 117 Growth Perspective £275 -> £187 (2026-07) + £88 (2026-09).`);
  }

  for (const upd of plannedSeededUpdates) {
    const { error: sErr } = await liveSb
      .from("pulse_job_commission_instalments")
      .update(upd.patch)
      .eq("client_id", BTB_CLIENT_ID)
      .eq("id", upd.id);
    if (sErr) throw new Error(`Failed updating seeded instalment ${upd.id}: ${sErr.message}`);
  }

  console.log(`\n[5] Seeding ${plannedHistoricalInserts.length} locked historical agreements & paid instalments...`);
  for (const spec of plannedHistoricalInserts) {
    const job = btbJobsById.get(spec.jobId);
    const { data: insAgr, error: agrInsErr } = await liveSb
      .from("pulse_job_commissions")
      .insert({
        client_id: BTB_CLIENT_ID,
        client_name: BTB_CLIENT_NAME,
        job_id: spec.jobId,
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: BTB_OUTGOING_PROPOSAL_ID,
        payee_display_name: spec.payee,
        calc_basis: "fixed_amount",
        rate_pct: 0,
        fixed_amount: spec.fixedAmt,
        payment_trigger: "on_client_invoice",
        spread_months: 1,
        spread_anchor: "confirmation",
        retainer_duration_mode: "ongoing",
        timing_override_mode: "inherit",
        source: "manual",
        crm_locked: true,
        notes: "Historical Xero 403 win fee backfilled for job-duration P&L phasing",
        created_by: "migration:enable-job-duration-commissions-all-clients",
      })
      .select("id")
      .single();
    if (agrInsErr) throw new Error(`Failed inserting historical agreement Row ${spec.row} (${spec.payee}): ${agrInsErr.message}`);

    const instPayloads = spec.lines.map((ln, idx) => {
      const xl = requireLine(ln.lineId);
      const isPaid = xl.status === "PAID" || Boolean(xl.paid);
      const paidYmd = isPaid ? xl.paid || xl.dt : "";
      const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";
      return {
        client_id: BTB_CLIENT_ID,
        client_name: BTB_CLIENT_NAME,
        commission_id: insAgr.id,
        job_id: spec.jobId,
        instalment_index: idx,
        status: isPaid ? "paid" : "invoiced",
        trigger_date: xl.dt,
        scheduled_ym: xl.ym,
        payment_date: paidYmd || xl.dt,
        unweighted_amount: round2(ln.amt),
        likelihood_pct: 1,
        effective_amount: round2(ln.amt),
        is_manual_override: true,
        override_ym: xl.ym,
        override_payment_date: paidYmd || xl.dt,
        override_amount: round2(ln.amt),
        paid_date: paidYmd,
        paid_month_ym: paidYm,
        external_bill_id: xl.lineId,
        description: `${spec.payee} — ${job.customer_name || ""} — ${job.job_name || ""} (${xl.invRef || xl.dt})`.slice(0, 240),
      };
    });
    const { error: instInsErr } = await liveSb
      .from("pulse_job_commission_instalments")
      .insert(instPayloads);
    if (instInsErr) throw new Error(`Failed inserting historical instalments Row ${spec.row} (${spec.payee}): ${instInsErr.message}`);
  }

  // Verify Xero dry-run reconciler on BtB produces 0 false double-matches
  const dryBillMatch = await reconcileClientContractorCommissionBills({
    clientId: BTB_CLIENT_ID,
    clientName: BTB_CLIENT_NAME,
    liveExpenseTransactions: rawLiveExpenses,
    dryRun: true,
    supabase: liveSb,
  });
  console.log(`\n  BtB post-seed Xero bill dry-run match count: ${dryBillMatch.matchedCount}`);
  if (dryBillMatch.matchedCount > 0) {
    console.log("  Unexpected matches:", dryBillMatch.logs);
    throw new Error(`POST-SEED ABORT: reconcileClientContractorCommissionBills matched ${dryBillMatch.matchedCount} bills unexpectedly.`);
  }

  // --------------------------------------------------------------------------
  // STEP 6: Recalculate, Flush Sheet Bridge, & Verify Parity on Active Clients
  // --------------------------------------------------------------------------
  const activeClients = [
    { clientId: BTB_CLIENT_ID, clientName: BTB_CLIENT_NAME, sheetId: BTB_CLIENT_SHEET_ID, labelFy: ["FY25", "FY26", "FY27"] },
    { clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME, sheetId: ELEVEN_SHEET_ID, labelFy: ["FY26", "FY27", "FY28"] },
    { clientId: ANRPR_CLIENT_ID, clientName: ANRPR_CLIENT_NAME, sheetId: ANRPR_SHEET_ID, labelFy: ["FY1", "FY2", "FY3"] },
  ];

  for (const c of activeClients) {
    console.log(`\n[6] Syncing Commissions + Recalculating + Bridge Sync for ${c.clientName}...`);
    await syncClientCommissionsBeforeRecalc(liveSb, c.clientId, { clientName: c.clientName });
    await recalculateClientPureRelational({
      clientId: c.clientId,
      clientName: c.clientName,
      persist: true,
      forceRefreshHeaders: true,
    });
    await del2TierCache(`pma:commissions:${c.clientId}`);
    await Promise.all([
      invalidateTenantKeyInfoCache(c.clientId),
      invalidatePmaClientCache(c.sheetId || c.clientId, null, ["all"]),
    ]);
    clearPortalFeatureFlagsMemoryCache(c.clientId);

    if (c.sheetId) {
      const bridgeRes = await checkAndSyncClientSheetBridge(c.clientName, { direction: "both", force: true });
      await waitForPendingOutboundSheetBridge(c.clientName);
      console.log(`  Bridge sync result (${c.clientName}):`, {
        inboundChanged: Boolean(bridgeRes?.inboundChanged),
        outboundChanged: Boolean(bridgeRes?.outboundChanged),
        conflicts: bridgeRes?.conflicts?.length || 0,
      });
      if (bridgeRes?.inboundChanged) {
        await recalculateClientPureRelational({
          clientId: c.clientId,
          clientName: c.clientName,
          persist: true,
          forceRefreshHeaders: true,
        });
      }
      await verifyClientDashboardParity(liveSb, rawSheets, c);
    }
  }

  // Confirm BtB Commission phasing row claimed an actual sheet_row_num and print summary
  const { data: phRowsAfter } = await liveSb
    .from("pulse_outgoing_items")
    .select("id, sheet_row_num, name, monthly_ym_amounts, fy_totals")
    .eq("client_id", BTB_CLIENT_ID)
    .ilike("name", "%Commission phasing%")
    .limit(100);
  console.log(`\n[7] Beyond the Blueprint Commission phasing rows:`, JSON.stringify(phRowsAfter, null, 2));

  console.log(`\nALL CLIENTS SWITCHED TO JOB-DURATION & BTB BACKFILL COMPLETE!\n`);
  setTimeout(() => process.exit(0), 250);
}

run().catch((err) => {
  console.error("\nFATAL:", err);
  setTimeout(() => process.exit(1), 250);
});
