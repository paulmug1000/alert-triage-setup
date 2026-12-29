import React, { useEffect, useRef, useState } from "react";
import {
  isNativeCapacitorApp,
  getCapacitorPlatform,
  checkBiometricAvailability,
  verifyBiometricIdentity,
  isBiometricLockEnabled,
  setBiometricLockEnabled,
  saveKeychainDeviceToken,
  readKeychainDeviceToken,
  clearKeychainDeviceToken,
  requestAndRegisterNativePush,
} from "../../utils/capacitorBridge";
import { toast } from "../../utils/toastManager";

export default function MobileProfileControls({ user }) {
  const [isNative, setIsNative] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricEnabled, setBiometricEnabled] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [busyField, setBusyField] = useState(null);
  const pushCleanupRef = useRef(null);
  const pushBusyTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (pushBusyTimerRef.current) clearTimeout(pushBusyTimerRef.current);
      if (typeof pushCleanupRef.current === "function") {
        pushCleanupRef.current();
        pushCleanupRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isNativeCapacitorApp()) return;
    setIsNative(true);
    setBiometricEnabled(isBiometricLockEnabled());
    checkBiometricAvailability().then((res) => setBiometricAvailable(Boolean(res.isAvailable)));
    fetch("/api/auth/mobile-push")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.success) setPushEnabled(Boolean(data.enabled));
      })
      .catch(() => { });
  }, []);

  if (!isNative) return null;

  const handleToggleBiometric = async () => {
    if (busyField) return;
    setBusyField("biometric");
    try {
      if (!biometricEnabled) {
        const verified = await verifyBiometricIdentity("Enable biometric unlock for Pulse");
        if (!verified) {
          toast.warning("Biometric confirmation was cancelled.");
          return;
        }
        const platform = getCapacitorPlatform();
        const res = await fetch("/api/auth/mobile-session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "enroll_device",
            platform,
            deviceName: platform === "ios" ? "iPhone or iPad" : "Android device",
          }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success || !data?.deviceToken) {
          toast.error(data?.error || "Could not enable biometric lock.");
          return;
        }
        const saved = await saveKeychainDeviceToken(user?.email || "pulse-user", data.deviceToken);
        if (!saved) {
          toast.error("Could not store biometric credentials securely on this device.");
          return;
        }
        setBiometricLockEnabled(true);
        setBiometricEnabled(true);
        toast.success("Biometric unlock enabled.");
      } else {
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
        await clearKeychainDeviceToken();
        setBiometricLockEnabled(false);
        setBiometricEnabled(false);
        toast.success("Biometric unlock turned off.");
      }
    } finally {
      setBusyField(null);
    }
  };

  const handleTogglePush = async () => {
    if (busyField) return;
    setBusyField("push");
    let waitForPushCallback = false;
    try {
      if (!pushEnabled) {
        if (typeof pushCleanupRef.current === "function") {
          pushCleanupRef.current();
          pushCleanupRef.current = null;
        }
        const finishPush = () => {
          if (pushBusyTimerRef.current) {
            clearTimeout(pushBusyTimerRef.current);
            pushBusyTimerRef.current = null;
          }
          if (typeof pushCleanupRef.current === "function") {
            pushCleanupRef.current();
            pushCleanupRef.current = null;
          }
          setBusyField(null);
        };
        const perm = await requestAndRegisterNativePush({
          onToken: async (token) => {
            try {
              try {
                window.localStorage.setItem("pulse_mobile_push_token", token);
              } catch { }
              const res = await fetch("/api/auth/mobile-push", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "register",
                  pushToken: token,
                  platform: getCapacitorPlatform(),
                  enabled: true,
                }),
              });
              const data = await res.json().catch(() => null);
              if (res.ok && data?.success) {
                setPushEnabled(true);
                toast.success("Push notifications enabled.");
              } else {
                toast.error(data?.error || "Unable to enable push notifications.");
              }
            } finally {
              finishPush();
            }
          },
          onError: () => {
            toast.error("Unable to register this device for notifications.");
            finishPush();
          },
        });
        if (typeof perm?.cleanup === "function") {
          pushCleanupRef.current = perm.cleanup;
        }
        if (!perm.supported) {
          toast.warning("Push notifications are not available on this device.");
        } else if (!perm.granted) {
          toast.warning("Notifications permission was denied in device settings.");
        } else {
          waitForPushCallback = true;
          pushBusyTimerRef.current = setTimeout(finishPush, 12000);
        }
      } else {
        let savedToken = "";
        try {
          savedToken = window.localStorage.getItem("pulse_mobile_push_token") || "";
        } catch { }
        const res = await fetch("/api/auth/mobile-push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_enabled",
            pushToken: savedToken,
            enabled: false,
          }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success !== false) {
          setPushEnabled(false);
          toast.success("Push notifications turned off.");
        } else {
          toast.error(data?.error || "Unable to turn off push notifications.");
        }
      }
    } finally {
      if (!waitForPushCallback) {
        setBusyField(null);
      }
    }
  };

  return (
    <div style={{ padding: "0.5rem 1rem", borderTop: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
      <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#64748b", marginBottom: "6px" }}>
        Mobile app settings
      </div>
      {biometricAvailable && (
        <button
          type="button"
          disabled={busyField === "biometric"}
          onClick={handleToggleBiometric}
          style={rowBtnStyle}
        >
          <span>Biometric lock</span>
          <span style={pillStyle(biometricEnabled)}>
            {biometricEnabled ? "On" : "Off"}
          </span>
        </button>
      )}
      <button
        type="button"
        disabled={busyField === "push"}
        onClick={handleTogglePush}
        style={rowBtnStyle}
      >
        <span>Push notifications</span>
        <span style={pillStyle(pushEnabled)}>
          {pushEnabled ? "On" : "Off"}
        </span>
      </button>
    </div>
  );
}

const rowBtnStyle = {
  width: "100%",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "8px",
  padding: "6px 0",
  background: "none",
  border: "none",
  color: "#1e293b",
  fontSize: "var(--pma-text-base, 13px)",
  fontWeight: 500,
  cursor: "pointer",
  fontFamily: "inherit",
  textAlign: "left",
};

const pillStyle = (active) => ({
  fontSize: "var(--pma-text-xs, 11px)",
  fontWeight: 700,
  padding: "2px 8px",
  borderRadius: "999px",
  background: active ? "#dcfce7" : "#e2e8f0",
  color: active ? "#166534" : "#475569",
});
