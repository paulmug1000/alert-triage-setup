/**
 * ============================================================================
 * PULSE: CANONICAL INVOICE REFS, LINE ALLOCATIONS & RETIRE "LINES" MODE CLI
 * ============================================================================
 * Audits (default `--dry-run`) and optionally migrates (`--apply`) active
 * tenants to the unified invoice architecture:
 *   1. Retires `invoice_method = "Lines"` in favour of `"Whole"` canonical
 *      documents (preserving `automation_config.invoiceNumberFormatting` as
 *      the display rule while setting `inv_app_list_meta.headerRows[0][5]`
 *      to `"Full"`).
 *   2. Upgrades `pulse_job_invoices.invoice_ref` from stripped/display or
 *      `-1`/`-2` suffixed strings to canonical `accounting_invoices.invoice_number`.
 *   3. Backfills `pulse_job_invoices.accounting_invoice_id` FK links.
 *   4. Backfills `pulse_job_invoices.accounting_line_ids` (Migration 0069)
 *      using `-<ordinal>` suffixes on legacy `"Lines"` tenants or exact line
 *      amount/ordinal matching on `"Whole"` tenants.
 *   5. In `--dry-run` (100% read-only, zero DB/Redis/Sheet writes):
 *      - Fetches live QuickBooks `"Whole"` preview (`persistToDb: false`) for
 *        legacy `"Lines"` tenants (`ANRPR`, `Thrive Recruitment Marketing`).
 *      - Simulates before-vs-after pure-relational Dashboard/P&L/Cashflow/VAT,
 *        Commission instalments, and 13-week rolling cashflow inflows.
 *      - Simulates before-vs-after `InvComp` invoice discrepancies and ALL
 *        proactive checks (`runRelationalProactiveChecksForClient`), plus
 *        handled/ignored `alert_memory` & `pulse_alerts` continuity rehashing.
 *
 * Security & Safety (`AGENTS.md` Rules 15, 16):
 *   - Strictly defaults to `--dry-run` (zero DB/Sheet mutations).
 *   - Refuses `--apply` until Migration 0069 (`accounting_line_ids`) is applied.
 *   - Refuses `--apply` if any financial delta or new false/resurfaced alert
 *     is detected (unless `--allow-deltas` is explicitly supplied).
 *   - Uses `fetchAllPagedRows` for all high-volume tables.
 *   - Never references retired table `pulse_master_sync_configs`.
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/migrate-canonical-invoices-and-retire-lines.mjs --dry-run
 *   node --env-file=.env.local scripts/migrate-canonical-invoices-and-retire-lines.mjs --dry-run --client "Thrive Recruitment Marketing"
 *   node --env-file=.env.local scripts/migrate-canonical-invoices-and-retire-lines.mjs --apply --client "APPTEST"
 * ============================================================================
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo } from "../services/tenantKeyInfoService.js";
import { loadTenantConnectorConfig, patchTenantConnectorConfig } from "../services/stage6SchemaStatus.js";
import {
  checkInvoiceLineAllocationsSchemaStatus,
  extractJobInvoiceLineIds,
  buildJobInvoiceLineIdsDbPatch,
  normalizeInvoiceLineIds,
} from "../services/invoiceLineAllocationsSchemaStatus.js";
import { resolveCanonicalInvoiceMatch } from "../services/sharedHelpers.js";
import { pullNativeAccountingInvoices } from "../services/nativeAccountingPullService.js";
import {
  buildMasterComparisonSeedGridsFromBundle,
  parseInvFromAppGrid,
} from "../services/relationalMasterService.js";
import {
  computeAndPersistRelationalDiscrepancies,
  evaluateRelationalInvDomain,
} from "../services/relationalComparisonEngine.js";
import {
  DAG_VECTORS_VERSION,
  loadPureRelationalInputs,
  recalculateClientPureRelational,
  runPureRelationalCalculation,
} from "../services/calcEngine/pureRelationalCalcEngine.js";
import {
  generateCommissionInstalments,
  getTodayLondonYmd,
  normalizeClientCommissionsConfig,
} from "../services/commissionsScheduleEngine.js";
import { extractUpcomingUnpaidInvoices } from "../services/weeklyCashflowEngine.js";
import { resolveExpectedPaymentDateMode } from "../utils/invoicePaymentDateEngine.js";
import {
  buildInvCompCandidatesAndActiveRefs_,
  preloadClientRelationalProactiveBundle,
  runRelationalProactiveChecksForClient,
} from "../services/relationalProactiveService.js";
import { loadIgnoredAccountingItemsForClient } from "../services/ignoredAccountingItemsService.js";
import {
  buildIgnoredItemsLookup,
  findIgnoredAccountingItemMatch,
} from "../utils/ignoredAccountingItemsHelpers.js";
import {
  buildAlertFingerprint,
  buildAlertFingerprintLegacy,
  updateHandledAlertHashesBatch,
} from "../services/alertMemory.js";
import { deriveAlertSubjectAndCondition } from "../services/relationalAlertsIdentityService.js";
import { checkPulseAlertsSchemaStatus } from "../services/pulseAlertsSchemaStatus.js";
import { buildInvCompSummary } from "../services/triageShared.js";
import { formatCellForDisplay } from "../services/utils/sheetValueUtils.js";
import { edateSerial, toSerialOrNull } from "../services/utils/sheetPrimitives.js";
import { scheduleOutboundSheetBridgeSync, waitForPendingOutboundSheetBridge } from "../services/clientSheetBridgeService.js";
import { redisClient } from "../services/redisClient.js";
import { formatInvoiceRefForDisplay, isPlaceholderInvoice } from "../utils/helpers.js";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const HANDLED_ALERT_STATUSES = new Set(["ignored", "accepted", "snoozed", "task"]);

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

function parseArgs(argv = []) {
  const args = {
    apply: false,
    allowDeltas: false,
    clientFilter: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--dry-run") args.apply = false;
    else if (a === "--allow-deltas") args.allowDeltas = true;
    else if (a === "--client" && argv[i + 1]) {
      args.clientFilter = String(argv[++i]).trim();
    } else if (a.startsWith("--client=")) {
      args.clientFilter = a.slice("--client=".length).trim();
    }
  }
  return args;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function cloneJson(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function deterministicSyntheticUuid(seed) {
  const h = crypto.createHash("sha256").update(String(seed)).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function parseLineItems(rawLineItems) {
  if (Array.isArray(rawLineItems)) return rawLineItems;
  if (typeof rawLineItems === "string" && rawLineItems.trim()) {
    try {
      const parsed = JSON.parse(rawLineItems);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function extractLineId(li) {
  if (!li || typeof li !== "object") return "";
  return String(li.id || li.lineId || li.LineItemID || li.line_id || "").trim();
}

function extractLineAmount(li) {
  if (!li || typeof li !== "object") return 0;
  const raw = li.a ?? li.amount ?? li.lineAmount ?? li.LineAmount ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function getNonZeroLineEntries(acctInv) {
  const items = parseLineItems(acctInv?.line_items);
  return items
    .map((li, idx) => ({
      idx,
      lineId: extractLineId(li),
      amount: round2(extractLineAmount(li)),
      raw: li,
    }))
    .filter((e) => Math.abs(e.amount) > 0.005);
}

function isRealJobInvoice(slot) {
  if (!slot || slot.is_placeholder) return false;
  const ref = String(slot.invoice_ref || "").replace(/^['#]+/, "").trim();
  if (!ref) return false;
  return !isPlaceholderInvoice(ref, slot.status || "");
}

function isBalanceTranche(slot) {
  return String(slot?.status || "").toLowerCase().includes("balance");
}

function planClientSlotUpdates({
  client,
  tki,
  connectorCfg,
  acctInvoices,
  jobInvoices,
  forceLegacySuffixOrdinal = false,
}) {
  const tool = String(tki?.accounting_tool || "None").trim() || "None";
  const currentMethod = String(tki?.invoice_method || "Whole").trim() || "Whole";
  const needsLinesToWhole = currentMethod.toLowerCase() === "lines";
  const parseLegacySuffix = needsLinesToWhole || Boolean(forceLegacySuffixOrdinal);
  const headerF1 = String(connectorCfg?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
  const displayRule =
    String(tki?.automation_config?.invoiceNumberFormatting || "").trim() ||
    (headerF1 && headerF1.toLowerCase() !== "full" ? headerF1 : "Full");

  const acctById = new Map();
  const acctByLowerRef = new Map();
  for (const inv of acctInvoices) {
    if (inv?.id) acctById.set(inv.id, inv);
    const num = String(inv?.invoice_number || "").replace(/^'/, "").trim();
    if (num && !acctByLowerRef.has(num.toLowerCase())) acctByLowerRef.set(num.toLowerCase(), inv);
  }

  const realSlots = jobInvoices.filter(isRealJobInvoice);
  const slotMatches = new Map();
  const slotsByAcctId = new Map();

  for (const slot of realSlots) {
    const rawRef = String(slot.invoice_ref || "").replace(/^['#]+/, "").trim();
    let matchedAcct = (slot.accounting_invoice_id && acctById.get(slot.accounting_invoice_id)) || null;
    let suffixOrdinal = null;

    if (parseLegacySuffix) {
      const m = /^(.+)-(\d+)$/.exec(rawRef);
      if (m) suffixOrdinal = parseInt(m[2], 10);
      if (!matchedAcct) {
        matchedAcct =
          resolveCanonicalInvoiceMatch(rawRef, acctInvoices, {
            displayRule,
            hintAmount: slot.amount,
            hintSendDate: slot.send_date,
            accountingTool: tool,
          })?.record || null;
      }
      if (!matchedAcct && m) {
        const baseRef = m[1];
        matchedAcct =
          acctByLowerRef.get(baseRef.toLowerCase()) ||
          resolveCanonicalInvoiceMatch(baseRef, acctInvoices, {
            displayRule,
            hintAmount: slot.amount,
            hintSendDate: slot.send_date,
            accountingTool: tool,
          })?.record ||
          null;
      }
    } else if (!matchedAcct) {
      matchedAcct =
        resolveCanonicalInvoiceMatch(rawRef, acctInvoices, {
          displayRule,
          hintAmount: slot.amount,
          hintSendDate: slot.send_date,
          accountingTool: tool,
        })?.record || null;
    }

    let canonicalRef = rawRef;
    if (matchedAcct) {
      const mNum = String(matchedAcct.invoice_number || "").replace(/^'/, "").trim();
      if (parseLegacySuffix && /^(.+)-(\d+)$/.test(mNum) && suffixOrdinal !== null) {
        canonicalRef = mNum.replace(/-\d+$/, "");
      } else if (mNum) {
        canonicalRef = mNum;
      }
    } else if (parseLegacySuffix && suffixOrdinal !== null) {
      canonicalRef = rawRef.replace(/-\d+$/, "");
    }

    const entry = { slot, rawRef, matchedAcct, canonicalRef, suffixOrdinal };
    slotMatches.set(slot.id, entry);
    if (matchedAcct?.id) {
      if (!slotsByAcctId.has(matchedAcct.id)) slotsByAcctId.set(matchedAcct.id, []);
      slotsByAcctId.get(matchedAcct.id).push(entry);
    }
  }

  let refsToCanonicalize = 0;
  let fksToLink = 0;
  let splitSlotsGainingLineIds = 0;
  const updates = [];
  const claimedLineIdsByAcctId = new Map();

  for (const entry of slotMatches.values()) {
    const { slot, rawRef, matchedAcct, canonicalRef, suffixOrdinal } = entry;
    const needsRefUpgrade = Boolean(canonicalRef && canonicalRef !== rawRef);
    const needsFkLink = Boolean(
      matchedAcct?.id &&
      (!slot.accounting_invoice_id || (forceLegacySuffixOrdinal && slot.accounting_invoice_id !== matchedAcct.id))
    );
    const existingLineIds = extractJobInvoiceLineIds(slot);
    let proposedLineIds = existingLineIds;

    if (existingLineIds.length === 0 && matchedAcct) {
      const nonZeroLines = getNonZeroLineEntries(matchedAcct);
      const siblings = (slotsByAcctId.get(matchedAcct.id) || []).filter((e) => !isBalanceTranche(e.slot));
      if (parseLegacySuffix && suffixOrdinal !== null) {
        if (nonZeroLines.length >= suffixOrdinal && nonZeroLines[suffixOrdinal - 1]?.lineId) {
          proposedLineIds = [nonZeroLines[suffixOrdinal - 1].lineId];
        } else {
          proposedLineIds = [`__pending_whole_line_${suffixOrdinal}__`];
        }
      } else if (siblings.length === 1 && nonZeroLines.length > 0) {
        const allIds = normalizeInvoiceLineIds(nonZeroLines.map((l) => l.lineId));
        if (allIds.length > 0) proposedLineIds = allIds;
      } else if (siblings.length > 1 && nonZeroLines.length >= siblings.length) {
        const slotAmt = round2(Number(slot.amount) || 0);
        const usedIds = new Set();
        for (const sib of siblings) {
          for (const id of extractJobInvoiceLineIds(sib.slot)) usedIds.add(id);
        }
        const alreadyClaimed = claimedLineIdsByAcctId.get(matchedAcct.id);
        if (alreadyClaimed) {
          for (const id of alreadyClaimed) usedIds.add(id);
        }
        const rateRaw = Number(matchedAcct.currency_rate);
        const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
        const isQb = /quickbooks/i.test(tool);
        const exactLine = nonZeroLines.find((l) => {
          if (!l.lineId || usedIds.has(l.lineId)) return false;
          const gbpAmt = round2(isQb ? l.amount * rate : l.amount / rate);
          return Math.abs(l.amount - slotAmt) <= 0.05 || Math.abs(gbpAmt - slotAmt) <= 0.05;
        });
        if (exactLine) proposedLineIds = [exactLine.lineId];
      }
    }

    const realProposedLineIds = proposedLineIds.filter((id) => !id.startsWith("__pending_whole_line_"));
    if (matchedAcct?.id && realProposedLineIds.length > 0) {
      if (!claimedLineIdsByAcctId.has(matchedAcct.id)) claimedLineIdsByAcctId.set(matchedAcct.id, new Set());
      const claimedSet = claimedLineIdsByAcctId.get(matchedAcct.id);
      for (const id of realProposedLineIds) claimedSet.add(id);
    }

    const gainsLineIds = existingLineIds.length === 0 && proposedLineIds.length > 0;
    if (needsRefUpgrade) refsToCanonicalize++;
    if (needsFkLink) fksToLink++;
    if (gainsLineIds) splitSlotsGainingLineIds++;

    if (needsRefUpgrade || needsFkLink || (existingLineIds.length === 0 && realProposedLineIds.length > 0)) {
      updates.push({
        slot,
        canonicalRef: needsRefUpgrade ? canonicalRef : null,
        accountingInvoiceId: needsFkLink ? matchedAcct.id : null,
        lineIds: existingLineIds.length === 0 && realProposedLineIds.length > 0 ? realProposedLineIds : null,
      });
    }
  }

  return {
    summary: {
      client: client.client_name,
      tool,
      currentMethod,
      displayRule,
      needsLinesToWhole,
      realJobSlots: realSlots.length,
      refsToCanonicalize,
      fksToLink,
      splitSlotsGainingLineIds,
    },
    updates,
    displayRuleToPersist: displayRule,
    needsHeaderF1Reset: Boolean(headerF1 && headerF1.toLowerCase() !== "full"),
  };
}

function applyPlannedUpdatesInMemory_(jobInvoices, updates) {
  const updById = new Map((updates || []).map((u) => [u.slot.id, u]));
  return (jobInvoices || []).map((inv) => {
    const u = updById.get(inv.id);
    if (!u) return inv;
    const next = { ...inv };
    if (u.canonicalRef) {
      next.invoice_ref = u.canonicalRef;
      if (Array.isArray(inv.raw_cells) && inv.raw_cells.length > 1) {
        const nextRaw = [...inv.raw_cells];
        nextRaw[1] = u.canonicalRef;
        next.raw_cells = nextRaw;
      }
    }
    if (u.accountingInvoiceId) {
      next.accounting_invoice_id = u.accountingInvoiceId;
    }
    if (u.lineIds) {
      next.accounting_line_ids = [...u.lineIds];
    }
    return next;
  });
}

function buildAfterConnectorCfg_(connectorCfg, needsHeaderF1Reset) {
  if (!needsHeaderF1Reset || !connectorCfg?.inv_app_list_meta) return connectorCfg;
  const nextCfg = cloneJson(connectorCfg);
  if (!Array.isArray(nextCfg.inv_app_list_meta.headerRows)) nextCfg.inv_app_list_meta.headerRows = [[]];
  if (!Array.isArray(nextCfg.inv_app_list_meta.headerRows[0])) nextCfg.inv_app_list_meta.headerRows[0] = [];
  nextCfg.inv_app_list_meta.headerRows[0][5] = "Full";
  return nextCfg;
}

const MONTH_ABBRS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const ANRPR_PROJECT_RESTORE_BY_ID = {
  "e8979d30-2683-4f7f-8827-d80cfd5fd542": { ref: "", send_date: "1-Feb-27", days_to_pay: 30 },
  "0fb8436e-bd06-48e4-9e01-6bffd35f01ca": { ref: "", send_date: "31-Jan-27", days_to_pay: 30 },
  "6fd63465-cae0-4825-b894-eb2de014e509": { ref: "", send_date: "1-Feb-27", days_to_pay: 30 },
  "d06e6807-0c6c-4983-948c-cb6fe0586300": { ref: "", send_date: "1-Mar-27", days_to_pay: 30 },
  "f9012880-2ace-4e00-9ee0-6be376f5a3b3": { ref: "PLACE-INV-Mar-27-7510", send_date: "1-Jan-27", days_to_pay: 30 },
  "7181d9d9-7cd2-4b7e-a76c-457cc7eaf482": { ref: "PLACE-INV-Dec-26-5381", send_date: "28-Feb-27", days_to_pay: 30 },
};

const THRIVE_7118424B_DELETE_ID = "52adc2cc-313f-40d9-a450-b747b5f2c3c1";
const THRIVE_7118424B_RESTORE_ID = "539d981a-e2b1-4d65-bcf7-d864143c4ce9";
const THRIVE_7118424B_SIBLING_ID = "d6e8434d-a2ff-4c7b-bedb-ba1104f22404";

function formatYmToSheetDate_(periodYm, dayNum) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(periodYm || "").trim());
  if (!m) return "";
  const yrShort = m[1].slice(-2);
  const monIdx = parseInt(m[2], 10) - 1;
  const monAbbr = MONTH_ABBRS[monIdx] || "Jan";
  return `${dayNum}-${monAbbr}-${yrShort}`;
}

function planCronDuplicatePlaceholderRestorations_({ client, jobInvoices, periods = [] }) {
  const realSlots = (jobInvoices || []).filter(isRealJobInvoice);
  const byBase = new Map();
  for (const r of realSlots) {
    const ref = String(r.invoice_ref || "").replace(/^['#]+/, "").trim();
    const sufM = /^(.+)-([1-9]\d?)$/.exec(ref);
    const base = sufM ? sufM[1] : ref;
    if (!byBase.has(base)) byBase.set(base, { suffixed: [], unsuffixed: [] });
    if (sufM) byBase.get(base).suffixed.push(r);
    else byBase.get(base).unsuffixed.push(r);
  }

  const periodsById = new Map((periods || []).filter((p) => p?.id).map((p) => [p.id, p]));
  const invsById = new Map((jobInvoices || []).map((r) => [r.id, r]));
  const placeholdersByJob = new Map();
  for (const r of jobInvoices || []) {
    if (!r.is_placeholder || !r.job_id) continue;
    if (!placeholdersByJob.has(r.job_id)) placeholdersByJob.set(r.job_id, []);
    placeholdersByJob.get(r.job_id).push(r);
  }

  const modeDaysToPay = (jobId) => {
    const phs = placeholdersByJob.get(jobId) || [];
    const counts = new Map();
    for (const p of phs) {
      const d = Number(p.days_to_pay);
      if (!Number.isFinite(d) || d <= 0) continue;
      counts.set(d, (counts.get(d) || 0) + 1);
    }
    if (counts.size > 0) {
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    if (jobId === "78288a12-0ef8-40ef-9331-8ebaf9b23078") return 30;
    return client.client_name === "ANRPR" ? 30 : 15;
  };

  const modeSendDay = (jobId) => {
    const phs = placeholdersByJob.get(jobId) || [];
    const counts = new Map();
    for (const p of phs) {
      const m = /^(\d{1,2})-[A-Za-z]{3}-\d{2}$/.exec(String(p.send_date || "").trim());
      if (!m) continue;
      const d = parseInt(m[1], 10);
      if (d >= 1 && d <= 28) counts.set(d, (counts.get(d) || 0) + 1);
    }
    if (counts.size > 0) {
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    return client.client_name === "ANRPR" ? 1 : 10;
  };

  const stripPaymentTiming = (rawFn) => {
    if (!rawFn || typeof rawFn !== "object") return {};
    const next = { ...rawFn };
    delete next._paymentTiming;
    return next;
  };

  const deleteIds = [];
  const restorePatches = [];
  const touchedJobIds = new Set();
  const unhandledCollisions = [];

  for (const [base, group] of byBase.entries()) {
    const hasUnlinkedSuffixed = group.suffixed.some((r) => !r.accounting_invoice_id);
    const collidingUnsuf = group.unsuffixed.filter(
      (r) => Boolean(r.accounting_invoice_id) && String(r.updated_at || "") >= "2026-12-24"
    );
    if (!hasUnlinkedSuffixed || collidingUnsuf.length === 0) continue;

    for (const row of collidingUnsuf) {
      // Case 2: Thrive Harvey Nash 7118424b (2250 part-paid overwrite)
      if (row.id === THRIVE_7118424B_DELETE_ID) {
        deleteIds.push(row.id);
        touchedJobIds.add(row.job_id);
        continue;
      }
      if (row.id === THRIVE_7118424B_RESTORE_ID) {
        restorePatches.push({
          id: row.id,
          job_id: row.job_id,
          patch: {
            amount: 2613.33,
            invoice_ref: "PLACE-INV-Jan-27-2482",
            send_date: "1-Jan-27",
            days_to_pay: 15,
            status: "",
            is_placeholder: true,
            accounting_invoice_id: null,
            accounting_line_ids: [],
            raw_cells: [2613.33, "PLACE-INV-Jan-27-2482", "1-Jan-27", 15, "", "", ""],
            field_notes: {},
            terms_due_date: "",
            terms_days_to_pay: null,
            payment_date_source: "",
          },
        });
        touchedJobIds.add(row.job_id);
        const sib = invsById.get(THRIVE_7118424B_SIBLING_ID);
        if (sib && Math.abs(Number(sib.amount) - 2613.34) > 0.005) {
          const nextRaw = Array.isArray(sib.raw_cells) ? [...sib.raw_cells] : [2613.34, sib.invoice_ref || "", sib.send_date || "", sib.days_to_pay ?? 15, "", "", ""];
          nextRaw[0] = 2613.34;
          restorePatches.push({
            id: sib.id,
            job_id: sib.job_id,
            isSiblingAdjustment: true,
            patch: { amount: 2613.34, raw_cells: nextRaw },
          });
        }
        continue;
      }

      // Case 3: ANRPR 6 project slots (exact values from bridge recentLogs[0])
      const anrprSpec = ANRPR_PROJECT_RESTORE_BY_ID[row.id];
      if (anrprSpec) {
        restorePatches.push({
          id: row.id,
          job_id: row.job_id,
          patch: {
            invoice_ref: anrprSpec.ref,
            send_date: anrprSpec.send_date,
            days_to_pay: anrprSpec.days_to_pay,
            status: "",
            is_placeholder: true,
            accounting_invoice_id: null,
            accounting_line_ids: [],
            raw_cells: [row.amount, anrprSpec.ref, anrprSpec.send_date, anrprSpec.days_to_pay, "", "", ""],
            field_notes: stripPaymentTiming(row.field_notes),
            terms_due_date: "",
            terms_days_to_pay: null,
            payment_date_source: "",
          },
        });
        touchedJobIds.add(row.job_id);
        continue;
      }

      // Case 1: Fixed retainer period slot
      if (row.retainer_period_id && periodsById.has(row.retainer_period_id)) {
        const period = periodsById.get(row.retainer_period_id);
        const dayNum = modeSendDay(row.job_id);
        const restoredSendDate = formatYmToSheetDate_(period.period_ym, dayNum);
        const restoredDtp = modeDaysToPay(row.job_id);
        if (!restoredSendDate) {
          unhandledCollisions.push({ base, id: row.id, reason: `Invalid period_ym ${period.period_ym}` });
          continue;
        }
        restorePatches.push({
          id: row.id,
          job_id: row.job_id,
          patch: {
            invoice_ref: "",
            send_date: restoredSendDate,
            days_to_pay: restoredDtp,
            status: "",
            is_placeholder: true,
            accounting_invoice_id: null,
            accounting_line_ids: [],
            raw_cells: [row.amount, "", restoredSendDate, restoredDtp, "", "", ""],
            field_notes: stripPaymentTiming(row.field_notes),
            terms_due_date: "",
            terms_days_to_pay: null,
            payment_date_source: "",
          },
        });
        touchedJobIds.add(row.job_id);
        continue;
      }

      unhandledCollisions.push({ base, id: row.id, job_id: row.job_id, reason: "Unrecognized colliding row" });
    }
  }

  return {
    deleteIds,
    restorePatches,
    touchedJobIds,
    unhandledCollisions,
    restoredCount: deleteIds.length + restorePatches.filter((p) => !p.isSiblingAdjustment).length,
  };
}

function applyCronRestorationsInMemory_(jobInvoices, restorationPlan) {
  if (!restorationPlan || (restorationPlan.deleteIds.length === 0 && restorationPlan.restorePatches.length === 0)) {
    return jobInvoices;
  }
  const delSet = new Set(restorationPlan.deleteIds);
  const patchById = new Map(restorationPlan.restorePatches.map((p) => [p.id, p.patch]));
  const out = [];
  for (const inv of jobInvoices || []) {
    if (delSet.has(inv.id)) continue;
    const p = patchById.get(inv.id);
    out.push(p ? { ...inv, ...p } : inv);
  }
  return out;
}

function buildAfterTki_(tki, displayRule) {
  if (!tki) return tki;
  return {
    ...tki,
    invoice_method: "Whole",
    automation_config: {
      ...(tki.automation_config && typeof tki.automation_config === "object" ? tki.automation_config : {}),
      invoiceNumberFormatting: displayRule || "Full",
    },
  };
}

function diffNumericTrees_(beforeVal, afterVal, prefix, outState) {
  if (typeof beforeVal === "number" && typeof afterVal === "number") {
    if (!Number.isFinite(beforeVal) && !Number.isFinite(afterVal)) return;
    const delta = Math.abs((Number.isFinite(afterVal) ? afterVal : 0) - (Number.isFinite(beforeVal) ? beforeVal : 0));
    if (delta > outState.maxDelta) {
      outState.maxDelta = delta;
      outState.firstDiff = `${prefix}: ${round2(beforeVal)} -> ${round2(afterVal)} (Δ${round2(delta)})`;
    }
    return;
  }
  if (Array.isArray(beforeVal) && Array.isArray(afterVal)) {
    const len = Math.max(beforeVal.length, afterVal.length);
    for (let i = 0; i < len; i++) {
      diffNumericTrees_(beforeVal[i] ?? 0, afterVal[i] ?? 0, `${prefix}[${i}]`, outState);
    }
    return;
  }
  if (beforeVal && afterVal && typeof beforeVal === "object" && typeof afterVal === "object") {
    const keys = new Set([...Object.keys(beforeVal), ...Object.keys(afterVal)]);
    for (const k of keys) {
      if (k === "label" || k === "key" || k === "rowKey" || k === "title") continue;
      diffNumericTrees_(beforeVal[k], afterVal[k], `${prefix}.${k}`, outState);
    }
  }
}

async function simulateClientFinancialImpact_({
  sb,
  client,
  beforeTki,
  afterTki,
  beforeAcctInvoices,
  afterAcctInvoices,
  beforeJobInvoices,
  afterJobInvoices,
  plannedUpdates,
  restorationPlan = null,
  todayYmd,
}) {
  // 1. Core Dashboard / Performance P&L, Monthly Cashflow & VAT
  const baseInputs = await loadPureRelationalInputs(sb, client.id);
  const restoredBaseInvoices =
    restorationPlan && restorationPlan.restoredCount > 0
      ? applyCronRestorationsInMemory_(baseInputs.invoices || [], restorationPlan)
      : (baseInputs.invoices || []);
  const storedDagV = Number(baseInputs?._dagState?.domain_vectors?.v) || DAG_VECTORS_VERSION;
  const calcOpts = {
    useStoredRollupDate: true,
    allowPipelineOverflow: !(storedDagV < 3),
    useLegacyGpByPlRow49: storedDagV < 4,
    useLegacyRetainerSlot1Only: storedDagV < 5,
  };
  const beforeCalc = runPureRelationalCalculation({ ...baseInputs, invoices: restoredBaseInvoices }, calcOpts);
  const afterInputs = {
    ...baseInputs,
    tenantKeyInfo: buildAfterTki_(baseInputs.tenantKeyInfo || beforeTki, afterTki?.automation_config?.invoiceNumberFormatting || "Full"),
    invoices: applyPlannedUpdatesInMemory_(restoredBaseInvoices, plannedUpdates),
  };
  const afterCalc = runPureRelationalCalculation(afterInputs, calcOpts);

  const pnlDiff = { maxDelta: 0, firstDiff: "" };
  diffNumericTrees_(beforeCalc.dashboardResult?.rows || {}, afterCalc.dashboardResult?.rows || {}, "Dashboard", pnlDiff);
  diffNumericTrees_(beforeCalc.performanceResult?.rows || {}, afterCalc.performanceResult?.rows || {}, "Performance", pnlDiff);
  diffNumericTrees_(beforeCalc.gpByPlResult?.rows || {}, afterCalc.gpByPlResult?.rows || {}, "GPbyPL", pnlDiff);

  const cashDiff = { maxDelta: 0, firstDiff: "" };
  diffNumericTrees_(beforeCalc.cashResult?.rows || {}, afterCalc.cashResult?.rows || {}, "Cash", cashDiff);

  const vatDiff = { maxDelta: 0, firstDiff: "" };
  diffNumericTrees_(beforeCalc.vatResult?.rows || {}, afterCalc.vatResult?.rows || {}, "VAT", vatDiff);

  // 2. Commissions impact check
  const [commRes, seriesRes, periodsRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_job_commissions")
        .select("*")
        .eq("client_id", client.id)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_retainer_series")
        .select("*")
        .eq("client_id", client.id)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_retainer_periods")
        .select("*")
        .eq("client_id", client.id)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);
  if (commRes.error) throw new Error(`Failed loading pulse_job_commissions for ${client.client_name}: ${commRes.error.message}`);
  if (seriesRes.error) throw new Error(`Failed loading pulse_retainer_series for ${client.client_name}: ${seriesRes.error.message}`);
  if (periodsRes.error) throw new Error(`Failed loading pulse_retainer_periods for ${client.client_name}: ${periodsRes.error.message}`);
  const agreements = commRes.data || [];
  const jobsById = new Map((baseInputs.jobs || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
  const periodsBySeriesId = new Map();
  for (const p of periodsRes.data || []) {
    if (!p?.retainer_series_id) continue;
    if (!periodsBySeriesId.has(p.retainer_series_id)) periodsBySeriesId.set(p.retainer_series_id, []);
    periodsBySeriesId.get(p.retainer_series_id).push(p);
  }
  const jobsBySeriesId = new Map();
  for (const j of baseInputs.jobs || []) {
    if (!j?.retainer_series_id) continue;
    if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
    jobsBySeriesId.get(j.retainer_series_id).push(j);
  }
  const groupInvsByJob = (list) => {
    const m = new Map();
    for (const inv of list || []) {
      if (!inv?.job_id) continue;
      if (!m.has(inv.job_id)) m.set(inv.job_id, []);
      m.get(inv.job_id).push(inv);
    }
    return m;
  };
  const beforeInvsByJob = groupInvsByJob(beforeJobInvoices);
  const afterInvsByJob = groupInvsByJob(afterJobInvoices);
  const beforeAcctById = new Map((beforeAcctInvoices || []).filter((a) => a?.id).map((a) => [a.id, a]));
  const afterAcctById = new Map((afterAcctInvoices || []).filter((a) => a?.id).map((a) => [a.id, a]));
  const commCfg = normalizeClientCommissionsConfig(beforeTki?.key_info_extra?.commissions);

  let maxCommissionDelta = 0;
  const commMonthShifts = [];
  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : (job?.retainer_series_id ? seriesById.get(job.retainer_series_id) || null : null);
    const baseArgs = {
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: series ? (periodsBySeriesId.get(series.id) || []) : [],
      seriesJobs: series ? (jobsBySeriesId.get(series.id) || []) : [],
      clientConfig: commCfg,
      tenantKeyInfo: beforeTki || {},
      todayYmd,
    };
    const bInst = generateCommissionInstalments({
      ...baseArgs,
      invoices: job ? (beforeInvsByJob.get(job.id) || []) : [],
      invoicesByJobId: beforeInvsByJob,
      accountingInvoicesById: beforeAcctById,
    });
    const aInst = generateCommissionInstalments({
      ...baseArgs,
      invoices: job ? (afterInvsByJob.get(job.id) || []) : [],
      invoicesByJobId: afterInvsByJob,
      accountingInvoicesById: afterAcctById,
    });
    const bSum = round2(bInst.reduce((s, r) => s + (Number(r.unweighted_amount) || 0), 0));
    const aSum = round2(aInst.reduce((s, r) => s + (Number(r.unweighted_amount) || 0), 0));
    maxCommissionDelta = Math.max(maxCommissionDelta, Math.abs(aSum - bSum));
    const bSig = bInst.map((r) => `${r.instalment_index}:${r.status}:${r.scheduled_ym}:${r.trigger_date}`).join("|");
    const aSig = aInst.map((r) => `${r.instalment_index}:${r.status}:${r.scheduled_ym}:${r.trigger_date}`).join("|");
    if (bSig !== aSig) {
      commMonthShifts.push({
        commissionId: agr.id,
        jobName: job?.job_name || series?.series_name || "",
        before: bSig,
        after: aSig,
      });
    }
  }

  // 3. 13-week rolling cashflow check
  const vatRate = Number.isFinite(Number(beforeTki?.vat_rate)) ? Number(beforeTki.vat_rate) : 0.2;
  const defaultDaysToPay = Number.isFinite(Number(beforeTki?.default_days_to_pay)) ? Number(beforeTki.default_days_to_pay) : 30;
  const expectedPaymentDateMode = resolveExpectedPaymentDateMode(beforeTki || {});
  const wkBase = {
    todayYmd,
    horizonDays: 91,
    vatRate,
    defaultDaysToPay,
    expectedPaymentDateMode,
    jobs: baseInputs.jobs || [],
  };
  const bWk = extractUpcomingUnpaidInvoices({ ...wkBase, invoices: beforeJobInvoices, accountingInvoicesById: beforeAcctById });
  const aWk = extractUpcomingUnpaidInvoices({ ...wkBase, invoices: afterJobInvoices, accountingInvoicesById: afterAcctById });
  const bWkTotal = round2(bWk.reduce((s, r) => s + (Number(r.weightedGrossAmount ?? r.unweightedGrossAmount) || 0), 0));
  const aWkTotal = round2(aWk.reduce((s, r) => s + (Number(r.weightedGrossAmount ?? r.unweightedGrossAmount) || 0), 0));
  const bWkById = new Map(bWk.map((r) => [r.id, r]));
  let weekly13wDateRefinements = 0;
  for (const r of aWk) {
    const prev = bWkById.get(r.id);
    if (prev && prev.expectedDateYmd !== r.expectedDateYmd) weekly13wDateRefinements++;
  }
  const weekly13wInflowDelta = round2(aWkTotal - bWkTotal);

  const ok =
    pnlDiff.maxDelta <= 0.01 &&
    cashDiff.maxDelta <= 0.01 &&
    vatDiff.maxDelta <= 0.01 &&
    maxCommissionDelta <= 0.01 &&
    commMonthShifts.length === 0;

  return {
    summary: {
      client: client.client_name,
      maxPnlDelta: round2(pnlDiff.maxDelta),
      maxMonthlyCashDelta: round2(cashDiff.maxDelta),
      maxVatDelta: round2(vatDiff.maxDelta),
      maxCommissionDelta: round2(maxCommissionDelta),
      commMonthShifts: commMonthShifts.length,
      weekly13wInflowDelta,
      weekly13wDateRefinements,
      financialStatus: ok ? "PASS" : "CHECK",
    },
    details: {
      firstPnlDiff: pnlDiff.firstDiff,
      firstCashDiff: cashDiff.firstDiff,
      firstVatDiff: vatDiff.firstDiff,
      commMonthShifts,
    },
    ok,
  };
}

function buildInvoicesByJobMap_(jobInvoices) {
  const m = new Map();
  for (const inv of jobInvoices || []) {
    if (!inv?.job_id) continue;
    if (!m.has(inv.job_id)) m.set(inv.job_id, []);
    m.get(inv.job_id).push(inv);
  }
  return m;
}

function evaluateInMemoryInvCompAlerts_({
  client,
  tki,
  connectorCfg,
  acctInvoices,
  jobs,
  jobInvoices,
  ignoredInvRows,
}) {
  const masterBundle = {
    config: connectorCfg || {},
    tenantKeyInfo: tki || {},
    accountingInvoices: acctInvoices || [],
  };
  const seedGrids = buildMasterComparisonSeedGridsFromBundle(masterBundle);
  const invCompSeed = (seedGrids.InvComp || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (invCompSeed.length <= 4) invCompSeed.push([]);
  while (invCompSeed[1].length <= 4) invCompSeed[1].push("");
  invCompSeed[1][0] = String(tki?.automation_config?.invoices?.lookback || invCompSeed[1][0] || "All");
  invCompSeed[1][4] = true;

  const confirmedJobs = (jobs || []).filter((j) => String(j.tab_type || "confirmed").toLowerCase() !== "pipeline");
  const pipelineJobs = (jobs || []).filter((j) => String(j.tab_type || "").toLowerCase() === "pipeline");

  const domainRes = evaluateRelationalInvDomain({
    clientId: client.id,
    clientName: client.client_name,
    masterBundle,
    keyInfoGrid: [],
    invAppListSeed: seedGrids.InvAppList || [],
    invDashListSeed: seedGrids.InvDashList || [],
    invCompSeed,
    entityInputs: {
      confirmedJobs,
      pipelineJobs,
      invoicesByJobId: buildInvoicesByJobMap_(jobInvoices),
      tenantKeyInfo: tki || {},
      preferEntityInputs: true,
    },
  });

  const invFormatRuleRel = String(connectorCfg?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
  const ignoredLookupRuleRel = String(tki?.automation_config?.invoiceNumberFormatting || invFormatRuleRel || "").trim();
  const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvRows || [], "invoice", ignoredLookupRuleRel);
  const invDiscCfg = tki?.automation_config?.invoices?.discrepancies || {};
  const isInvRuleIgnore = (k) => String(invDiscCfg[k] || "").trim().toLowerCase() === "ignore";
  const trackerStartSerRel = toSerialOrNull(tki?.fy_start_date ?? "");
  const preStartCut = trackerStartSerRel !== null ? edateSerial(trackerStartSerRel, -3) : null;
  const flagCols = connectorCfg?.inv_comp_controls?.headerRows?.[4]?.slice(18, 25) || [
    "Missing invoice?",
    "Client mismatch?",
    "Amount mismatch?",
    "Sent date mismatch?",
    "Duplicate inv no?",
    "Pay date mismatch?",
    "Status mismatch?",
  ];
  const dbInvById = new Map((acctInvoices || []).filter((r) => r?.id).map((r) => [r.id, r]));

  const alerts = [];
  for (const dRow of domainRes.flaggedRows || []) {
    if (dRow.side !== "app_vs_pulse") continue;
    const f = dRow.discrepancy_flags || {};
    const effMissing = Boolean(f.missing) && !isInvRuleIgnore("missingInvoice");
    const effClient = Boolean(f.clientMismatch) && !isInvRuleIgnore("clientMismatch");
    const effAmount = Boolean(f.amountMismatch) && !isInvRuleIgnore("invAmtMismatch");
    const effSentDate = Boolean(f.sentDateMismatch) && !isInvRuleIgnore("sentDateMismatch");
    const effPayDate = Boolean(f.payDateMismatch) && !isInvRuleIgnore("fullyPaidMismatch");
    const effStatus = Boolean(f.statusMismatch) && !isInvRuleIgnore("statusMismatch");
    if (!effMissing && !effClient && !effAmount && !effSentDate && !effPayDate && !effStatus) continue;

    const app = dRow.app_snapshot || {};
    const p = dRow.pulse_snapshot || {};
    const matchedDb = dRow.accounting_id ? dbInvById.get(dRow.accounting_id) : null;
    if (effMissing && !effClient && !effAmount && !effSentDate && !effPayDate && !effStatus) {
      if (
        findIgnoredAccountingItemMatch(
          ignoredInvLookup,
          {
            id: dRow.accounting_id,
            invoiceNo: app.invNo || dRow.entity_key,
            externalId: matchedDb?.external_id || "",
          },
          ignoredLookupRuleRel
        )
      ) {
        continue;
      }
    }

    const row0 = 5 + (Number(dRow.row_index) || 0);
    if (typeof preStartCut === "number") {
      const sentSer = toSerialOrNull(app.sentDate);
      if (sentSer !== null && sentSer < preStartCut) continue;
    }

    const accounting = [
      app.client ?? "", app.job ?? "", app.gross ?? "", app.net ?? "", app.vat ?? "",
      app.invNo ?? "", app.sentDate ?? "", app.dueDate ?? "", app.paidDate ?? "", app.status ?? "", app.type ?? "",
    ].map((val, colIdx) => String(formatCellForDisplay("master", "InvComp", row0, colIdx, val) ?? ""));
    const confirmed = [p.invNo ?? "", p.client ?? "", p.gross ?? "", p.sentDate ?? "", p.paidDate ?? "", p.status ?? ""]
      .map((val, idx) => String(formatCellForDisplay("master", "InvComp", row0, 12 + idx, val) ?? ""));
    const flags = [
      effMissing ? "1" : "", effClient ? "1" : "", effAmount ? "1" : "",
      effSentDate ? "1" : "", f.duplicateInvNo ? "1" : "", effPayDate ? "1" : "", effStatus ? "1" : "",
    ];

    /** @type {any} */
    const alert = {
      clientName: client.client_name,
      type: "invoice",
      flagType: "invoiceDashboardDiscr",
      sheetName: "InvComp",
      rowNumber: row0 + 1,
      data: { accounting, confirmed, flags },
      flagColumns: flagCols,
      entityMeta: {
        domain: "inv",
        entityType: "accounting_invoice",
        accountingId: dRow.accounting_id || null,
        accountingInvoiceId: dRow.accounting_id || null,
        entityKey: String(dRow.entity_key || ""),
      },
      ...(app.isCreditNote ? { isCreditNote: true } : {}),
      ...(app.invoiceType ? { invoiceType: app.invoiceType } : {}),
    };
    alert.summary = buildInvCompSummary(alert);
    alert.fingerprintHash = buildAlertFingerprint(alert);
    alert.legacyFingerprintHash = buildAlertFingerprintLegacy(alert);
    alert._derived = deriveAlertSubjectAndCondition(alert, {
      clientId: client.id,
      clientName: client.client_name,
      alertTypeOverride: "invoiceDashboardDiscr",
      categoryOverride: "discrepancy",
    });
    alert._canonicalBaseRef = String(app.invNo || dRow.entity_key || "").replace(/^['#]+/, "").trim();
    alert._matchBaseNoSuffix = alert._canonicalBaseRef.replace(/-\d+$/, "").toLowerCase();
    alert._externalId = String(matchedDb?.external_id || "");
    alert._accountingId = dRow.accounting_id || null;
    alerts.push(alert);
  }

  return { domainRes, alerts };
}

function buildProactiveBundleClone_(baseBundle, { acctInvoices, jobInvoices, tki, connectorCfg }) {
  const invoicesByJobId = buildInvoicesByJobMap_(jobInvoices);
  const invCompEval = buildInvCompCandidatesAndActiveRefs_(connectorCfg, acctInvoices || [], { tki });
  const clone = {
    ...baseBundle,
    invoicesByJobId,
    accountingInvoices: acctInvoices || [],
    tenantKeyInfo: tki,
    connectorConfig: connectorCfg,
    invCompCandidateRows: invCompEval.invCompCandidateRows,
    activeAccountingInvRefs: invCompEval.activeAccountingInvRefs,
  };
  return clone;
}

function canonicalInvKeyFromRef_(ref, displayRule = "") {
  const clean = String(ref || "").replace(/^['#]+/, "").trim().toLowerCase();
  const base = clean.replace(/-\d+$/, "");
  const disp = displayRule && displayRule.toLowerCase() !== "full"
    ? String(formatInvoiceRefForDisplay(base, displayRule) || "").replace(/^['#]+/, "").trim().toLowerCase()
    : base;
  return { clean, base, disp, noZero: disp.replace(/^0+(?=\d)/, "") };
}

async function simulateClientAlertImpact_({
  sb,
  client,
  ctx,
  beforeTki,
  afterTki,
  beforeConnectorCfg,
  afterConnectorCfg,
  beforeAcctInvoices,
  afterAcctInvoices,
  jobs,
  beforeJobInvoices,
  afterJobInvoices,
  displayRule,
  pulseAlertsSchemaReady,
}) {
  const [alertMemRes, pulseAlertsRes, ignoredInvRows, beforeBundle] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      sb
        .from("alert_memory")
        .select("id, fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason")
        .eq("client_name", client.client_name)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    pulseAlertsSchemaReady
      ? fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_alerts")
            .select("id, alert_type, subject_key, condition_hash, handled_condition_hash, legacy_fingerprint_hash, status, ignore_reason, alert_summary, accounting_invoice_id")
            .eq("client_id", client.id)
            .order("id", { ascending: true })
            .range(from, to)
        )
      : Promise.resolve({ data: [], error: null }),
    loadIgnoredAccountingItemsForClient(client.id, { itemType: "invoice", supabase: sb }).catch(() => []),
    preloadClientRelationalProactiveBundle(ctx),
  ]);

  if (alertMemRes.error) throw new Error(`Failed loading alert_memory for ${client.client_name}: ${alertMemRes.error.message}`);
  if (pulseAlertsRes.error) throw new Error(`Failed loading pulse_alerts for ${client.client_name}: ${pulseAlertsRes.error.message}`);
  const alertMemRows = alertMemRes.data || [];
  const pulseAlertRows = pulseAlertsRes.data || [];

  const beforeInvEval = evaluateInMemoryInvCompAlerts_({
    client,
    tki: beforeTki,
    connectorCfg: beforeConnectorCfg,
    acctInvoices: beforeAcctInvoices,
    jobs,
    jobInvoices: beforeJobInvoices,
    ignoredInvRows,
  });
  const afterInvEval = evaluateInMemoryInvCompAlerts_({
    client,
    tki: afterTki,
    connectorCfg: afterConnectorCfg,
    acctInvoices: afterAcctInvoices,
    jobs,
    jobInvoices: afterJobInvoices,
    ignoredInvRows,
  });

  // Handled alert indexes
  const handledAmByHash = new Map();
  for (const r of alertMemRows) {
    if (HANDLED_ALERT_STATUSES.has(r.status) || r.ignore_reason) {
      if (r.fingerprint_hash) handledAmByHash.set(r.fingerprint_hash, r);
    }
  }
  const handledPaBySubj = new Map();
  const handledPaByFp = new Map();
  for (const r of pulseAlertRows) {
    if (r.alert_type !== "invoiceDashboardDiscr") continue;
    if (HANDLED_ALERT_STATUSES.has(r.status) || r.ignore_reason) {
      handledPaBySubj.set(r.subject_key, r);
      if (r.legacy_fingerprint_hash) handledPaByFp.set(r.legacy_fingerprint_hash, r);
    }
  }

  const findMatchingBeforeAlert_ = (aAlert) => {
    const aKeys = canonicalInvKeyFromRef_(aAlert._canonicalBaseRef, displayRule);
    return (
      beforeInvEval.alerts.find((b) => aAlert._accountingId && b._accountingId && b._accountingId === aAlert._accountingId) ||
      beforeInvEval.alerts.find((b) => b._canonicalBaseRef.toLowerCase() === aKeys.clean) ||
      beforeInvEval.alerts.find((b) => b._matchBaseNoSuffix === aKeys.clean || b._matchBaseNoSuffix === aKeys.base) ||
      beforeInvEval.alerts.find((b) => {
        const bKeys = canonicalInvKeyFromRef_(b._canonicalBaseRef, displayRule);
        return (
          (bKeys.disp === aKeys.disp || (aKeys.noZero && bKeys.noZero === aKeys.noZero)) &&
          String(b.data?.accounting?.[0] || "").toLowerCase() === String(aAlert.data?.accounting?.[0] || "").toLowerCase() &&
          String(b.data?.accounting?.[3] || "") === String(aAlert.data?.accounting?.[3] || "")
        );
      }) ||
      null
    );
  };

  const rehashPlan = {
    alertMemory: [],
    pulseAlerts: [],
    handledHashMap: {},
  };

  const isBeforeHandled = (bAlert) =>
    Boolean(
      bAlert &&
      (handledAmByHash.has(bAlert.fingerprintHash) ||
        handledAmByHash.has(bAlert.legacyFingerprintHash) ||
        handledPaBySubj.has(bAlert._derived.subjectKey) ||
        handledPaByFp.has(bAlert.fingerprintHash))
    );

  const beforeUnhandled = beforeInvEval.alerts.filter((b) => !isBeforeHandled(b));
  const beforeUnhandledKeys = new Set();
  for (const b of beforeUnhandled) {
    const bk = canonicalInvKeyFromRef_(b._canonicalBaseRef, displayRule);
    if (b._accountingId) beforeUnhandledKeys.add(`id:${b._accountingId}`);
    if (bk.clean) beforeUnhandledKeys.add(`ref:${bk.clean}`);
    if (bk.base) beforeUnhandledKeys.add(`base:${bk.base}`);
    if (bk.disp) beforeUnhandledKeys.add(`disp:${bk.disp}`);
    if (bk.noZero) beforeUnhandledKeys.add(`nz:${bk.noZero}`);
  }

  const afterUnhandled = [];
  const newFalseInvDisc = [];
  for (const aAlert of afterInvEval.alerts) {
    const matchedBefore = findMatchingBeforeAlert_(aAlert);
    const directHandledAm = handledAmByHash.get(aAlert.fingerprintHash) || handledAmByHash.get(aAlert.legacyFingerprintHash);
    const directHandledPa = handledPaBySubj.get(aAlert._derived.subjectKey) || handledPaByFp.get(aAlert.fingerprintHash);
    const beforeHandledAm = matchedBefore ? (handledAmByHash.get(matchedBefore.fingerprintHash) || handledAmByHash.get(matchedBefore.legacyFingerprintHash)) : null;
    const beforeHandledPa = matchedBefore ? (handledPaBySubj.get(matchedBefore._derived.subjectKey) || handledPaByFp.get(matchedBefore.fingerprintHash)) : null;

    if (directHandledAm || directHandledPa || beforeHandledAm || beforeHandledPa) {
      const amRow = directHandledAm || beforeHandledAm;
      if (amRow && amRow.fingerprint_hash !== aAlert.fingerprintHash) {
        const newSummary = aAlert.summary?.summary || amRow.alert_summary;
        rehashPlan.alertMemory.push({
          id: amRow.id,
          oldHash: amRow.fingerprint_hash,
          newHash: aAlert.fingerprintHash,
          alertSummary: newSummary,
        });
        rehashPlan.handledHashMap[amRow.fingerprint_hash] = "superseded";
        rehashPlan.handledHashMap[aAlert.fingerprintHash] = amRow.status || "ignored";
      }
      const paRow = directHandledPa || beforeHandledPa;
      if (
        paRow &&
        (paRow.subject_key !== aAlert._derived.subjectKey ||
          paRow.legacy_fingerprint_hash !== aAlert.fingerprintHash ||
          paRow.handled_condition_hash !== aAlert._derived.conditionHash ||
          paRow.accounting_invoice_id !== aAlert._accountingId)
      ) {
        rehashPlan.pulseAlerts.push({
          id: paRow.id,
          oldSubjectKey: paRow.subject_key,
          newSubjectKey: aAlert._derived.subjectKey,
          conditionHash: aAlert._derived.conditionHash,
          handledConditionHash: aAlert._derived.conditionHash,
          legacyFingerprintHash: aAlert.fingerprintHash,
          accountingInvoiceId: aAlert._accountingId || null,
          alertSummary: aAlert.summary?.summary || paRow.alert_summary,
        });
      }
      continue;
    }

    afterUnhandled.push(aAlert);
    const ak = canonicalInvKeyFromRef_(aAlert._canonicalBaseRef, displayRule);
    const wasAlreadyUnhandled =
      (aAlert._accountingId && beforeUnhandledKeys.has(`id:${aAlert._accountingId}`)) ||
      (ak.clean && beforeUnhandledKeys.has(`ref:${ak.clean}`)) ||
      (ak.base && beforeUnhandledKeys.has(`base:${ak.base}`)) ||
      (ak.disp && beforeUnhandledKeys.has(`disp:${ak.disp}`)) ||
      (ak.noZero && beforeUnhandledKeys.has(`nz:${ak.noZero}`));
    if (!wasAlreadyUnhandled) {
      newFalseInvDisc.push({
        invNo: aAlert._canonicalBaseRef,
        flags: aAlert.data?.flags,
        summary: aAlert.summary?.summary || "",
      });
    }
  }

  const afterBaseKeys = new Set();
  for (const a of afterInvEval.alerts) {
    const ak = canonicalInvKeyFromRef_(a._canonicalBaseRef, displayRule);
    if (a._accountingId) afterBaseKeys.add(`id:${a._accountingId}`);
    if (ak.clean) afterBaseKeys.add(`ref:${ak.clean}`);
    if (ak.base) afterBaseKeys.add(`base:${ak.base}`);
    if (ak.disp) afterBaseKeys.add(`disp:${ak.disp}`);
    if (ak.noZero) afterBaseKeys.add(`nz:${ak.noZero}`);
  }
  const clearedInvDisc = beforeUnhandled.filter((b) => {
    const bk = canonicalInvKeyFromRef_(b._canonicalBaseRef, displayRule);
    return !(
      (b._accountingId && afterBaseKeys.has(`id:${b._accountingId}`)) ||
      (bk.clean && afterBaseKeys.has(`ref:${bk.clean}`)) ||
      (bk.base && afterBaseKeys.has(`base:${bk.base}`)) ||
      (bk.disp && afterBaseKeys.has(`disp:${bk.disp}`)) ||
      (bk.noZero && afterBaseKeys.has(`nz:${bk.noZero}`))
    );
  });

  // Proactive checks BEFORE vs AFTER
  const hasCrm = Boolean(beforeTki?.crm_tool && !/^none$/i.test(String(beforeTki.crm_tool)));
  const hasInv = Boolean(beforeTki?.accounting_tool && !/^none$/i.test(String(beforeTki.accounting_tool)));
  const afterBundle = buildProactiveBundleClone_(beforeBundle, {
    acctInvoices: afterAcctInvoices,
    jobInvoices: afterJobInvoices,
    tki: afterTki,
    connectorCfg: afterConnectorCfg,
  });
  const [beforeProRes, afterProRes] = await Promise.all([
    runRelationalProactiveChecksForClient(ctx, { hasCRM: hasCrm, hasInvoice: hasInv, hasExpense: hasInv, bundle: beforeBundle }),
    runRelationalProactiveChecksForClient(ctx, { hasCRM: hasCrm, hasInvoice: hasInv, hasExpense: hasInv, bundle: afterBundle }),
  ]);

  const flatPro = (res) => {
    const arr = Array.isArray(res)
      ? res
      : (Array.isArray(res?.allAlerts) ? res.allAlerts : (Array.isArray(res?.alerts) ? res.alerts : []));
    return arr.map((a) => {
      const key = `${a.alertType}|${a.stableJobKey || a.invoiceRef || a.projectCode || a.alertKey || ""}`.toLowerCase();
      const baseKey = `${a.alertType}|${String(a.invoiceRef || a.stableJobKey || a.alertKey || "").replace(/-\d+$/, "")}`.toLowerCase();
      return { alert: a, key, baseKey };
    });
  };
  const bPro = flatPro(beforeProRes);
  const aPro = flatPro(afterProRes);
  const bProKeys = new Set(bPro.flatMap((x) => [x.key, x.baseKey]));
  const aProKeys = new Set(aPro.flatMap((x) => [x.key, x.baseKey]));
  const newProactive = aPro
    .filter((x) => !bProKeys.has(x.key) && !bProKeys.has(x.baseKey))
    .map((x) => ({ type: x.alert.alertType, ref: x.alert.invoiceRef || x.alert.stableJobKey || "", heading: x.alert.heading || x.alert.alertKey || "" }));
  const clearedProactive = bPro
    .filter((x) => !aProKeys.has(x.key) && !aProKeys.has(x.baseKey))
    .map((x) => ({ type: x.alert.alertType, ref: x.alert.invoiceRef || x.alert.stableJobKey || "", heading: x.alert.heading || x.alert.alertKey || "" }));

  return {
    summary: {
      client: client.client_name,
      invDiscUnhandledBefore: beforeUnhandled.length,
      invDiscUnhandledAfter: afterUnhandled.length,
      newFalseInvDisc: newFalseInvDisc.length,
      clearedInvDisc: clearedInvDisc.length,
      proactiveBefore: bPro.length,
      proactiveAfter: aPro.length,
      newProactive: newProactive.length,
      clearedProactive: clearedProactive.length,
      handledAlertsRehashed: rehashPlan.alertMemory.length + rehashPlan.pulseAlerts.length,
    },
    details: {
      newFalseInvDisc,
      clearedInvDisc: clearedInvDisc.map((c) => ({ invNo: c._canonicalBaseRef, summary: c.summary?.summary || "" })),
      newProactive,
      clearedProactive,
    },
    rehashPlan,
    ok: newFalseInvDisc.length === 0 && newProactive.length === 0,
  };
}

async function main() {
  loadEnvLocalIfNeeded();
  const args = parseArgs(process.argv.slice(2));
  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured (missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
  }

  const [schemaStatus, pulseAlertsSchema] = await Promise.all([
    checkInvoiceLineAllocationsSchemaStatus({ supabase: sb, bypassCache: true }),
    checkPulseAlertsSchemaStatus(sb, { forceRefresh: true }).catch(() => ({ alertsTableReady: false })),
  ]);
  console.log(
    `Mode: ${args.apply ? "APPLY (LIVE WRITES)" : "DRY-RUN (READ-ONLY)"} | Migration 0069 ready: ${schemaStatus.lineAllocationsReady} | pulse_alerts ready: ${pulseAlertsSchema.alertsTableReady}`
  );

  if (args.apply && !schemaStatus.lineAllocationsReady) {
    throw new Error(
      "Refusing --apply: Migration 0069 (pulse_job_invoices.accounting_line_ids) has not been executed in Supabase yet."
    );
  }

  const { data: allClients, error: clientsErr } = await sb
    .from("clients")
    .select("id, client_name, client_sheet_id, master_sheet_id, recon_sheet_id, status, metadata")
    .order("client_name", { ascending: true });
  if (clientsErr) throw clientsErr;

  let targetClients = (allClients || []).filter(
    (c) => !INACTIVE_STATUSES.has(String(c.status || "active").trim().toLowerCase())
  );
  if (args.clientFilter) {
    const q = args.clientFilter.toLowerCase();
    targetClients = targetClients.filter((c) => String(c.client_name || "").trim().toLowerCase() === q);
    if (targetClients.length === 0) {
      throw new Error(`No active client matched --client "${args.clientFilter}".`);
    }
  }

  const invoiceSelectCols = schemaStatus.lineAllocationsReady
    ? "id, client_id, job_id, retainer_period_id, invoice_ref, amount, send_date, days_to_pay, status, of_which_recharged, cost_month, is_placeholder, accounting_invoice_id, accounting_line_ids, field_notes, raw_cells, row_offset, slot_index, updated_at"
    : "id, client_id, job_id, retainer_period_id, invoice_ref, amount, send_date, days_to_pay, status, of_which_recharged, cost_month, is_placeholder, accounting_invoice_id, field_notes, raw_cells, row_offset, slot_index, updated_at";

  const todayYmd = getTodayLondonYmd();
  const slotRows = [];
  const finRows = [];
  const alertRows = [];
  const allFindings = [];
  const totals = {
    clients: 0,
    needsLinesToWhole: 0,
    cronDupsRestored: 0,
    realJobSlots: 0,
    refsToCanonicalize: 0,
    fksToLink: 0,
    splitSlotsGainingLineIds: 0,
    financialFailures: 0,
    newFalseInvDisc: 0,
    clearedInvDisc: 0,
    newProactive: 0,
    clearedProactive: 0,
    handledAlertsRehashed: 0,
  };

  for (const client of targetClients) {
    const ctx = {
      clientId: client.id,
      clientName: client.client_name,
      clientSheetId: client.client_sheet_id,
      masterSheetId: client.master_sheet_id,
      reconSheetId: client.recon_sheet_id,
      connectorPullMode: "native",
      masterMode: "supabase",
      comparisonExecMode: "relational",
    };

    const [tki, connectorCfg, acctRes, jobsRes, jobInvRes, periodsRes] = await Promise.all([
      loadTenantKeyInfo(client.id, { supabase: sb }).catch(() => null),
      loadTenantConnectorConfig(client.id, { supabase: sb }).catch(() => null),
      fetchAllPagedRows((from, to) =>
        sb
          .from("accounting_invoices")
          .select("id, client_id, external_id, record_kind, source_record_key, invoice_number, contact_name, issue_date, due_date, fully_paid_date, total, sub_total, tax_total, amount_due, amount_paid, line_items, status, invoice_type, currency_code, currency_rate, recharged_amount, sent_to_contact, raw_row, reference, description, tracking_category")
          .eq("client_id", client.id)
          .eq("record_kind", "invoice")
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", client.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_job_invoices")
          .select(invoiceSelectCols)
          .eq("client_id", client.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_retainer_periods")
          .select("id, job_id, period_index, period_ym")
          .eq("client_id", client.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
    ]);
    if (acctRes.error) throw new Error(`Failed loading accounting_invoices for ${client.client_name}: ${acctRes.error.message}`);
    if (jobsRes.error) throw new Error(`Failed loading pulse_jobs for ${client.client_name}: ${jobsRes.error.message}`);
    if (jobInvRes.error) throw new Error(`Failed loading pulse_job_invoices for ${client.client_name}: ${jobInvRes.error.message}`);
    if (periodsRes.error) throw new Error(`Failed loading pulse_retainer_periods for ${client.client_name}: ${periodsRes.error.message}`);

    const acctInvoices = acctRes.data || [];
    const jobs = jobsRes.data || [];
    const jobInvoices = jobInvRes.data || [];
    const periods = periodsRes.data || [];
    const jobsById = new Map(jobs.map((j) => [j.id, j]));

    const restorationPlan = planCronDuplicatePlaceholderRestorations_({ client, jobInvoices, periods });
    if (restorationPlan.unhandledCollisions.length > 0) {
      throw new Error(
        `Unhandled cron-duplicate collisions on ${client.client_name}: ${JSON.stringify(restorationPlan.unhandledCollisions)}`
      );
    }
    const restoredJobInvoices = applyCronRestorationsInMemory_(jobInvoices, restorationPlan);

    let plan = planClientSlotUpdates({ client, tki, connectorCfg, acctInvoices, jobInvoices: restoredJobInvoices });
    let afterAcctInvoices = acctInvoices;

    // Read-only live Whole preview for legacy "Lines" tenants in --dry-run
    if (!args.apply && plan.summary.needsLinesToWhole) {
      try {
        const pullPreview = await pullNativeAccountingInvoices(ctx, {
          persistToDb: false,
          skipComparisonRecompute: true,
        });
        if (pullPreview?.success && Array.isArray(pullPreview.nextGrid) && pullPreview.nextGrid.length > 1) {
          const parsedWhole = parseInvFromAppGrid({
            clientId: client.id,
            clientName: client.client_name,
            grid: pullPreview.nextGrid,
          });
          const existingBySrcKey = new Map(
            acctInvoices.map((r) => [String(r.source_record_key || r.external_id || "").toLowerCase(), r.id])
          );
          afterAcctInvoices = (parsedWhole.rows || []).map((r) => ({
            ...r,
            id:
              existingBySrcKey.get(String(r.source_record_key || r.external_id || "").toLowerCase()) ||
              deterministicSyntheticUuid(`${client.id}:${r.source_record_key || r.external_id || r.invoice_number}`),
          }));
          plan = planClientSlotUpdates({
            client,
            tki,
            connectorCfg,
            acctInvoices: afterAcctInvoices,
            jobInvoices: restoredJobInvoices,
            forceLegacySuffixOrdinal: true,
          });
          console.log(`  [Preview Whole] ${client.client_name}: fetched ${afterAcctInvoices.length} live Whole document(s) read-only.`);
        } else {
          console.warn(`  [Preview Whole] ${client.client_name}: read-only pull unavailable (${pullPreview?.lastError || "empty"}), using current rows.`);
        }
      } catch (previewErr) {
        console.warn(`  [Preview Whole] ${client.client_name}: read-only pull failed (${previewErr?.message}), using current rows.`);
      }
    }

    const afterJobInvoices = applyPlannedUpdatesInMemory_(restoredJobInvoices, plan.updates);
    const afterTki = buildAfterTki_(tki, plan.displayRuleToPersist);
    const afterConnectorCfg = buildAfterConnectorCfg_(connectorCfg, plan.needsHeaderF1Reset);

    const finSim = await simulateClientFinancialImpact_({
      sb,
      client,
      beforeTki: tki,
      afterTki,
      beforeAcctInvoices: acctInvoices,
      afterAcctInvoices,
      beforeJobInvoices: restoredJobInvoices,
      afterJobInvoices,
      plannedUpdates: plan.updates,
      restorationPlan,
      todayYmd,
    });

    const alertSim = await simulateClientAlertImpact_({
      sb,
      client,
      ctx,
      beforeTki: tki,
      afterTki,
      beforeConnectorCfg: connectorCfg,
      afterConnectorCfg,
      beforeAcctInvoices: acctInvoices,
      afterAcctInvoices,
      jobs,
      beforeJobInvoices: restoredJobInvoices,
      afterJobInvoices,
      displayRule: plan.displayRuleToPersist,
      pulseAlertsSchemaReady: Boolean(pulseAlertsSchema.alertsTableReady),
    });

    slotRows.push({
      ...plan.summary,
      cronDupsRestored: restorationPlan.restoredCount,
    });
    finRows.push(finSim.summary);
    alertRows.push(alertSim.summary);

    totals.clients++;
    if (plan.summary.needsLinesToWhole) totals.needsLinesToWhole++;
    totals.cronDupsRestored += restorationPlan.restoredCount;
    totals.realJobSlots += plan.summary.realJobSlots;
    totals.refsToCanonicalize += plan.summary.refsToCanonicalize;
    totals.fksToLink += plan.summary.fksToLink;
    totals.splitSlotsGainingLineIds += plan.summary.splitSlotsGainingLineIds;
    if (!finSim.ok) totals.financialFailures++;
    totals.newFalseInvDisc += alertSim.summary.newFalseInvDisc;
    totals.clearedInvDisc += alertSim.summary.clearedInvDisc;
    totals.newProactive += alertSim.summary.newProactive;
    totals.clearedProactive += alertSim.summary.clearedProactive;
    totals.handledAlertsRehashed += alertSim.summary.handledAlertsRehashed;

    if (
      !finSim.ok ||
      alertSim.details.newFalseInvDisc.length > 0 ||
      alertSim.details.clearedInvDisc.length > 0 ||
      alertSim.details.newProactive.length > 0 ||
      alertSim.details.clearedProactive.length > 0
    ) {
      allFindings.push({
        client: client.client_name,
        finDetails: finSim.details,
        alertDetails: alertSim.details,
      });
    }

    if (!args.apply) continue;

    if ((!finSim.ok || !alertSim.ok) && !args.allowDeltas) {
      console.error(
        `  ABORTED ${client.client_name}: financialOk=${finSim.ok}, alertsOk=${alertSim.ok}. Re-run with --allow-deltas only after reviewing dry-run output.`
      );
      process.exitCode = 1;
      continue;
    }

    console.log(`\nApplying migration for ${client.client_name}...`);

    const dirtyBridgeTabs = new Set();

    // 1. Restore any cron-overwritten placeholders FIRST (06:20 Thrive / 06:30 ANRPR)
    if (restorationPlan.deleteIds.length > 0) {
      const { error: delLayoutErr } = await sb
        .from("pulse_sheet_bridge_layout_map")
        .delete()
        .eq("client_id", client.id)
        .eq("entity_type", "job_invoice")
        .in("entity_id", restorationPlan.deleteIds);
      if (delLayoutErr) {
        console.warn(`  Warning deleting layout_map rows for ${client.client_name}: ${delLayoutErr.message}`);
      }
      const { error: delInvErr } = await sb
        .from("pulse_job_invoices")
        .delete()
        .eq("client_id", client.id)
        .in("id", restorationPlan.deleteIds);
      if (delInvErr) throw new Error(`Failed deleting duplicate cron rows on ${client.client_name}: ${delInvErr.message}`);
    }
    for (const rp of restorationPlan.restorePatches) {
      const { error: rpErr } = await sb
        .from("pulse_job_invoices")
        .update(rp.patch)
        .eq("id", rp.id)
        .eq("client_id", client.id);
      if (rpErr) throw new Error(`Failed restoring placeholder ${rp.id} on ${client.client_name}: ${rpErr.message}`);
      const jobRec = jobsById.get(rp.job_id);
      dirtyBridgeTabs.add(String(jobRec?.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed");
    }
    if (restorationPlan.restoredCount > 0) {
      console.log(`  Restored ${restorationPlan.restoredCount} cron-overwritten placeholder slot(s) (${restorationPlan.deleteIds.length} deleted, ${restorationPlan.restorePatches.length} restored/adjusted).`);
    }

    const nextAutoCfg = afterTki?.automation_config || {};
    if (plan.summary.needsLinesToWhole || !tki?.automation_config?.invoiceNumberFormatting) {
      await upsertTenantKeyInfo(
        { clientId: client.id, clientName: client.client_name },
        { invoice_method: "Whole", automation_config: nextAutoCfg },
        { supabase: sb }
      );
    }

    if (plan.needsHeaderF1Reset && connectorCfg?.inv_app_list_meta) {
      await patchTenantConnectorConfig(
        client.id,
        { inv_app_list_meta: afterConnectorCfg.inv_app_list_meta },
        { supabase: sb, clientName: client.client_name }
      );
    }

    let freshAcctInvoices = acctInvoices;
    let freshPlan = plan;
    if (plan.summary.needsLinesToWhole) {
      await pullNativeAccountingInvoices(ctx, { persistToDb: true, skipComparisonRecompute: true });
      const freshAcctRes = await fetchAllPagedRows((from, to) =>
        sb
          .from("accounting_invoices")
          .select("id, client_id, external_id, record_kind, source_record_key, invoice_number, contact_name, issue_date, due_date, fully_paid_date, total, sub_total, tax_total, amount_due, amount_paid, line_items, status, invoice_type, currency_code, currency_rate, recharged_amount, sent_to_contact, raw_row, reference, description, tracking_category")
          .eq("client_id", client.id)
          .eq("record_kind", "invoice")
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (freshAcctRes.error) throw new Error(`Failed reloading accounting_invoices for ${client.client_name}: ${freshAcctRes.error.message}`);
      freshAcctInvoices = freshAcctRes.data || [];
      const refreshedTki = await loadTenantKeyInfo(client.id, { supabase: sb }).catch(() => afterTki);
      freshPlan = planClientSlotUpdates({
        client,
        tki: refreshedTki,
        connectorCfg: afterConnectorCfg,
        acctInvoices: freshAcctInvoices,
        jobInvoices: restoredJobInvoices,
        forceLegacySuffixOrdinal: true,
      });
    }

    let updatedRows = 0;
    for (const u of freshPlan.updates) {
      const patch = {};
      if (u.canonicalRef) {
        patch.invoice_ref = u.canonicalRef;
        if (Array.isArray(u.slot.raw_cells) && u.slot.raw_cells.length > 1) {
          const nextRaw = [...u.slot.raw_cells];
          nextRaw[1] = u.canonicalRef;
          patch.raw_cells = nextRaw;
        }
      }
      if (u.accountingInvoiceId) patch.accounting_invoice_id = u.accountingInvoiceId;
      if (u.lineIds) {
        Object.assign(
          patch,
          buildJobInvoiceLineIdsDbPatch(
            { accounting_line_ids: u.lineIds, field_notes: u.slot.field_notes },
            { typedReady: schemaStatus.lineAllocationsReady, existingFieldNotes: u.slot.field_notes }
          )
        );
      }
      if (Object.keys(patch).length === 0) continue;
      const { error: updErr } = await sb
        .from("pulse_job_invoices")
        .update(patch)
        .eq("id", u.slot.id)
        .eq("client_id", client.id);
      if (updErr) throw new Error(`Failed updating slot ${u.slot.id} on ${client.client_name}: ${updErr.message}`);
      const jobRec = jobsById.get(u.slot.job_id);
      dirtyBridgeTabs.add(String(jobRec?.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed");
      updatedRows++;
    }

    // Rehash handled alert_memory, pma_tasks, pulse_alerts & Redis handled hashes
    const freshAlertSim = await simulateClientAlertImpact_({
      sb,
      client,
      ctx,
      beforeTki: tki,
      afterTki: afterTki,
      beforeConnectorCfg: connectorCfg,
      afterConnectorCfg,
      beforeAcctInvoices: acctInvoices,
      afterAcctInvoices: freshAcctInvoices,
      jobs,
      beforeJobInvoices: restoredJobInvoices,
      afterJobInvoices: applyPlannedUpdatesInMemory_(restoredJobInvoices, freshPlan.updates),
      displayRule: freshPlan.displayRuleToPersist,
      pulseAlertsSchemaReady: Boolean(pulseAlertsSchema.alertsTableReady),
    });
    for (const am of freshAlertSim.rehashPlan.alertMemory) {
      const { error: amErr } = await sb.from("alert_memory").update({ fingerprint_hash: am.newHash, alert_summary: am.alertSummary }).eq("id", am.id).eq("client_name", client.client_name);
      if (amErr) throw new Error(`Failed updating alert_memory ${am.id}: ${amErr.message}`);
      const { error: tskErr } = await sb.from("pma_tasks").update({ fingerprint_hash: am.newHash }).eq("client_name", client.client_name).eq("fingerprint_hash", am.oldHash);
      if (tskErr) throw new Error(`Failed updating pma_tasks for fingerprint ${am.oldHash}: ${tskErr.message}`);
    }
    for (const pa of freshAlertSim.rehashPlan.pulseAlerts) {
      const { error: paErr } = await sb
        .from("pulse_alerts")
        .update({
          subject_key: pa.newSubjectKey,
          condition_hash: pa.conditionHash,
          handled_condition_hash: pa.handledConditionHash,
          legacy_fingerprint_hash: pa.legacyFingerprintHash,
          accounting_invoice_id: pa.accountingInvoiceId,
          alert_summary: pa.alertSummary,
        })
        .eq("id", pa.id)
        .eq("client_id", client.id);
      if (paErr) throw new Error(`Failed updating pulse_alerts ${pa.id}: ${paErr.message}`);
      if (pa.oldSubjectKey !== pa.newSubjectKey) {
        const { error: tskSkErr } = await sb.from("pma_tasks").update({ subject_key: pa.newSubjectKey }).eq("client_id", client.id).eq("subject_key", pa.oldSubjectKey);
        if (tskSkErr) throw new Error(`Failed updating pma_tasks subject_key ${pa.oldSubjectKey}: ${tskSkErr.message}`);
      }
    }
    if (Object.keys(freshAlertSim.rehashPlan.handledHashMap).length > 0) {
      await updateHandledAlertHashesBatch(process.env.AUTOMATION_COMMANDER_SHEET_ID || "", freshAlertSim.rehashPlan.handledHashMap).catch(() => {});
    }

    if (restorationPlan.restoredCount > 0) {
      await recalculateClientPureRelational({
        clientId: client.id,
        clientName: client.client_name,
        persist: true,
      });
    }

    await computeAndPersistRelationalDiscrepancies(ctx, { domains: ["inv"], source: "db" });

    if (String(client.metadata?.sheet_bridge_mode || "").toLowerCase() === "live" && dirtyBridgeTabs.size > 0) {
      scheduleOutboundSheetBridgeSync(client.client_name, [...dirtyBridgeTabs]);
      await waitForPendingOutboundSheetBridge(client.client_name).catch(() => null);
    }

    console.log(
      `  Done ${client.client_name}: updated ${updatedRows} slot(s), rehashed ${freshAlertSim.rehashPlan.alertMemory.length} alert_memory + ${freshAlertSim.rehashPlan.pulseAlerts.length} pulse_alerts.`
    );
  }

  console.log("\nTable 1 — Canonical Invoice & Lines-Retirement Summary:");
  console.table(slotRows);

  console.log("\nTable 2 — Financial Zero-Impact Verification Summary (Read-Only Simulation):");
  console.table(finRows);

  console.log("\nTable 3 — Invoice Discrepancies & Proactive Alerts Summary (Read-Only Simulation):");
  console.table(alertRows);

  console.log("\nTotals:", totals);

  if (allFindings.length > 0) {
    console.log("\nDetailed Findings (non-zero deltas or added/cleared alerts):");
    for (const f of allFindings) {
      console.log(`\n• ${f.client}`);
      if (f.finDetails.firstPnlDiff) console.log(`  P&L diff: ${f.finDetails.firstPnlDiff}`);
      if (f.finDetails.firstCashDiff) console.log(`  Cash diff: ${f.finDetails.firstCashDiff}`);
      if (f.finDetails.firstVatDiff) console.log(`  VAT diff: ${f.finDetails.firstVatDiff}`);
      if (f.finDetails.commMonthShifts.length) {
        console.log(`  Commission shifts (${f.finDetails.commMonthShifts.length}):`, f.finDetails.commMonthShifts.slice(0, 5));
      }
      if (f.alertDetails.newFalseInvDisc.length) {
        console.log(`  NEW InvComp alerts (${f.alertDetails.newFalseInvDisc.length}):`, f.alertDetails.newFalseInvDisc.slice(0, 10));
      }
      if (f.alertDetails.clearedInvDisc.length) {
        console.log(`  CLEARED InvComp alerts (${f.alertDetails.clearedInvDisc.length}):`, f.alertDetails.clearedInvDisc.slice(0, 5));
      }
      if (f.alertDetails.newProactive.length) {
        console.log(`  NEW proactive alerts (${f.alertDetails.newProactive.length}):`, f.alertDetails.newProactive.slice(0, 10));
      }
      if (f.alertDetails.clearedProactive.length) {
        console.log(`  CLEARED proactive alerts (${f.alertDetails.clearedProactive.length}):`, f.alertDetails.clearedProactive.slice(0, 5));
      }
    }
  }
}

main()
  .catch((err) => {
    console.error("Migration script failed:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (redisClient?.isOpen) {
        await redisClient.quit();
      } else if (redisClient?.disconnect) {
        redisClient.disconnect();
      }
    } catch {
      // ignore close errors
    }
    process.exit(process.exitCode || 0);
  });
