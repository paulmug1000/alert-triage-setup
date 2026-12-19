/**
 * ============================================================================
 * GOOGLE SHEET BRIDGE OUTBOUND-ONLY TAB PROTECTION SERVICE
 * ============================================================================
 * Ensures all outbound-only Bridge tabs (`KeyInfo`, `Budget`, `Delivered`, `Cash`)
 * carry non-destructive Google Sheets protections:
 *   1) Hard restriction (`warningOnly: false`) limiting writes on those tabs to
 *      Pulse service/owner accounts (preserving `Delivered!A5` editable so users
 *      can still pick their reporting month on Beyond the Blueprint).
 *   2) Explicit warning banner (`warningOnly: true`) covering the synced range
 *      so even owners/admins see an accidental-edit confirmation prompt if they
 *      type in Google Sheets directly.
 *
 * Designed to be 100% idempotent and safe to re-run without removing existing
 * sheet protections.
 * ============================================================================
 */

import { withRetry } from "../sheetsClient.js";
import { BRIDGE_OUTBOUND_ONLY_TABS } from "../clientSheetBridgeService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: sheetBridgeProtectionService.js must never run in browser code.");
}

export const PULSE_OUTBOUND_PROTECTION_PREFIX = "[Pulse] Outbound-only";
export const PULSE_SERVICE_ACCOUNT_EMAIL = "alert-triage-backend@automation-commander.iam.gserviceaccount.com";
export const DEFAULT_OUTBOUND_PROTECTION_EDITORS = [
  PULSE_SERVICE_ACCOUNT_EMAIL,
  "paul@gothrive.uk",
  "pulse@pulsedashboard.co.uk",
];

function isWholeSheetRange_(range, sheetId) {
  return Boolean(
    range &&
      range.sheetId === sheetId &&
      range.startRowIndex === undefined &&
      range.endRowIndex === undefined &&
      range.startColumnIndex === undefined &&
      range.endColumnIndex === undefined
  );
}

function hasServiceAccountEditor_(protection) {
  const users = Array.isArray(protection?.editors?.users) ? protection.editors.users : [];
  return users.some((u) => String(u || "").trim().toLowerCase() === PULSE_SERVICE_ACCOUNT_EMAIL);
}

function coversCellA5Unprotected_(protection, sheetId) {
  const ranges = Array.isArray(protection?.unprotectedRanges) ? protection.unprotectedRanges : [];
  return ranges.some(
    (r) =>
      r &&
      (r.sheetId === undefined || r.sheetId === sheetId) &&
      Number(r.startRowIndex) <= 4 &&
      Number(r.endRowIndex) >= 5 &&
      Number(r.startColumnIndex) <= 0 &&
      Number(r.endColumnIndex) >= 1
  );
}

function hasWarningOverlay_(existingProtections = []) {
  return existingProtections.some(
    (p) =>
      p?.warningOnly === true &&
      String(p?.description || "").startsWith(PULSE_OUTBOUND_PROTECTION_PREFIX)
  );
}

/**
 * Pure planner returning missing `{ addProtectedRange: { protectedRange } }`
 * requests for outbound-only Bridge tabs present in `sheetsMeta`.
 */
export function planOutboundTabProtectionRequests_(sheetsMeta = [], options = {}) {
  const targetTabs = new Set(
    Array.isArray(options.targetTabs) && options.targetTabs.length > 0
      ? options.targetTabs
      : BRIDGE_OUTBOUND_ONLY_TABS
  );
  const editors =
    Array.isArray(options.editors) && options.editors.length > 0
      ? options.editors
      : DEFAULT_OUTBOUND_PROTECTION_EDITORS;

  const requests = [];
  const tabSummaries = [];

  for (const sheet of Array.isArray(sheetsMeta) ? sheetsMeta : []) {
    const title = String(sheet?.properties?.title || "");
    if (!targetTabs.has(title)) continue;

    const sheetId = sheet?.properties?.sheetId;
    if (!Number.isInteger(sheetId)) continue;

    const rowCount = Number(sheet?.properties?.gridProperties?.rowCount) || 1000;
    const colCount = Number(sheet?.properties?.gridProperties?.columnCount) || 50;
    const existing = Array.isArray(sheet?.protectedRanges) ? sheet.protectedRanges : [];

    const hasHardWholeSheet = existing.some(
      (p) =>
        !p?.warningOnly &&
        isWholeSheetRange_(p?.range, sheetId) &&
        hasServiceAccountEditor_(p) &&
        (!Array.isArray(p?.unprotectedRanges) || p.unprotectedRanges.length === 0)
    );
    const hasHardDelivered = existing.some(
      (p) =>
        !p?.warningOnly &&
        isWholeSheetRange_(p?.range, sheetId) &&
        hasServiceAccountEditor_(p) &&
        coversCellA5Unprotected_(p, sheetId)
    );
    const hasWarn = hasWarningOverlay_(existing);

    const added = [];

    if (title === "Budget") {
      if (options.hideBudgetTab !== false && sheet?.properties?.hidden !== true) {
        requests.push({
          updateSheetProperties: {
            properties: { sheetId, hidden: true },
            fields: "hidden",
          },
        });
        added.push("hidden_tab");
      }
      if (!hasHardWholeSheet) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: { sheetId },
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (Budget) — restricted to Pulse`,
              warningOnly: false,
              editors: { users: editors },
            },
          },
        });
        added.push("hard_whole_sheet");
      }
      if (!hasWarn) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: {
                sheetId,
                startRowIndex: 0,
                endRowIndex: Math.min(255, Math.max(1, rowCount - 1)),
                startColumnIndex: 0,
                endColumnIndex: Math.min(77, Math.max(1, colCount - 1)),
              },
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (Budget) — managed in Pulse PMA; edits here are not synced back`,
              warningOnly: true,
            },
          },
        });
        added.push("warning_overlay");
      }
    } else if (title === "KeyInfo") {
      if (!hasHardWholeSheet) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: { sheetId },
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (KeyInfo) — restricted to Pulse`,
              warningOnly: false,
              editors: { users: editors },
            },
          },
        });
        added.push("hard_whole_sheet");
      }
      if (!hasWarn) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: {
                sheetId,
                startRowIndex: 0,
                endRowIndex: Math.min(200, Math.max(1, rowCount - 1)),
                startColumnIndex: 0,
                endColumnIndex: Math.min(50, Math.max(1, colCount - 1)),
              },
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (KeyInfo) — managed in Pulse; edits here are not synced back`,
              warningOnly: true,
            },
          },
        });
        added.push("warning_overlay");
      }
    } else if (title === "Cash") {
      // Cash keeps its existing visibility (`hidden` untouched) with hard service-account protection + warning overlay.
      // Google Sheets permits only one whole-sheet protectedRange per tab, so upgrade any legacy protection that
      // still has `unprotectedRanges` carving out old adjustment rows via `updateProtectedRange`.
      const existingHardWholeSheetWithExceptions = existing.find(
        (p) =>
          !p?.warningOnly &&
          isWholeSheetRange_(p?.range, sheetId) &&
          Number.isInteger(p?.protectedRangeId) &&
          Array.isArray(p?.unprotectedRanges) &&
          p.unprotectedRanges.length > 0
      );
      if (!hasHardWholeSheet) {
        if (existingHardWholeSheetWithExceptions) {
          const alreadyHasSa = hasServiceAccountEditor_(existingHardWholeSheetWithExceptions);
          requests.push({
            updateProtectedRange: {
              protectedRange: {
                protectedRangeId: existingHardWholeSheetWithExceptions.protectedRangeId,
                range: { sheetId },
                unprotectedRanges: [],
                description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (Cash) — outbound from Pulse`,
                warningOnly: false,
                ...(alreadyHasSa ? {} : { editors: { users: editors } }),
              },
              fields: alreadyHasSa
                ? "unprotectedRanges,description,warningOnly"
                : "unprotectedRanges,description,warningOnly,editors.users",
            },
          });
          added.push("update_hard_whole_sheet");
        } else {
          requests.push({
            addProtectedRange: {
              protectedRange: {
                range: { sheetId },
                description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (Cash) — outbound from Pulse`,
                warningOnly: false,
                editors: { users: editors },
              },
            },
          });
          added.push("hard_whole_sheet");
        }
      }
      if (!hasWarn) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: {
                sheetId,
                startRowIndex: 0,
                endRowIndex: Math.min(80, Math.max(1, rowCount - 1)),
                startColumnIndex: 0,
                endColumnIndex: Math.min(54, Math.max(1, colCount - 1)),
              },
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (Cash) — managed in Pulse; edits here are not synced back`,
              warningOnly: true,
            },
          },
        });
        added.push("warning_overlay");
      }
    } else if (title === "Delivered") {
      if (!hasHardDelivered) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: { sheetId },
              unprotectedRanges: [
                {
                  sheetId,
                  startRowIndex: 4,
                  endRowIndex: 5,
                  startColumnIndex: 0,
                  endColumnIndex: 1,
                },
              ],
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} tab (Delivered) — managed by Pulse (A5 month selector remains editable)`,
              warningOnly: false,
              editors: { users: editors },
            },
          },
        });
        added.push("hard_delivered_except_A5");
      }
      if (!hasWarn) {
        requests.push({
          addProtectedRange: {
            protectedRange: {
              range: {
                sheetId,
                startRowIndex: 80,
                endRowIndex: 81,
                startColumnIndex: 3,
                endColumnIndex: 4,
              },
              description: `${PULSE_OUTBOUND_PROTECTION_PREFIX} cell (Delivered!D81) — synced from CRM by Pulse`,
              warningOnly: true,
            },
          },
        });
        added.push("warning_D81");
      }
    }

    tabSummaries.push({
      tab: title,
      sheetId,
      existingCount: existing.length,
      added,
    });
  }

  return { requests, tabSummaries };
}

/**
 * Inspects a live Google Sheet and idempotently adds any missing outbound-only
 * tab protections (`KeyInfo`, `Budget`, `Delivered`).
 */
export async function ensureOutboundOnlyTabProtections(
  rawSheets,
  spreadsheetId,
  { dryRun = false, targetTabs = BRIDGE_OUTBOUND_ONLY_TABS, hideBudgetTab = true } = {}
) {
  if (!rawSheets?.spreadsheets?.get || !rawSheets?.spreadsheets?.batchUpdate) {
    throw new Error("rawSheets Google Sheets client is required.");
  }
  const cleanId = String(spreadsheetId || "").trim();
  if (!cleanId) {
    throw new Error("spreadsheetId is required.");
  }

  const metaRes = await withRetry(() =>
    rawSheets.spreadsheets.get({
      spreadsheetId: cleanId,
      fields: "properties.title,sheets(properties(sheetId,title,hidden,gridProperties),protectedRanges)",
    })
  );

  const title = metaRes?.data?.properties?.title || "";
  const sheetsMeta = metaRes?.data?.sheets || [];
  const { requests, tabSummaries } = planOutboundTabProtectionRequests_(sheetsMeta, { targetTabs, hideBudgetTab });

  if (!dryRun && requests.length > 0) {
    await withRetry(() =>
      rawSheets.spreadsheets.batchUpdate({
        spreadsheetId: cleanId,
        requestBody: { requests },
      })
    );
  }

  return {
    spreadsheetId: cleanId,
    title,
    dryRun,
    plannedCount: requests.length,
    appliedCount: dryRun ? 0 : requests.length,
    tabSummaries,
  };
}
