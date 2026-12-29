import React, { useState } from "react";
import Head from "next/head";
import Image from "next/image";
import Link from "next/link";
import { isNativeCapacitorApp, getCapacitorPlugin, callCapacitorMethod } from "../../utils/capacitorBridge";

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z" />
      <path fill="#34A853" d="M12 24c3.3 0 6.08-1.09 8.11-2.96l-3.88-3.05c-1.1.74-2.51 1.18-4.23 1.18-3.26 0-6.02-2.2-7-5.16H1.01v3.14C3.05 21.2 7.24 24 12 24z" />
      <path fill="#FBBC05" d="M5 14.01c-.25-.74-.39-1.54-.39-2.36 0-.82.14-1.62.39-2.36V6.15H1.01C.37 7.43 0 8.88 0 10.65s.37 3.22 1.01 4.5l3.99-1.14z" />
      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.24 0 3.05 2.8 1.01 6.86L5 10c.98-2.96 3.74-5.25 7-5.25z" />
    </svg>
  );
}

function MicrosoftIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

function getScopeDescription(scope) {
  if (scope === "connect_crm") return "connect your CRM";
  if (scope === "full_setup") return "help complete Pulse setup";
  return "connect your accounting software";
}

function getErrorCopy(inviteError, expectedEmail) {
  if (inviteError === "oauth_denied" || inviteError === "access_denied") {
    return "Sign-in was cancelled. Please open your invitation link again whenever you are ready.";
  }
  if (inviteError === "email_mismatch") {
    return expectedEmail
      ? `This invitation was sent to ${expectedEmail}. Please sign in with that exact email address to continue.`
      : "The account you signed in with does not match the email address on this invitation.";
  }
  if (inviteError === "unverified_email" || inviteError === "unverified_email_domain") {
    return "Your email address could not be verified by the sign-in provider. Please try again with a verified account.";
  }
  if (inviteError === "state_mismatch") {
    return "Your sign-in session expired. Please try again.";
  }
  if (inviteError === "token_exchange_failed" || inviteError === "oauth_callback_failed" || inviteError === "session_failed") {
    return "We could not complete sign-in with the provider. Please try again.";
  }
  if (inviteError === "temporarily_unavailable") {
    return "Pulse is temporarily unavailable. Please wait a moment and try again.";
  }
  if (inviteError === "expired") return "This invitation link has expired. Please ask the workspace owner to send a new one.";
  if (inviteError === "revoked") return "This invitation link has been revoked by the workspace owner.";
  if (inviteError === "accepted") return "This invitation has already been accepted. You can sign in directly to Pulse.";
  if (inviteError === "rate_limited") return "Too many attempts. Please wait a few minutes and try again.";
  if (inviteError === "suspended") return "This account is currently suspended. Please contact support.";
  return "This invitation link is invalid or unavailable.";
}

export default function SignupInvitePage({
  token = "",
  invite = null,
  reason = "",
  inviteError = "",
  expectedEmail = "",
  canSimulateSandboxAccept = false,
}) {
  const [simulating, setSimulating] = useState(false);
  const [simError, setSimError] = useState("");
  const encodedToken = encodeURIComponent(token);
  const encodedNext = encodeURIComponent("/pulse/onboarding");
  const displayError = inviteError || (!invite?.found ? reason : "");

  const handleOAuthStart = async (url) => {
    if (isNativeCapacitorApp()) {
      const Browser = getCapacitorPlugin("Browser");
      if (Browser && typeof Browser.open === "function") {
        try {
          await callCapacitorMethod(Browser, "open", {
            url: window.location.href,
            toolbarColor: "#0047AB",
          });
          return;
        } catch {
          setSimError("We could not open the sign-in window. Please try again.");
          return;
        }
      }
    }
    window.location.assign(url);
  };

  const handleSimulateAccept = async () => {
    setSimulating(true);
    setSimError("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "simulate_accept_invite", token }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not simulate invitation acceptance.");
      }
      window.location.assign(data.redirectTo || "/pulse/onboarding");
    } catch (err) {
      setSimError(err?.message || "Could not simulate invitation acceptance.");
      setSimulating(false);
    }
  };

  return (
    <>
      <Head>
        <title>Accept Pulse invitation</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>

      <div
        style={{
          minHeight: "100vh",
          background: "linear-gradient(180deg, #f8fafc 0%, #eef2f7 100%)",
          display: "flex",
          flexDirection: "column",
          fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
          color: "#0f172a",
        }}
      >
        <header
          style={{
            background: "#0047AB",
            color: "#ffffff",
            padding: "calc(14px + env(safe-area-inset-top, 0px)) calc(24px + env(safe-area-inset-right, 0px)) 14px calc(24px + env(safe-area-inset-left, 0px))",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Image
            src="/pulselogo-transparent.png"
            alt="Pulse"
            width={112}
            height={28}
            priority
            unoptimized
            style={{ height: "28px", width: "auto" }}
          />
          <Link href="/pulse" style={{ color: "#ffffff", textDecoration: "none", fontSize: "13px", fontWeight: 500 }}>
            Sign in
          </Link>
        </header>

        <main
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "32px 16px",
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: "460px",
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "14px",
              padding: "32px 28px",
              boxShadow: "0 10px 30px rgba(15, 23, 42, 0.06)",
            }}
          >
            {invite?.found && !inviteError ? (
              <>
                <h1 style={{ margin: "0 0 8px 0", fontSize: "22px", fontWeight: 700, color: "#0f172a" }}>
                  Join {invite.workspaceName}
                </h1>
                <p style={{ margin: "0 0 18px 0", fontSize: "13.5px", lineHeight: 1.55, color: "#475569" }}>
                  <strong>{invite.maskedInvitedByEmail || "A workspace owner"}</strong> invited you to {getScopeDescription(invite.scope)} for{" "}
                  <strong>{invite.workspaceName}</strong> in Pulse.
                </p>

                <div
                  style={{
                    marginBottom: "20px",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    fontSize: "12.5px",
                    color: "#334155",
                  }}
                >
                  Please sign in using <strong>{invite.maskedInvitedEmail || "the invited email address"}</strong> to accept this invitation.
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={() =>
                      handleOAuthStart(`/api/auth/oauth/microsoft?intent=invite&invite_token=${encodedToken}&next=${encodedNext}`)
                    }
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "10px",
                      padding: "11px 16px",
                      borderRadius: "8px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      color: "#0f172a",
                      fontSize: "13.5px",
                      fontWeight: 600,
                      cursor: "pointer",
                      width: "100%",
                    }}
                  >
                    <MicrosoftIcon />
                    <span>Continue with Microsoft</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      handleOAuthStart(`/api/auth/oauth/google?intent=invite&invite_token=${encodedToken}&next=${encodedNext}`)
                    }
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "10px",
                      padding: "11px 16px",
                      borderRadius: "8px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      color: "#0f172a",
                      fontSize: "13.5px",
                      fontWeight: 600,
                      cursor: "pointer",
                      width: "100%",
                    }}
                  >
                    <GoogleIcon />
                    <span>Continue with Google</span>
                  </button>
                </div>

                {canSimulateSandboxAccept && (
                  <div
                    style={{
                      marginTop: "18px",
                      paddingTop: "14px",
                      borderTop: "1px solid #e2e8f0",
                      display: "flex",
                      flexDirection: "column",
                      gap: "8px",
                    }}
                  >
                    <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#92400e" }}>
                      Sandbox test mode
                    </div>
                    {simError && (
                      <div style={{ fontSize: "12px", color: "#b91c1c" }}>{simError}</div>
                    )}
                    <button
                      type="button"
                      disabled={simulating}
                      onClick={handleSimulateAccept}
                      style={{
                        padding: "9px 14px",
                        borderRadius: "8px",
                        border: "1px solid #f59e0b",
                        background: "#fef3c7",
                        color: "#78350f",
                        fontSize: "12.5px",
                        fontWeight: 600,
                        cursor: simulating ? "not-allowed" : "pointer",
                        width: "100%",
                      }}
                    >
                      {simulating ? "Accepting..." : "Simulate accepting invitation (sandbox test)"}
                    </button>
                  </div>
                )}
              </>
            ) : (
              <>
                <h1 style={{ margin: "0 0 8px 0", fontSize: "21px", fontWeight: 700, color: "#0f172a" }}>
                  Invitation could not be opened
                </h1>
                <div
                  role="alert"
                  style={{
                    margin: "14px 0 20px 0",
                    padding: "12px 14px",
                    borderRadius: "8px",
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#991b1b",
                    fontSize: "13px",
                    lineHeight: 1.5,
                  }}
                >
                  {getErrorCopy(displayError, expectedEmail)}
                </div>

                {Boolean(inviteError) && Boolean(token) && !["expired", "revoked", "accepted"].includes(inviteError) && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "14px" }}>
                    <button
                      type="button"
                      onClick={() =>
                        handleOAuthStart(`/api/auth/oauth/microsoft?intent=invite&invite_token=${encodedToken}&next=${encodedNext}`)
                      }
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "10px",
                        padding: "10px 14px",
                        borderRadius: "8px",
                        background: "#ffffff",
                        border: "1px solid #cbd5e1",
                        color: "#0f172a",
                        fontSize: "13px",
                        fontWeight: 600,
                        cursor: "pointer",
                        width: "100%",
                      }}
                    >
                      <MicrosoftIcon />
                      <span>Try again with Microsoft</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleOAuthStart(`/api/auth/oauth/google?intent=invite&invite_token=${encodedToken}&next=${encodedNext}`)
                      }
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "10px",
                        padding: "10px 14px",
                        borderRadius: "8px",
                        background: "#ffffff",
                        border: "1px solid #cbd5e1",
                        color: "#0f172a",
                        fontSize: "13px",
                        fontWeight: 600,
                        cursor: "pointer",
                        width: "100%",
                      }}
                    >
                      <GoogleIcon />
                      <span>Try again with Google</span>
                    </button>
                  </div>
                )}

                <Link
                  href="/pulse"
                  style={{
                    display: "inline-block",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#0047AB",
                    textDecoration: "none",
                  }}
                >
                  Go to Pulse sign in
                </Link>
              </>
            )}
          </div>
        </main>
      </div>
    </>
  );
}

export async function getServerSideProps(context) {
  context.res.setHeader("X-Robots-Tag", "noindex, nofollow");
  context.res.setHeader("Cache-Control", "private, no-store");

  const token = typeof context.query?.token === "string" ? context.query.token.trim() : "";
  const inviteError = String(
    (typeof context.query?.invite_error === "string" ? context.query.invite_error : "") ||
    (typeof context.query?.auth_error === "string" ? context.query.auth_error : "")
  ).trim();
  const expectedEmail = typeof context.query?.expected === "string" ? context.query.expected.trim() : "";

  if (!token) {
    return {
      props: {
        token: "",
        invite: null,
        reason: "invalid",
        inviteError,
        expectedEmail,
        canSimulateSandboxAccept: false,
      },
    };
  }

  const [{ getInvitePreviewByRawToken }, { getSsrLiveSessionUser }] = await Promise.all([
    import("../../services/workspaceMembershipService"),
    import("../../services/ssrSession"),
  ]);
  const [preview, sessionUser] = await Promise.all([
    getInvitePreviewByRawToken(token),
    getSsrLiveSessionUser(context.req, context.res).catch(() => null),
  ]);
  const canSimulateSandboxAccept = Boolean(
    preview?.found &&
    preview?.isSandboxTest &&
    sessionUser &&
    !sessionUser.isReadOnly &&
    (sessionUser.isAdmin || String(sessionUser.email || "").toLowerCase().endsWith("@sandbox.pulsedashboard.local"))
  );

  const safeInvite = preview?.found
    ? {
        found: true,
        workspaceName: preview.workspaceName || "",
        scope: preview.scope || "connect_accounting",
        isSandboxTest: Boolean(preview.isSandboxTest),
        maskedInvitedEmail: preview.maskedInvitedEmail || "",
        maskedInvitedByEmail: preview.maskedInvitedByEmail || "",
      }
    : null;

  const safeExpectedEmail =
    preview?.found && preview?.maskedInvitedEmail
      ? preview.maskedInvitedEmail
      : expectedEmail && expectedEmail.includes("***")
        ? expectedEmail
        : "";

  return {
    props: {
      token,
      invite: safeInvite,
      reason: preview?.found ? "" : preview?.reason || "invalid",
      inviteError,
      expectedEmail: safeExpectedEmail,
      canSimulateSandboxAccept,
    },
  };
}
