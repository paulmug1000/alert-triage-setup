import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import {
  canAccessPma,
  isReadOnlySession,
  isUserAuthorizedForClient,
  canViewSalariesAndDividends,
  resolveClientById,
  isUuidString,
} from "../../../services/userPermissions.js";
import { assertTrustedOrigin, formatSafeApiError } from "../../../utils/helpers.js";
import {
  listPmaNotes,
  listClientNotes,
  getPmaOpenNotesCount,
  getClientNoteSummaries,
  createPulseNote,
  addPulseNoteReply,
  setPulseNoteStatus,
  editPulseNote,
  deletePulseNote,
  markNoteRepliesRead,
} from "../../../services/pulseNotesService.js";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  installSheetIdBoundary(req, res, sessionUser);
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied: PMA staff role required" });
  }
  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Session is read-only" });
  }

  const isGet = req.method === "GET";
  const rl = await checkRateLimit(
    isGet ? "pma-notes-read" : "pma-notes-write",
    sessionUser.email || getTrustedClientIp(req),
    isGet ? 120 : 45,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  try {
    const scheduleBg = typeof waitUntil === "function" ? (p) => waitUntil(p) : null;

    if (isGet) {
      const mode = String(req.query.mode || "list").toLowerCase();
      const rawClientId = String(req.query.clientId || "").trim();
      let clientName = String(req.query.clientName || "").trim();
      if (rawClientId) {
        if (!isUuidString(rawClientId)) {
          return res.status(403).json({ success: false, error: "Forbidden: Invalid workspace identifier" });
        }
        const byId = await resolveClientById(rawClientId);
        if (!byId || !byId.clientName) {
          return res.status(403).json({ success: false, error: "Forbidden: Unrecognized workspace" });
        }
        if (clientName && byId.clientName.toLowerCase() !== clientName.toLowerCase()) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        clientName = byId.clientName;
      }

      if (clientName && !isUserAuthorizedForClient(sessionUser, clientName)) {
        return res.status(403).json({ success: false, error: "Access denied to this client" });
      }

      if (mode === "count") {
        const count = await getPmaOpenNotesCount({ sessionUser, clientName });
        return res.status(200).json({ success: true, count });
      }

      if (mode === "summary") {
        if (!clientName) {
          return res.status(400).json({ success: false, error: "clientName is required for summary mode" });
        }
        const summary = await getClientNoteSummaries({
          clientName,
          sessionUser,
          includeRestricted: canViewSalariesAndDividends(sessionUser),
        });
        return res.status(200).json({ success: true, ...summary });
      }

      if (mode === "entity") {
        if (!clientName) {
          return res.status(400).json({ success: false, error: "clientName is required for entity mode" });
        }
        const result = await listClientNotes({
          clientName,
          sessionUser,
          entityKey: String(req.query.entityKey || "").trim(),
          parentEntityKey: String(req.query.parentEntityKey || "").trim(),
          jobId: String(req.query.jobId || "").trim(),
          employeeId: String(req.query.employeeId || "").trim(),
          outgoingItemId: String(req.query.outgoingItemId || "").trim(),
          contractorEntryId: String(req.query.contractorEntryId || "").trim(),
          noteId: String(req.query.noteId || "").trim(),
          includeChildren: req.query.includeChildren === "true",
          entityType: String(req.query.entityType || "").trim(),
          filter: String(req.query.filter || "all").trim(),
          includeRestricted: canViewSalariesAndDividends(sessionUser),
        });
        return res.status(200).json({ success: true, ...result });
      }

      const statusFilter = String(req.query.status || "open").toLowerCase();
      const search = String(req.query.search || "").trim();
      const noteId = String(req.query.noteId || "").trim();
      const result = await listPmaNotes({
        sessionUser,
        clientName,
        statusFilter,
        search,
        noteId,
      });
      return res.status(200).json({ success: true, ...result });
    }

    const action = String(req.body?.action || "");
    const resolveOptionalBoundClientName_ = async () => {
      const rawClientId = String(req.body?.clientId || "").trim();
      let clientName = String(req.body?.clientName || "").trim();
      if (rawClientId) {
        if (!isUuidString(rawClientId)) {
          const err = new Error("Forbidden: Invalid workspace identifier");
          err.statusCode = 403;
          throw err;
        }
        const byId = await resolveClientById(rawClientId);
        if (!byId || !byId.clientName) {
          const err = new Error("Forbidden: Unrecognized workspace");
          err.statusCode = 403;
          throw err;
        }
        if (clientName && byId.clientName.toLowerCase() !== clientName.toLowerCase()) {
          const err = new Error("Access denied to this client");
          err.statusCode = 403;
          throw err;
        }
        clientName = byId.clientName;
      }
      if (clientName && !isUserAuthorizedForClient(sessionUser, clientName)) {
        const err = new Error("Access denied to this client");
        err.statusCode = 403;
        throw err;
      }
      return clientName;
    };

    if (action === "reply") {
      const { noteId, body } = req.body || {};
      const expectedClientName = await resolveOptionalBoundClientName_();
      const result = await addPulseNoteReply({
        sessionUser,
        noteId,
        body,
        expectedClientName,
        scheduleBg,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "resolve" || action === "reopen") {
      const { noteId } = req.body || {};
      const expectedClientName = await resolveOptionalBoundClientName_();
      const result = await setPulseNoteStatus({
        sessionUser,
        noteId,
        status: action === "resolve" ? "resolved" : "open",
        expectedClientName,
        scheduleBg,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "mark_read") {
      const expectedClientName = await resolveOptionalBoundClientName_();
      if (!expectedClientName) {
        return res.status(400).json({ success: false, error: "clientName is required for mark_read" });
      }
      const rawIds = Array.isArray(req.body?.noteIds)
        ? req.body.noteIds
        : req.body?.noteId
          ? [req.body.noteId]
          : [];
      const result = await markNoteRepliesRead({
        sessionUser,
        clientName: expectedClientName,
        noteIds: rawIds,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "create") {
      const {
        clientId: rawClientId = "",
        clientName: rawClientName = "",
        scopeType,
        entityType,
        entityKey,
        parentEntityKey,
        entityLabel,
        contextMeta,
        body,
      } = req.body || {};
      let clientName = String(rawClientName || "").trim();
      if (rawClientId) {
        if (!isUuidString(String(rawClientId).trim())) {
          return res.status(403).json({ success: false, error: "Forbidden: Invalid workspace identifier" });
        }
        const byId = await resolveClientById(String(rawClientId).trim());
        if (!byId || !byId.clientName) {
          return res.status(403).json({ success: false, error: "Forbidden: Unrecognized workspace" });
        }
        if (clientName && byId.clientName.toLowerCase() !== clientName.toLowerCase()) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        clientName = byId.clientName;
      }
      if (!clientName || !isUserAuthorizedForClient(sessionUser, clientName)) {
        return res.status(403).json({ success: false, error: "Access denied to this client" });
      }
      const result = await createPulseNote({
        sessionUser,
        clientName,
        scopeType,
        entityType,
        entityKey,
        parentEntityKey,
        entityLabel,
        contextMeta,
        body,
        notifyManager: false,
        scheduleBg,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "edit") {
      const { noteId, body } = req.body || {};
      const expectedClientName = await resolveOptionalBoundClientName_();
      const result = await editPulseNote({ sessionUser, noteId, body, expectedClientName });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "delete") {
      const { noteId } = req.body || {};
      const expectedClientName = await resolveOptionalBoundClientName_();
      const result = await deletePulseNote({ sessionUser, noteId, expectedClientName });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(400).json({ success: false, error: "Unsupported PMA notes action" });
  } catch (err) {
    const statusCode = err?.statusCode || 500;
    const msg =
      statusCode === 503 && !sessionUser?.isAdmin
        ? "Notes are temporarily unavailable. Please try again shortly."
        : formatSafeApiError(err, sessionUser, "Notes request failed.");
    return res.status(statusCode).json({ success: false, error: msg });
  }
}
