import { useState, useEffect, useCallback, useRef } from "react";
import { cleanupMobileSessionOnLogout } from "../utils/capacitorBridge";
import { sanitizeAuthReturnTo } from "../utils/portalUrlState";

function extractInitialResetToken(propToken = "") {
  if (typeof propToken === "string" && propToken.trim()) {
    return propToken.trim();
  }
  if (typeof window !== "undefined") {
    try {
      const params = new URLSearchParams(window.location.search);
      const val = params.get("reset_token");
      if (val && val.trim()) return val.trim();
    } catch { }
  }
  return "";
}

function stripResetTokenFromUrl() {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("reset_token")) return;
    url.searchParams.delete("reset_token");
    const nextSearch = url.searchParams.toString();
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash || ""}`;
    window.history.replaceState(null, "", nextUrl);
  } catch { }
}

function purgeStaleUserLocalCachesIfSwitched(nextEmailRaw, nextUser = null) {
  if (typeof window === "undefined") return false;
  const nextEmail = String(nextEmailRaw || "").trim().toLowerCase();
  if (!nextEmail) return false;
  let switched = false;
  try {
    const lastAuthEmail = String(localStorage.getItem("pulse_last_auth_email") || "").trim().toLowerCase();
    let storedUserEmail = "";
    try {
      const prevRaw = localStorage.getItem("pma_user");
      storedUserEmail = prevRaw ? String(JSON.parse(prevRaw)?.email || "").trim().toLowerCase() : "";
    } catch { }
    const hasMismatch =
      (lastAuthEmail && lastAuthEmail !== nextEmail) ||
      (storedUserEmail && storedUserEmail !== nextEmail);
    if (hasMismatch) {
      switched = true;
      [localStorage, sessionStorage].forEach((store) => {
        for (let i = store.length - 1; i >= 0; i--) {
          const key = store.key(i);
          if (
            key &&
            (key.startsWith("pulse_cached_") ||
              key.startsWith("pulse_portal_") ||
              key.startsWith("pulse_activity_") ||
              key.startsWith("pulse_pending_excel_url") ||
              key.startsWith("pma_budget_client") ||
              key.startsWith("pma_cash") ||
              key.startsWith("pma_vat_client") ||
              key.startsWith("pma_views_client") ||
              key.startsWith("pma_year0_client") ||
              key === "pma_managed_client" ||
              key === "pma_stage2_selected_client" ||
              key === "pulse_assignedAppIds" ||
              key === "pulse_currency_symbol" ||
              key === "pulse_thousands_separator")
          ) {
            store.removeItem(key);
          }
        }
      });
      if (nextUser && typeof nextUser === "object") {
        localStorage.setItem("pma_user", JSON.stringify(nextUser));
      } else {
        localStorage.removeItem("pma_user");
      }
    }
    localStorage.setItem("pulse_last_auth_email", nextEmail);
    if (switched && nextUser && typeof nextUser === "object") {
      try {
        window.dispatchEvent(
          new CustomEvent("pulse:session-state-changed", {
            detail: { authenticated: true, checking: false, user: nextUser },
          })
        );
      } catch { }
    }
  } catch { }
  return switched;
}

export function useAuth(initialUser = null, initialResetToken = "", initialResetMeta = null) {
  const hasUrlAuthError =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("auth_error");

  if (typeof window !== "undefined") {
    if (hasUrlAuthError) {
      window.__PULSE_SESSION_USER__ = null;
    } else if (initialUser) {
      window.__PULSE_SESSION_USER__ = initialUser;
    }
  }
  const hydratedUser = hasUrlAuthError
    ? null
    : (initialUser || (typeof window !== "undefined" ? window.__PULSE_SESSION_USER__ || null : null));

  const [isAuthenticated, setIsAuthenticated] = useState(Boolean(hydratedUser));
  const [authChecking, setAuthChecking] = useState(!hydratedUser && !hasUrlAuthError);
  const [user, setUser] = useState(hydratedUser);

  // Auth flow state: "login" | "request_reset" | "complete_reset" | "mfa_setup" | "recovery_codes" | "mfa_challenge"
  const [authStep, setAuthStep] = useState(() =>
    extractInitialResetToken(initialResetToken) ? "complete_reset" : "login"
  );
  const [emailInput, setEmailInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [mfaCodeInput, setMfaCodeInput] = useState("");
  const [authError, setAuthError] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [cooldown, setCooldown] = useState(0);

  // Multi-step password & 2FA state
  const [resetToken, setResetToken] = useState(() => extractInitialResetToken(initialResetToken));
  const [resetMeta, setResetMeta] = useState(() => {
    if (initialResetMeta && typeof initialResetMeta === "object") {
      return { loading: false, ...initialResetMeta };
    }
    return extractInitialResetToken(initialResetToken)
      ? { loading: true, valid: false, error: "" }
      : null;
  }); // { loading, valid, maskedEmail, totpEnabled, error }
  const [challengeToken, setChallengeToken] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [mfaSetupData, setMfaSetupData] = useState(null); // { qrSvg, manualKey, email }
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [pendingSessionUser, setPendingSessionUser] = useState(null);

  const cooldownTimerRef = useRef(null);
  const inspectedTokenRef = useRef(
    initialResetMeta && typeof initialResetMeta === "object"
      ? extractInitialResetToken(initialResetToken)
      : ""
  );

  const isHandlingResetToken = Boolean(
    resetToken ||
    authStep === "complete_reset" ||
    authStep === "mfa_setup" ||
    authStep === "recovery_codes"
  );

  // Manage resend cooldown countdown
  useEffect(() => {
    if (cooldown > 0) {
      cooldownTimerRef.current = setTimeout(() => {
        setCooldown((prev) => Math.max(0, prev - 1));
      }, 1000);
    }
    return () => clearTimeout(cooldownTimerRef.current);
  }, [cooldown]);

  const finalizeAuthenticatedUser = useCallback((nextUser) => {
    if (!nextUser || typeof nextUser !== "object") return;
    if (typeof window !== "undefined") {
      window.__PULSE_SESSION_USER__ = nextUser;
      window.__PULSE_AUTH_STATE__ = { authenticated: true, checking: false, user: nextUser };
    }
    purgeStaleUserLocalCachesIfSwitched(nextUser?.email, nextUser);
    try {
      localStorage.removeItem("pma_token");
      localStorage.setItem("pma_user", JSON.stringify(nextUser));
    } catch { }
    setUser(nextUser);
    setIsAuthenticated(true);
    setAuthChecking(false);
    setAuthError("");
    setPasswordInput("");
    setMfaCodeInput("");
    setChallengeToken("");
    setSetupToken("");
    setResetToken("");
    setPendingSessionUser(null);
    setAuthStep("login");

    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const canPma = Boolean(
        nextUser?.isAdmin ||
          nextUser?.role === "Admin" ||
          nextUser?.role === "ClientManager"
      );
      const rawNext = params.get("next") || "";
      const safeNext = rawNext ? sanitizeAuthReturnTo(rawNext, { allowPma: canPma }) : "";
      const isBarePulse =
        window.location.pathname === "/pulse" &&
        !params.get("client") &&
        !params.get("view");
      if (safeNext && safeNext !== `${window.location.pathname}${window.location.search}`) {
        window.location.assign(safeNext);
      } else if (isBarePulse && canPma && !rawNext) {
        window.location.assign("/pma");
      }
    }
  }, []);

  // Check active session on initial mount
  const checkSession = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/session");
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && data.authenticated && data.user) {
          purgeStaleUserLocalCachesIfSwitched(data.user?.email, data.user);
          if (typeof window !== "undefined") window.__PULSE_SESSION_USER__ = data.user;
          setUser(data.user);
          setIsAuthenticated(true);
          setAuthChecking(false);
          return;
        }
        if (data && data.authenticated === false) {
          try {
            localStorage.removeItem("pulse_access_token");
          } catch { }
          return;
        }
      }

      const triageRes = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_session" }),
      });
      if (triageRes.ok) {
        const triageData = await triageRes.json();
        if (triageData.authenticated && triageData.user) {
          purgeStaleUserLocalCachesIfSwitched(triageData.user?.email, triageData.user);
          if (typeof window !== "undefined") window.__PULSE_SESSION_USER__ = triageData.user;
          setUser(triageData.user);
          setIsAuthenticated(true);
          setAuthChecking(false);
          return;
        }
      }

      try {
        localStorage.removeItem("pulse_access_token");
      } catch { }
    } catch (e) {
      console.warn("Session check error:", e);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    if (hydratedUser?.email) {
      purgeStaleUserLocalCachesIfSwitched(hydratedUser.email, hydratedUser);
    } else if (!hydratedUser && !hasUrlAuthError) {
      checkSession();
    }
  }, [checkSession, hydratedUser, hasUrlAuthError]);

  // Accept in-place session completion from native mobile OAuth without hard page reload
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onMobileAuthComplete = (event) => {
      const nextUser = event?.detail?.user;
      if (!nextUser || typeof nextUser !== "object") return;
      finalizeAuthenticatedUser(nextUser);
    };
    window.addEventListener("pulse:mobile-auth-complete", onMobileAuthComplete);
    return () => window.removeEventListener("pulse:mobile-auth-complete", onMobileAuthComplete);
  }, [finalizeAuthenticatedUser]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__PULSE_AUTH_STATE__ = { authenticated: isAuthenticated, checking: authChecking, user };
    try {
      window.dispatchEvent(
        new CustomEvent("pulse:session-state-changed", {
          detail: { authenticated: isAuthenticated, checking: authChecking, user },
        })
      );
    } catch { }
  }, [isAuthenticated, authChecking, user]);

  const inspectResetToken = useCallback(async (rawToken) => {
    const clean = String(rawToken || "").trim();
    if (!clean) {
      setResetMeta({ loading: false, valid: false, error: "Invalid password setup link." });
      return false;
    }
    setResetMeta({ loading: true, valid: false, error: "" });
    setAuthError("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "inspect_reset_token",
          token: clean,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setResetMeta({
          loading: false,
          valid: true,
          maskedEmail: data.maskedEmail || "",
          totpEnabled: Boolean(data.totpEnabled),
          purpose: data.purpose || "setup_or_reset",
          error: "",
        });
        return true;
      }
      setResetMeta({
        loading: false,
        valid: false,
        error: data.message || data.error || "This password setup link is invalid or has expired.",
      });
      return false;
    } catch {
      setResetMeta({
        loading: false,
        valid: false,
        error: "Network error checking your setup link. Please try again.",
      });
      return false;
    }
  }, []);

  // Automatically strip reset_token from URL bar and inspect it on mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    const candidate = resetToken || extractInitialResetToken(initialResetToken);
    if (!candidate) return;
    stripResetTokenFromUrl();
    if (inspectedTokenRef.current === candidate) return;
    inspectedTokenRef.current = candidate;
    if (!resetToken) setResetToken(candidate);
    setAuthStep("complete_reset");
    inspectResetToken(candidate);
  }, [initialResetToken, resetToken, inspectResetToken]);

  const startMfaSetup = useCallback(async (tokenOverride = "") => {
    const activeToken = tokenOverride || setupToken;
    if (!activeToken) {
      setAuthError("Setup session expired. Please sign in again.");
      return false;
    }
    setAuthLoading(true);
    setAuthError("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start_mfa_setup",
          setupToken: activeToken,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setMfaSetupData({
          qrSvg: data.qrSvg || "",
          manualKey: data.manualKey || "",
          email: data.email || "",
        });
        return true;
      }
      setAuthError(data.message || data.error || "Could not start authenticator setup.");
      if (data.expired) {
        setSetupToken("");
        setAuthStep("login");
      }
      return false;
    } catch {
      setAuthError("Network error starting 2FA setup. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  }, [setupToken]);

  const loginWithPassword = useCallback(async (emailOverride, passwordOverride) => {
    const targetEmail = String(emailOverride !== undefined ? emailOverride : emailInput).trim().toLowerCase();
    const targetPassword = String(passwordOverride !== undefined ? passwordOverride : passwordInput);
    if (!targetEmail || !targetPassword) {
      setAuthError("Please enter your email address and password.");
      return false;
    }
    setAuthLoading(true);
    setAuthError("");
    setStatusMessage("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "login",
          email: targetEmail,
          password: targetPassword,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setEmailInput(targetEmail);
        setPasswordInput("");
        if (data.step === "authenticated" && data.user) {
          finalizeAuthenticatedUser(data.user);
          return true;
        }
        if (data.step === "mfa_setup" && data.setupToken) {
          setSetupToken(data.setupToken);
          setMfaCodeInput("");
          if (data.qrSvg) {
            setMfaSetupData({
              qrSvg: data.qrSvg,
              manualKey: data.manualKey || "",
              email: data.email || targetEmail,
            });
            setAuthStep("mfa_setup");
          } else {
            setAuthStep("mfa_setup");
            await startMfaSetup(data.setupToken);
          }
          return true;
        }
        if (data.step === "mfa_challenge" && data.challengeToken) {
          setChallengeToken(data.challengeToken);
          setMfaCodeInput("");
          setAuthStep("mfa_challenge");
          setStatusMessage("");
          return true;
        }
      }
      setAuthError(data.message || data.error || "Invalid email or password.");
      return false;
    } catch {
      setAuthError("Network error. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  }, [emailInput, passwordInput, finalizeAuthenticatedUser, startMfaSetup]);

  const verifyMfaCode = useCallback(async (/** @type {{ code?: string, useRecoveryCode?: boolean, rememberDevice?: boolean }} */ { code = undefined, useRecoveryCode = false, rememberDevice = false } = {}) => {
    const cleanCode = String(code !== undefined ? code : mfaCodeInput).trim();
    if (!cleanCode) {
      setAuthError(useRecoveryCode ? "Please enter a recovery code." : "Please enter your 6-digit code.");
      return false;
    }
    if (!challengeToken) {
      setAuthError("Your sign-in session expired. Please sign in again.");
      setAuthStep("login");
      return false;
    }
    setAuthLoading(true);
    setAuthError("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "verify_mfa",
          challengeToken,
          code: cleanCode,
          useRecoveryCode: Boolean(useRecoveryCode),
          rememberDevice: Boolean(rememberDevice),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.user) {
        finalizeAuthenticatedUser(data.user);
        return true;
      }
      setAuthError(data.message || data.error || "Invalid verification code.");
      if (data.expired) {
        setChallengeToken("");
        setAuthStep("login");
      }
      return false;
    } catch {
      setAuthError("Network error verifying code. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  }, [challengeToken, mfaCodeInput, finalizeAuthenticatedUser]);

  const requestPasswordResetLink = useCallback(async (emailOverride) => {
    const targetEmail = String(emailOverride !== undefined ? emailOverride : emailInput).trim().toLowerCase();
    if (!targetEmail || !targetEmail.includes("@")) {
      setAuthError("Please enter a valid email address.");
      return false;
    }
    setAuthLoading(true);
    setAuthError("");
    setStatusMessage("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "request_reset",
          email: targetEmail,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setEmailInput(targetEmail);
        setCooldown(60);
        setStatusMessage(
          data.message ||
            "If this email address is registered, a password setup link has been sent. Please check your inbox."
        );
        if (data.devResetUrl) {
          console.log(`DEV PASSWORD SETUP URL: ${data.devResetUrl}`);
        }
        return true;
      }
      setAuthError(data.message || data.error || "Could not send password setup link.");
      return false;
    } catch {
      setAuthError("Network error. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  }, [emailInput]);

  const submitNewPasswordFromReset = useCallback(async (newPassword) => {
    if (!resetToken) {
      setAuthError("Invalid password setup link. Please request a new one.");
      return false;
    }
    setAuthLoading(true);
    setAuthError("");
    setStatusMessage("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "complete_reset",
          token: resetToken,
          newPassword,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setEmailInput(data.email || emailInput);
        setResetToken("");
        if (data.step === "mfa_challenge" && data.challengeToken) {
          setChallengeToken(data.challengeToken);
          setMfaCodeInput("");
          setAuthStep("mfa_challenge");
          setStatusMessage(data.message || "Password updated. Enter your authenticator code to sign in.");
          return true;
        }
        if (data.step === "mfa_setup" && data.setupToken) {
          setSetupToken(data.setupToken);
          setMfaCodeInput("");
          if (data.qrSvg) {
            setMfaSetupData({
              qrSvg: data.qrSvg,
              manualKey: data.manualKey || "",
              email: data.email || emailInput,
            });
            setAuthStep("mfa_setup");
          } else {
            setAuthStep("mfa_setup");
            await startMfaSetup(data.setupToken);
          }
          return true;
        }
      }
      setAuthError(data.message || data.error || "Could not save your new password.");
      return false;
    } catch {
      setAuthError("Network error saving password. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  }, [resetToken, emailInput, startMfaSetup]);

  const confirmMfaSetup = useCallback(async (codeOverride) => {
    const cleanCode = String(codeOverride !== undefined ? codeOverride : mfaCodeInput).trim();
    if (!/^\d{6}$/.test(cleanCode.replace(/\s+/g, ""))) {
      setAuthError("Please enter the 6-digit code from your authenticator app.");
      return false;
    }
    if (!setupToken) {
      setAuthError("Setup session expired. Please sign in again.");
      setAuthStep("login");
      return false;
    }
    setAuthLoading(true);
    setAuthError("");
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "confirm_mfa_setup",
          setupToken,
          code: cleanCode,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
        setPendingSessionUser(data.user || null);
        setSetupToken("");
        setMfaCodeInput("");
        setAuthStep("recovery_codes");
        setStatusMessage("");
        return true;
      }
      setAuthError(data.message || data.error || "Invalid verification code.");
      if (data.expired) {
        setSetupToken("");
        setAuthStep("login");
      }
      return false;
    } catch {
      setAuthError("Network error verifying authenticator code. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  }, [setupToken, mfaCodeInput]);

  const completeRecoveryCodesStep = useCallback(() => {
    if (pendingSessionUser) {
      finalizeAuthenticatedUser(pendingSessionUser);
    } else {
      setRecoveryCodes([]);
      setAuthStep("login");
    }
  }, [pendingSessionUser, finalizeAuthenticatedUser]);

  const backToLogin = useCallback(() => {
    setAuthStep("login");
    setPasswordInput("");
    setMfaCodeInput("");
    setAuthError("");
    setStatusMessage("");
    setResetToken("");
    setResetMeta(null);
    setChallengeToken("");
    setSetupToken("");
    setMfaSetupData(null);
    setRecoveryCodes([]);
    setPendingSessionUser(null);
  }, []);

  const logout = async () => {
    try {
      await cleanupMobileSessionOnLogout();
    } catch { }
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch { }
    try {
      if (typeof window !== "undefined") {
        window.__PULSE_SESSION_USER__ = null;
        delete window.__PULSE_PORTAL_HANDOFF__;
      }
      localStorage.removeItem("pma_token");
      localStorage.removeItem("pma_user");
      localStorage.removeItem("pulse_last_auth_email");
      localStorage.removeItem("pulse_access_token");
      localStorage.removeItem("pma_managed_client");
      localStorage.removeItem("pma_stage2_selected_client");
      localStorage.removeItem("pulse_portal_client");
      localStorage.removeItem("pulse_portal_active_client_obj");
      localStorage.removeItem("pulse_assignedAppIds");
      localStorage.removeItem("pulse_portal_clients_cache");
      localStorage.removeItem("pulse_auth_user_cache");
      localStorage.removeItem("pulse_currency_symbol");
      localStorage.removeItem("pulse_thousands_separator");
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith("pulse_cached_") || k.startsWith("pulse_portal_") || k.startsWith("pulse_activity_swr_v1:")) {
          localStorage.removeItem(k);
        }
      }
      if (typeof sessionStorage !== "undefined") {
        for (const k of Object.keys(sessionStorage)) {
          if (k.startsWith("pma_") || k.startsWith("pulse_portal_") || k.startsWith("pulse_pending_excel_url")) {
            sessionStorage.removeItem(k);
          }
        }
      }
    } catch { }
    if (typeof window !== "undefined") {
      window.__PULSE_AUTH_STATE__ = { authenticated: false, checking: false, user: null };
      try {
        window.dispatchEvent(
          new CustomEvent("pulse:session-state-changed", {
            detail: { authenticated: false, checking: false, user: null },
          })
        );
      } catch { }
    }
    setIsAuthenticated(false);
    setUser(null);
    backToLogin();
    setEmailInput("");
    if (typeof window !== "undefined" && window.location.pathname !== "/pulse") {
      window.location.replace("/pulse");
    }
  };

  return {
    isAuthenticated,
    authChecking,
    user,
    authStep,
    setAuthStep,
    emailInput,
    setEmailInput,
    passwordInput,
    setPasswordInput,
    mfaCodeInput,
    setMfaCodeInput,
    authError,
    setAuthError,
    authLoading,
    statusMessage,
    setStatusMessage,
    cooldown,
    resetToken,
    resetMeta,
    mfaSetupData,
    recoveryCodes,
    isHandlingResetToken,
    loginWithPassword,
    verifyMfaCode,
    requestPasswordResetLink,
    inspectResetToken,
    submitNewPasswordFromReset,
    startMfaSetup,
    confirmMfaSetup,
    completeRecoveryCodesStep,
    backToLogin,
    logout,
    checkSession,
  };
}
