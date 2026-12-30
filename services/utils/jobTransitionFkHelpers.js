/**
 * ============================================================================
 * JOB TRANSITION FOREIGN-KEY REPOINTING HELPERS
 * (`services/utils/jobTransitionFkHelpers.js`)
 * ============================================================================
 * Repoints nullable/SET-NULL and cascade-linked child foreign keys from an
 * outgoing `sourceJob.id` to its replacement `targetJobId` BEFORE deleting
 * `sourceJob` during move, tab-change, split, or retainer conversion flows.
 *
 * Strictly server-only (`AGENTS.md` Rules 15, 22).
 * ============================================================================
 */

function isOptionalTableMissingError_(err) {
  return Boolean(err && (err.code === "42P01" || err.code === "PGRST205"));
}

/**
 * Repoints child FK references from `fromJobId` to `toJobId` scoped to `clientId`.
 * Safely tolerates absent optional tables (`42P01` / `PGRST205`).
 *
 * @param {{
 *   supabase: any,
 *   clientId: string,
 *   fromJobId: string,
 *   toJobId: string,
 *   migrateBookings?: boolean,
 *   migrateRecognitionSchedules?: boolean,
 * }} params
 * @returns {Promise<{ repointedTables: string[] }>}
 */
export async function repointJobTransitionForeignKeys({
  supabase,
  clientId,
  fromJobId,
  toJobId,
  migrateBookings = false,
  migrateRecognitionSchedules = false,
}) {
  if (!supabase || !clientId || !fromJobId || !toJobId || fromJobId === toJobId) {
    return { repointedTables: [] };
  }

  /** @type {Array<[string, string]>} */
  const targets = [
    ["crm_deals_raw", "matched_job_id"],
    ["pulse_crm_overrides", "job_id"],
  ];
  if (migrateBookings) {
    targets.push(["pulse_booking_adjustments", "job_id"]);
  }
  if (migrateRecognitionSchedules) {
    targets.push(["pulse_job_recognition_schedules", "job_id"]);
  }

  const repointedTables = [];
  for (const [tableName, fkCol] of targets) {
    const { error } = await supabase
      .from(tableName)
      .update({ [fkCol]: toJobId })
      .eq("client_id", clientId)
      .eq(fkCol, fromJobId);
    if (error && !isOptionalTableMissingError_(error)) {
      throw new Error(`Failed repointing ${tableName}.${fkCol} during job transition: ${error.message}`);
    }
    if (!error) {
      repointedTables.push(tableName);
    }
  }

  return { repointedTables };
}
