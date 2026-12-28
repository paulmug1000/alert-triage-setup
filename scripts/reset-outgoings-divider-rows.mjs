#!/usr/bin/env node
/**
 * Reset thin / shaded Google Sheet divider rows in Outgoings!13:110 back to
 * standard unformatted normal-height rows (defaults to --dry-run; pass --apply
 * to write to Google Sheets).
 *
 * Usage:
 *   node --env-file=.env.local scripts/reset-outgoings-divider-rows.mjs --client="Eleven"
 *   node --env-file=.env.local scripts/reset-outgoings-divider-rows.mjs --client="Eleven" --apply
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../services/supabaseClient.js";
import { getPrimaryRawGoogleClients } from "../services/sheetsClient.js";
import { escapeIlikeExact } from "../utils/helpers.js";

const ROW_START = 13;
const ROW_END = 110;
const TOTAL_ROW_COUNT = ROW_END - ROW_START + 1;

// Columns A..D (0..3) + monthly input blocks G..S (6..18), V..AH (21..33), AK..AV (36..47).
// Excludes Col E (4, default '100%' delivery %) and formula total columns T (19) and AI (34).
const DATA_COL_INDICES = [
  0, 1, 2, 3,
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
];

function parseCliArgs(argv) {
  const args = {
    client: "",
    apply: false,
    dryRun: true,
  };
  for (const raw of argv) {
    if (raw === "--apply") {
      args.apply = true;
      args.dryRun = false;
    } else if (raw === "--dry-run") {
      args.apply = false;
      args.dryRun = true;
    } else if (raw.startsWith("--client=")) {
      args.client = raw.slice("--client=".length).trim().replace(/^["']|["']$/g, "");
    }
  }
  return args;
}

function hasCellContent(cell) {
  if (!cell || typeof cell !== "object") return false;
  if (String(cell.formattedValue ?? "").trim() !== "") return true;
  if (String(cell.note ?? "").trim() !== "") return true;
  const uev = cell.userEnteredValue;
  if (uev && typeof uev === "object" && Object.keys(uev).length > 0) {
    if (String(uev.stringValue ?? "").trim() !== "") return true;
    if (String(uev.formulaValue ?? "").trim() !== "") return true;
    if (uev.numberValue !== undefined && uev.numberValue !== null) return true;
    if (uev.boolValue !== undefined && uev.boolValue !== null) return true;
  }
  return false;
}

function isEmptyDataRow(values = []) {
  for (const idx of DATA_COL_INDICES) {
    if (hasCellContent(values[idx])) return false;
  }
  if (String(values[4]?.note ?? "").trim() !== "") return false;
  return true;
}

function isGreyBackground(bg) {
  if (!bg || typeof bg !== "object") return false;
  const r = Number(bg.red ?? 0);
  const g = Number(bg.green ?? 0);
  const b = Number(bg.blue ?? 0);
  if (![r, g, b].every(Number.isFinite)) return false;
  return Math.abs(r - g) < 0.03 && Math.abs(g - b) < 0.03 && r > 0.5 && r < 0.9;
}

function formatRgbPreview(bg) {
  if (!bg || typeof bg !== "object") return "default";
  const r = Math.round(Number(bg.red ?? 0) * 255);
  const g = Math.round(Number(bg.green ?? 0) * 255);
  const b = Math.round(Number(bg.blue ?? 0) * 255);
  return `rgb(${r},${g},${b})`;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.client) {
    console.error("Error: --client=\"<Client Name>\" is required.");
    process.exit(1);
  }
  if (!isSupabaseConfigured()) {
    console.error("Error: Supabase environment variables are not configured.");
    process.exit(1);
  }

  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) {
    console.error("Error: Google Service Account client is not configured.");
    process.exit(1);
  }

  const sb = getSupabaseAdmin();
  const { data: clients, error: clientErr } = await sb
    .from("clients")
    .select("id, client_name, client_sheet_id")
    .ilike("client_name", escapeIlikeExact(args.client))
    .limit(5);

  if (clientErr) {
    console.error("Error querying clients:", clientErr.message);
    process.exit(1);
  }

  const clientRow =
    (clients || []).find((c) => String(c.client_name || "").trim().toLowerCase() === args.client.toLowerCase()) ||
    clients?.[0];

  if (!clientRow || !clientRow.client_sheet_id) {
    console.error(`Error: Client "${args.client}" or its client_sheet_id was not found.`);
    process.exit(1);
  }

  const spreadsheetId = clientRow.client_sheet_id;
  console.log(`Mode: ${args.apply ? "APPLY (LIVE WRITE)" : "DRY-RUN (READ-ONLY)"}`);
  console.log(`Client: ${clientRow.client_name} (${clientRow.id}) | Sheet: ${spreadsheetId}`);

  const gridResp = await rawSheets.spreadsheets.get({
    spreadsheetId,
    ranges: [`Outgoings!A${ROW_START}:AV${ROW_END}`],
    includeGridData: true,
    fields:
      "sheets(properties(sheetId,title),data(rowMetadata(pixelSize),rowData(values(userEnteredValue,formattedValue,note,userEnteredFormat(backgroundColor,textFormat(bold))))))",
  });

  const outSheet = (gridResp?.data?.sheets || []).find((s) => s?.properties?.title === "Outgoings") || gridResp?.data?.sheets?.[0];
  const sheetId = outSheet?.properties?.sheetId;
  const gridData = outSheet?.data?.[0];
  const rowMetadata = gridData?.rowMetadata || [];
  const rowData = gridData?.rowData || [];

  if (sheetId === undefined || sheetId === null) {
    console.error("Error: Could not resolve Outgoings sheetId.");
    process.exit(1);
  }

  let templateRow = null;
  const targetRows = [];

  for (let i = 0; i < TOTAL_ROW_COUNT; i++) {
    const rowNum = ROW_START + i;
    const pixelSize = Number(rowMetadata[i]?.pixelSize ?? 21);
    const values = rowData[i]?.values || [];
    if (!isEmptyDataRow(values)) continue;

    const colABold = Boolean(values[0]?.userEnteredFormat?.textFormat?.bold);
    const colGBg = values[6]?.userEnteredFormat?.backgroundColor || null;
    const colABg = values[0]?.userEnteredFormat?.backgroundColor || null;
    const greyColG = isGreyBackground(colGBg);
    const greyColA = isGreyBackground(colABg);

    if (pixelSize < 15 || greyColG || greyColA) {
      targetRows.push({
        rowNum,
        rowIndex0: rowNum - 1,
        pixelSize,
        colABold,
        colGBg: formatRgbPreview(colGBg),
      });
    } else if (!templateRow && pixelSize >= 20 && !colABold && !greyColG && !greyColA) {
      templateRow = {
        rowNum,
        rowIndex0: rowNum - 1,
        pixelSize,
      };
    }
  }

  if (!templateRow) {
    console.error("Error: No clean empty template row found in Outgoings!13:110.");
    process.exit(1);
  }

  console.log(`Clean format template row: Row ${templateRow.rowNum} (pixelSize=${templateRow.pixelSize})`);
  console.log(`Matched divider rows (${targetRows.length}): ${targetRows.map((r) => r.rowNum).join(", ") || "none"}`);
  for (const r of targetRows) {
    console.log(`  - Row ${r.rowNum}: pixelSize=${r.pixelSize}, colABold=${r.colABold}, colGFill=${r.colGBg}`);
  }

  if (targetRows.length === 0) {
    console.log("Nothing to update.");
    return;
  }

  if (!args.apply) {
    console.log("Dry-run complete. Re-run with --apply to reset these rows.");
    return;
  }

  const requests = [];
  for (const r of targetRows) {
    requests.push({
      copyPaste: {
        source: {
          sheetId,
          startRowIndex: templateRow.rowIndex0,
          endRowIndex: templateRow.rowIndex0 + 1,
          startColumnIndex: 0,
          endColumnIndex: 48,
        },
        destination: {
          sheetId,
          startRowIndex: r.rowIndex0,
          endRowIndex: r.rowIndex0 + 1,
          startColumnIndex: 0,
          endColumnIndex: 48,
        },
        pasteType: "PASTE_FORMAT",
        pasteOrientation: "NORMAL",
      },
    });
    requests.push({
      updateDimensionProperties: {
        range: {
          sheetId,
          dimension: "ROWS",
          startIndex: r.rowIndex0,
          endIndex: r.rowIndex0 + 1,
        },
        properties: {
          pixelSize: 20,
        },
        fields: "pixelSize",
      },
    });
  }

  await rawSheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests },
  });

  console.log(`Applied ${requests.length} batchUpdate requests across ${targetRows.length} divider rows.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Unhandled error:", err);
    process.exit(1);
  });
