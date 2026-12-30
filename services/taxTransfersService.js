/**
 * ============================================================================
 * TAX POT TRANSFERS SERVICE (`services/taxTransfersService.js`)
 * ============================================================================
 * Hybrid bridge for mid-month transfers made into a Transfers-mode client's
 * dedicated tax savings reserve account(s) between the last closed month-end
 * (`asOfYm`) and today:
 *   1. Auto-detects transfers/deposits from Xero (`BankTransfers`,
 *      `BankTransactions`, and `BankSummary` statement-vs-ledger fallback) or
 *      QuickBooks (`Transfer`, `Deposit`) — INCLUDING internal bank pot/space
 *      transfers like `Starling Bank` -> `Starling Bank:Tax`.
 *   2. Persists optional 1-click manual transfer records in
 *      `public.pulse_tax_transfers` (Migration 0066). Manual records take
 *      precedence per `transfer_ym` so reconciling the same transfer in Xero/QBO
 *      never double-counts.
 *   3. Strictly filters to `(asOfYm, todayYm]` so once the transfer's month is
 *      closed in `pulse_cash_bank_balances`, it drops out automatically.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Zero `sheetsClient` or
 * `googleapis` imports (Stage 7D firewall compliant).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveAccountingToolAuth } from "./accountingSuggestionsService.js";
import { refreshStoredIntegrationToken } from "./vaultService.js";
import { fetchXeroTaxReserveInflows, refreshXeroTokens } from "./xeroService.js";
import { fetchQuickBooksTaxReserveInflows, refreshQBTokens } from "./quickbooksService.js";
import { fetchFreeAgentTaxReserveInflows, refreshFreeAgentTokens } from "./freeagentService.js";
import { fetchSageTaxReserveInflows, refreshSageTokens, SAGE_TOKEN_BUFFER_SECONDS } from "./sageService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/taxTransfersService.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;
const ACCOUNTING_CACHE_TTL_MS = 15 * 60 * 1000;
const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let _cachedSchema = null;
let _cachedSchemaAt = 0;
let _cachedSchemaSb = null;

const _accountingInflowCache = createBoundedMap(100, {
  isExpired: (entry) => !entry || Date.now() - entry.cachedAt >= ACCOUNTING_CACHE_TTL_MS,
});

function round2_(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) || Math.abs(r) < 0.005 ? 0 : r;
}

function getTodayIsoLocal_() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addMonthsToYm_(ym, delta) {
  if (!YM_RE.test(String(ym || ""))) return "";
  const [y, m] = String(ym).split("-").map(Number);
  const abs = y * 12 + (m - 1) + Number(delta || 0);
  const ny = Math.floor(abs / 12);
  const nm = ((abs % 12) + 12) % 12;
  return `${ny}-${String(nm + 1).padStart(2, "0")}`;
}

function isValidCalendarDate_(isoDate) {
  const str = String(isoDate || "").trim();
  if (!ISO_DATE_RE.test(str)) return false;
  const [y, m, d] = str.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isMissingTaxTransfersSchemaError_(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the column|could not find the table/i.test(msg)
  );
}

export function invalidateTaxTransfersSchemaStatusCache() {
  _cachedSchema = null;
  _cachedSchemaAt = 0;
  _cachedSchemaSb = null;
}

export function invalidateTaxTransfersAccountingCache(clientId = "") {
  const prefix = String(clientId || "").trim();
  if (!prefix) {
    _accountingInflowCache.clear();
    return;
  }
  const matchPrefix = `${prefix}:`;
  for (const key of Array.from(_accountingInflowCache.keys())) {
    if (String(key).startsWith(matchPrefix)) {
      _accountingInflowCache.delete(key);
    }
  }
}

export async function checkTaxTransfersSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) return { schemaReady: false };
  const now = Date.now();
  if (!forceRefresh && _cachedSchema && _cachedSchemaSb === supabase && now - _cachedSchemaAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedSchema;
  }
  let schemaReady = false;
  try {
    const res = await supabase.from("pulse_tax_transfers").select("id").limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (isMissingTaxTransfersSchemaError_(res.error)) {
      schemaReady = false;
    }
  } catch {
    schemaReady = false;
  }
  const status = { schemaReady };
  _cachedSchema = status;
  _cachedSchemaAt = now;
  _cachedSchemaSb = supabase;
  return status;
}

/**
 * Pure merge helper combining manual and accounting-detected transfers inside
 * the strict open window `(asOfYm, todayYm]`.
 *
 * Per `transferYm`: if any valid manual transfer exists for that month, ONLY
 * manual transfers are used for that month (authoritative override, preventing
 * double-counting once Xero/QBO posts or reconciles the same transfer).
 */
export function mergeTaxPotTransfers({
  asOfYm = "",
  todayYm = "",
  manualTransfers = [],
  accountingTransfers = [],
  expectedCurrentMonthTransfer = null,
} = {}) {
  const cleanAsOf = YM_RE.test(String(asOfYm || "").trim()) ? String(asOfYm).trim() : "";
  const cleanToday = YM_RE.test(String(todayYm || "").trim()) ? String(todayYm).trim() : getTodayIsoLocal_().slice(0, 7);

  if (!cleanAsOf || cleanAsOf >= cleanToday) {
    return {
      items: [],
      total: 0,
      actualTotal: 0,
      pendingTotal: 0,
      hasPendingTransfer: false,
      manualTotal: 0,
      autoTotal: 0,
      windowStartYm: "",
      windowEndYm: "",
    };
  }

  const inWindow_ = (item) => {
    if (!item || typeof item !== "object") return false;
    const ym = String(item.transferYm || item.transfer_ym || String(item.transferDate || item.transfer_date || "").slice(0, 7)).trim();
    const amt = Number(item.amount);
    return YM_RE.test(ym) && ym > cleanAsOf && ym <= cleanToday && Number.isFinite(amt) && amt > 0.004;
  };

  const normalizeManual_ = (m) => ({
    id: String(m.id || ""),
    transferDate: String(m.transferDate || m.transfer_date || "").trim(),
    transferYm: String(m.transferYm || m.transfer_ym || String(m.transferDate || m.transfer_date || "").slice(0, 7)).trim(),
    sourceYm: String(m.sourceYm || m.source_ym || "").trim(),
    amount: round2_(Number(m.amount)),
    accountName: String(m.accountName || m.account_name || "").trim(),
    fromAccountName: "",
    reference: String(m.reference || "").trim(),
    notes: String(m.notes || "").trim(),
    recordedBy: String(m.recordedBy || m.recorded_by || "").trim(),
    source: "manual",
    isPendingBankFeed: false,
  });

  const normalizeAuto_ = (a) => ({
    id: String(a.id || ""),
    transferDate: String(a.transferDate || "").trim(),
    transferYm: String(a.transferYm || String(a.transferDate || "").slice(0, 7)).trim(),
    sourceYm: "",
    amount: round2_(Number(a.amount)),
    accountName: String(a.accountName || "").trim(),
    fromAccountName: String(a.fromAccountName || "").trim(),
    reference: String(a.reference || "").trim(),
    notes: "",
    recordedBy: "",
    source: String(a.source || "xero"),
    isPendingBankFeed: Boolean(a.isPendingBankFeed),
  });

  const manualInWindow = (Array.isArray(manualTransfers) ? manualTransfers : []).filter(inWindow_).map(normalizeManual_);
  const autoInWindow = (Array.isArray(accountingTransfers) ? accountingTransfers : []).filter(inWindow_).map(normalizeAuto_);

  const manualYms = new Set(manualInWindow.map((m) => m.transferYm));
  const items = [
    ...manualInWindow,
    ...autoInWindow.filter((a) => !manualYms.has(a.transferYm)),
  ];

  items.sort((a, b) => {
    const dc = String(a.transferDate || "").localeCompare(String(b.transferDate || ""));
    if (dc !== 0) return dc;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  let manualTotal = 0;
  let autoTotal = 0;
  for (const it of items) {
    if (it.source === "manual") manualTotal += it.amount;
    else autoTotal += it.amount;
  }
  const actualTotal = round2_(manualTotal + autoTotal);
  let pendingTotal = 0;

  const expectedAmt = Number(expectedCurrentMonthTransfer?.amount || 0);
  const hasActualForCurrentMonth = items.some((it) => it.transferYm === cleanToday);
  if (expectedCurrentMonthTransfer && Number.isFinite(expectedAmt) && expectedAmt > 0.005 && !hasActualForCurrentMonth) {
    pendingTotal = round2_(expectedAmt);
    const srcLabel = String(expectedCurrentMonthTransfer.sourceMonthLabel || "").trim();
    items.push({
      id: `pending_transfer_${cleanToday}`,
      transferDate: "",
      transferYm: cleanToday,
      sourceYm: String(expectedCurrentMonthTransfer.sourceYm || cleanAsOf),
      amount: pendingTotal,
      vatAmount: round2_(expectedCurrentMonthTransfer.vatAmount || 0),
      corpTaxAmount: round2_(expectedCurrentMonthTransfer.corpTaxAmount || 0),
      accountName: "",
      fromAccountName: "",
      reference: srcLabel ? `${srcLabel} VAT & corporation tax` : "Previous month VAT & corporation tax",
      notes: "",
      recordedBy: "",
      source: "pending",
      isPendingTransfer: true,
      isPendingBankFeed: false,
    });
  }

  return {
    items,
    total: round2_(actualTotal + pendingTotal),
    actualTotal,
    pendingTotal,
    hasPendingTransfer: pendingTotal > 0.005,
    manualTotal: round2_(manualTotal),
    autoTotal: round2_(autoTotal),
    windowStartYm: addMonthsToYm_(cleanAsOf, 1),
    windowEndYm: cleanToday,
  };
}

async function refreshAccountingAuthOnce_(auth, clientName, masterSheetId) {
  const rawTool = String(auth?.tool || "").toLowerCase();
  const toolKey = rawTool.includes("xero")
    ? "xero"
    : rawTool.includes("quick")
      ? "quickbooks"
      : rawTool.includes("freeagent")
        ? "freeagent"
        : rawTool.includes("sage")
          ? "sage"
          : "";
  if (!toolKey || !auth?.rawRecord?.tokens?.refreshToken) {
    throw new Error(`Unable to refresh ${auth?.tool || "accounting"} token.`);
  }
  const refreshed = await refreshStoredIntegrationToken({
    clientKey: auth.rawRecord.clientKey || clientName,
    masterSheetId: auth.rawRecord.masterSheetId || masterSheetId,
    tool: toolKey,
    bufferSeconds: toolKey === "sage" ? SAGE_TOKEN_BUFFER_SECONDS : 300,
    forceRefresh: true,
    refreshFn: (latest) => {
      if (!latest?.tokens?.refreshToken) {
        throw new Error(`No refresh token available for ${auth.tool}.`);
      }
      if (toolKey === "xero") return refreshXeroTokens(latest.tokens.refreshToken);
      if (toolKey === "quickbooks") return refreshQBTokens(latest.tokens.refreshToken);
      if (toolKey === "sage") return refreshSageTokens(latest.tokens.refreshToken);
      return refreshFreeAgentTokens(latest.tokens.refreshToken);
    },
  });
  return {
    ...auth,
    accessToken: refreshed.accessToken,
  };
}

export async function loadClientTaxPotTransfers({
  clientId = "",
  clientName = "",
  masterSheetId = "",
  asOfYm = "",
  configuredTaxReserveAccounts = [],
  isTransfersMode = false,
  bypassAccountingCache = false,
  todayIso = "",
  expectedCurrentMonthTransfer = null,
} = {}) {
  const cleanTodayIso = isValidCalendarDate_(todayIso) ? String(todayIso).trim() : getTodayIsoLocal_();
  const cleanTodayYm = cleanTodayIso.slice(0, 7);
  const cleanAsOfYm = YM_RE.test(String(asOfYm || "").trim()) ? String(asOfYm).trim() : "";

  if (!isTransfersMode) {
    return {
      schemaReady: true,
      accountingStatus: "skipped",
      accountingTool: "",
      items: [],
      total: 0,
      actualTotal: 0,
      pendingTotal: 0,
      hasPendingTransfer: false,
      manualTotal: 0,
      autoTotal: 0,
      windowStartYm: "",
      windowEndYm: "",
    };
  }

  let schemaReady = false;
  let manualRows = [];
  const cleanClientId = String(clientId || "").trim();

  if (cleanClientId && isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const schemaStatus = await checkTaxTransfersSchemaStatus(sb);
      schemaReady = Boolean(schemaStatus?.schemaReady);
      if (schemaReady) {
        try {
          let q = sb
            .from("pulse_tax_transfers")
            .select("id, client_id, transfer_ym, transfer_date, source_ym, amount, account_name, reference, notes, recorded_by, created_at")
            .eq("client_id", cleanClientId)
            .order("transfer_date", { ascending: true })
            .limit(100);
          if (cleanAsOfYm) {
            q = q.gt("transfer_ym", cleanAsOfYm);
          }
          const { data, error } = await q;
          if (!error && Array.isArray(data)) {
            manualRows = data;
          } else if (error && isMissingTaxTransfersSchemaError_(error)) {
            schemaReady = false;
            invalidateTaxTransfersSchemaStatusCache();
          }
        } catch (err) {
          console.warn("[taxTransfersService] Manual transfer read warning:", err?.message || err);
        }
      }
    }
  }

  let accountingTransfers = [];
  let accountingStatus = "no_integration";
  let accountingTool = "";

  const hasOpenWindow = Boolean(cleanAsOfYm && cleanAsOfYm < cleanTodayYm);
  const hasReserveAccounts = Array.isArray(configuredTaxReserveAccounts) && configuredTaxReserveAccounts.length > 0;

  if (hasOpenWindow && hasReserveAccounts) {
    const cacheKey = `${cleanClientId || clientName}:${cleanAsOfYm}:${cleanTodayIso}`;
    const cached = !bypassAccountingCache ? _accountingInflowCache.get(cacheKey) : null;
    if (cached && Date.now() - cached.cachedAt < ACCOUNTING_CACHE_TTL_MS) {
      accountingTransfers = cached.items || [];
      accountingStatus = cached.status || "ok";
      accountingTool = cached.tool || "";
    } else {
      try {
        let auth = await resolveAccountingToolAuth(clientName, masterSheetId).catch(() => null);
        const toolName = String(auth?.tool || "").toLowerCase();
        const isXero = toolName.includes("xero");
        const isQb = toolName.includes("quick");
        const isFreeAgent = toolName.includes("freeagent");
        const isSage = toolName.includes("sage");
        if (!auth || (!isXero && !isQb && !isFreeAgent && !isSage)) {
          accountingStatus = "no_integration";
        } else {
          accountingTool = isXero ? "Xero" : isQb ? "QuickBooks" : isFreeAgent ? "FreeAgent" : "Sage";
          const fromDate = `${addMonthsToYm_(cleanAsOfYm, 1)}-01`;
          const tkiTaxBase = cleanClientId ? await loadTenantKeyInfo(cleanClientId).catch(() => null) : null;
          const xeroBaseCurrency = String(tkiTaxBase?.primary_currency || "GBP").trim().toUpperCase() || "GBP";
          const runFetch_ = async (activeAuth) => {
            if (isXero) {
              return fetchXeroTaxReserveInflows({
                accessToken: activeAuth.accessToken,
                tenantId: activeAuth.tenantId,
                fromDate,
                toDate: cleanTodayIso,
                taxReserveAccounts: configuredTaxReserveAccounts,
                baseCurrency: xeroBaseCurrency,
              });
            }
            if (isQb) {
              return fetchQuickBooksTaxReserveInflows({
                accessToken: activeAuth.accessToken,
                realmId: activeAuth.realmId,
                fromDate,
                toDate: cleanTodayIso,
                taxReserveAccounts: configuredTaxReserveAccounts,
              });
            }
            const taxAccountIds = [];
            const taxAccountNames = [];
            for (const entry of configuredTaxReserveAccounts) {
              if (typeof entry === "string") {
                if (entry.trim()) taxAccountNames.push(entry.trim());
              } else if (entry && typeof entry === "object") {
                const eid = String(entry.id || entry.accountId || "").trim();
                const enm = String(entry.name || entry.accountName || "").trim();
                if (eid) taxAccountIds.push(eid);
                if (enm) taxAccountNames.push(enm);
              }
            }
            if (isSage) {
              const sageRows = await fetchSageTaxReserveInflows({
                accessToken: activeAuth.accessToken,
                businessId: activeAuth.tenantId || "",
                taxAccountIds,
                taxAccountNames,
                fromDate,
                toDate: cleanTodayIso,
              });
              return (Array.isArray(sageRows) ? sageRows : []).map((r) => ({
                id: String(r.externalId || ""),
                transferDate: String(r.date || "").trim(),
                transferYm: String(r.monthKey || String(r.date || "").slice(0, 7)).trim(),
                amount: round2_(Number(r.amount) || 0),
                accountName: String(r.accountName || "").trim(),
                fromAccountName: "",
                reference: String(r.description || "Tax reserve transfer").trim(),
                source: "sage",
                isPendingBankFeed: false,
              }));
            }
            const faRows = await fetchFreeAgentTaxReserveInflows({
              accessToken: activeAuth.accessToken,
              taxAccountIds,
              taxAccountNames,
              fromDate,
              toDate: cleanTodayIso,
            });
            return (Array.isArray(faRows) ? faRows : []).map((r) => ({
              id: String(r.externalId || ""),
              transferDate: String(r.date || "").trim(),
              transferYm: String(r.monthKey || String(r.date || "").slice(0, 7)).trim(),
              amount: round2_(Number(r.amount) || 0),
              accountName: String(r.accountName || "").trim(),
              fromAccountName: "",
              reference: String(r.description || "Tax reserve transfer").trim(),
              source: "freeagent",
              isPendingBankFeed: false,
            }));
          };

          try {
            accountingTransfers = await runFetch_(auth);
          } catch (firstErr) {
            const errStatus = firstErr?.statusCode ?? firstErr?.status;
            if (errStatus === 401 || errStatus === 403) {
              auth = await refreshAccountingAuthOnce_(auth, clientName, masterSheetId);
              accountingTransfers = await runFetch_(auth);
            } else {
              throw firstErr;
            }
          }
          accountingStatus = "ok";
          _accountingInflowCache.set(cacheKey, {
            cachedAt: Date.now(),
            items: accountingTransfers,
            status: accountingStatus,
            tool: accountingTool,
          });
        }
      } catch (err) {
        accountingStatus = "error";
        console.warn("[taxTransfersService] Accounting inflow detection warning:", err?.message || err);
      }
    }
  } else if (!hasOpenWindow) {
    accountingStatus = "ok";
  }

  const merged = mergeTaxPotTransfers({
    asOfYm: cleanAsOfYm,
    todayYm: cleanTodayYm,
    manualTransfers: manualRows,
    accountingTransfers,
    expectedCurrentMonthTransfer,
  });

  return {
    schemaReady,
    accountingStatus,
    accountingTool,
    ...merged,
  };
}

export async function recordClientTaxTransfer({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  transferDate = "",
  sourceYm = "",
  amount = null,
  accountName = "",
  reference = "",
  notes = "",
  userEmail = "",
} = {}) {
  const cleanClientId = String(clientId || "").trim();
  if (!UUID_RE.test(cleanClientId)) {
    const err = new Error("Valid clientId is required to record a tax transfer.");
    err.statusCode = 400;
    throw err;
  }

  const cleanDate = String(transferDate || "").trim();
  if (!isValidCalendarDate_(cleanDate)) {
    const err = new Error("Enter a valid transfer date (YYYY-MM-DD).");
    err.statusCode = 400;
    throw err;
  }
  const transferYm = cleanDate.slice(0, 7);

  const cleanSourceYm = String(sourceYm || "").trim();
  if (cleanSourceYm && !YM_RE.test(cleanSourceYm)) {
    const err = new Error("Invalid source period (expected YYYY-MM).");
    err.statusCode = 400;
    throw err;
  }

  const parsedAmt = typeof amount === "number" ? amount : parseFloat(String(amount ?? "").replace(/[£$€,\s]/g, "").trim());
  if (!Number.isFinite(parsedAmt) || parsedAmt <= 0 || parsedAmt > 100000000) {
    const err = new Error("Transfer amount must be greater than zero and at most 100,000,000.");
    err.statusCode = 400;
    throw err;
  }
  const cleanAmt = round2_(parsedAmt);

  if (!isSupabaseConfigured()) {
    const err = new Error("Supabase is not configured.");
    err.statusCode = 503;
    throw err;
  }
  const sb = getSupabaseAdmin();
  const schemaStatus = await checkTaxTransfersSchemaStatus(sb, { forceRefresh: true });
  if (!schemaStatus.schemaReady) {
    const err = new Error("Migration 0066 (pulse_tax_transfers) is not yet applied in Supabase.");
    err.statusCode = 503;
    throw err;
  }

  const cleanAccount = String(accountName || "").trim().slice(0, 160);
  const cleanRef = String(reference || "").trim().slice(0, 160);
  const cleanNotes = String(notes || "").trim().slice(0, 500);
  const cleanEmail = String(userEmail || "").trim().slice(0, 160);

  const { data, error } = await sb
    .from("pulse_tax_transfers")
    .insert({
      client_id: cleanClientId,
      client_name: String(clientName || "").trim().slice(0, 160),
      transfer_ym: transferYm,
      transfer_date: cleanDate,
      source_ym: cleanSourceYm,
      amount: cleanAmt,
      account_name: cleanAccount,
      reference: cleanRef,
      notes: cleanNotes,
      recorded_by: cleanEmail,
    })
    .select("id, client_id, transfer_ym, transfer_date, source_ym, amount, account_name, reference, notes, recorded_by, created_at")
    .single();

  if (error) {
    throw new Error(`Failed to record tax transfer: ${error.message}`);
  }

  invalidateTaxTransfersAccountingCache(cleanClientId);
  if (clientSheetId) {
    await invalidatePmaClientCache(clientSheetId, null, ["vat", "views"]).catch(() => {});
  }
  await logPmaActivity({
    action: "tax_transfer_recorded",
    clientName: clientName || "",
    userEmail: cleanEmail,
    details: `Recorded tax reserve transfer of ${cleanAmt.toFixed(2)} on ${cleanDate}${cleanAccount ? ` to ${cleanAccount}` : ""}`,
  }).catch(() => {});

  return data;
}

export async function deleteClientTaxTransfer({
  clientId = "",
  clientName = "",
  clientSheetId = "",
  transferId = "",
  userEmail = "",
} = {}) {
  const cleanClientId = String(clientId || "").trim();
  const cleanTransferId = String(transferId || "").trim();
  if (!UUID_RE.test(cleanClientId) || !UUID_RE.test(cleanTransferId)) {
    const err = new Error("Valid clientId and transferId are required.");
    err.statusCode = 400;
    throw err;
  }

  if (!isSupabaseConfigured()) {
    const err = new Error("Supabase is not configured.");
    err.statusCode = 503;
    throw err;
  }
  const sb = getSupabaseAdmin();
  const { data, error } = await sb
    .from("pulse_tax_transfers")
    .delete()
    .eq("id", cleanTransferId)
    .eq("client_id", cleanClientId)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to remove tax transfer: ${error.message}`);
  }
  if (!data?.id) {
    const err = new Error("Tax transfer record not found.");
    err.statusCode = 404;
    throw err;
  }

  invalidateTaxTransfersAccountingCache(cleanClientId);
  if (clientSheetId) {
    await invalidatePmaClientCache(clientSheetId, null, ["vat", "views"]).catch(() => {});
  }
  await logPmaActivity({
    action: "tax_transfer_deleted",
    clientName: clientName || "",
    userEmail: String(userEmail || "").trim().slice(0, 160),
    details: `Removed manual tax reserve transfer ${cleanTransferId}`,
  }).catch(() => {});

  return { deletedId: data.id };
}
