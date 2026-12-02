/**
 * ============================================================================
 * PULSE PHASE 9B-1: VIEW & PORTAL PAYLOAD PARITY VERIFIER (READ-ONLY)
 * ============================================================================
 * Compares relational view payloads (`_forceFinancialsReadMode: "relational"`)
 * against legacy 2D proxy payloads (`_forceFinancialsReadMode: "grid"`) across
 * APPTEST and representative production clients for all 10 Stage 9B-1 readers.
 *
 * Strictly read-only (`--dry-run` default, 0 mutations).
 * Usage:
 *   node scripts/verify-phase9b1-views-parity.mjs
 *   node scripts/verify-phase9b1-views-parity.mjs --clients "APPTEST,Beyond the Blueprint,Eleven"
 * ============================================================================
 */

import fs from "fs";
import path from "path";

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

function parseArgs(argv) {
  const opts = {
    clients: ["APPTEST", "Beyond the Blueprint", "Eleven"],
    dryRun: true,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--clients" && argv[i + 1]) {
      opts.clients = String(argv[++i])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return opts;
}

const SKIP_KEYS = new Set(["_cachedAt", "cachedAt", "fetchedAt", "lastUpdated", "updatedAt"]);

function diffPayloads(expected, actual, pStr = "$", diffs = [], maxDiffs = 10) {
  if (diffs.length >= maxDiffs) return diffs;
  if (expected === actual) return diffs;
  if (typeof expected === "number" && typeof actual === "number") {
    if (Number.isNaN(expected) && Number.isNaN(actual)) return diffs;
    if (Math.abs(expected - actual) <= 0.015) return diffs;
    diffs.push({ path: pStr, expected, actual });
    return diffs;
  }
  if (expected === null || actual === null || typeof expected !== typeof actual) {
    // Allow trailing/null-vs-empty equivalents only on cosmetic fields if exact same meaning
    if ((expected === "" || expected === null || expected === undefined) && (actual === "" || actual === null || actual === undefined)) {
      return diffs;
    }
    diffs.push({ path: pStr, expected, actual });
    return diffs;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      diffs.push({ path: pStr, expected, actual });
      return diffs;
    }
    const maxLen = Math.max(expected.length, actual.length);
    for (let i = 0; i < maxLen; i++) {
      diffPayloads(expected[i], actual[i], `${pStr}[${i}]`, diffs, maxDiffs);
      if (diffs.length >= maxDiffs) return diffs;
    }
    return diffs;
  }
  if (typeof expected === "object") {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const k of keys) {
      if (SKIP_KEYS.has(k)) continue;
      if (expected[k] === undefined && actual[k] === undefined) continue;
      diffPayloads(expected[k], actual[k], `${pStr}.${k}`, diffs, maxDiffs);
      if (diffs.length >= maxDiffs) return diffs;
    }
    return diffs;
  }
  diffs.push({ path: pStr, expected, actual });
  return diffs;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin },
    { getSheetsClient },
    { fetchAndBuildPortalHomeAndPerformance },
    { buildPortalCashPayload, sanitizeCashForUser },
    { fetchVatData },
    { getClientViewData },
    { fetchCashData },
    { buildPortalBudgetPayload },
    { fetchNBToFindData },
    { handleGetOutgoings },
    { getSharedClientConfirmedAndKeyInfo },
    { buildPortalKeyDataPayload },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/sheetsClient.js"),
    import("../services/portalDataService.js"),
    import("../pages/api/portal/cash.js"),
    import("../services/vatService.js"),
    import("../services/viewsService.js"),
    import("../services/cashEditService.js"),
    import("../pages/api/portal/budget.js"),
    import("../services/nbToFindService.js"),
    import("../services/workspacesOutgoingsService.js"),
    import("../services/workspacesJobsService.js"),
    import("../pages/api/portal/key-data.js"),
  ]);

  const sb = getSupabaseAdmin();
  const sheets = await getSheetsClient();
  const { data: allClients, error } = await sb
    .from("clients")
    .select("id, client_name, client_sheet_id, master_sheet_id, normalized_key")
    .order("client_name", { ascending: true });
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targets = opts.clients
    .map((name) => allClients.find((c) => c.client_name.toLowerCase() === name.toLowerCase()))
    .filter(Boolean);

  if (targets.length === 0) {
    throw new Error(`No matching clients found for: ${opts.clients.join(", ")}`);
  }

  const callOutgoings = (body) =>
    new Promise((resolve) => {
      const resMock = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          resolve({ statusCode: this.statusCode, data });
        },
      };
      handleGetOutgoings({ body }, resMock, sheets);
    });

  const rows = [];
  let totalFail = 0;

  for (const c of targets) {
    const cId = c.client_sheet_id || `sb-client-${c.normalized_key}`;
    const mId = c.master_sheet_id || `sb-master-${c.normalized_key}`;
    const checks = [
      [
        "portalHomeAndPerf",
        async () => {
          const [g, r] = await Promise.all([
            fetchAndBuildPortalHomeAndPerformance(sheets, cId, c.client_name, { saveToCache: false, _forceFinancialsReadMode: "grid" }),
            fetchAndBuildPortalHomeAndPerformance(sheets, cId, c.client_name, { saveToCache: false, _forceFinancialsReadMode: "relational" }),
          ]);
          return { g: { payload: g.payload, performanceData: g.performanceData }, r: { payload: r.payload, performanceData: r.performanceData } };
        },
      ],
      [
        "portalCash+Senior",
        async () => {
          const [g, r] = await Promise.all([
            buildPortalCashPayload({ sheets, clientSheetId: cId, clientName: c.client_name, _forceFinancialsReadMode: "grid" }),
            buildPortalCashPayload({ sheets, clientSheetId: cId, clientName: c.client_name, _forceFinancialsReadMode: "relational" }),
          ]);
          return { g: sanitizeCashForUser(g, true), r: sanitizeCashForUser(r, true) };
        },
      ],
      [
        "vatService",
        async () => {
          const [g, r] = await Promise.all([
            fetchVatData(c.client_name, cId, true, { _forceFinancialsReadMode: "grid" }),
            fetchVatData(c.client_name, cId, true, { _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "views:dashboard",
        async () => {
          const [g, r] = await Promise.all([
            getClientViewData({ clientSheetId: cId, masterSheetId: mId, tab: "dashboard", bypassCache: true, _forceFinancialsReadMode: "grid" }),
            getClientViewData({ clientSheetId: cId, masterSheetId: mId, tab: "dashboard", bypassCache: true, _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "views:cash",
        async () => {
          const [g, r] = await Promise.all([
            getClientViewData({ clientSheetId: cId, masterSheetId: mId, tab: "cash", bypassCache: true, _forceFinancialsReadMode: "grid" }),
            getClientViewData({ clientSheetId: cId, masterSheetId: mId, tab: "cash", bypassCache: true, _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "views:budget",
        async () => {
          const [g, r] = await Promise.all([
            getClientViewData({ clientSheetId: cId, masterSheetId: mId, tab: "budget", bypassCache: true, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "grid" }),
            getClientViewData({ clientSheetId: cId, masterSheetId: mId, tab: "budget", bypassCache: true, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "cashEditService",
        async () => {
          const [g, r] = await Promise.all([
            fetchCashData(c.client_name, cId, true, { _forceInputsReadMode: "relational", _forceFinancialsReadMode: "grid" }),
            fetchCashData(c.client_name, cId, true, { _forceInputsReadMode: "relational", _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "portalBudget",
        async () => {
          const [g, r] = await Promise.all([
            buildPortalBudgetPayload({ sheets, clientSheetId: cId, clientName: c.client_name, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "grid" }),
            buildPortalBudgetPayload({ sheets, clientSheetId: cId, clientName: c.client_name, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "nbToFindService",
        async () => {
          const [g, r] = await Promise.all([
            fetchNBToFindData(c.client_name, cId, true, { _forceInputsReadMode: "relational", _forceFinancialsReadMode: "grid" }),
            fetchNBToFindData(c.client_name, cId, true, { _forceInputsReadMode: "relational", _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "outgoingsKeyInfo",
        async () => {
          const [g, r] = await Promise.all([
            callOutgoings({ clientSheetId: cId, bypassCache: true, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "grid" }),
            callOutgoings({ clientSheetId: cId, bypassCache: true, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "relational" }),
          ]);
          return { g: g.data, r: r.data };
        },
      ],
      [
        "jobsKeyInfoOnly",
        async () => {
          const [g, r] = await Promise.all([
            getSharedClientConfirmedAndKeyInfo(sheets, cId, { bypassCache: true, keyInfoOnly: true, _forceFinancialsReadMode: "grid" }),
            getSharedClientConfirmedAndKeyInfo(sheets, cId, { bypassCache: true, keyInfoOnly: true, _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
      [
        "portalKeyData",
        async () => {
          const [g, r] = await Promise.all([
            buildPortalKeyDataPayload({ sheets, clientSheetId: cId, clientName: c.client_name, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "grid" }),
            buildPortalKeyDataPayload({ sheets, clientSheetId: cId, clientName: c.client_name, _forceInputsReadMode: "relational", _forceFinancialsReadMode: "relational" }),
          ]);
          return { g, r };
        },
      ],
    ];

    for (const [label, fn] of checks) {
      try {
        const { g, r } = await fn();
        const diffs = diffPayloads(g, r, "$", [], 5);
        const pass = diffs.length === 0;
        if (!pass) totalFail++;
        rows.push({
          client: c.client_name,
          view: label,
          diffs: diffs.length,
          status: pass ? "PASS" : "FAIL",
          firstDiff: diffs[0] ? `${diffs[0].path}: exp=${JSON.stringify(diffs[0].expected)} got=${JSON.stringify(diffs[0].actual)}` : "",
        });
      } catch (err) {
        totalFail++;
        rows.push({
          client: c.client_name,
          view: label,
          diffs: -1,
          status: "ERR",
          firstDiff: err?.message || String(err),
        });
      }
    }
  }

  console.table(rows);
  if (totalFail > 0) {
    process.exitCode = 1;
  } else {
    console.log(`ALL ${rows.length} VIEW PARITY CHECKS PASSED (0 diffs).`);
  }
}

run()
  .catch((err) => {
    console.error("verify-phase9b1-views-parity fatal:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    process.exit(process.exitCode || 0);
  });
