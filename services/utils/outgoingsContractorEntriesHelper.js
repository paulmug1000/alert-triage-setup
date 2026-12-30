/**
 * Helper utilities extracted from `services/relationalWorkspaceOutgoingsService.js`
 * to keep it under 5,000 lines and preserve existing `pulse_contractor_entries` UUIDs
 * across cell edits so `pulse_payment_tranches` (`0074`) FK links are NEVER cascade-deleted.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15, 18).
 */

/**
 * Matches incoming `entriesToInsert` against existing `pulse_contractor_entries` rows
 * for the same cell `(outgoing_item_id, period_ym)` or `(sheet_row_num, sheet_col_idx)`,
 * reusing existing `id` UUIDs (via exact `external_app_id` + `block_order`, then
 * `external_app_id` + occurrence order) so `.upsert(..., { onConflict: "id" })` preserves
 * FK links from `pulse_payment_tranches.contractor_entry_id ON DELETE CASCADE`.
 *
 * Returns `{ rowsToUpsert, rowsToInsert, staleIdsToDelete }`.
 */
export function diffContractorEntriesPreservingIds(existingRows = [], incomingEntries = []) {
  const usedIds = new Set();
  const availByAppAndOrder = new Map();
  const availByAppQueue = new Map();
  const availByOrder = new Map();

  for (const row of Array.isArray(existingRows) ? existingRows : []) {
    if (!row?.id) continue;
    const itemId = String(row.outgoing_item_id || "");
    const ym = String(row.period_ym || "").trim();
    const rowNumKey = row.sheet_row_num != null ? `r:${row.sheet_row_num}` : "";
    const colIdxKey = row.sheet_col_idx != null ? `c:${row.sheet_col_idx}` : "";
    const scopeKey = itemId && ym ? `iy:${itemId}:${ym}` : `rc:${rowNumKey}:${colIdxKey}`;
    const appLow = String(row.external_app_id || "").trim().toLowerCase();
    const ord = Number(row.block_order ?? 0);

    if (appLow) {
      const k1 = `${scopeKey}|${appLow}|${ord}`;
      if (!availByAppAndOrder.has(k1)) availByAppAndOrder.set(k1, []);
      availByAppAndOrder.get(k1).push(row);

      const k2 = `${scopeKey}|${appLow}`;
      if (!availByAppQueue.has(k2)) availByAppQueue.set(k2, []);
      availByAppQueue.get(k2).push(row);
    }
    const k3 = `${scopeKey}|ord:${ord}`;
    if (!availByOrder.has(k3)) availByOrder.set(k3, []);
    availByOrder.get(k3).push(row);
  }

  const takeUnused = (list) => {
    if (!Array.isArray(list)) return null;
    for (const r of list) {
      if (r?.id && !usedIds.has(r.id)) {
        usedIds.add(r.id);
        return r;
      }
    }
    return null;
  };

  const rowsToUpsert = [];
  const rowsToInsert = [];

  for (const ent of Array.isArray(incomingEntries) ? incomingEntries : []) {
    const itemId = String(ent.outgoing_item_id || "");
    const ym = String(ent.period_ym || "").trim();
    const rowNumKey = ent.sheet_row_num != null ? `r:${ent.sheet_row_num}` : "";
    const colIdxKey = ent.sheet_col_idx != null ? `c:${ent.sheet_col_idx}` : "";
    const scopeKey = itemId && ym ? `iy:${itemId}:${ym}` : `rc:${rowNumKey}:${colIdxKey}`;
    const appLow = String(ent.external_app_id || "").trim().toLowerCase();
    const ord = Number(ent.block_order ?? 0);

    let matched = null;
    if (appLow) {
      matched = takeUnused(availByAppAndOrder.get(`${scopeKey}|${appLow}|${ord}`));
      if (!matched) matched = takeUnused(availByAppQueue.get(`${scopeKey}|${appLow}`));
    } else {
      matched = takeUnused(availByOrder.get(`${scopeKey}|ord:${ord}`));
    }

    if (matched?.id) {
      rowsToUpsert.push({
        ...ent,
        id: matched.id,
        ...(ent.override_payment_date === undefined && matched.override_payment_date !== undefined
          ? { override_payment_date: matched.override_payment_date }
          : {}),
        ...(ent.accounting_line_ids === undefined && matched.accounting_line_ids !== undefined
          ? { accounting_line_ids: matched.accounting_line_ids }
          : {}),
      });
    } else {
      rowsToInsert.push(ent);
    }
  }

  const staleIdsToDelete = (Array.isArray(existingRows) ? existingRows : [])
    .filter((r) => r?.id && !usedIds.has(r.id))
    .map((r) => r.id);

  return { rowsToUpsert, rowsToInsert, staleIdsToDelete };
}

/**
 * Persists reconciled `pulse_contractor_entries` preserving existing row IDs via
 * `.upsert(..., { onConflict: "id" })`, inserting only genuinely new blocks, and
 * deleting only removed block IDs.
 */
export async function applyContractorEntryDiffSafely({
  supabase,
  clientId,
  existingRows = [],
  incomingEntries = [],
}) {
  const { rowsToUpsert, rowsToInsert, staleIdsToDelete } = diffContractorEntriesPreservingIds(
    existingRows,
    incomingEntries
  );

  const upsertedBackups = [];
  for (let i = 0; i < rowsToUpsert.length; i += 200) {
    const chunk = rowsToUpsert.slice(i, i + 200);
    const { error } = await supabase
      .from("pulse_contractor_entries")
      .upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Failed upserting contractor entries: ${error.message}`);
    for (const r of chunk) {
      if (r?.id) upsertedBackups.push(r.id);
    }
  }

  for (let i = 0; i < rowsToInsert.length; i += 200) {
    const chunk = rowsToInsert.slice(i, i + 200);
    const { error } = await supabase
      .from("pulse_contractor_entries")
      .insert(chunk);
    if (error) {
      // Best-effort rollback of any upserted rows back to their prior snapshot
      const priorToRestore = (Array.isArray(existingRows) ? existingRows : []).filter((r) =>
        upsertedBackups.includes(r?.id)
      );
      if (priorToRestore.length > 0) {
        const { error: rbErr } = await supabase.from("pulse_contractor_entries").upsert(priorToRestore, { onConflict: "id" });
        if (rbErr) console.warn("[outgoingsContractorEntriesHelper] Rollback upsert failed:", rbErr.message);
      }
      throw new Error(`Failed inserting contractor entries: ${error.message}`);
    }
  }

  for (let i = 0; i < staleIdsToDelete.length; i += 200) {
    const chunk = staleIdsToDelete.slice(i, i + 200);
    const { error } = await supabase
      .from("pulse_contractor_entries")
      .delete()
      .eq("client_id", clientId)
      .in("id", chunk);
    if (error) throw new Error(`Failed deleting removed contractor entries: ${error.message}`);
  }

  return {
    upserted: rowsToUpsert.length,
    inserted: rowsToInsert.length,
    deleted: staleIdsToDelete.length,
  };
}

/**
 * Full implementation of `syncOutgoingsContractorEntriesForCells_` extracted from
 * `relationalWorkspaceOutgoingsService.js`, preserving existing UUIDs so
 * `pulse_payment_tranches` (`0074`) survive contractor cell edits.
 */
export async function syncOutgoingsContractorEntriesForCellsHelper({
  supabase,
  sbCtx,
  ymLookups,
  cellPayloads = [],
  headerRow = [],
  monthlyColSet,
  parseOutgoingsNotePartsFn,
  isPlaceholderExpenseFn,
  fetchAllPagedRowsFn,
  buildHeaderRowFromLookupsFn,
  parseOutgNotesTabToContractorEntriesFn,
  preserveContractorEntriesPhase1MetaFn,
}) {
  const validPayloads = (cellPayloads || []).filter(
    (p) =>
      (monthlyColSet.has(p.colIdx) || (Boolean(p.outgoingItemId) && /^\d{4}-\d{2}$/.test(String(p.periodYm || "")))) &&
      (Boolean(p.outgoingItemId) || (Number.isInteger(p.rowNum) && p.rowNum >= 13 && p.rowNum <= 111))
  );
  if (validPayloads.length === 0) return;

  const candidateAppIds = new Set();
  for (const p of validPayloads) {
    if (!p.noteStr || !p.noteStr.includes("{App ID:")) continue;
    const { blocks } = parseOutgoingsNotePartsFn(p.noteStr);
    for (const b of blocks) {
      if (b.appId && !isPlaceholderExpenseFn(b.appId, b.description, b.status)) {
        candidateAppIds.add(String(b.appId).trim());
      }
    }
  }
  const accCostFkByExtId = new Map();
  if (candidateAppIds.size > 0) {
    const cleanLowerSet = new Set();
    const candidateVariants = new Set();
    for (const rawId of candidateAppIds) {
      const s = String(rawId || "").trim();
      if (!s) continue;
      cleanLowerSet.add(s.toLowerCase());
      candidateVariants.add(s);
      candidateVariants.add(s.toLowerCase());
      candidateVariants.add(s.toUpperCase());
    }
    const variantList = [...candidateVariants];
    for (let i = 0; i < variantList.length; i += 200) {
      const chunk = variantList.slice(i, i + 200);
      const { data: fastRows, error: fastErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, external_id")
        .eq("client_id", sbCtx.clientId)
        .in("external_id", chunk);
      if (fastErr) throw new Error(`Failed loading accounting_direct_costs FKs: ${fastErr.message}`);
      for (const r of fastRows || []) {
        const k = String(r.external_id || "").trim().toLowerCase();
        if (k) accCostFkByExtId.set(k, r.id);
      }
    }
    const hasUnresolved = [...cleanLowerSet].some((k) => !accCostFkByExtId.has(k));
    if (hasUnresolved) {
      const { data: accRows, error: accErr } = await fetchAllPagedRowsFn(() =>
        supabase
          .from("accounting_direct_costs")
          .select("id, external_id")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      );
      if (accErr) throw new Error(`Failed loading accounting_direct_costs FKs: ${accErr.message}`);
      for (const r of accRows || []) {
        const k = String(r.external_id || "").trim().toLowerCase();
        if (k && !accCostFkByExtId.has(k)) accCostFkByExtId.set(k, r.id);
      }
    }
  }

  const allEntriesToInsert = [];
  const effectiveHeaderRow = Array.isArray(headerRow) && headerRow.length > 0 ? headerRow : buildHeaderRowFromLookupsFn(ymLookups);

  for (const p of validPayloads) {
    const resolvedPeriodYm = String(p.periodYm || ymLookups?.Outgoings?.colToYm?.get(p.colIdx) || "").trim();
    const cleanNote = String(p.noteStr || "");
    if (!cleanNote.trim()) continue;

    const synthRowNum = Number.isInteger(p.rowNum) && p.rowNum >= 13 && p.rowNum <= 111 ? p.rowNum : 13;
    const isInWindowCol = monthlyColSet.has(p.colIdx);
    const synthColIdx = isInWindowCol ? p.colIdx : 6;
    const valuesGrid = [];
    const formulasGrid = [];
    valuesGrid[0] = effectiveHeaderRow;
    if (!isInWindowCol && resolvedPeriodYm) {
      valuesGrid[0] = [...valuesGrid[0]];
      valuesGrid[0][synthColIdx] = resolvedPeriodYm;
    }
    valuesGrid[synthRowNum - 1] = [];
    valuesGrid[synthRowNum - 1][synthColIdx] = cleanNote;

    const rawEntries = parseOutgNotesTabToContractorEntriesFn({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      valuesGrid,
      formulasGrid,
      outgoingItemByRow: new Map([[synthRowNum, { id: p.outgoingItemId || null }]]),
      accCostFkByExtId,
      colToYm: isInWindowCol ? (ymLookups?.Outgoings?.colToYm || null) : new Map([[synthColIdx, resolvedPeriodYm]]),
    });
    for (const ent of rawEntries) {
      allEntriesToInsert.push({
        ...ent,
        ...(Number.isInteger(p.rowNum) ? {} : { sheet_row_num: null }),
        ...(isInWindowCol ? {} : { sheet_col_idx: null, period_ym: resolvedPeriodYm }),
      });
    }
  }

  await preserveContractorEntriesPhase1MetaFn({ supabase, clientId: sbCtx.clientId, entriesToInsert: allEntriesToInsert });

  // Snapshot existing rows so we preserve IDs and avoid ON DELETE CASCADE dropping pulse_payment_tranches
  const existingById = new Map();
  const snapTasks = [];
  for (const p of validPayloads) {
    if (Number.isInteger(p.rowNum) && Number.isInteger(p.colIdx)) {
      snapTasks.push(async () => {
        const { data: rows, error: snapErr } = await fetchAllPagedRowsFn((from, to) =>
          supabase
            .from("pulse_contractor_entries")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("sheet_row_num", p.rowNum)
            .eq("sheet_col_idx", p.colIdx)
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (snapErr) throw new Error(`Failed snapshotting contractor entries row ${p.rowNum} col ${p.colIdx}: ${snapErr.message}`);
        for (const r of rows || []) {
          if (r?.id) existingById.set(r.id, r);
        }
      });
    }
    const resolvedPeriodYm = String(p.periodYm || ymLookups?.Outgoings?.colToYm?.get(p.colIdx) || "").trim();
    if (p.outgoingItemId && resolvedPeriodYm) {
      snapTasks.push(async () => {
        const { data: rows, error: snapErr } = await fetchAllPagedRowsFn((from, to) =>
          supabase
            .from("pulse_contractor_entries")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("outgoing_item_id", p.outgoingItemId)
            .eq("period_ym", resolvedPeriodYm)
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (snapErr) throw new Error(`Failed snapshotting contractor entries item ${p.outgoingItemId} ym ${resolvedPeriodYm}: ${snapErr.message}`);
        for (const r of rows || []) {
          if (r?.id) existingById.set(r.id, r);
        }
      });
    }
  }
  for (let i = 0; i < snapTasks.length; i += 10) {
    await Promise.all(snapTasks.slice(i, i + 10).map((fn) => fn()));
  }

  await applyContractorEntryDiffSafely({
    supabase,
    clientId: sbCtx.clientId,
    existingRows: [...existingById.values()],
    incomingEntries: allEntriesToInsert,
  });
}
