"use client";

export const ADMIN_TABS = [
  { id: "overview", label: "Overview" },
  { id: "orders", label: "Orders" },
  { id: "billing", label: "Billing" },
  { id: "catalogue", label: "Catalogue" },
  { id: "infra", label: "Infrastructure" },
  { id: "system", label: "System" },
] as const;

export type AdminTabId = (typeof ADMIN_TABS)[number]["id"];

export type AdminOrdersView = "list" | "import";
export type AdminInfraView = "images" | "proxmox" | "ips";
export type AdminSystemView = "logs" | "admins" | "payments";

export type AdminRoute = {
  tab: AdminTabId;
  ordersView: AdminOrdersView;
  infraView: AdminInfraView;
  systemView: AdminSystemView;
};

const DEFAULT_ROUTE: AdminRoute = {
  tab: "overview",
  ordersView: "list",
  infraView: "images",
  systemView: "logs",
};

const LEGACY_HASH: Record<string, Partial<AdminRoute>> = {
  "admin-accounting": { tab: "billing" },
  "admin-orders": { tab: "orders", ordersView: "list" },
  "admin-import": { tab: "orders", ordersView: "import" },
  "admin-services": { tab: "catalogue" },
  "admin-host": { tab: "infra", infraView: "images" },
  "admin-ips": { tab: "infra", infraView: "ips" },
  "admin-logs": { tab: "system", systemView: "logs" },
  "admin-admins": { tab: "system", systemView: "admins" },
  "admin-payments": { tab: "system", systemView: "payments" },
};

export function parseAdminHash(hash: string): AdminRoute {
  const raw = hash.replace(/^#/, "").trim();
  if (!raw) return DEFAULT_ROUTE;
  const legacy = LEGACY_HASH[raw];
  if (legacy) return { ...DEFAULT_ROUTE, ...legacy };

  const [tabPart, subPart] = raw.split("/");
  const tab = ADMIN_TABS.some((t) => t.id === tabPart)
    ? (tabPart as AdminTabId)
    : DEFAULT_ROUTE.tab;

  const next: AdminRoute = { ...DEFAULT_ROUTE, tab };
  if (tab === "orders" && (subPart === "import" || subPart === "list")) {
    next.ordersView = subPart;
  }
  if (tab === "infra" && (subPart === "images" || subPart === "proxmox" || subPart === "ips")) {
    next.infraView = subPart;
  }
  if (
    tab === "system" &&
    (subPart === "logs" || subPart === "admins" || subPart === "payments")
  ) {
    next.systemView = subPart;
  }
  return next;
}

export function adminHashFor(route: AdminRoute): string {
  if (route.tab === "orders" && route.ordersView === "import") return "#orders/import";
  if (route.tab === "infra" && route.infraView !== "images") return `#infra/${route.infraView}`;
  if (route.tab === "system" && route.systemView !== "logs") return `#system/${route.systemView}`;
  if (route.tab === "overview") return "#overview";
  return `#${route.tab}`;
}

export function AdminSectionNav({
  tab,
  onTabChange,
  badges,
}: {
  tab: AdminTabId;
  onTabChange: (tab: AdminTabId) => void;
  badges?: Partial<Record<AdminTabId, number>>;
}) {
  return (
    <nav
      aria-label="Admin sections"
      className="sticky top-[7.25rem] z-30 -mx-4 mt-6 border-b border-[var(--card-border)] bg-[var(--background)]/95 px-4 py-2 backdrop-blur md:top-16 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8"
    >
      <div
        role="tablist"
        className="flex gap-1 overflow-x-auto pb-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {ADMIN_TABS.map(({ id, label }) => {
          const selected = tab === id;
          const badge = badges?.[id];
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onTabChange(id)}
              className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${
                selected
                  ? "bg-[var(--accent)] text-[var(--background)]"
                  : "text-[var(--muted)] hover:bg-[var(--card)] hover:text-[var(--foreground)]"
              }`}
            >
              {label}
              {typeof badge === "number" && badge > 0 ? (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                    selected
                      ? "bg-[var(--background)]/20 text-[var(--background)]"
                      : "bg-amber-500/15 text-amber-300"
                  }`}
                >
                  {badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
