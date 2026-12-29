import React, { useEffect, useRef, useState, useMemo } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { validatePasswordStrength } from "../utils/passwordPolicy";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { toast } from "../utils/toastManager";

function copyTextSafe(text) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false
    );
  }
  return Promise.resolve(false);
}

function downloadCodes(codes, email) {
  if (typeof document === "undefined" || !Array.isArray(codes) || codes.length === 0) return;
  const content = [
    "Pulse two-factor recovery codes",
    email ? `Account: ${email}` : "",
    "",
    "Each code can only be used once.",
    "",
    ...codes,
  ]
    .filter((l, i) => i !== 1 || Boolean(l))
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

const fieldStyle = {
  width: "100%",
  minWidth: 0,
  maxWidth: "100%",
  boxSizing: "border-box",
  padding: "8px 10px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "13px",
  color: "#0f172a",
  background: "#ffffff",
};

const labelStyle = {
  display: "block",
  fontSize: "12px",
  fontWeight: 600,
  color: "#334155",
  marginBottom: "4px",
};

const primaryBtn = (disabled = false) => ({
  padding: "8px 14px",
  borderRadius: "6px",
  border: "none",
  background: "#0047AB",
  color: "#ffffff",
  fontSize: "12.5px",
  fontWeight: 600,
  cursor: disabled ? "not-allowed" : "pointer",
  opacity: disabled ? 0.65 : 1,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "6px",
});

const secondaryBtn = {
  padding: "8px 12px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#334155",
  fontSize: "12.5px",
  fontWeight: 600,
  cursor: "pointer",
};

export default function AccountSecurityModal({ isOpen, onClose, user }) {
  const bodyRef = useRef(null);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));

  const handleSafeClose = () => {
    if (view === "recovery_codes" && recoveryCodes.length > 0 && typeof window !== "undefined") {
      if (!window.confirm("Close without saving your recovery codes? They will not be shown again.")) {
        return;
      }
    }
    onClose();
  };

  useModalEscape(Boolean(isOpen), handleSafeClose, { priority: MODAL_ESCAPE_PRIORITY.MODAL });

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(null);
  // view: "overview" | "change_password" | "mfa_setup_auth" | "mfa_setup_qr" | "recovery_codes" | "regen_codes"
  const [view, setView] = useState("overview");

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [setupData, setSetupData] = useState(null);
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [copiedTag, setCopiedTag] = useState("");

  const passwordPolicy = useMemo(
    () =>
      validatePasswordStrength(newPassword, {
        email: user?.email || "",
        name: user?.name || "",
        assignedClients: Array.isArray(user?.assignedClients) ? user.assignedClients : [],
      }),
    [newPassword, user?.email, user?.name, user?.assignedClients]
  );

  const loadStatus = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/account-security");
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setStatus(data);
      } else {
        setError(data.error || "Could not load security settings.");
      }
    } catch {
      setError("Network error loading security settings.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setView("overview");
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setTotpCode("");
    setSetupData(null);
    setRecoveryCodes([]);
    setError("");
    loadStatus();
  }, [isOpen]);

  if (!isOpen || typeof document === "undefined") return null;

  const resetInputs = () => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setTotpCode("");
    setError("");
  };

  const handleCopy = async (text, tag) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedTag(tag);
      setTimeout(() => setCopiedTag(""), 2000);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setError("");
    if (!passwordPolicy.valid) {
      setError(passwordPolicy.error);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/account-security", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "change_password",
          currentPassword,
          newPassword,
          totpCode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.message || data.error || "Could not update password.");
        return;
      }
      toast.success(data.message || "Password updated.");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("pulse:credentials-rotated", { detail: { reason: "password_change" } }));
      }
      await loadStatus();
      if (data.needsMfaSetup) {
        setNewPassword("");
        setConfirmPassword("");
        setTotpCode("");
        setCurrentPassword(newPassword);
        const mfaRes = await fetch("/api/auth/account-security", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "start_mfa_setup",
            currentPassword: newPassword,
            totpCode: "",
          }),
        });
        const mfaData = await mfaRes.json().catch(() => ({}));
        if (mfaRes.ok && mfaData.success) {
          setSetupData(mfaData);
          setView("mfa_setup_qr");
          return;
        }
        setError(mfaData.message || mfaData.error || "Password updated, but could not start authenticator setup.");
        return;
      }
      resetInputs();
      setView("overview");
    } catch {
      setError("Network error updating password.");
    } finally {
      setBusy(false);
    }
  };

  const handleStartMfaSetup = async (e) => {
    if (e) e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/account-security", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start_mfa_setup",
          currentPassword,
          totpCode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.message || data.error || "Could not start authenticator setup.");
        return;
      }
      setSetupData(data);
      setTotpCode("");
      setView("mfa_setup_qr");
    } catch {
      setError("Network error starting authenticator setup.");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmMfaSetup = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/account-security", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "confirm_mfa_setup",
          currentPassword,
          code: totpCode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.message || data.error || "Invalid authenticator code.");
        return;
      }
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setSetupData(null);
      resetInputs();
      setView("recovery_codes");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("pulse:credentials-rotated", { detail: { reason: "totp_updated" } }));
      }
      await loadStatus();
      toast.success("Authenticator 2FA updated.");
    } catch {
      setError("Network error confirming authenticator code.");
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerateCodes = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/account-security", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "regenerate_recovery_codes",
          currentPassword,
          totpCode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.message || data.error || "Could not regenerate recovery codes.");
        return;
      }
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      resetInputs();
      setView("recovery_codes");
      await loadStatus();
      toast.success("New recovery codes generated.");
    } catch {
      setError("Network error regenerating recovery codes.");
    } finally {
      setBusy(false);
    }
  };

  const hasPassword = Boolean(status?.hasPassword);
  const totpEnabled = Boolean(status?.totpEnabled);

  return createPortal(
    <div
      onClick={handleSafeClose}
      style={{
        position: "fixed",
        left: 0,
        right: 0,
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 10050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Password and 2FA settings"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: mobileViewport ? "100%" : "480px",
          height: mobileViewport ? "100%" : undefined,
          maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
          background: "#ffffff",
          borderRadius: "12px",
          boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            flexShrink: 0,
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: "15.5px", fontWeight: 700, color: "#0f172a" }}>
              Password &amp; 2FA
            </h2>
            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
              {user?.email || ""}
            </div>
          </div>
          <button
            type="button"
            onClick={handleSafeClose}
            aria-label="Close password and 2FA settings"
            style={{
              width: "30px",
              height: "30px",
              borderRadius: "999px",
              border: "1px solid #e2e8f0",
              background: "#f8fafc",
              color: "#475569",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 0,
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
            padding: "16px 18px 20px",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
          }}
        >
          {loading ? (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", padding: "24px 0", color: "#64748b", fontSize: "13px" }}>
              <Spinner size={16} color="#0047AB" />
              <span>Loading security settings...</span>
            </div>
          ) : (
            <>
              {error && (
                <div
                  style={{
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#991b1b",
                    borderRadius: "8px",
                    padding: "9px 12px",
                    fontSize: "12.5px",
                  }}
                >
                  {error}
                </div>
              )}

              {view === "overview" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                  <div
                    style={{
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      padding: "12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                      fontSize: "12.5px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ color: "#475569", fontWeight: 500 }}>Password sign-in</span>
                      <span
                        style={{
                          fontSize: "11px",
                          fontWeight: 700,
                          padding: "2px 8px",
                          borderRadius: "999px",
                          background: hasPassword ? "#dcfce7" : "#f1f5f9",
                          color: hasPassword ? "#166534" : "#475569",
                        }}
                      >
                        {hasPassword ? "Enabled" : "Not set"}
                      </span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ color: "#475569", fontWeight: 500 }}>Authenticator 2FA</span>
                      <span
                        style={{
                          fontSize: "11px",
                          fontWeight: 700,
                          padding: "2px 8px",
                          borderRadius: "999px",
                          background: totpEnabled ? "#dcfce7" : hasPassword ? "#fef3c7" : "#f1f5f9",
                          color: totpEnabled ? "#166534" : hasPassword ? "#92400e" : "#475569",
                        }}
                      >
                        {totpEnabled ? "Enabled" : hasPassword ? "Setup required" : "Not set"}
                      </span>
                    </div>
                    {totpEnabled && (
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ color: "#475569", fontWeight: 500 }}>Recovery codes remaining</span>
                        <span style={{ color: "#0f172a", fontWeight: 700 }}>
                          {Number(status?.recoveryCodesRemaining || 0)}
                        </span>
                      </div>
                    )}
                  </div>

                  {!hasPassword ? (
                    <>
                      <p style={{ margin: 0, fontSize: "12.5px", color: "#475569", lineHeight: 1.5 }}>
                        If you sign in with Microsoft or Google, setting a Pulse password is optional — your SSO sign-in continues to work without one.
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          resetInputs();
                          setView("change_password");
                        }}
                        style={primaryBtn(false)}
                      >
                        Set up password &amp; 2FA
                      </button>
                    </>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      {!totpEnabled && (
                        <button
                          type="button"
                          onClick={() => {
                            resetInputs();
                            setView("mfa_setup_auth");
                          }}
                          style={primaryBtn(false)}
                        >
                          Set up authenticator 2FA
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          resetInputs();
                          setView("change_password");
                        }}
                        style={totpEnabled ? primaryBtn(false) : secondaryBtn}
                      >
                        Change password
                      </button>
                      {totpEnabled && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              resetInputs();
                              setView("mfa_setup_auth");
                            }}
                            style={secondaryBtn}
                          >
                            Replace authenticator app
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              resetInputs();
                              setView("regen_codes");
                            }}
                            style={secondaryBtn}
                          >
                            Regenerate recovery codes
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {view === "change_password" && (
                <form onSubmit={handleChangePassword} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  {hasPassword && (
                    <div>
                      <label htmlFor="acct-cur-pwd" style={labelStyle}>
                        Current password
                      </label>
                      <input
                        id="acct-cur-pwd"
                        type="password"
                        autoComplete="current-password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        style={fieldStyle}
                        required
                      />
                    </div>
                  )}
                  <div>
                    <label htmlFor="acct-new-pwd" style={labelStyle}>
                      New password
                    </label>
                    <input
                      id="acct-new-pwd"
                      type="password"
                      autoComplete="new-password"
                      placeholder="At least 12 characters"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      style={fieldStyle}
                      required
                    />
                  </div>
                  <div>
                    <label htmlFor="acct-confirm-pwd" style={labelStyle}>
                      Confirm new password
                    </label>
                    <input
                      id="acct-confirm-pwd"
                      type="password"
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      style={fieldStyle}
                      required
                    />
                  </div>
                  {totpEnabled && (
                    <div>
                      <label htmlFor="acct-pwd-totp" style={labelStyle}>
                        6-digit authenticator code
                      </label>
                      <input
                        id="acct-pwd-totp"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        placeholder="000000"
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value.replace(/[^0-9]/g, ""))}
                        style={fieldStyle}
                        required
                      />
                    </div>
                  )}
                  <div style={{ fontSize: "11.5px", color: "#64748b", lineHeight: 1.45 }}>
                    Use at least 12 characters (spaces allowed). Avoid your name, email, or Pulse. Updating your password signs out other active browsers and devices.
                  </div>
                  <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "4px" }}>
                    <button
                      type="button"
                      onClick={() => {
                        resetInputs();
                        setView("overview");
                      }}
                      style={secondaryBtn}
                    >
                      Cancel
                    </button>
                    <button type="submit" disabled={busy} style={primaryBtn(busy)}>
                      {busy && <Spinner size={12} color="#ffffff" />}
                      {hasPassword ? "Save password" : "Save password & continue"}
                    </button>
                  </div>
                </form>
              )}

              {view === "mfa_setup_auth" && (
                <form onSubmit={handleStartMfaSetup} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <p style={{ margin: 0, fontSize: "12.5px", color: "#475569", lineHeight: 1.5 }}>
                    {totpEnabled
                      ? "Confirm your current password and 6-digit code from your current authenticator app to generate a new QR code."
                      : "Confirm your current password to generate your authenticator QR code."}
                  </p>
                  {hasPassword && (
                    <div>
                      <label htmlFor="acct-mfa-cur-pwd" style={labelStyle}>
                        Current password
                      </label>
                      <input
                        id="acct-mfa-cur-pwd"
                        type="password"
                        autoComplete="current-password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        style={fieldStyle}
                        required
                      />
                    </div>
                  )}
                  {totpEnabled && (
                    <div>
                      <label htmlFor="acct-mfa-cur-totp" style={labelStyle}>
                        Current 6-digit authenticator code
                      </label>
                      <input
                        id="acct-mfa-cur-totp"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        placeholder="000000"
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value.replace(/[^0-9]/g, ""))}
                        style={fieldStyle}
                        required
                      />
                    </div>
                  )}
                  <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      onClick={() => {
                        resetInputs();
                        setView("overview");
                      }}
                      style={secondaryBtn}
                    >
                      Cancel
                    </button>
                    <button type="submit" disabled={busy} style={primaryBtn(busy)}>
                      {busy && <Spinner size={12} color="#ffffff" />}
                      Generate QR code
                    </button>
                  </div>
                </form>
              )}

              {view === "mfa_setup_qr" && setupData && (
                <form onSubmit={handleConfirmMfaSetup} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <p style={{ margin: 0, fontSize: "12.5px", color: "#475569", lineHeight: 1.45, textAlign: "center" }}>
                    Scan this QR code with Google Authenticator, Microsoft Authenticator, Apple Passwords, or 1Password, then enter the 6-digit code.
                  </p>
                  <div
                    style={{
                      margin: "0 auto",
                      padding: "10px",
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                    }}
                    dangerouslySetInnerHTML={{ __html: setupData.qrSvg }}
                  />
                  <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 10px", textAlign: "center" }}>
                    <div style={{ fontFamily: "monospace", fontSize: "12px", fontWeight: 700, wordBreak: "break-all", marginBottom: "6px" }}>
                      {setupData.manualKey}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCopy(String(setupData.manualKey || "").replace(/\s+/g, ""), "key")}
                      style={{ ...secondaryBtn, padding: "4px 10px", fontSize: "11.5px" }}
                    >
                      {copiedTag === "key" ? "Copied" : "Copy setup key"}
                    </button>
                  </div>
                  <div>
                    <label htmlFor="acct-mfa-confirm-code" style={labelStyle}>
                      6-digit authenticator code
                    </label>
                    <input
                      id="acct-mfa-confirm-code"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      placeholder="000000"
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value.replace(/[^0-9]/g, ""))}
                      style={{ ...fieldStyle, textAlign: "center", fontFamily: "monospace", letterSpacing: "0.3rem", fontWeight: 700 }}
                      required
                    />
                  </div>
                  <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      onClick={() => {
                        resetInputs();
                        setSetupData(null);
                        setView("overview");
                      }}
                      style={secondaryBtn}
                    >
                      Cancel
                    </button>
                    <button type="submit" disabled={busy} style={primaryBtn(busy)}>
                      {busy && <Spinner size={12} color="#ffffff" />}
                      Verify &amp; enable 2FA
                    </button>
                  </div>
                </form>
              )}

              {view === "regen_codes" && (
                <form onSubmit={handleRegenerateCodes} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <p style={{ margin: 0, fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
                    Generating new recovery codes will immediately invalidate any unused codes from before.
                  </p>
                  <div>
                    <label htmlFor="acct-regen-pwd" style={labelStyle}>
                      Current password
                    </label>
                    <input
                      id="acct-regen-pwd"
                      type="password"
                      autoComplete="current-password"
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      style={fieldStyle}
                      required
                    />
                  </div>
                  <div>
                    <label htmlFor="acct-regen-totp" style={labelStyle}>
                      6-digit authenticator code
                    </label>
                    <input
                      id="acct-regen-totp"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      placeholder="000000"
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value.replace(/[^0-9]/g, ""))}
                      style={fieldStyle}
                      required
                    />
                  </div>
                  <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      onClick={() => {
                        resetInputs();
                        setView("overview");
                      }}
                      style={secondaryBtn}
                    >
                      Cancel
                    </button>
                    <button type="submit" disabled={busy} style={primaryBtn(busy)}>
                      {busy && <Spinner size={12} color="#ffffff" />}
                      Generate new codes
                    </button>
                  </div>
                </form>
              )}

              {view === "recovery_codes" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <p style={{ margin: 0, fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
                    Save these 8 single-use recovery codes somewhere safe. They will not be shown again.
                  </p>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                      gap: "6px",
                      fontFamily: "monospace",
                      fontSize: "12.5px",
                      fontWeight: 700,
                      textAlign: "center",
                    }}
                  >
                    {recoveryCodes.map((c) => (
                      <div
                        key={c}
                        style={{
                          padding: "6px 8px",
                          background: "#f1f5f9",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                        }}
                      >
                        {c}
                      </div>
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      onClick={() => handleCopy(recoveryCodes.join("\n"), "codes")}
                      style={{ ...secondaryBtn, flex: 1 }}
                    >
                      {copiedTag === "codes" ? "Copied" : "Copy codes"}
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadCodes(recoveryCodes, user?.email)}
                      style={{ ...secondaryBtn, flex: 1 }}
                    >
                      Download .txt
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setRecoveryCodes([]);
                      setView("overview");
                    }}
                    style={primaryBtn(false)}
                  >
                    Done
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
