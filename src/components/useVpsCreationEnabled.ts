"use client";

import { useEffect, useState } from "react";

export function useVpsCreationEnabled() {
  const [creationEnabled, setCreationEnabled] = useState(true);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/vps-availability")
      .then((r) => r.json())
      .then((data: { creationEnabled?: boolean }) => {
        if (cancelled) return;
        setCreationEnabled(data.creationEnabled !== false);
      })
      .catch(() => {
        if (!cancelled) setCreationEnabled(true);
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { creationEnabled, loaded };
}
