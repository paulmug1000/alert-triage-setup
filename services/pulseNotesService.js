import { getSharedMailTransporter } from "./mailTransport.js";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers.js";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import {
  getAllUsers,
  isUserAuthorizedForClient,
  canViewSalariesAndDividends,
  matchesClientName,
  DEFAULT_AC_SHEET_ID,
} from "./userPermissions.js";
import { logPulseActivity } from "./pulseLogger.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sendMobilePushToUsers } from "./mobilePushService.js";
import { escapeIlikeExact, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import {
  ALL_NOTE_ENTITY_TYPES,
  SCREEN_ENTITY_TYPES,
  isRestrictedNoteEntityType,
  getPortalViewForNote,
  getEntityTypeDisplayLabel,
  normalizeNoteSegment,
  normalizeAmountFingerprint,
  normalizeDateFingerprint,
  buildJobNoteKey,
  buildContractorBillNoteKey,
  buildContractorRowNoteKey,
  buildDividendRowNoteKey,
  buildEmployeeNoteKey,
  buildOutgoingRowNoteKey,
} from "../utils/pulseNotesKeys.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_NOTE_BODY_LEN = 4000;
const MAX_REPLY_BODY_LEN = 2500;
const MAX_LABEL_LEN = 300;

function isMissingTableError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    (msg.includes("pulse_note") && (msg.includes("does not exist") || msg.includes("schema cache")))
  );
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatUkDateTime(iso) {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/London",
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

function sanitizeNoteText(val, maxLen = MAX_NOTE_BODY_LEN) {
  return String(val ?? "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, maxLen);
}

function sanitizeContextMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  try {
    const serialized = JSON.stringify(meta);
    if (serialized.length > 24000) {
      return { truncated: true };
    }
    return JSON.parse(serialized);
  } catch {
    return {};
  }
}

function isStaffUser(user) {
  if (!user || user.isReadOnly) return false;
  return Boolean(user.isAdmin || user.role === "Admin" || user.role === "ClientManager");
}

function isStaffAccount(user) {
  if (!user) return false;
  return Boolean(user.isAdmin || user.role === "Admin" || user.role === "ClientManager");
}

function isUnreadReplyForViewer(row, sessionUser = null) {
  if (!row?.client_unread_reply) return false;
  const authorEmail = String(row.author_email || "").trim().toLowerCase();
  const resolvedByEmail = String(row.resolved_by_email || "").trim().toLowerCase();
  // A note resolved by its own author cannot still have an unread reply pending
  if (row.status === "resolved" && authorEmail && resolvedByEmail && authorEmail === resolvedByEmail) {
    return false;
  }
  if (!sessionUser) return false;
  const viewerEmail = String(sessionUser.email || "").trim().toLowerCase();
  // Whoever resolved the note has already seen it
  if (row.status === "resolved" && viewerEmail && resolvedByEmail && resolvedByEmail === viewerEmail) {
    return false;
  }
  // Staff (Admin / ClientManager) only see an unread-reply badge for notes they authored;
  // client-authored notes with client_unread_reply=true are notifications awaiting the client.
  if (isStaffAccount(sessionUser)) {
    return Boolean(viewerEmail && authorEmail && authorEmail === viewerEmail);
  }
  return true;
}

function mapReplyRow(r, sessionUser = null) {
  if (!r) return null;
  const rawBody = r.body || "";
  return {
    id: r.id,
    noteId: r.note_id,
    body: sessionUser?.isAdmin ? rawBody : sanitizeSpreadsheetTerms(rawBody),
    authorEmail: r.author_email || "",
    authorName: r.author_name || r.author_email || "",
    authorRole: r.author_role || "ClientUser",
    isStaffReply: Boolean(r.is_staff_reply),
    createdAt: r.created_at || "",
    updatedAt: r.updated_at || "",
  };
}

function mapNoteRow(r, replies = [], sessionUser = null) {
  if (!r) return null;
  const rawLabel = r.entity_label || "";
  const rawBody = r.body || "";
  return {
    id: r.id,
    clientId: r.client_id || null,
    jobId: r.job_id || null,
    employeeId: r.employee_id || null,
    outgoingItemId: r.outgoing_item_id || null,
    contractorEntryId: r.contractor_entry_id || null,
    clientName: r.client_name || "",
    scopeType: r.scope_type || "entity",
    entityType: r.entity_type || "job",
    entityKey: r.entity_key || "",
    parentEntityKey: r.parent_entity_key || "",
    entityLabel: sessionUser?.isAdmin ? rawLabel : sanitizeSpreadsheetTerms(rawLabel),
    contextMeta: r.context_meta && typeof r.context_meta === "object" ? r.context_meta : {},
    visibilityScope: r.visibility_scope || "standard",
    body: sessionUser?.isAdmin ? rawBody : sanitizeSpreadsheetTerms(rawBody),
    notifyManager: Boolean(r.notify_manager),
    status: r.status || "note",
    authorEmail: r.author_email || "",
    authorName: r.author_name || r.author_email || "",
    authorRole: r.author_role || "ClientUser",
    notifiedEmails: Array.isArray(r.notified_emails) ? r.notified_emails : [],
    notifiedAt: r.notified_at || null,
    resolvedByEmail: r.resolved_by_email || "",
    resolvedByName: r.resolved_by_name || "",
    resolvedAt: r.resolved_at || null,
    clientUnreadReply: isUnreadReplyForViewer(r, sessionUser),
    createdAt: r.created_at || "",
    updatedAt: r.updated_at || "",
    replies: Array.isArray(replies) ? replies : [],
  };
}

function isEmbeddedRelationError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return code === "PGRST200" || msg.includes("relationship");
}

function mapNoteRowWithEmbeddedReplies(r, sessionUser = null) {
  if (!r) return null;
  const rawReplies = Array.isArray(r.pulse_note_replies) ? [...r.pulse_note_replies] : [];
  rawReplies.sort((a, b) => String(a?.created_at || "").localeCompare(String(b?.created_at || "")));
  return mapNoteRow(r, rawReplies.map((rr) => mapReplyRow(rr, sessionUser)).filter(Boolean), sessionUser);
}

function createEmailTransporter() {
  const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
  const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
  const appUrl = process.env.APP_BASE_URL || "https://app.pulsedashboard.co.uk";
  if (!emailPass) {
    return { transporter: null, emailUser, appUrl };
  }
  const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
  return { transporter, emailUser, appUrl };
}

async function resolveManagerRecipientsForClient(clientName) {
  let allUsers = [];
  try {
    allUsers = await getAllUsers(null, DEFAULT_AC_SHEET_ID, false);
  } catch (err) {
    console.warn("[pulseNotes] Failed to load users for manager lookup:", err?.message);
  }

  const activeManagers = (allUsers || []).filter((u) => {
    if (u.status !== "Active" || u.role !== "ClientManager" || !u.email || !u.email.includes("@")) {
      return false;
    }
    if (u.assignedClients === "*") return true;
    if (Array.isArray(u.assignedClients)) {
      return u.assignedClients.some((assigned) => matchesClientName(assigned, clientName));
    }
    return false;
  });

  // Fallback to active Admins if no ClientManager is assigned to this client
  const recipients = activeManagers.length > 0
    ? activeManagers
    : (allUsers || []).filter((u) => u.status === "Active" && Boolean(u.isAdmin) && u.email && u.email.includes("@"));

  const seen = new Set();
  const deduped = [];
  for (const r of recipients) {
    const email = String(r.email || "").trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    deduped.push({ email: r.email.trim(), name: r.name || email.split("@")[0] });
  }
  return deduped;
}

function renderScenarioSummaryHtml(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || !snapshot.hasChanges) return "";
  const lines = [];
  if (Array.isArray(snapshot.confirmedPipelineJobs) && snapshot.confirmedPipelineJobs.length > 0) {
    lines.push(
      `<li><strong>Pipeline treated as confirmed:</strong> ${escapeHtml(snapshot.confirmedPipelineJobs.join(", "))}</li>`
    );
  }
  if (Array.isArray(snapshot.excludedPipelineJobs) && snapshot.excludedPipelineJobs.length > 0) {
    lines.push(
      `<li><strong>Pipeline excluded:</strong> ${escapeHtml(snapshot.excludedPipelineJobs.join(", "))}</li>`
    );
  }
  if (Array.isArray(snapshot.disabledNBMonths) && snapshot.disabledNBMonths.length > 0) {
    lines.push(
      `<li><strong>New business to find excluded:</strong> ${escapeHtml(snapshot.disabledNBMonths.join(", "))}</li>`
    );
  }
  if (Array.isArray(snapshot.adjustments) && snapshot.adjustments.length > 0) {
    const adjSummary = snapshot.adjustments
      .slice(0, 12)
      .map((a) => `${a.category} (${a.month}): ${a.currencySymbol || "£"}${Number(a.amount).toLocaleString("en-GB")}`)
      .join("; ");
    const more = snapshot.adjustments.length > 12 ? ` (+${snapshot.adjustments.length - 12} more)` : "";
    lines.push(`<li><strong>Scenario adjustments:</strong> ${escapeHtml(adjSummary + more)}</li>`);
  }
  if (lines.length === 0) return "";
  return `
    <div style="margin-top:16px;padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;color:#334155;">
      <div style="font-weight:700;color:#0f172a;margin-bottom:6px;">Scenario snapshot (${escapeHtml(snapshot.fyLabel || "Current year")})</div>
      <ul style="margin:0;padding-left:18px;line-height:1.5;">${lines.join("")}</ul>
    </div>
  `;
}

async function sendManagerNoteNotificationEmail({
  note,
  recipients,
  replyBody = "",
  replyAuthorName = "",
  isFollowUpReply = false,
}) {
  if (!recipients || recipients.length === 0) return;
  const { transporter, emailUser, appUrl } = createEmailTransporter();
  const clientName = note.clientName || "Client";
  const typeLabel = getEntityTypeDisplayLabel(note.entityType);
  const targetLabel = sanitizeSpreadsheetTerms(note.entityLabel || typeLabel);
  const cleanNoteBody = sanitizeSpreadsheetTerms(note.body || "");
  const cleanReplyBody = sanitizeSpreadsheetTerms(replyBody || "");
  const actorName = isFollowUpReply ? (replyAuthorName || note.authorName) : note.authorName;
  const pmaLink = `${appUrl}/pma?nav=notes&client=${encodeURIComponent(clientName)}&noteId=${encodeURIComponent(note.id)}`;

  const subject = isFollowUpReply
    ? `[Pulse] Client reply from ${clientName}: ${targetLabel}`
    : `[Pulse] Note from ${clientName}: ${targetLabel}`;

  const scenarioHtml = renderScenarioSummaryHtml(note.contextMeta?.scenarioSnapshot);

  const html = `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:24px;color:#1e293b;">
      <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;box-shadow:0 4px 6px -1px rgba(0,0,0,0.05);">
        <div style="background:#0047AB;padding:20px 28px;color:#ffffff;">
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;opacity:0.85;margin-bottom:4px;">
            Pulse client note
          </div>
          <h1 style="margin:0;font-size:20px;font-weight:700;">
            ${isFollowUpReply ? "New reply from client" : "Client requested your attention"}
          </h1>
        </div>
        <div style="padding:26px 28px;">
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;margin-bottom:16px;font-size:13px;">
            <div style="margin-bottom:4px;"><span style="color:#64748b;">Client:</span> <strong>${escapeHtml(clientName)}</strong></div>
            <div style="margin-bottom:4px;"><span style="color:#64748b;">Area:</span> <strong>${escapeHtml(typeLabel)}</strong> &mdash; ${escapeHtml(targetLabel)}</div>
            <div><span style="color:#64748b;">From:</span> <strong>${escapeHtml(actorName || "Client user")}</strong> &middot; ${escapeHtml(formatUkDateTime(new Date().toISOString()))}</div>
          </div>

          <div style="background:#fffbeb;border:1px solid #fde68a;border-left:4px solid #f59e0b;border-radius:8px;padding:14px 16px;font-size:14px;line-height:1.55;color:#1e293b;white-space:pre-wrap;">${escapeHtml(isFollowUpReply ? cleanReplyBody : cleanNoteBody)}</div>

          ${isFollowUpReply && cleanNoteBody ? `<div style="margin-top:12px;font-size:12px;color:#64748b;"><strong>Original note:</strong> ${escapeHtml(cleanNoteBody.slice(0, 280))}${cleanNoteBody.length > 280 ? "..." : ""}</div>` : ""}

          ${scenarioHtml}

          <div style="text-align:center;margin-top:24px;">
            <a href="${pmaLink}" style="display:inline-block;background:#0047AB;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 24px;border-radius:8px;">
              View and reply in PMA &rarr;
            </a>
          </div>
        </div>
        <div style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8;text-align:center;">
          Pulse Management Area &middot; Client notes notification
        </div>
      </div>
    </div>
  `;

  const text = `${isFollowUpReply ? "Client reply" : "Client note"} for ${clientName}\nArea: ${typeLabel} — ${targetLabel}\nFrom: ${actorName}\n\n${isFollowUpReply ? cleanReplyBody : cleanNoteBody}\n\nView and reply in PMA: ${pmaLink}`;

  const toAddresses = recipients.map((r) => r.email).filter(Boolean);
  if (!transporter) {
    console.log(`[pulseNotes] Simulated manager email to ${toAddresses.join(", ")}: ${subject}`);
    return;
  }

  try {
    await transporter.sendMail({
      from: `"Pulse" <${emailUser}>`,
      to: toAddresses.join(", "),
      subject,
      text,
      html,
    });
  } catch (err) {
    console.error("[pulseNotes] Failed sending manager email:", err?.message);
  }
}

async function sendClientReplyNotificationEmail({
  note,
  recipientEmail,
  recipientName,
  staffName,
  replyBody = "",
  isResolvedNotice = false,
}) {
  if (!recipientEmail || !recipientEmail.includes("@")) return;
  const { transporter, emailUser, appUrl } = createEmailTransporter();
  const clientName = note.clientName || "Client";
  const typeLabel = getEntityTypeDisplayLabel(note.entityType);
  const targetLabel = sanitizeSpreadsheetTerms(note.entityLabel || typeLabel);
  const cleanNoteBody = sanitizeSpreadsheetTerms(note.body || "");
  const cleanReplyBody = sanitizeSpreadsheetTerms(replyBody || "");
  const view = getPortalViewForNote(note);
  const pulseLink = `${appUrl}/pulse?client=${encodeURIComponent(clientName)}&view=${encodeURIComponent(view)}&noteId=${encodeURIComponent(note.id)}`;

  const subject = isResolvedNotice
    ? `[Pulse] Your note was marked as resolved (${clientName})`
    : `[Pulse] ${staffName || "Your client manager"} replied to your note (${clientName})`;

  const heading = isResolvedNotice
    ? "Your note has been marked as resolved"
    : "New reply on your note";

  const bodyBlock = isResolvedNotice
    ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-left:4px solid #16a34a;border-radius:8px;padding:14px 16px;font-size:14px;line-height:1.55;color:#14532d;"><strong>${escapeHtml(staffName || "Your client manager")}</strong> marked your note as resolved.</div>`
    : `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-left:4px solid #0047AB;border-radius:8px;padding:14px 16px;font-size:14px;line-height:1.55;color:#1e293b;white-space:pre-wrap;">${escapeHtml(cleanReplyBody)}</div>`;

  const html = `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:24px;color:#1e293b;">
      <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;box-shadow:0 4px 6px -1px rgba(0,0,0,0.05);">
        <div style="background:#0047AB;padding:20px 28px;color:#ffffff;">
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;opacity:0.85;margin-bottom:4px;">
            Pulse update
          </div>
          <h1 style="margin:0;font-size:20px;font-weight:700;">${heading}</h1>
        </div>
        <div style="padding:26px 28px;">
          <p style="margin:0 0 14px 0;font-size:14px;color:#334155;">
            Hello ${escapeHtml(recipientName || "there")},
          </p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;margin-bottom:16px;font-size:13px;">
            <div style="margin-bottom:4px;"><span style="color:#64748b;">Company:</span> <strong>${escapeHtml(clientName)}</strong></div>
            <div style="margin-bottom:4px;"><span style="color:#64748b;">Item:</span> <strong>${escapeHtml(typeLabel)}</strong> &mdash; ${escapeHtml(targetLabel)}</div>
            <div><span style="color:#64748b;">Updated by:</span> <strong>${escapeHtml(staffName || "Client manager")}</strong></div>
          </div>

          ${bodyBlock}

          ${cleanNoteBody ? `<div style="margin-top:14px;font-size:12px;color:#64748b;"><strong>Your original note:</strong> ${escapeHtml(cleanNoteBody.slice(0, 280))}${cleanNoteBody.length > 280 ? "..." : ""}</div>` : ""}

          <div style="text-align:center;margin-top:24px;">
            <a href="${pulseLink}" style="display:inline-block;background:#0047AB;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 24px;border-radius:8px;">
              Open in Pulse &rarr;
            </a>
          </div>
        </div>
        <div style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8;text-align:center;">
          Pulse &middot; Client notes update
        </div>
      </div>
    </div>
  `;

  const text = `${heading}\nCompany: ${clientName}\nItem: ${typeLabel} — ${targetLabel}\n\n${isResolvedNotice ? `Marked as resolved by ${staffName || "your client manager"}.` : cleanReplyBody}\n\nOpen in Pulse: ${pulseLink}`;

  if (!transporter) {
    console.log(`[pulseNotes] Simulated client reply email to ${recipientEmail}: ${subject}`);
    return;
  }

  try {
    await transporter.sendMail({
      from: `"Pulse" <${emailUser}>`,
      to: recipientEmail,
      subject,
      text,
      html,
    });
  } catch (err) {
    console.error("[pulseNotes] Failed sending client reply email:", err?.message);
  }
}

async function resolveClientRecord(sb, clientName) {
  if (!sb || !clientName) return null;
  try {
    const { data } = await sb
      .from("clients")
      .select("id, client_name")
      .ilike("client_name", escapeIlikeExact(clientName))
      .limit(1);
    return data?.[0] || null;
  } catch {
    return null;
  }
}

function buildSummaryBucket() {
  return {
    count: 0,
    openNotifyCount: 0,
    unreadReplyCount: 0,
    hasNotified: false,
    latestSnippet: "",
    latestAuthor: "",
    latestAt: "",
  };
}

function addNoteToBucket(bucket, row, viewerUnread = Boolean(row.client_unread_reply), isSysAdmin = false) {
  bucket.count += 1;
  if (row.notify_manager && row.status === "open") {
    bucket.openNotifyCount += 1;
  }
  if (row.notify_manager) {
    bucket.hasNotified = true;
  }
  if (viewerUnread) {
    bucket.unreadReplyCount += 1;
  }
  if (!bucket.latestAt || String(row.created_at || "") > bucket.latestAt) {
    bucket.latestAt = row.created_at || "";
    bucket.latestAuthor = row.author_name || row.author_email || "";
    const rawText = String(row.body || "").trim();
    const text = isSysAdmin ? rawText : sanitizeSpreadsheetTerms(rawText);
    bucket.latestSnippet = text.length > 90 ? `${text.slice(0, 87)}...` : text;
  }
}

export async function getClientNoteSummaries({ clientName, includeRestricted = true, sessionUser = null }) {
  const empty = {
    byEntityKey: {},
    byParentKey: {},
    byJobId: {},
    byEmployeeId: {},
    byOutgoingItemId: {},
    byContractorEntryId: {},
    jobChildNotesByParent: {},
    totalCount: 0,
    openNotifyCount: 0,
    unreadReplyCount: 0,
  };
  if (!isSupabaseConfigured() || !clientName) return empty;
  const sb = getSupabaseAdmin();
  if (!sb) return empty;

  const rows = [];
  for (let from = 0; ; from += 1000) {
    let query = sb
      .from("pulse_notes")
      .select(
        "id, job_id, employee_id, outgoing_item_id, contractor_entry_id, entity_type, entity_key, parent_entity_key, entity_label, context_meta, visibility_scope, body, notify_manager, status, author_name, author_email, resolved_by_email, client_unread_reply, created_at"
      )
      .ilike("client_name", escapeIlikeExact(clientName))
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, from + 999);

    if (!includeRestricted) {
      query = query.eq("visibility_scope", "standard");
    }

    const { data: pageRows, error } = await query;
    if (error) {
      if (isMissingTableError(error)) {
        return { ...empty, migrationRequired: true };
      }
      throw error;
    }
    if (!Array.isArray(pageRows) || pageRows.length === 0) break;
    rows.push(...pageRows);
    if (pageRows.length < 1000) break;
  }

  const byEntityKey = Object.create(null);
  const byParentKey = Object.create(null);
  const byJobId = Object.create(null);
  const byEmployeeId = Object.create(null);
  const byOutgoingItemId = Object.create(null);
  const byContractorEntryId = Object.create(null);
  const jobChildNotesByParent = Object.create(null);
  let totalCount = 0;
  let openNotifyCount = 0;
  let unreadReplyCount = 0;

  const isSysAdmin = Boolean(sessionUser?.isAdmin);
  const addFkBucket_ = (map, fkVal, row, viewerUnread) => {
    const clean = String(fkVal || "").trim();
    if (!clean || !UUID_REGEX.test(clean)) return;
    if (!map[clean]) map[clean] = buildSummaryBucket();
    addNoteToBucket(map[clean], row, viewerUnread, isSysAdmin);
  };

  for (const r of rows || []) {
    const viewerUnread = isUnreadReplyForViewer(r, sessionUser);
    totalCount += 1;
    if (r.notify_manager && r.status === "open") openNotifyCount += 1;
    if (viewerUnread) unreadReplyCount += 1;

    addFkBucket_(byJobId, r.job_id, r, viewerUnread);
    addFkBucket_(byEmployeeId, r.employee_id, r, viewerUnread);
    addFkBucket_(byOutgoingItemId, r.outgoing_item_id, r, viewerUnread);
    addFkBucket_(byContractorEntryId, r.contractor_entry_id, r, viewerUnread);

    const ek = String(r.entity_key || "");
    if (ek && ek !== "__proto__" && ek !== "constructor" && ek !== "prototype") {
      if (!byEntityKey[ek]) byEntityKey[ek] = buildSummaryBucket();
      addNoteToBucket(byEntityKey[ek], r, viewerUnread, isSysAdmin);
    }

    const pk = String(r.parent_entity_key || "");
    if (pk && pk !== "__proto__" && pk !== "constructor" && pk !== "prototype") {
      if (!byParentKey[pk]) byParentKey[pk] = buildSummaryBucket();
      addNoteToBucket(byParentKey[pk], r, viewerUnread, isSysAdmin);

      if (r.entity_type === "invoice" || r.entity_type === "job_expense") {
        if (!jobChildNotesByParent[pk]) jobChildNotesByParent[pk] = [];
        jobChildNotesByParent[pk].push({
          id: r.id,
          entityType: r.entity_type,
          entityKey: r.entity_key,
          parentEntityKey: r.parent_entity_key,
          entityLabel: sessionUser?.isAdmin ? (r.entity_label || "") : sanitizeSpreadsheetTerms(r.entity_label || ""),
          contextMeta: r.context_meta && typeof r.context_meta === "object" ? r.context_meta : {},
          status: r.status || "note",
          notifyManager: Boolean(r.notify_manager),
          clientUnreadReply: viewerUnread,
          body: (sessionUser?.isAdmin ? String(r.body || "") : sanitizeSpreadsheetTerms(String(r.body || ""))).slice(0, 120),
          createdAt: r.created_at || "",
        });
      }
    }
  }

  return {
    byEntityKey: { ...byEntityKey },
    byParentKey: { ...byParentKey },
    byJobId: { ...byJobId },
    byEmployeeId: { ...byEmployeeId },
    byOutgoingItemId: { ...byOutgoingItemId },
    byContractorEntryId: { ...byContractorEntryId },
    jobChildNotesByParent: { ...jobChildNotesByParent },
    totalCount,
    openNotifyCount,
    unreadReplyCount,
  };
}

async function attachRepliesToNotes(sb, noteRows, sessionUser = null) {
  if (!Array.isArray(noteRows) || noteRows.length === 0) return [];
  const ids = noteRows.map((r) => r.id).filter(Boolean);
  const replyRows = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    for (let from = 0; ; from += 1000) {
      const { data: pageRows, error: replyErr } = await sb
        .from("pulse_note_replies")
        .select("*")
        .in("note_id", chunk)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + 999);

      if (replyErr) {
        console.warn("[pulseNotes] Reply fetch warning:", replyErr.message);
        return noteRows.map((r) => mapNoteRow(r, [], sessionUser));
      }
      if (!Array.isArray(pageRows) || pageRows.length === 0) break;
      replyRows.push(...pageRows);
      if (pageRows.length < 1000) break;
    }
  }

  const repliesByNote = new Map();
  for (const rr of replyRows || []) {
    if (!repliesByNote.has(rr.note_id)) repliesByNote.set(rr.note_id, []);
    repliesByNote.get(rr.note_id).push(mapReplyRow(rr, sessionUser));
  }

  return noteRows.map((r) => mapNoteRow(r, repliesByNote.get(r.id) || [], sessionUser));
}

export async function listClientNotes({
  clientName,
  entityKey = "",
  entityKeys = null,
  parentEntityKey = "",
  jobId = "",
  employeeId = "",
  outgoingItemId = "",
  contractorEntryId = "",
  includeChildren = false,
  entityType = "",
  noteId = "",
  filter = "all",
  includeRestricted = true,
  limit = 150,
  sessionUser = null,
}) {
  if (!isSupabaseConfigured() || !clientName) {
    return { notes: [] };
  }
  const sb = getSupabaseAdmin();
  if (!sb) return { notes: [] };

  const cleanJobId = UUID_REGEX.test(String(jobId || "").trim()) ? String(jobId).trim() : "";
  const cleanEmployeeId = UUID_REGEX.test(String(employeeId || "").trim()) ? String(employeeId).trim() : "";
  const cleanOutgoingItemId = UUID_REGEX.test(String(outgoingItemId || "").trim()) ? String(outgoingItemId).trim() : "";
  const cleanContractorEntryId = UUID_REGEX.test(String(contractorEntryId || "").trim()) ? String(contractorEntryId).trim() : "";
  const fkFilters = [
    ...(cleanJobId ? [["job_id", cleanJobId]] : []),
    ...(cleanEmployeeId ? [["employee_id", cleanEmployeeId]] : []),
    ...(cleanOutgoingItemId ? [["outgoing_item_id", cleanOutgoingItemId]] : []),
    ...(cleanContractorEntryId ? [["contractor_entry_id", cleanContractorEntryId]] : []),
  ];

  const selectWithReplies = "*, pulse_note_replies(*)";
  const applyBaseFilters = (q) => {
    let next = q
      .ilike("client_name", escapeIlikeExact(clientName))
      .is("deleted_at", null)
      .order("created_at", { ascending: false });
    if (!includeRestricted) {
      next = next.eq("visibility_scope", "standard");
    }
    return next;
  };

  if (!noteId && !(Array.isArray(entityKeys) && entityKeys.length > 0) && (fkFilters.length > 0 || (includeChildren && parentEntityKey))) {
    const cleanKey = String(parentEntityKey || "").trim();
    const cleanEntityKey = String(entityKey || "").trim();
    const runParallel = (selectCols) => {
      // bounded-select-ok: explicit .limit(150) per FK filter
      const queries = [];
      for (const [col, val] of fkFilters) {
        let q = applyBaseFilters(sb.from("pulse_notes").select(selectCols)).eq(col, val).limit(150);
        if (entityType && ALL_NOTE_ENTITY_TYPES.has(entityType)) q = q.eq("entity_type", entityType);
        if (filter === "notified") q = q.eq("notify_manager", true);
        else if (filter === "open") q = q.eq("notify_manager", true).eq("status", "open");
        else if (filter === "unread") q = q.eq("client_unread_reply", true);
        else if (filter === "resolved") q = q.eq("status", "resolved");
        queries.push(q);
      }
      if (includeChildren && cleanKey) {
        // bounded-select-ok: explicit .limit(100) / .limit(150)
        queries.push(applyBaseFilters(sb.from("pulse_notes").select(selectCols)).eq("entity_key", cleanKey).limit(100));
        queries.push(applyBaseFilters(sb.from("pulse_notes").select(selectCols)).eq("parent_entity_key", cleanKey).limit(150));
      } else {
        // bounded-select-ok: explicit .limit(100) / .limit(150)
        if (cleanEntityKey) {
          queries.push(applyBaseFilters(sb.from("pulse_notes").select(selectCols)).eq("entity_key", cleanEntityKey).limit(100));
        }
        if (cleanKey) {
          queries.push(applyBaseFilters(sb.from("pulse_notes").select(selectCols)).eq("parent_entity_key", cleanKey).limit(150));
        }
      }
      return Promise.all(queries);
    };

    let results = await runParallel(selectWithReplies);
    let usedFallback = false;
    if (results.some((r) => r?.error && isEmbeddedRelationError(r.error))) {
      usedFallback = true;
      results = await runParallel("*");
    }
    for (const r of results) {
      if (r?.error) {
        if (isMissingTableError(r.error)) return { notes: [], migrationRequired: true };
        throw r.error;
      }
    }

    const seen = new Set();
    const merged = [];
    for (const r of results) {
      for (const row of r?.data || []) {
        if (!seen.has(row.id)) {
          seen.add(row.id);
          merged.push(row);
        }
      }
    }
    merged.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    let notes = usedFallback
      ? await attachRepliesToNotes(sb, merged, sessionUser)
      : merged.map((row) => mapNoteRowWithEmbeddedReplies(row, sessionUser));
    if (filter === "unread") {
      notes = notes.filter((n) => n.clientUnreadReply);
    }
    return { notes };
  }

  const buildStandardQuery = (selectCols) => {
    // bounded-select-ok: explicit .limit(min(limit, 300))
    let q = applyBaseFilters(sb.from("pulse_notes").select(selectCols)).limit(
      Math.min(Math.max(Number(limit) || 100, 1), 300)
    );

    if (noteId) {
      q = q.eq("id", String(noteId).trim());
    } else if (Array.isArray(entityKeys) && entityKeys.length > 0) {
      q = q.in("entity_key", entityKeys.slice(0, 40));
    } else if (entityKey) {
      q = q.eq("entity_key", String(entityKey).trim());
    } else if (parentEntityKey) {
      q = q.eq("parent_entity_key", String(parentEntityKey).trim());
    }

    if (entityType && ALL_NOTE_ENTITY_TYPES.has(entityType)) {
      q = q.eq("entity_type", entityType);
    }

    if (filter === "notified") {
      q = q.eq("notify_manager", true);
    } else if (filter === "open") {
      q = q.eq("notify_manager", true).eq("status", "open");
    } else if (filter === "unread") {
      q = q.eq("client_unread_reply", true);
    } else if (filter === "resolved") {
      q = q.eq("status", "resolved");
    }

    return q;
  };

  let usedFallback = false;
  let { data: rows, error } = await buildStandardQuery(selectWithReplies);
  if (error && isEmbeddedRelationError(error)) {
    usedFallback = true;
    ({ data: rows, error } = await buildStandardQuery("*"));
  }
  if (error) {
    if (isMissingTableError(error)) {
      return { notes: [], migrationRequired: true };
    }
    throw error;
  }

  let notes = usedFallback
    ? await attachRepliesToNotes(sb, rows || [], sessionUser)
    : (rows || []).map((row) => mapNoteRowWithEmbeddedReplies(row, sessionUser));
  if (filter === "unread") {
    notes = notes.filter((n) => n.clientUnreadReply);
  }
  return { notes };
}

export async function listPmaNotes({
  sessionUser,
  clientName = "",
  statusFilter = "open",
  search = "",
  noteId = "",
  limit = 200,
}) {
  if (!isSupabaseConfigured()) {
    return {
      notes: [],
      counts: { open: 0, replied: 0, resolved: 0, all: 0 },
    };
  }
  const sb = getSupabaseAdmin();
  if (!sb) {
    return {
      notes: [],
      counts: { open: 0, replied: 0, resolved: 0, all: 0 },
    };
  }

  const allowSalaries = canViewSalariesAndDividends(sessionUser);
  const effectiveLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const cleanNoteId = String(noteId || "").trim();

  const { data: rawRows, error } = await fetchAllPagedRows((from, to) => {
    let q = sb
      .from("pulse_notes")
      .select("id, client_id, job_id, employee_id, outgoing_item_id, contractor_entry_id, client_name, scope_type, entity_type, entity_key, parent_entity_key, entity_label, context_meta, body, status, visibility_scope, notify_manager, notified_at, notified_emails, client_unread_reply, author_email, author_name, author_role, resolved_at, resolved_by_email, resolved_by_name, created_at, updated_at, deleted_at")
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to);

    if (clientName) {
      q = q.ilike("client_name", escapeIlikeExact(clientName));
    }
    if (cleanNoteId) {
      q = q.eq("id", cleanNoteId);
    }
    if (!allowSalaries) {
      q = q.eq("visibility_scope", "standard");
    }
    return q;
  });
  if (error) {
    if (isMissingTableError(error)) {
      return {
        notes: [],
        counts: { open: 0, replied: 0, resolved: 0, all: 0 },
        migrationRequired: true,
      };
    }
    throw error;
  }

  // Enforce strict user-to-client authorization BEFORE applying result limit
  const authorizedRows = (rawRows || []).filter((r) =>
    isUserAuthorizedForClient(sessionUser, r.client_name)
  );

  const counts = { open: 0, replied: 0, resolved: 0, notified: 0, all: authorizedRows.length };
  for (const r of authorizedRows) {
    if (r.notify_manager) counts.notified += 1;
    if (r.notify_manager && r.status === "open") counts.open += 1;
    else if (r.status === "replied") counts.replied += 1;
    else if (r.status === "resolved") counts.resolved += 1;
  }

  let filtered = authorizedRows;
  if (cleanNoteId) {
    filtered = authorizedRows.filter((r) => r.id === cleanNoteId);
  } else if (statusFilter === "open") {
    filtered = authorizedRows.filter((r) => r.notify_manager && r.status === "open");
  } else if (statusFilter === "replied") {
    filtered = authorizedRows.filter((r) => r.status === "replied");
  } else if (statusFilter === "resolved") {
    filtered = authorizedRows.filter((r) => r.status === "resolved");
  } else if (statusFilter === "notified") {
    filtered = authorizedRows.filter((r) => r.notify_manager);
  }

  const parsedSearch = compileSearchQuery(search);
  if (!parsedSearch.isEmpty) {
    filtered = filtered.filter((r) =>
      matchesCompiledSearchQuery(
        [r.client_name, r.entity_label, r.entity_type, r.body, r.author_name, r.author_email],
        parsedSearch
      )
    );
  }

  const sliced = filtered.slice(0, effectiveLimit);
  const notes = await attachRepliesToNotes(sb, sliced, sessionUser);
  return { notes, counts };
}

export async function getPmaOpenNotesCount({ sessionUser, clientName = "" }) {
  if (!isSupabaseConfigured()) return 0;
  const sb = getSupabaseAdmin();
  if (!sb) return 0;

  const allowSalaries = canViewSalariesAndDividends(sessionUser);
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let query = sb
      .from("pulse_notes")
      .select("id, client_name, visibility_scope")
      .is("deleted_at", null)
      .eq("notify_manager", true)
      .eq("status", "open")
      .order("id", { ascending: true })
      .range(from, from + 999);

    if (clientName) {
      query = query.ilike("client_name", escapeIlikeExact(clientName));
    }
    if (!allowSalaries) {
      query = query.eq("visibility_scope", "standard");
    }

    const { data: pageRows, error } = await query;
    if (error) {
      if (isMissingTableError(error)) return 0;
      throw error;
    }
    if (!Array.isArray(pageRows) || pageRows.length === 0) break;
    rows.push(...pageRows);
    if (pageRows.length < 1000) break;
  }

  return rows.filter((r) => isUserAuthorizedForClient(sessionUser, r.client_name)).length;
}

export async function createPulseNote({
  sessionUser,
  clientName,
  scopeType,
  entityType,
  entityKey,
  parentEntityKey = "",
  entityLabel = "",
  contextMeta = {},
  body,
  notifyManager = false,
  scheduleBg = null,
}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Database storage is not configured.");
  }
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Database client unavailable.");

  const cleanType = String(entityType || "").trim().toLowerCase();
  if (!ALL_NOTE_ENTITY_TYPES.has(cleanType)) {
    throw new Error("Invalid note target type.");
  }

  const resolvedScopeType =
    scopeType === "screen" || SCREEN_ENTITY_TYPES.has(cleanType) ? "screen" : "entity";
  const cleanKey = String(entityKey || "").trim().slice(0, 300);
  if (!cleanKey) {
    throw new Error("Missing target identifier.");
  }

  const cleanBody = sanitizeNoteText(body, MAX_NOTE_BODY_LEN);
  if (!cleanBody) {
    throw new Error("Please enter a note before saving.");
  }

  const visibilityScope = isRestrictedNoteEntityType(cleanType)
    ? "restricted_salary"
    : "standard";
  if (visibilityScope === "restricted_salary" && !canViewSalariesAndDividends(sessionUser)) {
    const err = new Error("Access denied to restricted payroll/dividend notes.");
    err.statusCode = 403;
    throw err;
  }

  const cleanClientName = String(clientName || "").trim();
  const clientRow = await resolveClientRecord(sb, cleanClientName);
  const canonicalClientName = clientRow?.client_name || cleanClientName;

  const shouldNotify = Boolean(notifyManager);
  let recipients = [];
  if (shouldNotify) {
    recipients = await resolveManagerRecipientsForClient(canonicalClientName);
  }

  const nowIso = new Date().toISOString();
  const cleanLabel = sanitizeSpreadsheetTerms(String(entityLabel || "").trim()).slice(0, MAX_LABEL_LEN);
  const cleanParentKey = String(parentEntityKey || "").trim().slice(0, 300);

  let resolvedJobId = null;
  if (clientRow?.id && (cleanType === "job" || cleanParentKey.startsWith("job:"))) {
    try {
      const candidateUuid = String(/** @type {any} */ (contextMeta)?.jobUuid || "").trim();
      if (UUID_REGEX.test(candidateUuid)) {
        const { data: verifiedJob } = await sb
          .from("pulse_jobs")
          .select("id")
          .eq("client_id", clientRow.id)
          .eq("id", candidateUuid)
          .maybeSingle();
        if (verifiedJob?.id) resolvedJobId = verifiedJob.id;
      }
      if (!resolvedJobId) {
        const targetJobKey = cleanType === "job" ? cleanKey : cleanParentKey;
        const jobCandidates = [];
        for (let from = 0; ; from += 1000) {
          const { data: pageRows, error: jErr } = await sb
            .from("pulse_jobs")
            .select("id, tab_type, sheet_row_num, customer_name, job_name, project_code")
            .eq("client_id", clientRow.id)
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (jErr || !Array.isArray(pageRows) || pageRows.length === 0) break;
          jobCandidates.push(...pageRows);
          if (pageRows.length < 1000) break;
        }
        const ordered = [...jobCandidates].sort((a, b) =>
          a.tab_type === b.tab_type ? (a.sheet_row_num || 0) - (b.sheet_row_num || 0) : a.tab_type === "confirmed" ? -1 : 1
        );
        for (const jc of ordered) {
          const k1 = buildJobNoteKey({
            client: jc.customer_name,
            jobName: jc.job_name,
            projectCode: jc.project_code,
            rowNumber: jc.sheet_row_num,
          });
          const k2 = !jc.project_code && jc.customer_name && jc.job_name
            ? buildJobNoteKey({ client: jc.customer_name, jobName: jc.job_name })
            : "";
          if (k1 === targetJobKey || (k2 && k2 === targetJobKey)) {
            resolvedJobId = jc.id;
            break;
          }
        }
      }
    } catch (_) { }
  }

  let resolvedEmployeeId = null;
  let resolvedOutgoingItemId = null;
  let resolvedContractorEntryId = null;
  if (clientRow?.id && (cleanType === "employee" || cleanType === "outgoing" || cleanType === "contractor" || cleanType === "dividend" || cleanType === "contractor_bill")) {
    try {
      const empCand = String(/** @type {any} */ (contextMeta)?.employeeUuid || "").trim();
      const outCand = String(/** @type {any} */ (contextMeta)?.outgoingItemUuid || "").trim();
      const ceCand = String(/** @type {any} */ (contextMeta)?.contractorEntryUuid || "").trim();

      if (cleanType === "employee") {
        if (UUID_REGEX.test(empCand)) {
          const { data: vEmp } = await sb.from("pulse_employees").select("id").eq("client_id", clientRow.id).eq("id", empCand).maybeSingle();
          if (vEmp?.id) resolvedEmployeeId = vEmp.id;
        }
        if (!resolvedEmployeeId) {
          for (let from = 0; !resolvedEmployeeId; from += 1000) {
            const { data: emps } = await sb
              .from("pulse_employees")
              .select("id, employee_name")
              .eq("client_id", clientRow.id)
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (!Array.isArray(emps) || emps.length === 0) break;
            for (const e of emps) {
              if (e.employee_name && buildEmployeeNoteKey(e.employee_name) === cleanKey) {
                resolvedEmployeeId = e.id;
                break;
              }
            }
            if (emps.length < 1000) break;
          }
        }
      } else if (cleanType === "outgoing" || cleanType === "contractor" || cleanType === "dividend") {
        if (UUID_REGEX.test(outCand)) {
          const { data: vOut } = await sb.from("pulse_outgoing_items").select("id").eq("client_id", clientRow.id).eq("id", outCand).maybeSingle();
          if (vOut?.id) resolvedOutgoingItemId = vOut.id;
        }
        if (!resolvedOutgoingItemId) {
          const targetOutKey = cleanParentKey || cleanKey;
          for (let from = 0; !resolvedOutgoingItemId; from += 1000) {
            const { data: outs } = await sb
              .from("pulse_outgoing_items")
              .select("id, section, name")
              .eq("client_id", clientRow.id)
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (!Array.isArray(outs) || outs.length === 0) break;
            for (const o of outs) {
              if (!o.name) continue;
              const k =
                o.section === "contractor" || o.section === "making_up_cos"
                  ? buildContractorRowNoteKey(o.name)
                  : o.section === "dividend"
                    ? buildDividendRowNoteKey(o.name)
                    : buildOutgoingRowNoteKey(o.name);
              if (k === targetOutKey || k === cleanKey) {
                resolvedOutgoingItemId = o.id;
                break;
              }
            }
            if (outs.length < 1000) break;
          }
        }
      } else if (cleanType === "contractor_bill") {
        if (UUID_REGEX.test(ceCand)) {
          const { data: vCe } = await sb.from("pulse_contractor_entries").select("id, outgoing_item_id").eq("client_id", clientRow.id).eq("id", ceCand).maybeSingle();
          if (vCe?.id) {
            resolvedContractorEntryId = vCe.id;
            if (vCe.outgoing_item_id) resolvedOutgoingItemId = vCe.outgoing_item_id;
          }
        }
        if (!resolvedContractorEntryId) {
          for (let from = 0; !resolvedContractorEntryId; from += 1000) {
            const { data: ces } = await sb
              .from("pulse_contractor_entries")
              .select("id, outgoing_item_id, external_app_id")
              .eq("client_id", clientRow.id)
              .neq("external_app_id", "")
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (!Array.isArray(ces) || ces.length === 0) break;
            for (const ce of ces) {
              if (ce.external_app_id && buildContractorBillNoteKey("", "", { appId: ce.external_app_id }) === cleanKey) {
                resolvedContractorEntryId = ce.id;
                if (ce.outgoing_item_id) resolvedOutgoingItemId = ce.outgoing_item_id;
                break;
              }
            }
            if (ces.length < 1000) break;
          }
        }
        if (!resolvedOutgoingItemId && cleanParentKey) {
          for (let from = 0; !resolvedOutgoingItemId; from += 1000) {
            const { data: outs } = await sb
              .from("pulse_outgoing_items")
              .select("id, section, name")
              .eq("client_id", clientRow.id)
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (!Array.isArray(outs) || outs.length === 0) break;
            for (const o of outs) {
              if (o.name && (o.section === "contractor" || o.section === "making_up_cos") && buildContractorRowNoteKey(o.name) === cleanParentKey) {
                resolvedOutgoingItemId = o.id;
                break;
              }
            }
            if (outs.length < 1000) break;
          }
        }
      }
    } catch (_) { }
  }

  const insertRow = {
    client_id: clientRow?.id || null,
    client_name: canonicalClientName,
    ...(resolvedJobId ? { job_id: resolvedJobId } : {}),
    ...(resolvedEmployeeId ? { employee_id: resolvedEmployeeId } : {}),
    ...(resolvedOutgoingItemId ? { outgoing_item_id: resolvedOutgoingItemId } : {}),
    ...(resolvedContractorEntryId ? { contractor_entry_id: resolvedContractorEntryId } : {}),
    scope_type: resolvedScopeType,
    entity_type: cleanType,
    entity_key: cleanKey,
    parent_entity_key: cleanParentKey,
    entity_label: cleanLabel || getEntityTypeDisplayLabel(cleanType),
    context_meta: sanitizeContextMeta(contextMeta),
    visibility_scope: visibilityScope,
    body: cleanBody,
    notify_manager: shouldNotify,
    status: shouldNotify ? "open" : "note",
    author_email: String(sessionUser.email || "").trim().toLowerCase(),
    author_name: String(sessionUser.name || sessionUser.email || "").trim(),
    author_role: String(sessionUser.role || "ClientUser"),
    notified_emails: recipients.map((r) => r.email),
    notified_at: shouldNotify ? nowIso : null,
    client_unread_reply: false,
  };

  let { data: created, error } = await sb
    .from("pulse_notes")
    .insert(insertRow)
    .select("*")
    .single();
  if (
    error &&
    (resolvedJobId || resolvedEmployeeId || resolvedOutgoingItemId || resolvedContractorEntryId) &&
    (String(error.message || "").includes("job_id") ||
      String(error.message || "").includes("employee_id") ||
      String(error.message || "").includes("outgoing_item_id") ||
      String(error.message || "").includes("contractor_entry_id"))
  ) {
    delete insertRow.job_id;
    delete insertRow.employee_id;
    delete insertRow.outgoing_item_id;
    delete insertRow.contractor_entry_id;
    const retryRes = await sb.from("pulse_notes").insert(insertRow).select("*").single();
    created = retryRes.data;
    error = retryRes.error;
  }

  if (error) {
    if (isMissingTableError(error)) {
      const migErr = new Error("Notes storage table has not been migrated yet (0011_pulse_client_notes.sql).");
      migErr.statusCode = 503;
      throw migErr;
    }
    throw error;
  }

  const mappedNote = mapNoteRow(created, [], sessionUser);

  // Activity logging (redacted if restricted)
  const staffActor = isStaffUser(sessionUser);
  const activitySummary =
    visibilityScope === "restricted_salary"
      ? `${shouldNotify ? "Notified manager with a note" : "Added a note"} on restricted item`
      : `${shouldNotify ? "Notified manager with a note" : "Added a note"} on ${mappedNote.entityLabel}`;

  const logTask = (staffActor ? logPmaActivity : logPulseActivity)(null, {
    clientName: canonicalClientName,
    category: "NOTES",
    action: shouldNotify ? "NOTE_AND_NOTIFY" : "NOTE_ADDED",
    summary: activitySummary,
    details: {
      noteId: mappedNote.id,
      entityType: mappedNote.entityType,
      visibilityScope,
      notifyManager: shouldNotify,
    },
    user: mappedNote.authorName || mappedNote.authorEmail,
  }).catch(() => { });

  const emailTask = shouldNotify
    ? sendManagerNoteNotificationEmail({ note: mappedNote, recipients })
    : Promise.resolve();

  const pushTask =
    shouldNotify && recipients.length > 0
      ? sendMobilePushToUsers(
          recipients.map((r) => r.email),
          {
            title: `New note · ${canonicalClientName}`,
            body:
              visibilityScope === "restricted_salary"
                ? `${mappedNote.authorName || "A user"} sent a note on a restricted item.`
                : `${mappedNote.authorName || "A user"} sent a note on ${mappedNote.entityLabel}.`,
            data: {
              route: "/pma",
              clientName: canonicalClientName,
              noteId: String(mappedNote.id || ""),
            },
            sanitizeForNonAdmin: false,
          }
        ).catch(() => { })
      : Promise.resolve();

  const bgPromise = Promise.all([logTask, emailTask, pushTask]);
  if (typeof scheduleBg === "function") {
    scheduleBg(bgPromise);
  } else {
    void bgPromise;
  }

  return {
    note: mappedNote,
    notifiedNames: recipients.map((r) => r.name || r.email),
  };
}

async function fetchAuthorizedNote(sb, sessionUser, noteId, { expectedClientName = "" } = {}) {
  if (!noteId) {
    const err = new Error("noteId is required");
    err.statusCode = 400;
    throw err;
  }
  const { data: row, error } = await sb
    .from("pulse_notes")
    .select("*")
    .eq("id", String(noteId).trim())
    .is("deleted_at", null)
    .maybeSingle();

  if (error) {
    if (isMissingTableError(error)) {
      const migErr = new Error("Notes storage table has not been migrated yet.");
      migErr.statusCode = 503;
      throw migErr;
    }
    throw error;
  }
  if (!row) {
    const err = new Error("Note not found.");
    err.statusCode = 404;
    throw err;
  }
  if (!isUserAuthorizedForClient(sessionUser, row.client_name)) {
    const err = new Error("Access denied to this client note.");
    err.statusCode = 403;
    throw err;
  }
  const cleanExpected = String(expectedClientName || "").trim().toLowerCase();
  if (cleanExpected && String(row.client_name || "").trim().toLowerCase() !== cleanExpected) {
    const err = new Error("Access denied: note does not belong to this workspace.");
    err.statusCode = 403;
    throw err;
  }
  if (row.visibility_scope === "restricted_salary" && !canViewSalariesAndDividends(sessionUser)) {
    const err = new Error("Access denied to restricted note.");
    err.statusCode = 403;
    throw err;
  }
  return row;
}

export async function addPulseNoteReply({ sessionUser, noteId, body, scheduleBg = null, expectedClientName = "" }) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Database client unavailable.");

  const existing = await fetchAuthorizedNote(sb, sessionUser, noteId, { expectedClientName });
  const cleanBody = sanitizeNoteText(body, MAX_REPLY_BODY_LEN);
  if (!cleanBody) {
    throw new Error("Please enter a reply.");
  }

  const staffReply = isStaffUser(sessionUser);
  const actorEmail = String(sessionUser.email || "").trim().toLowerCase();
  const actorName = String(sessionUser.name || sessionUser.email || "").trim();

  const { data: replyRow, error: insErr } = await sb
    .from("pulse_note_replies")
    .insert({
      note_id: existing.id,
      body: cleanBody,
      author_email: actorEmail,
      author_name: actorName,
      author_role: String(sessionUser.role || "ClientUser"),
      is_staff_reply: staffReply,
    })
    .select("*")
    .single();

  if (insErr) throw insErr;

  const parentPatch = {};
  const authorEmail = String(existing.author_email || "").trim().toLowerCase();
  if (staffReply) {
    if (existing.notify_manager && existing.status === "open") {
      parentPatch.status = "replied";
    }
    if (authorEmail && authorEmail !== actorEmail) {
      parentPatch.client_unread_reply = true;
    } else if (authorEmail && authorEmail === actorEmail && existing.client_unread_reply) {
      parentPatch.client_unread_reply = false;
    }
  } else {
    if (existing.notify_manager) {
      parentPatch.status = "open";
    }
    parentPatch.client_unread_reply = false;
  }

  let updatedRow = existing;
  if (Object.keys(parentPatch).length > 0) {
    const { data: upd, error: updErr } = await sb
      .from("pulse_notes")
      .update(parentPatch)
      .eq("id", existing.id)
      .select("*")
      .single();
    if (!updErr && upd) updatedRow = upd;
  }

  const mappedNote = mapNoteRow(updatedRow, [], sessionUser);
  const mappedReply = mapReplyRow(replyRow, sessionUser);

  const tasks = [];
  if (staffReply && existing.author_email && existing.author_email.toLowerCase() !== actorEmail) {
    tasks.push(
      sendClientReplyNotificationEmail({
        note: mappedNote,
        recipientEmail: existing.author_email,
        recipientName: existing.author_name,
        staffName: actorName,
        replyBody: cleanBody,
        isResolvedNotice: false,
      })
    );
    tasks.push(
      sendMobilePushToUsers([existing.author_email], {
        title: `Reply on Pulse · ${existing.client_name}`,
        body:
          existing.visibility_scope === "restricted_salary"
            ? `${actorName} replied to your note on a restricted item.`
            : `${actorName} replied to your note on ${mappedNote.entityLabel}.`,
        data: {
          route: "/pulse",
          clientName: existing.client_name,
          openNotes: "1",
          noteId: String(existing.id || ""),
        },
        sanitizeForNonAdmin: true,
      }).catch(() => { })
    );
  } else if (!staffReply && existing.notify_manager) {
    tasks.push(
      resolveManagerRecipientsForClient(existing.client_name).then(async (recipients) => {
        await sendManagerNoteNotificationEmail({
          note: mappedNote,
          recipients,
          replyBody: cleanBody,
          replyAuthorName: actorName,
          isFollowUpReply: true,
        });
        if (recipients.length > 0) {
          await sendMobilePushToUsers(
            recipients.map((r) => r.email),
            {
              title: `Note reply · ${existing.client_name}`,
              body:
                existing.visibility_scope === "restricted_salary"
                  ? `${actorName} replied to a restricted note.`
                  : `${actorName} replied to a note on ${mappedNote.entityLabel}.`,
              data: {
                route: "/pma",
                clientName: existing.client_name,
                noteId: String(existing.id || ""),
              },
              sanitizeForNonAdmin: false,
            }
          ).catch(() => { });
        }
      })
    );
  }

  const loggerFn = staffReply ? logPmaActivity : logPulseActivity;
  tasks.push(
    loggerFn(null, {
      clientName: existing.client_name,
      category: "NOTES",
      action: "NOTE_REPLY",
      summary:
        existing.visibility_scope === "restricted_salary"
          ? "Replied to restricted note"
          : `Replied to note on ${mappedNote.entityLabel}`,
      details: { noteId: existing.id, isStaffReply: staffReply },
      user: actorName || actorEmail,
    }).catch(() => { })
  );

  const bgPromise = Promise.all(tasks);
  if (typeof scheduleBg === "function") {
    scheduleBg(bgPromise);
  } else {
    void bgPromise;
  }

  return { reply: mappedReply, note: mappedNote };
}

export async function setPulseNoteStatus({ sessionUser, noteId, status, scheduleBg = null, expectedClientName = "" }) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Database client unavailable.");

  const targetStatus = status === "resolved" ? "resolved" : "open";
  const existing = await fetchAuthorizedNote(sb, sessionUser, noteId, { expectedClientName });
  const staffActor = isStaffUser(sessionUser);
  const actorEmail = String(sessionUser.email || "").trim().toLowerCase();
  const actorName = String(sessionUser.name || sessionUser.email || "").trim();
  const authorEmail = String(existing.author_email || "").trim().toLowerCase();
  const isResolvingOthersNoteAsStaff = Boolean(staffActor && authorEmail && authorEmail !== actorEmail);

  let clearUnreadOnReopen = !staffActor || (Boolean(authorEmail) && authorEmail === actorEmail);
  if (targetStatus !== "resolved" && !clearUnreadOnReopen && existing.client_unread_reply) {
    const { data: latestReply } = await sb
      .from("pulse_note_replies")
      .select("author_email")
      .eq("note_id", existing.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const latestReplyAuthor = String(latestReply?.author_email || "").trim().toLowerCase();
    if (!latestReply || (authorEmail && latestReplyAuthor === authorEmail)) {
      clearUnreadOnReopen = true;
    }
  }

  const patch =
    targetStatus === "resolved"
      ? {
        status: "resolved",
        resolved_by_email: actorEmail,
        resolved_by_name: actorName,
        resolved_at: new Date().toISOString(),
        client_unread_reply: isResolvingOthersNoteAsStaff,
      }
      : {
        status: existing.notify_manager ? "open" : "note",
        resolved_by_email: "",
        resolved_by_name: "",
        resolved_at: null,
        ...(clearUnreadOnReopen ? { client_unread_reply: false } : {}),
      };

  const { data: updated, error } = await sb
    .from("pulse_notes")
    .update(patch)
    .eq("id", existing.id)
    .select("*")
    .single();

  if (error) throw error;
  const mappedNote = mapNoteRow(updated, [], sessionUser);

  const tasks = [];
  if (
    targetStatus === "resolved" &&
    staffActor &&
    existing.notify_manager &&
    existing.author_email &&
    existing.author_email.toLowerCase() !== actorEmail
  ) {
    tasks.push(
      sendClientReplyNotificationEmail({
        note: mappedNote,
        recipientEmail: existing.author_email,
        recipientName: existing.author_name,
        staffName: actorName,
        isResolvedNotice: true,
      })
    );
  }

  const loggerFn = staffActor ? logPmaActivity : logPulseActivity;
  tasks.push(
    loggerFn(null, {
      clientName: existing.client_name,
      category: "NOTES",
      action: targetStatus === "resolved" ? "NOTE_RESOLVED" : "NOTE_REOPENED",
      summary:
        existing.visibility_scope === "restricted_salary"
          ? `${targetStatus === "resolved" ? "Resolved" : "Reopened"} restricted note`
          : `${targetStatus === "resolved" ? "Resolved" : "Reopened"} note on ${mappedNote.entityLabel}`,
      details: { noteId: existing.id },
      user: actorName || actorEmail,
    }).catch(() => { })
  );

  const bgPromise = Promise.all(tasks);
  if (typeof scheduleBg === "function") scheduleBg(bgPromise);
  else void bgPromise;

  return { note: mappedNote };
}

export async function editPulseNote({ sessionUser, noteId, body, expectedClientName = "" }) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Database client unavailable.");

  const existing = await fetchAuthorizedNote(sb, sessionUser, noteId, { expectedClientName });
  const actorEmail = String(sessionUser.email || "").trim().toLowerCase();
  const isOwner = Boolean(actorEmail && existing.author_email?.toLowerCase() === actorEmail);
  if (!isOwner && !isStaffUser(sessionUser)) {
    const err = new Error("You can only edit your own notes.");
    err.statusCode = 403;
    throw err;
  }

  const cleanBody = sanitizeNoteText(body, MAX_NOTE_BODY_LEN);
  if (!cleanBody) throw new Error("Note cannot be empty.");

  let usedFallback = false;
  let { data: updated, error } = await sb
    .from("pulse_notes")
    .update({ body: cleanBody })
    .eq("id", existing.id)
    .select("*, pulse_note_replies(*)")
    .single();
  if (error && isEmbeddedRelationError(error)) {
    usedFallback = true;
    const retryRes = await sb
      .from("pulse_notes")
      .update({ body: cleanBody })
      .eq("id", existing.id)
      .select("*")
      .single();
    updated = retryRes.data;
    error = retryRes.error;
  }
  if (error) throw error;

  const notes = usedFallback
    ? await attachRepliesToNotes(sb, [updated], sessionUser)
    : [mapNoteRowWithEmbeddedReplies(updated, sessionUser)];
  return { note: notes[0] };
}

export async function deletePulseNote({ sessionUser, noteId, expectedClientName = "" }) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Database client unavailable.");

  const existing = await fetchAuthorizedNote(sb, sessionUser, noteId, { expectedClientName });
  const actorEmail = String(sessionUser.email || "").trim().toLowerCase();
  const isOwner = Boolean(actorEmail && existing.author_email?.toLowerCase() === actorEmail);
  if (!isOwner && !isStaffUser(sessionUser)) {
    const err = new Error("You can only delete your own notes.");
    err.statusCode = 403;
    throw err;
  }

  const { error } = await sb
    .from("pulse_notes")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", existing.id);
  if (error) throw error;

  return { deletedId: existing.id };
}

export async function markNoteRepliesRead({ sessionUser, clientName, noteIds = [] }) {
  if (!isSupabaseConfigured() || !clientName || !Array.isArray(noteIds) || noteIds.length === 0) {
    return { updated: 0, updatedIds: [] };
  }
  if (sessionUser?.isReadOnly) {
    return { updated: 0, updatedIds: [] };
  }
  const sb = getSupabaseAdmin();
  if (!sb) return { updated: 0, updatedIds: [] };

  const cleanIds = noteIds.map((id) => String(id || "").trim()).filter(Boolean).slice(0, 100);
  if (cleanIds.length === 0) return { updated: 0, updatedIds: [] };

  let updateQuery = sb
    .from("pulse_notes")
    .update({ client_unread_reply: false })
    .ilike("client_name", escapeIlikeExact(clientName))
    .in("id", cleanIds)
    .eq("client_unread_reply", true);

  // Staff may only clear client_unread_reply on notes they themselves authored,
  // so viewing a client's note in Portal never dismisses the client's unread indicator.
  if (isStaffAccount(sessionUser)) {
    const viewerEmail = String(sessionUser?.email || "").trim().toLowerCase();
    if (!viewerEmail) {
      return { updated: 0, updatedIds: [] };
    }
    updateQuery = updateQuery.ilike("author_email", escapeIlikeExact(viewerEmail));
  }

  if (!canViewSalariesAndDividends(sessionUser)) {
    updateQuery = updateQuery.eq("visibility_scope", "standard");
  }

  const { data, error } = await updateQuery.select("id");

  if (error) {
    if (!isMissingTableError(error)) {
      console.warn("[pulseNotes] markNoteRepliesRead warning:", error.message);
    }
    return { updated: 0, updatedIds: [] };
  }
  const updatedIds = Array.isArray(data) ? data.map((r) => r.id).filter(Boolean) : [];
  return { updated: updatedIds.length, updatedIds };
}

/**
 * Non-blocking relinker called after save-job / confirm-job / unconfirm-job.
 * 1) Migrates job & child note keys if projectCode or jobName changed.
 * 2) Upgrades slot-based manual invoice/expense notes when a ref/appId is later assigned,
 *    or refreshes their fingerprint & slotNum when reordered in Pulse.
 */
export async function relinkNotesForJobChange({
  clientName,
  oldJobKey = "",
  newJobKey = "",
  newJobLabel = "",
  invoices = [],
  directExpenses = [],
}) {
  if (!isSupabaseConfigured() || !clientName) return;
  const sb = getSupabaseAdmin();
  if (!sb) return;

  try {
    const activeJobKey = newJobKey || oldJobKey;
    if (!activeJobKey) return;

    // 1. Relink job notes & child parent_entity_key if job key changed, or refresh entity_label when job renamed
    if (oldJobKey && newJobKey && oldJobKey !== newJobKey) {
      const { error: relinkJobErr } = await sb
        .from("pulse_notes")
        .update({
          entity_key: newJobKey,
          ...(newJobLabel ? { entity_label: sanitizeSpreadsheetTerms(String(newJobLabel)).slice(0, MAX_LABEL_LEN) } : {}),
        })
        .ilike("client_name", escapeIlikeExact(clientName))
        .eq("entity_type", "job")
        .eq("entity_key", oldJobKey)
        .is("deleted_at", null);
      if (relinkJobErr) throw relinkJobErr;

      const { data: oldChildren } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_notes")
          .select("id, entity_type, entity_key, context_meta")
          .ilike("client_name", escapeIlikeExact(clientName))
          .eq("parent_entity_key", oldJobKey)
          .is("deleted_at", null)
          .order("id", { ascending: true })
          .range(from, to)
      );

      for (const ch of oldChildren || []) {
        let nextKey = ch.entity_key;
        if (String(nextKey).startsWith(`invoice:job:${oldJobKey}:slot:`)) {
          nextKey = nextKey.replace(`invoice:job:${oldJobKey}:slot:`, `invoice:job:${newJobKey}:slot:`);
        } else if (String(nextKey).startsWith(`job_expense:job:${oldJobKey}:slot:`)) {
          nextKey = nextKey.replace(`job_expense:job:${oldJobKey}:slot:`, `job_expense:job:${newJobKey}:slot:`);
        }
        const { error: chUpdErr } = await sb
          .from("pulse_notes")
          .update({
            parent_entity_key: newJobKey,
            entity_key: nextKey,
          })
          .eq("id", ch.id);
        if (chUpdErr) throw chUpdErr;
      }
    } else if (newJobLabel) {
      const { error: lblUpdErr } = await sb
        .from("pulse_notes")
        .update({
          entity_label: sanitizeSpreadsheetTerms(String(newJobLabel)).slice(0, MAX_LABEL_LEN),
        })
        .ilike("client_name", escapeIlikeExact(clientName))
        .eq("entity_type", "job")
        .eq("entity_key", activeJobKey)
        .is("deleted_at", null);
      if (lblUpdErr) throw lblUpdErr;
    }

    // 2. Re-sync slot & fingerprint metadata for child invoice / expense notes under activeJobKey
    const { data: children } = await fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_notes")
        .select("id, entity_type, entity_key, context_meta")
        .ilike("client_name", escapeIlikeExact(clientName))
        .eq("parent_entity_key", activeJobKey)
        .in("entity_type", ["invoice", "job_expense"])
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(from, to)
    );

    if (!Array.isArray(children) || children.length === 0) return;

    const claimedInvoiceIndices = new Set();
    const claimedExpenseIndices = new Set();
    for (const note of children) {
      const meta = note.context_meta && typeof note.context_meta === "object" ? { ...note.context_meta } : {};
      if (note.entity_type === "invoice" && Array.isArray(invoices) && invoices.length > 0) {
        const noteRef = normalizeNoteSegment(meta.ref || "");
        const nAmt = normalizeAmountFingerprint(meta.amount);
        const nDate = normalizeDateFingerprint(meta.sendDate);
        const nSlot = Number(meta.slotNum) || null;

        let matchIdx = -1;
        if (noteRef) {
          matchIdx = invoices.findIndex((inv, idx) => !claimedInvoiceIndices.has(idx) && normalizeNoteSegment(inv?.ref) === noteRef);
        }
        if (matchIdx === -1 && nAmt && nDate) {
          matchIdx = invoices.findIndex(
            (inv, idx) =>
              !claimedInvoiceIndices.has(idx) &&
              normalizeAmountFingerprint(inv?.amount) === nAmt &&
              normalizeDateFingerprint(inv?.sendDate) === nDate
          );
        }
        if (matchIdx === -1 && nSlot && invoices[nSlot - 1] && !claimedInvoiceIndices.has(nSlot - 1)) {
          matchIdx = nSlot - 1;
        }
        if (matchIdx !== -1) {
          claimedInvoiceIndices.add(matchIdx);
          const inv = invoices[matchIdx];
          const nextSlot = matchIdx + 1;
          const newRef = normalizeNoteSegment(inv?.ref || "");
          const nextEntityKey = newRef
            ? `invoice:ref:${newRef}`
            : `invoice:job:${activeJobKey}:slot:${nextSlot}`;
          const nextMeta = {
            ...meta,
            slotNum: nextSlot,
            ref: String(inv?.ref || "").trim(),
            amount: normalizeAmountFingerprint(inv?.amount),
            sendDate: normalizeDateFingerprint(inv?.sendDate),
          };
          if (nextEntityKey !== note.entity_key || nextMeta.slotNum !== meta.slotNum || nextMeta.ref !== meta.ref) {
            const { error: invNoteErr } = await sb
              .from("pulse_notes")
              .update({ entity_key: nextEntityKey, context_meta: nextMeta })
              .eq("id", note.id);
            if (invNoteErr) throw invNoteErr;
          }
        }
      } else if (note.entity_type === "job_expense" && Array.isArray(directExpenses) && directExpenses.length > 0) {
        const noteAppId = normalizeNoteSegment(meta.appId || "");
        const nAmt = normalizeAmountFingerprint(meta.amount);
        const nDate = normalizeDateFingerprint(meta.recDate || meta.sendDate);
        const nDesc = normalizeNoteSegment(meta.desc || "");
        const nSlot = Number(meta.slotNum) || null;

        let matchIdx = -1;
        if (noteAppId) {
          matchIdx = directExpenses.findIndex((exp, idx) => !claimedExpenseIndices.has(idx) && normalizeNoteSegment(exp?.appId) === noteAppId);
        }
        if (matchIdx === -1 && nDesc && nAmt) {
          matchIdx = directExpenses.findIndex(
            (exp, idx) =>
              !claimedExpenseIndices.has(idx) &&
              normalizeNoteSegment(exp?.desc || exp?.description) === nDesc &&
              normalizeAmountFingerprint(exp?.amount) === nAmt
          );
        }
        if (matchIdx === -1 && nAmt && nDate) {
          matchIdx = directExpenses.findIndex(
            (exp, idx) =>
              !claimedExpenseIndices.has(idx) &&
              normalizeAmountFingerprint(exp?.amount) === nAmt &&
              normalizeDateFingerprint(exp?.recDate || exp?.sendDate) === nDate
          );
        }
        if (matchIdx === -1 && nSlot && directExpenses[nSlot - 1] && !claimedExpenseIndices.has(nSlot - 1)) {
          matchIdx = nSlot - 1;
        }
        if (matchIdx !== -1) {
          claimedExpenseIndices.add(matchIdx);
          const exp = directExpenses[matchIdx];
          const nextSlot = matchIdx + 1;
          const newAppId = normalizeNoteSegment(exp?.appId || "");
          const nextEntityKey = newAppId
            ? `job_expense:id:${newAppId}`
            : `job_expense:job:${activeJobKey}:slot:${nextSlot}`;
          const nextMeta = {
            ...meta,
            slotNum: nextSlot,
            appId: String(exp?.appId || "").trim(),
            desc: String(exp?.desc || exp?.description || "").trim(),
            amount: normalizeAmountFingerprint(exp?.amount),
            recDate: normalizeDateFingerprint(exp?.recDate || exp?.sendDate),
          };
          if (nextEntityKey !== note.entity_key || nextMeta.slotNum !== meta.slotNum || nextMeta.appId !== meta.appId) {
            const { error: expNoteErr } = await sb
              .from("pulse_notes")
              .update({ entity_key: nextEntityKey, context_meta: nextMeta })
              .eq("id", note.id);
            if (expNoteErr) throw expNoteErr;
          }
        }
      }
    }
  } catch (err) {
    if (!isMissingTableError(err)) {
      console.warn("[pulseNotes] relinkNotesForJobChange warning:", err?.message);
    }
  }
}

export async function getOpenClientNotesForDigest() {
  if (!isSupabaseConfigured()) return [];
  const sb = getSupabaseAdmin();
  if (!sb) return [];

  try {
    const { data, error } = await sb
      .from("pulse_notes")
      .select("id, client_name, entity_type, entity_label, visibility_scope, body, author_name, created_at")
      .is("deleted_at", null)
      .eq("notify_manager", true)
      .eq("status", "open")
      .order("created_at", { ascending: false })
      .limit(500);

    if (error) {
      if (!isMissingTableError(error)) {
        console.warn("[pulseNotes] Digest fetch warning:", error.message);
      }
      return [];
    }
    const rows = data || [];
    if (rows.length === 0) return [];
    const [{ data: clRows }, { data: setupRows }] = await Promise.all([
      sb.from("clients").select("client_name, normalized_key, status, metadata"),
      sb.from("client_setup_state").select("normalized_key, setup_status"),
    ]);
    const setupMap = new Map();
    for (const s of setupRows || []) {
      const k = String(s?.normalized_key || "").trim().toLowerCase();
      if (k) setupMap.set(k, s);
    }
    const excluded = new Set();
    for (const c of clRows || []) {
      const low = String(c?.client_name || "").trim().toLowerCase();
      if (!low) continue;
      const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      const nk = String(c?.normalized_key || low).trim().toLowerCase();
      const altNk = low.replace(/[^a-z0-9_-]/g, "_");
      const ss = setupMap.get(nk) || setupMap.get(altNk) || null;
      const inSetup =
        c?.metadata?.setupMode === true ||
        (c?.metadata?.pulseLive !== true &&
          c?.metadata?.setupMode !== false &&
          String(ss?.setup_status || "").trim().toUpperCase() === "IN_PROGRESS");
      if (eff === "inactive" || eff === "archived" || eff === "suspended" || eff === "setup" || inSetup) {
        excluded.add(low);
      }
    }
    return excluded.size > 0
      ? rows.filter((r) => !excluded.has(String(r?.client_name || "").trim().toLowerCase()))
      : rows;
  } catch {
    return [];
  }
}
