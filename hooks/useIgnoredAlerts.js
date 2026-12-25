import { useState } from "react";

export function useIgnoredAlerts(setAcceptError) {
  const onError = typeof setAcceptError === "function" ? setAcceptError : (() => {});
  const [ignoredAlerts, setIgnoredAlerts] = useState([]);
  const [isLoadingIgnored, setIsLoadingIgnored] = useState(false);
  const [isUnignoring, setIsUnignoring] = useState(null);

  const loadIgnoredAlerts = async () => {
    try {
      setIsLoadingIgnored(true);
      onError("");

      const response = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_ignored_alerts",
        }),
      });

      const data = await response.json();
      if (!data.success) {
        onError(`Failed to load ignored alerts: ${data.error || "Unknown error"}`);
        return;
      }

      setIgnoredAlerts(data.ignoredAlerts || []);
    } catch (err) {
      onError(`Error: ${err.message}`);
    } finally {
      setIsLoadingIgnored(false);
    }
  };

  const unignoreAlert = async (fingerprintHash, { beforeRemove = undefined } = {}) => {
    try {
      setIsUnignoring(fingerprintHash);
      onError("");

      const response = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unignore_alert",
          fingerprintHash,
        }),
      });

      const data = await response.json();
      if (!data.success) {
        onError(`Failed to un-ignore alert: ${data.error || "Unknown error"}`);
        return false;
      }

      if (typeof beforeRemove === "function") {
        await beforeRemove();
      }

      // Remove from local list
      setIgnoredAlerts(prev => prev.filter(a => a.fingerprintHash !== fingerprintHash));
      return true;
    } catch (err) {
      onError(`Error: ${err.message}`);
      return false;
    } finally {
      setIsUnignoring(null);
    }
  };

  return {
    ignoredAlerts,
    isLoadingIgnored,
    isUnignoring,
    loadIgnoredAlerts,
    unignoreAlert
  };
}