"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import Link from "next/link";
import { formatDesoDisplay } from "@/lib/deso";
import { formatUsdCents } from "@/lib/pricing";
import { apiFetch } from "@/lib/api-client";
import { useVpsCreationEnabled } from "@/components/useVpsCreationEnabled";
import { VpsCapacityNotice } from "@/components/VpsCapacityNotice";
import { useVpsWaitlist } from "@/components/useVpsWaitlist";

interface VPSService {
  id: string;
  name: string;
  description: string;
  vcpu: number;
  ram: number;
  storage: number;
  priceUsdCents: number;
  pricePreviewNanos?: number;
  priceNanos?: number;
  active: boolean;
  /** Admin-only plan; only surfaced to admins by the API. */
  testing?: boolean;
}

export default function ServicesPage() {
  const { user } = useAuth();
  const { creationEnabled } = useVpsCreationEnabled();
  const waitlist = useVpsWaitlist();
  const [services, setServices] = useState<VPSService[]>([]);
  const [loading, setLoading] = useState(true);
  const holding = Boolean(waitlist.view?.entry);

  useEffect(() => {
    // Logged-in requests go through apiFetch so the JWT is attached — that's
    // how the server knows the caller is an admin and includes admin-only
    // plans (testing / inactive). Anonymous visitors fall back to plain fetch.
    const request = user
      ? apiFetch("/api/services").catch(() => fetch("/api/services"))
      : fetch("/api/services");
    Promise.resolve(request)
      .then((r) => r.json())
      .then(setServices)
      .finally(() => setLoading(false));
  }, [user]);

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-16 lg:px-8">
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-64 animate-pulse rounded-2xl bg-[var(--card)]"
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-16 lg:px-8">
      <h1 className="text-2xl font-bold sm:text-3xl">VPS Plans</h1>
      <p className="mt-2 text-[var(--muted)]">
        Prices are listed in USD. Pay at checkout with DeSo (converted at the
        live rate), dUSDC (USD-pegged), or PayPal.
      </p>
      {!creationEnabled ? <VpsCapacityNotice className="mt-6" /> : null}
      {waitlist.error ? (
        <p className="mt-4 text-sm text-red-400" role="alert">
          {waitlist.error}
        </p>
      ) : null}

      <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {services.length === 0 ? (
          <p className="col-span-full text-center text-[var(--muted)]">
            No plans available yet. Check back soon!
          </p>
        ) : (
          services.map((s) => {
            const previewNanos = s.pricePreviewNanos ?? s.priceNanos ?? 0;
            return (
            <div
              key={s.id}
              className={`flex flex-col rounded-2xl border border-[var(--card-border)] bg-[var(--card)] p-6 transition ${
                creationEnabled || user
                  ? "hover:border-[var(--accent)]/50"
                  : "opacity-60"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xl font-semibold">{s.name}</h3>
                {s.testing && (
                  <span
                    className="rounded-full border border-purple-500/40 bg-purple-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-purple-200"
                    title="Testing plan — hidden from non-admin users."
                  >
                    Testing · admins only
                  </span>
                )}
                {!s.active && (
                  <span className="rounded-full border border-[var(--card-border)] bg-[var(--background)]/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                    Inactive
                  </span>
                )}
              </div>
              <p className="mt-2 flex-1 text-sm text-[var(--muted)]">
                {s.description}
              </p>
              <ul className="mt-4 space-y-2 text-sm">
                <li>{s.vcpu} vCPU</li>
                <li>{s.ram / 1024} GB Memory</li>
                <li>{s.storage} GB SSD</li>
              </ul>
              <div className="mt-6 flex flex-col gap-0.5">
                <div className="flex items-baseline gap-1">
                  <span className="text-2xl font-bold text-[var(--accent)]">
                    {formatUsdCents(s.priceUsdCents)}
                  </span>
                  <span className="text-[var(--muted)]">/mo</span>
                </div>
                <span className="text-sm text-[var(--muted)]">
                  ≈ {formatDesoDisplay(previewNanos)} DESO/mo at current rate
                </span>
              </div>
              {user ? (
                creationEnabled ? (
                  <Link
                    href={`/services/${s.id}/order`}
                    className="mt-4 block rounded-lg bg-[var(--accent)] py-2.5 text-center font-medium text-[var(--background)] transition hover:bg-[var(--accent-muted)]"
                  >
                    Order Now
                  </Link>
                ) : holding ? (
                  <span
                    aria-disabled="true"
                    className="mt-4 block cursor-not-allowed rounded-lg border border-[var(--card-border)] py-2.5 text-center font-medium text-[var(--muted)]"
                  >
                    {waitlist.view?.entry?.serviceId === s.id
                      ? "Holding this plan"
                      : "Hold in progress"}
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={waitlist.busy}
                    onClick={() => void waitlist.join(s.id)}
                    className="mt-4 block w-full rounded-lg bg-[var(--accent)] py-2.5 text-center font-medium text-[var(--background)] transition hover:bg-[var(--accent-muted)] disabled:opacity-50"
                  >
                    {waitlist.busy ? "Holding…" : "Hold this plan"}
                  </button>
                )
              ) : (
                <p className="mt-4 text-center text-sm text-[var(--muted)]">
                  <Link href="/" className="text-[var(--accent)] hover:underline">
                    Login with DeSo
                  </Link>{" "}
                  to order
                </p>
              )}
            </div>
          );
          })
        )}
      </div>
    </div>
  );
}
