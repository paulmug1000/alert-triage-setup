import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), "utf8");
}

const {
  getClientNoteSummaries,
  listClientNotes,
  addPulseNoteReply,
  setPulseNoteStatus,
  markNoteRepliesRead,
} = await import("../../services/pulseNotesService.js");

const MANAGER_USER = {
  email: "manager@thrive.test",
  name: "Manager User",
  role: "ClientManager",
  assignedClients: ["Ayefour Design"],
  isAdmin: false,
  isSenior: false,
  isReadOnly: false,
};

const ADMIN_USER = {
  email: "admin@thrive.test",
  name: "Admin User",
  role: "Admin",
  assignedClients: "*",
  isAdmin: true,
  isSenior: false,
  isReadOnly: false,
};

const CLIENT_USER = {
  email: "client@ayefour.test",
  name: "Client User",
  role: "ClientUser",
  assignedClients: ["Ayefour Design"],
  isAdmin: false,
  isSenior: false,
  isReadOnly: false,
};

const SENIOR_RESTRICTED_USER = {
  email: "senior@ayefour.test",
  name: "Senior User",
  role: "Senior (Restricted)",
  assignedClients: ["Ayefour Design"],
  isAdmin: false,
  isSenior: true,
  isReadOnly: false,
};

test("Cat250.1: ClientManager authors -> Admin replies -> ClientManager resolves clears DB unread flag and badge", async () => {
  const noteId = makeSyntheticUuid(25001);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: [
        {
          id: noteId,
          client_name: "Ayefour Design",
          scope_type: "screen",
          entity_type: "performance",
          entity_key: "screen:performance:fy26",
          parent_entity_key: "",
          entity_label: "Performance — FY26",
          visibility_scope: "standard",
          body: "Check forecast figure",
          notify_manager: true,
          status: "replied",
          author_email: MANAGER_USER.email,
          author_name: MANAGER_USER.name,
          author_role: "ClientManager",
          resolved_by_email: "",
          resolved_by_name: "",
          resolved_at: null,
          client_unread_reply: true,
          deleted_at: null,
          created_at: "2026-12-29T09:25:07.000Z",
        },
      ],
    },
  });

  // Before resolving, the staff author (ClientManager) sees unreadReplyCount = 1,
  // while the Admin who replied sees 0.
  const beforeMgr = await getClientNoteSummaries({
    clientName: "Ayefour Design",
    includeRestricted: true,
    sessionUser: MANAGER_USER,
  });
  const beforeAdmin = await getClientNoteSummaries({
    clientName: "Ayefour Design",
    includeRestricted: true,
    sessionUser: ADMIN_USER,
  });
  assert.equal(beforeMgr.unreadReplyCount, 1);
  assert.equal(beforeAdmin.unreadReplyCount, 0);

  // ClientManager marks their own note as resolved.
  const res = await setPulseNoteStatus({
    sessionUser: MANAGER_USER,
    noteId,
    status: "resolved",
    expectedClientName: "Ayefour Design",
  });
  assert.equal(res.note.status, "resolved");
  assert.equal(res.note.clientUnreadReply, false);

  const { data: dbRows } = await supabase
    .from("pulse_notes")
    .select("id, status, client_unread_reply, resolved_by_email");
  assert.equal(dbRows[0].status, "resolved");
  assert.equal(dbRows[0].client_unread_reply, false, "Resolving own note must clear client_unread_reply in DB");
  assert.equal(dbRows[0].resolved_by_email, MANAGER_USER.email);

  const afterMgrSummary = await getClientNoteSummaries({
    clientName: "Ayefour Design",
    includeRestricted: true,
    sessionUser: MANAGER_USER,
  });
  const afterMgrList = await listClientNotes({
    clientName: "Ayefour Design",
    includeRestricted: true,
    sessionUser: MANAGER_USER,
  });
  assert.equal(afterMgrSummary.unreadReplyCount, 0);
  assert.equal(afterMgrList.notes[0].clientUnreadReply, false);
});

test("Cat250.2: Pre-existing stuck resolved note (author_email === resolved_by_email) reports unreadReplyCount = 0 without DB mutation", async () => {
  const noteId = makeSyntheticUuid(25002);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: [
        {
          id: noteId,
          client_name: "Ayefour Design",
          scope_type: "screen",
          entity_type: "performance",
          entity_key: "screen:performance:fy26",
          parent_entity_key: "",
          entity_label: "Performance — FY26",
          visibility_scope: "standard",
          body: "Stuck resolved note",
          notify_manager: true,
          status: "resolved",
          author_email: MANAGER_USER.email,
          author_name: MANAGER_USER.name,
          author_role: "ClientManager",
          resolved_by_email: MANAGER_USER.email,
          resolved_by_name: MANAGER_USER.name,
          resolved_at: "2026-12-29T09:25:54.000Z",
          client_unread_reply: true,
          deleted_at: null,
          created_at: "2026-12-29T09:25:07.000Z",
        },
      ],
    },
  });

  for (const viewer of [MANAGER_USER, ADMIN_USER, CLIENT_USER]) {
    const sum = await getClientNoteSummaries({
      clientName: "Ayefour Design",
      includeRestricted: true,
      sessionUser: viewer,
    });
    assert.equal(sum.unreadReplyCount, 0, `${viewer.role} must see unreadReplyCount = 0`);

    const allList = await listClientNotes({
      clientName: "Ayefour Design",
      filter: "all",
      includeRestricted: true,
      sessionUser: viewer,
    });
    assert.equal(allList.notes.length, 1);
    assert.equal(allList.notes[0].clientUnreadReply, false);

    const unreadList = await listClientNotes({
      clientName: "Ayefour Design",
      filter: "unread",
      includeRestricted: true,
      sessionUser: viewer,
    });
    assert.equal(unreadList.notes.length, 0, `filter=unread must exclude stuck resolved note for ${viewer.role}`);
  }

  // Confirm DB row was NOT mutated during read-only summary/list queries.
  const { data: rows } = await supabase.from("pulse_notes").select("client_unread_reply");
  assert.equal(rows[0].client_unread_reply, true);
});

test("Cat250.3: ClientUser resolving a note with unread reply clears client_unread_reply in DB", async () => {
  const noteId = makeSyntheticUuid(25003);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: [
        {
          id: noteId,
          client_name: "Ayefour Design",
          scope_type: "screen",
          entity_type: "performance",
          entity_key: "screen:performance:fy26",
          parent_entity_key: "",
          entity_label: "Performance — FY26",
          visibility_scope: "standard",
          body: "Client question",
          notify_manager: true,
          status: "replied",
          author_email: CLIENT_USER.email,
          author_name: CLIENT_USER.name,
          author_role: "ClientUser",
          resolved_by_email: "",
          resolved_by_name: "",
          resolved_at: null,
          client_unread_reply: true,
          deleted_at: null,
          created_at: "2026-12-29T09:00:00.000Z",
        },
      ],
    },
  });

  const res = await setPulseNoteStatus({
    sessionUser: CLIENT_USER,
    noteId,
    status: "resolved",
    expectedClientName: "Ayefour Design",
  });
  assert.equal(res.note.clientUnreadReply, false);

  const { data: rows } = await supabase.from("pulse_notes").select("client_unread_reply");
  assert.equal(rows[0].client_unread_reply, false);

  const sum = await getClientNoteSummaries({
    clientName: "Ayefour Design",
    includeRestricted: true,
    sessionUser: CLIENT_USER,
  });
  assert.equal(sum.unreadReplyCount, 0);
});

test("Cat250.4: Staff resolving/replying to ClientUser note keeps unread flag for client, not for staff", async () => {
  const noteId = makeSyntheticUuid(25004);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: [
        {
          id: noteId,
          client_name: "Ayefour Design",
          scope_type: "screen",
          entity_type: "cash",
          entity_key: "screen:cash:rolling",
          parent_entity_key: "",
          entity_label: "Cashflow",
          visibility_scope: "standard",
          body: "Please confirm cash balance",
          notify_manager: true,
          status: "open",
          author_email: CLIENT_USER.email,
          author_name: CLIENT_USER.name,
          author_role: "ClientUser",
          resolved_by_email: "",
          resolved_by_name: "",
          resolved_at: null,
          client_unread_reply: false,
          deleted_at: null,
          created_at: "2026-12-29T08:00:00.000Z",
        },
      ],
    },
  });

  // Admin resolves ClientUser's note -> DB marks client_unread_reply = true for the client
  const resolved = await setPulseNoteStatus({
    sessionUser: ADMIN_USER,
    noteId,
    status: "resolved",
    expectedClientName: "Ayefour Design",
  });
  assert.equal(resolved.note.clientUnreadReply, false, "Resolving Admin must see clientUnreadReply = false");

  const { data: afterResolve } = await supabase.from("pulse_notes").select("client_unread_reply");
  assert.equal(afterResolve[0].client_unread_reply, true, "DB must preserve unread notification for client");

  // Admin & Manager see 0; ClientUser sees 1
  assert.equal(
    (await getClientNoteSummaries({ clientName: "Ayefour Design", sessionUser: ADMIN_USER })).unreadReplyCount,
    0
  );
  assert.equal(
    (await getClientNoteSummaries({ clientName: "Ayefour Design", sessionUser: MANAGER_USER })).unreadReplyCount,
    0
  );
  assert.equal(
    (await getClientNoteSummaries({ clientName: "Ayefour Design", sessionUser: CLIENT_USER })).unreadReplyCount,
    1
  );

  // Staff calling markNoteRepliesRead must NOT clear the client's unread indicator
  const staffRead = await markNoteRepliesRead({
    sessionUser: ADMIN_USER,
    clientName: "Ayefour Design",
    noteIds: [noteId],
  });
  assert.equal(staffRead.updated, 0);
  assert.deepEqual(staffRead.updatedIds, []);

  // ClientUser calling markNoteRepliesRead clears it and returns updatedIds
  const clientRead = await markNoteRepliesRead({
    sessionUser: CLIENT_USER,
    clientName: "Ayefour Design",
    noteIds: [noteId],
  });
  assert.equal(clientRead.updated, 1);
  assert.deepEqual(clientRead.updatedIds, [noteId]);
  assert.equal(
    (await getClientNoteSummaries({ clientName: "Ayefour Design", sessionUser: CLIENT_USER })).unreadReplyCount,
    0
  );
});

test("Cat250.5: Staff author reading or replying clears ONLY their own authored note; restricted & read-only guards hold", async () => {
  const mgrNoteId = makeSyntheticUuid(25005);
  const clientNoteId = makeSyntheticUuid(25006);
  const restrictedNoteId = makeSyntheticUuid(25007);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: [
        {
          id: mgrNoteId,
          client_name: "Ayefour Design",
          scope_type: "screen",
          entity_type: "performance",
          entity_key: "screen:performance:fy26",
          parent_entity_key: "",
          entity_label: "Performance — FY26",
          visibility_scope: "standard",
          body: "Manager note",
          notify_manager: true,
          status: "replied",
          author_email: MANAGER_USER.email,
          author_name: MANAGER_USER.name,
          author_role: "ClientManager",
          resolved_by_email: "",
          client_unread_reply: true,
          deleted_at: null,
          created_at: "2026-12-29T09:10:00.000Z",
        },
        {
          id: clientNoteId,
          client_name: "Ayefour Design",
          scope_type: "screen",
          entity_type: "performance",
          entity_key: "screen:performance:fy26",
          parent_entity_key: "",
          entity_label: "Performance — FY26",
          visibility_scope: "standard",
          body: "Client note",
          notify_manager: true,
          status: "replied",
          author_email: CLIENT_USER.email,
          author_name: CLIENT_USER.name,
          author_role: "ClientUser",
          resolved_by_email: "",
          client_unread_reply: true,
          deleted_at: null,
          created_at: "2026-12-29T09:11:00.000Z",
        },
        {
          id: restrictedNoteId,
          client_name: "Ayefour Design",
          scope_type: "entity",
          entity_type: "employee",
          entity_key: "employee:row:alex",
          parent_entity_key: "",
          entity_label: "Alex",
          visibility_scope: "restricted_salary",
          body: "Salary note",
          notify_manager: true,
          status: "replied",
          author_email: CLIENT_USER.email,
          author_name: CLIENT_USER.name,
          author_role: "ClientUser",
          resolved_by_email: "",
          client_unread_reply: true,
          deleted_at: null,
          created_at: "2026-12-29T09:12:00.000Z",
        },
      ],
    },
  });

  // Read-only session clears nothing
  const roRes = await markNoteRepliesRead({
    sessionUser: { ...CLIENT_USER, isReadOnly: true },
    clientName: "Ayefour Design",
    noteIds: [mgrNoteId, clientNoteId],
  });
  assert.equal(roRes.updated, 0);
  assert.deepEqual(roRes.updatedIds, []);

  // ClientManager calling markNoteRepliesRead clears ONLY their own note
  const mgrRead = await markNoteRepliesRead({
    sessionUser: MANAGER_USER,
    clientName: "Ayefour Design",
    noteIds: [mgrNoteId, clientNoteId],
  });
  assert.equal(mgrRead.updated, 1);
  assert.deepEqual(mgrRead.updatedIds, [mgrNoteId]);

  // Replying to own note as staff clears client_unread_reply if still true
  await supabase.from("pulse_notes").update({ client_unread_reply: true }).eq("id", mgrNoteId);
  const replyRes = await addPulseNoteReply({
    sessionUser: MANAGER_USER,
    noteId: mgrNoteId,
    body: "Thanks, got it",
    expectedClientName: "Ayefour Design",
  });
  assert.equal(replyRes.note.clientUnreadReply, false);
  const { data: mgrDbAfterReply } = await supabase
    .from("pulse_notes")
    .select("client_unread_reply")
    .eq("id", mgrNoteId)
    .single();
  assert.equal(mgrDbAfterReply.client_unread_reply, false);

  // Senior (Restricted) clears standard clientNoteId, NOT restrictedNoteId
  const srRead = await markNoteRepliesRead({
    sessionUser: SENIOR_RESTRICTED_USER,
    clientName: "Ayefour Design",
    noteIds: [clientNoteId, restrictedNoteId],
  });
  assert.equal(srRead.updated, 1);
  assert.deepEqual(srRead.updatedIds, [clientNoteId]);

  const { data: finalRows } = await supabase
    .from("pulse_notes")
    .select("id, client_unread_reply");
  const byId = new Map(finalRows.map((r) => [r.id, r.client_unread_reply]));
  assert.equal(byId.get(restrictedNoteId), true, "restricted_salary note must remain unread for Senior (Restricted)");
});

test("Cat250.6: API routes pass sessionUser and PulseNotesContext/Drawer guard sync races", () => {
  const portalApi = readRel("pages/api/portal/notes.js");
  const pmaApi = readRel("pages/api/pma/notes.js");
  const ctxSrc = readRel("contexts/PulseNotesContext.jsx");
  const drawerSrc = readRel("components/portal/PulseNotesDrawer.jsx");

  // Both API routes pass sessionUser to getClientNoteSummaries and listClientNotes
  for (const [name, src] of [
    ["pages/api/portal/notes.js", portalApi],
    ["pages/api/pma/notes.js", pmaApi],
  ]) {
    const sumIdx = src.indexOf("getClientNoteSummaries(");
    assert.ok(sumIdx > 0 && src.slice(sumIdx, sumIdx + 220).includes("sessionUser"), `${name} must pass sessionUser to getClientNoteSummaries`);
    const listIdx = src.indexOf("listClientNotes(");
    assert.ok(listIdx > 0 && src.slice(listIdx, listIdx + 500).includes("sessionUser"), `${name} must pass sessionUser to listClientNotes`);
  }

  assert.ok(ctxSrc.includes("summarySeqRef"), "PulseNotesContext must guard refreshSummary with summarySeqRef");
  assert.ok(drawerSrc.includes("markData.updatedIds"), "PulseNotesDrawer must inspect mark_read updatedIds response");
  assert.ok(drawerSrc.includes("Promise.resolve(onNotesChangedRef.current?.())"), "PulseNotesDrawer must await onNotesChanged on resolve/reopen");
});
