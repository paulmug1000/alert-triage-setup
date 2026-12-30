/**
 * ============================================================================
 * CONTRACTOR CATEGORIES SERVICE (`services/contractorCategoriesService.js`)
 * ============================================================================
 * Manages first-class contractor categories (`row_type = 'header'`,
 * `category_name`) on `public.pulse_outgoing_items` with blank-slot-first
 * Google Sheet placement and in-band reflow (`Outgoings!13:110`).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/contractorCategoriesService.js must never run in browser code.");
}

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import {
  commitDirectRelationalProjectionToEngine_,
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
} from "./masterEngineService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { recordAuthorizedBridgeRowReorder } from "./clientSheetBridgeService.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import { checkOutgoingFyVisibilitySchemaStatus } from "./outgoingFyVisibilitySchemaStatus.js";
import {
  ISO_FY_YM_RE,
  PROTOTYPE_KEYS as FY_VIS_PROTOTYPE_KEYS,
  extractOutgoingFyVisibility,
} from "../utils/outgoingFyVisibilityHelpers.js";
import { RESERVED_CATEGORY_NAMES } from "../utils/contractorCategoriesHelpers.js";
import {
  applyNormalizedCellWrite_,
  isDirectRelationalWriteEnabled,
  parseDeliveryFraction_,
} from "./relationalWorkspaceCore.js";

const MIN_CONTRACTOR_ROW = 13;
const MAX_CONTRACTOR_ROW = 110;
const MAX_CATEGORIES_PER_CLIENT = 60;
const MAX_CATEGORY_NAME_LEN = 120;

function hasNonEmptyMap_(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const val of Object.values(obj)) {
    if (String(val ?? "").trim() !== "") return true;
  }
  return false;
}

function hasNonZeroMap_(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const val of Object.values(obj)) {
    if (typeof val === "number") {
      if (Math.abs(val) >= 0.005) return true;
      continue;
    }
    const s = String(val ?? "").trim();
    if (!s) continue;
    if (s.startsWith("=")) return true;
    const n = Number(s.replace(/[£$€,\s]/g, ""));
    if (Number.isFinite(n) && Math.abs(n) >= 0.005) return true;
  }
  return false;
}

function isEmptySpacerRow_(row) {
  if (!row || typeof row !== "object") return false;
  const name = String(row.name ?? "").trim();
  if (name !== "") return false;
  if (hasNonZeroMap_(row.monthly_amounts)) return false;
  if (hasNonZeroMap_(row.monthly_ym_amounts)) return false;
  if (hasNonZeroMap_(row.fy_totals)) return false;
  if (hasNonEmptyMap_(row.cell_notes)) return false;
  if (hasNonEmptyMap_(row.field_notes)) return false;
  if (hasNonEmptyMap_(row.custom_formulas)) return false;
  if (hasNonEmptyMap_(row.field_formulas)) return false;
  return true;
}

function sortByRowThenOrder_(a, b) {
  const ra = a.sheet_row_num != null && Number.isInteger(Number(a.sheet_row_num)) ? Number(a.sheet_row_num) : 999999;
  const rb = b.sheet_row_num != null && Number.isInteger(Number(b.sheet_row_num)) ? Number(b.sheet_row_num) : 999999;
  if (ra !== rb) return ra - rb;
  const sa = Number(a.sort_order ?? 0);
  const sb = Number(b.sort_order ?? 0);
  if (sa !== sb) return sa - sb;
  return String(a.id || "").localeCompare(String(b.id || ""));
}

export function validateCategoryNameInput_(rawName) {
  const cleaned = sanitizeFormulaInput(String(rawName ?? "").trim());
  if (!cleaned) {
    throw Object.assign(new Error("Category name cannot be blank."), { statusCode: 400 });
  }
  if (cleaned.length > MAX_CATEGORY_NAME_LEN) {
    throw Object.assign(
      new Error(`Category name must be ${MAX_CATEGORY_NAME_LEN} characters or fewer.`),
      { statusCode: 400 }
    );
  }
  if (RESERVED_CATEGORY_NAMES.has(cleaned.toLowerCase())) {
    throw Object.assign(new Error(`"${cleaned}" is a reserved name and cannot be used as a category.`), { statusCode: 400 });
  }
  return cleaned;
}

/**
 * Pure in-band (`Outgoings` rows 13..110) layout planner for contractor
 * categories and contractor items. Uses blank-slot-first placement when a
 * target section has an open slot, and falls back to canonical packing within
 * `13..110` (with overflow to `sheet_row_num = null` beyond 98 active items).
 */
export function planOutgoingsContractorCategoryLayout_({ existingRows = [], operation = /** @type {Record<string, any>} */ ({}) } = {}) {
  const contractorRows = (existingRows || []).filter(
    (r) => r && (r.section === "contractor" || (Number(r.sheet_row_num) >= MIN_CONTRACTOR_ROW && Number(r.sheet_row_num) <= MAX_CONTRACTOR_ROW))
  );

  const emptySpacerRows = [];
  const emptySpacerByRow = new Map();
  const protectedRowNums = new Set();
  const headers = [];
  const items = [];

  for (const r of contractorRows) {
    const rn = r.sheet_row_num != null && Number.isInteger(Number(r.sheet_row_num)) ? Number(r.sheet_row_num) : null;
    if (isEmptySpacerRow_(r)) {
      emptySpacerRows.push(r);
      if (rn !== null) emptySpacerByRow.set(rn, r);
      continue;
    }
    const name = String(r.name ?? "").trim();
    if (!name) {
      // Unnamed row that still holds data/notes/formulas: never overwrite
      if (rn !== null && rn >= MIN_CONTRACTOR_ROW && rn <= MAX_CONTRACTOR_ROW) {
        protectedRowNums.add(rn);
      }
      continue;
    }
    if (r.row_type === "header") {
      headers.push(r);
    } else {
      items.push(r);
    }
  }

  headers.sort(sortByRowThenOrder_);
  items.sort(sortByRowThenOrder_);

  const availableSlots = [];
  for (let r = MIN_CONTRACTOR_ROW; r <= MAX_CONTRACTOR_ROW; r++) {
    if (!protectedRowNums.has(r)) availableSlots.push(r);
  }

  const occupiedActiveRows = new Set();
  for (const r of [...headers, ...items]) {
    const rn = r.sheet_row_num != null && Number.isInteger(Number(r.sheet_row_num)) ? Number(r.sheet_row_num) : null;
    if (rn !== null && rn >= MIN_CONTRACTOR_ROW && rn <= MAX_CONTRACTOR_ROW) {
      occupiedActiveRows.add(rn);
    }
  }

  const findFreeRowInRange = (minR, maxR) => {
    for (let r = Math.max(MIN_CONTRACTOR_ROW, minR); r <= Math.min(MAX_CONTRACTOR_ROW, maxR); r++) {
      if (!protectedRowNums.has(r) && !occupiedActiveRows.has(r)) return r;
    }
    return null;
  };

  const maxSortOrder = [...contractorRows].reduce((mx, r) => Math.max(mx, Number(r?.sort_order ?? 0)), 0);
  const origCategoryById = new Map(items.map((it) => [it.id, String(it.category_name ?? "")]));

  const packCanonical = (orderedHeaders, orderedItems, { newItemToken = null, newItemCatLower = "" } = {}) => {
    const headerByLower = new Map();
    const membersByLower = new Map();
    for (const h of orderedHeaders) {
      const low = String(h.name || "").trim().toLowerCase();
      if (!low) continue;
      headerByLower.set(low, h);
      membersByLower.set(low, []);
    }

    const uncategorised = [];
    for (const it of orderedItems) {
      const catLow = String(it.category_name || "").trim().toLowerCase();
      if (catLow && membersByLower.has(catLow)) {
        membersByLower.get(catLow).push(it);
      } else {
        uncategorised.push(it);
      }
    }

    if (newItemToken) {
      if (newItemCatLower && membersByLower.has(newItemCatLower)) {
        membersByLower.get(newItemCatLower).push(newItemToken);
      } else {
        uncategorised.push(newItemToken);
      }
    }

    const sequence = [...uncategorised];
    for (const h of orderedHeaders) {
      const low = String(h.name || "").trim().toLowerCase();
      sequence.push(h);
      sequence.push(...(membersByLower.get(low) || []));
    }

    const rowMoves = [];
    const itemUpdates = [];
    const obsoleteEmptyRowIds = [];
    const claimedSlots = new Set();
    let newItemTargetRow = null;
    let newItemSortOrder = Math.max(111, maxSortOrder + 1);
    let slotIdx = 0;

    for (let idx = 0; idx < sequence.length; idx++) {
      const entry = sequence[idx];
      const assignedRow = slotIdx < availableSlots.length ? availableSlots[slotIdx++] : null;
      if (assignedRow !== null) claimedSlots.add(assignedRow);

      if (entry === newItemToken) {
        newItemTargetRow = assignedRow;
        newItemSortOrder = assignedRow !== null ? assignedRow - MIN_CONTRACTOR_ROW : idx;
        continue;
      }

      const oldRow =
        entry.sheet_row_num != null && Number.isInteger(Number(entry.sheet_row_num))
          ? Number(entry.sheet_row_num)
          : null;
      const desiredSort = assignedRow !== null ? assignedRow - MIN_CONTRACTOR_ROW : 1000 + idx;
      const desiredCat =
        entry.row_type === "header"
          ? ""
          : headerByLower.has(String(entry.category_name || "").trim().toLowerCase())
            ? String(headerByLower.get(String(entry.category_name || "").trim().toLowerCase()).name || "").trim()
            : "";

      const rowChanged = oldRow !== assignedRow;
      const sortChanged = Number(entry.sort_order ?? -1) !== desiredSort;
      const prevCat = entry.row_type === "header" ? String(entry.category_name ?? "") : (origCategoryById.get(entry.id) ?? String(entry.category_name ?? ""));
      const catChanged = prevCat !== desiredCat;

      if (rowChanged) {
        rowMoves.push({
          id: entry.id,
          fromRow: oldRow,
          toRow: assignedRow,
          sortOrder: desiredSort,
        });
      }
      if (rowChanged || sortChanged || catChanged) {
        itemUpdates.push({
          id: entry.id,
          patch: {
            sheet_row_num: assignedRow,
            sort_order: desiredSort,
            ...(catChanged ? { category_name: desiredCat } : {}),
          },
        });
      }
    }

    for (const sp of emptySpacerRows) {
      const spRow = sp.sheet_row_num != null ? Number(sp.sheet_row_num) : null;
      if (spRow !== null && claimedSlots.has(spRow) && sp.id) {
        obsoleteEmptyRowIds.push(sp.id);
      }
    }

    return {
      targetRow: newItemTargetRow,
      sortOrder: newItemSortOrder,
      rowMoves,
      itemUpdates,
      obsoleteEmptyRowIds,
      reordered: rowMoves.length > 0,
    };
  };

  const opType = String(operation?.type || "");

  if (opType === "add_contractor") {
    const cleanCat = String(operation?.categoryName || "").trim();
    if (headers.length === 0) {
      const freeRow = findFreeRowInRange(MIN_CONTRACTOR_ROW, MAX_CONTRACTOR_ROW);
      const sp = freeRow !== null ? emptySpacerByRow.get(freeRow) : null;
      return {
        targetRow: freeRow,
        sortOrder: freeRow !== null ? freeRow - MIN_CONTRACTOR_ROW : Math.max(111, maxSortOrder + 1),
        resolvedCategoryName: "",
        rowMoves: [],
        itemUpdates: [],
        obsoleteEmptyRowIds: sp?.id ? [sp.id] : [],
        reordered: false,
      };
    }

    const matchedHeaderIdx = cleanCat
      ? headers.findIndex((h) => String(h.name || "").trim().toLowerCase() === cleanCat.toLowerCase())
      : -1;
    if (cleanCat && matchedHeaderIdx === -1) {
      throw Object.assign(new Error(`Category "${cleanCat}" was not found.`), { statusCode: 400 });
    }

    const resolvedCategoryName = matchedHeaderIdx >= 0 ? String(headers[matchedHeaderIdx].name || "").trim() : "";

    // Check total active capacity first
    const totalActiveAfter = headers.length + items.length + 1;
    if (totalActiveAfter > availableSlots.length) {
      return {
        targetRow: null,
        sortOrder: Math.max(111, maxSortOrder + 1),
        resolvedCategoryName,
        rowMoves: [],
        itemUpdates: [],
        obsoleteEmptyRowIds: [],
        reordered: false,
      };
    }

    if (matchedHeaderIdx >= 0) {
      const h = headers[matchedHeaderIdx];
      const hRow = h.sheet_row_num != null ? Number(h.sheet_row_num) : null;
      const nextH = headers[matchedHeaderIdx + 1];
      const nextHRow = nextH?.sheet_row_num != null ? Number(nextH.sheet_row_num) : MAX_CONTRACTOR_ROW + 1;

      if (hRow !== null && hRow >= MIN_CONTRACTOR_ROW && hRow <= MAX_CONTRACTOR_ROW && nextHRow > hRow) {
        const membersInSection = items.filter(
          (it) =>
            String(it.category_name || "").trim().toLowerCase() === resolvedCategoryName.toLowerCase() &&
            it.sheet_row_num != null &&
            Number(it.sheet_row_num) > hRow &&
            Number(it.sheet_row_num) < nextHRow
        );
        const lastMemberRow = membersInSection.reduce((mx, it) => Math.max(mx, Number(it.sheet_row_num)), hRow);
        const blankSlot = findFreeRowInRange(lastMemberRow + 1, nextHRow - 1);
        if (blankSlot !== null) {
          const sp = emptySpacerByRow.get(blankSlot);
          return {
            targetRow: blankSlot,
            sortOrder: blankSlot - MIN_CONTRACTOR_ROW,
            resolvedCategoryName,
            rowMoves: [],
            itemUpdates: [],
            obsoleteEmptyRowIds: sp?.id ? [sp.id] : [],
            reordered: false,
          };
        }
      }
    } else {
      // Uncategorised contractor: place strictly above first header if free slot exists
      const firstHRow = headers[0]?.sheet_row_num != null ? Number(headers[0].sheet_row_num) : MAX_CONTRACTOR_ROW + 1;
      if (firstHRow > MIN_CONTRACTOR_ROW) {
        const headerSet = new Set(headers.map((h) => String(h.name || "").trim().toLowerCase()));
        const uncatPinned = items.filter((it) => {
          const cLow = String(it.category_name || "").trim().toLowerCase();
          return (!cLow || !headerSet.has(cLow)) && it.sheet_row_num != null && Number(it.sheet_row_num) < firstHRow;
        });
        const lastUncatRow = uncatPinned.reduce((mx, it) => Math.max(mx, Number(it.sheet_row_num)), MIN_CONTRACTOR_ROW - 1);
        const blankSlot = findFreeRowInRange(lastUncatRow + 1, firstHRow - 1);
        if (blankSlot !== null) {
          const sp = emptySpacerByRow.get(blankSlot);
          return {
            targetRow: blankSlot,
            sortOrder: blankSlot - MIN_CONTRACTOR_ROW,
            resolvedCategoryName: "",
            rowMoves: [],
            itemUpdates: [],
            obsoleteEmptyRowIds: sp?.id ? [sp.id] : [],
            reordered: false,
          };
        }
      }
    }

    // Section full -> in-band canonical reflow within 13..110
    const token = { __newItem: true };
    const packed = packCanonical(headers, items, {
      newItemToken: token,
      newItemCatLower: resolvedCategoryName.toLowerCase(),
    });
    return {
      ...packed,
      resolvedCategoryName,
    };
  }

  if (opType === "move_contractor_category") {
    const itemId = String(operation?.itemId || "").trim();
    const targetCat = String(operation?.targetCategoryName || "").trim();
    const targetItem = items.find((it) => String(it.id) === itemId);
    if (!targetItem) {
      throw Object.assign(new Error("Contractor item could not be found."), { statusCode: 404 });
    }

    let resolvedCategoryName = "";
    let matchedHeaderIdx = -1;
    if (targetCat) {
      matchedHeaderIdx = headers.findIndex((h) => String(h.name || "").trim().toLowerCase() === targetCat.toLowerCase());
      if (matchedHeaderIdx === -1) {
        throw Object.assign(new Error(`Category "${targetCat}" was not found.`), { statusCode: 400 });
      }
      resolvedCategoryName = String(headers[matchedHeaderIdx].name || "").trim();
    }

    if (headers.length === 0) {
      return {
        resolvedCategoryName: "",
        rowMoves: [],
        itemUpdates: targetItem.category_name ? [{ id: targetItem.id, patch: { category_name: "" } }] : [],
        obsoleteEmptyRowIds: [],
        reordered: false,
      };
    }

    // Try moving just this single contractor into a free blank slot inside the target section
    const oldRow = targetItem.sheet_row_num != null ? Number(targetItem.sheet_row_num) : null;
    if (matchedHeaderIdx >= 0) {
      const h = headers[matchedHeaderIdx];
      const hRow = h.sheet_row_num != null ? Number(h.sheet_row_num) : null;
      const nextH = headers[matchedHeaderIdx + 1];
      const nextHRow = nextH?.sheet_row_num != null ? Number(nextH.sheet_row_num) : MAX_CONTRACTOR_ROW + 1;
      if (hRow !== null && hRow >= MIN_CONTRACTOR_ROW && nextHRow > hRow) {
        const membersInSection = items.filter(
          (it) =>
            String(it.id) !== itemId &&
            String(it.category_name || "").trim().toLowerCase() === resolvedCategoryName.toLowerCase() &&
            it.sheet_row_num != null &&
            Number(it.sheet_row_num) > hRow &&
            Number(it.sheet_row_num) < nextHRow
        );
        const lastMemberRow = membersInSection.reduce((mx, it) => Math.max(mx, Number(it.sheet_row_num)), hRow);
        const blankSlot = findFreeRowInRange(lastMemberRow + 1, nextHRow - 1);
        if (blankSlot !== null) {
          const sp = emptySpacerByRow.get(blankSlot);
          return {
            resolvedCategoryName,
            rowMoves: oldRow !== blankSlot ? [{ id: targetItem.id, fromRow: oldRow, toRow: blankSlot, sortOrder: blankSlot - MIN_CONTRACTOR_ROW }] : [],
            itemUpdates: [
              {
                id: targetItem.id,
                patch: {
                  sheet_row_num: blankSlot,
                  sort_order: blankSlot - MIN_CONTRACTOR_ROW,
                  category_name: resolvedCategoryName,
                },
              },
            ],
            obsoleteEmptyRowIds: sp?.id ? [sp.id] : [],
            reordered: oldRow !== blankSlot,
          };
        }
      }
    } else {
      const firstHRow = headers[0]?.sheet_row_num != null ? Number(headers[0].sheet_row_num) : MAX_CONTRACTOR_ROW + 1;
      if (firstHRow > MIN_CONTRACTOR_ROW) {
        const headerSet = new Set(headers.map((h) => String(h.name || "").trim().toLowerCase()));
        const uncatPinned = items.filter((it) => {
          if (String(it.id) === itemId) return false;
          const cLow = String(it.category_name || "").trim().toLowerCase();
          return (!cLow || !headerSet.has(cLow)) && it.sheet_row_num != null && Number(it.sheet_row_num) < firstHRow;
        });
        const lastUncatRow = uncatPinned.reduce((mx, it) => Math.max(mx, Number(it.sheet_row_num)), MIN_CONTRACTOR_ROW - 1);
        const blankSlot = findFreeRowInRange(lastUncatRow + 1, firstHRow - 1);
        if (blankSlot !== null) {
          const sp = emptySpacerByRow.get(blankSlot);
          return {
            resolvedCategoryName: "",
            rowMoves: oldRow !== blankSlot ? [{ id: targetItem.id, fromRow: oldRow, toRow: blankSlot, sortOrder: blankSlot - MIN_CONTRACTOR_ROW }] : [],
            itemUpdates: [
              {
                id: targetItem.id,
                patch: {
                  sheet_row_num: blankSlot,
                  sort_order: blankSlot - MIN_CONTRACTOR_ROW,
                  category_name: "",
                },
              },
            ],
            obsoleteEmptyRowIds: sp?.id ? [sp.id] : [],
            reordered: oldRow !== blankSlot,
          };
        }
      }
    }

    // Target section has no free blank slot -> canonical reflow
    const mutatedItems = items.map((it) =>
      String(it.id) === itemId ? { ...it, category_name: resolvedCategoryName } : it
    );
    const packed = packCanonical(headers, mutatedItems);
    return {
      ...packed,
      resolvedCategoryName,
    };
  }

  if (opType === "create_category") {
    if (headers.length >= MAX_CATEGORIES_PER_CLIENT) {
      throw Object.assign(new Error(`Maximum of ${MAX_CATEGORIES_PER_CLIENT} contractor categories reached.`), { statusCode: 400 });
    }
    const cleanName = validateCategoryNameInput_(operation?.name);
    if (headers.some((h) => String(h.name || "").trim().toLowerCase() === cleanName.toLowerCase())) {
      throw Object.assign(new Error(`Category "${cleanName}" already exists.`), { statusCode: 400 });
    }

    const totalActiveAfter = headers.length + items.length + 1;
    if (totalActiveAfter > availableSlots.length) {
      return {
        cleanName,
        targetRow: null,
        sortOrder: Math.max(111, maxSortOrder + 1),
        rowMoves: [],
        itemUpdates: [],
        obsoleteEmptyRowIds: [],
        reordered: false,
      };
    }

    const maxOccupiedRow = [...occupiedActiveRows].reduce((mx, r) => Math.max(mx, r), MIN_CONTRACTOR_ROW - 1);
    const candidateRow = findFreeRowInRange(Math.max(MIN_CONTRACTOR_ROW, maxOccupiedRow + 1), MAX_CONTRACTOR_ROW);
    if (candidateRow !== null) {
      const sp = emptySpacerByRow.get(candidateRow);
      return {
        cleanName,
        targetRow: candidateRow,
        sortOrder: candidateRow - MIN_CONTRACTOR_ROW,
        rowMoves: [],
        itemUpdates: [],
        obsoleteEmptyRowIds: sp?.id ? [sp.id] : [],
        reordered: false,
      };
    }

    // Tail reached row 110 with gaps higher up -> pack canonically from Row 13
    const newHeaderToken = { __newHeader: true, row_type: "header", name: cleanName, category_name: "" };
    const seqHeaders = [...headers, newHeaderToken];
    // Pack via manual placement using packCanonical on existing headers + items, then place newHeaderToken at the end
    const packed = packCanonical(headers, items);
    const placedCount = headers.length + items.length;
    const assignedSlot = placedCount < availableSlots.length ? availableSlots[placedCount] : null;
    if (assignedSlot !== null) {
      const sp = emptySpacerByRow.get(assignedSlot);
      if (sp?.id && !packed.obsoleteEmptyRowIds.includes(sp.id)) {
        packed.obsoleteEmptyRowIds.push(sp.id);
      }
    }
    return {
      cleanName,
      targetRow: assignedSlot,
      sortOrder: assignedSlot !== null ? assignedSlot - MIN_CONTRACTOR_ROW : seqHeaders.length + items.length,
      rowMoves: packed.rowMoves,
      itemUpdates: packed.itemUpdates,
      obsoleteEmptyRowIds: packed.obsoleteEmptyRowIds,
      reordered: packed.reordered,
    };
  }

  if (opType === "rename_category") {
    const categoryId = String(operation?.categoryId || "").trim();
    const header = headers.find((h) => String(h.id) === categoryId);
    if (!header) {
      throw Object.assign(new Error("Category could not be found."), { statusCode: 404 });
    }
    const cleanNewName = validateCategoryNameInput_(operation?.newName);
    const duplicate = headers.find(
      (h) => String(h.id) !== categoryId && String(h.name || "").trim().toLowerCase() === cleanNewName.toLowerCase()
    );
    if (duplicate) {
      throw Object.assign(new Error(`Category "${cleanNewName}" already exists.`), { statusCode: 400 });
    }
    const oldLower = String(header.name || "").trim().toLowerCase();
    const nextRaw = { ...(header.raw_scalars && typeof header.raw_scalars === "object" ? header.raw_scalars : {}) };
    nextRaw["0"] = cleanNewName;
    const itemUpdates = /** @type {Array<{ id: any, patch: Record<string, any> }>} */ ([
      {
        id: header.id,
        patch: {
          name: cleanNewName,
          raw_scalars: nextRaw,
        },
      },
    ]);
    for (const it of items) {
      if (String(it.category_name || "").trim().toLowerCase() === oldLower) {
        itemUpdates.push({
          id: it.id,
          patch: { category_name: cleanNewName },
        });
      }
    }
    return {
      oldName: String(header.name || "").trim(),
      cleanNewName,
      rowMoves: [],
      itemUpdates,
      obsoleteEmptyRowIds: [],
      reordered: false,
    };
  }

  if (opType === "delete_category") {
    const categoryId = String(operation?.categoryId || "").trim();
    const headerIdx = headers.findIndex((h) => String(h.id) === categoryId);
    if (headerIdx === -1) {
      throw Object.assign(new Error("Category could not be found."), { statusCode: 404 });
    }
    const deletedHeader = headers[headerIdx];
    const deletedLower = String(deletedHeader.name || "").trim().toLowerCase();
    const remainingHeaders = headers.filter((h) => String(h.id) !== categoryId);

    const rawReassign = String(operation?.reassignToCategoryName || "").trim();
    let targetCatName = "";
    if (rawReassign) {
      const targetH = remainingHeaders.find((h) => String(h.name || "").trim().toLowerCase() === rawReassign.toLowerCase());
      if (!targetH) {
        throw Object.assign(new Error(`Target category "${rawReassign}" was not found.`), { statusCode: 400 });
      }
      targetCatName = String(targetH.name || "").trim();
    }

    const affectedMembers = items.filter((it) => String(it.category_name || "").trim().toLowerCase() === deletedLower);
    const mutatedItems = items.map((it) =>
      String(it.category_name || "").trim().toLowerCase() === deletedLower
        ? { ...it, category_name: targetCatName }
        : it
    );

    // No members OR deleting the only header OR moving to uncategorised when no other headers sit above it
    if (affectedMembers.length === 0 || remainingHeaders.length === 0 || (!targetCatName && headerIdx === 0)) {
      const itemUpdates = affectedMembers.map((it) => ({
        id: it.id,
        patch: { category_name: targetCatName },
      }));
      return {
        deletedHeaderId: deletedHeader.id,
        deletedHeaderName: String(deletedHeader.name || "").trim(),
        targetCatName,
        rowMoves: [],
        itemUpdates,
        obsoleteEmptyRowIds: [],
        reordered: false,
      };
    }

    // Reassigning members or moving members to Uncategorised with remaining headers -> canonical reflow
    const packed = packCanonical(remainingHeaders, mutatedItems);
    return {
      deletedHeaderId: deletedHeader.id,
      deletedHeaderName: String(deletedHeader.name || "").trim(),
      targetCatName,
      ...packed,
    };
  }

  if (opType === "reorder_categories") {
    const orderedIds = Array.isArray(operation?.orderedCategoryIds)
      ? operation.orderedCategoryIds.map((v) => String(v || "").trim()).filter(Boolean)
      : [];
    if (orderedIds.length === 0 || orderedIds.length > MAX_CATEGORIES_PER_CLIENT) {
      throw Object.assign(new Error("orderedCategoryIds must contain a valid list of categories."), { statusCode: 400 });
    }
    if (new Set(orderedIds).size !== orderedIds.length) {
      throw Object.assign(new Error("Duplicate category identifier in reorder request."), { statusCode: 400 });
    }
    const headerById = new Map(headers.map((h) => [String(h.id), h]));
    if (orderedIds.length !== headers.length) {
      throw Object.assign(new Error("Reorder request must include all existing categories."), { statusCode: 400 });
    }
    const orderedHeaders = orderedIds.map((id) => {
      const h = headerById.get(id);
      if (!h) throw Object.assign(new Error("Category in reorder request could not be found."), { statusCode: 400 });
      return h;
    });
    return packCanonical(orderedHeaders, items);
  }

  if (opType === "reorder_contractor") {
    const itemId = String(operation?.itemId || "").trim();
    const targetItem = items.find((it) => String(it.id) === itemId);
    if (!targetItem) {
      throw Object.assign(new Error("Contractor item could not be found."), { statusCode: 404 });
    }

    const targetCat = String(operation?.targetCategoryName || "").trim();
    const beforeItemId = String(operation?.beforeItemId || "").trim();
    const afterItemId = String(operation?.afterItemId || "").trim();
    const insertPosition = String(operation?.insertPosition || "end").trim().toLowerCase() === "start" ? "start" : "end";

    let resolvedCategoryName = "";
    let matchedHeaderIdx = -1;
    if (headers.length === 0) {
      if (targetCat) {
        throw Object.assign(new Error(`Category "${targetCat}" was not found.`), { statusCode: 400 });
      }
      resolvedCategoryName = "";
    } else if (targetCat) {
      matchedHeaderIdx = headers.findIndex((h) => String(h.name || "").trim().toLowerCase() === targetCat.toLowerCase());
      if (matchedHeaderIdx === -1) {
        throw Object.assign(new Error(`Category "${targetCat}" was not found.`), { statusCode: 400 });
      }
      resolvedCategoryName = String(headers[matchedHeaderIdx].name || "").trim();
    }

    const headerLowerSet = new Set(headers.map((h) => String(h.name || "").trim().toLowerCase()).filter(Boolean));
    const normItemCatLower = (it) => {
      if (headers.length === 0) return "";
      const low = String(it?.category_name || "").trim().toLowerCase();
      return low && headerLowerSet.has(low) ? low : "";
    };

    const origCatLow = normItemCatLower(targetItem);
    const targetCatLow = resolvedCategoryName.toLowerCase();

    const remaining = items.filter((it) => String(it.id) !== itemId);
    const movedItem = { ...targetItem, category_name: resolvedCategoryName };
    const mutatedItems = [...remaining];

    let inserted = false;
    if (beforeItemId && beforeItemId !== itemId) {
      const targetIdx = mutatedItems.findIndex((it) => String(it.id) === beforeItemId);
      if (targetIdx >= 0) {
        mutatedItems.splice(targetIdx, 0, movedItem);
        inserted = true;
      }
    } else if (afterItemId && afterItemId !== itemId) {
      const targetIdx = mutatedItems.findIndex((it) => String(it.id) === afterItemId);
      if (targetIdx >= 0) {
        mutatedItems.splice(targetIdx + 1, 0, movedItem);
        inserted = true;
      }
    }
    if (!inserted) {
      if (insertPosition === "start") {
        mutatedItems.unshift(movedItem);
      } else {
        mutatedItems.push(movedItem);
      }
    }

    // Slot-preserving fast path when reordering within the same category (or flat uncategorised list)
    if (origCatLow === targetCatLow) {
      let minBand = MIN_CONTRACTOR_ROW;
      let maxBand = MAX_CONTRACTOR_ROW;
      if (headers.length > 0) {
        if (matchedHeaderIdx >= 0) {
          const hRow = headers[matchedHeaderIdx]?.sheet_row_num != null ? Number(headers[matchedHeaderIdx].sheet_row_num) : null;
          const nextHRow = headers[matchedHeaderIdx + 1]?.sheet_row_num != null ? Number(headers[matchedHeaderIdx + 1].sheet_row_num) : MAX_CONTRACTOR_ROW + 1;
          minBand = hRow !== null ? hRow + 1 : MAX_CONTRACTOR_ROW + 1;
          maxBand = nextHRow - 1;
        } else {
          const firstHRow = headers[0]?.sheet_row_num != null ? Number(headers[0].sheet_row_num) : MAX_CONTRACTOR_ROW + 1;
          minBand = MIN_CONTRACTOR_ROW;
          maxBand = firstHRow - 1;
        }
      }

      const sectionMembersOrig = items.filter((it) => normItemCatLower(it) === targetCatLow);
      const sectionMembersNew = mutatedItems.filter((it) => normItemCatLower(it) === targetCatLow);
      const allMembersInBand =
        sectionMembersOrig.length > 0 &&
        sectionMembersOrig.length === sectionMembersNew.length &&
        maxBand >= minBand &&
        sectionMembersOrig.every((it) => {
          const rn = it.sheet_row_num != null ? Number(it.sheet_row_num) : null;
          return rn !== null && Number.isInteger(rn) && rn >= minBand && rn <= maxBand;
        });

      if (allMembersInBand) {
        const sortedSlots = sectionMembersOrig
          .map((it) => Number(it.sheet_row_num))
          .sort((a, b) => a - b);
        const origSortById = new Map(sectionMembersOrig.map((it) => [it.id, Number(it.sort_order ?? -1)]));
        const origRowById = new Map(sectionMembersOrig.map((it) => [it.id, Number(it.sheet_row_num)]));
        const rowMoves = [];
        const itemUpdates = [];

        for (let i = 0; i < sectionMembersNew.length; i++) {
          const entry = sectionMembersNew[i];
          const assignedRow = sortedSlots[i];
          const desiredSort = assignedRow - MIN_CONTRACTOR_ROW;
          const oldRow = origRowById.get(entry.id) ?? null;
          const oldSort = origSortById.get(entry.id) ?? -1;
          const rowChanged = oldRow !== assignedRow;
          const sortChanged = oldSort !== desiredSort;
          const prevCat = origCategoryById.get(entry.id) ?? "";
          const catChanged = prevCat !== resolvedCategoryName;

          if (rowChanged) {
            rowMoves.push({
              id: entry.id,
              fromRow: oldRow,
              toRow: assignedRow,
              sortOrder: desiredSort,
            });
          }
          if (rowChanged || sortChanged || catChanged) {
            itemUpdates.push({
              id: entry.id,
              patch: {
                sheet_row_num: assignedRow,
                sort_order: desiredSort,
                ...(catChanged ? { category_name: resolvedCategoryName } : {}),
              },
            });
          }
        }

        return {
          resolvedCategoryName,
          rowMoves,
          itemUpdates,
          obsoleteEmptyRowIds: [],
          reordered: rowMoves.length > 0,
        };
      }
    }

    const packed = packCanonical(headers, mutatedItems);
    return {
      ...packed,
      resolvedCategoryName,
    };
  }

  throw Object.assign(new Error(`Unsupported contractor category operation: ${opType}`), { statusCode: 400 });
}

export async function applyContractorCategoryLayoutUpdates_({
  supabase = undefined,
  sbCtx = undefined,
  rowMoves = [],
  itemUpdates = [],
  obsoleteEmptyRowIds = [],
  deleteIds = [],
  reordered = false,
} = {}) {
  const idsToDelete = [...new Set([...(obsoleteEmptyRowIds || []), ...(deleteIds || [])].filter(Boolean))];
  const validUpdates = (itemUpdates || []).filter((upd) => upd?.id && upd?.patch);
  const validMoves = (rowMoves || []).filter((mv) => mv?.id && mv.fromRow !== mv.toRow);

  // Snapshot existing rows/entries before applying layout shifts so partial failures can restore state
  const affectedItemIds = [...new Set([...idsToDelete, ...validUpdates.map((u) => u.id)])];
  let prevItemsSnap = [];
  let prevEntryRowsSnap = [];
  if (affectedItemIds.length > 0) {
    const { data } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .in("id", affectedItemIds);
    prevItemsSnap = Array.isArray(data) ? data : [];
  }
  if (validMoves.length > 0) {
    const moveIds = validMoves.map((m) => m.id);
    const { data, error: entrySnapErr } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_contractor_entries")
        .select("id, sheet_row_num")
        .eq("client_id", sbCtx.clientId)
        .in("outgoing_item_id", moveIds)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (entrySnapErr) throw new Error(`Failed snapshotting contractor entry rows: ${entrySnapErr.message}`);
    prevEntryRowsSnap = Array.isArray(data) ? data : [];
  }

  try {
    if (idsToDelete.length > 0) {
      const { error: delErr } = await supabase
        .from("pulse_outgoing_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", idsToDelete);
      if (delErr) throw new Error(`Failed removing obsolete contractor rows: ${delErr.message}`);
    }

    for (let i = 0; i < validUpdates.length; i += 10) {
      const chunk = validUpdates.slice(i, i + 10);
      const results = await Promise.all(
        chunk.map((upd) =>
          supabase
            .from("pulse_outgoing_items")
            .update(upd.patch)
            .eq("client_id", sbCtx.clientId)
            .eq("id", upd.id)
        )
      );
      for (let j = 0; j < results.length; j++) {
        if (results[j]?.error) {
          throw new Error(`Failed updating contractor layout item ${chunk[j].id}: ${results[j].error.message}`);
        }
      }
    }

    for (let i = 0; i < validMoves.length; i += 10) {
      const chunk = validMoves.slice(i, i + 10);
      const results = await Promise.all(
        chunk.map((mv) =>
          supabase
            .from("pulse_contractor_entries")
            .update({ sheet_row_num: mv.toRow })
            .eq("client_id", sbCtx.clientId)
            .eq("outgoing_item_id", mv.id)
        )
      );
      for (let j = 0; j < results.length; j++) {
        if (results[j]?.error) {
          throw new Error(`Failed updating contractor entry row binding for ${chunk[j].id}: ${results[j].error.message}`);
        }
      }
    }
  } catch (layoutErr) {
    try {
      if (prevItemsSnap.length > 0) {
        const { error: rbItemErr } = await supabase.from("pulse_outgoing_items").upsert(prevItemsSnap, { onConflict: "id" });
        if (rbItemErr) console.warn("[contractorCategoriesService] Rollback outgoing items warning:", rbItemErr.message);
      }
      for (const ep of prevEntryRowsSnap) {
        const { error: rbEntryErr } = await supabase
          .from("pulse_contractor_entries")
          .update({ sheet_row_num: ep.sheet_row_num })
          .eq("client_id", sbCtx.clientId)
          .eq("id", ep.id);
        if (rbEntryErr) console.warn("[contractorCategoriesService] Rollback contractor entry warning:", rbEntryErr.message);
      }
    } catch (rbErr) {
      console.error("[contractorCategoriesService] Rollback warning:", rbErr?.message || rbErr);
    }
    throw layoutErr;
  }

  if (reordered) {
    await recordAuthorizedBridgeRowReorder(supabase, sbCtx.clientId, {
      tabName: "Outgoings",
      minRow0: MIN_CONTRACTOR_ROW - 1,
      maxRow0: MAX_CONTRACTOR_ROW - 1,
      reason: "outgoings_contractor_category_reorder",
    });
  }
}

async function resolveCategoryContext_({ clientId = "", clientSheetId = "", clientName = "" }) {
  const cleanSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId || "").trim());
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanSheetId || "",
    clientId: String(clientId || "").trim(),
    clientName: String(clientName || "").trim(),
  });
  if (!sbCtx || !isDirectRelationalWriteEnabled(sbCtx, "inputs")) {
    throw Object.assign(new Error("Relational workspace mode is required for contractor category management."), { statusCode: 400 });
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  const { schemaReady } = await checkContractorCategoriesSchemaStatus(supabase);
  if (!schemaReady) {
    throw Object.assign(
      new Error("Contractor categories database schema (migration 0048) has not been applied yet."),
      { statusCode: 400 }
    );
  }
  return { sbCtx, supabase };
}

async function fetchContractorItemsForClient_(supabase, clientId) {
  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", clientId)
      .eq("section", "contractor")
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) throw new Error(`Failed loading contractor rows: ${error.message}`);
  return data || [];
}

async function finalizeCategoryMutation_(sbCtx, supabase) {
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });
  invalidateMasterEngineCache(sbCtx.clientName, "client");
  await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId, ["outgoings"]).catch(() => {});
  const updatedRows = await fetchContractorItemsForClient_(supabase, sbCtx.clientId);
  const categories = updatedRows
    .filter((r) => r.row_type === "header" && String(r.name || "").trim() !== "")
    .sort(sortByRowThenOrder_)
    .map((r) => ({
      outgoingItemUuid: r.id,
      sheetRow: r.sheet_row_num != null ? Number(r.sheet_row_num) : null,
      name: String(r.name || "").trim(),
      fyVisibility: extractOutgoingFyVisibility(r),
    }));
  return { categories, tenantClient: sbCtx.clientName };
}

export async function createContractorCategoryDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  name = "",
  fyStartYm = "",
}) {
  const { sbCtx, supabase } = await resolveCategoryContext_({ clientId, clientSheetId, clientName });
  const [{ schemaReady: fyVisSchemaReady }, existingRows] = await Promise.all([
    checkOutgoingFyVisibilitySchemaStatus(supabase),
    fetchContractorItemsForClient_(supabase, sbCtx.clientId),
  ]);
  const plan = planOutgoingsContractorCategoryLayout_({
    existingRows,
    operation: { type: "create_category", name },
  });

  await applyContractorCategoryLayoutUpdates_({
    supabase,
    sbCtx,
    rowMoves: plan.rowMoves,
    itemUpdates: plan.itemUpdates,
    obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
    reordered: plan.reordered,
  });

  const cleanFyStartYm = String(fyStartYm || "").trim();
  const initialFyVis =
    ISO_FY_YM_RE.test(cleanFyStartYm) && !FY_VIS_PROTOTYPE_KEYS.has(cleanFyStartYm)
      ? { [cleanFyStartYm]: "pinned" }
      : {};
  const rawScalars = {};
  if (Object.keys(initialFyVis).length > 0) {
    rawScalars._fyVisibility = initialFyVis;
  }
  const customFormulas = {};
  const r0 = plan.targetRow !== null ? plan.targetRow - 1 : 12;
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, plan.cleanName);

  const insertPayload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "contractor",
    row_type: "header",
    category_name: "",
    sort_order: plan.sortOrder,
    sheet_row_num: plan.targetRow,
    name: plan.cleanName,
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: parseDeliveryFraction_(1, 1),
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    ...(fyVisSchemaReady && Object.keys(initialFyVis).length > 0 ? { fy_visibility: initialFyVis } : {}),
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(insertPayload)
    .select("id")
    .single();
  if (insErr) throw new Error(`Failed creating contractor category: ${insErr.message}`);

  const fin = await finalizeCategoryMutation_(sbCtx, supabase);
  return {
    handled: true,
    category: {
      outgoingItemUuid: inserted?.id || null,
      sheetRow: plan.targetRow,
      name: plan.cleanName,
      fyVisibility: initialFyVis,
    },
    ...fin,
  };
}

export async function renameContractorCategoryDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  categoryUuid = "",
  newName = "",
}) {
  const { sbCtx, supabase } = await resolveCategoryContext_({ clientId, clientSheetId, clientName });
  const existingRows = await fetchContractorItemsForClient_(supabase, sbCtx.clientId);
  const plan = planOutgoingsContractorCategoryLayout_({
    existingRows,
    operation: { type: "rename_category", categoryId: categoryUuid, newName },
  });

  await applyContractorCategoryLayoutUpdates_({
    supabase,
    sbCtx,
    itemUpdates: plan.itemUpdates,
    reordered: false,
  });

  const fin = await finalizeCategoryMutation_(sbCtx, supabase);
  return {
    handled: true,
    oldName: plan.oldName,
    newName: plan.cleanNewName,
    ...fin,
  };
}

export async function deleteContractorCategoryDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  categoryUuid = "",
  reassignToCategoryName = "",
}) {
  const { sbCtx, supabase } = await resolveCategoryContext_({ clientId, clientSheetId, clientName });
  const existingRows = await fetchContractorItemsForClient_(supabase, sbCtx.clientId);
  const plan = planOutgoingsContractorCategoryLayout_({
    existingRows,
    operation: {
      type: "delete_category",
      categoryId: categoryUuid,
      reassignToCategoryName,
    },
  });

  await applyContractorCategoryLayoutUpdates_({
    supabase,
    sbCtx,
    rowMoves: plan.rowMoves,
    itemUpdates: plan.itemUpdates,
    obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
    deleteIds: [plan.deletedHeaderId],
    reordered: plan.reordered,
  });

  const fin = await finalizeCategoryMutation_(sbCtx, supabase);
  return {
    handled: true,
    deletedCategoryName: plan.deletedHeaderName,
    reassignedTo: plan.targetCatName || "Uncategorised",
    ...fin,
  };
}

export async function reorderContractorCategoriesDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  orderedCategoryUuids = [],
}) {
  const { sbCtx, supabase } = await resolveCategoryContext_({ clientId, clientSheetId, clientName });
  const existingRows = await fetchContractorItemsForClient_(supabase, sbCtx.clientId);
  const plan = planOutgoingsContractorCategoryLayout_({
    existingRows,
    operation: {
      type: "reorder_categories",
      orderedCategoryIds: orderedCategoryUuids,
    },
  });

  await applyContractorCategoryLayoutUpdates_({
    supabase,
    sbCtx,
    rowMoves: plan.rowMoves,
    itemUpdates: plan.itemUpdates,
    obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
    reordered: plan.reordered,
  });

  const fin = await finalizeCategoryMutation_(sbCtx, supabase);
  return {
    handled: true,
    movedCount: (plan.rowMoves || []).length,
    ...fin,
  };
}

export async function reorderContractorDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  contractorUuid = "",
  targetCategoryName = "",
  beforeContractorUuid = "",
  afterContractorUuid = "",
  insertPosition = "end",
}) {
  const { sbCtx, supabase } = await resolveCategoryContext_({ clientId, clientSheetId, clientName });
  const existingRows = await fetchContractorItemsForClient_(supabase, sbCtx.clientId);
  const plan = planOutgoingsContractorCategoryLayout_({
    existingRows,
    operation: {
      type: "reorder_contractor",
      itemId: contractorUuid,
      targetCategoryName,
      beforeItemId: beforeContractorUuid,
      afterItemId: afterContractorUuid,
      insertPosition,
    },
  });

  if ((plan.itemUpdates || []).length === 0 && (plan.obsoleteEmptyRowIds || []).length === 0) {
    const categories = existingRows
      .filter((r) => r.row_type === "header" && String(r.name || "").trim() !== "")
      .sort(sortByRowThenOrder_)
      .map((r) => ({
        outgoingItemUuid: r.id,
        sheetRow: r.sheet_row_num != null ? Number(r.sheet_row_num) : null,
        name: String(r.name || "").trim(),
        fyVisibility: extractOutgoingFyVisibility(r),
      }));
    return {
      handled: true,
      movedCount: 0,
      noOp: true,
      resolvedCategoryName: plan.resolvedCategoryName || "",
      categories,
      tenantClient: sbCtx.clientName,
    };
  }

  await applyContractorCategoryLayoutUpdates_({
    supabase,
    sbCtx,
    rowMoves: plan.rowMoves,
    itemUpdates: plan.itemUpdates,
    obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
    reordered: plan.reordered,
  });

  const fin = await finalizeCategoryMutation_(sbCtx, supabase);
  return {
    handled: true,
    movedCount: (plan.rowMoves || []).length,
    resolvedCategoryName: plan.resolvedCategoryName || "",
    ...fin,
  };
}
