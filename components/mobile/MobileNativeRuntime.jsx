import React, { useEffect, useLayoutEffect, useState, useRef, useCallback } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function removePrepaintLockCover() {
  if (typeof document === "undefined") return;
  try {
    const el = document.getElementById("pulse-prepaint-lock-cover");
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  } catch { }
}
import { useRouter } from "next/router";
import {
  isNativeCapacitorApp,
  getCapacitorPlugin,
  addCapacitorListener,
  callCapacitorMethod,
  syncNativeStatusBar,
  closeNativeBrowser,
  consumePendingOAuthVerifier,
  isBiometricLockEnabled,
  verifyBiometricIdentity,
  readKeychainDeviceToken,
  saveKeychainDeviceToken,
  clearKeychainDeviceToken,
  setBiometricLockEnabled,
  openIntegrationInSystemBrowser,
  cleanupMobileSessionOnLogout,
} from "../../utils/capacitorBridge";
import { toast } from "../../utils/toastManager";

const BACKGROUND_LOCK_AFTER_MS = 5 * 60 * 1000;

function extractCallbackParams(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const isAuthCallback =
      parsed.pathname === "/mobile-auth-callback" ||
      parsed.pathname.startsWith("/mobile-auth-callback/") ||
      (parsed.protocol === "pulsedashboard:" && parsed.host === "auth-callback");
    if (isAuthCallback) {
      return {
        type: "auth-callback",
        ticket: parsed.searchParams.get("ticket") || "",
        authError: parsed.searchParams.get("auth_error") || "",
        email: parsed.searchParams.get("email") || "",
        provider: parsed.searchParams.get("provider") || "",
      };
    }
    if (
      parsed.hostname === "app.pulsedashboard.co.uk" &&
      (parsed.pathname === "/pma" ||
        parsed.pathname.startsWith("/pma/") ||
        parsed.pathname === "/pulse" ||
        parsed.pathname.startsWith("/pulse/"))
    ) {
      return {
        type: "deep-link",
        path: `${parsed.pathname}${parsed.search}`,
      };
    }
  } catch { }
  return null;
}

export default function MobileNativeRuntime() {
  const router = useRouter();
  const [isNative, setIsNative] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [unlockFailed, setUnlockFailed] = useState(false);
  const [unlockStage, setUnlockStage] = useState("idle"); // "idle" | "prompting" | "verifying"
  const [sessionState, setSessionState] = useState(() => {
    if (typeof window !== "undefined" && window.__PULSE_AUTH_STATE__) {
      return window.__PULSE_AUTH_STATE__;
    }
    return { authenticated: false, checking: true };
  });
  const [pendingRoutePath, setPendingRoutePath] = useState("");
  const [overrideBarMode, setOverrideBarMode] = useState(null);
  const [activeBarBg, setActiveBarBg] = useState("#0047AB");
  const [signingIn, setSigningIn] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const backgroundedAtRef = useRef(0);
  const handlingTicketRef = useRef("");
  const consumedLaunchUrlRef = useRef(false);
  const unlockInFlightRef = useRef(false);
  const autoPromptedForLockRef = useRef(false);

  // Register lightweight offline service worker (strictly caches static assets & /offline.html)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production" && !isNativeCapacitorApp()) return;
    try {
      Promise.resolve(navigator.serviceWorker.register("/sw.js")).catch(() => { });
    } catch { }
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!isNativeCapacitorApp()) {
      removePrepaintLockCover();
      return;
    }
    const hasHydratedUser =
      typeof window !== "undefined" && Boolean(window.__PULSE_SESSION_USER__);
    setSessionState({ authenticated: hasHydratedUser, checking: !hasHydratedUser });
    setIsNative(true);

    const SplashScreen = getCapacitorPlugin("SplashScreen");
    const hideSplash = () => {
      if (SplashScreen && typeof SplashScreen.hide === "function") {
        callCapacitorMethod(SplashScreen, "hide").catch(() => { });
      }
    };

    if (isBiometricLockEnabled()) {
      autoPromptedForLockRef.current = false;
      setUnlockFailed(false);
      setIsLocked(true);
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => hideSplash());
      } else {
        hideSplash();
      }
    } else {
      removePrepaintLockCover();
      hideSplash();
    }
  }, []);

  useEffect(() => {
    if (!isNative) return;
    if (isLocked) {
      const id =
        typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(() => removePrepaintLockCover())
          : null;
      if (id === null) removePrepaintLockCover();
      return () => {
        if (id !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(id);
        }
      };
    }
    removePrepaintLockCover();
    return undefined;
  }, [isNative, isLocked]);

  const syncBarForCurrentView = useCallback(() => {
    if (!isNative) return;
    const activePath = String(pendingRoutePath || router.pathname || "").toLowerCase();
    const isPmaRoute =
      activePath.startsWith("/pma") || activePath === "/triage" || activePath === "/alerts";
    const hasSessionUser =
      sessionState.authenticated ||
      (typeof window !== "undefined" && Boolean(window.__PULSE_SESSION_USER__));
    const hasAuthQuery =
      typeof window !== "undefined" &&
      /(?:[?&])(auth_error|reset_token)=/.test(String(window.location.search || ""));
    let mode = "pulse";
    if (isLocked || signingIn) {
      mode = "pulse";
    } else if (
      overrideBarMode === "pma" ||
      overrideBarMode === "pulse" ||
      overrideBarMode === "auth"
    ) {
      mode = overrideBarMode;
    } else if (isPmaRoute && (hasSessionUser || (sessionState.checking && !hasAuthQuery))) {
      mode = "pma";
    } else if (!sessionState.checking && !hasSessionUser) {
      mode = "auth";
    }
    setActiveBarBg(
      mode === "pma" ? "#A2C4C9" : mode === "auth" ? "#FFFFFF" : "#0047AB"
    );
    syncNativeStatusBar({ mode }).catch(() => { });
  }, [
    isNative,
    router.pathname,
    pendingRoutePath,
    overrideBarMode,
    isLocked,
    signingIn,
    sessionState.authenticated,
    sessionState.checking,
  ]);

  // Sync native status bar color with active area (PMA sage #A2C4C9, auth white #FFFFFF, Pulse blue #0047AB)
  useEffect(() => {
    syncBarForCurrentView();
  }, [syncBarForCurrentView]);

  const handleBiometricUnlock = useCallback(async () => {
    if (unlockInFlightRef.current) return;
    unlockInFlightRef.current = true;
    setUnlocking(true);
    setUnlockFailed(false);
    setUnlockStage("prompting");
    try {
      const ok = await verifyBiometricIdentity("Unlock Pulse");
      if (!ok) {
        setUnlockFailed(true);
        return;
      }

      setUnlockStage("verifying");
      // Refresh expired session transparently via hardware-Keychain device token
      const sessionRes = await fetch("/api/auth/session").catch(() => null);
      const sessionJson = sessionRes?.ok ? await sessionRes.json().catch(() => null) : null;
      if (sessionJson?.authenticated) {
        if (sessionJson.user && typeof window !== "undefined") {
          window.__PULSE_SESSION_USER__ = sessionJson.user;
          window.dispatchEvent(
            new CustomEvent("pulse:mobile-auth-complete", { detail: { user: sessionJson.user } })
          );
        }
        setIsLocked(false);
        setUnlockFailed(false);
        return;
      }

      const stored = await readKeychainDeviceToken();
      if (!stored?.deviceToken) {
        setBiometricLockEnabled(false);
        setIsLocked(false);
        setUnlockFailed(false);
        return;
      }

      let refreshRes = null;
      try {
        refreshRes = await fetch("/api/auth/mobile-session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "refresh_session",
            deviceToken: stored.deviceToken,
          }),
        });
      } catch {
        toast.error("Unable to verify session right now. Please check your connection and try again.");
        setUnlockFailed(true);
        return;
      }
      const refreshData = await refreshRes.json().catch(() => null);
      if (refreshRes.ok && refreshData?.success && refreshData?.deviceToken) {
        await saveKeychainDeviceToken(refreshData.user?.email || stored.email, refreshData.deviceToken);
        if (typeof window !== "undefined" && refreshData.user) {
          window.__PULSE_SESSION_USER__ = refreshData.user;
          window.dispatchEvent(
            new CustomEvent("pulse:mobile-auth-complete", { detail: { user: refreshData.user } })
          );
        }
        const u = refreshData.user;
        const canPma = Boolean(
          u && !u.isReadOnly && (u.isAdmin || u.role === "Admin" || u.role === "ClientManager")
        );
        const currentPath = String(
          (typeof window !== "undefined" ? window.location.pathname : router.pathname) || ""
        ).toLowerCase();
        const onPmaPath =
          currentPath.startsWith("/pma") || currentPath === "/triage" || currentPath === "/alerts";
        if (onPmaPath && !canPma) {
          await Promise.resolve(router.replace("/pulse")).catch(() => {
            window.location.href = "/pulse";
          });
        }
        setTimeout(() => {
          setIsLocked(false);
          setUnlockFailed(false);
        }, 180);
        return;
      }
      if (refreshRes.status === 401) {
        await cleanupMobileSessionOnLogout().catch(() => {});
        await clearKeychainDeviceToken();
        setBiometricLockEnabled(false);
        setIsLocked(false);
        setUnlockFailed(false);
        toast.error("Your device session expired. Please sign in again.");
        window.location.href = "/pulse";
        return;
      }
      toast.error(refreshData?.error || "Could not refresh your session right now. Please try again.");
      setUnlockFailed(true);
    } finally {
      unlockInFlightRef.current = false;
      setUnlocking(false);
      setUnlockStage("idle");
    }
  }, [router]);

  // Trigger Face ID / biometrics automatically once per lock event without looping on cancel
  useEffect(() => {
    if (!isNative || !isLocked || signingIn || autoPromptedForLockRef.current) return;
    autoPromptedForLockRef.current = true;
    const timer = setTimeout(() => {
      handleBiometricUnlock();
    }, 220);
    return () => clearTimeout(timer);
  }, [isNative, isLocked, signingIn, handleBiometricUnlock]);

  useEffect(() => {
    if (!isNative) return;
    const cleanups = [];

    const App = getCapacitorPlugin("App");
    const Network = getCapacitorPlugin("Network");
    const PushNotifications = getCapacitorPlugin("PushNotifications");

    if (Network && typeof Network.getStatus === "function") {
      callCapacitorMethod(Network, "getStatus")
        .then((s) => {
          if (s && typeof s === "object") {
            setIsOffline(s.connected === false);
          }
        })
        .catch(() => { });
      cleanups.push(
        addCapacitorListener(Network, "networkStatusChange", (s) => {
          setIsOffline(s?.connected === false);
        })
      );
    }

    const handleIncomingUrl = async (url) => {
      if (!url) return;
      const parsed = extractCallbackParams(url);
      if (!parsed) {
        if (String(url).toLowerCase().startsWith("pulsedashboard:") || String(url).includes("/mobile-auth-callback")) {
          handlingTicketRef.current = "";
          setSigningIn(false);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
          }
          toast.error("Unable to read sign-in callback. Please try again.");
        }
        return;
      }

      if (parsed.type === "deep-link" && parsed.path) {
        Promise.resolve(router.push(parsed.path)).catch(() => { });
        return;
      }

      if (parsed.type === "auth-callback") {
        await closeNativeBrowser();
        if (parsed.authError) {
          setSigningIn(false);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
          }
          const q = new URLSearchParams({ auth_error: parsed.authError });
          if (parsed.email) q.set("email", parsed.email);
          if (parsed.provider) q.set("provider", parsed.provider);
          Promise.resolve(router.replace(`/pma?${q.toString()}`)).catch(() => {
            window.location.href = `/pma?${q.toString()}`;
          });
          return;
        }
        if (!parsed.ticket) {
          handlingTicketRef.current = "";
          setSigningIn(false);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
          }
          toast.error("Sign-in response was incomplete. Please try again.");
          return;
        }
        if (handlingTicketRef.current === parsed.ticket) return;
        handlingTicketRef.current = parsed.ticket;
        setSigningIn(true);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("pulse:native-auth-callback", { detail: { url: String(url) } }));
        }
        const mobileVerifier = consumePendingOAuthVerifier();
        if (!mobileVerifier) {
          handlingTicketRef.current = "";
          setSigningIn(false);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
          }
          toast.error("Sign-in session could not be verified. Please try again.");
          return;
        }
        try {
          const res = await fetch("/api/auth/mobile-session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "exchange_oauth_ticket",
              ticket: parsed.ticket,
              mobileVerifier,
            }),
          });
          const data = await res.json().catch(() => null);
          if (res.ok && data?.success) {
            const target = data.returnTo || "/pma";
            const isTargetPma =
              String(target).toLowerCase().startsWith("/pma") ||
              String(target).startsWith("/triage") ||
              String(target).startsWith("/alerts");
            if (typeof window !== "undefined" && data.user) {
              window.__PULSE_SESSION_USER__ = data.user;
              window.dispatchEvent(new CustomEvent("pulse:mobile-auth-complete", { detail: { user: data.user } }));
            }
            setActiveBarBg(isTargetPma ? "#A2C4C9" : "#0047AB");
            syncNativeStatusBar({ mode: isTargetPma ? "pma" : "pulse" }).catch(() => { });
            const targetUrl = new URL(target, window.location.origin);
            const currentPath = String(window.location.pathname || "/").toLowerCase();
            const targetPath = String(targetUrl.pathname || "/").toLowerCase();
            const samePathAndNoNewQuery = currentPath === targetPath && !targetUrl.search;
            if (samePathAndNoNewQuery) {
              setTimeout(() => {
                handlingTicketRef.current = "";
                setSigningIn(false);
              }, 280);
            } else {
              await Promise.resolve(router.replace(target)).catch(() => {
                window.location.href = target;
              });
              setTimeout(() => {
                handlingTicketRef.current = "";
                setSigningIn(false);
              }, 180);
            }
          } else {
            handlingTicketRef.current = "";
            setSigningIn(false);
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
            }
            toast.error(data?.error || "Unable to complete sign-in.");
          }
        } catch {
          handlingTicketRef.current = "";
          setSigningIn(false);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
          }
          toast.error("Network error completing sign-in.");
        }
      }
    };

    const onNativeAuthStart = () => {
      setSigningIn(true);
    };
    const onNativeAuthReset = () => {
      handlingTicketRef.current = "";
      setSigningIn(false);
    };
    const onNativeAuthEvent = (event) => {
      const url = event?.detail?.url;
      if (!url) return;
      handleIncomingUrl(url).catch(() => { });
    };
    const onSessionStateChanged = (event) => {
      const detail = event?.detail;
      if (!detail || typeof detail !== "object") return;
      setSessionState({
        authenticated: Boolean(detail.authenticated),
        checking: Boolean(detail.checking),
      });
    };
    const onNativeStatusBarMode = (event) => {
      const raw = event?.detail?.mode;
      setOverrideBarMode(
        raw === "pma" || raw === "pulse" || raw === "auth" ? raw : null
      );
    };
    window.addEventListener("pulse:native-auth-start", onNativeAuthStart);
    window.addEventListener("pulse:native-auth-reset", onNativeAuthReset);
    window.addEventListener("pulse:native-auth-callback", onNativeAuthEvent);
    window.addEventListener("pulse:session-state-changed", onSessionStateChanged);
    window.addEventListener("pulse:native-status-bar-mode", onNativeStatusBarMode);
    cleanups.push(() => window.removeEventListener("pulse:native-auth-start", onNativeAuthStart));
    cleanups.push(() => window.removeEventListener("pulse:native-auth-reset", onNativeAuthReset));
    cleanups.push(() => window.removeEventListener("pulse:native-auth-callback", onNativeAuthEvent));
    cleanups.push(() => window.removeEventListener("pulse:session-state-changed", onSessionStateChanged));
    cleanups.push(() => window.removeEventListener("pulse:native-status-bar-mode", onNativeStatusBarMode));

    if (router?.events && typeof router.events.on === "function") {
      const onRouteChangeStart = (url) => {
        const nextPath = String(url || "").split(/[?#]/)[0];
        setPendingRoutePath(nextPath);
      };
      const onRouteChangeDone = () => {
        setPendingRoutePath("");
        setOverrideBarMode(null);
      };
      router.events.on("routeChangeStart", onRouteChangeStart);
      router.events.on("routeChangeComplete", onRouteChangeDone);
      router.events.on("routeChangeError", onRouteChangeDone);
      cleanups.push(() => {
        if (typeof router.events.off === "function") {
          router.events.off("routeChangeStart", onRouteChangeStart);
          router.events.off("routeChangeComplete", onRouteChangeDone);
          router.events.off("routeChangeError", onRouteChangeDone);
        }
      });
    }

    if (App) {
      cleanups.push(
        addCapacitorListener(App, "appStateChange", (state) => {
          const isActive = Boolean(state?.isActive);
          if (!isActive) {
            backgroundedAtRef.current = Date.now();
          } else {
            syncBarForCurrentView();
            if (
              isBiometricLockEnabled() &&
              backgroundedAtRef.current > 0 &&
              Date.now() - backgroundedAtRef.current > BACKGROUND_LOCK_AFTER_MS
            ) {
              autoPromptedForLockRef.current = false;
              setUnlockFailed(false);
              setIsLocked(true);
            }
          }
        })
      );

      cleanups.push(
        addCapacitorListener(App, "appUrlOpen", async (event) => {
          await handleIncomingUrl(event?.url);
        })
      );

      if (!consumedLaunchUrlRef.current && typeof App.getLaunchUrl === "function") {
        consumedLaunchUrlRef.current = true;
        callCapacitorMethod(App, "getLaunchUrl")
          .then((res) => {
            const launchUrl = res?.url || "";
            if (launchUrl) {
              handleIncomingUrl(launchUrl).catch(() => { });
            }
          })
          .catch(() => { });
      }
    }

    if (PushNotifications) {
      cleanups.push(
        addCapacitorListener(PushNotifications, "pushNotificationActionPerformed", (event) => {
          const data = event?.notification?.data || {};
          const route = data.route === "/pulse" ? "/pulse" : "/pma";
          const clientName = String(data.clientName || "").trim();
          if (route === "/pulse") {
            const url = clientName
              ? `/pulse?client=${encodeURIComponent(clientName)}`
              : "/pulse";
            Promise.resolve(router.push(url))
              .then(() => {
                if (data.openNotes === "1") {
                  setTimeout(() => {
                    window.dispatchEvent(new CustomEvent("pulse:open-notes-drawer"));
                  }, 350);
                }
              })
              .catch(() => { });
          } else {
            const url = clientName
              ? `/pma?manage=${encodeURIComponent(clientName)}`
              : "/pma";
            Promise.resolve(router.push(url)).catch(() => { });
          }
        })
      );
    }

    // Intercept clicks on external integration OAuth links so they run in OS system browser
    const handleDocumentClick = (e) => {
      const anchor = e.target?.closest?.("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href") || "";
      if (!/^\/api\/integrations\/[a-z0-9_-]+\/connect/i.test(href)) return;
      e.preventDefault();
      openIntegrationInSystemBrowser(href).catch((err) => {
        toast.error(err?.message || "Unable to open external connection.");
      });
    };
    document.addEventListener("click", handleDocumentClick);

    return () => {
      document.removeEventListener("click", handleDocumentClick);
      for (const fn of cleanups) {
        try { fn(); } catch { }
      }
    };
  }, [isNative, router, syncBarForCurrentView]);

  if (!isNative) return null;

  return (
    <>
      {isNative && !isLocked && !signingIn && activeBarBg !== "#FFFFFF" && (
        <div
          aria-hidden="true"
          className="pulse-native-top-seam-guard"
          style={{
            position: "fixed",
            top: "-2px",
            left: 0,
            right: 0,
            height: "calc(env(safe-area-inset-top, 0px) + 4px)",
            background: activeBarBg,
            zIndex: 1002,
            pointerEvents: "none",
          }}
        />
      )}

      {isOffline && (
        <div
          role="status"
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            zIndex: 99998,
            background: "#92400e",
            color: "#ffffff",
            padding: "calc(env(safe-area-inset-top, 0px) + 8px) 16px 8px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            fontSize: "13px",
            fontWeight: 600,
          }}
        >
          <span>You are offline. Reconnecting automatically when signal returns.</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              background: "rgba(255, 255, 255, 0.2)",
              color: "#ffffff",
              border: "1px solid rgba(255, 255, 255, 0.4)",
              borderRadius: "6px",
              padding: "4px 10px",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            Retry now
          </button>
        </div>
      )}

      {signingIn && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 99999,
            background: "#0047AB",
            color: "#ffffff",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "2rem 1.5rem",
            textAlign: "center",
          }}
        >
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
              margin: "0 auto 1.5rem auto",
              maxHeight: "60px",
              maxWidth: "200px",
              width: "auto",
              height: "auto",
            }}
          />
          <div
            aria-hidden="true"
            style={{
              width: "26px",
              height: "26px",
              borderRadius: "999px",
              border: "3px solid rgba(255, 255, 255, 0.28)",
              borderTopColor: "#ffffff",
              animation: "pulse-spin 0.8s linear infinite",
              marginBottom: "1rem",
            }}
          />
          <div style={{ fontSize: "1rem", fontWeight: 500, opacity: 0.95 }}>
            Signing you in...
          </div>
        </div>
      )}

      {isLocked && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 99999,
            background: "#0047AB",
            color: "#ffffff",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "2rem 1.5rem",
            textAlign: "center",
          }}
        >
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
              maxHeight: "56px",
              maxWidth: "185px",
              width: "auto",
              height: "auto",
            }}
          />
          {!unlockFailed ? (
            <>
              <div
                aria-hidden="true"
                style={{
                  width: "26px",
                  height: "26px",
                  borderRadius: "999px",
                  border: "3px solid rgba(255, 255, 255, 0.28)",
                  borderTopColor: "#ffffff",
                  animation: "pulse-spin 0.8s linear infinite",
                  marginBottom: "1rem",
                }}
              />
              <div style={{ fontSize: "1rem", fontWeight: 500, opacity: 0.95 }}>
                {unlockStage === "verifying" ? "Signing you in..." : "Unlocking Pulse..."}
              </div>
            </>
          ) : (
            <>
              <h1 style={{ fontSize: "1.35rem", fontWeight: 600, margin: "0 0 0.5rem 0" }}>
                Pulse is locked
              </h1>
              <p style={{ fontSize: "0.95rem", opacity: 0.9, margin: "0 0 1.75rem 0", maxWidth: "280px" }}>
                Use biometrics or your device passcode to unlock your dashboard.
              </p>
              <button
                type="button"
                disabled={unlocking}
                onClick={handleBiometricUnlock}
                style={{
                  width: "100%",
                  maxWidth: "280px",
                  padding: "0.9rem 1.25rem",
                  borderRadius: "8px",
                  border: "none",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "0.95rem",
                  fontWeight: 700,
                  cursor: unlocking ? "wait" : "pointer",
                  marginBottom: "0.75rem",
                }}
              >
                {unlocking ? "Checking identity..." : "Unlock with biometrics"}
              </button>
              <button
                type="button"
                onClick={async () => {
                  await cleanupMobileSessionOnLogout();
                  try {
                    ["pma_managed_client", "pulse_cached_all_clients", "pulse_portal_clients_cache"].forEach((k) => {
                      localStorage.removeItem(k);
                      sessionStorage.removeItem(k);
                    });
                    [localStorage, sessionStorage].forEach((store) => {
                      for (let i = store.length - 1; i >= 0; i--) {
                        const key = store.key(i);
                        if (key && (key.startsWith("pulse_cached_") || key.startsWith("pulse_portal_") || key.startsWith("pulse_activity_"))) {
                          store.removeItem(key);
                        }
                      }
                    });
                  } catch { }
                  await fetch("/api/auth/logout", { method: "POST" }).catch(() => { });
                  setIsLocked(false);
                  setUnlockFailed(false);
                  window.location.href = "/pulse";
                }}
                style={{
                  background: "none",
                  border: "none",
                  color: "rgba(255, 255, 255, 0.85)",
                  textDecoration: "underline",
                  fontSize: "0.875rem",
                  cursor: "pointer",
                  padding: "0.5rem",
                }}
              >
                Sign out
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}
