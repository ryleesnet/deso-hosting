"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { apiFetch } from "@/lib/api-client";

export function useVpsCreationEnabled() {
  const { user, loading: authLoading } = useAuth();
  const [creationEnabled, setCreationEnabled] = useState(true);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;
    setLoaded(false);
    const request = user
      ? apiFetch("/api/vps-availability").catch(() =>
          fetch("/api/vps-availability")
        )
      : fetch("/api/vps-availability");
    void Promise.resolve(request)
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
  }, [user, authLoading]);

  return { creationEnabled, loaded };
}
