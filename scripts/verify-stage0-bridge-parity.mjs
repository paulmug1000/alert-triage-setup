/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 0: READ-ONLY BRIDGE PARITY ORACLE
 * ============================================================================
 * 100% read-only verification comparing Stage 0 `direct_sql` relational Bridge
 * projection & 3-way merge diffs against the legacy `getOrLoadVirtualTabGrid_`
 * path across every synced Client Sheet tab + headline tabs (`Dashboard`,
 * `Year0Data`, `Cash`). Exits 0 only with zero diffs across all checked tenants.
 *
 * Usage:
 *   node scripts/verify-stage0-bridge-parity.mjs --client APPTEST --client "Orinoco Communications"
 *   node scripts/verify-stage0-bridge-parity.mjs --all-active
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
  const opts = { clients: [], allActive: false, skipLiveSheet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all-active") opts.allActive = true;
    else if (a === "--skip-live-sheet") opts.skipLiveSheet = true;
    else if (a === "--client" && argv[i + 1]) opts.clients.push(argv[++i]);
  }
  return opts;
}

function isClientActive_(c) {
  const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  return !["inactive", "archived", "suspended"].includes(st);
}

function summarizeMergeChanges_(arr = [], fields = ["tabName", "cellA1", "from", "to", "isFormula"]) {
  return (arr || []).map((it) => {
    const out = {};
    for (const f of fields) out[f] = it?.[f] ?? "";
    return out;
  });
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin },
    {
      resolveSupabaseSheetContext,
      getOrLoadVirtualTabGrid_,
      isVirtualSupabaseSheetId,
      colIdx0ToLetter,
    },
    { getPrimaryRawGoogleClients },
    {
      BRIDGE_ALL_SYNCED_TABS,
      BRIDGE_NOTE_TABS,
      areBridgeCellsEquivalent,
      isBridgeTextOnlyCell_,
      isCellInEditableBridgePosition,
      isCoordWithinFetchedNoteBounds_,
      computeThreeWayTabMerge,
      detectOutboundRowShiftHazard_,
      loadBaselineRecord_,
      fetchRealSheetTabsAndNotes_,
      findLastActiveJobRowCount_,
      loadExternallyLinkedCellsByTab_,
      loadFormulaOverridesByTab_,
    },
    {
      projectRelationalTabsForBridge,
      compareBridgeProjectedEditableCells,
    },
    { redisClient },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/sheetsClient.js"),
    import("../services/clientSheetBridgeService.js"),
    import("../services/sheetBridge/sheetBridgeProjector.js"),
    import("../services/redisClient.js"),
  ]);

  try {
    const sb = getSupabaseAdmin();
    if (!sb) throw new Error("Supabase admin client unavailable.");

    const { data: allClients, error } = await sb
      .from("clients")
      .select("id, client_name, status, client_mode, client_sheet_id, metadata")
      .order("client_name", { ascending: true });
    if (error) throw new Error(`Failed listing clients: ${error.message}`);

    let targetClients = [];
    if (opts.clients.length > 0) {
      for (const q of opts.clients) {
        const cq = q.trim().toLowerCase();
        const exact = (allClients || []).find((c) => c.client_name.toLowerCase() === cq);
        const partial = exact ? [exact] : (allClients || []).filter((c) => c.client_name.toLowerCase().includes(cq));
        if (partial.length === 0) throw new Error(`Client "${q}" not found.`);
        if (partial.length > 1) throw new Error(`Ambiguous client filter "${q}".`);
        if (!targetClients.some((t) => t.id === partial[0].id)) targetClients.push(partial[0]);
      }
    } else {
      targetClients = (allClients || []).filter(isClientActive_);
    }

    const { rawSheets } = getPrimaryRawGoogleClients();
    const ALL_PROJECTION_TABS = [...BRIDGE_ALL_SYNCED_TABS, "OutgNotes", "Dashboard", "Year0Data"];
    const HEADLINE_CHECK_TABS = ["Dashboard", "Year0Data", "Cash"];

    const reportRows = [];
    let totalMismatchClients = 0;

    for (const c of targetClients) {
      const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name });
      if (!ctx?.clientId) {
        reportRows.push({
          client: c.client_name,
          projDiffs: -1,
          headlineDiffs: -1,
          mergeDiffs: -1,
          status: "FAIL (missing ctx)",
        });
        totalMismatchClients++;
        continue;
      }

      const legacyByTab = Object.create(null);
      for (const tName of ALL_PROJECTION_TABS) {
        legacyByTab[tName] = await getOrLoadVirtualTabGrid_(ctx, "client", tName, rawSheets, {
          includeNotes: true,
        }).catch(() => null);
      }

      const fallbackDeliveredD81 = legacyByTab.Delivered?.values_grid?.[80]?.[3];
      const directByTab = await projectRelationalTabsForBridge(ctx, ALL_PROJECTION_TABS, {
        includeNotes: true,
        valuesOnly: false,
        bypassCache: true,
        fallbackDeliveredD81,
      });

      const projDiffs = [];
      for (const tName of [...BRIDGE_ALL_SYNCED_TABS, "OutgNotes"]) {
        if (!legacyByTab[tName] && !directByTab[tName]) continue;
        const tabDiffs = compareBridgeProjectedEditableCells(tName, legacyByTab[tName], directByTab[tName], {
          isEditableCellFn: isCellInEditableBridgePosition,
          areEquivalentFn: areBridgeCellsEquivalent,
          isTextOnlyCellFn: isBridgeTextOnlyCell_,
          isWithinNoteBoundsFn: (t, r0, c0) => isCoordWithinFetchedNoteBounds_(t, r0, c0, null),
          noteTabs: BRIDGE_NOTE_TABS,
          colToLetterFn: colIdx0ToLetter,
        });
        if (tabDiffs.length > 0) projDiffs.push(...tabDiffs.slice(0, 5));
      }

      const headlineDiffs = [];
      for (const hTab of HEADLINE_CHECK_TABS) {
        const lVals = legacyByTab[hTab]?.values_grid || [];
        const dVals = directByTab[hTab]?.values_grid || [];
        const maxR = hTab === "Cash" ? 76 : 34;
        const maxC = hTab === "Year0Data" ? 20 : hTab === "Cash" ? 37 : 50;
        const minC = hTab === "Cash" ? 1 : 6;
        for (let r = 3; r < Math.min(maxR, Math.max(lVals.length, dVals.length)); r++) {
          for (let col = minC; col < maxC; col++) {
            const lv = lVals[r]?.[col] ?? "";
            const dv = dVals[r]?.[col] ?? "";
            if (!areBridgeCellsEquivalent(lv, dv)) {
              headlineDiffs.push({
                tabName: hTab,
                cellA1: `${colIdx0ToLetter(col)}${r + 1}`,
                legacy: lv,
                direct: dv,
              });
              if (headlineDiffs.length >= 10) break;
            }
          }
          if (headlineDiffs.length >= 10) break;
        }
      }

      const mergeDiffs = [];
      const bMode = String(c.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
      const hasRealSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
      if (!opts.skipLiveSheet && rawSheets && (bMode === "live" || bMode === "dry_run") && hasRealSheet) {
        const baseline = await loadBaselineRecord_(sb, ctx);
        const [sheetBundle, extLinksByTab, formulaOverridesByTab] = await Promise.all([
          fetchRealSheetTabsAndNotes_(rawSheets, c.client_sheet_id, [...BRIDGE_ALL_SYNCED_TABS, "OutgNotes"], {
            minRowHorizonByTab: {
              Confirmed: Math.max(
                findLastActiveJobRowCount_(legacyByTab.Confirmed?.values_grid || []),
                findLastActiveJobRowCount_(directByTab.Confirmed?.values_grid || []),
                findLastActiveJobRowCount_(baseline.tabs?.Confirmed?.values || [])
              ),
              Pipeline: Math.max(
                findLastActiveJobRowCount_(legacyByTab.Pipeline?.values_grid || []),
                findLastActiveJobRowCount_(directByTab.Pipeline?.values_grid || []),
                findLastActiveJobRowCount_(baseline.tabs?.Pipeline?.values || [])
              ),
            },
          }),
          loadExternallyLinkedCellsByTab_(sb, ctx.clientId),
          loadFormulaOverridesByTab_(sb, ctx.clientId),
        ]);

        for (const tName of BRIDGE_ALL_SYNCED_TABS) {
          const sheetTab = sheetBundle?.resultByTab?.[tName];
          const lRec = legacyByTab[tName];
          const dRec = directByTab[tName];
          if (!sheetTab || !lRec || !dRec) continue;

          const hasBase = Boolean(baseline.tabs && Array.isArray(baseline.tabs[tName]?.values));
          const baseTab = hasBase
            ? baseline.tabs[tName]
            : { values: sheetTab.values || [], notes: sheetTab.notes || {}, noteBoundsVersion: 3 };
          const commonOpts = {
            tabName: tName,
            baselineValues: baseTab.values,
            baselineNotes: baseTab.notes,
            sheetValues: sheetTab.values,
            sheetFormulas: sheetTab.formulas,
            sheetNotes: sheetTab.notes,
            applyOutboundToBaseline: bMode === "live",
            allowInbound: hasBase,
            supportsNotesOverride: sheetBundle?.notesFetchFailed ? false : null,
            fetchedNoteBounds: sheetBundle?.fetchedNoteBoundsByTab || null,
            maxRowBound: sheetTab.scannedRowLimit || null,
            baselineNoteBoundsVersion: Number(baseTab.noteBoundsVersion || baseline.noteBoundsVersion || 1),
            externallyLinkedCells: extLinksByTab[tName]?.size ? extLinksByTab[tName] : null,
            formulaOverrideCells: formulaOverridesByTab[tName]?.size ? formulaOverridesByTab[tName] : null,
          };

          const mLegacy = computeThreeWayTabMerge({
            ...commonOpts,
            supaValues: lRec.values_grid || [],
            supaFormulas: lRec.formulas_grid || lRec.values_grid || [],
            supaNotes: lRec.notes_grid || {},
            directRelationalProjection: false,
          });
          const mDirect = computeThreeWayTabMerge({
            ...commonOpts,
            supaValues: dRec.values_grid || [],
            supaFormulas: dRec.formulas_grid || dRec.values_grid || [],
            supaNotes: dRec.notes_grid || {},
            directRelationalProjection: true,
          });

          const hLegacy = detectOutboundRowShiftHazard_(tName, {
            outboundCellChanges: mLegacy.outboundCellChanges,
            formulaCellsProtectedCount: mLegacy.formulaCellsProtectedCount,
            supaValues: lRec.values_grid || [],
            sheetValues: sheetTab.values || [],
            supaNotes: lRec.notes_grid || null,
            sheetNotes: sheetTab.notes || null,
          });
          const hDirect = detectOutboundRowShiftHazard_(tName, {
            outboundCellChanges: mDirect.outboundCellChanges,
            formulaCellsProtectedCount: mDirect.formulaCellsProtectedCount,
            supaValues: dRec.values_grid || [],
            sheetValues: sheetTab.values || [],
            supaNotes: dRec.notes_grid || null,
            sheetNotes: sheetTab.notes || null,
          });

          const checks = [
            ["inboundCellChanges", summarizeMergeChanges_(mLegacy.inboundCellChanges), summarizeMergeChanges_(mDirect.inboundCellChanges)],
            ["outboundCellChanges", summarizeMergeChanges_(mLegacy.outboundCellChanges), summarizeMergeChanges_(mDirect.outboundCellChanges)],
            ["inboundNoteChanges", summarizeMergeChanges_(mLegacy.inboundNoteChanges, ["tabName", "cellA1", "from", "to"]), summarizeMergeChanges_(mDirect.inboundNoteChanges, ["tabName", "cellA1", "from", "to"])],
            ["outboundNoteChanges", summarizeMergeChanges_(mLegacy.outboundNoteChanges, ["tabName", "cellA1", "from", "to"]), summarizeMergeChanges_(mDirect.outboundNoteChanges, ["tabName", "cellA1", "from", "to"])],
            ["conflicts", mLegacy.conflicts, mDirect.conflicts],
            ["hazardTripped", hLegacy.tripped, hDirect.tripped],
          ];
          for (const [label, lv, dv] of checks) {
            if (JSON.stringify(lv) !== JSON.stringify(dv)) {
              mergeDiffs.push({ tabName: tName, field: label, legacy: lv, direct: dv });
            }
          }
        }
      }

      const clientMismatchCount = projDiffs.length + headlineDiffs.length + mergeDiffs.length;
      if (clientMismatchCount > 0) {
        totalMismatchClients++;
        console.error(`\n[MISMATCH] ${c.client_name}:`, JSON.stringify({ projDiffs, headlineDiffs, mergeDiffs }, null, 2));
      }
      reportRows.push({
        client: c.client_name,
        codec: ctx.bridgeCodecMode || "legacy_virtual",
        projDiffs: projDiffs.length,
        headlineDiffs: headlineDiffs.length,
        mergeDiffs: mergeDiffs.length,
        status: clientMismatchCount === 0 ? "PASS" : "FAIL",
      });
    }

    console.table(reportRows);
    if (totalMismatchClients > 0) {
      throw new Error(`Stage 0 bridge parity failed on ${totalMismatchClients} client(s).`);
    }
    console.log(`Stage 0 Bridge Parity PASSED across ${reportRows.length} client(s).`);
  } finally {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch { }
  }
}

run().catch((err) => {
  console.error("[verify-stage0-bridge-parity] Error:", err?.message || err);
  process.exit(1);
});
