import { withRetry } from "./sheetsClient.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { mutateSystemConfigJsonbWithLock } from "./systemConfigAtomicService.js";

export const PROACTIVE_CHECK_LOG_TAB = "ProactiveCheckLog";
export const FLAG_SWEEP_LOG_TAB = "FlagSweepLog";
export const PRECOMPUTE_LOG_TAB = "PrecomputeLog";
export const BUILD_OPTIONS_LOG_TAB = "BuildOptionsLog";

const SYSTEM_LOG_KEYS = Object.freeze({
  proactiveCheck: "system_run_log:proactive_check",
  flagSweep: "system_run_log:flag_sweep",
  precompute: "system_run_log:precompute",
  buildOptions: "system_run_log:build_options",
});

async function readSystemConfigLogEntries_(key) {
  const sb = getSupabaseAdmin();
  if (!sb) return [];
  const { data, error } = await sb
    .from("system_config")
    .select("value")
    .eq("key", key)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const raw = data?.value?.entries;
  return Array.isArray(raw) ? raw : [];
}

async function writeSystemConfigLogEntries_(key, description, entries, maxEntries) {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  const incoming = Array.isArray(entries) ? entries : [];
  const res = await mutateSystemConfigJsonbWithLock({
    supabase: sb,
    key,
    description,
    mutatorFn: () => ({ entries: incoming.slice(-maxEntries) }),
  });
  if (!res?.ok) {
    throw new Error(res?.error?.message || `Failed writing system log ${key}`);
  }
}

export async function ensureProactiveCheckLogTab(sheets, automationCommanderSheetId) {
  return;
}

export async function logProactiveCheckRun(sheets, automationCommanderSheetId, { clientsChecked, newAlerts, updatedAlerts, dismissedAlerts }) {
  try {
    const nowISO = new Date().toISOString();
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.proactiveCheck);
      entries.push({
        runAt: nowISO,
        clientsChecked: Number(clientsChecked) || 0,
        newAlerts: Number(newAlerts) || 0,
        updatedAlerts: Number(updatedAlerts) || 0,
        dismissedAlerts: Number(dismissedAlerts) || 0,
      });
      await writeSystemConfigLogEntries_(
        SYSTEM_LOG_KEYS.proactiveCheck,
        "Operational run log for proactive checks (oldest to newest, max 30)",
        entries,
        30
      );
      return;
    }

    if (!sheets || !automationCommanderSheetId) return;
    await ensureProactiveCheckLogTab(sheets, automationCommanderSheetId);
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: `${PROACTIVE_CHECK_LOG_TAB}!A:E`,
      valueInputOption: "RAW",
      requestBody: { values: [[nowISO, clientsChecked || 0, newAlerts || 0, updatedAlerts || 0, dismissedAlerts || 0]] },
    }));
    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${PROACTIVE_CHECK_LOG_TAB}!A:A`,
    }));
    const rowCount = (resp.data.values || []).length;
    if (rowCount > 31) {
      const deleteCount = rowCount - 31;
      const meta = await sheets.spreadsheets.get({ spreadsheetId: automationCommanderSheetId, fields: "sheets.properties" });
      const sheetMeta = meta.data.sheets.find(s => s.properties.title === PROACTIVE_CHECK_LOG_TAB);
      if (sheetMeta) {
        await withRetry(() => sheets.spreadsheets.batchUpdate({
          spreadsheetId: automationCommanderSheetId,
          requestBody: {
            requests: [{
              deleteDimension: { range: { sheetId: sheetMeta.properties.sheetId, dimension: "ROWS", startIndex: 1, endIndex: 1 + deleteCount } }, // non-job-tab-dimension-ok (log rotation)
            }]
          },
        }));
      }
    }
  } catch (err) {
    console.log(`⚠️ Could not log proactive check run: ${err.message}`);
  }
}

export async function readProactiveCheckLog(sheets, automationCommanderSheetId, limit = 10) {
  try {
    const safeLimit = Math.max(1, Math.min(500, parseInt(String(limit), 10) || 10));
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.proactiveCheck);
      return entries.slice(-safeLimit).reverse().map((row) => ({
        runAt: row?.runAt || "",
        clientsChecked: parseInt(row?.clientsChecked, 10) || 0,
        newAlerts: parseInt(row?.newAlerts, 10) || 0,
        updatedAlerts: parseInt(row?.updatedAlerts, 10) || 0,
        dismissedAlerts: parseInt(row?.dismissedAlerts, 10) || 0,
      }));
    }

    if (!sheets || !automationCommanderSheetId) return [];
    await ensureProactiveCheckLogTab(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${PROACTIVE_CHECK_LOG_TAB}!A:E`,
    });
    const rows = resp.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(row => ({
      runAt: row[0] || "",
      clientsChecked: parseInt(row[1]) || 0,
      newAlerts: parseInt(row[2]) || 0,
      updatedAlerts: parseInt(row[3]) || 0,
      dismissedAlerts: parseInt(row[4]) || 0,
    })).reverse().slice(0, safeLimit);
  } catch (err) {
    console.log(`⚠️ Could not read ${PROACTIVE_CHECK_LOG_TAB}: ${err.message}`);
    return [];
  }
}

export async function ensureFlagSweepLogTab(sheets, automationCommanderSheetId) {
  return;
}

export async function logFlagSweepRun(sheets, automationCommanderSheetId, { clientsChecked, flagsRaised, errors, alertsDelayed, alertsWoken, elapsedSeconds, raisedDetail, isContinuation, categoriesRun }) {
  try {
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.flagSweep);
      if (isContinuation && entries.length > 0) {
        const prev = entries[entries.length - 1] || {};
        const prevDetail = Array.isArray(prev.raisedDetail) ? prev.raisedDetail : [];
        entries[entries.length - 1] = {
          runAt: prev.runAt || new Date().toISOString(),
          clientsChecked: (parseInt(prev.clientsChecked, 10) || 0) + (clientsChecked || 0),
          flagsRaised: (parseInt(prev.flagsRaised, 10) || 0) + (flagsRaised || 0),
          errors: (parseInt(prev.errors, 10) || 0) + (errors || 0),
          elapsedSeconds: (parseInt(prev.elapsedSeconds, 10) || 0) + (elapsedSeconds || 0),
          raisedDetail: prevDetail.concat(Array.isArray(raisedDetail) ? raisedDetail : []),
          categoriesRun: categoriesRun || prev.categoriesRun || "",
          alertsDelayed: (parseInt(prev.alertsDelayed, 10) || 0) + (alertsDelayed || 0),
          alertsWoken: (parseInt(prev.alertsWoken, 10) || 0) + (alertsWoken || 0),
        };
      } else {
        entries.push({
          runAt: new Date().toISOString(),
          clientsChecked: clientsChecked || 0,
          flagsRaised: flagsRaised || 0,
          errors: errors || 0,
          elapsedSeconds: elapsedSeconds || 0,
          raisedDetail: Array.isArray(raisedDetail) ? raisedDetail : [],
          categoriesRun: categoriesRun || "",
          alertsDelayed: alertsDelayed || 0,
          alertsWoken: alertsWoken || 0,
        });
      }
      await writeSystemConfigLogEntries_(
        SYSTEM_LOG_KEYS.flagSweep,
        "Operational run log for flag sweeps (oldest to newest, max 200)",
        entries,
        200
      );
      return;
    }

    if (!sheets || !automationCommanderSheetId) return;
    await ensureFlagSweepLogTab(sheets, automationCommanderSheetId);

    if (isContinuation) {
      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId: automationCommanderSheetId,
        range: `${FLAG_SWEEP_LOG_TAB}!A:I`,
      });
      const rows = resp.data.values || [];
      if (rows.length > 1) {
        const lastRowIdx = rows.length;
        const lastRow = rows[rows.length - 1];

        const prevChecked = parseInt(lastRow[1], 10) || 0;
        const prevRaised = parseInt(lastRow[2], 10) || 0;
        const prevErrors = parseInt(lastRow[3], 10) || 0;
        const prevElapsed = parseInt(lastRow[4], 10) || 0;
        let prevDetail = [];
        try { prevDetail = JSON.parse(lastRow[5] || "[]"); } catch (e) { }

        const prevDelayed = parseInt(lastRow[7], 10) || 0;
        const prevWoken = parseInt(lastRow[8], 10) || 0;

        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId,
          range: `${FLAG_SWEEP_LOG_TAB}!B${lastRowIdx}:I${lastRowIdx}`,
          valueInputOption: "RAW",
          requestBody: {
            values: [[
              prevChecked + (clientsChecked || 0),
              prevRaised + (flagsRaised || 0),
              prevErrors + (errors || 0),
              prevElapsed + (elapsedSeconds || 0),
              JSON.stringify(prevDetail.concat(raisedDetail || [])),
              categoriesRun || lastRow[6] || "",
              prevDelayed + (alertsDelayed || 0),
              prevWoken + (alertsWoken || 0)
            ]]
          },
        }));
        return;
      }
    }

    const nowISO = new Date().toISOString();
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: `${FLAG_SWEEP_LOG_TAB}!A:I`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          nowISO, clientsChecked || 0, flagsRaised || 0, errors || 0, elapsedSeconds || 0,
          JSON.stringify(raisedDetail || []), categoriesRun || "", alertsDelayed || 0, alertsWoken || 0
        ]]
      },
    }));

    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${FLAG_SWEEP_LOG_TAB}!A:A`,
    }));
    const rowCount = (resp.data.values || []).length;
    if (rowCount > 250) {
      const deleteCount = rowCount - 201;
      const meta = await sheets.spreadsheets.get({ spreadsheetId: automationCommanderSheetId, fields: "sheets.properties" });
      const sheetMeta = meta.data.sheets.find(s => s.properties.title === FLAG_SWEEP_LOG_TAB);
      if (sheetMeta) {
        await withRetry(() => sheets.spreadsheets.batchUpdate({
          spreadsheetId: automationCommanderSheetId,
          requestBody: {
            requests: [{
              deleteDimension: { range: { sheetId: sheetMeta.properties.sheetId, dimension: "ROWS", startIndex: 1, endIndex: 1 + deleteCount } }, // non-job-tab-dimension-ok (log rotation)
            }]
          },
        }));
      }
    }
  } catch (err) {
    console.log(`⚠️ Could not log flag sweep run: ${err.message}`);
  }
}

export async function readFlagSweepLog(sheets, automationCommanderSheetId, limit = 20) {
  try {
    const safeLimit = Math.max(1, Math.min(500, parseInt(String(limit), 10) || 20));
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.flagSweep);
      return entries.slice(-safeLimit).reverse().map((row) => ({
        runAt: row?.runAt || "",
        clientsChecked: parseInt(row?.clientsChecked, 10) || 0,
        flagsRaised: parseInt(row?.flagsRaised, 10) || 0,
        errors: parseInt(row?.errors, 10) || 0,
        elapsedSeconds: parseInt(row?.elapsedSeconds, 10) || 0,
        raisedDetail: Array.isArray(row?.raisedDetail) ? row.raisedDetail : [],
        categoriesRun: row?.categoriesRun || "",
        alertsDelayed: parseInt(row?.alertsDelayed, 10) || 0,
        alertsWoken: parseInt(row?.alertsWoken, 10) || 0,
      }));
    }

    if (!sheets || !automationCommanderSheetId) return [];
    await ensureFlagSweepLogTab(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${FLAG_SWEEP_LOG_TAB}!A:I`,
    });
    const rows = resp.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(row => {
      let raisedDetail = [];
      try { raisedDetail = JSON.parse(row[5] || "[]"); } catch (e) { }
      return {
        runAt: row[0] || "",
        clientsChecked: parseInt(row[1]) || 0,
        flagsRaised: parseInt(row[2]) || 0,
        errors: parseInt(row[3]) || 0,
        elapsedSeconds: parseInt(row[4]) || 0,
        raisedDetail,
        categoriesRun: row[6] || "",
        alertsDelayed: parseInt(row[7]) || 0,
        alertsWoken: parseInt(row[8]) || 0,
      };
    }).reverse().slice(0, safeLimit);
  } catch (err) {
    console.log(`⚠️ Could not read ${FLAG_SWEEP_LOG_TAB}: ${err.message}`);
    return [];
  }
}

export async function ensurePrecomputeLogTab(sheets, automationCommanderSheetId) {
  return;
}

export async function logPrecomputeRun(sheets, automationCommanderSheetId, { clientsWithFlags, totalAlerts, noActionCount, analysisCount, proactiveCount, clientDetail }) {
  try {
    const nowISO = new Date().toISOString();
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.precompute);
      entries.push({
        runAt: nowISO,
        clientsWithFlags: clientsWithFlags || 0,
        totalAlerts: totalAlerts || 0,
        noActionCount: noActionCount || 0,
        analysisCount: analysisCount || 0,
        proactiveCount: proactiveCount || 0,
        clientDetail: Array.isArray(clientDetail) ? clientDetail : [],
      });
      await writeSystemConfigLogEntries_(
        SYSTEM_LOG_KEYS.precompute,
        "Operational run log for precompute runs (oldest to newest, max 200)",
        entries,
        200
      );
      return;
    }

    if (!sheets || !automationCommanderSheetId) return;
    await ensurePrecomputeLogTab(sheets, automationCommanderSheetId);
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: `${PRECOMPUTE_LOG_TAB}!A:G`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          nowISO, clientsWithFlags || 0, totalAlerts || 0, noActionCount || 0, analysisCount || 0, proactiveCount || 0,
          JSON.stringify(clientDetail || []),
        ]]
      },
    }));

    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${PRECOMPUTE_LOG_TAB}!A:A`,
    }));
    const rowCount = (resp.data.values || []).length;
    if (rowCount > 250) {
      const deleteCount = rowCount - 201;
      const meta = await sheets.spreadsheets.get({ spreadsheetId: automationCommanderSheetId, fields: "sheets.properties" });
      const sheetMeta = meta.data.sheets.find(s => s.properties.title === PRECOMPUTE_LOG_TAB);
      if (sheetMeta) {
        await withRetry(() => sheets.spreadsheets.batchUpdate({
          spreadsheetId: automationCommanderSheetId,
          requestBody: {
            requests: [{
              deleteDimension: { range: { sheetId: sheetMeta.properties.sheetId, dimension: "ROWS", startIndex: 1, endIndex: 1 + deleteCount } }, // non-job-tab-dimension-ok (log rotation)
            }]
          },
        }));
      }
    }
  } catch (err) {
    console.log(`⚠️ Could not log precompute run: ${err.message}`);
  }
}

/** @param {any} sheets @param {any} automationCommanderSheetId @param {any} [limit] */
export async function readPrecomputeLog(sheets, automationCommanderSheetId, limit = 20) {
  try {
    const safeLimit = Math.max(1, Math.min(500, parseInt(limit, 10) || 20));
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.precompute);
      return entries.slice(-safeLimit).reverse().map((row) => ({
        runAt: row?.runAt || "",
        clientsWithFlags: parseInt(row?.clientsWithFlags, 10) || 0,
        totalAlerts: parseInt(row?.totalAlerts, 10) || 0,
        noActionCount: parseInt(row?.noActionCount, 10) || 0,
        analysisCount: parseInt(row?.analysisCount, 10) || 0,
        proactiveCount: parseInt(row?.proactiveCount, 10) || 0,
        clientDetail: Array.isArray(row?.clientDetail) ? row.clientDetail : [],
      }));
    }

    if (!sheets || !automationCommanderSheetId) return [];
    await ensurePrecomputeLogTab(sheets, automationCommanderSheetId);
    const resp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: automationCommanderSheetId,
        range: `${PRECOMPUTE_LOG_TAB}!A:G`,
      })
    );
    const rows = resp.data.values || [];
    if (rows.length < 2) return [];
    return rows
      .slice(1)
      .slice(-safeLimit)
      .reverse()
      .map(row => {
        let isOldFormat = false;
        try { if (row[5] && (row[5].startsWith("[") || row[5].startsWith("{"))) isOldFormat = true; } catch (e) { }

        let clientDetail = [];
        try { clientDetail = JSON.parse(isOldFormat ? (row[5] || "[]") : (row[6] || "[]")); } catch (e) { }

        return {
          runAt: row[0] || "",
          clientsWithFlags: parseInt(row[1]) || 0,
          totalAlerts: parseInt(row[2]) || 0,
          noActionCount: parseInt(row[3]) || 0,
          analysisCount: parseInt(row[4]) || 0,
          proactiveCount: isOldFormat ? 0 : (parseInt(row[5]) || 0),
          clientDetail,
        };
      });
  } catch (err) {
    console.log(`⚠️ Could not read ${PRECOMPUTE_LOG_TAB}: ${err.message}`);
    return [];
  }
}

export async function ensureBuildOptionsLogTab(sheets, automationCommanderSheetId) {
  return;
}

export async function logBuildOptionsRun(sheets, automationCommanderSheetId, { processed, built, notFound, errors, elapsedSeconds, builtDetail, isContinuation }) {
  try {
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.buildOptions);
      if (isContinuation && entries.length > 0) {
        const prev = entries[entries.length - 1] || {};
        const prevDetail = Array.isArray(prev.builtDetail) ? prev.builtDetail : [];
        entries[entries.length - 1] = {
          runAt: prev.runAt || new Date().toISOString(),
          processed: Math.max(parseInt(prev.processed, 10) || 0, processed || 0),
          built: (parseInt(prev.built, 10) || 0) + (built || 0),
          notFound: (parseInt(prev.notFound, 10) || 0) + (notFound || 0),
          errors: (parseInt(prev.errors, 10) || 0) + (errors || 0),
          elapsedSeconds: (parseInt(prev.elapsedSeconds, 10) || 0) + (elapsedSeconds || 0),
          builtDetail: prevDetail.concat(Array.isArray(builtDetail) ? builtDetail : []),
        };
      } else {
        entries.push({
          runAt: new Date().toISOString(),
          processed: processed || 0,
          built: built || 0,
          notFound: notFound || 0,
          errors: errors || 0,
          elapsedSeconds: elapsedSeconds || 0,
          builtDetail: Array.isArray(builtDetail) ? builtDetail : [],
        });
      }
      await writeSystemConfigLogEntries_(
        SYSTEM_LOG_KEYS.buildOptions,
        "Operational run log for build options runs (oldest to newest, max 200)",
        entries,
        200
      );
      return;
    }

    if (!sheets || !automationCommanderSheetId) return;
    await ensureBuildOptionsLogTab(sheets, automationCommanderSheetId);

    if (isContinuation) {
      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId: automationCommanderSheetId,
        range: `${BUILD_OPTIONS_LOG_TAB}!A:G`,
      });
      const rows = resp.data.values || [];
      if (rows.length > 1) {
        const lastRowIdx = rows.length;
        const lastRow = rows[rows.length - 1];

        const prevProcessed = parseInt(lastRow[1], 10) || 0;
        const prevBuilt = parseInt(lastRow[2], 10) || 0;
        const prevNotFound = parseInt(lastRow[3], 10) || 0;
        const prevErrors = parseInt(lastRow[4], 10) || 0;
        const prevElapsed = parseInt(lastRow[5], 10) || 0;
        let prevDetail = [];
        try { prevDetail = JSON.parse(lastRow[6] || "[]"); } catch (e) { }

        await withRetry(() => sheets.spreadsheets.values.update({
          spreadsheetId: automationCommanderSheetId,
          range: `${BUILD_OPTIONS_LOG_TAB}!B${lastRowIdx}:G${lastRowIdx}`,
          valueInputOption: "RAW",
          requestBody: {
            values: [[
              Math.max(prevProcessed, processed || 0),
              prevBuilt + (built || 0),
              prevNotFound + (notFound || 0),
              prevErrors + (errors || 0),
              prevElapsed + (elapsedSeconds || 0),
              JSON.stringify(prevDetail.concat(builtDetail || []))
            ]]
          },
        }));
        return;
      }
    }

    const nowISO = new Date().toISOString();
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: `${BUILD_OPTIONS_LOG_TAB}!A:G`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[
          nowISO, processed || 0, built || 0, notFound || 0, errors || 0, elapsedSeconds || 0, JSON.stringify(builtDetail || [])
        ]]
      },
    }));

    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${BUILD_OPTIONS_LOG_TAB}!A:A`,
    }));
    const rowCount = (resp.data.values || []).length;
    if (rowCount > 250) {
      const deleteCount = rowCount - 201;
      const meta = await sheets.spreadsheets.get({ spreadsheetId: automationCommanderSheetId, fields: "sheets.properties" });
      const sheetMeta = meta.data.sheets.find(s => s.properties.title === BUILD_OPTIONS_LOG_TAB);
      if (sheetMeta) {
        await withRetry(() => sheets.spreadsheets.batchUpdate({
          spreadsheetId: automationCommanderSheetId,
          requestBody: {
            requests: [{
              deleteDimension: { range: { sheetId: sheetMeta.properties.sheetId, dimension: "ROWS", startIndex: 1, endIndex: 1 + deleteCount } }, // non-job-tab-dimension-ok (log rotation)
            }]
          },
        }));
      }
    }
  } catch (err) {
    console.log(`⚠️ Could not log build options run: ${err.message}`);
  }
}

export async function readBuildOptionsLog(sheets, automationCommanderSheetId, limit = 20) {
  try {
    const safeLimit = Math.max(1, Math.min(500, parseInt(String(limit), 10) || 20));
    if (isSupabaseConfigured()) {
      const entries = await readSystemConfigLogEntries_(SYSTEM_LOG_KEYS.buildOptions);
      return entries.slice(-safeLimit).reverse().map((row) => ({
        runAt: row?.runAt || "",
        processed: parseInt(row?.processed, 10) || 0,
        built: parseInt(row?.built, 10) || 0,
        notFound: parseInt(row?.notFound, 10) || 0,
        errors: parseInt(row?.errors, 10) || 0,
        elapsedSeconds: parseInt(row?.elapsedSeconds, 10) || 0,
        builtDetail: Array.isArray(row?.builtDetail) ? row.builtDetail : [],
      }));
    }

    if (!sheets || !automationCommanderSheetId) return [];
    await ensureBuildOptionsLogTab(sheets, automationCommanderSheetId);
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: `${BUILD_OPTIONS_LOG_TAB}!A:G`,
    });
    const rows = resp.data.values || [];
    if (rows.length < 2) return [];
    return rows.slice(1).map(row => {
      let builtDetail = [];
      try { builtDetail = JSON.parse(row[6] || "[]"); } catch (e) { }
      return {
        runAt: row[0] || "",
        processed: parseInt(row[1]) || 0,
        built: parseInt(row[2]) || 0,
        notFound: parseInt(row[3]) || 0,
        errors: parseInt(row[4]) || 0,
        elapsedSeconds: parseInt(row[5]) || 0,
        builtDetail,
      };
    }).reverse().slice(0, safeLimit);
  } catch (err) {
    console.log(`⚠️ Could not read ${BUILD_OPTIONS_LOG_TAB}: ${err.message}`);
    return [];
  }
}
