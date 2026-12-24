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
 *
 * Security & Safety (`AGENTS.md` Rules 15, 16):
 *   - Strictly defaults to `--dry-run` (zero DB/Sheet mutations).
 *   - Refuses `--apply` until Migration 0069 (`accounting_line_ids`) is applied.
 *   - Uses `fetchAllPagedRows` for all high-volume tables.
 *   - Never references retired table `pulse_master_sync_configs`.
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/migrate-canonical-invoices-and-retire-lines.mjs --dry-run
 *   node --env-file=.env.local scripts/migrate-canonical-invoices-and-retire-lines.mjs --dry-run --client "ANRPR"
 *   node --env-file=.env.local scripts/migrate-canonical-invoices-and-retire-lines.mjs --apply --client "APPTEST"
 * ============================================================================
 */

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
import { computeAndPersistRelationalDiscrepancies } from "../services/relationalComparisonEngine.js";
import { scheduleOutboundSheetBridgeSync, waitForPendingOutboundSheetBridge } from "../services/clientSheetBridgeService.js";
import { redisClient } from "../services/redisClient.js";
import { isPlaceholderInvoice } from "../utils/helpers.js";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);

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
    clientFilter: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--dry-run") args.apply = false;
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
  const slotMatches = new Map(); // slot.id -> { slot, matchedAcct, canonicalRef, suffixOrdinal }
  const slotsByAcctId = new Map(); // acct.id -> array of match entries

  for (const slot of realSlots) {
    const rawRef = String(slot.invoice_ref || "").replace(/^['#]+/, "").trim();
    let matchedAcct = (slot.accounting_invoice_id && acctById.get(slot.accounting_invoice_id)) || null;
    let suffixOrdinal = null;

    if (parseLegacySuffix) {
      const m = /^(.+)-(\d+)$/.exec(rawRef);
      if (m) {
        suffixOrdinal = parseInt(m[2], 10);
      }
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
        // Legacy "Lines" accounting_invoices row: preview base canonical invoice number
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
    const needsFkLink = Boolean(matchedAcct?.id && !slot.accounting_invoice_id);
    const existingLineIds = extractJobInvoiceLineIds(slot);
    let proposedLineIds = existingLineIds;

    if (existingLineIds.length === 0 && matchedAcct) {
      const nonZeroLines = getNonZeroLineEntries(matchedAcct);
      const siblings = (slotsByAcctId.get(matchedAcct.id) || []).filter((e) => !isBalanceTranche(e.slot));
      if (parseLegacySuffix && suffixOrdinal !== null) {
        if (nonZeroLines.length >= suffixOrdinal && nonZeroLines[suffixOrdinal - 1]?.lineId) {
          proposedLineIds = [nonZeroLines[suffixOrdinal - 1].lineId];
        } else {
          // On legacy "Lines" tenants, line ordinals become real line IDs once re-pulled in Whole mode
          proposedLineIds = [`__pending_whole_line_${suffixOrdinal}__`];
        }
      } else if (siblings.length === 1 && nonZeroLines.length > 0) {
        const allIds = normalizeInvoiceLineIds(nonZeroLines.map((l) => l.lineId));
        if (allIds.length > 0) proposedLineIds = allIds;
      } else if (siblings.length > 1 && nonZeroLines.length >= siblings.length) {
        // Attempt deterministic exact-amount line matching (one-to-one) across split siblings
        const slotAmt = round2(Number(slot.amount) || 0);
        const usedIds = new Set();
        for (const sib of siblings) {
          const sibIds = extractJobInvoiceLineIds(sib.slot);
          for (const id of sibIds) usedIds.add(id);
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

async function main() {
  loadEnvLocalIfNeeded();
  const args = parseArgs(process.argv.slice(2));
  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured (missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
  }

  const schemaStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase: sb, bypassCache: true });
  console.log(
    `Mode: ${args.apply ? "APPLY (LIVE WRITES)" : "DRY-RUN (READ-ONLY)"} | Migration 0069 accounting_line_ids ready: ${schemaStatus.lineAllocationsReady}`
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
    ? "id, client_id, job_id, invoice_ref, amount, send_date, status, is_placeholder, accounting_invoice_id, accounting_line_ids, field_notes, raw_cells, row_offset, slot_index"
    : "id, client_id, job_id, invoice_ref, amount, send_date, status, is_placeholder, accounting_invoice_id, field_notes, raw_cells, row_offset, slot_index";

  const rows = [];
  const totals = {
    clients: 0,
    needsLinesToWhole: 0,
    realJobSlots: 0,
    refsToCanonicalize: 0,
    fksToLink: 0,
    splitSlotsGainingLineIds: 0,
  };

  for (const client of targetClients) {
    const [tki, connectorCfg, acctRes, jobInvRes] = await Promise.all([
      loadTenantKeyInfo(client.id, { supabase: sb }).catch(() => null),
      loadTenantConnectorConfig(client.id, { supabase: sb, clientName: client.client_name }).catch(() => null),
      fetchAllPagedRows((from, to) =>
        sb
          .from("accounting_invoices")
          .select("id, client_id, external_id, record_kind, invoice_number, contact_name, issue_date, total, sub_total, line_items, status, invoice_type, currency_rate")
          .eq("client_id", client.id)
          .eq("record_kind", "invoice")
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
    ]);
    if (acctRes.error) throw new Error(`Failed loading accounting_invoices for ${client.client_name}: ${acctRes.error.message}`);
    if (jobInvRes.error) throw new Error(`Failed loading pulse_job_invoices for ${client.client_name}: ${jobInvRes.error.message}`);
    const acctInvoices = acctRes.data || [];
    const jobInvoices = jobInvRes.data || [];

    const plan = planClientSlotUpdates({
      client,
      tki,
      connectorCfg,
      acctInvoices,
      jobInvoices,
    });

    rows.push(plan.summary);
    totals.clients++;
    if (plan.summary.needsLinesToWhole) totals.needsLinesToWhole++;
    totals.realJobSlots += plan.summary.realJobSlots;
    totals.refsToCanonicalize += plan.summary.refsToCanonicalize;
    totals.fksToLink += plan.summary.fksToLink;
    totals.splitSlotsGainingLineIds += plan.summary.splitSlotsGainingLineIds;

    if (!args.apply) continue;

    console.log(`\nApplying migration for ${client.client_name}...`);

    // 1. Persist display format rule, set invoice_method = "Whole", set inv_app_list_meta.headerRows[0][5] = "Full"
    const nextAutoCfg = {
      ...(tki?.automation_config && typeof tki.automation_config === "object" ? tki.automation_config : {}),
      invoiceNumberFormatting: plan.displayRuleToPersist || "Full",
    };
    if (plan.summary.needsLinesToWhole || !tki?.automation_config?.invoiceNumberFormatting) {
      await upsertTenantKeyInfo(
        { clientId: client.id, clientName: client.client_name },
        {
          invoice_method: "Whole",
          automation_config: nextAutoCfg,
        },
        { supabase: sb }
      );
    }

    if (plan.needsHeaderF1Reset && connectorCfg?.inv_app_list_meta) {
      const nextMeta = JSON.parse(JSON.stringify(connectorCfg.inv_app_list_meta));
      if (!Array.isArray(nextMeta.headerRows)) nextMeta.headerRows = [[]];
      if (!Array.isArray(nextMeta.headerRows[0])) nextMeta.headerRows[0] = [];
      nextMeta.headerRows[0][5] = "Full";
      await patchTenantConnectorConfig(
        client.id,
        { inv_app_list_meta: nextMeta },
        { supabase: sb, clientName: client.client_name }
      );
    }

    // 2. For former "Lines" clients, re-pull Whole canonical documents before linking job slots
    let freshAcctInvoices = acctInvoices;
    let freshPlan = plan;
    if (plan.summary.needsLinesToWhole) {
      await pullNativeAccountingInvoices(
        {
          clientId: client.id,
          clientName: client.client_name,
          clientSheetId: client.client_sheet_id,
          masterSheetId: client.master_sheet_id,
          reconSheetId: client.recon_sheet_id,
        },
        { persistToDb: true, skipComparisonRecompute: true }
      );
      const freshAcctRes = await fetchAllPagedRows((from, to) =>
        sb
          .from("accounting_invoices")
          .select("id, client_id, external_id, record_kind, invoice_number, contact_name, issue_date, total, sub_total, line_items, status, invoice_type, currency_rate")
          .eq("client_id", client.id)
          .eq("record_kind", "invoice")
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (freshAcctRes.error) throw new Error(`Failed reloading accounting_invoices for ${client.client_name}: ${freshAcctRes.error.message}`);
      freshAcctInvoices = freshAcctRes.data || [];
      const refreshedTki = await loadTenantKeyInfo(client.id, { supabase: sb }).catch(() => tki);
      freshPlan = planClientSlotUpdates({
        client,
        tki: refreshedTki,
        connectorCfg,
        acctInvoices: freshAcctInvoices,
        jobInvoices,
        forceLegacySuffixOrdinal: true,
      });
    }

    // 3. Apply pulse_job_invoices row updates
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
      if (u.accountingInvoiceId) {
        patch.accounting_invoice_id = u.accountingInvoiceId;
      }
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
      updatedRows++;
    }

    // 4. Recompute InvComp
    await computeAndPersistRelationalDiscrepancies(
      {
        clientId: client.id,
        clientName: client.client_name,
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        reconSheetId: client.recon_sheet_id,
      },
      { domains: ["inv"], source: "db" }
    );

    // 5. Schedule outbound Google Sheet Bridge sync for live bridged tenants
    if (String(client.metadata?.sheet_bridge_mode || "").toLowerCase() === "live" && updatedRows > 0) {
      scheduleOutboundSheetBridgeSync(client.client_name, ["Confirmed"]);
      await waitForPendingOutboundSheetBridge(client.client_name).catch(() => null);
    }

    console.log(`  Done ${client.client_name}: updated ${updatedRows} slot(s).`);
  }

  console.log("\nCanonical Invoice & Lines-Retirement Summary:");
  console.table(rows);
  console.log("Totals:", totals);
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
