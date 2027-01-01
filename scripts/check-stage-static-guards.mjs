/**
 * ============================================================================
 * PULSE STAGE-GATE LAYER 1: STATIC SQL SCHEMA, BUILDER & BOUNDARY GUARDS
 * ============================================================================
 * Strictly read-only (<3s). Exits 1 on any violation.
 * Parses `supabase/migrations/*.sql` directly to catch:
 *   1. Retired / nonexistent Supabase `.from("table")` references
 *   2. Nonexistent SQL columns in `.select`, filter/order methods, `onConflict`,
 *      and inline `.insert({...})` / `.update({...})` / `.upsert({...})` literals
 *   3. `PostgrestFilterBuilder.catch(...)` runtime crash anti-pattern
 *   4. Unpaginated high-volume `.select()` calls & `.select("*")` on wide JSONB tables
 *   5. Client-bundle imports of server-only services (`components/`, `hooks/`)
 *
 * Usage:
 *   node scripts/check-stage-static-guards.mjs
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import {
  parseSupabaseMigrationsSchema,
  RETIRED_TABLES,
  HIGH_VOLUME_TABLES,
  WIDE_JSONB_TABLES,
} from "./lib/supabaseSchemaParser.mjs";
import { scanAstCallAndReturnShapes } from "./lib/astCallSignatureGuards.mjs";
import { scanUncheckedSupabaseMutations } from "./lib/astSupabaseMutationGuards.mjs";
import {
  validateSqlFunctionTableReferences,
  scanAstSupabaseRpcAndExtendedChains,
  scanCoupledSelectAndPartialConflictGuards,
} from "./lib/sqlAndRpcStaticGuards.mjs";
import { buildDatabaseDtsContent } from "./generate-supabase-types.mjs";
import { runCheckJsTypeGuards } from "./lib/checkJsTypeGuards.mjs";
import { scanAstSweepPreventionGuards } from "./lib/astSweepPreventionGuards.mjs";
import { resolveCanonicalAppRoot, tryReadStaticGuardsStamp, updateStaticGuardsStamp } from "./lib/verificationCacheUtils.mjs";

const FILTER_ORDER_METHODS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "ilike",
  "is",
  "in",
  "contains",
  "containedBy",
  "overlaps",
  "order",
]);

const SERVER_ONLY_IMPORTS = [
  "supabaseClient",
  "workspaceMembershipService",
  "selfServeOnboardingService",
  "onboardingSandboxSimulatorService",
  "relationalFinancialViewHelper",
  "relationalReconService",
  "relationalReconLiveService",
  "relationalFinancialsService",
  "relationalInputsService",
  "relationalJobsService",
  "relationalDomainTables",
  "relationalJobFormulaSyncService",
  "tenantKeyInfoService",
  "leadSourceAnalysisService",
  "bookingAdjustmentsSchemaStatus",
  "bookingAdjustmentsService",
  "pureRelationalCalcEngine",
  "calcEngine/year0Calc",
  "relationalAccountingInvariantsService",
  "relationalJobReadService",
  "portalInvoicesService",
  "portalDirectCostsService",
  "relationalMasterPlTimeService",
  "relationalAdminInspectorService",
  "jobItemsDomainService",
  "domain/jobItemsDomainService",
  "relationalJobWriteEngine",
  "sheetBridgeProjector",
  "sheetBridgeWindowService",
  "metricSeriesService",
  "stage5SchemaStatus",
  "stage6SchemaStatus",
  "portalScenariosService",
  "sheetBridgeInboundCommitter",
  "sheetBridgeCalcsSynthesizer",
  "sheetBridgeTabReconstructor",
  "sheetBridgeFormattingSync",
  "sheetBridgeFormulaCompiler",
  "sheetBridge/",
  "sheetsClient",
  "redisClient",
  "automators/",
  "relationalAutomatorRepo",
  "pureOutgoingsAutomatorService",
  "pureInvoiceAutomatorService",
  "pureExpenseAutomatorService",
  "pureCrmAutomatorService",
  "crmOverridesService",
  "plQuarantineService",
  "apiErrorTelemetryService",
  "accountingBalanceSheetPullService",
  "accountingCrossCheckService",
  "bankReconciliationStatusService",
  "taxBillsService",
  "taxBillsSchemaStatus",
  "cashAdjustmentsSchemaStatus",
  "cashAdjustmentsCompiler",
  "cashAdjustmentsService",
  "cashflowSnapshotsSchemaStatus",
  "cashflowSnapshotsService",
  "cashflowInvariantsService",
  "contractorCategoriesSchemaStatus",
  "contractorCategoriesService",
  "outgoingFyVisibilitySchemaStatus",
  "outgoingFyVisibilityService",
  "outgoingsCashScheduleSchemaStatus",
  "yeJournalTreatmentsSchemaStatus",
  "yeJournalTreatmentsService",
  "pulseAlertsSchemaStatus",
  "relationalAlertsIdentityService",
  "relationalAlertsService",
  "alertsParityWatchdogService",
  "customerPaymentStatsService",
  "invoiceTimingSchemaStatus",
  "invoiceLineAllocationsSchemaStatus",
  "invoicePaymentDateService",
  "weeklyCashflowEngine",
  "pipelineSnapshotsSchemaStatus",
  "pipelineSnapshotsService",
  "commissionsSchemaStatus",
  "commissionsScheduleEngine",
  "commissionsService",
  "employeeBonusesSchemaStatus",
  "employeeBonusesService",
  "btbTasksService",
  "mailTransport",
  "mobileSchemaStatus",
  "mobileAuthService",
  "mobilePushService",
  "passwordAuthSchemaStatus",
  "passwordAuthService",
  "totpUtils",
  "contractorRelatedExpensesService",
  "proactiveOutgoingsAndPartPaidChecks",
  "proactiveAdvisoryAndActionChecks",
  "commissionsSharedHelpers",
  "commissionsCrudAndReconcileService",
  "commissionsPortalModelsService",
  "relationalRetainersShared",
  "relationalVariableRetainersService",
  "budgetPmaShared",
  "budgetPmaStructureAndSnapshotsService",
  "relationalWorkspaceOutgoingsService",
  "clientSheetBridgeSyncAndParityService",
  "proactiveEntitySecondaryChecks",
  "phase8BridgeRepackAndCutoverService",
  "triageAnalyzerExpenseAndCrmService",
  "nativeAccountingPlAndJournalsService",
  "triageFlagSweepRunnerService",
  "relationalJobsReadAndParityService",
  "pureRelationalRecalcRunner",
  "workspacesJobsCreationAndLifecycleService",
  "relationalInputsReconcileAndParityService",
  "relationalComparisonPersistenceService",
  "mgmtRepChartsAndSlidesService",
  "systemHealthNotifierAndStageAudits",
  "directCostsV2SchemaStatus",
  "directCostsV2JobReadWriteHelpers",
  "crmDirectCostsV2Helper",
  "matchingLearningSchemaStatus",
  "matchingLearningService",
  "matchingLearningFeedbackHooks",
  "pureInvoiceAutomatorHelpers",
  "pureExpenseMatchingHelpers",
];

const STAGE3_AUTOMATOR_FORBIDDEN_TOKENS = [
  "nativeGridWorkspace",
  "relationalAutomatorCore",
  "jobCalcsGridSynthesizer",
  "clientFormulaEngine",
  "masterFormulaEngine",
  "reconstructRelationalTabFromBundle",
  "reconstructRelationalReconTabFromBundle",
  "projectReconPeriodToGrid",
];

function resolveAppRoot() {
  return resolveCanonicalAppRoot(["supabase", "migrations"]);
}

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "tests") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function isInsideEnclosingPaginationCall(src, matchIndex) {
  const helperRe =
    /\b(?:fetchAll[A-Za-z0-9_]*Paged[A-Za-z0-9_]*|fetchAllPages_|fetchPagedList_|fetchPagedWatchdogRows_|fetchPagedByClient_|fetchPaginatedByClientId_|fetchAllRowsForClient_|fetchAllSupabaseRows_|fetchAllPagedRows|fetchPaginated[A-Za-z0-9_]*)\s*\(/gi;
  const searchStart = Math.max(0, matchIndex - 600);
  const prefix = src.slice(searchStart, matchIndex);
  helperRe.lastIndex = 0;
  let hm;
  while ((hm = helperRe.exec(prefix)) !== null) {
    const openParenIdx = searchStart + hm.index + hm[0].length - 1;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    for (let i = openParenIdx; i < matchIndex; i++) {
      const ch = src[i];
      if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
        i++;
        continue;
      }
      if (!inDouble && !inTemplate && ch === "'") inSingle = !inSingle;
      else if (!inSingle && !inTemplate && ch === '"') inDouble = !inDouble;
      else if (!inSingle && !inDouble && ch === "`") inTemplate = !inTemplate;
      else if (!inSingle && !inDouble && !inTemplate) {
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) break;
        }
      }
    }
    if (depth > 0) return true;
  }
  // Also allow explicit `for (let from = 0; ...)` pagination loops enclosing this line
  const loopPrefix = src.slice(Math.max(0, matchIndex - 500), matchIndex);
  const loopIdx = loopPrefix.search(/for\s*\(\s*let\s+from\s*=\s*0/i);
  if (loopIdx >= 0) {
    const braceStart = loopPrefix.indexOf("{", loopIdx);
    if (braceStart >= 0) {
      let depth = 0;
      for (let i = braceStart; i < loopPrefix.length; i++) {
        if (loopPrefix[i] === "{") depth++;
        else if (loopPrefix[i] === "}") depth--;
      }
      if (depth > 0) return true;
    }
  }
  return false;
}

function getLineNumber(src, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < src.length; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}

function skipWsAndComments(src, idx) {
  let i = idx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function readBalanced(src, openIdx, openCh, closeCh) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      i++;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        i += 2;
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
        i += 1;
        continue;
      }
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) {
          return { inner: src.slice(openIdx + 1, i), endIdx: i };
        }
      }
    }
  }
  return null;
}

function extractStringLiteral(raw) {
  const s = String(raw || "").trim();
  if (s.length < 2) return null;
  const q = s[0];
  if ((q === '"' || q === "'") && s[s.length - 1] === q) {
    return s.slice(1, -1);
  }
  if (q === "`" && s[s.length - 1] === "`" && !s.includes("${")) {
    return s.slice(1, -1);
  }
  return null;
}

function splitTopLevelJsArgs(str) {
  const args = [];
  let start = 0;
  let parenD = 0;
  let braceD = 0;
  let brackD = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      i++;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === "/" && str[i + 1] === "/") {
        while (i < str.length && str[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && str[i + 1] === "*") {
        i += 2;
        while (i < str.length && !(str[i] === "*" && str[i + 1] === "/")) i++;
        i += 1;
        continue;
      }
      if (ch === "(") parenD++;
      else if (ch === ")" && parenD > 0) parenD--;
      else if (ch === "{") braceD++;
      else if (ch === "}" && braceD > 0) braceD--;
      else if (ch === "[") brackD++;
      else if (ch === "]" && brackD > 0) brackD--;
      else if (ch === "," && parenD === 0 && braceD === 0 && brackD === 0) {
        args.push(str.slice(start, i));
        start = i + 1;
      }
    }
  }
  args.push(str.slice(start));
  return args;
}

function parseSelectColumnNames(selectStr) {
  const cols = [];
  const items = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < selectStr.length; i++) {
    const ch = selectStr[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      items.push(selectStr.slice(start, i));
      start = i + 1;
    }
  }
  items.push(selectStr.slice(start));

  for (const rawItem of items) {
    const item = rawItem.trim();
    if (!item || item === "*" || item.includes("(")) continue;
    // Strip alias ("alias:col")
    let colPart = item.includes(":") ? item.split(":").pop().trim() : item;
    // Strip cast ("::text"), JSON path ("->a", "->>b"), modifier ("!inner")
    colPart = colPart.split("::")[0].split("->")[0].split("!")[0].trim().replace(/^"+|"+$/g, "");
    if (!colPart || colPart === "*" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(colPart)) continue;
    cols.push(colPart.toLowerCase());
  }
  return cols;
}

function extractInlineObjectKeys(argRaw) {
  const s = String(argRaw || "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return [];
  const inner = s.slice(1, -1);
  const props = splitTopLevelJsArgs(inner);
  const keys = [];
  for (const p of props) {
    const prop = p.trim();
    if (!prop || prop.startsWith("...")) continue;
    // Match "key": val, 'key': val, key: val, or shorthand { key }
    const m = prop.match(/^(?:(["'])([a-zA-Z_][a-zA-Z0-9_]*)\1|([a-zA-Z_][a-zA-Z0-9_]*))\s*(?::|,|$)/);
    if (m) {
      const k = (m[2] || m[3] || "").toLowerCase();
      if (k) keys.push(k);
    }
  }
  return keys;
}

function scanSupabaseChains(src, relPath, { schema, enforcePaginationAndColumns }) {
  const violations = [];
  const fromRe = /\.from\s*\(\s*([^)]+)\)/g;
  let m;

  while ((m = fromRe.exec(src)) !== null) {
    const tableLiteral = extractStringLiteral(m[1]);
    if (!tableLiteral) continue;
    const tableName = tableLiteral.toLowerCase();
    const fromLine = getLineNumber(src, m.index);

    // Inspect whether inside comment line or Promise.resolve(...)
    const prefixStart = Math.max(0, src.lastIndexOf("\n", m.index) + 1);
    const linePrefix = src.slice(prefixStart, m.index).trim();
    if (linePrefix.startsWith("//") || linePrefix.startsWith("*")) continue;

    // Ignore storage/non-DB `.from(...)` calls such as `.storage.from("bucket")` or `.inMemory.from(...)`
    const immediatePre = src.slice(Math.max(0, m.index - 24), m.index);
    if (/storage\s*$/i.test(immediatePre)) continue;

    if (RETIRED_TABLES.has(tableName)) {
      const lineStr = src.slice(prefixStart, src.indexOf("\n", m.index) === -1 ? src.length : src.indexOf("\n", m.index));
      if (!lineStr.includes("retired-table-ok:")) {
        violations.push({
          rule: "RETIRED_TABLE",
          file: relPath,
          line: fromLine,
          message: `.from("${tableLiteral}") references retired table "${tableLiteral}".`,
        });
      }
      continue;
    }

    const tableCols = schema.tables.get(tableName);
    if (!tableCols && !schema.views.has(tableName)) {
      violations.push({
        rule: "UNKNOWN_TABLE",
        file: relPath,
        line: fromLine,
        message: `.from("${tableLiteral}") references unknown table not found in supabase/migrations/*.sql.`,
      });
      continue;
    }

    // Walk contiguous fluent method chain starting after `.from(...)`
    let cursor = m.index + m[0].length;
    const chainSteps = [];
    while (cursor < src.length) {
      const next = skipWsAndComments(src, cursor);
      if (src[next] !== ".") break;
      const methMatch = src.slice(next + 1).match(/^([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/);
      if (!methMatch) break;
      const methName = methMatch[1];
      const parenStart = next + 1 + methMatch[0].length - 1;
      const balanced = readBalanced(src, parenStart, "(", ")");
      if (!balanced) break;
      chainSteps.push({
        name: methName,
        rawArgs: balanced.inner,
        line: getLineNumber(src, next),
        startIdx: next,
        endIdx: balanced.endIdx,
      });
      cursor = balanced.endIdx + 1;
    }

    // Check 3: PostgrestFilterBuilder.catch( without Promise.resolve(...) or prior .then(...) wrapper
    const catchIdx = chainSteps.findIndex((s) => s.name === "catch");
    const thenIdx = chainSteps.findIndex((s) => s.name === "then");
    const preFromWindow = src.slice(Math.max(0, m.index - 80), m.index);
    if (
      catchIdx !== -1 &&
      (thenIdx === -1 || catchIdx < thenIdx) &&
      !/Promise\.resolve\s*\(\s*$/.test(preFromWindow.trimEnd())
    ) {
      violations.push({
        rule: "POSTGREST_CATCH",
        file: relPath,
        line: chainSteps[catchIdx].line,
        message: `Chained .catch() directly on PostgrestFilterBuilder (.from("${tableLiteral}")); wrap in Promise.resolve(...) or try/catch.`,
      });
    }

    if (!enforcePaginationAndColumns || !tableCols) continue;

    // Check 2: Validate columns across chain steps
    let hasSelectStar = false;
    let isSelectOp = false;
    let isWriteOp = false;
    let isBounded = false;
    let hasRangeCall = false;
    let selectLine = fromLine;

    for (const step of chainSteps) {
      if (step.name === "insert" || step.name === "update" || step.name === "upsert" || step.name === "delete") {
        isWriteOp = true;
      }
      if (step.name === "limit") {
        const args = splitTopLevelJsArgs(step.rawArgs);
        const rawLim = String(args[0] || "").trim().replace(/_/g, "");
        const isNumLit = /^-?\d+(?:\.\d+)?$/.test(rawLim);
        const litVal = isNumLit ? Number(rawLim) : NaN;
        const isMathMinBounded = /^Math\.min\s*\([\s\S]*,\s*(\d+)\s*\)$/.exec(rawLim);
        if (Number.isFinite(litVal) && litVal > 1000) {
          violations.push({
            rule: "POSTGREST_TRUNCATION_LIMIT",
            file: relPath,
            line: step.line,
            message: `.from("${tableLiteral}").limit(${litVal}) exceeds PostgREST max_rows=1000; use fetchAllPagedRows().`,
          });
        } else if (isNumLit && litVal <= 1000) {
          isBounded = true;
        } else if (isMathMinBounded && Number(isMathMinBounded[1]) <= 1000) {
          isBounded = true;
        }
      }
      if (step.name === "single" || step.name === "maybeSingle") {
        isBounded = true;
      }
      if (step.name === "range") {
        const args = splitTopLevelJsArgs(step.rawArgs);
        const rawA = String(args[0] || "").trim().replace(/_/g, "");
        const rawB = String(args[1] || "").trim().replace(/_/g, "");
        const isALit = /^-?\d+$/.test(rawA);
        const isBLit = /^-?\d+$/.test(rawB);
        const a = isALit ? Number(rawA) : NaN;
        const b = isBLit ? Number(rawB) : NaN;
        if (Number.isFinite(a) && Number.isFinite(b) && b - a + 1 > 1000) {
          violations.push({
            rule: "POSTGREST_TRUNCATION_RANGE",
            file: relPath,
            line: step.line,
            message: `.from("${tableLiteral}").range(${a}, ${b}) spans ${b - a + 1} rows (> PostgREST max_rows=1000); paginate in <=1000 chunks.`,
          });
        }
        const relSpanMatch = rawA && new RegExp(`^${rawA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\+\\s*(\\d+)$`).exec(rawB);
        const inPaginatedContext =
          (Number.isFinite(a) && Number.isFinite(b) && b - a + 1 <= 1000) ||
          (relSpanMatch && Number(relSpanMatch[1]) + 1 <= 1000) ||
          /\b(?:from|offset|start|pageStart)\b/i.test(rawA) ||
          /\b(?:fetchAllPaged|fetchPaged|fetchAllPaginated|fetchPaginated)\b/.test(src.slice(Math.max(0, m.index - 600), m.index));
        if (inPaginatedContext) {
          hasRangeCall = true;
          isBounded = true;
        }
      }
      if (step.name === "eq" || step.name === "in") {
        const args = splitTopLevelJsArgs(step.rawArgs);
        const colLit = extractStringLiteral(args[0])?.toLowerCase() || "";
        const isInOnChildFk =
          step.name === "in" &&
          (colLit === "job_id" || colLit === "parent_entity_id" || colLit === "retainer_series_id") &&
          HIGH_VOLUME_TABLES.has(tableName);
        if (
          !isInOnChildFk &&
          (colLit === "id" ||
            colLit === "job_id" ||
            colLit === "parent_entity_id" ||
            colLit === "entity_id" ||
            colLit === "external_id" ||
            colLit === "external_app_id" ||
            colLit === "invoice_number" ||
            colLit === "alert_fingerprint" ||
            colLit === "fingerprint_hash" ||
            colLit === "sheet_row_index" ||
            colLit === "sheet_row_num" ||
            colLit === "retainer_series_id")
        ) {
          isBounded = true;
        }
      }

      if (step.name === "select") {
        isSelectOp = true;
        selectLine = step.line;
        const args = splitTopLevelJsArgs(step.rawArgs);
        const selLit = extractStringLiteral(args[0]);
        if (selLit !== null) {
          if (selLit.trim() === "*") hasSelectStar = true;
          for (const col of parseSelectColumnNames(selLit)) {
            if (!tableCols.has(col)) {
              violations.push({
                rule: "UNKNOWN_COLUMN",
                file: relPath,
                line: step.line,
                message: `.from("${tableLiteral}").select() references unknown column "${col}".`,
              });
            }
          }
        }
        if (args[1] && /head\s*:\s*true/i.test(args[1])) {
          isBounded = true;
        }
      } else if (FILTER_ORDER_METHODS.has(step.name)) {
        const args = splitTopLevelJsArgs(step.rawArgs);
        const colLit = extractStringLiteral(args[0]);
        if (colLit) {
          const baseCol = colLit.split("->")[0].trim().toLowerCase();
          if (baseCol && /^[a-z_][a-z0-9_]*$/.test(baseCol) && !tableCols.has(baseCol)) {
            violations.push({
              rule: "UNKNOWN_COLUMN",
              file: relPath,
              line: step.line,
              message: `.from("${tableLiteral}").${step.name}() references unknown column "${baseCol}".`,
            });
          }
        }
      } else if (step.name === "upsert" || step.name === "insert" || step.name === "update") {
        const args = splitTopLevelJsArgs(step.rawArgs);
        const directKeys = extractInlineObjectKeys(args[0]);
        let resolvedKeys = directKeys;
        if (resolvedKeys.length === 0) {
          const argTrim = String(args[0] || "").trim();
          if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(argTrim)) {
            const lookbackStart = Math.max(0, step.startIdx - 4000);
            const prefixWindow = src.slice(lookbackStart, step.startIdx);
            const fnAssignRe = new RegExp(`(?:const|let|var)\\s+${argTrim}\\s*=\\s*(?:await\\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*)\\s*\\(`, "g");
            let lastFnMatch = null;
            let fm;
            while ((fm = fnAssignRe.exec(prefixWindow)) !== null) lastFnMatch = fm;
            if (lastFnMatch) {
              const helperName = lastFnMatch[1];
              const helperDefRe = new RegExp(`(?:async\\s+)?function\\s+${helperName}\\s*\\(`);
              const hd = helperDefRe.exec(src);
              if (hd) {
                const bodyOpenIdx = src.indexOf("{", hd.index + hd[0].length);
                if (bodyOpenIdx !== -1) {
                  let bDepth = 0;
                  let bodyEndIdx = bodyOpenIdx;
                  for (let p = bodyOpenIdx; p < Math.min(src.length, bodyOpenIdx + 8000); p++) {
                    if (src[p] === "{") bDepth++;
                    else if (src[p] === "}") {
                      bDepth--;
                      if (bDepth === 0) {
                        bodyEndIdx = p + 1;
                        break;
                      }
                    }
                  }
                  const helperBody = src.slice(bodyOpenIdx, bodyEndIdx);
                  const retVarM = helperBody.match(/return\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*;/);
                  if (retVarM) {
                    const rv = retVarM[1];
                    const objRe = new RegExp(`(?:const|let|var)\\s+${rv}\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;`);
                    const om = helperBody.match(objRe);
                    if (om) {
                      resolvedKeys = [...extractInlineObjectKeys(om[1])];
                      const assignPropRe = new RegExp(`\\b${rv}\\.([a-z_][a-z0-9_]*)\\s*=`, "g");
                      let pm;
                      while ((pm = assignPropRe.exec(helperBody)) !== null) {
                        if (!resolvedKeys.includes(pm[1].toLowerCase())) resolvedKeys.push(pm[1].toLowerCase());
                      }
                    }
                  } else {
                    const retObjM = helperBody.match(/return\s+(\{[\s\S]*?\})\s*;/);
                    if (retObjM) {
                      resolvedKeys = extractInlineObjectKeys(retObjM[1]);
                    }
                  }
                }
              }
            }
          }
        }
        for (const k of resolvedKeys) {
          if (!tableCols.has(k)) {
            violations.push({
              rule: "UNKNOWN_COLUMN",
              file: relPath,
              line: step.line,
              message: `.from("${tableLiteral}").${step.name}() writes unknown column "${k}".`,
            });
          }
        }
        if (step.name === "upsert" && args[1]) {
          const onConflictM = args[1].match(/onConflict\s*:\s*(["'`])([^"'`]+)\1/);
          if (onConflictM) {
            for (const c of onConflictM[2].split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)) {
              if (!tableCols.has(c)) {
                violations.push({
                  rule: "UNKNOWN_COLUMN",
                  file: relPath,
                  line: step.line,
                  message: `.from("${tableLiteral}").upsert({ onConflict }) references unknown column "${c}".`,
                });
              }
            }
          }
        }
      }
    }

    // Check 4: Unpaginated high-volume .select() and wide JSONB .select("*")
    let prevLinePos = m.index;
    for (let k = 0; k < 7 && prevLinePos > 0; k++) {
      prevLinePos = src.lastIndexOf("\n", prevLinePos - 1);
      if (prevLinePos < 0) {
        prevLinePos = 0;
        break;
      }
    }
    const prevLineStart = prevLinePos > 0 ? prevLinePos + 1 : 0;
    const stmtEndNl = src.indexOf("\n", cursor);
    const commentWindow = src.slice(prevLineStart, stmtEndNl === -1 ? src.length : stmtEndNl);
    const hasInlineOk =
      /bounded-select-ok:/i.test(commentWindow) || isInsideEnclosingPaginationCall(src, m.index);

    if (isSelectOp && !isWriteOp && HIGH_VOLUME_TABLES.has(tableName) && !isBounded && !hasRangeCall && !hasInlineOk) {
      violations.push({
        rule: "UNPAGINATED_HIGH_VOLUME",
        file: relPath,
        line: selectLine,
        message: `Unpaginated .select() on high-volume table "${tableLiteral}" (missing .range(), .limit(), .single()/.maybeSingle(), or pagination helper).`,
      });
    }

    if (hasSelectStar && WIDE_JSONB_TABLES.has(tableName) && !/wide-select-ok:/i.test(commentWindow)) {
      violations.push({
        rule: "WIDE_JSONB_SELECT_STAR",
        file: relPath,
        line: selectLine,
        message: `.select("*") on wide JSONB table "${tableLiteral}" without explicit column projection or "// wide-select-ok:" justification.`,
      });
    }
  }

  // Check 5: Indirect pagination helper calls (`fetchAllPaginated(sb, "table", "cols")`, `fetchPaged(sb, "table", "cols")`, etc.)
  const helperRe = /\b(?:fetchAllPaginated|fetchPaginated|fetchPaged|fetchPaged_|fetchPaginatedRows_|fetchPaginatedInputTable_|fetchPaginatedTableForClient_|fetchSingleByClientId|fetchPaginatedByClientId)\s*\(\s*[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*(["'`])([a-z0-9_]+)\1\s*,\s*(["'`])([^"'`]+)\3/gi;
  let hm;
  while ((hm = helperRe.exec(src)) !== null) {
    const tableLiteral = hm[2];
    const tableName = tableLiteral.toLowerCase();
    const colsRaw = hm[4];
    const helperLine = getLineNumber(src, hm.index);
    if (RETIRED_TABLES.has(tableName)) {
      violations.push({
        rule: "RETIRED_TABLE",
        file: relPath,
        line: helperLine,
        message: `Access to retired Phase-4 table "${tableLiteral}" via pagination helper is forbidden.`,
      });
      continue;
    }
    const tableCols = schema.tables.get(tableName);
    if (!tableCols) {
      if (!schema.views.has(tableName)) {
        violations.push({
          rule: "UNKNOWN_TABLE",
          file: relPath,
          line: helperLine,
          message: `Pagination helper references unknown table/view "${tableLiteral}".`,
        });
      }
      continue;
    }
    for (const col of parseSelectColumnNames(colsRaw)) {
      if (!tableCols.has(col)) {
        violations.push({
          rule: "UNKNOWN_COLUMN",
          file: relPath,
          line: helperLine,
          message: `Pagination helper on "${tableLiteral}" selects unknown column "${col}".`,
        });
      }
    }
  }

  return violations;
}

function scanClientBundleBoundaries(src, relPath) {
  const violations = [];
  const importRe = /(?:import\s+[\s\S]*?\s+from\s+|require\s*\(\s*|import\s*\(\s*)(["'`])([^"'`]+)\1/g;
  let m;
  while ((m = importRe.exec(src)) !== null) {
    const spec = m[2];
    const hit = SERVER_ONLY_IMPORTS.find((s) => spec.includes(s));
    if (hit) {
      violations.push({
        rule: "SERVER_ONLY_IMPORT",
        file: relPath,
        line: getLineNumber(src, m.index),
        message: `Client-side file imports server-only module "${spec}" (matched "${hit}").`,
      });
    }
  }
  return violations;
}

function walkFilesCached(dir, exts, dirCache) {
  if (!dirCache) return walkFiles(dir, exts);
  const key = `${dir}::${exts.join(",")}`;
  if (!dirCache.has(key)) dirCache.set(key, walkFiles(dir, exts));
  return dirCache.get(key);
}

function getCachedFile(absPath, fileCache) {
  if (!fileCache) {
    return { src: fs.readFileSync(absPath, "utf8"), codeOnly: null };
  }
  let entry = fileCache.get(absPath);
  if (!entry) {
    entry = { src: fs.readFileSync(absPath, "utf8"), codeOnly: null };
    fileCache.set(absPath, entry);
  }
  return entry;
}

function getCachedCodeOnly(absPath, fileCache) {
  const entry = getCachedFile(absPath, fileCache);
  if (entry.codeOnly === null) {
    entry.codeOnly = stripJsCommentsPreserveLines(entry.src);
  }
  return entry;
}

function validateFreshnessRegistry(appRoot, schema, fileCache = null) {
  const violations = [];
  const regPath = path.join(appRoot, "services", "relationalDomainTables.js");
  if (!fs.existsSync(regPath)) {
    violations.push({
      rule: "FRESHNESS_REGISTRY_MISSING",
      file: "services/relationalDomainTables.js",
      line: 1,
      message: "Missing canonical freshness registry services/relationalDomainTables.js.",
    });
    return violations;
  }

  const regSrc = getCachedFile(regPath, fileCache).src;
  const quotedTableRe = /["']([a-z][a-z0-9_]+)["']/g;
  const seenTables = new Map();
  let tm;
  while ((tm = quotedTableRe.exec(regSrc)) !== null) {
    const tbl = tm[1].toLowerCase();
    // Skip domain keys and non-table literals
    if (
      ["inv", "dir", "crm", "pl", "time", "bridge", "jobs", "invoices", "expenses", "updated_at", "client_id", "undefined", "object", "boolean", "string", "relation", "does not exist", "42p01", "services/relationalDomainTables.js"].includes(tbl) ||
      !tbl.includes("_")
    ) {
      continue;
    }
    if (!seenTables.has(tbl)) seenTables.set(tbl, getLineNumber(regSrc, tm.index));
  }

  for (const [tbl, line] of seenTables.entries()) {
    const cols = schema.tables.get(tbl);
    if (!cols) {
      violations.push({
        rule: "FRESHNESS_UNKNOWN_TABLE",
        file: "services/relationalDomainTables.js",
        line,
        message: `Freshness registry references nonexistent SQL table "${tbl}".`,
      });
      continue;
    }
    if (!cols.has("client_id")) {
      violations.push({
        rule: "FRESHNESS_MISSING_CLIENT_ID",
        file: "services/relationalDomainTables.js",
        line,
        message: `Freshness registry table "${tbl}" has no client_id column.`,
      });
    }
    if (!cols.has("updated_at")) {
      violations.push({
        rule: "FRESHNESS_MISSING_UPDATED_AT",
        file: "services/relationalDomainTables.js",
        line,
        message: `Freshness registry table "${tbl}" has no updated_at column.`,
      });
    }
  }

  const requiredConsumers = [
    "services/nativeMasterComparisonService.js",
    "services/masterSyncEngine.js",
    "services/clientSheetBridgeService.js",
  ];
  for (const rel of requiredConsumers) {
    const abs = path.join(appRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const cSrc = getCachedFile(abs, fileCache).src;
    if (!/from\s+["']\.\/relationalDomainTables\.js["']/.test(cSrc)) {
      violations.push({
        rule: "FRESHNESS_UNWIRED_CONSUMER",
        file: rel,
        line: 1,
        message: `${rel} must import its freshness/bridge table lists from ./relationalDomainTables.js.`,
      });
    }
  }

  return violations;
}

function stripJsCommentsPreserveLines(src) {
  return String(src || "")
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function extractBalancedBlockFrom(src, openIndex, openChar = "{", closeChar = "}") {
  let depth = 0;
  for (let i = openIndex; i < src.length; i++) {
    const ch = src[i];
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return src.slice(openIndex, i + 1);
    }
  }
  return "";
}

/**
 * Verifies every column property read from `loadConnectorContextState().cfgRow`
 * across `services/` is explicitly included in `loadConnectorContextState()`'s
 * `.select(...)` column list in `services/nativeConnectorUtils.js`.
 */
export function scanConnectorContextCfgRowViolations({ utilsSource = "", consumerFiles = [] } = {}) {
  const violations = [];
  const strippedUtils = stripJsCommentsPreserveLines(utilsSource);
  const fnMatch = /export\s+async\s+function\s+loadConnectorContextState\s*\(/.exec(strippedUtils);
  if (!fnMatch) {
    violations.push({
      rule: "CONNECTOR_CFGROW_UNSELECTED_COLUMN",
      file: "services/nativeConnectorUtils.js",
      line: 1,
      message: "Unable to locate loadConnectorContextState() in services/nativeConnectorUtils.js.",
    });
    return violations;
  }

  const braceIdx = strippedUtils.indexOf("{", fnMatch.index);
  const fnBody = braceIdx !== -1 ? extractBalancedBlockFrom(strippedUtils, braceIdx) : "";
  const selectedCols = new Set();

  for (const arrayName of ["optionalCols", "selectCols"]) {
    const arrRe = new RegExp(`(?:const|let|var)\\s+${arrayName}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m");
    const am = arrRe.exec(fnBody);
    if (am) {
      const strRe = /["']([a-z0-9_]+)["']/gi;
      let sm;
      while ((sm = strRe.exec(am[1])) !== null) {
        selectedCols.add(sm[1]);
      }
    }
  }

  if (selectedCols.size === 0) {
    violations.push({
      rule: "CONNECTOR_CFGROW_UNSELECTED_COLUMN",
      file: "services/nativeConnectorUtils.js",
      line: getLineNumber(utilsSource, fnMatch.index),
      message: "Unable to parse selected columns inside loadConnectorContextState().",
    });
    return violations;
  }

  // Validate accesses inside loadConnectorContextState() itself
  const fnCfgRe = /\bcfgRow\??\.([a-zA-Z_$][a-zA-Z0-9_$]*)/g;
  let um;
  while ((um = fnCfgRe.exec(fnBody)) !== null) {
    const col = um[1];
    if (!selectedCols.has(col)) {
      violations.push({
        rule: "CONNECTOR_CFGROW_UNSELECTED_COLUMN",
        file: "services/nativeConnectorUtils.js",
        line: getLineNumber(utilsSource, (braceIdx !== -1 ? braceIdx : 0) + um.index),
        message: `Property "cfgRow.${col}" is read inside loadConnectorContextState(), but "${col}" is missing from selectCols.`,
      });
    }
  }

  // Validate all service files consuming loadConnectorContextState()
  for (const fileObj of consumerFiles) {
    const relPath = String(fileObj?.relPath || "").replace(/\\/g, "/");
    const rawSrc = String(fileObj?.source || "");
    const codeOnly = stripJsCommentsPreserveLines(rawSrc);
    if (!/\bloadConnectorContextState\b/.test(codeOnly)) continue;

    const wholeStateVars = new Set(["state"]);
    const directCfgVars = new Set();

    // Whole-object assignment: const state = await loadConnectorContextState(...)
    const wholeRe = /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:await\s+)?loadConnectorContextState\s*\(/g;
    let wm;
    while ((wm = wholeRe.exec(codeOnly)) !== null) {
      wholeStateVars.add(wm[1]);
    }

    // Destructured assignment: const { keyInfoGrid, cfgRow } = await loadConnectorContextState(...)
    const destrRe = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+)?loadConnectorContextState\s*\(/g;
    let dm;
    while ((dm = destrRe.exec(codeOnly)) !== null) {
      const inner = dm[1];
      const aliasRe = /\bcfgRow\b(?:\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*))?/;
      const am = aliasRe.exec(inner);
      if (am) directCfgVars.add(am[1] || "cfgRow");
    }

    const seenAt = new Set();
    const recordIfMissing = (col, idx) => {
      if (!col || selectedCols.has(col)) return;
      const key = `${idx}:${col}`;
      if (seenAt.has(key)) return;
      seenAt.add(key);
      violations.push({
        rule: "CONNECTOR_CFGROW_UNSELECTED_COLUMN",
        file: relPath,
        line: getLineNumber(rawSrc, idx),
        message: `Property "cfgRow.${col}" is read from loadConnectorContextState(), but "${col}" is missing from loadConnectorContextState() selectCols.`,
      });
    };

    for (const sVar of wholeStateVars) {
      const accessRe = new RegExp(`\\b${sVar}\\.cfgRow\\??\\.([A-Za-z0-9_]+)`, "g");
      let m;
      while ((m = accessRe.exec(codeOnly)) !== null) {
        recordIfMissing(m[1], m.index);
      }
    }

    for (const cVar of directCfgVars) {
      const accessRe = new RegExp(`\\b${cVar}\\??\\.([A-Za-z0-9_]+)`, "g");
      let m;
      while ((m = accessRe.exec(codeOnly)) !== null) {
        recordIfMissing(m[1], m.index);
      }
    }
  }

  return violations;
}

export function validateConnectorContextCfgRowColumns(appRoot, { fileCache = null, dirCache = null } = {}) {
  const utilsRel = path.join("services", "nativeConnectorUtils.js");
  const utilsAbs = path.join(appRoot, utilsRel);
  if (!fs.existsSync(utilsAbs)) {
    return [
      {
        rule: "CONNECTOR_CFGROW_UNSELECTED_COLUMN",
        file: "services/nativeConnectorUtils.js",
        line: 1,
        message: "Missing services/nativeConnectorUtils.js.",
      },
    ];
  }
  const utilsSource = getCachedFile(utilsAbs, fileCache).src;
  const serviceFiles = walkFilesCached(path.join(appRoot, "services"), [".js"], dirCache);
  const consumerFiles = [];
  for (const absPath of serviceFiles) {
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    if (relPath === "services/nativeConnectorUtils.js") continue;
    consumerFiles.push({
      relPath,
      source: getCachedFile(absPath, fileCache).src,
    });
  }
  return scanConnectorContextCfgRowViolations({ utilsSource, consumerFiles });
}

function scanStage3AutomatorBoundaries(appRoot, { fileCache = null, dirCache = null } = {}) {
  const violations = [];
  const automatorDir = path.join(appRoot, "services", "automators");
  const files = walkFilesCached(automatorDir, [".js", ".mjs"], dirCache);
  for (const absPath of files) {
    const { src, codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    for (const token of STAGE3_AUTOMATOR_FORBIDDEN_TOKENS) {
      const idx = codeOnly.indexOf(token);
      if (idx !== -1) {
        violations.push({
          rule: "STAGE3_AUTOMATOR_FORBIDDEN_IMPORT",
          file: relPath,
          line: getLineNumber(src, idx),
          message: `Stage 3 pure automator module "${relPath}" must not reference or import "${token}".`,
        });
      }
    }
  }
  return violations;
}

const STAGE6_FORBIDDEN_SERVICE_TOKENS = [
  "getOrLoadVirtualTabGrid_",
  "saveVirtualTabGrid_",
  "_gridMemoryCache",
  "jobCalcsGridSynthesizer",
];

function scanStage6VirtualGridBoundaries(appRoot, { fileCache = null, dirCache = null } = {}) {
  const violations = [];
  const files = walkFilesCached(path.join(appRoot, "services"), [".js", ".mjs"], dirCache);
  for (const absPath of files) {
    const { src, codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    for (const token of STAGE6_FORBIDDEN_SERVICE_TOKENS) {
      const idx = codeOnly.indexOf(token);
      if (idx !== -1) {
        violations.push({
          rule: "STAGE6_RETIRED_VIRTUAL_GRID",
          file: relPath,
          line: getLineNumber(src, idx),
          message: `Retired Stage 6 virtual-grid symbol "${token}" must not appear in "${relPath}".`,
        });
      }
    }
  }
  return violations;
}

const STAGE7B_FORBIDDEN_PORTAL_TOKENS = [
  "clientSheetId",
  "masterSheetId",
  "reconSheetId",
  "automationCommanderSheetId",
  "getContractorColLetter",
  "colIdxToLetter",
  "colLetter",
  "colIndex",
  "sheetRow",
  "rowIndex",
  "Outgoings!",
  "Salaries!",
  "NBtoFind!",
];

export function scanStage7bPortalBoundaries(appRoot, { fileCache = null, dirCache = null } = {}) {
  const violations = [];
  const portalFiles = [
    path.join(appRoot, "pages", "portal", "index.jsx"),
    path.join(appRoot, "pages", "pulse", "index.jsx"),
    ...walkFilesCached(path.join(appRoot, "components", "portal"), [".js", ".jsx"], dirCache),
    path.join(appRoot, "contexts", "PulseNotesContext.jsx"),
    path.join(appRoot, "contexts", "PulseCompareContext.jsx"),
    path.join(appRoot, "contexts", "PortalHelpContext.jsx"),
    path.join(appRoot, "contexts", "PortalJobModalContext.jsx"),
  ].filter((absPath) => fs.existsSync(absPath));

  for (const absPath of portalFiles) {
    const { src, codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    for (const token of STAGE7B_FORBIDDEN_PORTAL_TOKENS) {
      const idx = codeOnly.indexOf(token);
      if (idx !== -1) {
        violations.push({
          rule: "STAGE7B_PORTAL_SHEET_COORDINATE_OR_ID",
          file: relPath,
          line: getLineNumber(src, idx),
          message: `Stage 7B pure Portal file "${relPath}" must not reference "${token}".`,
        });
      }
    }
  }
  return violations;
}

export const STAGE7C_ADMIN_SHEET_BRIDGE_ALLOWLIST = new Set([
  "components/AdminSheetWindowCard.jsx",
  "components/AdminWorkbookInspectorModal.jsx",
  "components/AdminRelationalInspectorModal.jsx",
  "components/AdminSettingNoteTooltip.jsx",
  "components/AllStagesParitySuite.jsx",
  "components/ClientRegistryCard.jsx",
  "components/ClientSheetModal.jsx",
  "components/DbView.jsx",
  "components/DbViewCoreSections.jsx",
  "components/EditableSheetEditor.jsx",
  "components/FormattedVirtualSheetModal.jsx",
  "components/MasterComparisonSheetModal.jsx",
  "components/OnboardClientModal.jsx",
  "components/OnboardingChecklistView.jsx",
  "components/ReconSheetModal.jsx",
  "components/SupabaseBackupManagerPanel.jsx",
  "components/TimeCompSheetModal.jsx",
]);

const STAGE7C_FORBIDDEN_ID_RE = /\b(clientSheetId|masterSheetId|reconSheetId|automationCommanderSheetId|cleanSheetId)\b/;
const STAGE7C_FORBIDDEN_TOKEN_RE = /["'`]ws_/;

export function scanStage7cPmaBoundaries(appRoot, { fileCache = null, dirCache = null } = {}) {
  const violations = [];
  const targetFiles = [
    path.join(appRoot, "pages", "triage.jsx"),
    path.join(appRoot, "pages", "alerts.jsx"),
    path.join(appRoot, "contexts", "TaskContext.js"),
    ...walkFilesCached(path.join(appRoot, "pages", "PMA"), [".js", ".jsx"], dirCache),
    ...walkFilesCached(path.join(appRoot, "hooks"), [".js", ".jsx"], dirCache),
    ...walkFilesCached(path.join(appRoot, "components"), [".js", ".jsx"], dirCache).filter((absPath) => {
      const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
      if (relPath.startsWith("components/portal/")) return false;
      return !STAGE7C_ADMIN_SHEET_BRIDGE_ALLOWLIST.has(relPath);
    }),
  ].filter((absPath) => fs.existsSync(absPath));

  for (const absPath of targetFiles) {
    const { codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    const lines = codeOnly.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (relPath === "components/IntegrationsView.jsx") {
        line = line.replaceAll('urlParams.delete("masterSheetId")', "");
      }
      const idMatch = line.match(STAGE7C_FORBIDDEN_ID_RE);
      if (idMatch) {
        violations.push({
          rule: "STAGE7C_PMA_SHEET_ID_OR_TOKEN",
          file: relPath,
          line: i + 1,
          message: `Stage 7C PMA UUID file "${relPath}" must not reference "${idMatch[1]}".`,
        });
      }
      if (STAGE7C_FORBIDDEN_TOKEN_RE.test(line)) {
        violations.push({
          rule: "STAGE7C_PMA_SHEET_ID_OR_TOKEN",
          file: relPath,
          line: i + 1,
          message: `Stage 7C PMA UUID file "${relPath}" must not reference "ws_" sheet token literals.`,
        });
      }
    }
  }
  return violations;
}

export const STAGE7D_PURE_CORE_NO_SHEETS_DIRS = [
  "pages/api/auth",
  "services/calcEngine",
  "services/automators",
];

export const STAGE7D_PURE_CORE_NO_SHEETS_FILES = [
  "pages/api/pma/budget.js",
  "pages/api/pma/cash.js",
  "pages/api/pma/cash-adjustments.js",
  "pages/api/pma/cross-check.js",
  "pages/api/pma/execution-controls.js",
  "pages/api/pma/expenses.js",
  "pages/api/pma/global-settings.js",
  "pages/api/pma/horizon.js",
  "pages/api/pma/nbtofind.js",
  "pages/api/pma/notes.js",
  "pages/api/pma/salaries.js",
  "pages/api/pma/tax-bills.js",
  "pages/api/pma/vat.js",
  "services/authService.js",
  "services/vaultService.js",
  "services/workspaceMembershipService.js",
  "services/connectionNotifier.js",
  "services/userPermissions.js",
  "services/portalDataService.js",
  "services/metricSeriesService.js",
  "services/systemHealthWatchdog.js",
  "services/systemHealthNotifierAndStageAudits.js",
  "services/apiErrorTelemetryService.js",
  "services/accountingBalanceSheetPullService.js",
  "services/accountingCrossCheckService.js",
  "services/nativeAccountingPullService.js",
  "services/nativeAccountingPlAndJournalsService.js",
  "services/budgetPmaService.js",
  "services/budgetPmaShared.js",
  "services/budgetPmaStructureAndSnapshotsService.js",
  "services/masterEngineCore.js",
  "services/masterEngineAdminService.js",
  "services/crmPreflightService.js",
  "services/expenseDetailsService.js",
  "services/retainersCore.js",
  "services/relationalJobWriteEngine.js",
  "services/relationalReconService.js",
  "services/relationalRetainersService.js",
  "services/relationalRetainersShared.js",
  "services/relationalVariableRetainersService.js",
  "services/relationalTriageService.js",
  "services/relationalViewsService.js",
  "services/relationalWorkspaceCashService.js",
  "services/relationalWorkspaceCatalogService.js",
  "services/relationalWorkspaceCore.js",
  "services/relationalWorkspaceInputsService.js",
  "services/relationalWorkspaceOutgoingsService.js",
  "services/relationalWorkspaceJobsCoreService.js",
  "services/taxBillsSchemaStatus.js",
  "services/taxBillsService.js",
  "services/cashAdjustmentsSchemaStatus.js",
  "services/cashAdjustmentsCompiler.js",
  "services/cashAdjustmentsService.js",
  "services/pipelineSnapshotsSchemaStatus.js",
  "services/pipelineSnapshotsService.js",
  "services/commissionsSchemaStatus.js",
  "services/commissionsScheduleEngine.js",
  "services/commissionsService.js",
  "services/commissionsSharedHelpers.js",
  "services/commissionsCrudAndReconcileService.js",
  "services/commissionsPortalModelsService.js",
  "pages/api/pma/commissions.js",
  "services/portalInvoicesService.js",
  "services/portalDirectCostsService.js",
  "services/portalScenariosService.js",
  "services/ignoredAccountingItemsService.js",
  "services/outgoingFyVisibilityService.js",
  "services/contractorCategoriesService.js",
  "services/customerPaymentStatsService.js",
  "services/pulseLogger.js",
  "services/relationalAlertsIdentityService.js",
  "services/relationalAlertsService.js",
  "services/proactiveEntityChecks.js",
  "services/proactiveEntitySecondaryChecks.js",
  "services/weeklyCashflowEngine.js",
  "services/employeeBonusesService.js",
  "services/employeeTermsAndDividendsSchemaStatus.js",
  "services/employeeTermsService.js",
  "services/directorDividendsService.js",
  "pages/api/pma/employee-terms-and-dividends.js",
  "services/yeJournalTreatmentsService.js",
];

const STAGE7D_FORBIDDEN_SHEETS_IMPORT_RE =
  /(?:from\s+["'`][^"'`]*sheetsClient(?:\.js)?["'`]|import\s*\(\s*["'`][^"'`]*sheetsClient(?:\.js)?["'`]\s*\)|from\s+["'`](?:googleapis|@googleapis\/[^"'`]+|google-auth-library)["'`]|require\s*\(\s*["'`](?:googleapis|@googleapis\/[^"'`]+|google-auth-library)["'`]\s*\))/;

export function scanStage7dCoreSheetsFirewall(appRoot, { fileCache = null, dirCache = null } = {}) {
  const violations = [];
  const fileSet = new Set();

  for (const relDir of STAGE7D_PURE_CORE_NO_SHEETS_DIRS) {
    const absDir = path.join(appRoot, ...relDir.split("/"));
    for (const absPath of walkFilesCached(absDir, [".js", ".jsx"], dirCache)) {
      fileSet.add(path.resolve(absPath));
    }
  }
  for (const relFile of STAGE7D_PURE_CORE_NO_SHEETS_FILES) {
    const absPath = path.join(appRoot, ...relFile.split("/"));
    if (fs.existsSync(absPath)) fileSet.add(path.resolve(absPath));
  }

  for (const absPath of [...fileSet].sort()) {
    const { codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    const lines = codeOnly.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      if (STAGE7D_FORBIDDEN_SHEETS_IMPORT_RE.test(lines[i])) {
        violations.push({
          rule: "STAGE7D_CORE_NO_SHEETS_CLIENT",
          file: relPath,
          line: i + 1,
          message: `Stage 7D pure core file "${relPath}" must not import sheetsClient or googleapis.`,
        });
      }
    }
  }
  return violations;
}

export const PHASE12_STAGE8_PORTAL_LAZY_SHEETS_ROUTES = [
  "pages/api/portal/commissions.js",
  "pages/api/portal/customer-payment-stats.js",
  "pages/api/portal/direct-costs.js",
  "pages/api/portal/ignored-items.js",
  "pages/api/portal/invoices.js",
  "pages/api/portal/log-access.js",
  "pages/api/portal/outgoing-fy-visibility.js",
  "pages/api/portal/scenarios.js",
];

const PHASE12_FORBIDDEN_RECONSTRUCTOR_RE =
  /\b(?:reconstructRelationalTabFromBundle|reconstructRelationalReconTabFromBundle|projectRelationalTabForBridge|projectRelationalTabsForBridge)\b|spreadsheets\.values\./;

export function scanPhase12Stage8PortalFirewall(appRoot, { fileCache = null } = {}) {
  const violations = [];
  for (const relPath of PHASE12_STAGE8_PORTAL_LAZY_SHEETS_ROUTES) {
    const absPath = path.join(appRoot, ...relPath.split("/"));
    if (!fs.existsSync(absPath)) continue;
    const { codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const lines = codeOnly.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(PHASE12_FORBIDDEN_RECONSTRUCTOR_RE);
      if (m) {
        violations.push({
          rule: "PHASE12_PORTAL_EAGER_SHEETS_OR_2D_RECONSTRUCTOR",
          file: relPath,
          line: i + 1,
          message: `Phase 12 Stage 8 pure-relational portal route "${relPath}" must not call "${m[0]}".`,
        });
      }
    }

    if (/\bgetSheetsClient\s*\(/.test(codeOnly) && !/\bisSupabaseControlPlaneActive\b/.test(codeOnly)) {
      const callIdx = codeOnly.search(/\bgetSheetsClient\s*\(/);
      violations.push({
        rule: "PHASE12_PORTAL_EAGER_SHEETS_OR_2D_RECONSTRUCTOR",
        file: relPath,
        line: getLineNumber(codeOnly, callIdx),
        message: `Phase 12 Stage 8 pure-relational portal route "${relPath}" calls getSheetsClient() without an isSupabaseControlPlaneActive() guard.`,
      });
    }
  }
  return violations;
}

const BARE_SHEET_ROW_KEY_RE =
  /key\s*=\s*\{\s*(?:[A-Za-z0-9_?.]+\.sheetRow\s*\}|`[^`]*\$\{\s*[A-Za-z0-9_?.]+\.sheetRow\s*\}[^`]*`\s*\})/;

export function scanEntityUuidReactKeys(appRoot, { fileCache = null, dirCache = null } = {}) {
  const uiDirs = [
    ...walkFilesCached(path.join(appRoot, "components"), [".js", ".jsx"], dirCache),
    ...walkFilesCached(path.join(appRoot, "contexts"), [".js", ".jsx"], dirCache),
    ...walkFilesCached(path.join(appRoot, "pages"), [".js", ".jsx"], dirCache).filter(
      (f) => !path.relative(appRoot, f).replace(/\\/g, "/").startsWith("pages/api/")
    ),
  ];
  const violations = [];
  for (const absPath of uiDirs) {
    const { codeOnly } = getCachedCodeOnly(absPath, fileCache);
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    const lines = codeOnly.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (BARE_SHEET_ROW_KEY_RE.test(lines[i])) {
        violations.push({
          rule: "ENTITY_UUID_REACT_KEY_REQUIRED",
          file: relPath,
          line: i + 1,
          message: `Bare .sheetRow React key detected; key by entityUuid || sheetRow instead (${lines[i].trim().slice(0, 80)}).`,
        });
      }
    }
  }
  return violations;
}

export function validateAlertTypeManifestGuard(appRoot, { fileCache = null } = {}) {
  const helpersPath = path.join(appRoot, "utils", "helpers.js");
  const manifestPath = path.join(appRoot, "services", "relationalAlertsIdentityService.js");
  const violations = [];
  if (!fs.existsSync(helpersPath)) return violations;
  if (!fs.existsSync(manifestPath)) {
    violations.push({
      rule: "ALERT_MANIFEST_MISSING",
      file: "services/relationalAlertsIdentityService.js",
      line: 1,
      message: "Missing canonical ALERT_TYPE_MANIFEST service.",
    });
    return violations;
  }

  const helpersJobsPath = path.join(appRoot, "utils", "helpersJobsAndAlerts.js");
  const helpersSrc =
    getCachedFile(helpersPath, fileCache).src +
    (fs.existsSync(helpersJobsPath) ? "\n" + getCachedFile(helpersJobsPath, fileCache).src : "");
  const manifestSrc = getCachedFile(manifestPath, fileCache).src;

  const expectedTypes = new Set();
  for (const arrName of ["ACTIONABLE_ALERT_TYPE_ORDER", "INFO_ALERT_TYPE_ORDER"]) {
    const m = helpersSrc.match(new RegExp(`export\\s+const\\s+${arrName}\\s*=\\s*\\[([\\s\\S]*?)\\];`));
    if (m) {
      const itemRe = /["']([A-Za-z0-9_]+)["']/g;
      let im;
      while ((im = itemRe.exec(m[1])) !== null) expectedTypes.add(im[1]);
    }
  }
  const proMatch = helpersSrc.match(/export\s+const\s+PROACTIVE_TYPE_LABELS\s*=\s*\{([\s\S]*?)\};/);
  if (proMatch) {
    const keyRe = /^\s*([A-Za-z0-9_]+)\s*:/gm;
    let km;
    while ((km = keyRe.exec(proMatch[1])) !== null) expectedTypes.add(km[1]);
  }

  const stratMatch = manifestSrc.match(/const\s+SUBJECT_STRATEGY_BY_TYPE\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/);
  const registeredTypes = new Set();
  if (stratMatch) {
    const keyRe = /^\s*([A-Za-z0-9_]+)\s*:/gm;
    let km;
    while ((km = keyRe.exec(stratMatch[1])) !== null) registeredTypes.add(km[1]);
  }

  for (const t of expectedTypes) {
    if (!registeredTypes.has(t)) {
      violations.push({
        rule: "ALERT_MANIFEST_COVERAGE",
        file: "services/relationalAlertsIdentityService.js",
        line: 1,
        message: `Alert type "${t}" from utils/helpers.js is missing from SUBJECT_STRATEGY_BY_TYPE in ALERT_TYPE_MANIFEST.`,
      });
    }
  }
  for (const t of registeredTypes) {
    if (!expectedTypes.has(t)) {
      violations.push({
        rule: "ALERT_MANIFEST_STALE_TYPE",
        file: "services/relationalAlertsIdentityService.js",
        line: 1,
        message: `Alert type "${t}" in SUBJECT_STRATEGY_BY_TYPE is not declared in utils/helpers.js canonical alert constants.`,
      });
    }
  }
  return violations;
}

const MAX_SOURCE_FILE_LINES = 5000;
const MAX_SOURCE_FILE_DIRS = ["services", "components", "pages", "utils"];

export function scanMaxSourceFileLines(appRoot, { fileCache = null, dirCache = null } = {}) {
  const violations = [];
  for (const relDir of MAX_SOURCE_FILE_DIRS) {
    const absDir = path.join(appRoot, relDir);
    for (const absPath of walkFilesCached(absDir, [".js", ".jsx", ".mjs"], dirCache)) {
      const { src } = getCachedFile(absPath, fileCache);
      const lineCount = src.split(/\r?\n/).length;
      if (lineCount >= MAX_SOURCE_FILE_LINES) {
        const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
        violations.push({
          rule: "MAX_SOURCE_FILE_LINES_EXCEEDED",
          file: relPath,
          line: lineCount,
          message: `Source file "${relPath}" has ${lineCount} lines (must remain strictly under ${MAX_SOURCE_FILE_LINES} lines).`,
        });
      }
    }
  }
  return violations;
}

export function validateForeignKeyCoveringIndexes(appRoot, schema) {
  const migDir = path.join(appRoot, "supabase", "migrations");
  if (!fs.existsSync(migDir)) return [];
  const migFiles = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  const stripComments = (sql) =>
    String(sql || "")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\n]*/g, "");

  const strippedList =
    Array.isArray(schema?.strippedMigrations) && schema.strippedMigrations.length > 0
      ? schema.strippedMigrations
      : migFiles.map((f) => ({
          fileName: f,
          sql: stripComments(fs.readFileSync(path.join(migDir, f), "utf8")),
        }));

  const allSql = strippedList.map((m) => m.sql).join("\n");
  const indexedLeading = new Set();

  for (const m of allSql.matchAll(
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[a-z0-9_]+"?\s+)?ON\s+(?:ONLY\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s*(?:USING\s+[a-z]+\s*)?\(\s*"?([a-z0-9_]+)"?/gi
  )) {
    indexedLeading.add(`${m[1].toLowerCase()}.${m[2].toLowerCase()}`);
  }

  const fks = [];
  for (const { fileName: f, sql } of strippedList) {
    for (const tm of sql.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s*\(([\s\S]*?)\);/gi)) {
      const tbl = tm[1].toLowerCase();
      const body = tm[2];
      for (const rawLine of body.split(/\r?\n/)) {
        const clean = rawLine.trim();
        if (!clean) continue;
        const colMatch = clean.match(/^"?([a-z0-9_]+)"?\s+[a-z0-9_()]+/i);
        if (colMatch && !/^(CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE|LIKE)\b/i.test(colMatch[1])) {
          const col = colMatch[1].toLowerCase();
          if (/\b(PRIMARY\s+KEY|UNIQUE)\b/i.test(clean)) indexedLeading.add(`${tbl}.${col}`);
          const refM = clean.match(/\bREFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?/i);
          if (refM) fks.push({ table: tbl, col, ref: refM[1].toLowerCase(), file: f });
        }
        const tblPkUk = clean.match(/\b(?:PRIMARY\s+KEY|UNIQUE)\s*\(\s*"?([a-z0-9_]+)"?/i);
        if (tblPkUk) indexedLeading.add(`${tbl}.${tblPkUk[1].toLowerCase()}`);
        const tblFk = clean.match(/\bFOREIGN\s+KEY\s*\(\s*"?([a-z0-9_]+)"?\s*\)\s*REFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?/i);
        if (tblFk) fks.push({ table: tbl, col: tblFk[1].toLowerCase(), ref: tblFk[2].toLowerCase(), file: f });
      }
    }
    for (const am of sql.matchAll(
      /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s+ADD\s+(?:COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?)?"?([a-z0-9_]+)"?\s+[^,;]*?\bREFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?/gi
    )) {
      if (!/^(CONSTRAINT|FOREIGN|PRIMARY|UNIQUE|CHECK)\b/i.test(am[2])) {
        fks.push({ table: am[1].toLowerCase(), col: am[2].toLowerCase(), ref: am[3].toLowerCase(), file: f });
      }
    }
    for (const amFk of sql.matchAll(
      /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s+ADD\s+(?:CONSTRAINT\s+"?[a-z0-9_]+"?\s+)?FOREIGN\s+KEY\s*\(\s*"?([a-z0-9_]+)"?\s*\)\s*REFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?/gi
    )) {
      fks.push({ table: amFk[1].toLowerCase(), col: amFk[2].toLowerCase(), ref: amFk[3].toLowerCase(), file: f });
    }
    for (const amUk of sql.matchAll(
      /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s+ADD\s+(?:CONSTRAINT\s+"?[a-z0-9_]+"?\s+)?(?:PRIMARY\s+KEY|UNIQUE)\s*\(\s*"?([a-z0-9_]+)"?/gi
    )) {
      indexedLeading.add(`${amUk[1].toLowerCase()}.${amUk[2].toLowerCase()}`);
    }
  }

  const seen = new Set();
  const violations = [];
  for (const fk of fks) {
    const key = `${fk.table}.${fk.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cols = schema.tables.get(fk.table);
    if (!cols || !cols.has(fk.col)) continue;
    if (!indexedLeading.has(key)) {
      violations.push({
        rule: "UNINDEXED_FOREIGN_KEY",
        file: `supabase/migrations/${fk.file}`,
        line: 1,
        message: `Active foreign key "${fk.table}.${fk.col}" -> "${fk.ref}" lacks a covering index with "${fk.col}" as the leading column.`,
      });
    }
  }
  return violations;
}

export function validateClientGasMirrorParity(appRoot, { fileCache = null } = {}) {
  const mirrorPath = path.join(appRoot, "gas-mirrors", "client-Code.gs");
  if (!fs.existsSync(mirrorPath)) {
    return [
      {
        rule: "GAS_MIRROR_MISSING",
        file: "gas-mirrors/client-Code.gs",
        line: 1,
        message: "Missing canonical Client GAS mirror gas-mirrors/client-Code.gs.",
      },
    ];
  }
  const mirrorSrc = getCachedFile(mirrorPath, fileCache).src;
  if (!mirrorSrc.trim()) {
    return [
      {
        rule: "GAS_MIRROR_MISSING",
        file: "gas-mirrors/client-Code.gs",
        line: 1,
        message: "Canonical Client GAS mirror gas-mirrors/client-Code.gs is empty.",
      },
    ];
  }
  const upstreamPath = path.resolve(appRoot, "..", "client-GAS-scripts", "Code.gs");
  if (fs.existsSync(upstreamPath)) {
    const upstreamSrc = fs.readFileSync(upstreamPath, "utf8");
    if (mirrorSrc.replace(/\r\n/g, "\n") !== upstreamSrc.replace(/\r\n/g, "\n")) {
      return [
        {
          rule: "GAS_MIRROR_DRIFT",
          file: "gas-mirrors/client-Code.gs",
          line: 1,
          message: "gas-mirrors/client-Code.gs is out of sync with ../client-GAS-scripts/Code.gs.",
        },
      ];
    }
  }
  return [];
}

const PUBLIC_API_ROUTE_ALLOWLIST = new Set([
  "auth/password.js",
  "auth/send-code.js",
  "auth/verify-code.js",
  "auth/logout.js",
  "auth/sso-verify.js",
  "auth/mobile-bridge.js",
  "well-known/apple-app-site-association.js",
  "well-known/assetlinks.js",
  "dev-login.js",
]);

/**
 * Strip SQL block and line comments without executing DDL.
 * @param {string} sql
 * @returns {string}
 */
function stripSqlCommentsForGuard(sql) {
  return String(sql || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, "");
}

/**
 * Load comment-stripped migrations from parsed schema cache or disk.
 * @param {string} appRoot
 * @param {any} schema
 * @returns {Array<{ fileName: string, sql: string }>}
 */
function loadStrippedMigrationsForGuard(appRoot, schema) {
  if (Array.isArray(schema?.strippedMigrations) && schema.strippedMigrations.length > 0) {
    return schema.strippedMigrations;
  }
  const migDir = path.join(appRoot, "supabase", "migrations");
  if (!fs.existsSync(migDir)) return [];
  return fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => ({
      fileName: f,
      sql: stripSqlCommentsForGuard(fs.readFileSync(path.join(migDir, f), "utf8")),
    }));
}

/**
 * Verify every live table in `schema.tables` has ROW LEVEL SECURITY enabled in
 * `supabase/migrations/*.sql` (accounting for ENABLE/DISABLE ordering).
 * @param {string} appRoot
 * @param {any} schema
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function validateMigrationsRlsEnabled(appRoot, schema) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if (!(schema?.tables instanceof Map)) return violations;
  const migrations = loadStrippedMigrationsForGuard(appRoot, schema);
  /** @type {Map<string, boolean>} */
  const rlsState = new Map();
  const re =
    /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:[a-z0-9_]+\.)?"?([a-z0-9_]+)"?\s+(ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY\b/gi;
  for (const { sql } of migrations) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(sql)) !== null) {
      rlsState.set(m[1].toLowerCase(), m[2].toUpperCase() === "ENABLE");
    }
  }
  for (const tbl of schema.tables.keys()) {
    if (rlsState.get(tbl) !== true) {
      violations.push({
        rule: "MIGRATION_TABLE_MISSING_RLS",
        file: "supabase/migrations",
        line: 1,
        message: `Live table "${tbl}" does not have ROW LEVEL SECURITY enabled in supabase/migrations/*.sql.`,
      });
    }
  }
  return violations;
}

/**
 * Check whether a raw SQL function name targets the public/unqualified schema.
 * @param {string} rawName
 * @returns {boolean}
 */
function isPublicSchemaFnName(rawName) {
  const parts = String(rawName || "")
    .trim()
    .split(".")
    .map((p) => p.replace(/^"+|"+$/g, "").toLowerCase())
    .filter(Boolean);
  return parts.length <= 1 || parts[0] === "public";
}

/**
 * Verify every live SECURITY DEFINER function pins `SET search_path` in
 * `supabase/migrations/*.sql` (tracking DROP/CREATE/ALTER ordering).
 * @param {string} appRoot
 * @param {any} schema
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function validateMigrationsSecurityDefinerSearchPath(appRoot, schema) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if (!(schema?.functions instanceof Map)) return violations;
  const migrations = loadStrippedMigrationsForGuard(appRoot, schema);
  /** @type {Map<string, Map<string, { isSecDef: boolean, hasSearchPath: boolean, fileName: string }>>} */
  const fnState = new Map();

  const normalizeArgSig = (src, parenOpenIdx) => {
    if (parenOpenIdx < 0 || src[parenOpenIdx] !== "(") return null;
    let depth = 0;
    let endIdx = -1;
    for (let i = parenOpenIdx; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") {
        depth--;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx < 0) return null;
    const rawArgs = src.slice(parenOpenIdx + 1, endIdx).trim();
    if (!rawArgs) return "";
    const parts = [];
    let cur = "";
    let d = 0;
    for (let i = 0; i < rawArgs.length; i++) {
      const ch = rawArgs[i];
      if (ch === "(") d++;
      else if (ch === ")") d--;
      if (ch === "," && d === 0) {
        parts.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur);
    return parts
      .map((p) => {
        const cleaned = p
          .replace(/\bDEFAULT\b[\s\S]*$/i, "")
          .replace(/^\s*(?:IN|OUT|INOUT|VARIADIC)\s+/i, "")
          .trim();
        const tokens = cleaned.split(/\s+/).filter(Boolean);
        if (tokens.length === 0) return "";
        const typeStr = tokens.length > 1 ? tokens.slice(1).join(" ") : tokens[0];
        return typeStr.toUpperCase().replace(/\s+/g, " ");
      })
      .filter(Boolean)
      .join(",");
  };

  for (const { fileName, sql } of migrations) {
    /** @type {Array<{ kind: "drop" | "create" | "alter", index: number, endIndex: number, rawName: string }>} */
    const events = [];
    const dropRe = /\bDROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/gi;
    const createRe = /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-zA-Z0-9_."]+)\s*\(/gi;
    const alterRe = /\bALTER\s+FUNCTION\s+([a-zA-Z0-9_."]+)\s*\(/gi;

    let m;
    while ((m = dropRe.exec(sql)) !== null) {
      events.push({ kind: "drop", index: m.index, endIndex: m.index + m[0].length, rawName: m[1] });
    }
    while ((m = createRe.exec(sql)) !== null) {
      events.push({ kind: "create", index: m.index, endIndex: m.index + m[0].length - 1, rawName: m[1] });
    }
    while ((m = alterRe.exec(sql)) !== null) {
      events.push({ kind: "alter", index: m.index, endIndex: m.index + m[0].length - 1, rawName: m[1] });
    }
    events.sort((a, b) => a.index - b.index);

    for (const ev of events) {
      if (!isPublicSchemaFnName(ev.rawName)) continue;
      const parts = ev.rawName.split(".").map((p) => p.replace(/^"+|"+$/g, "").toLowerCase()).filter(Boolean);
      const fnName = parts[parts.length - 1] || "";
      if (!fnName) continue;

      if (ev.kind === "drop") {
        const wsSkip = sql.slice(ev.endIndex).match(/^\s*/)?.[0]?.length || 0;
        const nextIdx = ev.endIndex + wsSkip;
        if (sql[nextIdx] === "(") {
          const sig = normalizeArgSig(sql, nextIdx);
          const ovMap = fnState.get(fnName);
          if (ovMap && sig !== null) {
            ovMap.delete(sig);
            if (ovMap.size === 0) fnState.delete(fnName);
          }
        } else {
          fnState.delete(fnName);
        }
        continue;
      }

      const argSig = normalizeArgSig(sql, ev.endIndex) ?? "";

      if (ev.kind === "create") {
        const tail = sql.slice(ev.index, Math.min(sql.length, ev.index + 80000));
        const dollarMatch = tail.match(/\$[A-Za-z0-9_]*\$/);
        let combined = "";
        if (dollarMatch && typeof dollarMatch.index === "number") {
          const header = tail.slice(0, dollarMatch.index);
          const tag = dollarMatch[0];
          const closeIdx = tail.indexOf(tag, dollarMatch.index + tag.length);
          let trailer = "";
          if (closeIdx !== -1) {
            const after = tail.slice(closeIdx + tag.length);
            const semiIdx = after.indexOf(";");
            trailer = semiIdx !== -1 ? after.slice(0, semiIdx) : after.slice(0, 400);
          }
          combined = `${header} ${trailer}`;
        } else {
          const semiIdx = tail.indexOf(";");
          combined = semiIdx !== -1 ? tail.slice(0, semiIdx) : tail.slice(0, 800);
        }
        if (!fnState.has(fnName)) fnState.set(fnName, new Map());
        fnState.get(fnName).set(argSig, {
          isSecDef: /\bSECURITY\s+DEFINER\b/i.test(combined),
          hasSearchPath: /\bSET\s+search_path\s*(?:=|TO)\s*/i.test(combined),
          fileName,
        });
        continue;
      }

      if (ev.kind === "alter") {
        const ovMap = fnState.get(fnName);
        const prev = ovMap?.get(argSig);
        if (!prev) continue;
        const tail = sql.slice(ev.index);
        const semiIdx = tail.indexOf(";");
        const stmt = semiIdx !== -1 ? tail.slice(0, semiIdx) : tail.slice(0, 400);
        const next = { ...prev, fileName };
        if (/\bSET\s+search_path\s*(?:=|TO)\s*/i.test(stmt)) {
          next.hasSearchPath = true;
        }
        if (/\bSECURITY\s+DEFINER\b/i.test(stmt)) {
          next.isSecDef = true;
        } else if (/\bSECURITY\s+INVOKER\b/i.test(stmt)) {
          next.isSecDef = false;
        }
        ovMap.set(argSig, next);
      }
    }
  }

  const rawMigSqlByFile = new Map(migrations.map((mg) => [mg.fileName, mg.sql]));
  for (const fnName of schema.functions.keys()) {
    const ovMap = fnState.get(fnName);
    if (!ovMap) continue;
    for (const [sig, meta] of ovMap.entries()) {
      if (meta && meta.isSecDef && !meta.hasSearchPath) {
        violations.push({
          rule: "MIGRATION_SECDEF_MISSING_SEARCH_PATH",
          file: `supabase/migrations/${meta.fileName}`,
          line: 1,
          message: `Live SECURITY DEFINER function "public.${fnName}(${sig})" lacks a pinned SET search_path clause.`,
        });
      }
      const migNum = parseInt(String(meta?.fileName || "").slice(0, 4), 10);
      if (meta && meta.isSecDef && Number.isFinite(migNum) && migNum >= 92) {
        const migSql = rawMigSqlByFile.get(meta.fileName) || "";
        const revokeRe = new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+(?:public\\.)?"?${fnName}"?\\b[\\s\\S]{0,600}FROM\\s+[^;]*PUBLIC`, "i");
        const grantRe = new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+(?:public\\.)?"?${fnName}"?\\b[\\s\\S]{0,600}TO\\s+[^;]*service_role`, "i");
        if (!revokeRe.test(migSql)) {
          violations.push({
            rule: "MIGRATION_SECDEF_MISSING_REVOKE_PUBLIC",
            file: `supabase/migrations/${meta.fileName}`,
            line: 1,
            message: `SECURITY DEFINER function "public.${fnName}(${sig})" must REVOKE ALL FROM PUBLIC, anon, authenticated.`,
          });
        }
        if (!grantRe.test(migSql)) {
          violations.push({
            rule: "MIGRATION_SECDEF_MISSING_GRANT_SERVICE_ROLE",
            file: `supabase/migrations/${meta.fileName}`,
            line: 1,
            message: `SECURITY DEFINER function "public.${fnName}(${sig})" must explicitly GRANT EXECUTE TO service_role.`,
          });
        }
      }
    }
  }
  return violations;
}

/**
 * Resolve `export { default } from "..."` API route re-export chains.
 * @param {string} apiRoot
 * @param {string} absPath
 * @param {Map<string, { src: string, codeOnly: string | null }> | null} fileCache
 * @returns {{ relPath: string, src: string, codeOnly: string }}
 */
function resolveApiRouteReexport(apiRoot, absPath, fileCache) {
  /** @type {Set<string>} */
  const visited = new Set();
  let cur = absPath;
  while (!visited.has(cur)) {
    visited.add(cur);
    const src = getCachedFile(cur, fileCache).src;
    const hasDefaultHandler = /\bexport\s+default\s+/.test(src);
    const reexportMatch = src.match(/export\s+\{\s*default\s*\}\s+from\s+["']([^"']+)["'];?/);
    if (hasDefaultHandler || !reexportMatch) {
      const codeOnly = getCachedCodeOnly(cur, fileCache).codeOnly || src;
      return { relPath: path.relative(apiRoot, cur).replace(/\\/g, "/"), src, codeOnly };
    }
    const candidate = path.resolve(path.dirname(cur), reexportMatch[1]);
    cur = fs.existsSync(candidate) ? candidate : (fs.existsSync(`${candidate}.js`) ? `${candidate}.js` : candidate);
    if (!fs.existsSync(cur)) {
      const codeOnly = getCachedCodeOnly(absPath, fileCache).codeOnly || src;
      return { relPath: path.relative(apiRoot, absPath).replace(/\\/g, "/"), src, codeOnly };
    }
  }
  const src = getCachedFile(absPath, fileCache).src;
  const codeOnly = getCachedCodeOnly(absPath, fileCache).codeOnly || src;
  return { relPath: path.relative(apiRoot, absPath).replace(/\\/g, "/"), src, codeOnly };
}

/**
 * Verify every Next.js API route enforces authentication, CSRF origin, portal
 * suspension, or cron/OAuth verification (mirroring cat0 API security contracts).
 * @param {string} appRoot
 * @param {{ fileCache?: Map<string, { src: string, codeOnly: string | null }> | null, dirCache?: Map<string, string[]> | null }} [opts]
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function validateApiRouteSecurityGuards(appRoot, { fileCache = null, dirCache = null } = {}) {
  const apiRoot = path.join(appRoot, "pages", "api");
  if (!fs.existsSync(apiRoot)) return [];
  const files = walkFilesCached(apiRoot, [".js"], dirCache).sort();
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];

  for (const absPath of files) {
    const origRel = path.relative(apiRoot, absPath).replace(/\\/g, "/");
    const { relPath, src, codeOnly } = resolveApiRouteReexport(apiRoot, absPath, fileCache);
    const code = codeOnly && codeOnly.trim().length > 0 ? codeOnly : src;
    const fileLabel = `pages/api/${origRel}`;

    if (PUBLIC_API_ROUTE_ALLOWLIST.has(origRel)) {
      if (relPath === "dev-login.js" && !/NODE_ENV\s*===\s*["']production["']/.test(code)) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: "dev-login.js must fail closed when NODE_ENV === \"production\".",
        });
      }
      if (relPath === "auth/sso-verify.js" && !/410/.test(code)) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: "auth/sso-verify.js must remain retired with HTTP 410.",
        });
      }
      if ((relPath === "auth/send-code.js" || relPath === "auth/verify-code.js") && !/410/.test(code)) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: `${fileLabel} must remain retired with HTTP 410.`,
        });
      }
      if (relPath === "auth/password.js" && (!/assertTrustedOrigin/.test(code) || !/checkRateLimit/.test(code))) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: "auth/password.js must enforce assertTrustedOrigin and checkRateLimit.",
        });
      }
      if (
        relPath === "auth/mobile-bridge.js" &&
        (!/consumeMobileBrowserBridgeTicket/.test(code) || !/checkRateLimit/.test(code))
      ) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: "auth/mobile-bridge.js must consume a single-use ticket and enforce checkRateLimit.",
        });
      }
      if (relPath.startsWith("well-known/") && /POST|PUT|PATCH|DELETE/.test(code)) {
        violations.push({
          rule: "API_ROUTE_MISSING_TRUSTED_ORIGIN",
          file: fileLabel,
          line: 1,
          message: `${fileLabel} must remain read-only.`,
        });
      }
      continue;
    }

    const isCronRoute = relPath === "cron.js" || relPath.startsWith("cron/");
    if (isCronRoute) {
      if (!/CRON_SECRET|x-cron-secret|verifyCron|isCronAuthorized|safeCompareSecret/.test(code)) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: `Cron route ${fileLabel} is missing cron secret authorization guard.`,
        });
      }
      continue;
    }

    const isOAuthRoute = /callback\.js$/.test(relPath) || relPath.startsWith("auth/oauth");
    if (isOAuthRoute) {
      if (!/createSignedOAuthState|verifySignedOAuthState|decryptState|verifyState/.test(code)) {
        violations.push({
          rule: "API_ROUTE_MISSING_AUTH",
          file: fileLabel,
          line: 1,
          message: `OAuth route ${fileLabel} is missing state verification.`,
        });
      }
      continue;
    }

    if (!/resolveLiveSessionUser\s*\(/.test(code)) {
      violations.push({
        rule: "API_ROUTE_MISSING_AUTH",
        file: fileLabel,
        line: 1,
        message: `API route ${fileLabel} is missing resolveLiveSessionUser(...) check.`,
      });
    }

    const hasGetOnlyGuard =
      /req\.method\s*!==\s*["'`]GET["'`]/.test(code) ||
      /method\s*!==\s*["'`]GET["'`]/.test(code) ||
      /allowedMethods/.test(code);
    const acceptsMutation =
      /["'`](POST|PUT|PATCH|DELETE)["'`]/.test(code) ||
      /req\.method\s*!==\s*["'`]POST["'`]/.test(code) ||
      !hasGetOnlyGuard;
    if (acceptsMutation && !/assertTrustedOrigin\s*\(/.test(code)) {
      violations.push({
        rule: "API_ROUTE_MISSING_TRUSTED_ORIGIN",
        file: fileLabel,
        line: 1,
        message: `Mutating API route ${fileLabel} is missing assertTrustedOrigin(...) check.`,
      });
    }

    if (origRel.startsWith("portal/") && origRel !== "portal/clients.js" && !/assertClientPortalLive\s*\(/.test(code)) {
      violations.push({
        rule: "API_PORTAL_MISSING_LIVE_GUARD",
        file: fileLabel,
        line: 1,
        message: `Portal API route ${fileLabel} is missing assertClientPortalLive(...) check.`,
      });
    }
  }

  return violations;
}

const isDirectCli = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith("check-stage-static-guards.mjs")
);

export function runStaticStageGuards({ skipTypes = false, quiet = false } = {}) {
  void quiet;
  const appRoot = resolveAppRoot();
  if (!isDirectCli && process.env.PULSE_OFFLINE_GATE_DEDUPE === "1") {
    return {
      appRoot,
      filesScanned: 0,
      tablesParsed: 0,
      violations: [],
      deduplicatedByOfflineGate: true,
    };
  }

  const schema = parseSupabaseMigrationsSchema(path.join(appRoot, "supabase", "migrations"));
  const fileCache = new Map();
  const astCache = null;
  const dirCache = new Map();

  const serviceAndApiFiles = [
    ...walkFilesCached(path.join(appRoot, "services"), [".js"], dirCache),
    ...walkFilesCached(path.join(appRoot, "pages", "api"), [".js"], dirCache),
  ];
  const scriptFiles = walkFilesCached(path.join(appRoot, "scripts"), [".mjs"], dirCache).filter(
    (f) =>
      !f.endsWith("check-stage-static-guards.mjs") &&
      !f.endsWith("supabaseSchemaParser.mjs") &&
      !f.endsWith("sqlAndRpcStaticGuards.mjs")
  );
  const utilFiles = walkFilesCached(path.join(appRoot, "utils"), [".js"], dirCache);
  const uiPageFiles = walkFilesCached(path.join(appRoot, "pages"), [".js", ".jsx"], dirCache).filter(
    (f) => !path.relative(appRoot, f).replace(/\\/g, "/").startsWith("pages/api/")
  );
  const clientFiles = [
    ...walkFilesCached(path.join(appRoot, "components"), [".js", ".jsx"], dirCache),
    ...walkFilesCached(path.join(appRoot, "hooks"), [".js", ".jsx"], dirCache),
    ...walkFilesCached(path.join(appRoot, "contexts"), [".js", ".jsx"], dirCache),
  ];
  const allAbsFiles = [...serviceAndApiFiles, ...scriptFiles, ...utilFiles, ...uiPageFiles, ...clientFiles];
  const stamp = tryReadStaticGuardsStamp(appRoot, { skipTypes, allAbsFiles });
  if (stamp.hit) return { appRoot, filesScanned: allAbsFiles.length, tablesParsed: schema.tables.size, violations: [] };

  const violations = [];
  violations.push(...validateFreshnessRegistry(appRoot, schema, fileCache));
  violations.push(...scanStage3AutomatorBoundaries(appRoot, { fileCache, dirCache }));
  violations.push(...scanStage6VirtualGridBoundaries(appRoot, { fileCache, dirCache }));
  violations.push(...scanStage7bPortalBoundaries(appRoot, { fileCache, dirCache }));
  violations.push(...scanStage7cPmaBoundaries(appRoot, { fileCache, dirCache }));
  violations.push(...scanStage7dCoreSheetsFirewall(appRoot, { fileCache, dirCache }));
  violations.push(...scanPhase12Stage8PortalFirewall(appRoot, { fileCache }));
  violations.push(...validateConnectorContextCfgRowColumns(appRoot, { fileCache, dirCache }));
  violations.push(...scanEntityUuidReactKeys(appRoot, { fileCache, dirCache }));
  violations.push(...validateAlertTypeManifestGuard(appRoot, { fileCache }));
  violations.push(...validateForeignKeyCoveringIndexes(appRoot, schema));
  violations.push(...validateSqlFunctionTableReferences(schema));
  violations.push(...validateMigrationsRlsEnabled(appRoot, schema));
  violations.push(...validateMigrationsSecurityDefinerSearchPath(appRoot, schema));
  violations.push(...validateApiRouteSecurityGuards(appRoot, { fileCache, dirCache }));
  violations.push(...validateClientGasMirrorParity(appRoot, { fileCache }));
  violations.push(...scanMaxSourceFileLines(appRoot, { fileCache, dirCache }));
  const astRes = scanAstCallAndReturnShapes(appRoot, { fileCache, astCache });
  violations.push(...astRes.violations);
  violations.push(...scanUncheckedSupabaseMutations(appRoot, { fileCache, astCache, dirCache }));
  violations.push(...scanAstSweepPreventionGuards(appRoot, { fileCache, astCache }));

  // Verify auto-generated Supabase DB row types match migrations verbatim
  const dbTypesPath = path.join(appRoot, "types", "database.gen.d.ts");
  const expectedDbTypes = buildDatabaseDtsContent(schema);
  const actualDbTypes = fs.existsSync(dbTypesPath) ? fs.readFileSync(dbTypesPath, "utf8") : "";
  if (actualDbTypes.replace(/\r\n/g, "\n") !== expectedDbTypes.replace(/\r\n/g, "\n")) {
    violations.push({
      rule: "STALE_GENERATED_DB_TYPES",
      file: "types/database.gen.d.ts",
      line: 1,
      message: "types/database.gen.d.ts is missing or out of sync with supabase/migrations/*.sql. Run `npm run gen:types`.",
    });
  }

  if (!skipTypes) {
    const checkJsRes = runCheckJsTypeGuards(appRoot, { fileCache });
    violations.push(...checkJsRes.violations);
  }

  const seenViolKeys = new Set(
    violations.map((v) => `${v.rule}|${v.file}|${v.line}|${v.message}`)
  );
  const pushUniqueViolations = (list) => {
    for (const v of list) {
      const k = `${v.rule}|${v.file}|${v.line}|${v.message}`;
      if (seenViolKeys.has(k)) continue;
      seenViolKeys.add(k);
      violations.push(v);
    }
  };

  for (const absPath of serviceAndApiFiles) {
    const src = getCachedFile(absPath, fileCache).src;
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    pushUniqueViolations(scanSupabaseChains(src, relPath, { schema, enforcePaginationAndColumns: true }));
    pushUniqueViolations(scanAstSupabaseRpcAndExtendedChains(src, relPath, { schema, enforceColumns: true, astCache, absPath }));
    pushUniqueViolations(scanCoupledSelectAndPartialConflictGuards(src, relPath, schema));
  }

  for (const absPath of scriptFiles) {
    const src = getCachedFile(absPath, fileCache).src;
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    pushUniqueViolations(scanSupabaseChains(src, relPath, { schema, enforcePaginationAndColumns: true }));
    pushUniqueViolations(scanAstSupabaseRpcAndExtendedChains(src, relPath, { schema, enforceColumns: true, astCache, absPath }));
    pushUniqueViolations(scanCoupledSelectAndPartialConflictGuards(src, relPath, schema));
  }

  for (const absPath of utilFiles) {
    const src = getCachedFile(absPath, fileCache).src;
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    pushUniqueViolations(scanSupabaseChains(src, relPath, { schema, enforcePaginationAndColumns: true }));
    pushUniqueViolations(scanAstSupabaseRpcAndExtendedChains(src, relPath, { schema, enforceColumns: true, astCache, absPath }));
    pushUniqueViolations(scanCoupledSelectAndPartialConflictGuards(src, relPath, schema));
  }

  for (const absPath of uiPageFiles) {
    const src = getCachedFile(absPath, fileCache).src;
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    pushUniqueViolations(scanSupabaseChains(src, relPath, { schema, enforcePaginationAndColumns: false }));
    pushUniqueViolations(scanAstSupabaseRpcAndExtendedChains(src, relPath, { schema, enforceColumns: true, astCache, absPath }));
    pushUniqueViolations(scanCoupledSelectAndPartialConflictGuards(src, relPath, schema));
  }

  for (const absPath of clientFiles) {
    const src = getCachedFile(absPath, fileCache).src;
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    pushUniqueViolations(scanClientBundleBoundaries(src, relPath));
    pushUniqueViolations(scanSupabaseChains(src, relPath, { schema, enforcePaginationAndColumns: false }));
    pushUniqueViolations(scanAstSupabaseRpcAndExtendedChains(src, relPath, { schema, enforceColumns: true, astCache, absPath }));
    pushUniqueViolations(scanCoupledSelectAndPartialConflictGuards(src, relPath, schema));
  }

  updateStaticGuardsStamp(appRoot, { stampHash: stamp.stampHash, violations });
  return {
    appRoot,
    filesScanned: allAbsFiles.length,
    tablesParsed: schema.tables.size,
    violations,
  };
}

if (isDirectCli) {
  const skipTypes = process.argv.includes("--skip-types");
  const res = runStaticStageGuards({ skipTypes });
  if (res.violations.length > 0) {
    console.error(`STATIC STAGE GUARD FAILED (${res.violations.length} violation(s) across ${res.filesScanned} files):\n`);
    for (const v of res.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`STATIC STAGE GUARD PASSED: 0 violations across ${res.filesScanned} files (${res.tablesParsed} SQL tables verified).`);
}
