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

/**
 * Starts Google or Microsoft SSO in the OS system auth browser
 * (ASWebAuthenticationSession / Chrome Custom Tab) with PKCE ticket handoff.
 */
export async function startNativeSystemOAuth(baseStartUrl, { onBrowserClosed = undefined } = {}) {
  if (typeof window === "undefined") return false;
  const Browser = getCapacitorPlugin("Browser");
  if (!Browser || typeof Browser.open !== "function") {
    window.location.href = baseStartUrl;
    return false;
  }

  const { verifier, challenge } = await generatePkcePair();
  storePendingOAuthVerifier(verifier);

  const absUrl = new URL(baseStartUrl, window.location.origin);
  absUrl.searchParams.set("mobile", "1");
  absUrl.searchParams.set("mc", challenge);

  let handle = null;
  if (typeof Browser.addListener === "function") {
    handle = await Browser.addListener("browserFinished", () => {
      if (handle && typeof handle.remove === "function") {
        handle.remove().catch(() => { });
      }
      if (typeof onBrowserClosed === "function") onBrowserClosed();
    }).catch(() => null);
  }

  await Browser.open({
    url: absUrl.toString(),
    presentationStyle: "popover",
  });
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
  await Browser.open({ url: absUrl });
  return true;
}

export async function closeNativeBrowser() {
  const Browser = getCapacitorPlugin("Browser");
  if (Browser && typeof Browser.close === "function") {
    await Browser.close().catch(() => { });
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
    const res = await NativeBiometric.isAvailable();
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
    await NativeBiometric.verifyIdentity({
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
    await NativeBiometric.setCredentials({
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
    const creds = await NativeBiometric.getCredentials({ server: KEYCHAIN_SERVER });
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
    await NativeBiometric.deleteCredentials({ server: KEYCHAIN_SERVER });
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

  let perm = await PushNotifications.checkPermissions().catch(() => ({ receive: "prompt" }));
  if (perm.receive !== "granted") {
    perm = await PushNotifications.requestPermissions().catch(() => ({ receive: "denied" }));
  }
  if (perm.receive !== "granted") {
    return { supported: true, granted: false };
  }

  if (typeof PushNotifications.addListener === "function") {
    let cleanedUp = false;
    let regHandle = null;
    let errHandle = null;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (regHandle && typeof regHandle.remove === "function") regHandle.remove().catch(() => { });
      if (errHandle && typeof errHandle.remove === "function") errHandle.remove().catch(() => { });
    };
    regHandle = await PushNotifications.addListener("registration", (token) => {
      cleanup();
      if (token?.value && typeof onToken === "function") {
        onToken(String(token.value));
      }
    }).catch(() => null);
    errHandle = await PushNotifications.addListener("registrationError", (err) => {
      cleanup();
      if (typeof onError === "function") onError(err);
    }).catch(() => null);
    await PushNotifications.register();
    return {
      supported: true,
      granted: true,
      cleanup,
    };
  }

  await PushNotifications.register();
  return { supported: true, granted: true };
}

export async function syncNativeStatusBar({ isPma = false } = {}) {
  const StatusBar = getCapacitorPlugin("StatusBar");
  if (!StatusBar) return;
  try {
    const bg = isPma ? "#A2C4C9" : "#0047AB";
    const style = isPma ? "LIGHT" : "DARK";
    if (typeof StatusBar.setBackgroundColor === "function") {
      await StatusBar.setBackgroundColor({ color: bg }).catch(() => { });
    }
    if (typeof StatusBar.setStyle === "function") {
      await StatusBar.setStyle({ style }).catch(() => { });
    }
  } catch { }
}

export async function triggerLightHaptic() {
  const Haptics = getCapacitorPlugin("Haptics");
  if (Haptics && typeof Haptics.impact === "function") {
    await Haptics.impact({ style: "LIGHT" }).catch(() => { });
  }
}

export async function shareFileNatively({ title = "Pulse export", text = "", url = "" } = {}) {
  const Share = getCapacitorPlugin("Share");
  if (!Share || typeof Share.share !== "function") return false;
  try {
    await Share.share({ title, text, url });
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
