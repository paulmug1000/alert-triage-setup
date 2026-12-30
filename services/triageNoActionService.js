// Split module from triageEngine.js (triageNoActionService.js)
import { extractSheetIdFromUrl, withRetry, getSheetsClient } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { queryAlertMemoryTargeted, updateAlertMemoryRow } from "./alertMemory.js";
import { scheduleWaitUntil_ } from "./alertState.js";
import { redisClient } from "./redisClient.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  parseYearMonth,
  parseStaleExpenseDetail,
  toSheetDateFormat,
  isNoEndDateSentinel,
  isVariableRetainerRow,
  computeInclusiveRetainerMonths,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";
import { getSessionUser } from "./authService.js";
import { verifyUserAuthorizedForSheet, getCanonicalAcSheetId } from "./userPermissions.js";
import { checkOutgoingsCellDirect } from "./relationalWorkspaceService.js";
import { readAutoUpdatesClientRows_, hasNonZeroMoney_, PRECOMPUTED_KEY, readPrecomputedCache, writePrecomputedCache, writePrecomputedClientShard, normalizePrecomputedClientSlug, PRECOMPUTED_CLIENT_PREFIX } from "./triageShared.js";

const AUTOLOG_LOGICAL_LINE_START_RE = /^(?:\[|•|Updated\b|Created\b|Copied\b|Converted\b|Deleted\b|Removed\b|Skipped\b|Matched\b|Adjusted\b|No\s+(?:new|updates|changes))/i;

/**
 * Splits an AutoLog Details string into logical entries, rejoining continuation
 * lines (from multi-line job names or descriptions) onto the preceding entry.
 */
function splitAutoLogLogicalLines_(details) {
  const rawLines = String(details || "").split(/\r?\n/);
  const logical = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (logical.length > 0 && !AUTOLOG_LOGICAL_LINE_START_RE.test(trimmed)) {
      logical[logical.length - 1] = `${logical[logical.length - 1]} ${trimmed}`;
    } else {
      logical.push(trimmed);
    }
  }
  return logical;
}

function normalizeJobText_(val) {
  return String(val || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeProjectCode_(val) {
  const s = String(val || "").trim().toLowerCase();
  if (!s) return "";
  // Handle accidental currency/thousand-separator formatting on numeric IDs (e.g. "£20,793,453" -> "20793453")
  const stripped = s.replace(/^[£$€]\s*/, "").replace(/,/g, "");
  return /^\d+(\.\d+)?$/.test(stripped) ? stripped : s;
}

function jobNamesMatch_(sheetJobName, logJobName) {
  const lNorm = normalizeJobText_(logJobName);
  if (!lNorm || lNorm === "-") return true;
  const sNorm = normalizeJobText_(sheetJobName);
  if (!sNorm) return false;
  if (sNorm === lNorm) return true;
  // Support legacy cached alerts where AutoLog split a multi-line job name at the first newline
  return sNorm.startsWith(`${lNorm} `);
}

export const NO_ACTION_ANALYSIS_VERSION = 3;

const INVOICE_SLOT_COL_INDICES_ = [41, 42, 43, 45, 48, 49, 50, 52, 55, 56, 57, 59];
const EXPENSE_SLOT_COL_INDICES_ = [75, 76, 78, 80, 81, 82, 83, 85, 87, 88, 89, 90, 92, 94, 95];

function hasPipe_(rawText) {
  return String(rawText || "").includes("|");
}

function hasMultiplePipes_(rawText) {
  const s = String(rawText || "");
  const first = s.indexOf("|");
  return first !== -1 && s.indexOf("|", first + 1) !== -1;
}

function hasCellVal_(val) {
  return val !== null && val !== undefined && String(val).trim() !== "";
}

function isExpenseOnlyOverflowChildRow_(row) {
  if (!Array.isArray(row)) return false;
  const hasInvoiceCell = INVOICE_SLOT_COL_INDICES_.some((idx) => hasCellVal_(row[idx]));
  if (hasInvoiceCell) return false;
  return EXPENSE_SLOT_COL_INDICES_.some((idx) => hasCellVal_(row[idx]));
}

function splitClientJobCandidates_(rawText) {
  const s = String(rawText || "");
  const candidates = [];
  let pos = 0;
  while (true) {
    const idx = s.indexOf("|", pos);
    if (idx === -1) break;
    candidates.push({
      client: s.slice(0, idx).trim(),
      job: s.slice(idx + 1).trim(),
    });
    pos = idx + 1;
  }
  return candidates;
}

function resolveClientJobFromRows_(
  rawClientJob,
  primaryRows = [],
  fallbackRows = [],
  { logSheetRow = null, preferRevenue = false, stripJobType = false, allowPartialClient = false } = {}
) {
  const rawCandidates = splitClientJobCandidates_(rawClientJob);
  if (rawCandidates.length === 0) return null;
  const candidates = rawCandidates.map((c) => {
    if (stripJobType) {
      const stripped = stripJobTypeSuffix_(c.job);
      return { client: c.client, job: stripped.cleanName, jobType: stripped.jobType };
    }
    return { client: c.client, job: c.job, jobType: "" };
  });
  if (candidates.length === 1) return candidates[0];

  const rowMatchesCandidate_ = (row, cand, partialClient = false) => {
    if (!Array.isArray(row)) return false;
    const rClient = String(row[0] || "").trim().toLowerCase();
    const rJob = String(row[1] || "").trim();
    const rJobLower = rJob.toLowerCase();
    const cClient = cand.client.toLowerCase();
    const cJobLower = cand.job.toLowerCase();
    const clientOk = partialClient
      ? Boolean(cClient && rClient && (rClient.includes(cClient) || cClient.includes(rClient)))
      : rClient === cClient;
    if (!clientOk) return false;
    return rJobLower === cJobLower || jobNamesMatch_(rJob, cand.job);
  };

  if (logSheetRow && logSheetRow > 0 && logSheetRow <= primaryRows.length) {
    const logRow = primaryRows[logSheetRow - 1];
    for (const cand of candidates) {
      if (rowMatchesCandidate_(logRow, cand, false)) return cand;
    }
  }

  const scanRows_ = (rows, requireRevenue, partialClient) => {
    for (const row of rows) {
      if (requireRevenue && !(row?.[32] || hasNonZeroMoney_(row?.[17]))) continue;
      for (const cand of candidates) {
        if (rowMatchesCandidate_(row, cand, partialClient)) return cand;
      }
    }
    return null;
  };

  if (preferRevenue) {
    const primRev = scanRows_(primaryRows, true, false);
    if (primRev) return primRev;
  }
  const primExact = scanRows_(primaryRows, false, false);
  if (primExact) return primExact;

  if (preferRevenue) {
    const fbRev = scanRows_(fallbackRows, true, false);
    if (fbRev) return fbRev;
  }
  const fbExact = scanRows_(fallbackRows, false, false);
  if (fbExact) return fbExact;

  if (allowPartialClient) {
    const primPartial = scanRows_(primaryRows, false, true);
    if (primPartial) return primPartial;
    const fbPartial = scanRows_(fallbackRows, false, true);
    if (fbPartial) return fbPartial;
  }

  return candidates[0];
}

function stripJobTypeSuffix_(val) {
  const s = String(val || "").trim();
  if (!s) return { cleanName: "", jobType: "" };
  const m = s.match(/\s*\((Project|Retainer)\)\s*$/i);
  if (!m) return { cleanName: s, jobType: "" };
  const cleanName = s.replace(/\s*\((Project|Retainer)\)\s*$/i, "").trim();
  const jobType = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  return { cleanName, jobType };
}

function parseSheetDateFlexible_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    if (val.getFullYear() < 100) val.setFullYear(val.getFullYear() + 2000);
    return val;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return new Date((val - 25569) * 86400 * 1000);
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4,6}(?:\.\d+)?$/.test(s)) {
    const serial = parseFloat(s);
    if (serial >= 20000 && serial <= 100000) {
      return new Date((serial - 25569) * 86400 * 1000);
    }
  }
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const monMatch = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (monMatch) {
    const monIdx = months[monMatch[2].toLowerCase()];
    if (monIdx !== undefined) {
      const yr = monMatch[3].length === 2 ? 2000 + parseInt(monMatch[3], 10) : parseInt(monMatch[3], 10);
      return new Date(yr, monIdx, parseInt(monMatch[1], 10));
    }
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    if (d.getFullYear() < 100) d.setFullYear(d.getFullYear() + 2000);
    return d;
  }
  return null;
}

function extractPipelineUpdateJob_(line) {
  const pipeIdx = line.indexOf("|");
  if (pipeIdx === -1) return null;
  const rowMatch = line.match(/Row\s*(\d+),\s*([^|]*)/i);
  const pipelineRowFromLog = rowMatch ? parseInt(rowMatch[1], 10) : null;
  const clientParsed = rowMatch ? rowMatch[2].trim() : "";
  const afterPipe = line.slice(pipeIdx + 1).trim();
  const fieldStartMatch = afterPipe.match(/\s+-\s+(?:Start\s*date|End\s*date|Job\s*name|Date\s+originally|Direct\s*costs?|Prod\.?\s*line|%?\s*likel\.?|Copied\s*Status|Revenue|Type|VAT|[a-z][a-z0-9_.%\s]*:\s*')/i);
  const fallbackLabels = [
    "Start date:", "End date:", "Job name:", "Date originally",
    "Direct costs:", "Prod. line:", "% likel.", "Copied Status:", "Revenue:", "Type:", "VAT",
    "startdate:", "enddate:", "jobname:", "directcosts", "prodline:", "likelihood",
  ];
  let firstFieldPos = fieldStartMatch ? fieldStartMatch.index : afterPipe.length;
  const afterPipeLower = afterPipe.toLowerCase();
  for (const field of fallbackLabels) {
    const idx = afterPipeLower.indexOf(field.toLowerCase());
    if (idx !== -1 && idx < firstFieldPos) firstFieldPos = idx;
  }
  const chunk = afterPipe.slice(0, firstFieldPos).trim();
  const lastSep = chunk.lastIndexOf(" - ");
  let jobName = (lastSep !== -1 ? chunk.slice(0, lastSep) : chunk).trim();
  let projectCodeFromLog;
  const codeMatch = jobName.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
  if (codeMatch) {
    jobName = codeMatch[1].trim();
    projectCodeFromLog = codeMatch[2].trim();
  }
  return {
    jobName,
    clientParsed,
    projectCodeFromLog,
    pipelineRowFromLog,
    rawClientJob: clientParsed ? `${clientParsed} | ${jobName}` : "",
  };
}

export async function handleAnalyzeNoActionFlag(req, res, initialSheets) {
  // Analyze a non-actionable flag by reading the client's AutoLog tab (master sheet)
  // to identify exactly which jobs were affected, then verify them.
  // Supported flagTypes: crmCopiedConfChecked, crmCopiedConfUnchecked, retainerInvoicesCreated
  //
  // targetLine (26 Aug 2026, Paul's direction - proposal 2): when provided
  // (the exact AutoLog line text, already stored as the AlertMemory row's
  // alertSummary since that's how detection fingerprinted it), restricts
  // analysis to that one specific instance instead of scanning the whole
  // window for every possibly-relevant entry. Every one of the 6 rich
  // types' parsing/verification logic below is completely unchanged -
  // each already naturally produces a single-job result when only one
  // line is present to match, so narrowing the input alone is sufficient
  // and carries none of the risk a rewrite of that logic would.
  let { clientSheetId, masterSheetId, flagType, clientName, targetLine } = req.body;
  const acId = getCanonicalAcSheetId();

  if (!flagType) {
    flagType = req.body.alertType;
  }
  if (!targetLine) {
    targetLine = req.body.flagDetail || req.body.detail || req.body.alertSummary;
  }

  try {
    let sheets = initialSheets || null;
    const ensureSheets_ = async () => {
      if (!sheets) sheets = await getSheetsClient();
      return sheets;
    };
    let masterSheetIdClean = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    let clientSheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const acIdClean = extractSheetIdFromUrl(acId) || acId;

    const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: clientName || "",
      spreadsheetId: masterSheetIdClean || clientSheetIdClean || "",
    }).catch(() => null);
    if (sbCtx) {
      if (!clientSheetIdClean && sbCtx.clientSheetId) clientSheetIdClean = sbCtx.clientSheetId;
      if (!masterSheetIdClean && sbCtx.masterSheetId) masterSheetIdClean = sbCtx.masterSheetId;
      if (!clientName && sbCtx.clientName) clientName = sbCtx.clientName;
    }

    // Auto-resolve missing sheet IDs using clientName from Automation Commander
    if ((!masterSheetIdClean || !clientSheetIdClean) && (clientName || acIdClean)) {
      try {
        const { clientRows } = await readAutoUpdatesClientRows_(await ensureSheets_(), acIdClean);
        let matchedClient = null;
        if (clientName) {
          matchedClient = clientRows.find(c => c.clientName?.toLowerCase().trim() === clientName.toLowerCase().trim());
        }
        if (!matchedClient && masterSheetIdClean) {
          matchedClient = clientRows.find(c => c.masterSheetId === masterSheetIdClean);
        }
        if (!matchedClient && clientSheetIdClean) {
          matchedClient = clientRows.find(c => c.clientSheetId === clientSheetIdClean);
        }
        if (matchedClient) {
          if (!clientSheetIdClean) clientSheetIdClean = matchedClient.clientSheetId;
          if (!masterSheetIdClean) masterSheetIdClean = matchedClient.masterSheetId;
          if (!clientName) clientName = matchedClient.clientName;
        }
      } catch (lookupErr) {
        console.warn("⚠️ Failed to lookup client sheet IDs in handleAnalyzeNoActionFlag:", lookupErr.message);
      }
    }

    const sessionUser = req?._liveSessionUser || getSessionUser(req);
    if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
      let boundClient = clientName || "";
      for (const sid of [clientSheetIdClean, masterSheetIdClean].filter(Boolean)) {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, boundClient, sheets);
        if (!auth.authorized) {
          return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden" });
        }
        boundClient = auth.clientName || boundClient;
      }
      if (boundClient) clientName = boundClient;
    }

    const { isSupabaseControlPlaneActive } = await import("./supabaseClient.js");
    const sbControlActive = await isSupabaseControlPlaneActive().catch(() => false);
    if ((!sbCtx?.clientId && (!clientSheetIdClean || !masterSheetIdClean)) || (!sbControlActive && !acIdClean) || !flagType) {
      const missing = [
        !sbCtx?.clientId && !clientSheetIdClean && "clientSheetId",
        !sbCtx?.clientId && !masterSheetIdClean && "masterSheetId",
        !sbControlActive && !acIdClean && "automationCommanderSheetId",
        !flagType && "flagType"
      ].filter(Boolean);
      return res.status(400).json({ success: false, error: `Missing required fields: ${missing.join(", ")}` });
    }

    const useRelMaster = Boolean(sbCtx?.clientId && sbCtx.masterMode === "supabase");
    const useRelJobs = Boolean(
      sbCtx?.clientId &&
      (sbCtx.phase9CalcMode === "pure_relational" || (sbCtx.jobsMode === "relational" && sbCtx.jobsReadMode === "relational"))
    );
    const useRelInputs = Boolean(
      sbCtx?.clientId &&
      (sbCtx.phase9CalcMode === "pure_relational" || (sbCtx.inputsMode === "relational" && sbCtx.inputsReadMode === "relational"))
    );

    let _cachedRelJobsBundle = null;
    const loadJobsTabRows_ = async (tabName) => {
      if (useRelJobs) {
        if (!_cachedRelJobsBundle) {
          const { preloadClientRelationalJobsBundle } = await import("./relationalJobsService.js");
          _cachedRelJobsBundle = await preloadClientRelationalJobsBundle(sbCtx, {
            includeConfirmed: true,
            includePipeline: true,
          });
        }
        if (_cachedRelJobsBundle) {
          if (sbCtx?.stage1ReadMode === "pure_entity") {
            const { buildTypedJobReadRecordsFromBundle, buildCompatRowArrayFromTypedRecords } = await import("./relationalJobReadService.js");
            return buildCompatRowArrayFromTypedRecords(
              buildTypedJobReadRecordsFromBundle(_cachedRelJobsBundle, tabName, { maxColLimit: 107 })
            );
          }
          const { buildRelationalFormattedTabRowsFromBundle } = await import("./relationalJobsService.js");
          return buildRelationalFormattedTabRowsFromBundle(_cachedRelJobsBundle, tabName)?.rows || [];
        }
      }
      const sApi = await ensureSheets_();
      const range = tabName === "Pipeline" ? "Pipeline!A1:DE5000" : "Confirmed!A1:CR5000";
      const resp = await withRetry(() => sApi.spreadsheets.values.get({
        spreadsheetId: clientSheetIdClean,
        range,
      }));
      return resp.data.values || [];
    };

    let _cachedRelInputsBundle = null;
    const loadInputsBundle_ = async () => {
      if (!useRelInputs) return null;
      if (!_cachedRelInputsBundle) {
        const { preloadClientRelationalInputsBundle } = await import("./relationalInputsService.js");
        _cachedRelInputsBundle = await preloadClientRelationalInputsBundle(sbCtx, {
          includeOutgoings: true,
          includeOutgNotes: true,
        }).catch(() => null);
      }
      return _cachedRelInputsBundle;
    };

    let _cachedRelOutgTab = null;
    const loadOutgoingsTab_ = async () => {
      if (useRelInputs) {
        if (!_cachedRelOutgTab) {
          const { buildOutgoingsLookupGridFromBundle_ } = await import("./triageAnalyzerService.js");
          const { colIdxForMonth36 } = await import("./calcEngine/outgoingsCalc.js");
          const inputsBundle = await loadInputsBundle_();
          _cachedRelOutgTab = inputsBundle
            ? buildOutgoingsLookupGridFromBundle_(inputsBundle, { colIdxForMonth36 })
            : { valuesGrid: [], notesGrid: {} };
        }
        return _cachedRelOutgTab;
      }
      return null;
    };

    const loadRetainerDurationMode_ = async () => {
      if (useRelMaster) {
        const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
        const tki = await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
        return String(tki?.date_adjustment_rules?.retainerDur || "Raw date rounding").trim() || "Raw date rounding";
      }
      const sApi = await ensureSheets_();
      const r = await withRetry(() => sApi.spreadsheets.values.get({
        spreadsheetId: clientSheetIdClean,
        range: "KeyInfo!F18",
      }));
      return String(r.data?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding";
    };

    console.log(`\n🔍 Analyzing non-actionable flag: ${flagType} for ${clientName}${targetLine ? " (targeted instance)" : ""}`);

    // ── Step 1: Find when this flag type was last resolved for this client ────
    // Skipped entirely when targetLine is provided - a lookback window is
    // meaningless once we're targeting one already-known, specific line;
    // it either exists in AutoLog or it doesn't. Saves the extra
    // AlertMemory read too.
    let windowStart = new Date(0); // epoch - no-op filter, overridden below when not targeted

    if (!targetLine) {
      windowStart = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000); // default: 90 days ago
      let foundClear = false;

      try {
        const memoryRows = await queryAlertMemoryTargeted(sheets, acIdClean, {
          clientName,
          alertType: flagType,
        });
        const resolvedRows = memoryRows
          .filter(r => r.clientName === clientName && r.alertType === flagType && r.status !== "cached" && r.status !== "pending_automation")
          .sort((a, b) => new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime());
        if (resolvedRows.length > 0) {
          const resolvedAt = new Date(resolvedRows[0].lastSeen || resolvedRows[0].firstSeen);
          if (!isNaN(resolvedAt.getTime())) {
            windowStart = resolvedAt;
            foundClear = true;
            console.log(`  ✓ ${flagType} last resolved for ${clientName} at ${resolvedAt.toISOString()} (AlertMemory)`);
          }
        }
      } catch (e) {
        console.log(`  ⚠ Could not read AlertMemory for last-resolved timestamp: ${e.message}`);
      }

      if (!foundClear) {
        console.log(`  ℹ No prior resolution found in AlertMemory - using 90-day window from ${windowStart.toISOString()}`);
      }
    }

    // ── Step 2: Read AutoLog and filter to entries after windowStart ──────────
    // AutoLog col A=Timestamp, B=Category, C=Summary, D=Details
    let allAutoLogRows = [];
    if (useRelMaster) {
      const { getSupabaseAdmin } = await import("./supabaseClient.js");
      const supabase = getSupabaseAdmin();
      if (supabase) {
        const PAGE_SIZE = 1000;
        const rows = [];
        for (let from = 0; from < 5000; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("pulse_automation_logs")
            .select("raw_timestamp_cell, timestamp_display, category, summary, details")
            .eq("client_id", sbCtx.clientId)
            .order("sort_seq", { ascending: false })
            .order("id", { ascending: false })
            .range(from, from + PAGE_SIZE - 1);
          if (error) throw new Error(`Failed loading pulse_automation_logs: ${error.message}`);
          if (!Array.isArray(data) || data.length === 0) break;
          rows.push(...data);
          if (data.length < PAGE_SIZE) break;
        }
        allAutoLogRows = rows.map((row) => {
          const rawTs = row.raw_timestamp_cell;
          let tsVal = row.timestamp_display || "";
          if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
            tsVal = rawTs;
          } else if (rawTs !== null && rawTs !== undefined && String(rawTs).trim() !== "") {
            const numTs = Number(rawTs);
            tsVal = !Number.isNaN(numTs) && /^\d+(\.\d+)?$/.test(String(rawTs).trim()) ? numTs : String(rawTs);
          }
          return [tsVal, row.category || "", row.summary || "", row.details || ""];
        });
      }
    } else {
      console.log(`  📖 Reading AutoLog from master sheet...`);
      const sApi = await ensureSheets_();
      const autoLogResp = await withRetry(() => sApi.spreadsheets.values.get({
        spreadsheetId: masterSheetIdClean,
        range: "AutoLog!A2:D5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      }));
      allAutoLogRows = autoLogResp.data.values || [];
    }
    // Convert serial numbers to JS Dates (same approach as log tab reading)
    const autoLogSerialToDate = (val) => {
      if (!val) return null;
      if (typeof val === "number") return new Date((val - 25569) * 86400 * 1000);
      // Fallback: try direct parse for string timestamps
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    };
    // Filter to entries after windowStart
    let autoLogRows = allAutoLogRows.filter(row => {
      const ts = autoLogSerialToDate(row[0]);
      return ts && ts > windowStart;
    });
    console.log(`  ✓ ${autoLogRows.length} AutoLog entries after window start (${allAutoLogRows.length} total)`);

    // Narrow to the one specific instance (26 Aug 2026, proposal 2) - every
    // branch below still scans/matches within autoLogRows exactly as
    // before, but now only one row (at most) is ever present to match,
    // since only rows whose Details genuinely contain this exact line
    // survive this filter. This is the entire mechanism that turns a
    // whole-window scan into a single-instance check, without touching
    // any of that per-type logic itself.
    if (targetLine) {
      autoLogRows = allAutoLogRows
        .filter(row => String(row[3] || "").includes(targetLine));
      console.log(`  ✓ Narrowed to ${autoLogRows.length} AutoLog row(s) containing the target line`);
    }

    const results = [];

    if (flagType === "crmCopiedConfChecked" || flagType === "crmCopiedConfUnchecked") {
      const expectCopied = flagType === "crmCopiedConfChecked";

      // Read all CRM AutoLog entries - the Details field contains the full structured log
      // The flag is raised when Pipeline col DD changes to 'Yes'.
      // The GAS code writes this at line 293: "Copied Status: 'X' -> 'Yes'"
      // as part of an "Updated Pipeline: Row N, Client | Job - ... Copied Status: ..." entry.
      // "Copied Pipeline Project to Confirmed:" is only written if B82="yes" (auto-copy enabled).
      // "Created New Confirmed Job:" is a direct Confirmed creation, unrelated to this flag.
      const allCRMEntries = autoLogRows.filter(row => {
        const cat = String(row[1] || "").toLowerCase();
        return cat.includes("crm") || cat.includes("pipeline") || cat.includes("confirmed");
      });
      console.log(`  ✓ ${allCRMEntries.length} CRM AutoLog entries total`);

      const relevantEntries = allCRMEntries.filter(row => {
        const details = String(row[3] || "");
        if (expectCopied) {
          // Pipeline DD changed to Yes, or job copied/converted from Pipeline to Confirmed
          return (details.includes("Copied Status:") && (
            details.includes("-> 'Yes'") || details.includes("-> \"Yes\"")
          )) || details.includes("Copied Pipeline Project") || details.includes("Converted Pipeline Job to Confirmed Retainer") || details.includes("Converted Pipeline Variable Retainer");
        } else {
          // Pipeline DD changed away from Yes
          return details.includes("Copied Status:") && (
            details.includes("-> 'No'") || details.includes("-> \"No\"") ||
            details.includes("Removed Confirmed Job:") || details.includes("Deleted Confirmed Job:")
          );
        }
      });
      console.log(`  ✓ Found ${relevantEntries.length} relevant entries for ${flagType}`);

      const affectedJobs = [];

      if (expectCopied) {
        for (const entry of relevantEntries) {
          const details = String(entry[3] || "");
          // Format: "Updated Pipeline: Row N, ClientName | JobName - ... Copied Status: 'X' -> 'Yes'"
          // Or direct copy line: "Copied Pipeline Project to Confirmed: ClientName | JobName [ProjectCode]"
          const lines = splitAutoLogLogicalLines_(details);
          for (const line of lines) {
            if (line.includes("Skipped Copy: Job with Project Code") || line.includes("already exists in Confirmed")) {
              continue;
            }
            if (line.includes("Copied Status:") && (line.includes("-> 'Yes'") || line.includes("-> \"Yes\""))) {
              const extracted = extractPipelineUpdateJob_(line);
              if (extracted && (extracted.jobName || extracted.projectCodeFromLog)) {
                affectedJobs.push({ ...extracted, logTimestamp: String(entry[0] || "") });
              }
              continue;
            }
            const copyMatch = line.match(/(?:Copied Pipeline Project(?:\s*\(with[^)]*\))?(?:\s+to Confirmed)?|Converted Pipeline (?:Job to Confirmed Retainer|Variable Retainer(?:\s*\([^)]*\))?(?:\s+to Confirmed)?)):\s*([^\n]+?)(?:\s*\[([^\]]+)\])?(?:\s*\(Pipeline\s+row\s+(\d+)\s*->\s*Confirmed\s+row\s+(\d+)\))?\s*$/i);
            if (copyMatch) {
              const rawClientJob = copyMatch[1] ? copyMatch[1].trim() : "";
              if (!hasPipe_(rawClientJob)) continue;
              const firstCand = splitClientJobCandidates_(rawClientJob)[0];
              const clientParsed = firstCand?.client || "";
              const jobName = firstCand?.job || "";
              const projectCodeFromLog = copyMatch[2] ? copyMatch[2].trim() : undefined;
              const pipelineRowFromLog = copyMatch[3] ? parseInt(copyMatch[3], 10) : null;
              if (jobName || projectCodeFromLog) {
                affectedJobs.push({ jobName, clientParsed, projectCodeFromLog, pipelineRowFromLog, rawClientJob, logTimestamp: String(entry[0] || "") });
              }
            }
          }
        }
        // Deduplicate by clientParsed + jobName/projectCode (preferring entries with pipelineRowFromLog / projectCodeFromLog)
        const byKey = new Map();
        for (const j of affectedJobs) {
          const idPart = normalizeJobText_(j.jobName) || normalizeProjectCode_(j.projectCodeFromLog);
          const key = `${normalizeJobText_(j.clientParsed)}|||${idPart}`;
          if (!byKey.has(key)) {
            byKey.set(key, j);
          } else {
            const existing = byKey.get(key);
            if (!existing.pipelineRowFromLog && j.pipelineRowFromLog) existing.pipelineRowFromLog = j.pipelineRowFromLog;
            if (!existing.projectCodeFromLog && j.projectCodeFromLog) existing.projectCodeFromLog = j.projectCodeFromLog;
            if (!existing.jobName && j.jobName) existing.jobName = j.jobName;
          }
        }
        affectedJobs.length = 0;
        affectedJobs.push(...byKey.values());
        if (targetLine && affectedJobs.length > 1) {
          const targetNorm = normalizeJobText_(targetLine);
          const narrowed = affectedJobs.filter(j => {
            const jNorm = normalizeJobText_(j.jobName);
            const cNorm = normalizeJobText_(j.clientParsed);
            const codeNorm = normalizeProjectCode_(j.projectCodeFromLog);
            if (codeNorm && targetNorm.includes(`[${codeNorm}]`)) return true;
            return jNorm && targetNorm.includes(jNorm) && (!cNorm || targetNorm.includes(cNorm));
          });
          if (narrowed.length > 0) {
            affectedJobs.length = 0;
            affectedJobs.push(...narrowed);
          }
        }
        console.log(`  ✓ Parsed ${affectedJobs.length} affected jobs: ${JSON.stringify(affectedJobs)}`);
      } else {
        // UNchecked: parse all relevant entries, same line-by-line approach as checked branch.
        // Supports "Updated Pipeline:", "[Pipeline] Updated:", and "Copied Status: 'Yes' -> 'No' (Reverted by Source):"
        for (const entry of relevantEntries) {
          const details = String(entry[3] || "");
          const lines = splitAutoLogLogicalLines_(details);
          for (const line of lines) {
            if (!line.includes("Copied Status:")) continue;
            if (!line.includes("-> 'No'") && !line.includes("-> \"No\"")) continue;
            if (line.includes("Reverted by Source")) {
              const revMatch = line.match(/Reverted\s+by\s+Source\)\s*:\s*([^\n]+?)(?:\s*\[([^\]]+)\])?(?:\s*\(Pipeline\s+row\s+(\d+)\))?\s*$/i);
              if (revMatch) {
                const rawClientJob = revMatch[1] ? revMatch[1].trim() : "";
                if (!hasPipe_(rawClientJob)) continue;
                const firstCand = splitClientJobCandidates_(rawClientJob)[0];
                affectedJobs.push({
                  jobName: (firstCand?.job || "").trim() || "-",
                  clientParsed: (firstCand?.client || "").trim(),
                  projectCodeFromLog: revMatch[2] ? revMatch[2].trim() : undefined,
                  pipelineRowFromLog: revMatch[3] ? parseInt(revMatch[3], 10) : null,
                  rawClientJob,
                  logTimestamp: String(entry[0] || ""),
                });
              }
              continue;
            }
            if (!line.includes("Updated Pipeline:") && !line.includes("[Pipeline] Updated:")) continue;
            const extracted = extractPipelineUpdateJob_(line);
            if (extracted) {
              affectedJobs.push({
                ...extracted,
                jobName: extracted.jobName || "-",
                logTimestamp: String(entry[0] || ""),
              });
            }
          }
        }
        // Deduplicate by clientParsed + jobName/projectCode
        const seenU = new Set();
        const dedupedU = affectedJobs.filter(j => {
          const idPart = normalizeJobText_(j.jobName) || normalizeProjectCode_(j.projectCodeFromLog);
          const k = `${normalizeJobText_(j.clientParsed)}|||${idPart}`;
          if (seenU.has(k)) return false;
          seenU.add(k); return true;
        });
        affectedJobs.length = 0;
        affectedJobs.push(...dedupedU);
      }

      console.log(`  ✓ Parsed ${affectedJobs.length} affected jobs: ${JSON.stringify(affectedJobs)}`);

      if (affectedJobs.length === 0) {
        const recentDetails = allCRMEntries.slice(0, 3).map(r => `[${r[0]}] ${String(r[3] || "").slice(0, 200)}`).join("\n");
        results.push({
          status: "info",
          message: `No specific jobs identified in AutoLog for this flag. ${relevantEntries.length} potentially relevant CRM entries found.`,
          detail: recentDetails || "No CRM entries in AutoLog.",
        });
      } else {
        // Read Pipeline and Confirmed tabs to verify
        const [pipelineRows, confirmedRows] = await Promise.all([
          loadJobsTabRows_("Pipeline"),
          loadJobsTabRows_("Confirmed"),
        ]);

        const extractJobExtras = (row) => {
          if (!row) return {};
          return {
            rawRevenue: String(row[32] ?? "").trim(),
            rawRechargedExpenses: String(row[17] ?? "").trim(),
            rawDirectCosts: String(row[33] ?? "").trim(),
            jobType: String(row[35] ?? "").trim(),
            startDate: row[37] ? toSheetDateFormat(String(row[37]).trim()) : "",
            endDate: row[38] ? toSheetDateFormat(String(row[38]).trim()) : "",
          };
        };

        const formatJobCurrency = (val, defaultToZero = false) => {
          const s = String(val ?? "").trim();
          if (!s || s === "-") return defaultToZero ? "£0" : "";
          const symMatch = s.match(/^([£$€])/);
          const sym = symMatch ? symMatch[1] : "£";
          const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
          if (isNaN(num)) return s;
          const isInt = Math.abs(num - Math.round(num)) < 0.005;
          return `${num < 0 ? "-" : ""}${sym}${Math.abs(num).toLocaleString("en-GB", {
            minimumFractionDigits: isInt ? 0 : 2,
            maximumFractionDigits: isInt ? 0 : 2,
          })}`;
        };

        for (const job of affectedJobs) {
          if (job.rawClientJob && hasMultiplePipes_(job.rawClientJob)) {
            const resolved = resolveClientJobFromRows_(job.rawClientJob, pipelineRows, confirmedRows, {
              logSheetRow: job.pipelineRowFromLog,
              allowPartialClient: true,
            });
            if (resolved) {
              job.clientParsed = resolved.client;
              job.jobName = expectCopied ? resolved.job : (resolved.job || "-");
            }
          }
          const checks = [];
          let allOk = true;
          let pipelineJob = null;    // hoisted so accessible at results.push
          let confirmedMatch = null; // hoisted so accessible at results.push

          if (expectCopied) {
            // CRITICAL CHECK: Pipeline col DD must be "Yes"
            // Pipeline data: col A(0)=Client, B(1)=JobName, C(2)=ProjectCode, DD(107)=CopiedToConf?
            // Pipeline rows start at row 2 in the sheet; our slice starts at A1 so index 1 = row 2
            const jobNameLower = normalizeJobText_(job.jobName);
            const clientParsedLower = job.clientParsed ? job.clientParsed.toLowerCase() : "";
            const logCodeNorm = normalizeProjectCode_(job.projectCodeFromLog);

            // Primary: use the row number from the AutoLog (most reliable)
            if (job.pipelineRowFromLog) {
              const prIdx = job.pipelineRowFromLog - 1; // Pipeline slice starts at row 1, index 0 = row 1
              const pr = prIdx >= 1 ? pipelineRows[prIdx] : null;
              if (pr) {
                const prJobName = String(pr[1] || "").trim();
                const prClientName = String(pr[0] || "").trim();
                const prProjectCode = String(pr[2] || "").trim();
                // When job name is blank or a placeholder "-", skip name validation and trust the row number
                const jobNameIsBlank = !jobNameLower || jobNameLower === "-";
                const codeMatches = Boolean(logCodeNorm && prProjectCode && normalizeProjectCode_(prProjectCode) === logCodeNorm);
                const jobNameMatches = jobNameIsBlank || codeMatches || jobNamesMatch_(prJobName, job.jobName);
                const clientNameMatches = !clientParsedLower || !prClientName ||
                  prClientName.toLowerCase().includes(clientParsedLower) ||
                  clientParsedLower.includes(prClientName.toLowerCase());
                if (jobNameMatches && clientNameMatches) {
                  pipelineJob = {
                    clientName: prClientName,
                    jobName: prJobName,
                    projectCode: prProjectCode,
                    copiedToConf: String(pr[107] || "").trim(),
                    rowNumber: job.pipelineRowFromLog,
                    ...extractJobExtras(pr),
                  };
                } else {
                  console.log(`  ⚠️ Pipeline row ${job.pipelineRowFromLog} has "${prJobName}" / "${prClientName}" - expected "${job.jobName}" / "${job.clientParsed}". Row may have shifted - falling back to name search.`);
                }
              }
            }

            // Fallback 1: match by project code from AutoLog
            if (!pipelineJob && logCodeNorm) {
              for (let pri = 1; pri < pipelineRows.length; pri++) {
                const pr = pipelineRows[pri];
                const pProjectCode = String(pr[2] || "").trim();
                if (pProjectCode && normalizeProjectCode_(pProjectCode) === logCodeNorm) {
                  pipelineJob = {
                    clientName: String(pr[0] || "").trim(),
                    jobName: String(pr[1] || "").trim(),
                    projectCode: pProjectCode,
                    copiedToConf: String(pr[107] || "").trim(),
                    rowNumber: pri + 1,
                    ...extractJobExtras(pr),
                  };
                  break;
                }
              }
            }

            // Fallback 2: search by job name + client name (skipped when job name is blank/placeholder)
            if (!pipelineJob) {
              const jobNameIsBlank = !jobNameLower || jobNameLower === "-";
              for (let pri = 1; pri < pipelineRows.length; pri++) {
                const pr = pipelineRows[pri];
                const pJobName = String(pr[1] || "").trim();
                const pClientName = String(pr[0] || "").trim();

                // If job name is blank/placeholder, match on client name only (less reliable - only use as last resort)
                if (!jobNameIsBlank && (!pJobName || !jobNamesMatch_(pJobName, job.jobName))) continue;
                if (clientParsedLower && pClientName && !pClientName.toLowerCase().includes(clientParsedLower) && !clientParsedLower.includes(pClientName.toLowerCase())) continue;
                pipelineJob = {
                  clientName: pClientName,
                  jobName: pJobName,
                  projectCode: String(pr[2] || "").trim(),
                  copiedToConf: String(pr[107] || "").trim(),
                  rowNumber: pri + 1,
                  ...extractJobExtras(pr),
                };
                break;
              }
            }

            if (!pipelineJob) {
              const displayLabel = job.jobName || (logCodeNorm ? `[${job.projectCodeFromLog}]` : "-");
              checks.push({ ok: false, message: `✗ CRITICAL: Job "${displayLabel}" not found in pipeline jobs - cannot verify "Copied to confirmed?" was set to Yes` });
              allOk = false;
            } else {
              const ddVal = pipelineJob.copiedToConf.toLowerCase();
              const ddOk = ddVal === "yes" || ddVal === "true";
              const cliStr = pipelineJob.clientName ? ` - ${pipelineJob.clientName}` : "";
              checks.push({
                ok: ddOk,
                message: ddOk
                  ? `✓ Pipeline "Copied to confirmed?": Yes${cliStr}`
                  : `✗ CRITICAL: Pipeline "Copied to confirmed?" is "${pipelineJob.copiedToConf}" - expected Yes${cliStr}. The copy may not have registered correctly.`,
              });
              if (!ddOk) allOk = false;
            }

            // Secondary check: job exists in Confirmed - search by project code first, then job+client name
            // Row numbers are unreliable (rows can shift), so we match on col C (project code) or cols A+B
            const pipelineProjectCode = pipelineJob?.projectCode || job.projectCodeFromLog || "";
            const pipelineCodeNorm = normalizeProjectCode_(pipelineProjectCode);
            // Use the resolved client name from pipelineJob (more reliable than AutoLog-parsed clientParsed)
            const resolvedClientLower = (pipelineJob?.clientName || "").toLowerCase() || clientParsedLower;
            const targetJobNameForConf = pipelineJob?.jobName || job.jobName;
            for (let cri = 0; cri < confirmedRows.length; cri++) {
              const cr = confirmedRows[cri];
              const crJobName = String(cr[1] || "").trim();
              const crClientName = String(cr[0] || "").trim();
              const crProjectCode = String(cr[2] || "").trim();
              // Primary match: project code (most reliable, unique per job)
              if (pipelineCodeNorm && crProjectCode && normalizeProjectCode_(crProjectCode) === pipelineCodeNorm) {
                confirmedMatch = {
                  jobName: crJobName,
                  projectCode: crProjectCode,
                  clientName: crClientName,
                  rowNumber: cri + 1,
                  ...extractJobExtras(cr),
                };
                break;
              }
              // Fallback: job name + client name (skip if job name is blank/placeholder)
              const jobNameIsBlankConf = !jobNameLower || jobNameLower === "-";
              if (jobNameIsBlankConf) continue; // can't match on blank name - project code is the only key
              if (!jobNamesMatch_(crJobName, targetJobNameForConf) && !jobNamesMatch_(crJobName, job.jobName)) continue;
              // Use resolvedClientLower (from pipelineJob) for a more accurate client match
              if (resolvedClientLower && crClientName && !crClientName.toLowerCase().includes(resolvedClientLower) && !resolvedClientLower.includes(crClientName.toLowerCase())) continue;
              confirmedMatch = {
                jobName: crJobName,
                projectCode: crProjectCode,
                clientName: crClientName,
                rowNumber: cri + 1,
                ...extractJobExtras(cr),
              };
              break;
            }
            const confExists = confirmedMatch !== null;

            const clientStr = pipelineJob?.clientName ? ` - ${pipelineJob.clientName}` : "";
            const missingLabelConf = job.jobName || (pipelineProjectCode ? `[${pipelineProjectCode}]` : "-");

            checks.push({
              ok: confExists,
              message: confExists
                ? `✓ Confirmed jobs: "${confirmedMatch.jobName}"${confirmedMatch.projectCode ? ` (${confirmedMatch.projectCode})` : ""}${clientStr} found`
                : pipelineProjectCode
                  ? `✗ Confirmed jobs: job "${missingLabelConf}" not found by project code (${pipelineProjectCode}) or name - copy may have failed`
                  : `✗ Confirmed jobs: job "${missingLabelConf}" not found - copy may have failed`,
            });
            if (!confExists) allOk = false;

          } else {
            // UNchecked: Pipeline DD should be No/blank, job should NOT be in Confirmed
            const jobNameLower = job.jobName ? normalizeJobText_(job.jobName) : "";
            const clientParsedLower = job.clientParsed ? job.clientParsed.toLowerCase() : "";
            const jobNameIsBlank = !jobNameLower || jobNameLower === "-";

            // Look up Pipeline row - use log row number first, then name search
            if (job.pipelineRowFromLog) {
              const prIdx = job.pipelineRowFromLog - 1;
              const pr = prIdx >= 1 ? pipelineRows[prIdx] : null;
              if (pr) {
                const prJobName = String(pr[1] || "").trim();
                const prClientName = String(pr[0] || "").trim();
                const nameOk = jobNameIsBlank || jobNamesMatch_(prJobName, job.jobName);
                const clientOk = !clientParsedLower || !prClientName ||
                  prClientName.toLowerCase().includes(clientParsedLower) ||
                  clientParsedLower.includes(prClientName.toLowerCase());
                if (nameOk && clientOk) {
                  pipelineJob = {
                    copiedToConf: String(pr[107] || "").trim(),
                    rowNumber: job.pipelineRowFromLog,
                    clientName: prClientName,
                    jobName: prJobName,
                    projectCode: String(pr[2] || "").trim(),
                    ...extractJobExtras(pr),
                  };
                }
              }
            }
            if (!pipelineJob) {
              for (let pri = 1; pri < pipelineRows.length; pri++) {
                const pr = pipelineRows[pri];
                const pJobName = String(pr[1] || "").trim();
                const pClientName = String(pr[0] || "").trim();
                if (!jobNameIsBlank && (!pJobName || !jobNamesMatch_(pJobName, job.jobName))) continue;
                if (clientParsedLower && pClientName &&
                  !pClientName.toLowerCase().includes(clientParsedLower) &&
                  !clientParsedLower.includes(pClientName.toLowerCase())) continue;
                pipelineJob = {
                  copiedToConf: String(pr[107] || "").trim(),
                  rowNumber: pri + 1,
                  clientName: pClientName,
                  jobName: pJobName,
                  projectCode: String(pr[2] || "").trim(),
                  ...extractJobExtras(pr),
                };
                break;
              }
            }

            if (pipelineJob) {
              const ddVal = pipelineJob.copiedToConf.toLowerCase();
              const ddOk = ddVal === "no" || ddVal === "" || ddVal === "false";
              const cliStr = pipelineJob.clientName ? ` - ${pipelineJob.clientName}` : "";
              checks.push({
                ok: ddOk,
                message: ddOk
                  ? `✓ Pipeline "Copied to confirmed?": "${pipelineJob.copiedToConf || "blank"}" - No/blank (correct)${cliStr}`
                  : `✗ CRITICAL: Pipeline "Copied to confirmed?" is "${pipelineJob.copiedToConf}" - expected No or blank${cliStr}`,
              });
              if (!ddOk) allOk = false;
            } else {
              checks.push({ ok: false, message: `✗ Job "${job.jobName}" not found in pipeline jobs` });
              allOk = false;
            }

            // Check Confirmed - search by project code first, then job+client name
            const uncheckedProjectCode = pipelineJob?.projectCode || job.projectCodeFromLog || "";
            const uncheckedCodeNorm = normalizeProjectCode_(uncheckedProjectCode);
            for (let cri = 0; cri < confirmedRows.length; cri++) {
              const cr = confirmedRows[cri];
              const crJobName = String(cr[1] || "").trim();
              const crClientName = String(cr[0] || "").trim();
              const crProjectCode = String(cr[2] || "").trim();
              if (uncheckedCodeNorm && crProjectCode &&
                normalizeProjectCode_(crProjectCode) === uncheckedCodeNorm) {
                confirmedMatch = {
                  jobName: crJobName,
                  projectCode: crProjectCode,
                  clientName: crClientName,
                  rowNumber: cri + 1,
                  ...extractJobExtras(cr),
                };
                break;
              }
              if (!jobNameIsBlank && jobNamesMatch_(crJobName, job.jobName)) {
                const clientOk = !clientParsedLower || !crClientName ||
                  crClientName.toLowerCase().includes(clientParsedLower) ||
                  clientParsedLower.includes(crClientName.toLowerCase());
                if (clientOk) {
                  confirmedMatch = {
                    jobName: crJobName,
                    projectCode: crProjectCode,
                    clientName: crClientName,
                    rowNumber: cri + 1,
                    ...extractJobExtras(cr),
                  };
                  break;
                }
              }
            }
            const inConfirmed = confirmedMatch !== null;
            const confCliStr = confirmedMatch?.clientName ? ` - ${confirmedMatch.clientName}` : "";
            checks.push({
              ok: !inConfirmed,
              message: !inConfirmed
                ? `✓ Confirmed jobs: job not present (correct)`
                : `✗ "${confirmedMatch.jobName || job.jobName}"${confirmedMatch.projectCode ? ` (${confirmedMatch.projectCode})` : ""}${confCliStr} still exists in confirmed jobs - should have been removed`,
            });
            if (inConfirmed) allOk = false;
          }

          const hasJobRow = Boolean(confirmedMatch || pipelineJob);
          const rawRev = confirmedMatch?.rawRevenue || pipelineJob?.rawRevenue || "";
          const rawDC = confirmedMatch?.rawDirectCosts || pipelineJob?.rawDirectCosts || "";

          results.push({
            jobName: (job.jobName && job.jobName !== "-") ? job.jobName
              : confirmedMatch?.jobName || pipelineJob?.jobName || "",
            projectCode: pipelineJob?.projectCode || confirmedMatch?.projectCode || job.projectCodeFromLog || "",
            clientName: job.clientParsed || pipelineJob?.clientName || confirmedMatch?.clientName || "",
            pipelineRow: pipelineJob?.rowNumber || null,
            confirmedRow: confirmedMatch?.rowNumber || null,
            revenue: formatJobCurrency(rawRev, hasJobRow),
            directCosts: formatJobCurrency(rawDC, hasJobRow),
            jobType: confirmedMatch?.jobType || pipelineJob?.jobType || "",
            startDate: confirmedMatch?.startDate || pipelineJob?.startDate || "",
            endDate: confirmedMatch?.endDate || pipelineJob?.endDate || "",
            clientParsed: job.clientParsed,
            logTimestamp: job.logTimestamp,
            status: allOk ? "ok" : "issue",
            checks,
          });
        }
      }

    } else if (flagType === "retainerInvoicesCreated") {
      // All retainer creation entries in the window since the flag was last cleared
      const retainerLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Retainer") && details.includes("Added") &&
          (details.includes("child row") || details.includes("invoice rows"));
      });
      console.log(`  ✓ Found ${retainerLogEntries.length} retainer creation entries in window`);

      // If nothing found in window, fall back to full AutoLog (last 90 days)
      // This handles timing edge cases where the automation ran just before the window start
      const retainerLogEntriesToUse = retainerLogEntries.length > 0 ? retainerLogEntries :
        allAutoLogRows.filter(row => {
          const details = String(row[3] || "");
          return details.includes("Retainer") && details.includes("Added") &&
            (details.includes("child row") || details.includes("invoice rows"));
        });
      if (retainerLogEntries.length === 0 && retainerLogEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${retainerLogEntriesToUse.length} entries`);
      }
      for (const entry of retainerLogEntriesToUse) {
        console.log(`    [${entry[0]}] Details="${String(entry[3] || "").slice(0, 400)}"`);
      }

      if (retainerLogEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: `No retainer invoice creation entries found in AutoLog since flag was last cleared. If invoices were recently created, click Re-run to refresh.`,
        });
      } else {
        // Parse all entries in the window
        const affectedRetainerJobs = [];
        for (const entry of retainerLogEntriesToUse) {
          const details = String(entry[3] || "");

          // Format A (new): "[Retainers - Confirmed] Added N child row(s) (Parent Row: N) for CLIENT | JOB"
          //                 "[Retainers - Confirmed] Added N child row(s) for CLIENT | JOB"
          //                 "[Retainers - Pipeline] Added N child row(s) (Parent Row: N) for CLIENT | JOB"
          const newPattern = /\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*Added\s+(\d+)\s+child\s+rows?\(s?\)\s*(?:\(Parent\s+Row:\s*(\d+)\)\s*)?for\s+([^\n]+)/gi;
          let m;
          while ((m = newPattern.exec(details)) !== null) {
            const rawClientJob = String(m[4] || "").trim();
            if (!hasPipe_(rawClientJob)) continue;
            const firstCand = splitClientJobCandidates_(rawClientJob)[0];
            const parsedClient = firstCand?.client || "";
            const parsedJob = firstCand?.job || "";
            if (targetLine) {
              const normMatch = m[0].replace(/\s+/g, " ").trim().toLowerCase();
              const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
              const rawClientJobLower = rawClientJob.toLowerCase();
              const clientLower = parsedClient.toLowerCase();
              const jobLower = parsedJob.toLowerCase();
              const isMatch = normMatch.includes(normTarget) || normTarget.includes(normMatch) ||
                normTarget.includes(rawClientJobLower) ||
                (normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower));
              if (!isMatch) continue;
            }
            affectedRetainerJobs.push({
              tab: m[1].trim(),   // "Confirmed" or "Pipeline"
              childRowsCreated: parseInt(m[2], 10),
              logSheetRow: m[3] ? parseInt(m[3], 10) : null,
              clientNameFromLog: parsedClient,
              jobName: parsedJob,
              rawClientJob,
              logTimestamp: String(entry[0] || "")
            });
          }

          // Format B (old): "Row N, ClientName, JobName: Added N invoice rows"
          if (affectedRetainerJobs.length === 0) {
            const oldPattern = /Row\s+(\d+),\s+([^,]+),\s+([^:]+):\s+Added\s+\d+\s+invoice rows/gi;
            while ((m = oldPattern.exec(details)) !== null) {
              if (targetLine) {
                const normMatch = m[0].replace(/\s+/g, " ").trim().toLowerCase();
                const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
                const clientLower = m[2].trim().toLowerCase();
                const jobLower = m[3].trim().toLowerCase();
                const isMatch = normMatch.includes(normTarget) || normTarget.includes(normMatch) ||
                  (normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower));
                if (!isMatch) continue;
              }
              affectedRetainerJobs.push({
                logSheetRow: parseInt(m[1], 10),
                clientNameFromLog: m[2].trim(),
                jobName: m[3].trim(),
                logTimestamp: String(entry[0] || "")
              });
            }
          }
        }

        if (affectedRetainerJobs.length === 0 && targetLine) {
          const targetNewPattern = /\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*Added\s+(\d+)\s+child\s+rows?\(s?\)\s*(?:\(Parent\s+Row:\s*(\d+)\)\s*)?for\s+([^\n]+)/i;
          const tm = targetNewPattern.exec(targetLine);
          if (tm) {
            const rawClientJob = String(tm[4] || "").trim();
            if (hasPipe_(rawClientJob)) {
              const firstCand = splitClientJobCandidates_(rawClientJob)[0];
              affectedRetainerJobs.push({
                tab: tm[1].trim(),
                childRowsCreated: parseInt(tm[2], 10),
                logSheetRow: tm[3] ? parseInt(tm[3], 10) : null,
                clientNameFromLog: firstCand?.client || "",
                jobName: firstCand?.job || "",
                rawClientJob,
                logTimestamp: "",
              });
            }
          } else {
            const targetOldPattern = /Row\s+(\d+),\s+([^,]+),\s+([^:]+):\s+Added\s+(\d+)\s+invoice rows/i;
            const om = targetOldPattern.exec(targetLine);
            if (om) {
              affectedRetainerJobs.push({
                logSheetRow: parseInt(om[1], 10),
                clientNameFromLog: om[2].trim(),
                jobName: om[3].trim(),
                logTimestamp: "",
              });
            }
          }
        }

        // Deduplicate by jobName (row numbers are unreliable after row shifts)
        const seenJobs = new Set();
        let dedupedJobs = affectedRetainerJobs.filter(j => {
          const key = `${j.clientNameFromLog}___${j.jobName}`;
          if (seenJobs.has(key)) return false;
          seenJobs.add(key);
          return true;
        });

        if (targetLine && dedupedJobs.length > 1) {
          const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
          const matched = dedupedJobs.filter(j => {
            const jobLower = (j.jobName || "").trim().toLowerCase();
            const clientLower = (j.clientNameFromLog || "").trim().toLowerCase();
            return normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower);
          });
          if (matched.length > 0) dedupedJobs = matched;
        }
        console.log(`  ✓ Parsed ${dedupedJobs.length} affected retainer jobs: ${JSON.stringify(dedupedJobs)}`);

        // Read Confirmed, Pipeline, and KeyInfo!F18
        const [retConfirmedRows, retPipelineRows, createdRetainerDurMode] = await Promise.all([
          loadJobsTabRows_("Confirmed"),
          loadJobsTabRows_("Pipeline"),
          loadRetainerDurationMode_(),
        ]);

        const retainerChecks = [];

        for (const job of dedupedJobs) {
          const targetTab = job.tab || "Confirmed"; // default to Confirmed for old-format entries
          const tabRows = targetTab === "Pipeline" ? retPipelineRows : retConfirmedRows;
          const fallbackRowsForResolve = targetTab === "Pipeline" ? retConfirmedRows : retPipelineRows;
          const tabStartRow = 1;

          if (job.rawClientJob && hasMultiplePipes_(job.rawClientJob)) {
            const resolved = resolveClientJobFromRows_(job.rawClientJob, tabRows, fallbackRowsForResolve, {
              logSheetRow: job.logSheetRow,
              preferRevenue: true,
            });
            if (resolved) {
              job.clientNameFromLog = resolved.client;
              job.jobName = resolved.job;
            }
          }

          // Find the parent row by matching client name AND job name.
          // If the AutoLog has a row number, try that first (most reliable).
          // If multiple rows match the same client+job name, warn rather than
          // silently picking the wrong one.
          const jobNameLower = job.jobName.toLowerCase();
          const clientLower = job.clientNameFromLog.toLowerCase();
          let parentRowIdx = -1;
          const allMatchingIdxs = [];

          // First try: use row number from AutoLog if available
          if (job.logSheetRow) {
            const logIdx = job.logSheetRow - tabStartRow;
            if (logIdx >= 0 && logIdx < tabRows.length) {
              const r = tabRows[logIdx];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (rClient === clientLower && rJob === jobNameLower) {
                parentRowIdx = logIdx;
                console.log(`  ✓ Matched by row number: ${job.logSheetRow}`);
              } else {
                console.log(`  ⚠ Row ${job.logSheetRow} has "${r[1]}"/"${r[0]}" - expected "${job.jobName}"/"${job.clientNameFromLog}" - row may have shifted, falling back to name search`);
              }
            }
          }

          // Second: name search - collect ALL matches to detect duplicates
          if (parentRowIdx === -1) {
            for (let ri = 0; ri < tabRows.length; ri++) {
              const r = tabRows[ri];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              const hasRevenue = !!(r[32]) || (targetTab === "Confirmed" && hasNonZeroMoney_(r[17]));
              if (rClient === clientLower && rJob === jobNameLower && hasRevenue) {
                allMatchingIdxs.push(ri);
              }
            }
            if (allMatchingIdxs.length === 1) {
              parentRowIdx = allMatchingIdxs[0];
            } else if (allMatchingIdxs.length > 1) {
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "issue",
                checks: [{
                  ok: false,
                  message: `✗ Found ${allMatchingIdxs.length} rows matching "${job.clientNameFromLog} | ${job.jobName}" in ${targetTab} (rows ${allMatchingIdxs.map(i => i + tabStartRow).join(", ")}) - cannot reliably identify which row the automation acted on. Ensure jobs have unique names within the same client.`,
                }],
              });
              continue;
            }
          }

          if (parentRowIdx === -1) {
            // Not found in target tab - check the other tab as fallback
            const fallbackTab = targetTab === "Pipeline" ? "Confirmed" : "Pipeline";
            const fallbackRows = targetTab === "Pipeline" ? retConfirmedRows : retPipelineRows;
            let fallbackIdx = -1;
            for (let ri = 0; ri < fallbackRows.length; ri++) {
              const r = fallbackRows[ri];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (rClient === clientLower && rJob === jobNameLower) {
                fallbackIdx = ri;
                break;
              }
            }
            if (fallbackIdx !== -1) {
              const fallbackStartRow = 1;
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "info",
                checks: [{ ok: true, message: `✓ Job "${job.jobName}" (${job.clientNameFromLog}) moved to ${fallbackTab === "Confirmed" ? "confirmed jobs" : "pipeline"} - originally created in ${targetTab === "Confirmed" ? "confirmed jobs" : "pipeline"}` }],
              });
            } else {
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "issue",
                checks: [{ ok: false, message: `✗ Job "${job.jobName}" (${job.clientNameFromLog}) not found in confirmed jobs or pipeline` }],
              });
            }
            continue;
          }

          const parentRow = tabRows[parentRowIdx];
          const clientN = String(parentRow[0] || "").trim();
          const jobName = String(parentRow[1] || "").trim();
          const projectCode = String(parentRow[2] || "").trim();
          const revenue = parentRow[32];
          const startRaw = parentRow[37];
          const endRaw = parentRow[38];
          const confirmedSheetRow = parentRowIdx + tabStartRow;
          console.log(`  Found "${jobName}" (${clientN}) at ${targetTab} row ${confirmedSheetRow}: start="${startRaw}", end="${endRaw}"`);

          // Collect child rows - same tab, immediately after parent
          // Child row: same client+job, no revenue, no start date
          const childRows = [];
          let ci = parentRowIdx + 1;
          while (ci < tabRows.length) {
            const next = tabRows[ci] || [];
            const nClient = String(next[0] || "").trim().toLowerCase();
            const nJob = String(next[1] || "").trim().toLowerCase();
            if (nClient !== clientLower || nJob !== jobNameLower) break;
            if (next[32] || (targetTab === "Confirmed" && next[17]) || next[37] || next[38]) break; // has revenue/recharged/start/end = another parent
            childRows.push({ row: next, sheetRow: ci + tabStartRow });
            ci++;
          }

          const monthlyRevenue = parseFloat(String(revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
          const startDate = parseSheetDateFlexible_(startRaw);
          const endDate = parseSheetDateFlexible_(endRaw);
          const checks = [];

          if (!startDate || !endDate) {
            retainerChecks.push({
              jobName, clientName: clientN, projectCode, status: "info",
              message: `No start/end dates set on this retainer - cannot verify invoice coverage`,
              checks: [],
            });
            continue;
          }

          const billingChildRows = childRows.filter(({ row: cr }) => !isExpenseOnlyOverflowChildRow_(cr));

          let periodMonths = 1;
          let periodLabel = "monthly";
          if (billingChildRows.length > 0 && monthlyRevenue > 0) {
            const firstGross = parseFloat(String(billingChildRows[0].row[41] || "").replace(/[£$€,\s]/g, "")) || 0;
            const firstRech = targetTab === "Confirmed" ? (parseFloat(String(billingChildRows[0].row[46] || "").replace(/[£$€,\s]/g, "")) || 0) : 0;
            const firstInv = Math.max(0, firstGross - firstRech);
            if (firstInv > 0) {
              const ratio = Math.round(firstInv / monthlyRevenue);
              if (ratio >= 2) {
                periodMonths = ratio;
                if (ratio === 3) periodLabel = "quarterly";
                else if (ratio === 6) periodLabel = "6-monthly";
                else if (ratio === 12) periodLabel = "annual";
                else periodLabel = `every ${ratio} months`;
              }
            }
          }

          // Variable retainer monthly row check (single-month row with [VarRetainer] in Col AE)
          if (isVariableRetainerRow(parentRow)) {
            const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
            checks.push({ ok: true, message: `Variable retainer monthly row: ${fmt(startDate)} → ${fmt(endDate)}` });
            const invAmt = parseFloat(String(parentRow[41] || "").replace(/[£$€,\s]/g, "")) || 0;
            const invRef = String(parentRow[42] || "").trim();
            if (invAmt > 0 || invRef) {
              checks.push({ ok: true, message: `✓ Invoice has amount £${invAmt.toFixed(2)}${invRef ? ` (ref: ${invRef})` : ""}` });
            } else {
              checks.push({ ok: false, message: `✗ No invoice amount found` });
            }
            retainerChecks.push({
              jobName, clientName: clientN, projectCode,
              parentSheetRow: confirmedSheetRow,
              tab: targetTab,
              status: (invAmt > 0 || invRef) ? "ok" : "issue",
              periodLabel: "variable monthly",
              checks,
            });
            continue;
          }

          // ── Single-row retainer check ────────────────────────────────────
          let isSingleMonth = false;
          if (startDate && endDate && !isNoEndDateSentinel(endDate)) {
            const monthsDiff = computeInclusiveRetainerMonths(startDate, endDate, createdRetainerDurMode);
            isSingleMonth = (monthsDiff === 1);
          }

          const parentInvAmt = parseFloat(String(parentRow[41] || "").replace(/[£$€,\s]/g, "")) || 0;
          const parentInvRef = String(parentRow[42] || "").trim();

          if (billingChildRows.length === 0 && (parentInvAmt > 0 || parentInvRef)) {
            if (isSingleMonth) {
              const hasInvoice = parentInvAmt > 0;
              const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
              checks.push({ ok: true, message: `Duration: ${fmt(startDate)} → ${fmt(endDate)} (1 month total, single invoice)` });
              checks.push({ ok: true, message: `Single-row retainer (1-month exception) - invoice sits on parent row, no child rows expected` });
              if (hasInvoice) {
                checks.push({ ok: true, message: `✓ Primary invoice has amount £${parentInvAmt.toFixed(2)}${parentInvRef ? ` (ref: ${parentInvRef})` : ""}` });
              } else {
                checks.push({ ok: false, message: `✗ Primary invoice has no amount - invoice not yet created` });
              }
              retainerChecks.push({
                jobName, clientName: clientN, projectCode,
                parentSheetRow: confirmedSheetRow,
                tab: targetTab,
                status: hasInvoice ? "ok" : "issue",
                periodLabel: "single invoice", checks,
              });
              continue;
            } else {
              checks.push({ ok: false, message: `✗ Parent row has an invoice (amount/ref) but no child rows exist - single-row retainers are not allowed for multi-month jobs` });
            }
          }

          // Count child rows whose scheduled invoice date (Inv1 sent-date slot) falls
          // in or before the current calendar month - these are "past + current" rows.
          // Expected = that count + 18 future rows (adjusted for period frequency).
          const today = new Date();
          const endOfCurrentMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0);
          endOfCurrentMonth.setHours(23, 59, 59, 999);

          const pastAndCurrentRows = billingChildRows.filter(({ row: cr }) => {
            const sentDate = parseSheetDateFlexible_(cr[43]); // AR = Inv1 sent date
            return sentDate && sentDate <= endOfCurrentMonth;
          }).length;

          const monthsDiff = computeInclusiveRetainerMonths(startDate, endDate, createdRetainerDurMode);

          const isNoEnd = isNoEndDateSentinel(parentRow[38]) || isNoEndDateSentinel(endDate);
          const totalPeriods = Math.ceil(monthsDiff / periodMonths);
          const futurePeriodsInContract = Math.max(0, totalPeriods - pastAndCurrentRows);
          const futureRows = isNoEnd
            ? Math.ceil(18 / periodMonths)
            : Math.min(Math.ceil(18 / periodMonths), futurePeriodsInContract);
          const expectedChildRows = pastAndCurrentRows + futureRows;

          const actualChildRows = billingChildRows.length;
          const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
          const durationOk = actualChildRows >= expectedChildRows;
          checks.push({
            ok: true,
            message: isNoEnd
              ? `Duration: ${fmt(startDate)} → No end date (ongoing, ${periodLabel})`
              : `Duration: ${fmt(startDate)} → ${fmt(endDate)} (${monthsDiff} months total, ${periodLabel})`
          });
          checks.push({
            ok: durationOk,
            message: `Child rows: ${actualChildRows} found, ${expectedChildRows} expected (${pastAndCurrentRows} past/current + ${futureRows} forward) - ` + (durationOk ? "✓ full coverage" : `✗ ${expectedChildRows - actualChildRows} row(s) missing`),
          });

          let allHaveInvoice = true;
          for (const { row: cr } of billingChildRows) {
            if (!cr[41]) {
              checks.push({ ok: false, message: `✗ Scheduled billing entry has no invoice amount` });
              allHaveInvoice = false;
            }
          }
          if (allHaveInvoice && billingChildRows.length > 0) {
            checks.push({ ok: true, message: `✓ All ${billingChildRows.length} scheduled billing entries have invoice amounts` });
          }

          retainerChecks.push({
            jobName, clientName: clientN, projectCode,
            parentSheetRow: confirmedSheetRow,
            tab: targetTab,
            status: durationOk && allHaveInvoice ? "ok" : "issue",
            periodLabel, checks,
          });
        }

        results.push(...retainerChecks);
      }

    } else if (flagType === "retainerInvoicesDeleted") {

      // Find AutoLog entries where retainer child rows were trimmed
      const deletedLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Retainer") && details.includes("Trimmed") &&
          (details.includes("child row") || details.includes("excess"));
      });
      console.log(`  ✓ Found ${deletedLogEntries.length} retainer deletion entries in window`);

      // Fall back to full AutoLog if nothing found in window
      const deletedLogEntriesToUse = deletedLogEntries.length > 0 ? deletedLogEntries :
        allAutoLogRows.filter(row => {
          const details = String(row[3] || "");
          return details.includes("Retainer") && details.includes("Trimmed") &&
            (details.includes("child row") || details.includes("excess"));
        });
      if (deletedLogEntries.length === 0 && deletedLogEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${deletedLogEntriesToUse.length} entries`);
      }
      for (const entry of deletedLogEntriesToUse) {
        console.log(`    [${entry[0]}] Details="${String(entry[3] || "").slice(0, 400)}"`);
      }

      if (deletedLogEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: `No retainer invoice deletion entries found in AutoLog since flag was last cleared. If invoices were recently deleted, click Re-run to refresh.`,
        });
      } else {
        /** @type {any[]} */
        const affectedRetainerJobs = [];
        for (const entry of deletedLogEntriesToUse) {
          const details = String(entry[3] || "");
          // Format: "[Retainers] Trimmed N excess child row(s) (Parent Row: N) for CLIENT | JOB"
          const pattern = /(?:\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*)?Trimmed\s+(\d+)\s+(?:excess\s+)?child\s+rows?\(s?\)(?:\s*\(Parent\s+Row:\s*(\d+)\))?\s*for\s+([^\n]+)/gi;
          let m;
          while ((m = pattern.exec(details)) !== null) {
            const rawClientJob = String(m[4] || "").trim();
            if (!hasPipe_(rawClientJob)) continue;
            const firstCand = splitClientJobCandidates_(rawClientJob)[0];
            const parsedClient = firstCand?.client || "";
            const parsedJob = firstCand?.job || "";
            if (targetLine) {
              const normMatch = m[0].replace(/\s+/g, " ").trim().toLowerCase();
              const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
              const rawClientJobLower = rawClientJob.toLowerCase();
              const clientLower = parsedClient.toLowerCase();
              const jobLower = parsedJob.toLowerCase();
              const isMatch = normMatch.includes(normTarget) || normTarget.includes(normMatch) ||
                normTarget.includes(rawClientJobLower) ||
                (normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower));
              if (!isMatch) continue;
            }
            affectedRetainerJobs.push({
              tab: m[1] ? m[1].trim() : "Confirmed",
              logSheetRow: m[3] ? parseInt(m[3], 10) : null,
              clientNameFromLog: parsedClient,
              jobName: parsedJob,
              rawClientJob,
              logTimestamp: String(entry[0] || "")
            });
          }
        }

        if (affectedRetainerJobs.length === 0 && targetLine) {
          const targetPattern = /(?:\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*)?Trimmed\s+(\d+)\s+(?:excess\s+)?child\s+rows?\(s?\)(?:\s*\(Parent\s+Row:\s*(\d+)\))?\s*for\s+([^\n]+)/i;
          const tm = targetPattern.exec(targetLine);
          if (tm) {
            const rawClientJob = String(tm[4] || "").trim();
            if (hasPipe_(rawClientJob)) {
              const firstCand = splitClientJobCandidates_(rawClientJob)[0];
              affectedRetainerJobs.push({
                tab: tm[1] ? tm[1].trim() : "Confirmed",
                logSheetRow: tm[3] ? parseInt(tm[3], 10) : null,
                clientNameFromLog: firstCand?.client || "",
                jobName: firstCand?.job || "",
                rawClientJob,
                logTimestamp: "",
              });
            }
          }
        }
        for (const j of affectedRetainerJobs) {
          const rowM = (targetLine || "").match(/Parent\s+Row:\s*(\d+)/i);
          if (!j.logSheetRow && rowM) j.logSheetRow = parseInt(rowM[1], 10);
        }

        // Deduplicate by tab + client + job
        const seenJobs = new Set();
        let dedupedJobs = affectedRetainerJobs.filter(j => {
          const key = `${j.tab || "Confirmed"}___${j.clientNameFromLog}___${j.jobName}`;
          if (seenJobs.has(key)) return false;
          seenJobs.add(key);
          return true;
        });

        if (targetLine && dedupedJobs.length > 1) {
          const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
          const matched = dedupedJobs.filter(j => {
            const jobLower = (j.jobName || "").trim().toLowerCase();
            const clientLower = (j.clientNameFromLog || "").trim().toLowerCase();
            return normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower);
          });
          if (matched.length > 0) dedupedJobs = matched;
        }
        console.log(`  ✓ Parsed ${dedupedJobs.length} affected retainer jobs: ${JSON.stringify(dedupedJobs)}`);

        // Read Confirmed, Pipeline, and KeyInfo!F18
        const [delConfirmedRows, delPipelineRows, deletedRetainerDurMode] = await Promise.all([
          loadJobsTabRows_("Confirmed"),
          loadJobsTabRows_("Pipeline"),
          loadRetainerDurationMode_(),
        ]);
        const retainerChecks = [];

        for (const job of dedupedJobs) {
          const targetTab = job.tab || "Confirmed";
          const tabRows = targetTab === "Pipeline" ? delPipelineRows : delConfirmedRows;
          const fallbackRowsForResolve = targetTab === "Pipeline" ? delConfirmedRows : delPipelineRows;
          if (job.rawClientJob && hasMultiplePipes_(job.rawClientJob)) {
            const resolved = resolveClientJobFromRows_(job.rawClientJob, tabRows, fallbackRowsForResolve, {
              logSheetRow: job.logSheetRow,
              preferRevenue: true,
            });
            if (resolved) {
              job.clientNameFromLog = resolved.client;
              job.jobName = resolved.job;
            }
          }
          const jobNameLower = job.jobName.toLowerCase();
          const clientLower = job.clientNameFromLog.toLowerCase();

          // Find parent row by log row number first, then revenue-bearing client + job match
          let parentRowIdx = -1;
          if (job.logSheetRow) {
            const logIdx = job.logSheetRow - 1;
            if (logIdx >= 0 && logIdx < tabRows.length) {
              const r = tabRows[logIdx] || [];
              if (String(r[0] || "").trim().toLowerCase() === clientLower && String(r[1] || "").trim().toLowerCase() === jobNameLower) {
                parentRowIdx = logIdx;
              }
            }
          }
          if (parentRowIdx === -1) {
            for (let ri = 0; ri < tabRows.length; ri++) {
              const r = tabRows[ri];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              const hasRevenue = !!(r[32]) || (targetTab === "Confirmed" && hasNonZeroMoney_(r[17]));
              if (rClient === clientLower && rJob === jobNameLower && hasRevenue) {
                parentRowIdx = ri;
                break;
              }
            }
          }
          if (parentRowIdx === -1) {
            for (let ri = 0; ri < tabRows.length; ri++) {
              const r = tabRows[ri];
              if (String(r[0] || "").trim().toLowerCase() === clientLower && String(r[1] || "").trim().toLowerCase() === jobNameLower) {
                parentRowIdx = ri;
                break;
              }
            }
          }

          if (parentRowIdx === -1) {
            const fallbackTab = targetTab === "Pipeline" ? "Confirmed" : "Pipeline";
            const fallbackRows = targetTab === "Pipeline" ? delConfirmedRows : delPipelineRows;
            let fallbackIdx = -1;
            for (let ri = 0; ri < fallbackRows.length; ri++) {
              const r = fallbackRows[ri];
              if (String(r[0] || "").trim().toLowerCase() === clientLower && String(r[1] || "").trim().toLowerCase() === jobNameLower) {
                fallbackIdx = ri;
                break;
              }
            }
            if (fallbackIdx !== -1) {
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "info",
                message: `✓ Job "${job.jobName}" (${job.clientNameFromLog}) moved to ${fallbackTab === "Confirmed" ? "confirmed jobs" : "pipeline"} - originally updated in ${targetTab === "Confirmed" ? "confirmed jobs" : "pipeline"}`,
                checks: [],
              });
            } else {
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "issue",
                message: `✗ Job "${job.jobName}" (${job.clientNameFromLog}) not found in ${targetTab === "Confirmed" ? "confirmed jobs" : "pipeline"}`,
                checks: [],
              });
            }
            continue;
          }

          const parentRow = tabRows[parentRowIdx];
          const parentSheetRow = parentRowIdx + 1;
          const jobClient = String(parentRow[0] || "").trim();
          const jobName2 = String(parentRow[1] || "").trim();
          const projectCode = String(parentRow[2] || "").trim();
          const monthlyRevenue = parseFloat(String(parentRow[32] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const jobStart = String(parentRow[37] || "").trim();
          const jobEnd = String(parentRow[38] || "").trim();

          console.log(`  Found "${job.jobName}" (${job.clientNameFromLog}) at ${targetTab} row ${parentSheetRow}: start="${jobStart}", end="${jobEnd}"`);

          // Collect child rows (same client + job, no revenue/recharged/start/end)
          const childRows = [];
          for (let ri = parentRowIdx + 1; ri < tabRows.length; ri++) {
            const r = tabRows[ri];
            const rClient = String(r[0] || "").trim().toLowerCase();
            const rJob = String(r[1] || "").trim().toLowerCase();
            if (rClient !== clientLower || rJob !== jobNameLower) break;
            if (r[32] || (targetTab === "Confirmed" && hasNonZeroMoney_(r[17])) || r[37] || r[38]) break; // has revenue/recharged/start/end = another parent
            childRows.push({ row: r, sheetRow: ri + 1 });
          }

          const checks = [];

          const startDate = parseSheetDateFlexible_(jobStart);
          const endDate = parseSheetDateFlexible_(jobEnd);

          if (!startDate || !endDate) {
            retainerChecks.push({
              jobName: jobName2, clientName: jobClient, projectCode,
              parentSheetRow, tab: targetTab, status: "info",
              message: `No start/end dates set on this retainer - cannot verify row coverage`,
              checks: [],
            });
            continue;
          }

          const billingChildRows = childRows.filter(({ row: cr }) => !isExpenseOnlyOverflowChildRow_(cr));

          // Determine period (monthly by default, infer from child row amounts excl. recharged expenses)
          let periodMonths = 1;
          let periodLabel = "monthly";
          if (billingChildRows.length > 0 && monthlyRevenue > 0) {
            const firstGross = parseFloat(String(billingChildRows[0].row[41] || "").replace(/[£$€,\s]/g, "")) || 0;
            const firstRech = targetTab === "Confirmed" ? (parseFloat(String(billingChildRows[0].row[46] || "").replace(/[£$€,\s]/g, "")) || 0) : 0;
            const firstInv = Math.max(0, firstGross - firstRech);
            if (firstInv > 0) {
              const ratio = Math.round(firstInv / monthlyRevenue);
              if (ratio >= 2) {
                periodMonths = ratio;
                if (ratio === 3) periodLabel = "quarterly";
                else if (ratio === 6) periodLabel = "6-monthly";
                else if (ratio === 12) periodLabel = "annual";
                else periodLabel = `every ${ratio} months`;
              }
            }
          }

          const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
          const isNoEnd = isNoEndDateSentinel(parentRow[38]) || isNoEndDateSentinel(endDate);

          if (isVariableRetainerRow(parentRow)) {
            checks.push({ ok: true, message: `Variable retainer monthly row: ${fmt(startDate)} → ${fmt(endDate)}` });
            retainerChecks.push({
              jobName: jobName2, clientName: jobClient, projectCode,
              parentSheetRow, tab: targetTab, status: billingChildRows.length === 0 ? "ok" : "issue",
              periodLabel: "variable monthly", checks,
            });
            continue;
          }

          const monthsDiff = computeInclusiveRetainerMonths(startDate, endDate, deletedRetainerDurMode);
          const parentInvAmt2 = parseFloat(String(parentRow[41] || "").replace(/[£$€,\s]/g, "")) || 0;
          const parentInvRef2 = String(parentRow[42] || "").trim();
          if (billingChildRows.length === 0 && !isNoEnd && monthsDiff === 1 && (parentInvAmt2 > 0 || parentInvRef2)) {
            checks.push({ ok: true, message: `Duration: ${fmt(startDate)} → ${fmt(endDate)} (1 month total, single invoice)` });
            retainerChecks.push({
              jobName: jobName2, clientName: jobClient, projectCode,
              parentSheetRow, tab: targetTab, status: "ok",
              periodLabel: "single invoice", checks,
            });
            continue;
          }

          // Rolling 18-month runway: count rows with scheduled date ≤ end of current month
          const today2 = new Date();
          const endOfCurrentMonth = new Date(today2.getFullYear(), today2.getMonth() + 1, 0);
          endOfCurrentMonth.setHours(23, 59, 59, 999);
          const pastAndCurrentRows = billingChildRows.filter(({ row: cr }) => {
            const sentDate = parseSheetDateFlexible_(cr[43]);
            return sentDate && sentDate <= endOfCurrentMonth;
          }).length;

          const totalPeriods = Math.ceil(monthsDiff / periodMonths);
          const futurePeriodsInContract = Math.max(0, totalPeriods - pastAndCurrentRows);
          const futureRows = isNoEnd
            ? Math.ceil(18 / periodMonths)
            : Math.min(Math.ceil(18 / periodMonths), futurePeriodsInContract);
          const expectedChildRows = pastAndCurrentRows + futureRows;

          const actualChildRows = billingChildRows.length;

          const durationOk = actualChildRows === expectedChildRows;
          checks.push({
            ok: true,
            message: isNoEnd
              ? `Duration: ${fmt(startDate)} → No end date (ongoing, ${periodLabel})`
              : `Duration: ${fmt(startDate)} → ${fmt(endDate)} (${monthsDiff} months total, ${periodLabel})`
          });
          checks.push({
            ok: durationOk,
            message: durationOk
              ? `✓ Child rows: ${actualChildRows} found, ${expectedChildRows} expected (${pastAndCurrentRows} past/current + ${futureRows} forward) - correct count`
              : `${actualChildRows > expectedChildRows ? "✗ Too many" : "✗ Too few"} child rows: ${actualChildRows} found, ${expectedChildRows} expected (${pastAndCurrentRows} past/current + ${futureRows} forward)`,
          });

          retainerChecks.push({
            jobName: jobName2, clientName: jobClient, projectCode,
            parentSheetRow, tab: targetTab, status: durationOk ? "ok" : "issue",
            periodLabel, checks,
          });
        }

        results.push(...retainerChecks);
      }

    } // end retainerInvoicesDeleted

    // ── invoiceStaleUnsentChanges ──────────────────────────────────────
    // Parse AutoLog entries where GAS moved stale unsent invoice dates.
    // Format: "[Confirmed] Stale Invoice - Row N, CLIENT | JOB, Slot N: Date moved X -> Y"
    // Returns one result per stale invoice entry found in the window.
    if (flagType === "invoiceStaleUnsentChanges") {

      const staleLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Stale Invoice");
      });
      console.log(`  ✓ Found ${staleLogEntries.length} stale invoice entries in window`);

      // Fall back to full AutoLog if nothing found in window
      const staleEntriesToUse = staleLogEntries.length > 0 ? staleLogEntries :
        allAutoLogRows.filter(row => String(row[3] || "").includes("Stale Invoice"));
      if (staleLogEntries.length === 0 && staleEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${staleEntriesToUse.length} stale entries`);
      }

      if (staleEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: "No stale invoice entries found in AutoLog since flag was last cleared.",
        });
      } else {
        // Read Confirmed tab for live sheet verification
        const confirmedRows = await loadJobsTabRows_("Confirmed");

        // Each AutoLog row may contain multiple stale invoice lines in col D (details)
        // Parse each line of the form:
        // "[Confirmed] Stale Invoice - Row N, CLIENT | JOB (Project|Retainer), Slot N: (£Amt - )?Date moved DD-Mon-YY -> DD-Mon-YY"
        const stalePattern = /\[([^\]]+)\]\s*Stale Invoice\s*[-–]\s*Row\s*(\d+),\s*([^\n]+?),\s*Slot\s*(\d+):\s*(?:£[0-9.,]+\s*[-–,]\s*)?Date moved\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/gi;

        for (const entry of staleEntriesToUse) {
          const details = String(entry[3] || "");
          const timestamp = String(entry[0] || "");
          let match;
          while ((match = stalePattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = match[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const tab = match[1].trim();   // "Confirmed"
            const rowNum = parseInt(match[2].trim(), 10);
            const rawClientJob = match[3].trim();
            if (!hasPipe_(rawClientJob)) continue;
            const resolvedStale = resolveClientJobFromRows_(rawClientJob, confirmedRows, [], {
              logSheetRow: rowNum,
              stripJobType: true,
            });
            const jobClient = resolvedStale?.client || "";
            const jobName = resolvedStale?.job || "";
            const jobTypeFromLog = resolvedStale?.jobType || "";
            const slotNum = parseInt(match[4].trim(), 10);
            const effectiveSlot = slotNum > 3 ? ((slotNum - 1) % 3) + 1 : slotNum;
            const oldDate = match[5].trim();
            const newDate = match[6].trim();

            let resultStatus = "issue";
            let resolutionMsg = "Slot is empty or contains a placeholder.";
            const checks = [];
            let targetSheetRow = null;
            let actualRowNum = rowNum;

            const targetClient = jobClient.trim().toLowerCase();

            // 1. Try original row
            if (tab === "Confirmed" && rowNum > 0 && rowNum <= confirmedRows.length) {
              const r = confirmedRows[rowNum - 1] || [];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim();
              if (rClient === targetClient && jobNamesMatch_(rJob, jobName)) {
                targetSheetRow = r;
              }
            }

            // 2. Fallback search (job moved)
            if (!targetSheetRow && tab === "Confirmed") {
              const matchingRows = [];
              for (let i = 0; i < confirmedRows.length; i++) {
                const r = confirmedRows[i] || [];
                const rClient = String(r[0] || "").trim().toLowerCase();
                const rJob = String(r[1] || "").trim();
                if (rClient === targetClient && jobNamesMatch_(rJob, jobName)) {
                  matchingRows.push({ row: r, index: i + 1 });
                }
              }

              if (matchingRows.length === 1) {
                targetSheetRow = matchingRows[0].row;
                actualRowNum = matchingRows[0].index;
              } else if (matchingRows.length > 1) {
                // For multi-row retainers or slots, find the specific row by checking the date
                const slotCols = { 1: { sent: 43 }, 2: { sent: 50 }, 3: { sent: 57 } }[effectiveSlot];
                let found = false;
                if (slotCols) {
                  const dateMatch = matchingRows.find(m => {
                    const d = String(m.row[slotCols.sent] || "").trim();
                    return d === oldDate || d === newDate;
                  });
                  if (dateMatch) {
                    targetSheetRow = dateMatch.row;
                    actualRowNum = dateMatch.index;
                    found = true;
                  }
                }
                if (!found) {
                  targetSheetRow = matchingRows[0].row;
                  actualRowNum = matchingRows[0].index;
                }
              }
            }

            let resolvedJobType = jobTypeFromLog || "";
            let resolvedInvoiceAmount = "";
            let resolvedProjectCode = "";

            if (targetSheetRow) {
              // Determine whether job is Project or Retainer (check parent row col 35 or multi-row group)
              let parentRowForType = targetSheetRow;
              if (!targetSheetRow[32] && !targetSheetRow[35] && !targetSheetRow[37]) {
                for (let pi = actualRowNum - 2; pi >= 1; pi--) {
                  const pr = confirmedRows[pi] || [];
                  const prClient = String(pr[0] || "").trim().toLowerCase();
                  const prJob = String(pr[1] || "").trim();
                  if (prClient === targetClient && jobNamesMatch_(prJob, jobName) && (pr[32] || pr[35] || pr[37])) {
                    parentRowForType = pr;
                    break;
                  }
                }
              }
              const rawTypeStr = String(parentRowForType[35] || targetSheetRow[35] || "").trim().toLowerCase();
              const isMultiRowRetainer = !isVariableRetainerRow(parentRowForType) && (parentRowForType !== targetSheetRow || (actualRowNum < confirmedRows.length && (() => {
                const nextRow = confirmedRows[actualRowNum] || [];
                return String(nextRow[0] || "").trim().toLowerCase() === targetClient &&
                  jobNamesMatch_(String(nextRow[1] || "").trim(), jobName) &&
                  !nextRow[32] && !nextRow[37];
              })()));
              resolvedJobType = (rawTypeStr.includes("retainer") || isMultiRowRetainer) ? "Retainer" : (resolvedJobType || "Project");
              resolvedProjectCode = String(parentRowForType[2] || targetSheetRow[2] || "").trim();

              const slotCols = {
                1: { ref: 42, sent: 43, status: 45, amt: 41 },
                2: { ref: 49, sent: 50, status: 52, amt: 48 },
                3: { ref: 56, sent: 57, status: 59, amt: 55 },
              }[effectiveSlot];

              if (slotCols) {
                const currentRef = String(targetSheetRow[slotCols.ref] || "").trim();
                const currentSent = String(targetSheetRow[slotCols.sent] || "").trim();
                const currentStatus = String(targetSheetRow[slotCols.status] || "").trim();
                const currentAmt = String(targetSheetRow[slotCols.amt] || "").trim();
                if (currentAmt) {
                  const amtNum = parseFloat(currentAmt.replace(/[£$€,\s]/g, ""));
                  resolvedInvoiceAmount = !isNaN(amtNum)
                    ? `£${amtNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    : currentAmt;
                }

                if (currentRef && !isPlaceholderInvoice(currentRef)) {
                  resultStatus = "ok";
                  resolutionMsg = `This entry now contains a real invoice: #${currentRef} (Sent: ${currentSent || "unknown"}, Status: ${currentStatus || "unknown"}).`;
                  checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
                } else if (!currentRef && !currentAmt) {
                  resultStatus = "ok";
                  resolutionMsg = `This entry is now completely empty (stale placeholder was removed).`;
                  checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });

                  const otherInvoices = [];
                  [{ s: 1, ref: 42 }, { s: 2, ref: 49 }, { s: 3, ref: 56 }].forEach(idx => {
                    if (idx.s !== effectiveSlot) {
                      const r = String(targetSheetRow[idx.ref] || "").trim();
                      if (r && !isPlaceholderInvoice(r)) {
                        otherInvoices.push(`#${r}`);
                      }
                    }
                  });
                  if (otherInvoices.length > 0) {
                    checks.push({ ok: true, message: `ℹ️ Note: Real invoice(s) found on this job (${otherInvoices.join(", ")}).` });
                  }
                } else {
                  resultStatus = "awaiting_action";
                  checks.push({
                    ok: true,
                    awaiting: true,
                    message: `Send date moved to ${currentSent || newDate} – still awaiting invoice (${resolvedInvoiceAmount || currentAmt || "£0"}, Ref: ${currentRef || "(blank)"}).`
                  });
                }
              } else {
                checks.push({ ok: false, message: `✗ Could not identify invoice entry from log` });
              }
            } else {
              checks.push({ ok: false, message: `✗ Could not locate job "${jobClient} | ${jobName}" in confirmed jobs.` });
            }

            results.push({
              status: resultStatus,
              stale: true,
              tab,
              rowNum: actualRowNum,
              jobClient,
              clientName: jobClient,
              jobName,
              projectCode: resolvedProjectCode,
              jobType: resolvedJobType,
              invoiceAmount: resolvedInvoiceAmount,
              slotNum: slotNum,
              oldDate,
              newDate,
              logTimestamp: timestamp,
              checks,
              message: resultStatus === "ok"
                ? `[${tab === "Confirmed" ? "Confirmed jobs" : tab}] ${jobClient} | ${jobName}: Alert resolved.`
                : `[${tab === "Confirmed" ? "Confirmed jobs" : tab}] ${jobClient} | ${jobName}: date moved ${oldDate} → ${newDate}.`,
            });
          }
        }

        if (results.length === 0) {
          results.push({
            status: "info",
            message: "Stale invoice entries found in AutoLog but could not be parsed. Check the AutoLog tab manually.",
          });
        } else {
          console.log(`  ✓ Parsed ${results.length} stale invoice entries`);
        }
      }

    } // end invoiceStaleUnsentChanges

    // ── expenseAdded ───────────────────────────────────────────────────
    else if (flagType === "expenseAdded") {
      const addedLogEntries = autoLogRows.filter(row => String(row[3] || "").includes("Created New Row:"));
      const entriesToUse = addedLogEntries.length > 0 ? addedLogEntries : allAutoLogRows.filter(row => String(row[3] || "").includes("Created New Row:"));

      if (entriesToUse.length === 0) {
        results.push({ status: "info", message: "No expense added entries found in AutoLog." });
      } else {
        let outgoingsVendors = [];
        const inputsBundleAdded = useRelInputs ? await loadInputsBundle_() : null;
        if (inputsBundleAdded && Array.isArray(inputsBundleAdded.outgoingItems)) {
          outgoingsVendors = inputsBundleAdded.outgoingItems
            .filter((it) => {
              const rn = it?.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
              return String(it?.section || "").trim().toLowerCase() === "contractor" || (Number.isInteger(rn) && rn >= 13 && rn <= 110);
            })
            .map((it) => String(it.name || it.raw_scalars?.["0"] || "").trim().toLowerCase())
            .filter(Boolean);
        } else {
          const relOutgTab = await loadOutgoingsTab_();
          if (relOutgTab) {
            outgoingsVendors = (relOutgTab.valuesGrid || relOutgTab.values_grid || [])
              .slice(12)
              .map((r) => String(r?.[0] || "").trim().toLowerCase());
          } else {
            const sApi = await ensureSheets_();
            const outgoingsResp = await withRetry(() => sApi.spreadsheets.values.get({
              spreadsheetId: clientSheetIdClean,
              range: "Outgoings!A13:A110",
            }));
            outgoingsVendors = (outgoingsResp.data.values || []).map(r => String(r[0] || "").trim().toLowerCase());
          }
        }

        // Regex matches: [Outgoings] Created New Row: {Vendor Name} (£{Amount})
        const pattern = /\[Outgoings\] Created New Row:\s+(.+?)\s+\(£([0-9.,]+)\)/gi;

        for (const entry of entriesToUse) {
          const details = String(entry[3] || "");
          const timestamp = String(entry[0] || "");
          let match;
          while ((match = pattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = match[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const desc = match[1].trim();
            const amt = match[2].trim();
            const descLower = desc.toLowerCase();

            const isStillPresent = outgoingsVendors.includes(descLower);
            const isResolved = !isStillPresent;

            results.push({
              status: isResolved ? "ok" : "awaiting_action",
              contractor: desc,
              logTimestamp: timestamp,
              checks: [
                {
                  ok: true,
                  awaiting: !isResolved,
                  message: isResolved
                    ? `✓ Resolved: The vendor "${desc}" is no longer present in Outgoings.`
                    : `Vendor "${desc}" (£${amt}) is present in Outgoings – review whether to keep or merge.`
                }
              ],
              message: isResolved
                ? `Vendor "${desc}" no longer exists in Outgoings.`
                : `Vendor "${desc}" is present in Outgoings.`
            });
          }
        }
      }

    } // end expenseAdded

    // ── expenseUnreconGaps ─────────────────────────────────────────────
    // "Stale unreceived expense received date changed"
    // Equivalent to invoiceStaleUnsentChanges, but for expenses.
    // Alerted when stale unreceived expense dates are moved forward by automation.
    // Handles both:
    //   1. Confirmed tab direct expenses:
    //      "[Confirmed] (Stale Expense - )?Row N, CLIENT | JOB, Slot N: Rec Date updated DD-Mon-YY -> DD-Mon-YY"
    //   2. Outgoings tab expenses:
    //      "[Outgoings] (Stale Expense - )?Row N, CONTRACTOR: Updated stale Placeholder/Gap date (Rec: X->Y, Pay: A->B)"
    else if (flagType === "expenseUnreconGaps") {
      const staleLogEntries = autoLogRows.filter(row => {
        const d = String(row[3] || "");
        return d.includes("Rec Date updated") || d.includes("Updated stale placeholder date") || d.includes("Updated stale Placeholder/Gap date") || d.includes("Stale Expense");
      });

      const entriesToUse = staleLogEntries.length > 0 ? staleLogEntries : allAutoLogRows.filter(row => {
        const d = String(row[3] || "");
        return d.includes("Rec Date updated") || d.includes("Updated stale placeholder date") || d.includes("Updated stale Placeholder/Gap date") || d.includes("Stale Expense");
      });

      if (entriesToUse.length === 0) {
        results.push({
          status: "info",
          message: "No stale unreceived expense date change entries found in AutoLog.",
        });
      } else {
        let confirmedRows = null;
        let outgoingsRows = null;

        // Pattern for Confirmed direct expenses:
        // "[Confirmed] Row 15, Client | Job, Slot 1: Rec Date updated 05-Jan-26 -> 05-Feb-26"
        // or "[Confirmed] Stale Expense - Row 15, Client | Job, Slot 1: Rec Date updated 05-Jan-26 -> 05-Feb-26"
        const confirmedPattern = /\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^\n]+?),\s*Slot\s*(\d+):\s*(?:£[0-9.,]+\s*[-–]\s*)?Rec Date updated\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/gi;

        // Pattern for Outgoings tab expenses:
        const outgoingsPattern = /\[Outgoings\]\s*(?:(?:[A-Za-z]{3}\s*\d{2,4}\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date(?:\s*[-–]\s*(.+))?|(?:Stale Expense\s*[-–]\s*)?Row\s*(\d+),\s*([^:]+):\s*Updated stale Placeholder\/Gap date\s*\(Rec:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+),\s*Pay:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)\))/gi;

        for (const entry of entriesToUse) {
          const details = String(entry[3] || "");
          const timestamp = String(entry[0] || "");

          // Check Confirmed matches
          let cMatch;
          while ((cMatch = confirmedPattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = cMatch[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const tab = "Confirmed";
            const rowNum = cMatch[1] ? parseInt(cMatch[1].trim(), 10) : 0;
            const rawClientJob = cMatch[2].trim();
            if (!hasPipe_(rawClientJob)) continue;
            const slotNum = parseInt(cMatch[3].trim(), 10);
            const effectiveSlot = slotNum > 3 ? ((slotNum - 1) % 3) + 1 : slotNum;
            const oldDate = cMatch[4].trim();
            const newDate = cMatch[5].trim();

            if (!confirmedRows) {
              confirmedRows = await loadJobsTabRows_("Confirmed");
            }
            const resolvedExp = resolveClientJobFromRows_(rawClientJob, confirmedRows, [], {
              logSheetRow: rowNum,
              stripJobType: true,
            });
            const jobClient = resolvedExp?.client || "";
            const jobName = resolvedExp?.job || "";

            let resultStatus = "issue";
            let resolutionMsg = "Slot is empty or contains an unreceived placeholder.";
            const checks = [];
            let targetSheetRow = null;
            let actualRowNum = rowNum;

            // 1. Try original row
            if (rowNum > 0 && rowNum <= confirmedRows.length) {
              const r = confirmedRows[rowNum - 1] || [];
              if (String(r[0] || "").trim().toLowerCase() === jobClient.toLowerCase() &&
                jobNamesMatch_(String(r[1] || "").trim(), jobName)) {
                targetSheetRow = r;
              }
            }

            // 2. Fallback search (job moved)
            if (!targetSheetRow) {
              const matchingRows = [];
              for (let i = 0; i < confirmedRows.length; i++) {
                const r = confirmedRows[i] || [];
                if (String(r[0] || "").trim().toLowerCase() === jobClient.toLowerCase() &&
                  jobNamesMatch_(String(r[1] || "").trim(), jobName)) {
                  matchingRows.push({ row: r, index: i + 1 });
                }
              }
              if (matchingRows.length >= 1) {
                targetSheetRow = matchingRows[0].row;
                actualRowNum = matchingRows[0].index;
              }
            }

            if (targetSheetRow) {
              const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
              const findHeaderIdx = (patterns, fallbackIdx) => {
                for (const pat of patterns) {
                  const idx = headers.indexOf(pat.toLowerCase().trim());
                  if (idx !== -1) return idx;
                }
                return fallbackIdx;
              };
              const defaultExpCols = {
                1: { amt: 76, rec: 78, status: 80, appId: 81 },
                2: { amt: 83, rec: 85, status: 87, appId: 88 },
                3: { amt: 90, rec: 92, status: 94, appId: 95 },
              }[effectiveSlot];

              const colAppId = findHeaderIdx([`dir inv ${effectiveSlot} app id`, `dir inv. ${effectiveSlot} app id`, `direct inv ${effectiveSlot} app id`], defaultExpCols?.appId ?? -1);
              const colAmt = findHeaderIdx([`direct inv ${effectiveSlot} amt`, `direct inv ${effectiveSlot} amount`, `dir inv ${effectiveSlot} amt`], defaultExpCols?.amt ?? -1);
              const colRec = findHeaderIdx([`direct inv ${effectiveSlot} rec date`, `dir inv. ${effectiveSlot} rec date`, `dir inv ${effectiveSlot} rec date`], defaultExpCols?.rec ?? -1);
              const colStat = findHeaderIdx([`dir inv ${effectiveSlot} status`, `direct inv ${effectiveSlot} status`], defaultExpCols?.status ?? -1);

              const currentId = colAppId !== -1 ? String(targetSheetRow[colAppId] || "").trim() : "";
              const currentAmt = colAmt !== -1 ? String(targetSheetRow[colAmt] || "").trim() : "";
              const currentRec = colRec !== -1 ? String(targetSheetRow[colRec] || "").trim() : "";
              const currentStatus = colStat !== -1 ? String(targetSheetRow[colStat] || "").trim() : "";

              if (currentId && !isPlaceholderExpense(currentId)) {
                resultStatus = "ok";
                resolutionMsg = `This entry now contains a real expense reference (App ID: ${currentId}${currentStatus ? `, Status: ${currentStatus}` : ""}).`;
                checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
              } else if (currentStatus.toLowerCase() === "received" || currentStatus.toLowerCase() === "paid") {
                resultStatus = "ok";
                resolutionMsg = `This entry is now marked as ${currentStatus}.`;
                checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
              } else if (!currentId && !currentAmt) {
                resultStatus = "ok";
                resolutionMsg = `This entry is now completely empty (stale placeholder was removed).`;
                checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
              } else {
                resultStatus = "awaiting_action";
                checks.push({
                  ok: true,
                  awaiting: true,
                  message: `Receive date moved to ${currentRec || newDate} – still awaiting matching expense (Amount: £${currentAmt || "0"}${currentStatus ? `, Status: ${currentStatus}` : ""}).`
                });
              }
            } else {
              checks.push({ ok: false, message: `✗ Could not locate job "${jobClient} | ${jobName}" in confirmed jobs.` });
            }

            results.push({
              status: resultStatus,
              stale: true,
              tab,
              rowNum: actualRowNum,
              jobClient,
              clientName: jobClient,
              jobName,
              slotNum,
              oldDate,
              newDate,
              logTimestamp: timestamp,
              checks,
              message: resultStatus === "ok"
                ? `[${tab === "Confirmed" ? "Confirmed jobs" : tab}] ${jobClient} | ${jobName}: Alert resolved.`
                : `[${tab === "Confirmed" ? "Confirmed jobs" : tab}] ${jobClient} | ${jobName}: receive date moved ${oldDate} → ${newDate}.`
            });
          }

          // Check Outgoings matches
          let oMatch;
          while ((oMatch = outgoingsPattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = oMatch[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const tab = "Outgoings";
            const parsed = parseStaleExpenseDetail(oMatch[0]);
            const contractor = (oMatch[1] || parsed?.contractor || oMatch[5] || "").trim();
            const rowNum = parsed?.rowNum || (oMatch[2] ? parseInt(oMatch[2], 10) : (oMatch[4] ? parseInt(oMatch[4], 10) : 0));
            let oldRec = oMatch[6] ? oMatch[6].trim() : "";
            let newRec = oMatch[7] ? oMatch[7].trim() : "";
            let oldPay = oMatch[8] ? oMatch[8].trim() : "";
            let newPay = oMatch[9] ? oMatch[9].trim() : "";
            const changeText = oMatch[3] || parsed?.changeText || "";
            const recM = changeText.match(/Rec:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/i);
            if (recM) {
              oldRec = recM[1].trim();
              newRec = recM[2].trim();
            }
            const payM = changeText.match(/Pay:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/i);
            if (payM) {
              oldPay = payM[1].trim();
              newPay = payM[2].trim();
            }

            if (!outgoingsRows) {
              const relOutgTab = await loadOutgoingsTab_();
              if (relOutgTab) {
                outgoingsRows = relOutgTab.valuesGrid || relOutgTab.values_grid || [];
              } else {
                const sApi = await ensureSheets_();
                const outgoingsResp = await withRetry(() => sApi.spreadsheets.values.get({
                  spreadsheetId: clientSheetIdClean,
                  range: "Outgoings!A1:AZ300",
                }));
                outgoingsRows = outgoingsResp.data.values || [];
              }
            }

            let resultStatus = "issue";
            const checks = [];
            let actualRowNum = rowNum;
            let targetRow = null;

            // 1. Try original row
            if (rowNum > 0 && rowNum <= outgoingsRows.length) {
              const r = outgoingsRows[rowNum - 1] || [];
              if (String(r[0] || "").trim().toLowerCase() === contractor.toLowerCase()) {
                targetRow = r;
              }
            }

            // 2. Fallback search (contractor moved)
            if (!targetRow) {
              for (let i = 0; i < outgoingsRows.length; i++) {
                const r = outgoingsRows[i] || [];
                if (String(r[0] || "").trim().toLowerCase() === contractor.toLowerCase()) {
                  targetRow = r;
                  actualRowNum = i + 1;
                  break;
                }
              }
            }

            if (targetRow) {
              // Inspect cell notes in that row (scoped to the alert's month column when present) to check if placeholder is still active
              try {
                const isBlankDateBackfill = (!oldRec && !oldPay) && (/Rec:\s*->/i.test(changeText) || /Pay:\s*->/i.test(changeText));
                let rowData = [];
                const inputsBundleGap = useRelInputs ? await loadInputsBundle_() : null;
                const matchedGapItem = inputsBundleGap?.outgoingItems?.find((it) => {
                  const n = String(it?.name || it?.raw_scalars?.["0"] || "").trim().toLowerCase();
                  return n === contractor.toLowerCase();
                }) || null;
                if (matchedGapItem) {
                  // Inspect ALL YYYY-MM notes & contractorEntries (no 52-col/3-FY cap)
                  const fNotes = matchedGapItem.field_notes && typeof matchedGapItem.field_notes === "object" ? matchedGapItem.field_notes : {};
                  const ymAmtMap = matchedGapItem.monthly_ym_amounts && typeof matchedGapItem.monthly_ym_amounts === "object" ? matchedGapItem.monthly_ym_amounts : {};
                  const targetYmParsed = parsed?.month ? parseYearMonth(parsed.month) : null;
                  const targetYmKey = targetYmParsed ? `${targetYmParsed.year}-${String(targetYmParsed.month).padStart(2, "0")}` : "";
                  const ymKeys = targetYmKey ? [targetYmKey] : Object.keys({ ...ymAmtMap, ...Object.fromEntries(Object.keys(fNotes).filter((k) => k.startsWith("ym:")).map((k) => [k.slice(3), 1])) });
                  for (const ymK of ymKeys) {
                    const noteFromField = String(fNotes[`ym:${ymK}`] || "");
                    const ceBlocks = (inputsBundleGap?.contractorEntries || [])
                      .filter((ce) => ce.outgoing_item_id === matchedGapItem.id && String(ce.period_ym || "") === ymK)
                      .map((ce) => String(ce.raw_block || ""))
                      .join("");
                    rowData.push({
                      formattedValue: String(ymAmtMap[ymK] ?? (ceBlocks ? "1" : "")),
                      note: noteFromField || ceBlocks,
                    });
                  }
                } else {
                  const relOutgTab = await loadOutgoingsTab_();
                  if (relOutgTab) {
                    const r0 = actualRowNum - 1;
                    const rVals = (relOutgTab.valuesGrid || relOutgTab.values_grid)?.[r0] || [];
                    const notesMap = relOutgTab.notesGrid || relOutgTab.notes_grid || {};
                    for (let c = 0; c < Math.max(52, rVals.length); c++) {
                      rowData.push({
                        formattedValue: rVals[c] ?? "",
                        note: notesMap[`${r0}:${c}`] || "",
                      });
                    }
                  } else {
                    const sApi = await ensureSheets_();
                    const noteResp = await withRetry(() => sApi.spreadsheets.get({
                      spreadsheetId: clientSheetIdClean,
                      ranges: [`Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
                      includeGridData: true,
                      fields: "sheets(data(rowData(values(note,formattedValue))))",
                    }));
                    rowData = noteResp?.data?.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];
                  }
                }
                const headerRow = matchedGapItem ? [] : (outgoingsRows[0] || []);
                const normMonthKey = (mStr) => {
                  const m = String(mStr || "").trim().match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
                  if (!m) return String(mStr || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
                  return `${m[1].toLowerCase()}${m[2].slice(-2)}`;
                };

                let targetColIdx = -1;
                if (parsed?.month) {
                  const targetKey = normMonthKey(parsed.month);
                  for (let c = 0; c < headerRow.length; c++) {
                    const hVal = String(headerRow[c] || "").trim();
                    if (hVal && normMonthKey(hVal) === targetKey) {
                      targetColIdx = c;
                      break;
                    }
                  }
                }

                const cellsToInspect = targetColIdx !== -1 ? [rowData[targetColIdx] || {}] : rowData;
                let hasUnresolvedPlaceholder = false;
                let foundPlaceholderCount = 0;

                for (const cell of cellsToInspect) {
                  const valNum = parseFloat(String(cell?.formattedValue || "").replace(/[^0-9.-]/g, ""));
                  if (isNaN(valNum) || Math.abs(valNum) < 0.001) continue;
                  const note = String(cell?.note || "");
                  if (note.includes("PLACE-EXP") || note.includes("MANUAL-EXP") || note.includes("MANUAL-ENTRY") || note.includes("UNRECON-GAP") || note.includes("PLACE-GAP") || note.includes("MANUAL-GAP")) {
                    const rawBlocks = note.split(/(?=\{App ID:)/i);
                    for (const blk of rawBlocks) {
                      if (blk.includes("PLACE-EXP") || blk.includes("MANUAL-EXP") || blk.includes("MANUAL-ENTRY") || blk.includes("UNRECON-GAP") || blk.includes("PLACE-GAP") || blk.includes("MANUAL-GAP")) {
                        foundPlaceholderCount++;
                        const statusMatch = blk.match(/\{Status:\s*(.*?)\}/i);
                        const status = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
                        if (status !== "paid" && status !== "complete") {
                          hasUnresolvedPlaceholder = true;
                        }
                      }
                    }
                  }
                }

                if (isBlankDateBackfill) {
                  resultStatus = "ok";
                  checks.push({ ok: true, message: `✓ Resolved: Initial placeholder dates populated.` });
                } else if (foundPlaceholderCount === 0) {
                  resultStatus = "ok";
                  checks.push({ ok: true, message: `✓ Resolved: Placeholder${parsed?.month ? ` in ${parsed.month}` : ""} was replaced with a real expense or removed.` });
                } else if (!hasUnresolvedPlaceholder) {
                  resultStatus = "ok";
                  checks.push({ ok: true, message: `✓ Resolved: All expense entries for ${contractor}${parsed?.month ? ` in ${parsed.month}` : ""} are marked as Paid/Complete.` });
                } else {
                  resultStatus = "awaiting_action";
                  const dateParts = [];
                  if (newRec) dateParts.push(`Rec date moved to ${newRec}`);
                  if (newPay) dateParts.push(`Pay date moved to ${newPay}`);
                  const movedSummary = dateParts.length > 0 ? dateParts.join(", ") : "Dates updated";
                  checks.push({
                    ok: true,
                    awaiting: true,
                    message: `${movedSummary} – ${contractor}${parsed?.month ? ` (${parsed.month})` : ""} still holds unreceived placeholder expense(s) awaiting matching expense.`
                  });
                }
              } catch (e) {
                resultStatus = "awaiting_action";
                const dateParts = [];
                if (oldRec && newRec) dateParts.push(`Rec date ${oldRec} → ${newRec}`);
                if (oldPay && newPay) dateParts.push(`Pay date ${oldPay} → ${newPay}`);
                checks.push({
                  ok: true,
                  awaiting: true,
                  message: `ℹ️ Stale date moved: ${dateParts.join(", ") || "Dates updated"}.`
                });
              }
            } else {
              checks.push({ ok: false, message: `✗ Could not locate contractor "${contractor}" in Outgoings.` });
            }

            let msgDates = "";
            if (oldRec && newRec && oldPay && newPay) {
              msgDates = `dates moved (Rec: ${oldRec} → ${newRec}, Pay: ${oldPay} → ${newPay})`;
            } else if (oldRec && newRec) {
              msgDates = `receive date moved ${oldRec} → ${newRec}`;
            } else if (oldPay && newPay) {
              msgDates = `pay date moved ${oldPay} → ${newPay}`;
            } else {
              msgDates = `dates updated`;
            }

            results.push({
              status: resultStatus,
              stale: true,
              tab,
              rowNum: actualRowNum,
              contractor,
              oldRec,
              newRec,
              oldPay,
              newPay,
              logTimestamp: timestamp,
              checks,
              message: resultStatus === "ok"
                ? `[${tab}] ${contractor}: Alert resolved.`
                : `[${tab}] ${contractor}: ${msgDates}.`
            });
          }
        }

        if (results.length === 0) {
          results.push({
            status: "info",
            message: "Stale expense date change entries found in AutoLog but could not be parsed.",
          });
        } else {
          console.log(`  ✓ Parsed ${results.length} stale expense entries`);
        }
      }

    } // end expenseUnreconGaps

    // ── crmCopiedConfDelete ────────────────────────────────────────────────
    // Parse AutoLog entries where jobs were deleted from Confirmed via the
    // "copied to conf box DELETE" action. Then verify:
    //   1. Job is no longer present in Confirmed tab (by project code)
    //   2. Job status in Pipeline tab (% likelihood, copied-to-conf column)
    if (flagType === "crmCopiedConfDelete") {

      // Find AutoLog entries containing deletion records
      const isConfirmedDeleteEntry = (details) =>
        ((details.includes("Deleted Job:") || details.includes("Deleted Job (Missing from CRM):")) &&
          (details.includes("[Confirmed]") || details.includes("[Pipeline]"))) ||
        details.includes("Deleted Confirmed Job:");

      const deleteLogEntries = autoLogRows.filter(row => isConfirmedDeleteEntry(String(row[3] || "")));
      console.log(`  ✓ Found ${deleteLogEntries.length} delete log entries in window`);

      // Fall back to full AutoLog if nothing in window
      const deleteEntriesToUse = deleteLogEntries.length > 0 ? deleteLogEntries :
        allAutoLogRows.filter(row => isConfirmedDeleteEntry(String(row[3] || "")));
      if (deleteLogEntries.length === 0 && deleteEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${deleteEntriesToUse.length} entries`);
      }

      if (deleteEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: "No deletion entries found in AutoLog since flag was last cleared.",
        });
      } else {
        // Parse each deletion entry
        // Format A: "[Confirmed] Deleted Job: Row N, CLIENT | JOB (ID: CRM-XXXX)"
        // Format B: "Deleted Confirmed Job: Row N, CLIENT (ID: CRM-XXXX)" or "Row N, CLIENT | JOB (ID: CRM-XXXX)"
        // Format C: "[Pipeline] Deleted Job (Missing from CRM): Row N, CLIENT | JOB (ID: CRM-XXXX)" (or [Confirmed])
        const deletedJobs = [];
        const deletePattern = /(?:(\[(Confirmed|Pipeline)\]\s*Deleted Job(\s*\(Missing from CRM\))?:|Deleted Confirmed Job:)\s*Row\s*(\d+),\s*([^\n]+?)\s*\(ID:\s*([^)]+)\))/gi;

        for (const entry of deleteEntriesToUse) {
          const details = splitAutoLogLogicalLines_(String(entry[3] || "")).join("\n");
          const timestamp = String(entry[0] || "");
          let match;
          while ((match = deletePattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = match[0].replace(/\s+/g, " ").trim().toLowerCase();
              const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }
            const sourceTab = match[2] && match[2].toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
            const isMissingFromCrm = Boolean(match[3]);
            const rowNum = match[4].trim();
            const rawClientJob = match[5].trim();
            const hasPipe = hasPipe_(rawClientJob);
            const firstCand = hasPipe ? splitClientJobCandidates_(rawClientJob)[0] : null;
            const clientName = hasPipe ? (firstCand?.client || "") : rawClientJob;
            const jobName = hasPipe ? (firstCand?.job || "-") : "-";
            const projectCode = match[6].trim(); // e.g. "CRM-1576"
            // Deduplicate by sourceTab + project code
            if (!deletedJobs.find(j => j.projectCode === projectCode && j.sourceTab === sourceTab)) {
              deletedJobs.push({ rowNum, clientName, jobName, rawClientJob: hasPipe ? rawClientJob : "", projectCode, logTimestamp: timestamp, sourceTab, isMissingFromCrm });
            }
          }
        }

        if (deletedJobs.length === 0) {
          results.push({
            status: "info",
            message: "Deletion entries found in AutoLog but could not be parsed. Check the AutoLog tab manually.",
          });
        } else {
          console.log(`  ✓ Parsed ${deletedJobs.length} deleted job(s): ${JSON.stringify(deletedJobs.map(j => `${j.sourceTab}:${j.projectCode}`))}`);

          // Read Confirmed tab and Pipeline tab
          const [confirmedRows, pipelineRows] = await Promise.all([
            loadJobsTabRows_("Confirmed"),
            loadJobsTabRows_("Pipeline"),
          ]);

          for (const job of deletedJobs) {
            if (job.rawClientJob && hasMultiplePipes_(job.rawClientJob)) {
              const primaryRowsForDel = job.sourceTab === "Pipeline" ? pipelineRows : confirmedRows;
              const fallbackRowsForDel = job.sourceTab === "Pipeline" ? confirmedRows : pipelineRows;
              const resolvedDel = resolveClientJobFromRows_(job.rawClientJob, primaryRowsForDel, fallbackRowsForDel, {
                logSheetRow: parseInt(job.rowNum, 10) || null,
              });
              if (resolvedDel) {
                job.clientName = resolvedDel.client;
                job.jobName = resolvedDel.job || "-";
              }
            }
            const checks = [];
            const jobClientLower = job.clientName.toLowerCase();
            const projectCodeNorm = normalizeProjectCode_(job.projectCode);

            // Search Confirmed by project code (col C = index 2), fallback client+job (cols A+B)
            let confirmedRowIdx = -1;
            for (let ri = 1; ri < confirmedRows.length; ri++) {
              const r = confirmedRows[ri] || [];
              if (projectCodeNorm && normalizeProjectCode_(r[2]) === projectCodeNorm) { confirmedRowIdx = ri; break; }
            }
            if (confirmedRowIdx === -1) {
              for (let ri = 1; ri < confirmedRows.length; ri++) {
                const r = confirmedRows[ri] || [];
                const rc = String(r[0] || "").trim().toLowerCase();
                if (rc === jobClientLower && jobNamesMatch_(r[1], job.jobName)) { confirmedRowIdx = ri; break; }
              }
            }

            // Search Pipeline by project code (col C = index 2), fallback client+job
            let pipelineRowIdx = -1;
            for (let ri = 1; ri < pipelineRows.length; ri++) {
              const r = pipelineRows[ri] || [];
              if (projectCodeNorm && normalizeProjectCode_(r[2]) === projectCodeNorm) { pipelineRowIdx = ri; break; }
            }
            if (pipelineRowIdx === -1) {
              for (let ri = 1; ri < pipelineRows.length; ri++) {
                const r = pipelineRows[ri] || [];
                const rc = String(r[0] || "").trim().toLowerCase();
                if (rc === jobClientLower && jobNamesMatch_(r[1], job.jobName)) { pipelineRowIdx = ri; break; }
              }
            }

            if (job.sourceTab === "Pipeline") {
              if (pipelineRowIdx === -1) {
                checks.push({ ok: true, message: `✓ Not found in pipeline jobs - job successfully removed` });
              } else {
                checks.push({ ok: false, message: `✗ Job still exists in pipeline jobs - deletion may have failed` });
              }
              if (confirmedRowIdx === -1) {
                checks.push({ ok: true, message: `✓ Not present in confirmed jobs` });
              } else {
                checks.push({ ok: true, message: `Job exists in confirmed jobs (unaffected by pipeline auto-removal)` });
              }
            } else {
              if (confirmedRowIdx === -1) {
                checks.push({ ok: true, message: `✓ Not found in confirmed jobs - job successfully removed` });
              } else {
                checks.push({ ok: false, message: `✗ Job still exists in confirmed jobs - deletion may have failed` });
              }

              if (pipelineRowIdx === -1) {
                if (job.isMissingFromCrm) {
                  checks.push({ ok: true, message: `✓ Not present in pipeline jobs (deal removed from CRM)` });
                } else {
                  checks.push({ ok: false, message: `⚠ Job not found in pipeline jobs - notable, as deleted confirmed jobs are usually still in pipeline` });
                }
              } else {
                const pipeRow = pipelineRows[pipelineRowIdx];
                const likelihood = String(pipeRow[39] ?? "").trim();   // AN
                const copiedStatus = String(pipeRow[107] || "").trim(); // DD
                checks.push({
                  ok: true,
                  message: `Job found in pipeline jobs` +
                    ` - likelihood: ${likelihood || "(blank)"}` +
                    `, "Copied to conf?" = ${copiedStatus || "(blank)"}`,
                });
              }
            }

            results.push({
              status: checks.every(c => c.ok) ? "ok" : "issue",
              jobName: job.jobName,
              clientName: job.clientName,
              projectCode: job.projectCode,
              ...(job.sourceTab === "Pipeline"
                ? { pipelineRow: parseInt(job.rowNum, 10) }
                : { confirmedRow: parseInt(job.rowNum, 10) }),
              logTimestamp: job.logTimestamp,
              checks,
              message: `${job.clientName} | ${job.jobName} (${job.projectCode}) - deleted from ${job.sourceTab} row ${job.rowNum}`,
            });
          }
        }
      }

    } // end crmCopiedConfDelete

    const hasIssues = results.some(r => r.status === "issue");
    const hasAwaitingAction = !hasIssues && results.some(r => r.status === "awaiting_action");
    const overallOk = !hasIssues;
    console.log(`  ✅ Analysis complete: ${results.length} items, overall ${overallOk ? (hasAwaitingAction ? "AWAITING ACTION" : "OK") : "ISSUES FOUND"}`);
    const responsePayload = {
      success: true,
      analysisVersion: NO_ACTION_ANALYSIS_VERSION,
      flagType,
      results,
      overallOk,
      hasAwaitingAction,
    };

    if (targetLine && (acIdClean || sbCtx?.clientId) && clientName && !req.body.secret) {
      scheduleWaitUntil_(async () => {
        try {
          const memoryRows = await queryAlertMemoryTargeted(sheets, acIdClean, {
            clientName,
            alertType: flagType,
            status: "cached",
          });
          const matchRow = memoryRows.find(r =>
            r.clientName === clientName &&
            r.alertType === flagType &&
            r.status === "cached" &&
            String(r.alertSummary || "").trim() === String(targetLine).trim()
          );
          if (matchRow) {
            await updateAlertMemoryRow(sheets, acIdClean, matchRow.rowIndex, {
              ...matchRow,
              cachedOptionsJSON: JSON.stringify(responsePayload),
            });
          }
          if (!redisClient?.isOpen) await redisClient.connect();
          const precomputed = await readPrecomputedCache({ onlyClientNames: [clientName] });
          if (precomputed && Array.isArray(precomputed.noActionAlerts)) {
            let updatedCache = false;
            const nextNoActionAlerts = precomputed.noActionAlerts.map((na) => {
              if (na.clientName === clientName && na.flagType === flagType && String(na.flagDetail || "").trim() === String(targetLine).trim()) {
                updatedCache = true;
                return { ...na, analysisResult: responsePayload };
              }
              return na;
            });
            if (updatedCache) {
              const slug = normalizePrecomputedClientSlug(clientName);
              const rawShard = await redisClient.get(`${PRECOMPUTED_CLIENT_PREFIX}${slug}`).catch(() => null);
              if (rawShard) {
                let parsedShard = null;
                try { parsedShard = JSON.parse(rawShard); } catch { parsedShard = null; }
                if (parsedShard && typeof parsedShard === "object") {
                  const nextAnalysis = { ...(parsedShard.noActionAnalysisResults || {}) };
                  if (matchRow?.fingerprintHash) {
                    nextAnalysis[`${clientName}___${matchRow.fingerprintHash}`] = responsePayload;
                  }
                  await writePrecomputedClientShard(clientName, {
                    ...parsedShard,
                    noActionAlerts: nextNoActionAlerts.filter((na) => na.clientName === clientName),
                    noActionAnalysisResults: nextAnalysis,
                  });
                }
              } else {
                const rawLegacy = await redisClient.get(PRECOMPUTED_KEY).catch(() => null);
                const legacyObj = rawLegacy ? JSON.parse(rawLegacy) : null;
                if (legacyObj && Array.isArray(legacyObj.noActionAlerts)) {
                  legacyObj.noActionAlerts = legacyObj.noActionAlerts.map((na) =>
                    na.clientName === clientName && na.flagType === flagType && String(na.flagDetail || "").trim() === String(targetLine).trim()
                      ? { ...na, analysisResult: responsePayload }
                      : na
                  );
                  if (matchRow?.fingerprintHash && legacyObj.noActionAnalysisResults) {
                    legacyObj.noActionAnalysisResults[`${clientName}___${matchRow.fingerprintHash}`] = responsePayload;
                  }
                  await writePrecomputedCache(legacyObj);
                }
              }
            }
          }
        } catch (cacheUpdateErr) {
          console.warn(`  ⚠ Could not persist updated no-action analysis to cache: ${cacheUpdateErr.message}`);
        }
      }, 25);
    }

    if (sessionUser && !sessionUser.isAdmin) {
      /** @type {any} */
      const sanitizedPayload = structuredClone(responsePayload);
      if (typeof sanitizedPayload.summary === "string") {
        sanitizedPayload.summary = sanitizeSpreadsheetTerms(sanitizedPayload.summary);
      }
      if (Array.isArray(sanitizedPayload.results)) {
        sanitizedPayload.results = sanitizedPayload.results.map((r) => {
          if (!r || typeof r !== "object") return r;
          const next = { ...r };
          if (typeof next.summary === "string") next.summary = sanitizeSpreadsheetTerms(next.summary);
          if (typeof next.resolutionMsg === "string") next.resolutionMsg = sanitizeSpreadsheetTerms(next.resolutionMsg);
          if (typeof next.message === "string") next.message = sanitizeSpreadsheetTerms(next.message);
          if (typeof next.detail === "string") next.detail = sanitizeSpreadsheetTerms(next.detail);
          if (typeof next.tab === "string") {
            next.tab = next.tab === "Outgoings" ? "Expenses" : sanitizeSpreadsheetTerms(next.tab);
          }
          if (Array.isArray(next.checks)) {
            next.checks = next.checks.map((ch) =>
              ch && typeof ch.message === "string"
                ? { ...ch, message: sanitizeSpreadsheetTerms(ch.message) }
                : ch
            );
          }
          return next;
        });
      }
      return res.status(200).json(sanitizedPayload);
    }

    return res.status(200).json(responsePayload);

  } catch (err) {
    console.error(`❌ Error analyzing non-actionable flag:`, err);
    return res.status(500).json({ success: false, error: `Analysis failed: ${err.message}` });
  }
}

export async function handleCheckOutgoingsCell(req, res, sheets) {
  const { clientSheetId, categoryName, expenseMonth, expenseDate, amount } = req.body;
  if (!clientSheetId || !categoryName) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or categoryName" });
  }

  try {
    const rawUnwrapped = unwrapSheetId(clientSheetId);
    const sheetIdClean = extractSheetIdFromUrl(rawUnwrapped) || rawUnwrapped || clientSheetId;
    const directChk = await checkOutgoingsCellDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      categoryName,
      expenseMonth,
      expenseDate,
      amount,
    });
    if (directChk?.handled) {
      if (directChk.success === false) {
        return res.status(400).json({ success: false, error: directChk.error });
      }
      const { handled: _h, ...restChk } = directChk;
      return res.status(200).json(restChk);
    }

    const ym = parseYearMonth(expenseMonth || expenseDate);
    if (!ym) {
      return res.status(400).json({ success: false, error: `Could not parse expense month: "${expenseMonth || expenseDate}"` });
    }

    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Outgoings!A1:AX115",
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const rows = resp.data.values || [];
    if (rows.length === 0) return res.status(200).json({ success: false, error: "No expense categories found" });

    const headerRow = rows[0] || [];
    let targetColIndex = -1;
    for (let c = 0; c < headerRow.length; c++) {
      const headerVal = headerRow[c];
      if (headerVal === null || headerVal === undefined || headerVal === "") continue;
      let parsedYM = null;
      if (typeof headerVal === "number") {
        const d = new Date((headerVal - 25569) * 86400 * 1000);
        if (!isNaN(d.getTime())) {
          parsedYM = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
        }
      } else {
        parsedYM = parseYearMonth(headerVal);
      }
      if (parsedYM && parsedYM.year === ym.year && parsedYM.month === ym.month) {
        targetColIndex = c;
        break;
      }
    }

    if (targetColIndex === -1) {
      return res.status(200).json({ success: true, found: false, error: `Period not found for ${ym.year}-${String(ym.month).padStart(2, "0")}` });
    }

    const categoryLower = categoryName.toLowerCase().trim();
    let targetRowIndex = -1;
    for (let r = 12; r <= Math.min(109, rows.length - 1); r++) {
      const rowVendorName = String(rows[r][0] || "").toLowerCase().trim();
      if (rowVendorName === categoryLower) {
        targetRowIndex = r;
        break;
      }
    }

    if (targetRowIndex === -1) {
      return res.status(200).json({ success: true, found: false, isNewVendor: true });
    }

    const sheetRow = targetRowIndex + 1;
    const sheetCol = targetColIndex + 1;
    const colLetter = (() => {
      let col = sheetCol;
      let letter = "";
      while (col > 0) {
        const r = (col - 1) % 26;
        letter = String.fromCharCode(65 + r) + letter;
        col = Math.floor((col - 1) / 26);
      }
      return letter;
    })();

    const cellA1 = `Outgoings!${colLetter}${sheetRow}`;
    const cellResp = await sheets.spreadsheets.get({
      spreadsheetId: sheetIdClean,
      ranges: [cellA1],
      fields: "sheets(data(rowData(values(userEnteredValue,note))))",
    });

    const cellData = cellResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0];
    const existingValueRaw = cellData?.userEnteredValue?.numberValue
      ?? cellData?.userEnteredValue?.stringValue
      ?? 0;
    const existingNote = cellData?.note || "";
    const existingValue = parseFloat(existingValueRaw) || 0;

    const parseNoteParts = (note) => {
      if (!note) return { topNote: "", blocks: [] };
      const firstBlockIdx = note.indexOf("{App ID:");
      let topNote = "";
      let blockText = "";
      if (firstBlockIdx !== -1) {
        topNote = note.substring(0, firstBlockIdx).trim();
        blockText = note.substring(firstBlockIdx);
      } else if (note.includes("{") && note.includes("}")) {
        blockText = note;
      } else {
        topNote = note.trim();
      }

      const blocks = [];
      const blockRegex = /\{App ID:\s*([^}]+)\}\{Amt:\s*([^}]+)\}(?:\{Status:\s*([^}]*)\})?(?:\{Rec date:\s*([^}]*)\})?(?:\{Pay date:\s*([^}]*)\})?(?:\{Description:\s*([^}]*)\})?/g;
      let match;
      while ((match = blockRegex.exec(blockText)) !== null) {
        blocks.push({
          appId: match[1]?.trim() || "",
          amount: parseFloat(String(match[2] || "").replace(/[£$€,\s]/g, "")) || 0,
          status: match[3]?.trim() || "",
          recDate: match[4]?.trim() || "",
          payDate: match[5]?.trim() || "",
          description: match[6]?.trim() || "",
        });
      }
      return { topNote, blocks };
    };

    const { topNote, blocks } = parseNoteParts(existingNote);
    const placeholderBlocks = blocks.filter(b => isPlaceholderExpense(b.appId, b.description, b.status));
    const totalManual = placeholderBlocks.reduce((sum, b) => sum + (parseFloat(String(b.amount)) || 0), 0);
    const expenseAmt = parseFloat(amount) || 0;
    const canUseUp = totalManual > 0 && expenseAmt <= totalManual + 0.001;

    const monthDateObj = new Date(ym.year, ym.month - 1, 1);
    const monthLabel = monthDateObj.toLocaleString("en-GB", { month: "short", year: "2-digit" });

    return res.status(200).json({
      success: true,
      found: true,
      sheetRow,
      colLetter,
      monthLabel,
      existingValue,
      topNote,
      allBlocks: blocks,
      placeholderBlocks,
      totalManual,
      canUseUp
    });
  } catch (err) {
    console.error("❌ check_outgoings_cell error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
