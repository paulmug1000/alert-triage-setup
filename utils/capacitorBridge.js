/**
 * ============================================================================
 * CAPACITOR NATIVE BRIDGE UTILITIES (Pure Client — Zero Server Imports)
 * (`utils/capacitorBridge.js`)
 * ============================================================================
 * Safe runtime wrappers around Capacitor core and plugins injected via
 * `window.Capacitor.Plugins` inside the iOS/Android shell. Every helper
 * degrades cleanly to a no-op on standard web browsers.
 * ============================================================================
 */

const PKCE_VERIFIER_STORAGE_KEY = "pulse_mobile_pkce_verifier";
const BIOMETRIC_ENABLED_KEY = "pulse_mobile_biometric_enabled";
const KEYCHAIN_SERVER = "uk.co.pulsedashboard.app";

export function isNativeCapacitorApp() {
  if (typeof window === "undefined") return false;
  const cap = window.Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === "function") {
    return Boolean(cap.isNativePlatform());
  }
  return cap.platform === "ios" || cap.platform === "android";
}

export function getCapacitorPlatform() {
  if (typeof window === "undefined" || !window.Capacitor) return "web";
  const cap = window.Capacitor;
  if (typeof cap.getPlatform === "function") {
    const p = cap.getPlatform();
    if (p === "ios" || p === "android") return p;
  }
  if (cap.platform === "ios" || cap.platform === "android") return cap.platform;
  return "web";
}

export function getCapacitorPlugin(pluginName) {
  if (!isNativeCapacitorApp()) return null;
  const plugins = window.Capacitor?.Plugins;
  if (!plugins || typeof plugins !== "object") return null;
  return plugins[pluginName] || null;
}

export async function callCapacitorMethod(plugin, methodName, ...args) {
  if (!plugin || typeof plugin[methodName] !== "function") {
    return undefined;
  }
  return await plugin[methodName](...args);
}

/**
 * Registers a listener against either Capacitor's raw injected native-bridge
 * stub (returns a synchronous `{ remove }` handle) or `@capacitor/core`'s
 * Promise wrapper (returns `Promise<{ remove }>`). Always returns a safe
 * synchronous cleanup function.
 */
export function addCapacitorListener(plugin, eventName, callback) {
  if (!plugin || typeof plugin.addListener !== "function") {
    return () => {};
  }
  let removed = false;
  let resolvedHandle = null;

  const invokeRemove = (handle) => {
    if (!handle || typeof handle.remove !== "function") return;
    try {
      Promise.resolve(handle.remove()).catch(() => {});
    } catch {}
  };

  try {
    const maybeHandle = plugin.addListener(eventName, callback);
    if (maybeHandle && typeof maybeHandle.then === "function") {
      Promise.resolve(maybeHandle)
        .then((handle) => {
          if (removed) {
            invokeRemove(handle);
          } else {
            resolvedHandle = handle;
          }
        })
        .catch(() => {});
    } else {
      resolvedHandle = maybeHandle;
    }
  } catch {
    return () => {};
  }

  return () => {
    if (removed) return;
    removed = true;
    const handle = resolvedHandle;
    resolvedHandle = null;
    invokeRemove(handle);
  };
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generatePkcePair() {
  const randomBytes = new Uint8Array(32);
  window.crypto.getRandomValues(randomBytes);
  const verifier = bytesToBase64Url(randomBytes);
  const digest = await window.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  const challenge = bytesToBase64Url(new Uint8Array(digest));
  return { verifier, challenge };
}

export function storePendingOAuthVerifier(verifier) {
  try {
    if (typeof window !== "undefined" && verifier) {
      window.sessionStorage.setItem(PKCE_VERIFIER_STORAGE_KEY, verifier);
      window.localStorage.setItem(PKCE_VERIFIER_STORAGE_KEY, verifier);
    }
  } catch { }
}

export function consumePendingOAuthVerifier() {
  try {
    if (typeof window === "undefined") return "";
    const val =
      window.sessionStorage.getItem(PKCE_VERIFIER_STORAGE_KEY) ||
      window.localStorage.getItem(PKCE_VERIFIER_STORAGE_KEY) ||
      "";
    window.sessionStorage.removeItem(PKCE_VERIFIER_STORAGE_KEY);
    window.localStorage.removeItem(PKCE_VERIFIER_STORAGE_KEY);
    return val;
  } catch {
    return "";
  }
}

function waitForNextPaint() {
  if (typeof window === "undefined") return Promise.resolve();
  if (typeof window.requestAnimationFrame === "function") {
    return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
  }
  return Promise.resolve();
}

export function dispatchNativeAuthStart() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("pulse:native-auth-start"));
}

export function dispatchNativeAuthReset() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("pulse:native-auth-reset"));
}

export function dispatchNativeAuthCallback(url) {
  if (typeof window === "undefined" || !url) return;
  window.dispatchEvent(new CustomEvent("pulse:native-auth-callback", { detail: { url: String(url) } }));
}

/**
 * Starts Google or Microsoft SSO via the native OS auth surface
 * (Android AuthTabIntent / iOS ASWebAuthenticationSession) when available,
 * falling back cleanly to `@capacitor/browser` with PKCE ticket handoff.
 */
export async function startNativeSystemOAuth(baseStartUrl, { onBrowserClosed = undefined } = {}) {
  if (typeof window === "undefined") return false;

  const { verifier, challenge } = await generatePkcePair();
  storePendingOAuthVerifier(verifier);

  let overlayShown = false;
  const ensureOverlayShown = async () => {
    if (overlayShown) return;
    overlayShown = true;
    dispatchNativeAuthStart();
    await waitForNextPaint();
  };

  // Prefer first-party native OS auth plugin (direct custom-scheme return, zero HTML bridge)
  const PulseAuth = getCapacitorPlugin("PulseAuth");
  if (PulseAuth && typeof PulseAuth.authenticate === "function") {
    const avail = await callCapacitorMethod(PulseAuth, "isNativeAuthAvailable").catch(() => null);
    if (avail?.supported === true) {
      await ensureOverlayShown();
      const directUrl = new URL(baseStartUrl, window.location.origin);
      directUrl.searchParams.set("mobile", "1");
      directUrl.searchParams.set("direct", "1");
      directUrl.searchParams.set("mc", challenge);

      let authRes = null;
      try {
        authRes = await callCapacitorMethod(PulseAuth, "authenticate", {
          url: directUrl.toString(),
          callbackScheme: "pulsedashboard",
          toolbarColor: "#0047AB",
        });
      } catch {
        dispatchNativeAuthReset();
        if (typeof onBrowserClosed === "function") onBrowserClosed();
        return false;
      }
      if (authRes?.url) {
        dispatchNativeAuthCallback(authRes.url);
        return true;
      }
      if (authRes?.cancelled) {
        dispatchNativeAuthReset();
        if (typeof onBrowserClosed === "function") onBrowserClosed();
        return false;
      }
      if (!authRes?.fallback) {
        dispatchNativeAuthReset();
        if (typeof onBrowserClosed === "function") onBrowserClosed();
        return false;
      }
    }
  }

  const Browser = getCapacitorPlugin("Browser");
  if (!Browser || typeof Browser.open !== "function") {
    dispatchNativeAuthReset();
    window.location.href = baseStartUrl;
    return false;
  }

  await ensureOverlayShown();

  const absUrl = new URL(baseStartUrl, window.location.origin);
  absUrl.searchParams.set("mobile", "1");
  absUrl.searchParams.set("mc", challenge);

  let closeDebounceTimer = null;
  let callbackSeen = false;
  const onCallbackSeen = () => {
    callbackSeen = true;
    if (closeDebounceTimer) {
      clearTimeout(closeDebounceTimer);
      closeDebounceTimer = null;
    }
    window.removeEventListener("pulse:native-auth-callback", onCallbackSeen);
  };
  window.addEventListener("pulse:native-auth-callback", onCallbackSeen);

  let removeFinishedListener = () => {};
  removeFinishedListener = addCapacitorListener(Browser, "browserFinished", () => {
    removeFinishedListener();
    if (callbackSeen) return;
    closeDebounceTimer = setTimeout(() => {
      closeDebounceTimer = null;
      window.removeEventListener("pulse:native-auth-callback", onCallbackSeen);
      if (!callbackSeen) {
        dispatchNativeAuthReset();
        if (typeof onBrowserClosed === "function") onBrowserClosed();
      }
    }, 450);
  });

  try {
    await callCapacitorMethod(Browser, "open", {
      url: absUrl.toString(),
      presentationStyle: "popover",
      toolbarColor: "#0047AB",
    });
  } catch {
    removeFinishedListener();
    if (closeDebounceTimer) {
      clearTimeout(closeDebounceTimer);
      closeDebounceTimer = null;
    }
    window.removeEventListener("pulse:native-auth-callback", onCallbackSeen);
    dispatchNativeAuthReset();
    if (typeof onBrowserClosed === "function") onBrowserClosed();
    return false;
  }
  return true;
}

/**
 * Opens an external integration OAuth route inside the OS system browser via
 * a single-use authenticated bridge ticket (supports both PMA & Pulse).
 */
export async function openIntegrationInSystemBrowser(targetPath) {
  if (!isNativeCapacitorApp()) return false;
  const Browser = getCapacitorPlugin("Browser");
  if (!Browser || typeof Browser.open !== "function") return false;

  const res = await fetch("/api/auth/mobile-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "mint_browser_bridge",
      targetPath,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success || !data?.bridgeUrl) {
    throw new Error(data?.error || "Unable to open external connection.");
  }

  const absUrl = new URL(data.bridgeUrl, window.location.origin).toString();
  await callCapacitorMethod(Browser, "open", { url: absUrl, toolbarColor: "#0047AB" });
  return true;
}

/**
 * Navigates to an external integration OAuth connect endpoint. Inside the native
 * Capacitor shell, opens via the OS system browser and single-use bridge ticket
 * instead of trapping OAuth inside the embedded WebView; falls back to normal
 * browser navigation on web.
 *
 * @param {string} connectUrl
 */
export async function navigateToIntegrationConnect(connectUrl) {
  if (typeof window === "undefined" || !connectUrl) return;
  if (isNativeCapacitorApp()) {
    try {
      const opened = await openIntegrationInSystemBrowser(connectUrl);
      if (opened !== false) return;
    } catch {
      // Fall through to standard navigation if bridge ticket cannot be opened
    }
  }
  window.location.href = connectUrl;
}

export async function closeNativeBrowser() {
  // On Android, singleTask deep-link return already dismisses Chrome Custom Tabs;
  // calling Browser.close() re-launches BrowserControllerActivity and causes a visible blink.
  if (getCapacitorPlatform() !== "ios") return;
  const Browser = getCapacitorPlugin("Browser");
  if (Browser && typeof Browser.close === "function") {
    await callCapacitorMethod(Browser, "close").catch(() => { });
  }
}

export function isBiometricLockEnabled() {
  try {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem(BIOMETRIC_ENABLED_KEY) === "true";
  } catch {
    return false;
  }
}

export function setBiometricLockEnabled(enabled) {
  try {
    if (typeof window === "undefined") return;
    if (enabled) {
      window.localStorage.setItem(BIOMETRIC_ENABLED_KEY, "true");
    } else {
      window.localStorage.removeItem(BIOMETRIC_ENABLED_KEY);
    }
  } catch { }
}

export async function checkBiometricAvailability() {
  const NativeBiometric = getCapacitorPlugin("NativeBiometric");
  if (!NativeBiometric || typeof NativeBiometric.isAvailable !== "function") {
    return { isAvailable: false };
  }
  try {
    const res = await callCapacitorMethod(NativeBiometric, "isAvailable");
    return { isAvailable: Boolean(res?.isAvailable), biometryType: res?.biometryType || null };
  } catch {
    return { isAvailable: false };
  }
}

export async function verifyBiometricIdentity(reason = "Unlock Pulse") {
  const NativeBiometric = getCapacitorPlugin("NativeBiometric");
  if (!NativeBiometric || typeof NativeBiometric.verifyIdentity !== "function") {
    return false;
  }
  try {
    await callCapacitorMethod(NativeBiometric, "verifyIdentity", {
      reason,
      title: "Unlock Pulse",
      subtitle: "Confirm your identity to continue",
      useFallback: true,
    });
    return true;
  } catch {
    return false;
  }
}

export async function saveKeychainDeviceToken(email, deviceToken) {
  const NativeBiometric = getCapacitorPlugin("NativeBiometric");
  if (!NativeBiometric || typeof NativeBiometric.setCredentials !== "function") {
    return false;
  }
  try {
    await callCapacitorMethod(NativeBiometric, "setCredentials", {
      username: String(email || "pulse-user"),
      password: String(deviceToken || ""),
      server: KEYCHAIN_SERVER,
    });
    return true;
  } catch {
    return false;
  }
}

export async function readKeychainDeviceToken() {
  const NativeBiometric = getCapacitorPlugin("NativeBiometric");
  if (!NativeBiometric || typeof NativeBiometric.getCredentials !== "function") {
    return null;
  }
  try {
    const creds = await callCapacitorMethod(NativeBiometric, "getCredentials", { server: KEYCHAIN_SERVER });
    if (!creds?.password) return null;
    return { email: creds.username || "", deviceToken: creds.password };
  } catch {
    return null;
  }
}

export async function clearKeychainDeviceToken() {
  const NativeBiometric = getCapacitorPlugin("NativeBiometric");
  if (!NativeBiometric || typeof NativeBiometric.deleteCredentials !== "function") {
    return false;
  }
  try {
    await callCapacitorMethod(NativeBiometric, "deleteCredentials", { server: KEYCHAIN_SERVER });
    return true;
  } catch {
    return false;
  }
}

export async function requestAndRegisterNativePush({ onToken = undefined, onError = undefined } = {}) {
  const PushNotifications = getCapacitorPlugin("PushNotifications");
  if (!PushNotifications) {
    return { supported: false, granted: false };
  }

  let perm = (await callCapacitorMethod(PushNotifications, "checkPermissions").catch(() => null)) || { receive: "prompt" };
  if (perm.receive !== "granted") {
    perm = (await callCapacitorMethod(PushNotifications, "requestPermissions").catch(() => null)) || { receive: "denied" };
  }
  if (perm.receive !== "granted") {
    return { supported: true, granted: false };
  }

  if (typeof PushNotifications.addListener === "function") {
    let cleanedUp = false;
    let removeReg = () => {};
    let removeErr = () => {};
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      removeReg();
      removeErr();
    };
    removeReg = addCapacitorListener(PushNotifications, "registration", (token) => {
      cleanup();
      if (token?.value && typeof onToken === "function") {
        onToken(String(token.value));
      }
    });
    removeErr = addCapacitorListener(PushNotifications, "registrationError", (err) => {
      cleanup();
      if (typeof onError === "function") onError(err);
    });
    await callCapacitorMethod(PushNotifications, "register");
    return {
      supported: true,
      granted: true,
      cleanup,
    };
  }

  await callCapacitorMethod(PushNotifications, "register");
  return { supported: true, granted: true };
}

export function notifyNativeStatusBarMode(mode = null) {
  if (typeof window === "undefined") return;
  const cleanMode =
    mode === "pma" || mode === "pulse" || mode === "auth" ? mode : null;
  try {
    window.dispatchEvent(
      new CustomEvent("pulse:native-status-bar-mode", {
        detail: { mode: cleanMode },
      })
    );
  } catch { }
}

export async function syncNativeStatusBar({ isPma = false, mode = undefined } = {}) {
  const effectiveMode =
    mode === "pma" || mode === "pulse" || mode === "auth"
      ? mode
      : isPma
        ? "pma"
        : "pulse";
  const bg =
    effectiveMode === "pma"
      ? "#A2C4C9"
      : effectiveMode === "auth"
        ? "#FFFFFF"
        : "#0047AB";
  const style = effectiveMode === "pulse" ? "DARK" : "LIGHT";

  if (isNativeCapacitorApp() && typeof document !== "undefined") {
    try {
      if (document.documentElement && document.documentElement.style) {
        document.documentElement.style.backgroundColor = bg;
      }
      if (document.body && document.body.style) {
        document.body.style.backgroundColor = bg;
      }
      const themeMeta =
        typeof document.querySelector === "function"
          ? document.querySelector('meta[name="theme-color"]')
          : null;
      if (themeMeta && typeof themeMeta.setAttribute === "function") {
        themeMeta.setAttribute("content", bg);
      }
    } catch { }
  }

  const StatusBar = getCapacitorPlugin("StatusBar");
  if (!StatusBar) return;
  try {
    if (typeof StatusBar.setBackgroundColor === "function") {
      await callCapacitorMethod(StatusBar, "setBackgroundColor", { color: bg }).catch(() => { });
    }
    if (typeof StatusBar.setStyle === "function") {
      await callCapacitorMethod(StatusBar, "setStyle", { style }).catch(() => { });
    }
    if (
      getCapacitorPlatform() === "ios" &&
      typeof StatusBar.setOverlaysWebView === "function"
    ) {
      await callCapacitorMethod(StatusBar, "setOverlaysWebView", { overlay: false }).catch(() => { });
    }
  } catch { }
}

export async function triggerLightHaptic() {
  const Haptics = getCapacitorPlugin("Haptics");
  if (Haptics && typeof Haptics.impact === "function") {
    await callCapacitorMethod(Haptics, "impact", { style: "LIGHT" }).catch(() => { });
  }
}

export async function shareFileNatively({ title = "Pulse export", text = "", url = "" } = {}) {
  const Share = getCapacitorPlugin("Share");
  if (!Share || typeof Share.share !== "function") return false;
  try {
    await callCapacitorMethod(Share, "share", { title, text, url });
    return true;
  } catch {
    return false;
  }
}

/**
 * Revokes biometric device credential and push registration on sign-out.
 */
export async function cleanupMobileSessionOnLogout() {
  if (!isNativeCapacitorApp()) return;
  try {
    const stored = await readKeychainDeviceToken();
    if (stored?.deviceToken) {
      await fetch("/api/auth/mobile-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_device",
          deviceToken: stored.deviceToken,
        }),
      }).catch(() => { });
    }
  } catch { }
  await clearKeychainDeviceToken().catch(() => { });
  setBiometricLockEnabled(false);
  try {
    const savedPushToken = window.localStorage.getItem("pulse_mobile_push_token");
    if (savedPushToken) {
      await fetch("/api/auth/mobile-push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unregister",
          pushToken: savedPushToken,
        }),
      }).catch(() => { });
      window.localStorage.removeItem("pulse_mobile_push_token");
    }
  } catch { }
}
