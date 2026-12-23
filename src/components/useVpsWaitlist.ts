"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { apiFetch } from "@/lib/api-client";

export type VpsWaitlistEntry = {
  id: string;
  userId: string;
  serviceId: string;
  status: "waiting" | "ready" | "cancelled" | "fulfilled";
  address?: string;
  createdAt: string;
};

export type VpsWaitlistView = {
  entry: VpsWaitlistEntry | null;
  queuePosition: number | null;
  serviceName: string | null;
  continuePath: string | null;
};

export function useVpsWaitlist() {
  const { user, loading: authLoading } = useAuth();
  const [view, setView] = useState<VpsWaitlistView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (!user) {
      setView(null);
      setLoaded(true);
      return;
    }
    try {
      const res = await apiFetch("/api/vps-waitlist");
      const data = (await res.json().catch(() => ({}))) as VpsWaitlistView & {
        error?: string;
      };
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : "Could not load hold");
        return;
      }
      setView({
        entry: data.entry ?? null,
        queuePosition: data.queuePosition ?? null,
        serviceName: data.serviceName ?? null,
        continuePath: data.continuePath ?? null,
      });
      setError(null);
    } catch {
      setError("Could not load hold");
    } finally {
      setLoaded(true);
    }
  }, [user]);

  useEffect(() => {
    if (authLoading) return;
    void reload();
    const onChange = () => {
      void reload();
    };
    window.addEventListener("vps-waitlist-changed", onChange);
    const timer = window.setInterval(() => {
      void reload();
    }, 15000);
    return () => {
      window.removeEventListener("vps-waitlist-changed", onChange);
      window.clearInterval(timer);
    };
  }, [authLoading, reload]);

  const join = useCallback(
    async (serviceId: string) => {
      setBusy(true);
      setError(null);
      try {
        const res = await apiFetch("/api/vps-waitlist", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ serviceId }),
        });
        const data = (await res.json().catch(() => ({}))) as VpsWaitlistView & {
          error?: string;
        };
        if (!res.ok) {
          setError(typeof data.error === "string" ? data.error : "Could not hold that plan");
          return false;
        }
        setView({
          entry: data.entry ?? null,
          queuePosition: data.queuePosition ?? null,
          serviceName: data.serviceName ?? null,
          continuePath: data.continuePath ?? null,
        });
        window.dispatchEvent(new Event("vps-waitlist-changed"));
        return true;
      } catch {
        setError("Could not hold that plan");
        return false;
      } finally {
        setBusy(false);
      }
    },
    []
  );

  const leave = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch("/api/vps-waitlist", { method: "DELETE" });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : "Could not leave the hold queue");
        return false;
      }
      setView({
        entry: null,
        queuePosition: null,
        serviceName: null,
        continuePath: null,
      });
      window.dispatchEvent(new Event("vps-waitlist-changed"));
      return true;
    } catch {
      setError("Could not leave the hold queue");
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  return { view, loaded, error, busy, reload, join, leave };
}
