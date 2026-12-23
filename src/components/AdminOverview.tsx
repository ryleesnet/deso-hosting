"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { AdminPageHeader, AdminStatCard } from "@/components/AdminUi";
import type { AdminTabId } from "@/components/AdminSectionNav";

type OverviewOrder = {
  status: string;
  billing?: { subscriptionStatus?: string } | null;
};

type OverviewIp = { status: string };

type OverviewService = { active: boolean; testing?: boolean };

export type AdminOverviewFilters = {
  orderStatus?: string;
  ipStatus?: string;
  catalogueFilter?: "" | "public" | "testing" | "inactive";
};

export function AdminOverview({
  orders,
  publicIps,
  services,
  onGo,
}: {
  orders: OverviewOrder[];
  publicIps: OverviewIp[];
  services: OverviewService[];
  onGo: (tab: AdminTabId, extra?: string, filters?: AdminOverviewFilters) => void;
}) {
  const [akauntingOpen, setAkauntingOpen] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void apiFetch("/api/admin/accounting")
      .then(async (r) => {
        const data = (await r.json().catch(() => ({}))) as { openCount?: number };
        if (!cancelled && r.ok && typeof data.openCount === "number") {
          setAkauntingOpen(data.openCount);
        }
      })
      .catch(() => {
        if (!cancelled) setAkauntingOpen(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const liveOrders = orders.filter((o) => o.status !== "cancelled");
  const active = liveOrders.filter((o) => o.status === "active").length;
  const pending = liveOrders.filter(
    (o) => o.status === "pending" || o.status === "provisioning"
  ).length;
  const suspended = liveOrders.filter((o) => o.status === "suspended").length;
  const pastDue = liveOrders.filter(
    (o) => o.billing?.subscriptionStatus === "past_due"
  ).length;
  const availableIps = publicIps.filter((ip) => ip.status === "available").length;
  const assignedIps = publicIps.filter((ip) => ip.status === "assigned").length;
  const publicPlans = services.filter((s) => s.active && !s.testing).length;
  const cancelled = orders.filter((o) => o.status === "cancelled").length;

  const attention = [
    pending > 0
      ? {
          title: `${pending} order${pending === 1 ? "" : "s"} waiting to provision`,
          action: () => onGo("orders", undefined, { orderStatus: "needs_provision" }),
        }
      : null,
    pastDue > 0
      ? {
          title: `${pastDue} subscription${pastDue === 1 ? "" : "s"} past due`,
          action: () => onGo("orders", undefined, { orderStatus: "past_due" }),
        }
      : null,
    (akauntingOpen ?? 0) > 0
      ? {
          title: `${akauntingOpen} payment${akauntingOpen === 1 ? "" : "s"} to enter in Akaunting`,
          action: () => onGo("billing"),
        }
      : null,
    availableIps === 0 && publicIps.length > 0
      ? {
          title: "Public IP pool has no available addresses",
          action: () => onGo("infra", "ips", { ipStatus: "available" }),
        }
      : null,
  ].filter(Boolean) as { title: string; action: () => void }[];

  return (
    <div>
      <AdminPageHeader
        title="Overview"
        description="A snapshot of orders, billing, catalogue, and host capacity. Jump into a section to take action."
      />

      <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <AdminStatCard
          label="Active VPS"
          value={active}
          hint={`${liveOrders.length} live orders`}
          tone="accent"
          onClick={() => onGo("orders", undefined, { orderStatus: "active" })}
        />
        <AdminStatCard
          label="Needs provision"
          value={pending}
          hint="Pending or provisioning"
          tone={pending > 0 ? "warn" : "default"}
          onClick={() => onGo("orders", undefined, { orderStatus: "needs_provision" })}
        />
        <AdminStatCard
          label="Past due"
          value={pastDue}
          hint={`${suspended} suspended`}
          tone={pastDue > 0 ? "danger" : "default"}
          onClick={() => onGo("orders", undefined, { orderStatus: "past_due" })}
        />
        <AdminStatCard
          label="Akaunting queue"
          value={akauntingOpen ?? "—"}
          hint="Payments waiting to enter"
          tone={(akauntingOpen ?? 0) > 0 ? "warn" : "default"}
          onClick={() => onGo("billing")}
        />
        <AdminStatCard
          label="Public plans"
          value={publicPlans}
          hint={`${services.length} catalogue SKUs`}
          onClick={() => onGo("catalogue", undefined, { catalogueFilter: "public" })}
        />
        <AdminStatCard
          label="Available IPs"
          value={availableIps}
          hint={`${assignedIps} assigned · ${publicIps.length} total`}
          tone={availableIps === 0 && publicIps.length > 0 ? "danger" : "default"}
          onClick={() => onGo("infra", "ips", { ipStatus: "available" })}
        />
        <AdminStatCard
          label="Suspended"
          value={suspended}
          hint="Powered off until resume or payment"
          onClick={() => onGo("orders", undefined, { orderStatus: "suspended" })}
        />
        <AdminStatCard
          label="Cancelled"
          value={cancelled}
          hint="Hidden from the default orders list"
          onClick={() => onGo("orders", undefined, { orderStatus: "cancelled" })}
        />
      </div>

      <div className="mt-8 grid gap-4 lg:grid-cols-2">
        <section className="rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/50 p-5">
          <h3 className="text-sm font-semibold">Needs attention</h3>
          {attention.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--muted)]">
              Nothing urgent. Orders, billing, and the IP pool look clear.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {attention.map((item) => (
                <li key={item.title}>
                  <button
                    type="button"
                    onClick={item.action}
                    className="flex w-full items-center justify-between rounded-xl border border-[var(--card-border)] bg-[var(--background)]/40 px-3 py-2.5 text-left text-sm hover:border-[var(--accent)]/40"
                  >
                    <span>{item.title}</span>
                    <span className="text-xs text-[var(--accent)]">Open</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/50 p-5">
          <h3 className="text-sm font-semibold">Quick actions</h3>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {[
              {
                label: "Review orders",
                action: () => onGo("orders", undefined, { orderStatus: "active" }),
              },
              {
                label: "Import existing VM",
                action: () => onGo("orders", "import"),
              },
              { label: "Enter payments", action: () => onGo("billing") },
              {
                label: "Edit catalogue",
                action: () => onGo("catalogue", undefined, { catalogueFilter: "" }),
              },
              { label: "Host settings", action: () => onGo("infra", "proxmox") },
              { label: "Payment settings", action: () => onGo("system", "payments") },
              { label: "View logs", action: () => onGo("system") },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={item.action}
                className="rounded-xl border border-[var(--card-border)] bg-[var(--background)]/40 px-3 py-2.5 text-left text-sm hover:border-[var(--accent)]/40"
              >
                {item.label}
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
