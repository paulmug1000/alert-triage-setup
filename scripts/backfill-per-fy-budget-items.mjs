/**
 * ============================================================================
 * PULSE CLI — BACKFILL PER-FINANCIAL-YEAR BUDGET LISTS
 * ============================================================================
 * Migrates legacy shared `pulse_budget_items` rows (`fy_start_ym IS NULL`) into
 * independent per-FY rows (`fy_start_ym = "YYYY-MM"`) and tags/clones
 * `budget_rollups.salaryIncreaseRules` per FY while enabling
 * `budget_rollups.perFyListsEnabled = true`.
 *
 * Safety & Hardening:
 *   - Defaults to `--dry-run` (0 Supabase mutations). Pass `--apply` to write.
 *   - Checks for `pulse_budget_items.fy_start_ym` column (migration `0051`)
 *     first and prints clear instructions if the DDL hasn't been executed yet.
 *   - Re-entrant: skips clients already migrated (`perFyListsEnabled === true`
 *     with 0 untagged dynamic rows).
 *
 * Usage:
 *   node scripts/backfill-per-fy-budget-items.mjs
 *   node scripts/backfill-per-fy-budget-items.mjs --client "Client Name"
 *   node scripts/backfill-per-fy-budget-items.mjs --apply
 * ============================================================================
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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

loadEnvLocalIfNeeded();

const args = process.argv.slice(2);
const apply = args.includes("--apply") && !args.includes("--dry-run");
const clientFlagIdx = args.indexOf("--client");
const clientFilter =
  clientFlagIdx >= 0 && args[clientFlagIdx + 1]
    ? String(args[clientFlagIdx + 1]).trim().toLowerCase()
    : "";

const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
const {
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} = await import("../services/masterEngineService.js");
const { loadTenantKeyInfo, computeFyCalendar } = await import("../services/tenantKeyInfoService.js");
const {
  loadClientYmLookups_,
  resolveSemanticMonthlyColMap_,
  hydrateEntityFormulasAndNotes_,
  parseNumericOrDefault_,
} = await import("../services/relationalWorkspaceService.js");
const { convertColMapToYmMap, splitEntityFormulasAndNotes } = await import(
  "../services/phase8BridgeLayoutService.js"
);
const {
  isPerFyBudgetSection,
  parseBudgetDateToSerial,
  shiftBudgetDateByYears,
  normalizeBudgetCategoryName,
} = await import("../utils/budgetCalcHelper.js");
const { sanitizeFormulaInput } = await import("../utils/helpers.js");
const { redisClient } = await import("../services/redisClient.js");

// bridge-36m-only: one-off backfill splitting legacy 36-month bridge columns (G/V/AK) into per-FY items
const FY_MONTH_START_COLS = [6, 21, 36];

function extractFyMonthMapsForBand_(row, fyIdx, ymLookups) {
  const startCol = FY_MONTH_START_COLS[fyIdx];
  const ymToCol = ymLookups?.Budget?.ymToCol;
  const colToYm = ymLookups?.Budget?.colToYm;
  const srcMonthly = resolveSemanticMonthlyColMap_(row, "monthly_ym_values", "monthly_values", ymToCol);
  const { customFormulas: srcFormulas, cellNotes: srcNotes } = hydrateEntityFormulasAndNotes_(row, {
    entityType: "budget_item",
    ymLookup: ymLookups?.Budget || null,
  });

  const bandMonthly = {};
  const bandFormulas = {};
  const bandNotes = {};
  let hasActivity = false;

  for (let m = 0; m < 12; m++) {
    const cIdx = startCol + m;
    const key = String(cIdx);
    const val = parseNumericOrDefault_(srcMonthly[key], 0);
    if (Object.prototype.hasOwnProperty.call(srcMonthly, key) && srcMonthly[key] !== "" && srcMonthly[key] !== null) {
      bandMonthly[key] = Math.round(val * 100) / 100;
      if (Math.abs(val) > 0.005) hasActivity = true;
    }
    if (String(srcFormulas[key] || "").trim() !== "") {
      bandFormulas[key] = srcFormulas[key];
      hasActivity = true;
    }
    if (srcFormulas[`fg:${key}`] === "") {
      bandFormulas[`fg:${key}`] = "";
    }
    if (String(srcNotes[key] || "").trim() !== "") {
      bandNotes[key] = srcNotes[key];
      hasActivity = true;
    }
  }

  // Carry scalar metadata formulas/notes cleanly across FY bands
  for (const scalarK of ["0", "1", "2", "3", "4"]) {
    if (String(srcFormulas[scalarK] || "").trim() !== "") bandFormulas[scalarK] = srcFormulas[scalarK];
    if (String(srcNotes[scalarK] || "").trim() !== "") bandNotes[scalarK] = srcNotes[scalarK];
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: bandFormulas,
      cell_notes: bandNotes,
      field_formulas: {},
      field_notes: {},
    },
    tabName: "Budget",
    colToYm,
  });

  return {
    hasActivity,
    monthlyValues: bandMonthly,
    monthlyYmValues: convertColMapToYmMap(bandMonthly, colToYm),
    customFormulas: bandFormulas,
    cellNotes: bandNotes,
    fieldFormulas: split.fieldFormulas,
    fieldNotes: split.fieldNotes,
  };
}

async function fetchAllBudgetItems_(supabase, clientId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_budget_items")
      .select(
        "id, client_id, client_name, section, sort_order, sheet_row_num, fy_start_ym, name, equiv_salary, start_date, end_date, delivery_pct, making_up_cos_pct, monthly_values, monthly_ym_values, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes"
      )
      .eq("client_id", clientId)
      .order("sheet_row_num", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed loading pulse_budget_items: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return rows;
}

async function main() {
  const supabase = getSupabaseAdmin();

  // Pre-flight check: verify 0051_budget_per_fy_lists.sql has added fy_start_ym
  const { error: schemaErr } = await supabase
    .from("pulse_budget_items")
    .select("id, fy_start_ym")
    .limit(1);

  if (schemaErr) {
    const msg = String(schemaErr.message || "");
    if (/fy_start_ym/i.test(msg) || /column.*does not exist/i.test(msg)) {
      console.error("\n[PRE-FLIGHT] Column `pulse_budget_items.fy_start_ym` does not exist yet.");
      console.error(
        "Please execute `pulse-management-system/supabase/migrations/0051_budget_per_fy_lists.sql` in the Supabase SQL Editor first, then re-run this script.\n"
      );
      process.exitCode = apply ? 1 : 0;
      return;
    }
    throw new Error(`Pre-flight schema check failed: ${msg}`);
  }

  const { data: clients, error: clientsErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata, client_sheet_id, master_sheet_id")
    .eq("status", "live")
    .order("client_name", { ascending: true })
    .range(0, 999);

  if (clientsErr) {
    throw new Error(`Failed loading live clients: ${clientsErr.message}`);
  }

  const targets = (clients || []).filter((c) => {
    if (clientFilter && !String(c.client_name || "").toLowerCase().includes(clientFilter)) {
      return false;
    }
    return true;
  });

  console.log(
    `\nPer-FY Budget Backfill (${apply ? "APPLY" : "DRY-RUN"}) — ${targets.length} live client(s)\n`
  );

  let updatedClients = 0;
  let skippedClients = 0;
  let errorCount = 0;

  for (const client of targets) {
    try {
      const sbCtx = await resolveSupabaseSheetContext({
        clientName: client.client_name,
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
      });

      const [budgetRows, nbRes, tki, ymLookups] = await Promise.all([
        fetchAllBudgetItems_(supabase, sbCtx.clientId),
        supabase
          .from("pulse_nb_to_find")
          .select("id, budget_rollups")
          .eq("client_id", sbCtx.clientId)
          .maybeSingle(),
        loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
        loadClientYmLookups_(sbCtx, supabase),
      ]);
      if (nbRes.error) throw new Error(`Failed loading pulse_nb_to_find: ${nbRes.error.message}`);

      const nbRow = nbRes.data || null;
      const rollups =
        nbRow?.budget_rollups && typeof nbRow.budget_rollups === "object" ? nbRow.budget_rollups : {};
      const alreadyEnabled = rollups.perFyListsEnabled === true;

      const fyStartYms = FY_MONTH_START_COLS.map((c) => String(ymLookups?.Budget?.colToYm?.get(c) || "").trim());
      const fy0 = fyStartYms[0];
      if (!fy0) {
        console.log(`- ${client.client_name}: skipped (could not resolve FY1 start month)`);
        skippedClients++;
        continue;
      }

      const untaggedDynamic = budgetRows.filter(
        (r) =>
          isPerFyBudgetSection(r.section, Number(r.sheet_row_num)) &&
          !String(r.fy_start_ym || "").trim()
      );
      const existingTaggedByFyAndRow = new Set(
        budgetRows
          .filter((r) => String(r.fy_start_ym || "").trim())
          .map((r) => `${String(r.fy_start_ym).trim()}:${r.section}:${r.sheet_row_num}`)
      );

      if (alreadyEnabled && untaggedDynamic.length === 0) {
        console.log(`- ${client.client_name}: already migrated (${budgetRows.length} rows)`);
        skippedClients++;
        continue;
      }

      const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount: 3 }) : null;
      const toUpdate = [];
      const toInsert = [];
      const clonedEmpMapByFy = { 1: new Map(), 2: new Map() };
      const clonedRowMapByFy = { 1: new Map(), 2: new Map() };

      for (const r of untaggedDynamic) {
        const rn = Number(r.sheet_row_num);
        const sec = r.section;
        const name = String(r.name || "").trim();
        const isSalary = sec === "salary";

        // 1. Tag the legacy row with FY1 (and preserve its FY1 band values cleanly)
        toUpdate.push({ id: r.id, patch: { fy_start_ym: fy0 } });

        // 2. Clone into FY2 / FY3 where active or employed
        for (const fyIdx of [1, 2]) {
          const targetFyYm = fyStartYms[fyIdx];
          if (!targetFyYm) continue;
          const dupKey = `${targetFyYm}:${sec}:${rn}`;
          if (existingTaggedByFyAndRow.has(dupKey)) continue;

          if (isSalary) {
            const hasEmp = name !== "" || Number(r.equiv_salary) > 0;
            if (!hasEmp) continue;
            const fyStartSerial =
              cal?.months?.[fyIdx * 12]?.startSerial ?? parseBudgetDateToSerial(`${targetFyYm}-01`);
            const endSerial = r.end_date ? parseBudgetDateToSerial(r.end_date) : null;
            if (endSerial !== null && fyStartSerial !== null && endSerial < fyStartSerial) {
              continue; // Already left before this FY began
            }

            const newId = crypto.randomUUID();
            const band = extractFyMonthMapsForBand_(r, fyIdx, ymLookups);
            const rawScalars = r.raw_scalars && typeof r.raw_scalars === "object" ? { ...r.raw_scalars } : {};
            if (name) rawScalars["0"] = sanitizeFormulaInput(name);

            toInsert.push({
              id: newId,
              client_id: sbCtx.clientId,
              client_name: r.client_name || sbCtx.clientName,
              section: sec,
              sort_order: r.sort_order ?? rn,
              sheet_row_num: rn,
              fy_start_ym: targetFyYm,
              name: r.name || "",
              equiv_salary: r.equiv_salary ?? 0,
              start_date: r.start_date || "",
              end_date: r.end_date || "",
              delivery_pct: r.delivery_pct ?? 0,
              making_up_cos_pct: r.making_up_cos_pct ?? 0,
              raw_scalars: rawScalars,
              monthly_values: band.monthlyValues,
              monthly_ym_values: band.monthlyYmValues,
              fy_totals: {},
              custom_formulas: band.customFormulas,
              cell_notes: band.cellNotes,
              field_formulas: band.fieldFormulas,
              field_notes: band.fieldNotes,
            });
            const meta = { id: newId, sheetRow: rn, name: r.name || "" };
            clonedEmpMapByFy[fyIdx].set(String(r.id), meta);
            if (Number.isInteger(rn)) clonedRowMapByFy[fyIdx].set(rn, meta);
            existingTaggedByFyAndRow.add(dupKey);
          } else {
            const band = extractFyMonthMapsForBand_(r, fyIdx, ymLookups);
            if (!name && !band.hasActivity) continue;
            // Clone contractor/expense row when it had name OR non-zero/formula/note activity in FY2/FY3.
            // (If named and zero in FY2/FY3, skip when strictly empty so blank FY starts clean; only clone if active in that FY!)
            if (!band.hasActivity) continue;

            const newId = crypto.randomUUID();
            toInsert.push({
              id: newId,
              client_id: sbCtx.clientId,
              client_name: r.client_name || sbCtx.clientName,
              section: sec,
              sort_order: r.sort_order ?? rn,
              sheet_row_num: rn,
              fy_start_ym: targetFyYm,
              name: r.name || "",
              equiv_salary: 0,
              start_date: "",
              end_date: "",
              delivery_pct: r.delivery_pct ?? (sec === "contractor" ? 1 : 0),
              making_up_cos_pct: 0,
              raw_scalars: r.raw_scalars && typeof r.raw_scalars === "object" ? { ...r.raw_scalars } : {},
              monthly_values: band.monthlyValues,
              monthly_ym_values: band.monthlyYmValues,
              fy_totals: {},
              custom_formulas: band.customFormulas,
              cell_notes: band.cellNotes,
              field_formulas: band.fieldFormulas,
              field_notes: band.fieldNotes,
            });
            existingTaggedByFyAndRow.add(dupKey);
          }
        }
      }

      // Migrate & clone salaryIncreaseRules across active FYs so calculations stay 100% identical
      const prevRules = Array.isArray(rollups.salaryIncreaseRules) ? rollups.salaryIncreaseRules : [];
      const nextRules = [];
      for (const rule of prevRules) {
        if (!rule || typeof rule !== "object") continue;
        if (String(rule.fyStartYm || "").trim()) {
          nextRules.push(rule);
          continue;
        }
        nextRules.push({ ...rule, fyStartYm: fy0 });

        for (const fyIdx of [1, 2]) {
          const targetFyYm = fyStartYms[fyIdx];
          if (!targetFyYm || clonedEmpMapByFy[fyIdx].size === 0) continue;
          const empMap = clonedEmpMapByFy[fyIdx];
          const rowMap = clonedRowMapByFy[fyIdx];
          if (rule.scope !== "all") {
            const mapped =
              (rule.employeeId && empMap.get(String(rule.employeeId))) ||
              (Number.isInteger(Number(rule.sheetRow)) && rowMap.get(Number(rule.sheetRow))) ||
              null;
            if (!mapped) continue;
            nextRules.push({
              ...rule,
              id: `inc_${crypto.randomUUID()}`,
              fyStartYm: targetFyYm,
              employeeId: mapped.id,
              sheetRow: mapped.sheetRow,
              employeeName: mapped.name || rule.employeeName || "",
            });
          } else {
            const exclIds = [];
            const exclRows = [];
            const exclNames = [];
            const addEx = (m) => {
              if (!m) return;
              if (!exclIds.includes(m.id)) exclIds.push(m.id);
              if (!exclRows.includes(m.sheetRow)) exclRows.push(m.sheetRow);
              if (m.name && !exclNames.includes(m.name)) exclNames.push(m.name);
            };
            for (const eid of Array.isArray(rule.excludedEmployeeIds) ? rule.excludedEmployeeIds : []) {
              addEx(empMap.get(String(eid)));
            }
            for (const sr of Array.isArray(rule.excludedSheetRows) ? rule.excludedSheetRows : []) {
              addEx(rowMap.get(Number(sr)));
            }
            nextRules.push({
              ...rule,
              id: `inc_${crypto.randomUUID()}`,
              fyStartYm: targetFyYm,
              excludedEmployeeIds: exclIds,
              excludedSheetRows: exclRows,
              excludedEmployeeNames:
                exclNames.length > 0
                  ? exclNames
                  : Array.isArray(rule.excludedEmployeeNames)
                    ? rule.excludedEmployeeNames
                    : [],
            });
          }
        }
      }

      if (apply) {
        for (let i = 0; i < toUpdate.length; i += 25) {
          const slice = toUpdate.slice(i, i + 25);
          const results = await Promise.all(
            slice.map(({ id, patch }) =>
              supabase
                .from("pulse_budget_items")
                .update(patch)
                .eq("id", id)
                .eq("client_id", sbCtx.clientId)
            )
          );
          const failed = results.find((r) => r.error)?.error;
          if (failed) throw new Error(`Failed updating legacy rows: ${failed.message}`);
        }
        if (toInsert.length > 0) {
          for (let i = 0; i < toInsert.length; i += 100) {
            const slice = toInsert.slice(i, i + 100);
            const { error: insErr } = await supabase.from("pulse_budget_items").insert(slice);
            if (insErr) throw new Error(`Failed inserting cloned per-FY rows: ${insErr.message}`);
          }
        }

        const nextRollups = {
          ...rollups,
          perFyListsEnabled: true,
          salaryIncreaseRules: nextRules,
        };
        if (nbRow?.id) {
          const { error: nbUpdErr } = await supabase
            .from("pulse_nb_to_find")
            .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
            .eq("id", nbRow.id)
            .eq("client_id", sbCtx.clientId);
          if (nbUpdErr) throw new Error(`Failed updating budget_rollups: ${nbUpdErr.message}`);
        } else {
          const { error: nbInsErr } = await supabase
            .from("pulse_nb_to_find")
            .insert({
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              use_targets: "No",
              use_budget_for_targets: "No",
              direct_costs_pct: "0%",
              budget_rollups: { rowCount: 260, rows: {}, ...nextRollups },
            });
          if (nbInsErr) throw new Error(`Failed creating pulse_nb_to_find row: ${nbInsErr.message}`);
        }

        await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
          deferBackgroundRecompute: true,
          deferComparisonRecompute: true,
        });
      }

      updatedClients++;
      console.log(
        `- ${client.client_name}: tagged=${toUpdate.length}, cloned=${toInsert.length}, rules=${prevRules.length}->${nextRules.length}${apply ? " [APPLIED]" : " [DRY-RUN]"}`
      );
    } catch (err) {
      errorCount++;
      console.error(`! ${client.client_name}: ERROR — ${err.message}`);
    }
  }

  if (apply) {
    await flushImmediateAndScheduleBackgroundClientRecomputes().catch(() => {});
  }

  console.log(
    `\nSummary: clientsUpdated=${updatedClients}, skipped=${skippedClients}, errors=${errorCount}\n`
  );
  if (errorCount > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  if (redisClient?.isOpen) {
    await redisClient.quit().catch(() => {});
  }
}
