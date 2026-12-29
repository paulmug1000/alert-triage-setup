import crypto from "crypto";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  isReadOnlySession,
  isUserAuthorizedForClient,
  createOrUpdateUser,
  getAllUsers,
  getCanonicalAcSheetId,
  matchesClientName,
  isUuidString,
} from "./userPermissions.js";
import { createSessionForVerifiedEmail, checkRateLimit } from "./authService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/workspaceMembershipService.js must never run in browser code.");
}

export function isMissingOnboardingSchemaError_(err) {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "").toLowerCase();
  if (code === "42P01" || code === "PGRST205" || code === "42703") return true;
  return (
    msg.includes("client_workspace_memberships") ||
    msg.includes("workspace_onboarding_invites") ||
    msg.includes("onboarding_ingestion_runs")
  ) && (msg.includes("does not exist") || msg.includes("schema cache") || msg.includes("could not find"));
}

export function maskEmailHint_(email) {
  const clean = String(email || "").trim().toLowerCase();
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0) return "";
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  if (!domain) return "";
  const maskedLocal =
    local.length <= 2
      ? `${local[0] || "*"}***`
      : `${local[0]}***${local[local.length - 1]}`;
  return `${maskedLocal}@${domain}`;
}

export function hashOnboardingInviteToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken || "").trim(), "utf8").digest("hex");
}

export function generateOnboardingInviteToken() {
  const rawToken = crypto.randomBytes(32).toString("hex");
  return { rawToken, tokenHash: hashOnboardingInviteToken(rawToken) };
}

export function isValidRawInviteToken(rawToken) {
  return typeof rawToken === "string" && /^[a-f0-9]{64}$/i.test(rawToken.trim());
}

export async function getWorkspaceMembership(clientId, userEmail) {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!isUuidString(clientId) || !cleanEmail || !isSupabaseConfigured()) return null;
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  const { data, error } = await sb
    .from("client_workspace_memberships")
    .select("*")
    .eq("client_id", clientId)
    .eq("user_email", cleanEmail)
    .maybeSingle();
  if (error) {
    if (isMissingOnboardingSchemaError_(error)) return null;
    throw new Error(`Failed reading workspace membership: ${error.message}`);
  }
  return data || null;
}

export async function listUserWorkspaceMemberships(userEmail) {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!cleanEmail || !isSupabaseConfigured()) return [];
  const sb = getSupabaseAdmin();
  if (!sb) return [];
  const { data, error } = await sb
    .from("client_workspace_memberships")
    .select("*")
    .eq("user_email", cleanEmail)
    .order("created_at", { ascending: false });
  if (error) {
    if (isMissingOnboardingSchemaError_(error)) return [];
    throw new Error(`Failed listing workspace memberships: ${error.message}`);
  }
  return Array.isArray(data) ? data : [];
}

export async function upsertWorkspaceMembership({ clientId, userEmail, membershipRole = "owner", invitedBy = "" }) {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!isUuidString(clientId)) throw new Error("Valid clientId UUID is required.");
  if (!cleanEmail || !cleanEmail.includes("@")) throw new Error("Valid userEmail is required.");
  const role = ["owner", "collaborator", "viewer"].includes(membershipRole) ? membershipRole : "viewer";
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const { data, error } = await sb
    .from("client_workspace_memberships")
    .upsert(
      {
        client_id: clientId,
        user_email: cleanEmail,
        membership_role: role,
        invited_by: String(invitedBy || "").trim().toLowerCase(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "client_id,user_email" }
    )
    .select("*")
    .maybeSingle();
  if (error) throw new Error(`Failed saving workspace membership: ${error.message}`);
  return data || null;
}

export async function findInProgressSelfServeWorkspaceForUser(userEmail) {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!cleanEmail || !isSupabaseConfigured()) return null;
  const memberships = await listUserWorkspaceMemberships(cleanEmail).catch(() => []);
  const eligible = memberships.filter((m) => m.membership_role === "owner" || m.membership_role === "collaborator");
  if (eligible.length === 0) return null;
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  const clientIds = eligible.map((m) => m.client_id);
  const { data: clients, error } = await sb
    .from("clients")
    .select("id, client_name, metadata")
    .in("id", clientIds);
  if (error || !Array.isArray(clients)) return null;
  const match = clients.find(
    (c) =>
      c?.metadata?.selfServeEdition === true &&
      c?.metadata?.setupMode === true &&
      c?.metadata?.pulseLive !== true
  );
  return match || null;
}

/**
 * Fail-closed check determining whether `sessionUser` may manage self-serve
 * onboarding / Tier 2 refinement / integrations for `clientId`.
 */
export async function canUserManageSelfServeOnboarding(sessionUser, clientId) {
  if (!sessionUser || isReadOnlySession(sessionUser)) {
    return { allowed: false, status: 401, membershipRole: "", isSelfServe: false, isSandboxTest: false, clientRow: null };
  }
  if (!isUuidString(clientId) || !isSupabaseConfigured()) {
    return { allowed: false, status: 403, membershipRole: "", isSelfServe: false, isSandboxTest: false, clientRow: null };
  }
  const sb = getSupabaseAdmin();
  if (!sb) {
    return { allowed: false, status: 503, membershipRole: "", isSelfServe: false, isSandboxTest: false, clientRow: null };
  }
  const { data: clientRow, error } = await sb
    .from("clients")
    .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id, status, metadata")
    .eq("id", clientId)
    .maybeSingle();
  if (error || !clientRow) {
    return { allowed: false, status: 403, membershipRole: "", isSelfServe: false, isSandboxTest: false, clientRow: null };
  }
  const meta = clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
  const isSelfServe = meta.selfServeEdition === true;
  const isSandboxTest = meta.isSandboxTest === true;

  if (sessionUser.isAdmin && !isReadOnlySession(sessionUser)) {
    return { allowed: true, status: 200, membershipRole: "admin", isSelfServe, isSandboxTest, clientRow };
  }
  if (!isSelfServe) {
    return { allowed: false, status: 403, membershipRole: "", isSelfServe: false, isSandboxTest, clientRow };
  }
  if (!isUserAuthorizedForClient(sessionUser, clientRow.client_name)) {
    return { allowed: false, status: 403, membershipRole: "", isSelfServe, isSandboxTest, clientRow };
  }
  const membership = await getWorkspaceMembership(clientId, sessionUser.email);
  if (membership && (membership.membership_role === "owner" || membership.membership_role === "collaborator")) {
    return {
      allowed: true,
      status: 200,
      membershipRole: membership.membership_role,
      isSelfServe,
      isSandboxTest,
      clientRow,
    };
  }
  return { allowed: false, status: 403, membershipRole: membership?.membership_role || "", isSelfServe, isSandboxTest, clientRow };
}

export async function getInvitePreviewByRawToken(rawToken) {
  if (!isValidRawInviteToken(rawToken) || !isSupabaseConfigured()) {
    return { found: false, reason: "invalid" };
  }
  const sb = getSupabaseAdmin();
  if (!sb) return { found: false, reason: "unavailable" };
  const tokenHash = hashOnboardingInviteToken(rawToken);
  const { data: invite, error } = await sb
    .from("workspace_onboarding_invites")
    .select("id, client_id, invited_email, invited_name, scope, invited_by_email, status, expires_at")
    .eq("token_hash", tokenHash)
    .maybeSingle();
  if (error) {
    if (isMissingOnboardingSchemaError_(error)) return { found: false, reason: "unavailable" };
    return { found: false, reason: "error" };
  }
  if (!invite) return { found: false, reason: "not_found" };
  if (invite.status !== "pending") return { found: false, reason: invite.status };
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    const { error: expErr } = await sb.from("workspace_onboarding_invites").update({ status: "expired" }).eq("id", invite.id);
    if (expErr) console.warn("[workspaceMembershipService] expire invite warning:", expErr.message);
    return { found: false, reason: "expired" };
  }
  const { data: client } = await sb
    .from("clients")
    .select("client_name, metadata")
    .eq("id", invite.client_id)
    .maybeSingle();
  if (!client) return { found: false, reason: "not_found" };
  return {
    found: true,
    workspaceName: client.client_name,
    isSandboxTest: Boolean(client.metadata?.isSandboxTest === true),
    invitedEmail: invite.invited_email,
    invitedName: invite.invited_name || "",
    invitedByEmail: invite.invited_by_email,
    scope: invite.scope,
    expiresAt: invite.expires_at,
  };
}

/**
 * Accepts a delegated onboarding invitation after Google or Microsoft SSO verification.
 * Strictly requires the verified OAuth email to match `invite.invited_email`.
 */
export async function completeOnboardingInviteOAuthCallback({
  email,
  name = "",
  provider = "OAuth",
  inviteTokenHash = "",
  rawInviteToken = "",
  res = null,
  clientIp = "-",
}) {
  const tokenQs = isValidRawInviteToken(rawInviteToken)
    ? `token=${encodeURIComponent(rawInviteToken)}&`
    : "";
  const rl = await checkRateLimit("oauth-invite-accept", clientIp || email, 15, 900);
  if (!rl.allowed) {
    return { ok: false, redirect: `/signup/invite?${tokenQs}invite_error=rate_limited` };
  }
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail || !inviteTokenHash || !/^[a-f0-9]{64}$/i.test(String(inviteTokenHash))) {
    return { ok: false, redirect: `/signup/invite?${tokenQs}invite_error=invalid_token` };
  }
  const sb = getSupabaseAdmin();
  if (!sb) return { ok: false, redirect: `/signup/invite?${tokenQs}invite_error=unavailable` };

  const { data: invite, error } = await sb
    .from("workspace_onboarding_invites")
    .select("*")
    .eq("token_hash", String(inviteTokenHash).toLowerCase())
    .maybeSingle();
  if (error || !invite) {
    return { ok: false, redirect: `/signup/invite?${tokenQs}invite_error=not_found` };
  }
  if (invite.status !== "pending") {
    return { ok: false, redirect: `/signup/invite?invite_error=${encodeURIComponent(invite.status)}` };
  }
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    const { error: expErr } = await sb.from("workspace_onboarding_invites").update({ status: "expired" }).eq("id", invite.id);
    if (expErr) console.warn("[workspaceMembershipService] expire invite warning:", expErr.message);
    return { ok: false, redirect: "/signup/invite?invite_error=expired" };
  }

  const expectedEmail = String(invite.invited_email || "").trim().toLowerCase();
  if (expectedEmail !== cleanEmail) {
    return {
      ok: false,
      redirect: `/signup/invite?${tokenQs}invite_error=email_mismatch&expected=${encodeURIComponent(maskEmailHint_(expectedEmail))}`,
    };
  }

  const { data: client } = await sb
    .from("clients")
    .select("id, client_name, metadata")
    .eq("id", invite.client_id)
    .maybeSingle();
  if (!client) {
    return { ok: false, redirect: `/signup/invite?${tokenQs}invite_error=not_found` };
  }

  const existingUsers = await getAllUsers(null, getCanonicalAcSheetId(), true).catch(() => []);
  const existing = existingUsers.find((u) => u.email === cleanEmail);
  if (existing && existing.status === "Suspended") {
    return { ok: false, redirect: `/signup/invite?${tokenQs}invite_error=suspended` };
  }

  const targetRole = existing?.role || "ClientUser";
  const currentClients = Array.isArray(existing?.assignedClients)
    ? existing.assignedClients.filter((c) => c && c !== "*")
    : [];
  const nextClients = targetRole === "Admin"
    ? ["*"]
    : currentClients.some((c) => matchesClientName(c, client.client_name))
      ? currentClients
      : [...currentClients, client.client_name];

  await createOrUpdateUser(null, {
    email: cleanEmail,
    name: existing?.name || name || invite.invited_name || cleanEmail.split("@")[0],
    role: targetRole,
    assignedClients: nextClients,
    status: "Active",
    dailyAlertsEmail: existing?.dailyAlertsEmail || "No",
  });

  await upsertWorkspaceMembership({
    clientId: client.id,
    userEmail: cleanEmail,
    membershipRole: "collaborator",
    invitedBy: invite.invited_by_email,
  });

  const { error: acceptErr } = await sb
    .from("workspace_onboarding_invites")
    .update({
      status: "accepted",
      accepted_at: new Date().toISOString(),
      accepted_by_email: cleanEmail,
    })
    .eq("id", invite.id);
  if (acceptErr) throw new Error(`Failed updating invite status: ${acceptErr.message}`);

  const sessionRes = await createSessionForVerifiedEmail(cleanEmail, res, provider, undefined, clientIp);
  if (!sessionRes.success) {
    return { ok: false, redirect: "/signup/invite?invite_error=session_failed" };
  }

  const isLive = client.metadata?.pulseLive === true && client.metadata?.setupMode !== true;
  if (invite.scope === "connect_crm") {
    return {
      ok: true,
      redirect: `/pulse/onboarding?client=${encodeURIComponent(client.client_name)}&step=crm`,
    };
  }
  if (isLive) {
    return { ok: true, redirect: `/pulse?client=${encodeURIComponent(client.client_name)}` };
  }
  return {
    ok: true,
    redirect: `/pulse/onboarding?client=${encodeURIComponent(client.client_name)}&step=accounting`,
  };
}
