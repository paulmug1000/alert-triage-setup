import { useState, useEffect, useCallback, useRef } from "react";
import { cleanupMobileSessionOnLogout } from "../utils/capacitorBridge";

export function useAuth(initialUser = null) {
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

  // OTP flow state
  const [authStep, setAuthStep] = useState("email"); // "email" | "code"
  const [emailInput, setEmailInput] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [authError, setAuthError] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [cooldown, setCooldown] = useState(0);

  const cooldownTimerRef = useRef(null);

  // Manage cooldown countdown
  useEffect(() => {
    if (cooldown > 0) {
      cooldownTimerRef.current = setTimeout(() => {
        setCooldown(prev => Math.max(0, prev - 1));
      }, 1000);
    }
    return () => clearTimeout(cooldownTimerRef.current);
  }, [cooldown]);

  // Check active session on initial mount
  const checkSession = useCallback(async () => {
    try {
      // 1. Try session endpoint
      const res = await fetch("/api/auth/session");
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && data.authenticated && data.user) {
          if (typeof window !== "undefined") window.__PULSE_SESSION_USER__ = data.user;
          setUser(data.user);
          setIsAuthenticated(true);
          setAuthChecking(false);
          return;
        }
        if (data && data.authenticated === false) {
          try {
            localStorage.removeItem("pulse_access_token");
          } catch {}
          return;
        }
      }

      // 2. Fallback check with /api/triage
      const triageRes = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_session" })
      });
      if (triageRes.ok) {
        const triageData = await triageRes.json();
        if (triageData.authenticated && triageData.user) {
          if (typeof window !== "undefined") window.__PULSE_SESSION_USER__ = triageData.user;
          setUser(triageData.user);
          setIsAuthenticated(true);
          setAuthChecking(false);
          return;
        }
      }

      // If no valid session found, clear legacy tokens
      try {
        localStorage.removeItem("pulse_access_token");
      } catch {}
    } catch (e) {
      console.warn("Session check error:", e);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!hydratedUser && !hasUrlAuthError) {
      checkSession();
    }
  }, [checkSession, hydratedUser, hasUrlAuthError]);

  // Accept in-place session completion from native mobile OAuth without hard page reload
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onMobileAuthComplete = (event) => {
      const nextUser = event?.detail?.user;
      if (!nextUser || typeof nextUser !== "object") return;
      window.__PULSE_SESSION_USER__ = nextUser;
      try {
        localStorage.removeItem("pma_token");
        localStorage.setItem("pma_user", JSON.stringify(nextUser));
      } catch {}
      setUser(nextUser);
      setIsAuthenticated(true);
      setAuthChecking(false);
      setAuthError("");
    };
    window.addEventListener("pulse:mobile-auth-complete", onMobileAuthComplete);
    return () => window.removeEventListener("pulse:mobile-auth-complete", onMobileAuthComplete);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.dispatchEvent(
        new CustomEvent("pulse:session-state-changed", {
          detail: { authenticated: isAuthenticated, checking: authChecking, user },
        })
      );
    } catch {}
  }, [isAuthenticated, authChecking, user]);

  /**
   * Send 6-digit OTP to user email
   */
  const sendVerificationCode = async (emailOverride) => {
    const targetEmail = (emailOverride || emailInput || "").trim().toLowerCase();
    if (!targetEmail) {
      setAuthError("Please enter your email address");
      return false;
    }

    setAuthLoading(true);
    setAuthError("");
    setStatusMessage("");

    try {
      const res = await fetch("/api/auth/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: targetEmail })
      });
      const data = await res.json();

      if (data.success) {
        setEmailInput(targetEmail);
        setAuthStep("code");
        setCodeInput("");
        setCooldown(60);
        setStatusMessage(data.message || `Verification code sent to ${targetEmail}`);
        if (data.devCode) {
          console.log(`🔑 DEV OTP CODE: ${data.devCode}`);
        }
        return true;
      } else {
        setAuthError(data.message || data.error || "Failed to send verification code");
        if (data.adminOtpBlocked) {
          setAuthStep("email");
          setCodeInput("");
        }
        return false;
      }
    } catch (err) {
      console.error("sendVerificationCode error:", err);
      setAuthError("Network error. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  };

  /**
   * Verify the entered 6-digit OTP code
   */
  const verifyCode = async (codeOverride) => {
    const code = (codeOverride || codeInput || "").trim();
    if (!code) {
      setAuthError("Please enter the 6-digit verification code");
      return false;
    }

    setAuthLoading(true);
    setAuthError("");

    try {
      const res = await fetch("/api/auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: emailInput.trim().toLowerCase(), code })
      });
      const data = await res.json();

      if (data.success && data.user) {
        if (typeof window !== "undefined") window.__PULSE_SESSION_USER__ = data.user;
        try {
          localStorage.removeItem("pma_token");
          localStorage.setItem("pma_user", JSON.stringify(data.user));
        } catch {}
        setUser(data.user);
        setIsAuthenticated(true);
        return true;
      } else {
        setAuthError(data.message || data.error || "Invalid verification code");
        if (data.adminOtpBlocked) {
          setAuthStep("email");
        }
        setCodeInput("");
        return false;
      }
    } catch (err) {
      console.error("verifyCode error:", err);
      setAuthError("Network error verifying code. Please try again.");
      return false;
    } finally {
      setAuthLoading(false);
    }
  };

  /**
   * Log out and clear session
   */
  const logout = async () => {
    try {
      await cleanupMobileSessionOnLogout();
    } catch {}
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {}
    try {
      if (typeof window !== "undefined") window.__PULSE_SESSION_USER__ = null;
      localStorage.removeItem("pma_token");
      localStorage.removeItem("pma_user");
      localStorage.removeItem("pulse_access_token");
      localStorage.removeItem("pma_managed_client");
      localStorage.removeItem("pulse_portal_client");
      localStorage.removeItem("pulse_portal_active_client_obj");
      localStorage.removeItem("pulse_assignedAppIds");
      localStorage.removeItem("pulse_portal_clients_cache");
      localStorage.removeItem("pulse_auth_user_cache");
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith("pulse_cached_") || k.startsWith("pulse_activity_swr_v1:")) {
          localStorage.removeItem(k);
        }
      }
    } catch {}
    setIsAuthenticated(false);
    setUser(null);
    setAuthStep("email");
    setEmailInput("");
    setCodeInput("");
    setAuthError("");
    setStatusMessage("");
  };

  const resetToEmailStep = () => {
    setAuthStep("email");
    setCodeInput("");
    setAuthError("");
    setStatusMessage("");
  };

  return {
    isAuthenticated,
    authChecking,
    user,
    authStep,
    emailInput,
    setEmailInput,
    codeInput,
    setCodeInput,
    authError,
    setAuthError,
    authLoading,
    statusMessage,
    cooldown,
    sendVerificationCode,
    verifyCode,
    logout,
    resetToEmailStep,
    checkSession
  };
}