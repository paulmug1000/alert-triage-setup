import React, { useState, useEffect, useMemo } from "react";
import { useRouter } from "next/router";
import Spinner from "./Spinner";
import { sanitizeAuthReturnTo } from "../utils/portalUrlState";
import { validatePasswordStrength } from "../utils/passwordPolicy";
import {
  isNativeCapacitorApp,
  startNativeSystemOAuth,
  dispatchNativeAuthReset,
} from "../utils/capacitorBridge";

function buildOauthStartUrl(basePath) {
  if (typeof window === "undefined") return basePath;
  const params = new URLSearchParams(window.location.search);
  const explicitNext = params.get("next") || "";
  if (explicitNext) {
    const safeExplicit = sanitizeAuthReturnTo(explicitNext, { allowPma: true });
    if (safeExplicit) return `${basePath}?next=${encodeURIComponent(safeExplicit)}`;
  }
  const lowerPath = window.location.pathname.toLowerCase();
  const hasPortalDeepLink = Boolean(
    params.get("client") || params.get("view") || params.get("fy") || params.get("m")
  );
  if (lowerPath.startsWith("/pma") || hasPortalDeepLink) {
    const safeNext = sanitizeAuthReturnTo(
      `${window.location.pathname}${window.location.search}`,
      { allowPma: true }
    );
    if (safeNext) return `${basePath}?next=${encodeURIComponent(safeNext)}`;
  }
  return basePath;
}

function formatOauthErrorMessage(err, errEmail, provider) {
  if (!err) return "";
  if (err === "unauthorized") {
    const accountLabel = provider ? `${provider} account` : "account";
    const emailSuffix = errEmail ? ` (${errEmail})` : "";
    return `Access denied: The ${accountLabel}${emailSuffix} is not authorised to access Pulse. Please contact support@pulsedashboard.co.uk with any queries.`;
  }
  if (err === "access_denied" || err === "consent_required") {
    return "Sign-in was cancelled or consent was not granted. Please try again.";
  }
  return `Sign in failed: ${String(err).replace(/_/g, " ")}`;
}

function copyTextSafe(text) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false
    );
  }
  return Promise.resolve(false);
}

function downloadRecoveryCodesFile(codes, email) {
  if (typeof document === "undefined" || !Array.isArray(codes) || codes.length === 0) return;
  const content = [
    "Pulse two-factor recovery codes",
    email ? `Account: ${email}` : "",
    "",
    "Keep these codes somewhere safe. Each code can only be used once.",
    "",
    ...codes,
  ]
    .filter((line, idx) => idx !== 1 || Boolean(line))
    .join("\n");
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "pulse-recovery-codes.txt";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const inputStyle = {
  width: "100%",
  padding: "0.48rem 0.72rem",
  border: "1px solid rgba(255, 255, 255, 0.34)",
  borderRadius: "7px",
  fontSize: "13px",
  boxSizing: "border-box",
  background: "#072f73",
  color: "#ffffff",
  fontWeight: 500,
  outline: "none",
  transition: "border-color 0.15s ease, background 0.15s ease",
};

const labelStyle = {
  display: "block",
  color: "rgba(255, 255, 255, 0.88)",
  fontWeight: 500,
  marginBottom: "3px",
  fontSize: "12px",
};

const primaryButtonStyle = (loading = false) => ({
  width: "100%",
  background: "#ffffff",
  color: "#0047AB",
  border: "none",
  padding: "0.68rem 1rem",
  borderRadius: "7px",
  fontSize: "13.5px",
  fontWeight: 700,
  cursor: loading ? "wait" : "pointer",
  boxShadow: "0 3px 10px rgba(0, 0, 0, 0.14)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "8px",
  boxSizing: "border-box",
});

const secondaryButtonStyle = {
  width: "100%",
  background: "transparent",
  color: "#ffffff",
  border: "1.5px solid rgba(255, 255, 255, 0.75)",
  padding: "0.6rem 0.9rem",
  borderRadius: "7px",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
  boxSizing: "border-box",
};

const linkButtonStyle = {
  background: "none",
  border: "none",
  color: "rgba(255, 255, 255, 0.9)",
  fontSize: "12px",
  fontWeight: 500,
  cursor: "pointer",
  textDecoration: "underline",
  textUnderlineOffset: "3px",
  padding: "2px 4px",
  lineHeight: 1.4,
};

export default function AuthGateView({ auth = null }) {
  const router = useRouter();
  const [oauthError, setOauthError] = useState("");
  const [redirectingProvider, setRedirectingProvider] = useState(null);
  const [isNativeApp, setIsNativeApp] = useState(false);

  const [showPassword, setShowPassword] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [rememberDevice, setRememberDevice] = useState(false);
  const [savedCodesConfirmed, setSavedCodesConfirmed] = useState(false);
  const [copiedState, setCopiedState] = useState("");

  useEffect(() => {
    setIsNativeApp(isNativeCapacitorApp());
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onNativeAuthReset = () => setRedirectingProvider(null);
    window.addEventListener("pulse:native-auth-reset", onNativeAuthReset);
    return () => window.removeEventListener("pulse:native-auth-reset", onNativeAuthReset);
  }, []);

  const step = auth?.authStep || "login";
  const email = auth?.emailInput || "";
  const password = auth?.passwordInput || "";
  const mfaCode = auth?.mfaCodeInput || "";
  const loading = Boolean(auth?.authLoading);
  const status = auth?.statusMessage || "";
  const cooldown = Number(auth?.cooldown || 0);
  const resetMeta = auth?.resetMeta || null;
  const mfaSetupData = auth?.mfaSetupData || null;
  const recoveryCodes = useMemo(
    () => (Array.isArray(auth?.recoveryCodes) ? auth.recoveryCodes : []),
    [auth?.recoveryCodes]
  );

  const clearErrors = () => {
    if (auth?.authError) auth.setAuthError("");
    if (oauthError) setOauthError("");
  };

  const launchOauthProvider = (providerLabel, basePath) => {
    setRedirectingProvider(providerLabel);
    const startUrl = buildOauthStartUrl(basePath);
    if (isNativeCapacitorApp()) {
      startNativeSystemOAuth(startUrl, {
        onBrowserClosed: () => setRedirectingProvider(null),
      }).catch(() => {
        dispatchNativeAuthReset();
        setRedirectingProvider(null);
      });
      return;
    }
    window.location.href = startUrl;
  };

  const queryOauthError = (() => {
    const qErr = router?.query?.auth_error;
    const qEmail = router?.query?.email;
    const qProvider = router?.query?.provider;
    if (qErr) {
      return formatOauthErrorMessage(
        String(qErr),
        qEmail ? String(qEmail) : "",
        qProvider ? String(qProvider) : ""
      );
    }
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const wErr = params.get("auth_error");
      if (wErr) {
        return formatOauthErrorMessage(
          wErr,
          params.get("email") || "",
          params.get("provider") || ""
        );
      }
    }
    return "";
  })();

  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const err = params.get("auth_error");
      const errEmail = params.get("email");
      const provider = params.get("provider");
      if (err) {
        setOauthError(formatOauthErrorMessage(err, errEmail, provider));
      }
    }
  }, []);

  const activeError = queryOauthError || oauthError || auth?.authError || "";

  const passwordPolicy = useMemo(
    () =>
      validatePasswordStrength(newPassword, {
        email: resetMeta?.email || email,
        name: resetMeta?.name || "",
      }),
    [newPassword, email, resetMeta?.email, resetMeta?.name]
  );

  useEffect(() => {
    setUseRecoveryCode(false);
    setRememberDevice(false);
    setShowPassword(false);
    setNewPassword("");
    setConfirmPassword("");
    setSavedCodesConfirmed(false);
  }, [step]);

  const handleCopyKey = async (text, tag) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedState(tag);
      setTimeout(() => setCopiedState(""), 2000);
    }
  };

  const handleResetSubmit = async (e) => {
    e.preventDefault();
    clearErrors();
    if (!passwordPolicy.valid) {
      auth?.setAuthError(passwordPolicy.error || "Please choose a stronger password.");
      return;
    }
    if (newPassword !== confirmPassword) {
      auth?.setAuthError("Passwords do not match.");
      return;
    }
    const ok = await auth?.submitNewPasswordFromReset(newPassword);
    if (ok) {
      setNewPassword("");
      setConfirmPassword("");
    }
  };

  const showSsoHeader = step === "login" || step === "request_reset";

  return (
    <div
      style={{
        minHeight: "100vh",
        width: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#ffffff",
        fontFamily: "var(--font-pulse-sans)",
        padding:
          "max(20px, calc(env(safe-area-inset-top, 0px) + 12px)) max(20px, calc(env(safe-area-inset-right, 0px) + 12px)) max(20px, calc(env(safe-area-inset-bottom, 0px) + 12px)) max(20px, calc(env(safe-area-inset-left, 0px) + 12px))",
        boxSizing: "border-box",
      }}
    >
      <div
        className="login-box"
        style={{
          background: "#0047AB",
          borderRadius: "12px",
          maxWidth: "450px",
          width: "100%",
          padding: "2.75rem 2.25rem",
          boxShadow: "0 10px 40px rgba(0, 0, 0, 0.2)",
          color: "#ffffff",
          boxSizing: "border-box",
        }}
      >
        {/* Logo & Header */}
        <div style={{ textAlign: "center", marginBottom: "1.75rem" }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/pulselogo-transparent.png"
            alt="Pulse"
            width={1024}
            height={410}
            loading="eager"
            decoding="sync"
            style={{
              display: "block",
              margin: "0 auto 1.25rem auto",
              maxHeight: "72px",
              maxWidth: "230px",
              width: "auto",
              height: "auto",
            }}
            onError={(e) => {
              e.currentTarget.style.display = "none";
              const fb = document.getElementById("pulse-logo-fallback");
              if (fb) fb.style.display = "inline-block";
            }}
          />
          <div
            id="pulse-logo-fallback"
            style={{
              display: "none",
              fontSize: "30px",
              fontWeight: "800",
              color: "#ffffff",
              letterSpacing: "1px",
              marginBottom: "0.75rem",
            }}
          >
            PULSE
          </div>

          <h1
            style={{
              fontSize: "1.6rem",
              fontWeight: 600,
              margin: "0 0 0.4rem 0",
              color: "#ffffff",
              letterSpacing: "-0.3px",
            }}
          >
            {step === "mfa_challenge"
              ? "Two-factor verification"
              : step === "mfa_setup"
                ? "Set up authenticator app"
                : step === "recovery_codes"
                  ? "Save your recovery codes"
                  : step === "complete_reset"
                    ? "Set your password"
                    : step === "request_reset"
                      ? "Set or reset password"
                      : "Welcome to Pulse"}
          </h1>
          <p style={{ fontSize: "0.9rem", color: "#ffffff", margin: 0, opacity: 0.9 }}>
            {step === "mfa_challenge"
              ? useRecoveryCode
                ? "Enter one of your single-use recovery codes"
                : "Enter the 6-digit code from your authenticator app"
              : step === "mfa_setup"
                ? "Connect an authenticator app to protect your account"
                : step === "recovery_codes"
                  ? "Keep these backup codes somewhere safe in case you lose your phone"
                  : step === "complete_reset"
                    ? resetMeta?.maskedEmail
                      ? `Choose a password for ${resetMeta.maskedEmail}`
                      : "Create a new password for your Pulse account"
                    : step === "request_reset"
                      ? "We'll email you a secure single-use link"
                      : "Sign in to get started"}
          </p>
        </div>

        {/* SSO Buttons (Microsoft & Google) — untouched for SSO users */}
        {showSsoHeader && (
          <>
            <div style={{ display: "flex", flexDirection: "column", gap: "11px" }}>
              <button
                type="button"
                className="no-click-spinner"
                onClick={() => launchOauthProvider("Microsoft", "/api/auth/oauth/microsoft")}
                disabled={redirectingProvider !== null}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "12px",
                  width: "100%",
                  padding: "0.92rem 1rem",
                  background: "#ffffff",
                  color: "#1f2937",
                  borderRadius: "8px",
                  border: "1px solid rgba(255, 255, 255, 0.9)",
                  fontWeight: 600,
                  fontSize: "15px",
                  boxShadow: "0 4px 14px rgba(0, 0, 0, 0.18)",
                  cursor: redirectingProvider ? "wait" : "pointer",
                  boxSizing: "border-box",
                }}
              >
                {redirectingProvider === "Microsoft" ? (
                  <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                    <Spinner size={16} color="#1f2937" />
                    <span>Connecting to Microsoft...</span>
                  </div>
                ) : (
                  <>
                    <svg width="20" height="20" viewBox="0 0 21 21" aria-hidden="true">
                      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
                      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
                      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
                      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
                    </svg>
                    <span>Sign in with Microsoft</span>
                  </>
                )}
              </button>

              <button
                type="button"
                className="no-click-spinner"
                onClick={() => launchOauthProvider("Google", "/api/auth/oauth/google")}
                disabled={redirectingProvider !== null}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "12px",
                  width: "100%",
                  padding: "0.92rem 1rem",
                  background: "#ffffff",
                  color: "#1f2937",
                  borderRadius: "8px",
                  border: "1px solid rgba(255, 255, 255, 0.9)",
                  fontWeight: 600,
                  fontSize: "15px",
                  boxShadow: "0 4px 14px rgba(0, 0, 0, 0.18)",
                  cursor: redirectingProvider ? "wait" : "pointer",
                  boxSizing: "border-box",
                }}
              >
                {redirectingProvider === "Google" ? (
                  <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                    <Spinner size={16} color="#1f2937" />
                    <span>Connecting to Google...</span>
                  </div>
                ) : (
                  <>
                    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                      <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.65v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.14z" />
                      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.36 24 12 24z" />
                      <path fill="#FBBC05" d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 9.98 0 12s.45 3.82 1.25 5.42l4.03-3.15z" />
                      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.36 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.98 6.72-4.98z" />
                    </svg>
                    <span>Sign in with Google</span>
                  </>
                )}
              </button>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                margin: "1.05rem 0 0.85rem 0",
                gap: "12px",
              }}
            >
              <div style={{ flex: 1, height: "1px", background: "rgba(255, 255, 255, 0.25)" }} />
              <span
                style={{
                  color: "rgba(255, 255, 255, 0.78)",
                  fontSize: "12px",
                  fontWeight: 500,
                }}
              >
                or
              </span>
              <div style={{ flex: 1, height: "1px", background: "rgba(255, 255, 255, 0.25)" }} />
            </div>
          </>
        )}

        {/* STEP: login */}
        {step === "login" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              clearErrors();
              auth?.loginWithPassword(email, password);
            }}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "0.58rem",
              maxWidth: "332px",
              width: "100%",
              margin: "0 auto",
            }}
          >
            <div>
              <label htmlFor="pulse-login-email" style={labelStyle}>
                Email address
              </label>
              <input
                id="pulse-login-email"
                type="email"
                autoComplete="username"
                placeholder="you@example.com"
                className="pulse-dark-auth-input"
                value={email}
                onChange={(e) => {
                  auth?.setEmailInput(e.target.value);
                  clearErrors();
                }}
                style={inputStyle}
              />
            </div>

            <div>
              <label htmlFor="pulse-login-password" style={labelStyle}>
                Password
              </label>
              <div style={{ position: "relative" }}>
                <input
                  id="pulse-login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  className="pulse-dark-auth-input"
                  value={password}
                  onChange={(e) => {
                    auth?.setPasswordInput(e.target.value);
                    clearErrors();
                  }}
                  style={{ ...inputStyle, paddingRight: "3.6rem" }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  style={{
                    position: "absolute",
                    right: "8px",
                    top: "50%",
                    transform: "translateY(-50%)",
                    background: "none",
                    border: "none",
                    color: "rgba(219, 234, 254, 0.9)",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                    padding: "2px 4px",
                  }}
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="no-click-spinner"
              style={{
                ...primaryButtonStyle(loading),
                padding: "0.56rem 0.9rem",
                fontSize: "13.5px",
                marginTop: "0.2rem",
              }}
            >
              {loading ? (
                <>
                  <Spinner size={15} color="#0047AB" />
                  <span>Signing in...</span>
                </>
              ) : (
                "Sign in"
              )}
            </button>

            <div style={{ textAlign: "center", marginTop: "0.15rem" }}>
              <button
                type="button"
                onClick={() => {
                  clearErrors();
                  auth?.setStatusMessage("");
                  auth?.setAuthStep("request_reset");
                }}
                style={linkButtonStyle}
              >
                First time with password, or forgot password? Set password
              </button>
            </div>
          </form>
        )}

        {/* STEP: request_reset */}
        {step === "request_reset" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              clearErrors();
              auth?.requestPasswordResetLink(email);
            }}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "0.65rem",
              maxWidth: "332px",
              width: "100%",
              margin: "0 auto",
            }}
          >
            <p style={{ margin: 0, fontSize: "12.5px", lineHeight: 1.45, opacity: 0.9, textAlign: "center" }}>
              Enter your email address and we&apos;ll send you a secure link to set or reset your password.
            </p>
            <div>
              <label htmlFor="pulse-reset-email" style={labelStyle}>
                Email address
              </label>
              <input
                id="pulse-reset-email"
                type="email"
                autoComplete="username"
                placeholder="you@example.com"
                className="pulse-dark-auth-input"
                value={email}
                onChange={(e) => {
                  auth?.setEmailInput(e.target.value);
                  clearErrors();
                }}
                autoFocus
                style={inputStyle}
              />
            </div>

            <button
              type="submit"
              disabled={loading || cooldown > 0}
              className="no-click-spinner"
              style={{ ...primaryButtonStyle(loading), padding: "0.56rem 0.9rem", fontSize: "13.5px" }}
            >
              {loading ? (
                <>
                  <Spinner size={16} color="#0047AB" />
                  <span>Sending link...</span>
                </>
              ) : cooldown > 0 ? (
                `Resend link in ${cooldown}s`
              ) : (
                "Send setup link"
              )}
            </button>

            <button
              type="button"
              onClick={() => auth?.backToLogin()}
              style={secondaryButtonStyle}
            >
              Back to sign in
            </button>
          </form>
        )}

        {/* STEP: complete_reset */}
        {step === "complete_reset" && (
          <div>
            {resetMeta?.loading ? (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "10px", padding: "1.25rem 0" }}>
                <Spinner size={18} color="#ffffff" />
                <span style={{ fontSize: "0.9rem" }}>Checking your link...</span>
              </div>
            ) : resetMeta && !resetMeta.valid ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
                <p style={{ margin: 0, fontSize: "0.9rem", lineHeight: 1.5, textAlign: "center" }}>
                  {resetMeta.error || "This password setup link is invalid or has expired."}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    auth?.backToLogin();
                    auth?.setAuthStep("request_reset");
                  }}
                  style={primaryButtonStyle(false)}
                >
                  Request a new link
                </button>
                <button
                  type="button"
                  onClick={() => auth?.backToLogin()}
                  style={secondaryButtonStyle}
                >
                  Back to sign in
                </button>
              </div>
            ) : (
              <form
                onSubmit={handleResetSubmit}
                style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}
              >
                <div>
                  <label htmlFor="pulse-new-password" style={labelStyle}>
                    New password
                  </label>
                  <input
                    id="pulse-new-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    placeholder="At least 12 characters"
                    className="pulse-dark-auth-input"
                    value={newPassword}
                    onChange={(e) => {
                      setNewPassword(e.target.value);
                      clearErrors();
                    }}
                    style={inputStyle}
                  />
                </div>

                <div>
                  <label htmlFor="pulse-confirm-password" style={labelStyle}>
                    Confirm password
                  </label>
                  <input
                    id="pulse-confirm-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    placeholder="Re-enter your password"
                    className="pulse-dark-auth-input"
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      clearErrors();
                    }}
                    style={inputStyle}
                  />
                </div>

                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={showPassword}
                    onChange={(e) => setShowPassword(e.target.checked)}
                  />
                  <span>Show password</span>
                </label>

                <div
                  style={{
                    background: "rgba(255, 255, 255, 0.12)",
                    borderRadius: "8px",
                    padding: "0.65rem 0.8rem",
                    fontSize: "12px",
                    lineHeight: 1.55,
                    display: "flex",
                    flexDirection: "column",
                    gap: "3px",
                  }}
                >
                  <div style={{ fontWeight: 600, marginBottom: "2px" }}>Password guidelines</div>
                  <div style={{ opacity: passwordPolicy.checks.minLength ? 1 : 0.78 }}>
                    {passwordPolicy.checks.minLength ? "Met:" : "Needed:"} At least 12 characters (spaces allowed)
                  </div>
                  <div style={{ opacity: passwordPolicy.checks.notCommon ? 1 : 0.78 }}>
                    {passwordPolicy.checks.notCommon ? "Met:" : "Needed:"} Not a common or repeated pattern
                  </div>
                  <div style={{ opacity: passwordPolicy.checks.notContextual ? 1 : 0.78 }}>
                    {passwordPolicy.checks.notContextual ? "Met:" : "Needed:"} Avoid your name, email, or Pulse
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="no-click-spinner"
                  style={primaryButtonStyle(loading)}
                >
                  {loading ? (
                    <>
                      <Spinner size={16} color="#0047AB" />
                      <span>Saving password...</span>
                    </>
                  ) : (
                    "Save password & continue"
                  )}
                </button>
              </form>
            )}
          </div>
        )}

        {/* STEP: mfa_setup */}
        {step === "mfa_setup" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              clearErrors();
              auth?.confirmMfaSetup(mfaCode);
            }}
            style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}
          >
            <p style={{ margin: 0, fontSize: "0.85rem", lineHeight: 1.45, textAlign: "center", opacity: 0.94 }}>
              Scan this QR code in Google Authenticator, Microsoft Authenticator, Apple Passwords, or 1Password, then enter the 6-digit code.
            </p>

            {mfaSetupData?.qrSvg ? (
              <div
                style={{
                  background: "#ffffff",
                  borderRadius: "10px",
                  padding: "12px",
                  margin: "0 auto",
                  display: "inline-flex",
                  justifyContent: "center",
                }}
                // SVG is generated purely server-side by deterministic utils/qrCodeSvg.js
                dangerouslySetInnerHTML={{ __html: mfaSetupData.qrSvg }}
              />
            ) : (
              <div style={{ display: "flex", justifyContent: "center", padding: "1.25rem 0" }}>
                <Spinner size={22} color="#ffffff" />
              </div>
            )}

            {mfaSetupData?.manualKey && (
              <div
                style={{
                  background: "rgba(255, 255, 255, 0.14)",
                  borderRadius: "8px",
                  padding: "0.65rem 0.75rem",
                  textAlign: "center",
                }}
              >
                <div style={{ fontSize: "11.5px", opacity: 0.85, marginBottom: "4px" }}>
                  On your phone? Copy the setup key instead:
                </div>
                <div
                  style={{
                    fontFamily: "monospace",
                    fontSize: "12.5px",
                    fontWeight: 700,
                    letterSpacing: "0.5px",
                    wordBreak: "break-all",
                    marginBottom: "6px",
                  }}
                >
                  {mfaSetupData.manualKey}
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyKey(mfaSetupData.manualKey.replace(/\s+/g, ""), "key")}
                  style={{
                    background: "rgba(255, 255, 255, 0.22)",
                    color: "#ffffff",
                    border: "1px solid rgba(255, 255, 255, 0.45)",
                    borderRadius: "6px",
                    padding: "4px 10px",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {copiedState === "key" ? "Copied" : "Copy setup key"}
                </button>
              </div>
            )}

            <div>
              <label htmlFor="pulse-mfa-setup-code" style={labelStyle}>
                6-digit authenticator code
              </label>
              <input
                id="pulse-mfa-setup-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="000000"
                className="pulse-dark-auth-input"
                value={mfaCode}
                onChange={(e) => {
                  auth?.setMfaCodeInput(e.target.value.replace(/[^0-9]/g, ""));
                  clearErrors();
                }}
                style={{
                  ...inputStyle,
                  textAlign: "center",
                  fontFamily: "monospace",
                  fontSize: "13.5px",
                  letterSpacing: "0.3rem",
                  fontWeight: 700,
                  color: "#ffffff",
                }}
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="no-click-spinner"
              style={primaryButtonStyle(loading)}
            >
              {loading ? (
                <>
                  <Spinner size={16} color="#0047AB" />
                  <span>Verifying...</span>
                </>
              ) : (
                "Verify & enable 2FA"
              )}
            </button>

            <div style={{ textAlign: "center" }}>
              <button
                type="button"
                onClick={() => {
                  clearErrors();
                  auth?.backToLogin();
                }}
                style={linkButtonStyle}
              >
                Back to sign in
              </button>
            </div>
          </form>
        )}

        {/* STEP: recovery_codes */}
        {step === "recovery_codes" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.9rem" }}>
            <div
              style={{
                background: "#ffffff",
                color: "#0f172a",
                borderRadius: "8px",
                padding: "0.9rem",
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: "8px",
                fontFamily: "monospace",
                fontSize: "13px",
                fontWeight: 700,
                textAlign: "center",
              }}
            >
              {recoveryCodes.map((codeVal) => (
                <div
                  key={codeVal}
                  style={{
                    background: "#f1f5f9",
                    borderRadius: "6px",
                    padding: "6px 8px",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  {codeVal}
                </div>
              ))}
            </div>

            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                onClick={() => handleCopyKey(recoveryCodes.join("\n"), "codes")}
                style={{ ...secondaryButtonStyle, flex: 1 }}
              >
                {copiedState === "codes" ? "Copied" : "Copy codes"}
              </button>
              <button
                type="button"
                onClick={() => downloadRecoveryCodesFile(recoveryCodes, email)}
                style={{ ...secondaryButtonStyle, flex: 1 }}
              >
                Download .txt
              </button>
            </div>

            <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "12.5px", lineHeight: 1.4, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={savedCodesConfirmed}
                onChange={(e) => setSavedCodesConfirmed(e.target.checked)}
                style={{ marginTop: "2px" }}
              />
              <span>I have saved my recovery codes somewhere safe</span>
            </label>

            <button
              type="button"
              disabled={!savedCodesConfirmed}
              onClick={() => auth?.completeRecoveryCodesStep()}
              style={{
                ...primaryButtonStyle(false),
                opacity: savedCodesConfirmed ? 1 : 0.6,
                cursor: savedCodesConfirmed ? "pointer" : "not-allowed",
              }}
            >
              Continue to Pulse
            </button>
          </div>
        )}

        {/* STEP: mfa_challenge */}
        {step === "mfa_challenge" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              clearErrors();
              auth?.verifyMfaCode({
                code: mfaCode,
                useRecoveryCode,
                rememberDevice,
              });
            }}
            style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}
          >
            <div>
              <label htmlFor="pulse-mfa-code" style={labelStyle}>
                {useRecoveryCode ? "Recovery code" : "6-digit authenticator code"}
              </label>
              <input
                id="pulse-mfa-code"
                type="text"
                inputMode={useRecoveryCode ? "text" : "numeric"}
                autoComplete={useRecoveryCode ? "off" : "one-time-code"}
                maxLength={useRecoveryCode ? 12 : 6}
                placeholder={useRecoveryCode ? "XXXX-XXXX" : "000000"}
                className="pulse-dark-auth-input"
                value={mfaCode}
                onChange={(e) => {
                  const val = useRecoveryCode
                    ? e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "")
                    : e.target.value.replace(/[^0-9]/g, "");
                  auth?.setMfaCodeInput(val);
                  clearErrors();
                }}
                autoFocus
                style={{
                  ...inputStyle,
                  textAlign: "center",
                  fontFamily: "monospace",
                  fontSize: "13.5px",
                  letterSpacing: useRecoveryCode ? "0.14rem" : "0.3rem",
                  fontWeight: 700,
                  color: "#ffffff",
                }}
              />
            </div>

            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={rememberDevice}
                onChange={(e) => setRememberDevice(e.target.checked)}
              />
              <span>Remember this browser for 30 days</span>
            </label>

            <button
              type="submit"
              disabled={loading}
              className="no-click-spinner"
              style={primaryButtonStyle(loading)}
            >
              {loading ? (
                <>
                  <Spinner size={16} color="#0047AB" />
                  <span>Verifying...</span>
                </>
              ) : (
                "Verify & sign in"
              )}
            </button>

            <div style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "center" }}>
              <button
                type="button"
                onClick={() => {
                  clearErrors();
                  auth?.setMfaCodeInput("");
                  setUseRecoveryCode((prev) => !prev);
                }}
                style={linkButtonStyle}
              >
                {useRecoveryCode ? "Use an authenticator code instead" : "Use a recovery code instead"}
              </button>
              <button
                type="button"
                onClick={() => auth?.backToLogin()}
                style={secondaryButtonStyle}
              >
                Back to sign in
              </button>
            </div>
          </form>
        )}

        {/* Error Alert Box */}
        {activeError && (
          <div
            className="login-error"
            style={{
              background: "#fee2e2",
              color: "#991b1b",
              border: "1px solid #f87171",
              borderRadius: "8px",
              padding: "0.75rem 1rem",
              marginTop: "1.15rem",
              fontSize: "0.85rem",
              textAlign: "center",
              lineHeight: 1.4,
            }}
          >
            {activeError}
          </div>
        )}

        {/* Status Message Box */}
        {status && !activeError && (
          <div
            style={{
              background: "rgba(255, 255, 255, 0.2)",
              color: "#ffffff",
              border: "1px solid rgba(255, 255, 255, 0.35)",
              borderRadius: "8px",
              padding: "0.75rem 1rem",
              marginTop: "1.15rem",
              fontSize: "0.85rem",
              textAlign: "center",
              lineHeight: 1.4,
            }}
          >
            {status}
          </div>
        )}

        {isNativeApp && (
          <div
            style={{
              marginTop: "1.5rem",
              paddingTop: "1rem",
              borderTop: "1px solid rgba(255, 255, 255, 0.2)",
              textAlign: "center",
              fontSize: "12px",
              color: "rgba(255, 255, 255, 0.85)",
              lineHeight: 1.45,
            }}
          >
            Sign in with your existing Pulse account. Access is managed by your account administrator.
          </div>
        )}
      </div>

      <style jsx>{`
        .pulse-dark-auth-input::placeholder {
          color: rgba(219, 234, 254, 0.58);
        }
        .pulse-dark-auth-input:focus {
          border-color: rgba(255, 255, 255, 0.85) !important;
          background: #062863 !important;
        }
        .pulse-dark-auth-input:-webkit-autofill,
        .pulse-dark-auth-input:-webkit-autofill:hover,
        .pulse-dark-auth-input:-webkit-autofill:focus {
          -webkit-box-shadow: 0 0 0 1000px #072f73 inset !important;
          -webkit-text-fill-color: #ffffff !important;
          caret-color: #ffffff;
        }
        @media (max-width: 500px) {
          .login-box {
            padding: 2rem 1.25rem !important;
          }
        }
      `}</style>
    </div>
  );
}
