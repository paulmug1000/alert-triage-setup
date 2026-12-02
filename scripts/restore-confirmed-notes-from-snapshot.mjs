/**
 * ============================================================================
 * RESTORE CONFIRMED NOTES FROM SNAPSHOT
 * ============================================================================
 * Notes-only restore for Incredibble and Beyond the Blueprint from today's
 * 2026-12-01 ~00:52 UTC backups in Supabase Storage (`pulse-backups`),
 * plus parity monitor baseline refresh in `system_config`.
 *
 * Defaults to `--dry-run`. Pass `--apply` to execute live writes.
 *
 * Usage:
 *   node --env-file=.env.local scripts/restore-confirmed-notes-from-snapshot.mjs [--client "all"|"Incredibble"|"Beyond the Blueprint"] [--dry-run|--apply] [--skip-parity-state]
 */

import { createClient } from "@supabase/supabase-js";
import { google } from "googleapis";
import zlib from "node:zlib";
import { redisClient } from "../services/redisClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  bumpCrossInstanceTabRevision_,
} from "../services/masterEngineService.js";
import {
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} from "../services/nativeClientCalcService.js";
import { reconcileClientRelationalJobsFromGrids } from "../services/relationalJobsService.js";
import { withClientSheetBridgeLock } from "../services/clientSheetBridgeService.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";

const SNAPSHOT_SPECS = {
  incredibble: {
    clientName: "Incredibble",
    snapshotPath: "snapshots/Incredibble/2026-12-01T00-52-21-110Z_snap_1796086341110_691ebb54.json.gz",
    kind: "incredibble",
    expectedRestoredMin: 74,
    mapRow1(oldR1) {
      if (oldR1 >= 1 && oldR1 <= 66) return oldR1;
      if (oldR1 >= 91 && oldR1 <= 95) return 67 + (oldR1 - 91);
      if (oldR1 >= 67 && oldR1 <= 90) return oldR1 + 6;
      return oldR1;
    },
  },
  "beyond the blueprint": {
    clientName: "Beyond the Blueprint",
    snapshotPath: "snapshots/Beyond_the_Blueprint/2026-12-01T00-51-35-927Z_snap_1796086295927_9ec9ee24.json.gz",
    kind: "btb",
    expectedRestoredMin: 325,
    mapRow1(oldR1) {
      return oldR1;
    },
  },
};

function parseCliArgs(argv) {
  let clientArg = "all";
  let apply = false;
  let skipParityState = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") apply = false;
    else if (a === "--skip-parity-state") skipParityState = true;
    else if (a === "--client" && i + 1 < argv.length) {
      clientArg = String(argv[++i] || "").trim();
    } else if (a.startsWith("--client=")) {
      clientArg = String(a.slice("--client=".length) || "").trim();
    }
  }
  return { clientArg, apply, skipParityState };
}

function getDirectGoogleClients() {
  const email = process.env.SERVICE_ACCOUNT_EMAIL;
  const rawKey = process.env.SERVICE_ACCOUNT_PRIVATE_KEY;
  if (!email || !rawKey) {
    throw new Error("Missing SERVICE_ACCOUNT_EMAIL or SERVICE_ACCOUNT_PRIVATE_KEY in environment.");
  }
  const auth = new google.auth.JWT({
    email,
    key: rawKey.replace(/\\n/g, "\n"),
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive.readonly",
    ],
  });
  return {
    sheets: google.sheets({ version: "v4", auth }),
    drive: google.drive({ version: "v3", auth }),
  };
}

async function withRetry(fn, retries = 4, delayMs = 800) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = Number(err?.code || err?.status || err?.response?.status || 0);
      const retryable = code === 429 || code === 500 || code === 502 || code === 503 || /ECONNRESET|ETIMEDOUT|quota/i.test(String(err?.message || ""));
      if (!retryable || i === retries) throw err;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadSnapshot(sb, snapshotPath) {
  const { data, error } = await sb.storage.from("pulse-backups").download(snapshotPath);
  if (error || !data) {
    throw new Error(`Failed to download snapshot ${snapshotPath}: ${error?.message || "no data"}`);
  }
  const gzBuf = Buffer.from(await data.arrayBuffer());
  const jsonStr = zlib.gunzipSync(gzBuf).toString("utf8");
  const parsed = JSON.parse(jsonStr);
  return parsed?.tables || parsed;
}

function extractGridValuesAndDataNotes(liveGridRes) {
  const sheet = liveGridRes?.data?.sheets?.[0];
  if (!sheet) throw new Error("Confirmed tab not found in live Google Sheet response.");
  const confSheetId = sheet.properties?.sheetId;
  if (typeof confSheetId !== "number") throw new Error("Missing Confirmed sheetId in live Google Sheet.");
  const rowData = sheet.data?.[0]?.rowData || [];
  const liveVals = [];
  const liveDataNotes = {};
  for (let r0 = 0; r0 < rowData.length; r0++) {
    const cells = rowData[r0]?.values || [];
    const rowArr = [];
    for (let c0 = 0; c0 < cells.length; c0++) {
      const cell = cells[c0];
      const v =
        cell?.effectiveValue?.stringValue ??
        cell?.effectiveValue?.numberValue ??
        cell?.effectiveValue?.boolValue ??
        "";
      rowArr.push(v);
      if (r0 >= 1 && cell?.note && String(cell.note).trim()) {
        liveDataNotes[`${r0}:${c0}`] = String(cell.note);
      }
    }
    liveVals.push(rowArr);
  }
  return { confSheetId, liveVals, liveDataNotes };
}

function mergeNoteStrings(snapNote, liveNote) {
  const s = String(snapNote ?? "").trim();
  const l = String(liveNote ?? "").trim();
  if (!s) return l;
  if (!l || s === l) return s;
  if (l.includes(s)) return l;
  if (s.includes(l)) return s;
  return `${s}\n${l}`;
}

async function restoreClientNotes({ sb, sheets, drive, spec, apply }) {
  const executeForClient = async () => {
    const { data: clientRow, error: cErr } = await sb
      .from("clients")
      .select("id, client_name, client_sheet_id, master_sheet_id, metadata")
      .eq("client_name", spec.clientName)
      .maybeSingle();
    if (cErr || !clientRow) {
      throw new Error(`Failed loading client ${spec.clientName}: ${cErr?.message || "not found"}`);
    }

    const [{ data: liveBp, error: bpErr }, { data: baselineRow, error: baseErr }] = await Promise.all([
      sb
        .from("pulse_client_tab_blueprints")
        .select("id, notes_meta, base_values_grid")
        .eq("client_id", clientRow.id)
        .eq("tab_name", "Confirmed")
        .maybeSingle(),
      sb
        .from("pulse_sheet_bridge_baselines")
        .select("client_id, drive_version, tabs")
        .eq("client_id", clientRow.id)
        .maybeSingle(),
    ]);
    if (bpErr || !liveBp) {
      throw new Error(`Failed loading Confirmed blueprint for ${spec.clientName}: ${bpErr?.message || "not found"}`);
    }
    if (baseErr) {
      throw new Error(`Failed loading bridge baseline for ${spec.clientName}: ${baseErr.message}`);
    }

    const tables = await downloadSnapshot(sb, spec.snapshotPath);
    const snapConfBp = (tables.pulse_client_tab_blueprints || []).find((b) => b.tab_name === "Confirmed");
    if (!snapConfBp) {
      throw new Error(`Snapshot ${spec.snapshotPath} missing Confirmed blueprint.`);
    }
    const snapVals = snapConfBp.base_values_grid || [];
    const snapNotes = snapConfBp.notes_meta || {};

    const [liveGridRes, driveBeforeRes] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: clientRow.client_sheet_id,
          ranges: ["Confirmed!A1:CT180"],
          includeGridData: true,
        })
      ),
      withRetry(() =>
        drive.files.get({
          fileId: clientRow.client_sheet_id,
          fields: "version",
          supportsAllDrives: true,
        })
      ),
    ]);

    const driveVersionBefore = String(driveBeforeRes?.data?.version ?? "");
    const baselineDriveVersion = String(baselineRow?.drive_version ?? "");
    const { confSheetId, liveVals, liveDataNotes } = extractGridValuesAndDataNotes(liveGridRes);

    const mappedSnapNotes = {};
    let snapNoteCount = 0;
    let shiftedCount = 0;
    let jobMismatch = 0;
    let valDiff = 0;
    const mismatchDetails = [];

    for (const [k, rawNote] of Object.entries(snapNotes)) {
      if (k.startsWith("__") || !String(rawNote ?? "").trim()) continue;
      const m = /^(\d+)[:,](\d+)$/.exec(k);
      if (!m) {
        throw new Error(`Unexpected non-coordinate note key "${k}" in ${spec.clientName} snapshot.`);
      }
      const oldR0 = Number(m[1]);
      const c0 = Number(m[2]);
      if (oldR0 < 1) continue; // Only restore data rows (never header row 0)

      snapNoteCount++;
      const oldR1 = oldR0 + 1;
      const newR1 = spec.mapRow1(oldR1);
      const newR0 = newR1 - 1;
      if (newR1 !== oldR1) shiftedCount++;

      const snapCust = String(snapVals[oldR0]?.[0] || "").trim();
      const snapJob = String(snapVals[oldR0]?.[1] || "").trim();
      const liveCust = String(liveVals[newR0]?.[0] || "").trim();
      const liveJob = String(liveVals[newR0]?.[1] || "").trim();

      if (snapCust !== liveCust || snapJob !== liveJob) {
        jobMismatch++;
        if (mismatchDetails.length < 10) {
          mismatchDetails.push({
            oldR1,
            newR1,
            c0,
            snap: `${snapCust} | ${snapJob}`,
            live: `${liveCust} | ${liveJob}`,
          });
        }
      } else if (String(snapVals[oldR0]?.[c0] ?? "") !== String(liveVals[newR0]?.[c0] ?? "")) {
        valDiff++;
      }

      const targetKey = `${newR0}:${c0}`;
      mappedSnapNotes[targetKey] = mappedSnapNotes[targetKey]
        ? mergeNoteStrings(mappedSnapNotes[targetKey], rawNote)
        : String(rawNote);
    }

    // Merge live data-row notes (e.g. Incredibble 52:43, BTB 99:50)
    const mergedNotes = { ...mappedSnapNotes };
    let liveOnlyPreserved = 0;
    let mergedBothCount = 0;
    for (const [liveKey, liveNote] of Object.entries(liveDataNotes)) {
      if (!(liveKey in mergedNotes)) {
        liveOnlyPreserved++;
        mergedNotes[liveKey] = liveNote;
      } else if (mergedNotes[liveKey] !== liveNote) {
        mergedBothCount++;
        mergedNotes[liveKey] = mergeNoteStrings(mergedNotes[liveKey], liveNote);
      }
    }

    const mergedCount = Object.keys(mergedNotes).length;
    console.log(`\n----------------------------------------------------------------`);
    console.log(`Client: ${spec.clientName} (${clientRow.id})`);
    console.log(`Sheet: ${clientRow.client_sheet_id} | confSheetId=${confSheetId}`);
    console.log(`Drive version: liveBefore=${driveVersionBefore || "?"} | baseline=${baselineDriveVersion || "?"}`);
    console.log(
      `Notes summary: snapshot=${snapNoteCount}, shifted=${shiftedCount}, liveDataBefore=${Object.keys(liveDataNotes).length}, liveOnlyPreserved=${liveOnlyPreserved}, mergedBoth=${mergedBothCount}, finalMerged=${mergedCount}`
    );
    console.log(`Alignment verification: jobMismatch=${jobMismatch}, valDiff=${valDiff}`);

    if (jobMismatch > 0) {
      console.error("ALIGNMENT MISMATCH DETAILS:", JSON.stringify(mismatchDetails, null, 2));
      throw new Error(`Aborting ${spec.clientName}: ${jobMismatch} note row(s) do not match live job customer/name.`);
    }
    if (snapNoteCount < spec.expectedRestoredMin) {
      throw new Error(`Aborting ${spec.clientName}: expected >= ${spec.expectedRestoredMin} snapshot notes, found ${snapNoteCount}.`);
    }

    if (!apply) {
      return {
        clientName: spec.clientName,
        clientId: clientRow.id,
        mergedCount,
        applied: false,
        driveVersionBefore,
        baselineDriveVersion,
      };
    }

    // Build single-cell note update requests for r0 >= 1 only
    const noteRequests = [];
    for (const [key, noteText] of Object.entries(mergedNotes)) {
      const m = /^(\d+):(\d+)$/.exec(key);
      if (!m) continue;
      const r0 = Number(m[1]);
      const c0 = Number(m[2]);
      if (r0 < 1) continue;
      noteRequests.push({
        updateCells: {
          range: {
            sheetId: confSheetId,
            startRowIndex: r0,
            endRowIndex: r0 + 1,
            startColumnIndex: c0,
            endColumnIndex: c0 + 1,
          },
          rows: [{ values: [{ note: String(noteText) }] }],
          fields: "note",
        },
      });
    }

    const CHUNK_SIZE = 150;
    for (let i = 0; i < noteRequests.length; i += CHUNK_SIZE) {
      const chunk = noteRequests.slice(i, i + CHUNK_SIZE);
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: clientRow.client_sheet_id,
          requestBody: { requests: chunk },
        })
      );
    }
    console.log(`[APPLY] Wrote ${noteRequests.length} cell notes to Google Sheet Confirmed.`);

    const driveAfterRes = await withRetry(() =>
      drive.files.get({
        fileId: clientRow.client_sheet_id,
        fields: "version",
        supportsAllDrives: true,
      })
    );
    const driveVersionAfter = String(driveAfterRes?.data?.version ?? "");

    // Update Supabase pulse_client_tab_blueprints.notes_meta (preserving __* keys)
    const nextNotesMeta = {};
    for (const [k, v] of Object.entries(liveBp.notes_meta || {})) {
      if (k.startsWith("__")) nextNotesMeta[k] = v;
    }
    for (const [k, v] of Object.entries(mergedNotes)) {
      nextNotesMeta[k] = v;
    }

    const nowIso = new Date().toISOString();
    const { error: upBpErr } = await sb
      .from("pulse_client_tab_blueprints")
      .update({ notes_meta: nextNotesMeta, updated_at: nowIso })
      .eq("id", liveBp.id);
    if (upBpErr) {
      throw new Error(`Failed updating pulse_client_tab_blueprints for ${spec.clientName}: ${upBpErr.message}`);
    }

    // Reconcile restored notes into relational jobs tables (`pulse_jobs`, `pulse_job_invoices`,
    // `pulse_job_expenses`) and Phase 8 layout map (`pulse_sheet_bridge_layout_map`) without altering job values
    invalidateMasterEngineCache(spec.clientName, "client");
    invalidateClientNativeCalcCache(spec.clientName);
    const ctx = await resolveSupabaseSheetContext({ clientName: spec.clientName });
    const relRecords = await loadNativeClientTabRecordsBatch(ctx, ["Confirmed", "ConfCalcs"], {
      source: "db",
      valuesOnly: false,
      includeNotes: true,
    });
    const relConf = relRecords?.Confirmed;
    const relConfCalcs = relRecords?.ConfCalcs;
    if (!relConf?.values_grid?.length) {
      throw new Error(`Failed loading relational Confirmed grid for ${spec.clientName} before reconcile.`);
    }
    const combinedNotesForReconcile = {
      ...(relConf.notes_grid && typeof relConf.notes_grid === "object" ? relConf.notes_grid : {}),
      ...nextNotesMeta,
    };
    const reconcileSummary = await reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed"], {
      preloadedGrids: {
        Confirmed: {
          values_grid: relConf.values_grid,
          formulas_grid: relConf.formulas_grid,
          notes_grid: combinedNotesForReconcile,
        },
        ...(relConfCalcs ? { ConfCalcs: relConfCalcs } : {}),
      },
    });
    console.log(`[APPLY] Reconciled relational jobs & layout_map:`, JSON.stringify(reconcileSummary));

    // Update pulse_sheet_bridge_baselines (+ drive_version & client metadata if uncontested)
    let driveSynced = false;
    if (baselineRow && baselineRow.tabs && typeof baselineRow.tabs === "object") {
      const nextTabs = { ...baselineRow.tabs };
      const prevConfBase = nextTabs.Confirmed && typeof nextTabs.Confirmed === "object" ? nextTabs.Confirmed : {};
      nextTabs.Confirmed = {
        ...prevConfBase,
        notes: { ...mergedNotes },
      };
      const canAdvanceDriveVer = Boolean(
        driveVersionBefore &&
          baselineDriveVersion &&
          driveVersionBefore === baselineDriveVersion &&
          driveVersionAfter
      );
      const nextBaseUpdate = {
        tabs: nextTabs,
        updated_at: nowIso,
        ...(canAdvanceDriveVer ? { drive_version: driveVersionAfter } : {}),
      };
      const { error: upBaseErr } = await sb
        .from("pulse_sheet_bridge_baselines")
        .update(nextBaseUpdate)
        .eq("client_id", clientRow.id);
      if (upBaseErr) {
        throw new Error(`Failed updating pulse_sheet_bridge_baselines for ${spec.clientName}: ${upBaseErr.message}`);
      }

      if (canAdvanceDriveVer) {
        const prevMeta = clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
        const prevBridgeState =
          prevMeta.sheet_bridge_state && typeof prevMeta.sheet_bridge_state === "object"
            ? prevMeta.sheet_bridge_state
            : {};
        const nextMeta = {
          ...prevMeta,
          sheet_bridge_state: {
            ...prevBridgeState,
            lastSyncedDriveVersion: driveVersionAfter,
            lastPulseWrittenVersion: driveVersionAfter,
            lastOutboundAt: nowIso,
          },
        };
        const { error: upCliErr } = await sb
          .from("clients")
          .update({ metadata: nextMeta })
          .eq("id", clientRow.id);
        if (upCliErr) {
          throw new Error(`Failed updating clients.metadata for ${spec.clientName}: ${upCliErr.message}`);
        }
        driveSynced = true;
      } else {
        console.warn(
          `[APPLY] Left baseline drive_version untouched for ${spec.clientName} (before=${driveVersionBefore}, baseline=${baselineDriveVersion}) so bridge handles any external edit.`
        );
      }
    }

    // Invalidate local & cross-Lambda caches and verify cold relational projection read-back
    invalidateMasterEngineCache(spec.clientName, "client");
    invalidateClientNativeCalcCache(spec.clientName);
    await invalidatePmaClientCache(clientRow.client_sheet_id, clientRow.master_sheet_id || null, ["jobs", "invoices", "retainers", "views"]).catch(() => {});
    const bumpedRev = await bumpCrossInstanceTabRevision_(spec.clientName, "client", "Confirmed");

    // Read back and assert exact note counts in Google Sheets, blueprint, AND cold relational loadNativeClientTabRecordsBatch
    const [rbGridRes, { data: rbBp, error: rbBpErr }, coldRelMap] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: clientRow.client_sheet_id,
          ranges: ["Confirmed!A1:CT180"],
          includeGridData: true,
        })
      ),
      sb
        .from("pulse_client_tab_blueprints")
        .select("notes_meta")
        .eq("id", liveBp.id)
        .maybeSingle(),
      loadNativeClientTabRecordsBatch(ctx, ["Confirmed"], {
        source: "db",
        valuesOnly: false,
        includeNotes: true,
      }),
    ]);
    if (rbBpErr || !rbBp) {
      throw new Error(`Failed read-back verification from Supabase for ${spec.clientName}: ${rbBpErr?.message || "missing"}`);
    }
    const { liveDataNotes: rbSheetNotes } = extractGridValuesAndDataNotes(rbGridRes);
    const rbSheetCount = Object.keys(rbSheetNotes).length;
    const rbSbCount = Object.keys(rbBp.notes_meta || {}).filter((k) => !k.startsWith("__") && String(rbBp.notes_meta[k] ?? "").trim()).length;
    const coldNotesObj = coldRelMap?.Confirmed?.notes_grid || {};
    const rbColdRelCount = Object.keys(coldNotesObj).filter((k) => !k.startsWith("__") && Number(k.split(":")[0]) >= 1 && String(coldNotesObj[k] ?? "").trim()).length;

    console.log(
      `[VERIFY] Read-back ${spec.clientName}: sheetDataNotes=${rbSheetCount}, blueprintNotes=${rbSbCount}, coldRelationalNotes=${rbColdRelCount}, expected=${mergedCount}, tabRev=${bumpedRev}, driveVersion=${driveVersionAfter}, driveSynced=${driveSynced}`
    );
    if (rbSheetCount !== mergedCount || rbSbCount !== mergedCount || rbColdRelCount < mergedCount) {
      throw new Error(
        `Read-back count mismatch for ${spec.clientName}: expected=${mergedCount}, sheet=${rbSheetCount}, blueprint=${rbSbCount}, coldRel=${rbColdRelCount}`
      );
    }

    return {
      clientName: spec.clientName,
      clientId: clientRow.id,
      mergedCount,
      rbSheetCount,
      rbSbCount,
      rbColdRelCount,
      driveVersionBefore,
      driveVersionAfter,
      driveSynced,
      applied: true,
    };
  };

  if (!apply) {
    return executeForClient();
  }
  return withClientSheetBridgeLock(spec.clientName, executeForClient);
}

async function refreshParityMonitorState(sb, restoredResults) {
  const { data: stateRow, error: stateErr } = await sb
    .from("system_config")
    .select("value")
    .eq("key", "client_parity_monitor_state")
    .maybeSingle();
  if (stateErr || !stateRow?.value) {
    throw new Error(`Failed reading client_parity_monitor_state: ${stateErr?.message || "missing"}`);
  }

  const nextValue = structuredClone(stateRow.value);
  nextValue.baselines = nextValue.baselines && typeof nextValue.baselines === "object" ? nextValue.baselines : {};
  nextValue.clients = nextValue.clients && typeof nextValue.clients === "object" ? nextValue.clients : {};

  for (const res of restoredResults) {
    const name = res.clientName;
    const { count: liveConfirmedJobsCount, error: cntErr } = await sb
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", res.clientId)
      .eq("tab_type", "confirmed");
    if (cntErr) {
      throw new Error(`Failed counting confirmed jobs for ${name}: ${cntErr.message}`);
    }

    const prevBase = nextValue.baselines[name] && typeof nextValue.baselines[name] === "object"
      ? nextValue.baselines[name]
      : {};
    nextValue.baselines[name] = {
      ...prevBase,
      confirmedNotesCount: res.mergedCount,
      confirmedJobsCount: Number(liveConfirmedJobsCount ?? prevBase.confirmedJobsCount ?? 0),
    };

    const existingAlert = nextValue.clients[name];
    if (existingAlert) {
      const samples = Array.isArray(existingAlert.sampleMismatches) ? existingAlert.sampleMismatches : [];
      const resolvedCells = new Set(["confirmedNotesCount", ...(name === "Beyond the Blueprint" ? ["confirmedJobsCount"] : [])]);
      const nonResolved = samples.filter((m) => !(m?.tab === "Anomaly guard" && resolvedCells.has(m?.cell)));
      if (nonResolved.length === 0 && samples.length > 0 && Number(existingAlert.dashboardMismatchCount || 0) === 0 && Number(existingAlert.cashMismatchCount || 0) === 0) {
        delete nextValue.clients[name];
      }
    }
    console.log(
      `[PARITY STATE] ${name}: baseline confirmedNotesCount=${nextValue.baselines[name].confirmedNotesCount}, confirmedJobsCount=${nextValue.baselines[name].confirmedJobsCount}, alertCleared=${!nextValue.clients[name]}`
    );
  }

  const mismatchCount = Object.keys(nextValue.clients).length;
  nextValue.mismatchClientsCount = mismatchCount;
  if (typeof nextValue.clientsChecked === "number") {
    nextValue.matchedClientsCount = Math.max(0, nextValue.clientsChecked - mismatchCount);
  }

  const { error: upErr } = await sb.from("system_config").upsert({
    key: "client_parity_monitor_state",
    value: nextValue,
    description: "Hourly Dashboard, Cashflow, and zero-grid health/parity monitor state",
    updated_by: "System (Notes Restore)",
  });
  if (upErr) {
    throw new Error(`Failed updating client_parity_monitor_state: ${upErr.message}`);
  }
}

async function main() {
  const { clientArg, apply, skipParityState } = parseCliArgs(process.argv);
  const targets =
    clientArg.toLowerCase() === "all"
      ? [SNAPSHOT_SPECS.incredibble, SNAPSHOT_SPECS["beyond the blueprint"]]
      : [SNAPSHOT_SPECS[clientArg.toLowerCase()]].filter(Boolean);
  if (targets.length === 0) {
    console.error('Usage: node --env-file=.env.local scripts/restore-confirmed-notes-from-snapshot.mjs [--client "all"|"Incredibble"|"Beyond the Blueprint"] [--dry-run|--apply] [--skip-parity-state]');
    process.exit(1);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) throw new Error("Missing Supabase credentials.");

  const sb = createClient(supabaseUrl, serviceKey);
  const { sheets, drive } = getDirectGoogleClients();

  console.log(`================================================================`);
  console.log(`Confirmed Notes Restore (${apply ? "LIVE APPLY" : "DRY-RUN PREVIEW"})`);
  console.log(`================================================================`);

  const results = [];
  for (const spec of targets) {
    results.push(await restoreClientNotes({ sb, sheets, drive, spec, apply }));
  }

  if (apply && !skipParityState) {
    await refreshParityMonitorState(sb, results);
  }

  if (!apply) {
    console.log(`\n[DRY-RUN] No writes were performed. Re-run with --apply to restore notes and refresh parity state.`);
  } else {
    console.log(`\n[APPLY] Completed notes restore and verification cleanly.`);
  }
}

main()
  .catch((err) => {
    console.error("NOTES RESTORE FAILED:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (redisClient?.isOpen) {
      await redisClient.quit().catch(() => {});
    }
    process.exit(process.exitCode || 0);
  });
