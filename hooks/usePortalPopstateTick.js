import { useEffect, useState } from "react";

export function usePortalPopstateTick() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onPopState = () => setTick((t) => t + 1);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  return tick;
}
