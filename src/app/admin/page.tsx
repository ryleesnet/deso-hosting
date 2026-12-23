"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { useAuth } from "@/contexts/AuthContext";
import Link from "next/link";
import { ServiceForm } from "@/components/ServiceForm";
import { DeleteVpsConfirmationDialog } from "@/components/DeleteVpsConfirmationDialog";
import { OsTemplatesAdminPanel } from "@/components/OsTemplatesAdminPanel";
import { ProxmoxHostConfigPanel } from "@/components/ProxmoxHostConfigPanel";
import {
  AdminSectionNav,
  adminHashFor,
  parseAdminHash,
  type AdminInfraView,
  type AdminOrdersView,
  type AdminSystemView,
  type AdminTabId,
} from "@/components/AdminSectionNav";
import { AdminsAdminPanel } from "@/components/AdminsAdminPanel";
import { AdminLogsPanel } from "@/components/AdminLogsPanel";
import { AdminPaymentSettingsPanel } from "@/components/AdminPaymentSettingsPanel";
import { AdminAccountingPanel } from "@/components/AdminAccountingPanel";
import { AdminOverview } from "@/components/AdminOverview";
import {
  ADMIN_FIELD,
  ADMIN_FIELD_SM,
  AdminAlert,
  AdminMenu,
  AdminMenuItem,
  AdminPageHeader,
  AdminRadioGroup,
  AdminStatusPill,
  AdminSubnav,
} from "@/components/AdminUi";
import { formatDesoDisplay } from "@/lib/deso";
import { formatUsdCents } from "@/lib/pricing";
import { apiFetch } from "@/lib/api-client";
import type { Order, VPSService } from "@/lib/db";

/** Enriched row from `/api/orders?as=all`. */
type AdminOrderBilling = {
  subscriptionId: string;
  lastPaymentAt: string;
  nextPaymentAt: string;
  subscriptionStatus: string;
  daysRemainingInCycle: number;
};

type AdminOrder = Order & {
  billing?: AdminOrderBilling | null;
  desoUsername?: string | null;
};

function fmtDesoUsernameLabel(username?: string | null): string | null {
  if (!username?.trim()) return null;
  const t = username.trim().replace(/^@/, "");
  return t ? `@${t}` : null;
}

function fmtAdminBillingDate(iso?: string | null): string {
  if (!iso?.trim()) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const yyyy = d.getUTCFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

function todayDateInputValue(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Enriched row from `/api/admin/services` (DeSo preview computed server-side). */
type AdminListedService = VPSService & { pricePreviewNanos?: number };

interface PublicIpRecord {
  address: string;
  status: string;
  userId?: string;
  reservedForUserId?: string;
  checkoutHold?: boolean;
  checkoutHoldExpiresAt?: string;
  orderId?: string;
  vmid?: number;
  node?: string;
}

function ipIsHeldForUser(ip: PublicIpRecord): boolean {
  return Boolean(ip.reservedForUserId?.trim());
}

function ipIsUnusedUserHold(ip: PublicIpRecord): boolean {
  return ipIsHeldForUser(ip) && !ip.orderId?.trim() && ip.status !== "assigned";
}

function ipIsInfraReserved(ip: PublicIpRecord): boolean {
  return ip.status === "reserved" && !ipIsHeldForUser(ip);
}

export default function AdminPage() {
  const { user, isAdmin } = useAuth();
  const [services, setServices] = useState<AdminListedService[]>([]);
  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [publicIps, setPublicIps] = useState<PublicIpRecord[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editingIp, setEditingIp] = useState<string | null>(null);
  const [ipDraft, setIpDraft] = useState<{
    status: string;
    orderId: string;
    userId: string;
    vmid: string;
  } | null>(null);
  const [ipSaving, setIpSaving] = useState<string | null>(null);
  const [publicIpError, setPublicIpError] = useState<string | null>(null);
  const [ipListRefreshing, setIpListRefreshing] = useState(false);
  const [ipFilterStatus, setIpFilterStatus] = useState<string>("");
  const [ipFilterUserId, setIpFilterUserId] = useState("");
  const [ipFilterAddress, setIpFilterAddress] = useState("");
  const [ipFilterOrderId, setIpFilterOrderId] = useState("");
  const [ipFilterVmid, setIpFilterVmid] = useState("");
  const [reserveIpAddress, setReserveIpAddress] = useState("");
  const [reserveUserId, setReserveUserId] = useState("");
  const [reserveSaving, setReserveSaving] = useState(false);
  const [adminHoldQueue, setAdminHoldQueue] = useState<
    { id: string; userId: string; status: string; address?: string; createdAt: string }[]
  >([]);
  const [userWaitlist, setUserWaitlist] = useState<
    {
      id: string;
      userId: string;
      serviceId: string;
      serviceName?: string;
      status: string;
      address?: string;
      createdAt: string;
    }[]
  >([]);

  const [orderFilterUserId, setOrderFilterUserId] = useState("");
  const [orderFilterVmid, setOrderFilterVmid] = useState("");
  const [orderFilterPublicIp, setOrderFilterPublicIp] = useState("");
  const [orderFilterNode, setOrderFilterNode] = useState("");
  /** "active" is the default; "all" includes cancelled; else exact status or a named group */
  const [orderFilterStatus, setOrderFilterStatus] = useState<string>("active");
  const [adminTab, setAdminTab] = useState<AdminTabId>("overview");
  const [ordersView, setOrdersView] = useState<AdminOrdersView>("list");
  const [infraView, setInfraView] = useState<AdminInfraView>("images");
  const [systemView, setSystemView] = useState<AdminSystemView>("logs");
  const [catalogueFilter, setCatalogueFilter] = useState<
    "" | "public" | "testing" | "inactive"
  >("");
  const [akauntingOpen, setAkauntingOpen] = useState(0);
  const [orderCopyToast, setOrderCopyToast] = useState<{
    message: string;
    x: number;
    y: number;
    isError: boolean;
  } | null>(null);
  const orderClipboardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const adminDeleteOrderRef = useRef<string | null>(null);
  const adminDeleteDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    return () => {
      if (orderClipboardTimerRef.current) {
        clearTimeout(orderClipboardTimerRef.current);
      }
    };
  }, []);

  function showOrderCopyToast(
    message: string,
    clientX: number,
    clientY: number,
    isError: boolean
  ) {
    if (orderClipboardTimerRef.current) {
      clearTimeout(orderClipboardTimerRef.current);
    }
    setOrderCopyToast({ message, x: clientX, y: clientY, isError });
    orderClipboardTimerRef.current = setTimeout(() => {
      setOrderCopyToast(null);
      orderClipboardTimerRef.current = null;
    }, 1800);
  }

  async function copyOrderAdminField(
    text: string,
    flashLabel: string,
    e: MouseEvent<HTMLButtonElement>
  ) {
    const t = text.trim();
    if (!t) return;
    const { clientX, clientY } = e;
    try {
      await navigator.clipboard.writeText(t);
      showOrderCopyToast(`Copied ${flashLabel}`, clientX, clientY, false);
    } catch {
      showOrderCopyToast(
        "Copy failed — check browser permissions",
        clientX,
        clientY,
        true
      );
    }
  }

  const filteredOrders = useMemo(() => {
    return orders.filter((o) => {
      if (orderFilterStatus === "past_due") {
        if (o.status === "cancelled") return false;
        if (o.billing?.subscriptionStatus !== "past_due") return false;
      } else if (orderFilterStatus === "needs_provision") {
        if (o.status !== "pending" && o.status !== "provisioning") return false;
      } else if (orderFilterStatus !== "all" && o.status !== orderFilterStatus) {
        return false;
      }

      const userQ = orderFilterUserId.trim().toLowerCase();
      if (userQ) {
        const q = userQ.replace(/^@/, "");
        const pkMatch = o.userId.toLowerCase().includes(q);
        const nameMatch = (o.desoUsername ?? "").toLowerCase().includes(q);
        if (!pkMatch && !nameMatch) return false;
      }

      const vmidQ = orderFilterVmid.trim();
      if (vmidQ) {
        const vmStr = o.vmid > 0 ? String(o.vmid) : "";
        if (!vmStr.includes(vmidQ)) return false;
      }

      const ipQ = orderFilterPublicIp.trim().toLowerCase();
      if (ipQ && !(o.publicIpv4 ?? "").toLowerCase().includes(ipQ)) {
        return false;
      }

      const nodeQ = orderFilterNode.trim().toLowerCase();
      if (nodeQ && !(o.node ?? "").toLowerCase().includes(nodeQ)) return false;

      return true;
    });
  }, [
    orders,
    orderFilterUserId,
    orderFilterVmid,
    orderFilterPublicIp,
    orderFilterNode,
    orderFilterStatus,
  ]);

  const orderFiltersActive =
    orderFilterStatus !== "active" ||
    !!orderFilterUserId.trim() ||
    !!orderFilterVmid.trim() ||
    !!orderFilterPublicIp.trim() ||
    !!orderFilterNode.trim();

  function clearOrderFilters() {
    setOrderFilterUserId("");
    setOrderFilterVmid("");
    setOrderFilterPublicIp("");
    setOrderFilterNode("");
    setOrderFilterStatus("active");
  }

  const orderStatusCounts = useMemo(() => {
    const counts = {
      all: orders.length,
      pending: 0,
      provisioning: 0,
      active: 0,
      suspended: 0,
      cancelled: 0,
    };
    for (const o of orders) {
      if (o.status === "pending") counts.pending += 1;
      else if (o.status === "provisioning") counts.provisioning += 1;
      else if (o.status === "active") counts.active += 1;
      else if (o.status === "suspended") counts.suspended += 1;
      else if (o.status === "cancelled") counts.cancelled += 1;
    }
    return counts;
  }, [orders]);

  const orderNodes = useMemo(() => {
    const nodes = new Set<string>();
    for (const o of orders) {
      const n = o.node?.trim();
      if (n) nodes.add(n);
    }
    return [...nodes].sort((a, b) => a.localeCompare(b));
  }, [orders]);

  const pastDueCount = useMemo(
    () =>
      orders.filter(
        (o) =>
          o.status !== "cancelled" && o.billing?.subscriptionStatus === "past_due"
      ).length,
    [orders]
  );

  const pendingProvisionCount = orderStatusCounts.pending + orderStatusCounts.provisioning;

  const filteredServices = useMemo(() => {
    return services.filter((s) => {
      if (catalogueFilter === "public") return s.active && !s.testing;
      if (catalogueFilter === "testing") return s.testing === true;
      if (catalogueFilter === "inactive") return !s.active;
      return true;
    });
  }, [services, catalogueFilter]);

  const reservablePublicIps = useMemo(() => {
    return publicIps.filter(
      (ip) => ip.status === "available" && !ip.orderId?.trim()
    );
  }, [publicIps]);

  const heldPublicIps = useMemo(
    () => publicIps.filter((ip) => ipIsHeldForUser(ip)),
    [publicIps]
  );

  const filteredPublicIps = useMemo(() => {
    return publicIps.filter((ip) => {
      if (ipFilterStatus === "held") {
        if (!ipIsHeldForUser(ip)) return false;
      } else if (ipFilterStatus === "reserved") {
        if (!ipIsInfraReserved(ip)) return false;
      } else if (ipFilterStatus && ip.status !== ipFilterStatus) {
        return false;
      }

      const addrQ = ipFilterAddress.trim().toLowerCase();
      if (addrQ && !(ip.address ?? "").toLowerCase().includes(addrQ)) {
        return false;
      }

      const orderQ = ipFilterOrderId.trim().toLowerCase();
      if (orderQ && !(ip.orderId ?? "").toLowerCase().includes(orderQ)) {
        return false;
      }

      const vmidQ = ipFilterVmid.trim();
      if (vmidQ) {
        const vmStr =
          ip.vmid != null && ip.vmid > 0 ? String(ip.vmid) : "";
        if (!vmStr.includes(vmidQ)) return false;
      }

      const userQ = ipFilterUserId.trim();
      if (userQ) {
        const uid = (ip.userId ?? "").toLowerCase();
        const held = (ip.reservedForUserId ?? "").toLowerCase();
        const q = userQ.toLowerCase();
        if (!uid.includes(q) && !held.includes(q)) return false;
      }
      return true;
    });
  }, [
    publicIps,
    ipFilterStatus,
    ipFilterUserId,
    ipFilterAddress,
    ipFilterOrderId,
    ipFilterVmid,
  ]);

  const ipFiltersActive =
    !!ipFilterStatus ||
    !!ipFilterUserId.trim() ||
    !!ipFilterAddress.trim() ||
    !!ipFilterOrderId.trim() ||
    !!ipFilterVmid.trim();

  function clearIpFilters() {
    setIpFilterStatus("");
    setIpFilterUserId("");
    setIpFilterAddress("");
    setIpFilterOrderId("");
    setIpFilterVmid("");
  }

  async function reloadPublicIps() {
    if (!user || !isAdmin) return;
    setIpListRefreshing(true);
    setPublicIpError(null);
    try {
      const r = await apiFetch(`/api/admin/public-ips`);
      const data = await r.json().catch(() => []);
      if (!r.ok) {
        setPublicIpError(
          typeof data.error === "string" ? data.error : "Could not load public IPs"
        );
        return;
      }
      setPublicIps(Array.isArray(data) ? (data as PublicIpRecord[]) : []);
      await reloadIpHolds();
    } finally {
      setIpListRefreshing(false);
    }
  }

  async function reloadIpHolds() {
    if (!user || !isAdmin) return;
    try {
      const r = await apiFetch(`/api/admin/ip-holds`);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return;
      setAdminHoldQueue(Array.isArray(data.reservations) ? data.reservations : []);
      setUserWaitlist(Array.isArray(data.waitlist) ? data.waitlist : []);
    } catch {
      /* list is optional on the IP page */
    }
  }

  const loadData = useCallback(() => {
    if (!user || !isAdmin) return;
    Promise.all([
      apiFetch(`/api/services?all=true`).then((r) => r.json()),
      apiFetch(`/api/orders?as=all`).then((r) => r.json()),
      apiFetch(`/api/admin/public-ips`).then(
        async (r) => {
          const data = await r.json().catch(() => []);
          if (!r.ok) return [];
          return Array.isArray(data) ? data : [];
        }
      ),
      apiFetch(`/api/admin/ip-holds`).then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return { reservations: [], waitlist: [] };
        return data as {
          reservations?: typeof adminHoldQueue;
          waitlist?: typeof userWaitlist;
        };
      }),
    ]).then(([svc, ord, ips, holds]) => {
      setServices(Array.isArray(svc) ? svc : []);
      setOrders(Array.isArray(ord) ? ord : []);
      setPublicIps(ips as PublicIpRecord[]);
      setAdminHoldQueue(Array.isArray(holds.reservations) ? holds.reservations : []);
      setUserWaitlist(Array.isArray(holds.waitlist) ? holds.waitlist : []);
    }).catch((err) => {
      console.error("[admin] loadData failed", err);
    }).finally(() => setLoading(false));
  }, [user, isAdmin]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    const applyHash = () => {
      const parsed = parseAdminHash(window.location.hash);
      setAdminTab(parsed.tab);
      setOrdersView(parsed.ordersView);
      setInfraView(parsed.infraView);
      setSystemView(parsed.systemView);
    };
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  useEffect(() => {
    if (!user || !isAdmin) return;
    let cancelled = false;
    void apiFetch("/api/admin/accounting")
      .then(async (r) => {
        const data = (await r.json().catch(() => ({}))) as { openCount?: number };
        if (!cancelled && r.ok && typeof data.openCount === "number") {
          setAkauntingOpen(data.openCount);
        }
      })
      .catch(() => {
        /* badge is optional */
      });
    return () => {
      cancelled = true;
    };
  }, [user, isAdmin]);

  function goAdmin(
    tab: AdminTabId,
    extra?: string,
    filters?: {
      orderStatus?: string;
      ipStatus?: string;
      catalogueFilter?: "" | "public" | "testing" | "inactive";
    }
  ) {
    const next = {
      tab,
      ordersView: (tab === "orders" && extra === "import" ? "import" : "list") as AdminOrdersView,
      infraView: (tab === "infra" && (extra === "proxmox" || extra === "ips" || extra === "images")
        ? extra
        : "images") as AdminInfraView,
      systemView: (tab === "system" && extra === "admins"
        ? "admins"
        : tab === "system" && extra === "payments"
          ? "payments"
          : "logs") as AdminSystemView,
    };
    setAdminTab(next.tab);
    setOrdersView(next.ordersView);
    setInfraView(next.infraView);
    setSystemView(next.systemView);
    if (filters?.orderStatus !== undefined) {
      setOrderFilterStatus(filters.orderStatus);
      setOrderFilterUserId("");
      setOrderFilterVmid("");
      setOrderFilterPublicIp("");
      setOrderFilterNode("");
    }
    if (filters?.ipStatus !== undefined) {
      setIpFilterStatus(filters.ipStatus);
      setIpFilterUserId("");
      setIpFilterAddress("");
      setIpFilterOrderId("");
      setIpFilterVmid("");
    }
    if (filters?.catalogueFilter !== undefined) {
      setCatalogueFilter(filters.catalogueFilter);
    }
    const hash = adminHashFor(next);
    if (window.location.hash !== hash) {
      history.replaceState(null, "", hash);
    }
  }

  async function handleDelete(id: string) {
    if (!user || !confirm("Delete this service?")) return;
    await apiFetch(`/api/services/${id}`, {
      method: "DELETE",
    });
    loadData();
  }

  const [provisioning, setProvisioning] = useState<string | null>(null);
  const [provisionVmid, setProvisionVmid] = useState<Record<string, string>>({});
  const [provisionNode, setProvisionNode] = useState<Record<string, string>>({});

  const [provisionError, setProvisionError] = useState<string | null>(null);
  const [orderSuspendBusy, setOrderSuspendBusy] = useState<string | null>(null);
  const paymentDialogRef = useRef<HTMLDialogElement>(null);
  const [paymentOrderId, setPaymentOrderId] = useState<string | null>(null);
  const [paymentDate, setPaymentDate] = useState(() => todayDateInputValue());
  const [paymentMonths, setPaymentMonths] = useState(1);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [notifyBusy, setNotifyBusy] = useState<string | null>(null);
  const [notifyError, setNotifyError] = useState<string | null>(null);

  function openPaymentDialog(orderId: string) {
    setPaymentOrderId(orderId);
    setPaymentDate(todayDateInputValue());
    setPaymentMonths(1);
    setPaymentError(null);
    paymentDialogRef.current?.showModal();
  }

  async function submitManualPayment() {
    if (!paymentOrderId) return;
    setPaymentError(null);
    setPaymentBusy(true);
    try {
      const res = await apiFetch(
        `/api/admin/orders/${paymentOrderId}/record-payment`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            lastPaymentAt: paymentDate.trim(),
            months: paymentMonths,
          }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      paymentDialogRef.current?.close();
      setPaymentOrderId(null);
      loadData();
    } catch (e) {
      setPaymentError(e instanceof Error ? e.message : "Failed to record payment");
    } finally {
      setPaymentBusy(false);
    }
  }

  async function handleNotifyPastDue(orderId: string) {
    setNotifyError(null);
    setNotifyBusy(orderId);
    try {
      const res = await apiFetch(
        `/api/admin/orders/${orderId}/notify-past-due`,
        { method: "POST" }
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
    } catch (e) {
      setNotifyError(
        e instanceof Error ? e.message : "Failed to send notification"
      );
    } finally {
      setNotifyBusy(null);
    }
  }

  /**
   * Admin action: full refund of the latest PayPal capture on this order.
   * Also cancels the PayPal subscription and destroys the VPS (parity with
   * a user-initiated cancel). The `PAYMENT.SALE.REFUNDED` webhook that
   * PayPal will fire is idempotent via `paypal_events`.
   */
  const [paypalRefundBusy, setPaypalRefundBusy] = useState<string | null>(null);
  const [paypalRefundError, setPaypalRefundError] = useState<string | null>(null);
  const [onchainRefundBusy, setOnchainRefundBusy] = useState<string | null>(null);
  const [onchainRefundError, setOnchainRefundError] = useState<string | null>(null);

  async function handlePaypalRefund(orderId: string) {
    if (
      !confirm(
        "Refund the most recent PayPal capture on this order, cancel the PayPal subscription, and destroy the VPS?\n\nThis cannot be undone."
      )
    ) {
      return;
    }
    setPaypalRefundError(null);
    setPaypalRefundBusy(orderId);
    try {
      const res = await apiFetch(
        `/api/admin/orders/${orderId}/paypal-refund`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reason: "Refund issued by administrator",
          }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        refund?: { amount?: string } | null;
      };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      alert(
        data.refund
          ? `Refunded $${data.refund.amount ?? "?"} via PayPal and cancelled the VPS.`
          : "PayPal subscription cancelled and VPS destroyed."
      );
      loadData();
    } catch (e) {
      setPaypalRefundError(
        e instanceof Error ? e.message : "PayPal refund failed"
      );
    } finally {
      setPaypalRefundBusy(null);
    }
  }

  /**
   * Admin action: refund the latest DeSo or dUSDC payment on this order and
   * destroy the VPS. If the payment-wallet seed is not configured, the admin
   * can send the refund from that wallet and paste the transaction hash.
   */
  async function handleOnchainRefund(order: AdminOrder) {
    const method =
      order.paymentToken === "DUSDC" ? "dUSDC" : "DeSo";
    setOnchainRefundError(null);
    setOnchainRefundBusy(order.id);
    try {
      const previewRes = await apiFetch(
        `/api/admin/refunds?orderId=${encodeURIComponent(order.id)}`
      );
      const previewData = (await previewRes.json().catch(() => ({}))) as {
        error?: string;
        preview?: {
          amountLabel?: string;
          token?: string;
          recipientPublicKey?: string;
          canAutoSend?: boolean;
          alreadyRefunded?: boolean;
          autoSendError?: string | null;
        };
      };
      if (!previewRes.ok) {
        throw new Error(previewData.error || `Request failed (${previewRes.status})`);
      }
      const preview = previewData.preview;
      if (!preview) throw new Error("Could not load refund details");
      if (preview.alreadyRefunded) {
        throw new Error("This payment has already been refunded");
      }
      const amount = preview.amountLabel || "the original amount";
      const tokenLabel = preview.token === "DUSDC" ? "dUSDC" : method;
      if (
        !confirm(
          `Refund ${amount} via ${tokenLabel} to the customer and destroy the VPS?\n\nThis cannot be undone.`
        )
      ) {
        return;
      }

      let refundTxHash: string | undefined;
      if (!preview.canAutoSend) {
        const pasted = prompt(
          `${preview.autoSendError || "Automatic refunds are not configured."}\n\nSend ${amount} from the hosting payment wallet to:\n${preview.recipientPublicKey}\n\nThen paste the refund transaction hash:`
        );
        if (!pasted?.trim()) return;
        refundTxHash = pasted.trim();
      }

      const res = await apiFetch("/api/admin/refunds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: order.id,
          cancelVps: true,
          refundTxHash,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        needsManualRefund?: boolean;
        preview?: { amountLabel?: string; recipientPublicKey?: string };
        refundTxHash?: string;
        cancelled?: boolean;
      };
      if (!res.ok && data.needsManualRefund) {
        const pasted = prompt(
          `${data.error || "Send the refund from the payment wallet."}\n\nSend ${data.preview?.amountLabel || amount} to:\n${data.preview?.recipientPublicKey || preview.recipientPublicKey}\n\nThen paste the refund transaction hash:`
        );
        if (!pasted?.trim()) return;
        const retry = await apiFetch("/api/admin/refunds", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderId: order.id,
            cancelVps: true,
            refundTxHash: pasted.trim(),
          }),
        });
        const retryData = (await retry.json().catch(() => ({}))) as {
          error?: string;
          refundTxHash?: string;
        };
        if (!retry.ok) {
          throw new Error(retryData.error || `Request failed (${retry.status})`);
        }
        alert(
          `Refunded ${amount} via ${tokenLabel}. Tx: ${retryData.refundTxHash || pasted.trim()}`
        );
        loadData();
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      alert(
        `Refunded ${amount} via ${tokenLabel}${
          data.cancelled ? " and cancelled the VPS" : ""
        }. Tx: ${data.refundTxHash || "?"}`
      );
      loadData();
    } catch (e) {
      setOnchainRefundError(
        e instanceof Error ? e.message : "Refund failed"
      );
    } finally {
      setOnchainRefundBusy(null);
    }
  }

  /** Import existing VM: link Firestore order + subscription without cloning. */
  const [importUserId, setImportUserId] = useState("");
  const [importServiceId, setImportServiceId] = useState("");
  const [importNode, setImportNode] = useState("");
  const [importVmid, setImportVmid] = useState("");
  const [importLastPayment, setImportLastPayment] = useState(() => {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  });
  const [importNextPayment, setImportNextPayment] = useState("");
  const [importPublicIp, setImportPublicIp] = useState("");
  const [importExtraDisks, setImportExtraDisks] = useState("");
  const [importLoginUser, setImportLoginUser] = useState("");
  const [importLoginPass, setImportLoginPass] = useState("");
  const [importSshKeys, setImportSshKeys] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{
    orderId: string;
    hints: string[];
  } | null>(null);

  useEffect(() => {
    if (importServiceId || !services.length) return;
    const first = services.find((s) => s.active);
    if (first) setImportServiceId(first.id);
  }, [services, importServiceId]);

  async function handleProvision(orderId: string) {
    if (!user) return;
    const vmid = parseInt(provisionVmid[orderId] || "0", 10);
    const node = provisionNode[orderId] || "";
    if (!vmid || !node) {
      setProvisionError("Enter VMID and Node");
      return;
    }
    setProvisionError(null);
    setProvisioning(orderId);
    try {
      const res = await apiFetch("/api/admin/provision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId,
          vmid,
          node,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        loadData();
        setProvisionVmid((p) => ({ ...p, [orderId]: "" }));
        setProvisionNode((p) => ({ ...p, [orderId]: "" }));
      } else {
        setProvisionError(data.details || data.error || "Provisioning failed");
      }
    } finally {
      setProvisioning(null);
    }
  }

  async function handleImportExistingVm(e: FormEvent) {
    e.preventDefault();
    if (!user) return;
    setImportErr(null);
    setImportResult(null);
    const vmid = parseInt(importVmid.trim(), 10);
    if (!importUserId.trim()) {
      setImportErr("Customer DeSo public key is required.");
      return;
    }
    if (!importServiceId) {
      setImportErr("Choose a service plan.");
      return;
    }
    if (!importNode.trim()) {
      setImportErr("Proxmox node is required.");
      return;
    }
    if (!Number.isFinite(vmid) || vmid <= 0) {
      setImportErr("VMID must be a positive number.");
      return;
    }
    if (!importLastPayment.trim()) {
      setImportErr("Last payment date is required.");
      return;
    }
    setImportBusy(true);
    try {
      const res = await apiFetch("/api/admin/import-existing-vm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: importUserId.trim(),
          serviceId: importServiceId,
          vmid,
          node: importNode.trim(),
          lastPaymentAt: importLastPayment.trim(),
          ...(importNextPayment.trim()
            ? { nextPaymentAt: importNextPayment.trim() }
            : {}),
          ...(importPublicIp.trim() ? { publicIpv4: importPublicIp.trim() } : {}),
          ...(importExtraDisks.trim()
            ? { extraDisksGb: importExtraDisks.trim() }
            : {}),
          ...(importLoginUser.trim()
            ? { vmLoginUsername: importLoginUser.trim() }
            : {}),
          ...(importLoginPass ? { vmLoginPassword: importLoginPass } : {}),
          ...(importSshKeys.trim()
            ? { cloudInitSshKeys: importSshKeys.trim() }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setImportErr(
          typeof data.error === "string" ? data.error : `Import failed (${res.status})`
        );
        return;
      }
      const hints: string[] = [];
      if (data.serviceInactive) {
        hints.push(
          "This service is marked inactive in the catalogue; consider activating it or picking another plan."
        );
      }
      if (importPublicIp.trim() && data.publicIpPoolLinked === false) {
        hints.push(
          "Public IP was saved on the order but no matching public_ips row was updated — assign the address in Public IPs below if you use the pool."
        );
      }
      setImportResult({
        orderId: String(data.orderId ?? ""),
        hints,
      });
      setImportUserId("");
      setImportVmid("");
      setImportNextPayment("");
      setImportPublicIp("");
      setImportExtraDisks("");
      setImportLoginUser("");
      setImportLoginPass("");
      setImportSshKeys("");
      loadData();
    } finally {
      setImportBusy(false);
    }
  }

  if (!user) {
    return (
      <div className="mx-auto max-w-7xl px-4 py-16 text-center">
        <p className="text-[var(--muted)]">Please log in.</p>
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="mx-auto max-w-7xl px-4 py-16 text-center">
        <p className="text-red-400">Admin access required.</p>
        <Link href="/dashboard" className="mt-4 inline-block text-[var(--accent)] hover:underline">
          Back to Dashboard
        </Link>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
        <div className="h-10 w-48 animate-pulse rounded-lg bg-[var(--card)]" />
        <div className="mt-6 h-12 animate-pulse rounded-xl bg-[var(--card)]" />
        <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-28 animate-pulse rounded-2xl bg-[var(--card)]" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[var(--accent)]">
            Control plane
          </p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight">Admin</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Orders, billing, catalogue, host settings, and access
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadData()}
          className="self-start rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-sm hover:bg-[var(--card)] sm:self-auto"
        >
          Refresh data
        </button>
      </div>

      <AdminSectionNav
        tab={adminTab}
        onTabChange={(tab) => goAdmin(tab)}
        badges={{
          orders: pendingProvisionCount + pastDueCount,
          billing: akauntingOpen,
        }}
      />

      <div className="mt-6">
        {adminTab === "overview" ? (
          <AdminOverview
            orders={orders}
            publicIps={publicIps}
            services={services}
            onGo={goAdmin}
          />
        ) : null}

        {adminTab === "orders" ? (
          <div>
            <AdminPageHeader
              title="Orders"
              description="Manage live VPS orders, record payments, and import machines that already exist in Proxmox."
            />
            <AdminSubnav
              value={ordersView}
              onChange={(view) => goAdmin("orders", view === "import" ? "import" : undefined)}
              items={[
                { id: "list", label: "All orders" },
                { id: "import", label: "Import existing VM" },
              ]}
            />

            {ordersView === "list" ? (
              <section id="admin-orders" className="mt-6">
                {provisionError ? (
                  <AdminAlert onDismiss={() => setProvisionError(null)}>{provisionError}</AdminAlert>
                ) : null}
                {notifyError ? (
                  <AdminAlert onDismiss={() => setNotifyError(null)}>{notifyError}</AdminAlert>
                ) : null}
                {paypalRefundError ? (
                  <AdminAlert onDismiss={() => setPaypalRefundError(null)}>
                    PayPal refund: {paypalRefundError}
                  </AdminAlert>
                ) : null}
                {onchainRefundError ? (
                  <AdminAlert onDismiss={() => setOnchainRefundError(null)}>
                    Refund: {onchainRefundError}
                  </AdminAlert>
                ) : null}

                <div className="mt-4 space-y-4 rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/40 p-4">
                  <AdminRadioGroup
                    name="order-status"
                    label="Status"
                    value={orderFilterStatus}
                    onChange={setOrderFilterStatus}
                    options={[
                      { value: "all", label: "All", count: orderStatusCounts.all },
                      { value: "needs_provision", label: "Needs provision", count: pendingProvisionCount },
                      { value: "past_due", label: "Past due", count: pastDueCount },
                      { value: "pending", label: "Pending", count: orderStatusCounts.pending },
                      { value: "provisioning", label: "Provisioning", count: orderStatusCounts.provisioning },
                      { value: "active", label: "Active", count: orderStatusCounts.active },
                      { value: "suspended", label: "Suspended", count: orderStatusCounts.suspended },
                      { value: "cancelled", label: "Cancelled", count: orderStatusCounts.cancelled },
                    ]}
                  />
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <label className="block text-xs text-[var(--muted)]">
                      Customer
                      <input
                        id="order-filter-user-id"
                        type="text"
                        value={orderFilterUserId}
                        onChange={(e) => setOrderFilterUserId(e.target.value)}
                        placeholder="Username or public key"
                        className={`mt-1 ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      VMID
                      <input
                        id="order-filter-vmid"
                        type="text"
                        inputMode="numeric"
                        value={orderFilterVmid}
                        onChange={(e) => setOrderFilterVmid(e.target.value)}
                        placeholder="VMID"
                        className={`mt-1 tabular-nums ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      Public IP
                      <input
                        id="order-filter-public-ip"
                        type="text"
                        value={orderFilterPublicIp}
                        onChange={(e) => setOrderFilterPublicIp(e.target.value)}
                        placeholder="Public IP"
                        className={`mt-1 font-mono ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      Node
                      <select
                        id="order-filter-node"
                        value={orderFilterNode}
                        onChange={(e) => setOrderFilterNode(e.target.value)}
                        className={`mt-1 ${ADMIN_FIELD_SM}`}
                      >
                        <option value="">All nodes</option>
                        {orderNodes.map((node) => (
                          <option key={node} value={node}>
                            {node}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-[var(--muted)]">
                      Showing {filteredOrders.length} of {orders.length} orders
                    </p>
                    {orderFiltersActive ? (
                      <button
                        type="button"
                        onClick={clearOrderFilters}
                        className="rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-xs hover:bg-[var(--card)]"
                      >
                        Clear filters
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="mt-4 max-h-[36rem] overflow-auto rounded-2xl border border-[var(--card-border)]">
                  <table className="w-full min-w-[960px] text-sm">
                    <thead className="sticky top-0 z-10 bg-[var(--card)] shadow-[0_1px_0_var(--card-border)]">
                      <tr>
                        <th className="px-3 py-3 text-left font-medium min-w-[12rem]">User</th>
                        <th className="px-3 py-3 text-left font-medium">Last payment</th>
                        <th className="px-3 py-3 text-left font-medium">Expiration</th>
                        <th className="px-3 py-3 text-left font-medium">VMID</th>
                        <th className="px-3 py-3 text-left font-medium">Public IP</th>
                        <th className="px-3 py-3 text-left font-medium">Node</th>
                        <th className="px-3 py-3 text-left font-medium">Status</th>
                        <th className="px-3 py-3 text-left font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orders.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-3 py-8 text-center text-[var(--muted)]">
                            No orders.
                          </td>
                        </tr>
                      ) : filteredOrders.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-3 py-8 text-center text-[var(--muted)]">
                            No orders match the current filters.
                          </td>
                        </tr>
                      ) : (
                        filteredOrders.map((o) => (
                          <tr
                            key={o.id}
                            className="border-b border-[var(--card-border)] last:border-0"
                          >
                            <td className="px-3 py-3 text-sm align-top">
                              {(() => {
                                const handle = fmtDesoUsernameLabel(o.desoUsername);
                                return (
                                  <button
                                    type="button"
                                    onClick={(e) =>
                                      void copyOrderAdminField(o.userId, "user public key", e)
                                    }
                                    className="cursor-pointer text-left underline-offset-2 hover:underline"
                                    title={
                                      handle
                                        ? `Copy public key (${o.userId})`
                                        : "Copy public key"
                                    }
                                  >
                                    {handle ?? (
                                      <span className="font-mono text-xs text-[var(--muted)]">
                                        {o.userId.slice(0, 16)}…
                                      </span>
                                    )}
                                  </button>
                                );
                              })()}
                            </td>
                            <td className="px-3 py-3 text-xs whitespace-nowrap align-top">
                              {fmtAdminBillingDate(o.billing?.lastPaymentAt)}
                            </td>
                            <td className="px-3 py-3 text-xs align-top">
                              <span className="whitespace-nowrap">
                                {fmtAdminBillingDate(o.billing?.nextPaymentAt)}
                              </span>
                              {o.billing?.subscriptionStatus === "past_due" ? (
                                <span className="mt-0.5 block text-[10px] font-medium uppercase tracking-wide text-amber-400">
                                  Past due
                                </span>
                              ) : null}
                            </td>
                            <td className="px-3 py-3 tabular-nums">
                              {o.vmid > 0 ? (
                                <button
                                  type="button"
                                  onClick={(e) =>
                                    void copyOrderAdminField(String(o.vmid), "VMID", e)
                                  }
                                  className="cursor-pointer underline-offset-2 hover:underline"
                                  title="Copy VMID"
                                >
                                  {o.vmid}
                                </button>
                              ) : (
                                <span className="text-[var(--muted)]">-</span>
                              )}
                            </td>
                            <td className="px-3 py-3 font-mono text-xs">
                              {o.publicIpv4?.trim() ? (
                                <button
                                  type="button"
                                  onClick={(e) =>
                                    void copyOrderAdminField(o.publicIpv4!, "public IP", e)
                                  }
                                  className="max-w-full cursor-pointer truncate text-left underline-offset-2 hover:underline"
                                  title="Copy public IP"
                                >
                                  {o.publicIpv4}
                                </button>
                              ) : (
                                <span className="text-[var(--muted)]">—</span>
                              )}
                            </td>
                            <td className="px-3 py-3">
                              {o.node?.trim() ? (
                                <button
                                  type="button"
                                  onClick={(e) =>
                                    void copyOrderAdminField(o.node, "node name", e)
                                  }
                                  className="max-w-full cursor-pointer truncate text-left underline-offset-2 hover:underline"
                                  title="Copy Proxmox node name"
                                >
                                  {o.node}
                                </button>
                              ) : (
                                <span className="text-[var(--muted)]">—</span>
                              )}
                            </td>
                            <td className="px-3 py-3">
                              <AdminStatusPill status={o.status} />
                            </td>
                            <td className="px-3 py-3 align-top">
                              <div className="flex flex-col items-start gap-2">
                                {(o.status === "pending" || o.status === "provisioning") && (
                                  <div className="flex flex-wrap items-center gap-2">
                                    <input
                                      type="number"
                                      placeholder="VMID"
                                      value={provisionVmid[o.id] || ""}
                                      onChange={(e) =>
                                        setProvisionVmid((p) => ({
                                          ...p,
                                          [o.id]: e.target.value,
                                        }))
                                      }
                                      className="w-20 rounded border border-[var(--card-border)] bg-[var(--background)] px-2 py-1 text-xs"
                                    />
                                    <input
                                      type="text"
                                      placeholder="Node"
                                      value={provisionNode[o.id] || o.node || ""}
                                      onChange={(e) =>
                                        setProvisionNode((p) => ({
                                          ...p,
                                          [o.id]: e.target.value,
                                        }))
                                      }
                                      className="w-24 rounded border border-[var(--card-border)] bg-[var(--background)] px-2 py-1 text-xs"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => handleProvision(o.id)}
                                      disabled={provisioning === o.id}
                                      className="rounded bg-[var(--accent)] px-2 py-1 text-xs text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
                                    >
                                      {provisioning === o.id ? "..." : "Provision"}
                                    </button>
                                  </div>
                                )}
                                <AdminMenu>
                                  {o.billing ? (
                                    <AdminMenuItem
                                      tone="accent"
                                      onClick={() => openPaymentDialog(o.id)}
                                    >
                                      Record payment
                                    </AdminMenuItem>
                                  ) : null}
                                  {o.billing?.subscriptionStatus === "past_due" ? (
                                    <AdminMenuItem
                                      tone="warn"
                                      disabled={notifyBusy === o.id}
                                      onClick={() => void handleNotifyPastDue(o.id)}
                                    >
                                      {notifyBusy === o.id ? "Sending…" : "Notify past due"}
                                    </AdminMenuItem>
                                  ) : null}
                                  {o.paymentProvider === "paypal" &&
                                  o.paypalSubscriptionId &&
                                  o.status !== "cancelled" ? (
                                    <AdminMenuItem
                                      disabled={paypalRefundBusy === o.id}
                                      onClick={() => void handlePaypalRefund(o.id)}
                                    >
                                      {paypalRefundBusy === o.id
                                        ? "Refunding…"
                                        : "Refund via PayPal"}
                                    </AdminMenuItem>
                                  ) : null}
                                  {o.paymentProvider !== "paypal" &&
                                  o.paymentToken !== "PAYPAL" ? (
                                    <AdminMenuItem
                                      disabled={onchainRefundBusy === o.id}
                                      onClick={() => void handleOnchainRefund(o)}
                                    >
                                      {onchainRefundBusy === o.id
                                        ? "Refunding…"
                                        : o.paymentToken === "DUSDC"
                                          ? "Refund via dUSDC"
                                          : "Refund via DeSo"}
                                    </AdminMenuItem>
                                  ) : null}
                                  {o.status === "active" ? (
                                    <AdminMenuItem
                                      tone="warn"
                                      disabled={
                                        orderSuspendBusy === o.id || provisioning === o.id
                                      }
                                      onClick={async () => {
                                        if (
                                          !user ||
                                          !confirm(
                                            "Shut down this VM (ACPI) and mark the order suspended? The customer loses power/console until renewal or you resume."
                                          )
                                        ) {
                                          return;
                                        }
                                        setProvisionError(null);
                                        setOrderSuspendBusy(o.id);
                                        try {
                                          const res = await apiFetch("/api/admin/suspend-order", {
                                            method: "POST",
                                            headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({
                                              orderId: o.id,
                                            }),
                                          });
                                          const data = await res.json().catch(() => ({}));
                                          if (!res.ok) {
                                            setProvisionError(
                                              typeof data.error === "string"
                                                ? data.error
                                                : "Suspend failed"
                                            );
                                            return;
                                          }
                                          loadData();
                                        } finally {
                                          setOrderSuspendBusy(null);
                                        }
                                      }}
                                    >
                                      {orderSuspendBusy === o.id ? "Suspending…" : "Suspend"}
                                    </AdminMenuItem>
                                  ) : null}
                                  {o.status === "suspended" ? (
                                    <AdminMenuItem
                                      disabled={orderSuspendBusy === o.id}
                                      onClick={async () => {
                                        if (
                                          !user ||
                                          !confirm(
                                            "Mark this order active and start the VM (if it is provisioned)? Billing status is unchanged."
                                          )
                                        ) {
                                          return;
                                        }
                                        setProvisionError(null);
                                        setOrderSuspendBusy(o.id);
                                        try {
                                          const res = await apiFetch("/api/admin/resume-order", {
                                            method: "POST",
                                            headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({
                                              orderId: o.id,
                                            }),
                                          });
                                          const data = await res.json().catch(() => ({}));
                                          if (!res.ok) {
                                            setProvisionError(
                                              typeof data.error === "string"
                                                ? data.error
                                                : "Resume failed"
                                            );
                                            return;
                                          }
                                          loadData();
                                        } finally {
                                          setOrderSuspendBusy(null);
                                        }
                                      }}
                                    >
                                      {orderSuspendBusy === o.id ? "Resuming…" : "Resume"}
                                    </AdminMenuItem>
                                  ) : null}
                                  {(o.status === "active" ||
                                    o.status === "pending" ||
                                    o.status === "provisioning" ||
                                    o.status === "suspended") && (
                                    <AdminMenuItem
                                      tone="danger"
                                      onClick={() => {
                                        if (!user) return;
                                        adminDeleteOrderRef.current = o.id;
                                        adminDeleteDialogRef.current?.showModal();
                                      }}
                                    >
                                      Delete VPS
                                    </AdminMenuItem>
                                  )}
                                </AdminMenu>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            ) : (
              <section
                id="admin-import"
                className="mt-6 rounded-2xl border border-[var(--card-border)] bg-[var(--card)] p-6"
              >
                <h3 className="text-lg font-semibold">Import existing VM</h3>
                <p className="mt-2 text-sm text-[var(--muted)]">
                  Creates an <span className="font-medium text-[var(--foreground)]">active</span> order and
                  subscription linked to a VM that already exists in Proxmox — no clone and no cloud-init
                  changes. Required besides the fields below:{" "}
                  <span className="font-medium text-[var(--foreground)]">service plan</span>{" "}
                  (pricing / specs) and{" "}
                  <span className="font-medium text-[var(--foreground)]">Proxmox node</span> (same host
                  name you use in the orders table).
                </p>
                <form onSubmit={handleImportExistingVm} className="mt-6 space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-[var(--foreground)]">
                      Customer DeSo public key <span className="text-red-400">*</span>
                    </label>
                    <textarea
                      value={importUserId}
                      onChange={(e) => setImportUserId(e.target.value)}
                      rows={3}
                      required
                      className={`mt-1 font-mono text-xs ${ADMIN_FIELD}`}
                      placeholder="BC1YL…"
                    />
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label className="block text-sm font-medium text-[var(--foreground)]">
                        Service plan <span className="text-red-400">*</span>
                      </label>
                      <select
                        value={importServiceId}
                        onChange={(e) => setImportServiceId(e.target.value)}
                        required
                        className={`mt-1 ${ADMIN_FIELD}`}
                      >
                        <option value="">Select…</option>
                        {services.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                            {!s.active ? " (inactive)" : ""} ({formatUsdCents(s.priceUsdCents ?? 0)}/mo)
                          </option>
                        ))}
                      </select>
                      {services.length === 0 ? (
                        <p className="mt-1 text-xs text-amber-400">Add a service under Catalogue first.</p>
                      ) : null}
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[var(--foreground)]">
                        Proxmox node <span className="text-red-400">*</span>
                      </label>
                      <input
                        value={importNode}
                        onChange={(e) => setImportNode(e.target.value)}
                        required
                        className={`mt-1 font-mono ${ADMIN_FIELD}`}
                        placeholder="pve01"
                        list="admin-known-nodes"
                      />
                      <datalist id="admin-known-nodes">
                        {orderNodes.map((node) => (
                          <option key={node} value={node} />
                        ))}
                      </datalist>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label className="block text-sm font-medium text-[var(--foreground)]">
                        VMID <span className="text-red-400">*</span>
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={importVmid}
                        onChange={(e) => setImportVmid(e.target.value)}
                        required
                        className={`mt-1 font-mono ${ADMIN_FIELD}`}
                        placeholder="5002"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[var(--foreground)]">
                        Last payment date <span className="text-red-400">*</span>
                      </label>
                      <input
                        type="date"
                        value={importLastPayment}
                        onChange={(e) => setImportLastPayment(e.target.value)}
                        required
                        className={`mt-1 ${ADMIN_FIELD}`}
                      />
                      <p className="mt-1 text-xs text-[var(--muted)]">
                        Next renewal defaults to one calendar month after this if you leave the next field
                        empty.
                      </p>
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-[var(--foreground)]">
                      Next payment date <span className="text-[var(--muted)]">(optional)</span>
                    </label>
                    <input
                      type="date"
                      value={importNextPayment}
                      onChange={(e) => setImportNextPayment(e.target.value)}
                      className={`mt-1 ${ADMIN_FIELD}`}
                    />
                  </div>
                  <details className="rounded-lg border border-[var(--card-border)] bg-[var(--background)]/40 p-4">
                    <summary className="cursor-pointer text-sm font-medium text-[var(--foreground)]">
                      Optional: public IP, extra disks, login, SSH
                    </summary>
                    <div className="mt-4 space-y-4">
                      <div>
                        <label className="block text-xs font-medium text-[var(--muted)]">
                          Public IPv4
                        </label>
                        <input
                          value={importPublicIp}
                          onChange={(e) => setImportPublicIp(e.target.value)}
                          className={`mt-1 font-mono ${ADMIN_FIELD}`}
                          placeholder="If in pool, we try to mark the row assigned"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[var(--muted)]">
                          Extra data disks (GB, comma-separated — affects billed add-ons)
                        </label>
                        <input
                          value={importExtraDisks}
                          onChange={(e) => setImportExtraDisks(e.target.value)}
                          className={`mt-1 font-mono ${ADMIN_FIELD}`}
                          placeholder="e.g. 50, 100"
                        />
                      </div>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div>
                          <label className="block text-xs font-medium text-[var(--muted)]">
                            VM login username (dashboard)
                          </label>
                          <input
                            value={importLoginUser}
                            onChange={(e) => setImportLoginUser(e.target.value)}
                            className={`mt-1 ${ADMIN_FIELD}`}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-[var(--muted)]">
                            VM login password (stored like other orders)
                          </label>
                          <input
                            type="password"
                            autoComplete="new-password"
                            value={importLoginPass}
                            onChange={(e) => setImportLoginPass(e.target.value)}
                            className={`mt-1 ${ADMIN_FIELD}`}
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[var(--muted)]">
                          SSH public key(s), one per line (optional; not pushed to Proxmox by this form)
                        </label>
                        <textarea
                          value={importSshKeys}
                          onChange={(e) => setImportSshKeys(e.target.value)}
                          rows={3}
                          className={`mt-1 font-mono text-xs ${ADMIN_FIELD}`}
                        />
                      </div>
                    </div>
                  </details>
                  {importErr ? (
                    <p className="text-sm text-red-400" role="alert">
                      {importErr}
                    </p>
                  ) : null}
                  {importResult ? (
                    <div className="rounded-lg border border-green-500/40 bg-green-500/10 px-3 py-2 text-sm text-green-300">
                      <p className="font-medium">Order created</p>
                      <p className="mt-1 font-mono text-xs break-all">{importResult.orderId}</p>
                      {importResult.hints.map((h) => (
                        <p key={h} className="mt-2 text-xs text-amber-200/95">
                          {h}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  <button
                    type="submit"
                    disabled={importBusy}
                    className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
                  >
                    {importBusy ? "Creating…" : "Create order + subscription"}
                  </button>
                </form>
              </section>
            )}
          </div>
        ) : null}

        {adminTab === "billing" ? <AdminAccountingPanel /> : null}

        {adminTab === "catalogue" ? (
          <section id="admin-services">
            <AdminPageHeader
              title="VPS catalogue"
              description="Plans customers can order. Testing SKUs stay visible to admins only."
              actions={
                <button
                  onClick={() => {
                    setShowForm(true);
                    setEditingId(null);
                  }}
                  className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)]"
                >
                  Add service
                </button>
              }
            />

            <div className="mt-5">
              <AdminRadioGroup
                name="catalogue-filter"
                label="Show"
                value={catalogueFilter}
                onChange={setCatalogueFilter}
                options={[
                  { value: "", label: "All", count: services.length },
                  {
                    value: "public",
                    label: "Public",
                    count: services.filter((s) => s.active && !s.testing).length,
                  },
                  {
                    value: "testing",
                    label: "Testing",
                    count: services.filter((s) => s.testing).length,
                  },
                  {
                    value: "inactive",
                    label: "Inactive",
                    count: services.filter((s) => !s.active).length,
                  },
                ]}
              />
            </div>

            {showForm && (
              <ServiceForm
                service={editingId ? services.find((s) => s.id === editingId) : undefined}
                onClose={() => {
                  setShowForm(false);
                  setEditingId(null);
                  loadData();
                }}
              />
            )}

            <div className="mt-6 grid gap-4 lg:grid-cols-2">
              {filteredServices.length === 0 ? (
                <p className="text-sm text-[var(--muted)]">No services match this filter.</p>
              ) : (
                filteredServices.map((s) => (
                  <div
                    key={s.id}
                    className="flex flex-col gap-4 rounded-2xl border border-[var(--card-border)] bg-[var(--card)] p-5"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-semibold">{s.name}</h3>
                        {!s.active && (
                          <span className="rounded-full border border-[var(--card-border)] bg-[var(--background)]/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                            Inactive
                          </span>
                        )}
                        {s.testing && (
                          <span
                            className="rounded-full border border-purple-500/40 bg-purple-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-purple-200"
                            title="Testing plan — hidden from the public catalog and non-admin checkout."
                          >
                            Testing · admins only
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-sm text-[var(--muted)]">{s.description}</p>
                      <p className="mt-3 text-sm">
                        {s.vcpu} vCPU · {s.ram / 1024} GB Memory · {s.storage} GB
                      </p>
                      <p className="mt-1 text-sm">
                        <span className="text-[var(--accent)]">
                          {formatUsdCents(s.priceUsdCents ?? 0)}/mo
                        </span>
                        <span className="text-[var(--muted)]">
                          {" "}
                          (~{formatDesoDisplay(s.pricePreviewNanos ?? s.priceNanos ?? 0)} DESO)
                        </span>
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          setEditingId(s.id);
                          setShowForm(true);
                        }}
                        className="rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-sm hover:bg-[var(--card)]"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => handleDelete(s.id)}
                        className="rounded-lg border border-red-500/50 px-3 py-1.5 text-sm text-red-400 hover:bg-red-500/10"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        ) : null}

        {adminTab === "infra" ? (
          <div>
            <AdminPageHeader
              title="Infrastructure"
              description="OS images, Proxmox defaults, and the public IP pool used when provisioning guests."
            />
            <AdminSubnav
              value={infraView}
              onChange={(view) => goAdmin("infra", view === "images" ? undefined : view)}
              items={[
                { id: "images", label: "OS images" },
                { id: "proxmox", label: "Proxmox" },
                { id: "ips", label: "Public IPs" },
              ]}
            />

            {infraView === "images" ? (
              <div className="mt-6">
                <OsTemplatesAdminPanel embedded />
              </div>
            ) : null}
            {infraView === "proxmox" ? (
              <div className="mt-6">
                <ProxmoxHostConfigPanel embedded />
              </div>
            ) : null}
            {infraView === "ips" ? (
              <section id="admin-ips" className="mt-6">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <h3 className="text-lg font-semibold">Public IP addresses</h3>
                  <button
                    type="button"
                    onClick={() => void reloadPublicIps()}
                    disabled={ipListRefreshing}
                    className="rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-sm hover:bg-[var(--card)] disabled:opacity-50"
                  >
                    {ipListRefreshing ? "Refreshing…" : "Refresh pool"}
                  </button>
                </div>
                <p className="mt-2 text-sm text-[var(--muted)]">
                  Firestore <code className="rounded bg-[var(--card)] px-1">public_ips</code> —
                  edit status, order, user, and VM ID. Clearing optional fields removes them from the document.
                  Hold an address for a DeSo public key before that person logs in; only they can use it
                  to create a VPS, and it stays out of the shared pool.
                </p>
                <PublicIpPoolConfigPanel publicKey={user.publicKey} />
                {publicIpError ? (
                  <AdminAlert onDismiss={() => setPublicIpError(null)}>{publicIpError}</AdminAlert>
                ) : null}
                <form
                  className="mt-4 space-y-3 rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/40 p-4"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!user) return;
                    const address = reserveIpAddress.trim();
                    const userId = reserveUserId.trim();
                    if (!userId) {
                      setPublicIpError("Enter the customer's DeSo public key.");
                      return;
                    }
                    setPublicIpError(null);
                    setReserveSaving(true);
                    try {
                      const res = address
                        ? await apiFetch("/api/admin/public-ips", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                              action: "reserve",
                              address,
                              userId,
                            }),
                          })
                        : await apiFetch("/api/admin/ip-holds", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                              action: "queue",
                              userId,
                            }),
                          });
                      const data = await res.json().catch(() => ({}));
                      if (!res.ok) {
                        setPublicIpError(
                          typeof data.error === "string"
                            ? data.error
                            : "Could not reserve that IP"
                        );
                        return;
                      }
                      setReserveIpAddress("");
                      setReserveUserId("");
                      await reloadPublicIps();
                    } finally {
                      setReserveSaving(false);
                    }
                  }}
                >
                  <h4 className="text-sm font-semibold">Reserve an IP for a user</h4>
                  <p className="text-xs text-[var(--muted)]">
                    Assign a public key now, even if they have never logged in. Leave the IP blank
                    to queue the hold until the next address is freed. When they create a VPS they
                    receive one of their held addresses first. Other customers cannot take those IPs.
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto]">
                    <label className="block text-xs text-[var(--muted)]">
                      IP address
                      <select
                        value={reserveIpAddress}
                        onChange={(e) => setReserveIpAddress(e.target.value)}
                        className={`mt-1 font-mono ${ADMIN_FIELD_SM}`}
                      >
                        <option value="">
                          {reservablePublicIps.length === 0
                            ? "Queue until an IP is free"
                            : "Queue next free IP, or pick one"}
                        </option>
                        {reservablePublicIps.map((ip) => (
                          <option key={ip.address} value={ip.address}>
                            {ip.address}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      Customer DeSo public key
                      <input
                        type="text"
                        value={reserveUserId}
                        onChange={(e) => setReserveUserId(e.target.value)}
                        placeholder="BC1YL…"
                        className={`mt-1 font-mono ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <div className="flex items-end">
                      <button
                        type="submit"
                        disabled={reserveSaving || !reserveUserId.trim()}
                        className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
                      >
                        {reserveSaving
                          ? "Saving…"
                          : reserveIpAddress.trim()
                            ? "Reserve IP"
                            : "Queue hold"}
                      </button>
                    </div>
                  </div>
                  {heldPublicIps.length > 0 ? (
                    <p className="text-xs text-[var(--muted)]">
                      {heldPublicIps.filter((ip) => ipIsUnusedUserHold(ip)).length} unused hold
                      {heldPublicIps.filter((ip) => ipIsUnusedUserHold(ip)).length === 1
                        ? ""
                        : "s"}{" "}
                      · {heldPublicIps.length} address
                      {heldPublicIps.length === 1 ? "" : "es"} tied to a public key
                    </p>
                  ) : null}
                  {adminHoldQueue.filter((r) => r.status === "pending").length > 0 ? (
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-[var(--foreground)]">
                        Queued holds waiting for an IP
                      </p>
                      <ul className="space-y-1">
                        {adminHoldQueue
                          .filter((r) => r.status === "pending")
                          .map((r) => (
                            <li
                              key={r.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--card-border)] px-2 py-1.5 text-xs"
                            >
                              <span className="font-mono text-[var(--muted)]">
                                {r.userId.slice(0, 18)}…
                              </span>
                              <button
                                type="button"
                                className="rounded border border-[var(--card-border)] px-2 py-0.5 hover:bg-[var(--card)]"
                                onClick={async () => {
                                  setPublicIpError(null);
                                  const res = await apiFetch("/api/admin/ip-holds", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                      action: "cancel",
                                      id: r.id,
                                    }),
                                  });
                                  const data = await res.json().catch(() => ({}));
                                  if (!res.ok) {
                                    setPublicIpError(
                                      typeof data.error === "string"
                                        ? data.error
                                        : "Could not cancel that queued hold"
                                    );
                                    return;
                                  }
                                  await reloadIpHolds();
                                }}
                              >
                                Cancel
                              </button>
                            </li>
                          ))}
                      </ul>
                    </div>
                  ) : null}
                  {userWaitlist.length > 0 ? (
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-[var(--foreground)]">
                        Customer plan holds
                      </p>
                      <ul className="space-y-1">
                        {userWaitlist.map((e) => (
                          <li
                            key={e.id}
                            className="rounded-lg border border-[var(--card-border)] px-2 py-1.5 text-xs text-[var(--muted)]"
                          >
                            <span className="font-medium text-[var(--foreground)]">
                              {e.serviceName || e.serviceId}
                            </span>
                            {" · "}
                            {e.status}
                            {e.address ? ` · ${e.address}` : ""}
                            {" · "}
                            <span className="font-mono">{e.userId.slice(0, 18)}…</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </form>
                <div className="mt-4 space-y-4 rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/40 p-4">
                  <AdminRadioGroup
                    name="ip-status"
                    label="Status"
                    value={ipFilterStatus}
                    onChange={setIpFilterStatus}
                    options={[
                      { value: "", label: "All", count: publicIps.length },
                      {
                        value: "available",
                        label: "Available",
                        count: publicIps.filter((ip) => ip.status === "available").length,
                      },
                      {
                        value: "assigned",
                        label: "Assigned",
                        count: publicIps.filter((ip) => ip.status === "assigned").length,
                      },
                      {
                        value: "held",
                        label: "Held",
                        count: publicIps.filter((ip) => ipIsHeldForUser(ip)).length,
                      },
                      {
                        value: "reserved",
                        label: "Reserved",
                        count: publicIps.filter((ip) => ipIsInfraReserved(ip)).length,
                      },
                    ]}
                  />
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <label className="block text-xs text-[var(--muted)]">
                      Address
                      <input
                        id="ip-filter-address"
                        type="text"
                        value={ipFilterAddress}
                        onChange={(e) => setIpFilterAddress(e.target.value)}
                        placeholder="IP address"
                        className={`mt-1 font-mono ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      Order ID
                      <input
                        id="ip-filter-orderid"
                        type="text"
                        value={ipFilterOrderId}
                        onChange={(e) => setIpFilterOrderId(e.target.value)}
                        placeholder="Order ID"
                        className={`mt-1 font-mono ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      Public key
                      <input
                        id="ip-filter-userid"
                        type="text"
                        value={ipFilterUserId}
                        onChange={(e) => setIpFilterUserId(e.target.value)}
                        placeholder="Public key"
                        className={`mt-1 font-mono ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                    <label className="block text-xs text-[var(--muted)]">
                      VMID
                      <input
                        id="ip-filter-vmid"
                        type="text"
                        inputMode="numeric"
                        value={ipFilterVmid}
                        onChange={(e) => setIpFilterVmid(e.target.value)}
                        placeholder="VMID"
                        className={`mt-1 tabular-nums ${ADMIN_FIELD_SM}`}
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-[var(--muted)]">
                      Showing {filteredPublicIps.length} of {publicIps.length} addresses
                    </p>
                    {ipFiltersActive ? (
                      <button
                        type="button"
                        onClick={clearIpFilters}
                        className="rounded-lg border border-[var(--card-border)] px-3 py-1.5 text-xs hover:bg-[var(--card)]"
                      >
                        Clear filters
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="mt-4 max-h-[31rem] overflow-auto rounded-2xl border border-[var(--card-border)]">
                  <table className="w-full min-w-[720px] text-sm">
                    <thead className="sticky top-0 z-10 bg-[var(--card)] shadow-[0_1px_0_var(--card-border)]">
                      <tr>
                        <th className="px-3 py-3 text-left font-medium">Address</th>
                        <th className="px-3 py-3 text-left font-medium">Status</th>
                        <th className="px-3 py-3 text-left font-medium">Order ID</th>
                        <th className="px-3 py-3 text-left font-medium">User ID</th>
                        <th className="px-3 py-3 text-left font-medium">VMID</th>
                        <th className="px-3 py-3 text-left font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {publicIps.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-3 py-8 text-center text-[var(--muted)]">
                            No IP rows loaded (empty pool or not seeded). Use{" "}
                            <code className="rounded bg-[var(--card)] px-1">npm run db:seed-public-ips</code>{" "}
                            to seed addresses.
                          </td>
                        </tr>
                      ) : filteredPublicIps.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-3 py-8 text-center text-[var(--muted)]">
                            No addresses match the current filters.
                          </td>
                        </tr>
                      ) : (
                        filteredPublicIps.map((ip) => {
                          const isRowEdit = editingIp === ip.address;
                          return (
                            <tr
                              key={ip.address}
                              className="border-b border-[var(--card-border)] last:border-0"
                            >
                              <td className="px-3 py-2 font-mono text-xs">
                                <button
                                  type="button"
                                  onClick={(e) =>
                                    void copyOrderAdminField(ip.address, "IP address", e)
                                  }
                                  className="max-w-full cursor-pointer truncate text-left underline-offset-2 hover:underline"
                                  title="Copy IP address"
                                >
                                  {ip.address}
                                </button>
                              </td>
                              <td className="px-3 py-2">
                                {isRowEdit && ipDraft ? (
                                  <select
                                    value={ipDraft.status}
                                    onChange={(e) =>
                                      setIpDraft((d) =>
                                        d ? { ...d, status: e.target.value } : d
                                      )
                                    }
                                    className="w-full min-w-[8rem] rounded border border-[var(--card-border)] bg-[var(--background)] px-2 py-1 text-xs"
                                  >
                                    <option value="available">available</option>
                                    <option value="assigned">assigned</option>
                                    <option value="reserved">reserved</option>
                                  </select>
                                ) : (
                                  <AdminStatusPill
                                    status={
                                      ip.checkoutHold && ipIsUnusedUserHold(ip)
                                        ? "checkout"
                                        : ipIsUnusedUserHold(ip)
                                          ? "held"
                                          : ip.status
                                    }
                                  />
                                )}
                              </td>
                              <td className="px-3 py-2">
                                {isRowEdit && ipDraft ? (
                                  <input
                                    type="text"
                                    value={ipDraft.orderId}
                                    onChange={(e) =>
                                      setIpDraft((d) =>
                                        d ? { ...d, orderId: e.target.value } : d
                                      )
                                    }
                                    placeholder="order id"
                                    className="w-full min-w-[6rem] rounded border border-[var(--card-border)] bg-[var(--background)] px-2 py-1 font-mono text-xs"
                                  />
                                ) : ip.orderId?.trim() ? (
                                  <button
                                    type="button"
                                    onClick={(e) =>
                                      void copyOrderAdminField(ip.orderId!, "order ID", e)
                                    }
                                    className="max-w-full cursor-pointer truncate text-left font-mono text-xs text-[var(--muted)] underline-offset-2 hover:underline"
                                    title="Copy full order ID"
                                  >
                                    {ip.orderId.length > 12
                                      ? `${ip.orderId.slice(0, 12)}…`
                                      : ip.orderId}
                                  </button>
                                ) : (
                                  <span className="font-mono text-xs text-[var(--muted)]">—</span>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                {isRowEdit && ipDraft ? (
                                  <input
                                    type="text"
                                    value={ipDraft.userId}
                                    onChange={(e) =>
                                      setIpDraft((d) =>
                                        d ? { ...d, userId: e.target.value } : d
                                      )
                                    }
                                    placeholder="DeSo public key"
                                    className="w-full min-w-[8rem] rounded border border-[var(--card-border)] bg-[var(--background)] px-2 py-1 font-mono text-xs"
                                  />
                                ) : ip.userId?.trim() ? (
                                  <button
                                    type="button"
                                    onClick={(e) =>
                                      void copyOrderAdminField(
                                        ip.userId!,
                                        "user public key",
                                        e
                                      )
                                    }
                                    className="max-w-full cursor-pointer truncate text-left font-mono text-xs text-[var(--muted)] underline-offset-2 hover:underline"
                                    title="Copy full user public key"
                                  >
                                    {ip.userId.slice(0, 14)}…
                                  </button>
                                ) : (
                                  <span className="font-mono text-xs text-[var(--muted)]">—</span>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                {isRowEdit && ipDraft ? (
                                  <input
                                    type="number"
                                    min={0}
                                    value={ipDraft.vmid}
                                    onChange={(e) =>
                                      setIpDraft((d) =>
                                        d ? { ...d, vmid: e.target.value } : d
                                      )
                                    }
                                    placeholder="vmid"
                                    className="w-20 rounded border border-[var(--card-border)] bg-[var(--background)] px-2 py-1 text-xs"
                                  />
                                ) : ip.vmid != null && ip.vmid > 0 ? (
                                  <button
                                    type="button"
                                    onClick={(e) =>
                                      void copyOrderAdminField(String(ip.vmid), "VMID", e)
                                    }
                                    className="cursor-pointer tabular-nums underline-offset-2 hover:underline"
                                    title="Copy VMID"
                                  >
                                    {ip.vmid}
                                  </button>
                                ) : (
                                  <span className="tabular-nums text-[var(--muted)]">—</span>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                {isRowEdit ? (
                                  <div className="flex flex-wrap gap-1">
                                    <button
                                      type="button"
                                      disabled={ipSaving === ip.address}
                                      onClick={async () => {
                                        if (!user || !ipDraft) return;
                                        setPublicIpError(null);
                                        setIpSaving(ip.address);
                                        try {
                                          const res = await apiFetch(
                                            "/api/admin/public-ips",
                                            {
                                              method: "PATCH",
                                              headers: {
                                                "Content-Type": "application/json",
                                              },
                                              body: JSON.stringify({
                                                address: ip.address,
                                                status: ipDraft.status,
                                                orderId: ipDraft.orderId.trim(),
                                                userId: ipDraft.userId.trim(),
                                                vmid:
                                                  ipDraft.vmid.trim() === ""
                                                    ? null
                                                    : ipDraft.vmid,
                                              }),
                                            }
                                          );
                                          const data = await res.json().catch(() => ({}));
                                          if (!res.ok) {
                                            setPublicIpError(
                                              typeof data.error === "string"
                                                ? data.error
                                                : "Update failed"
                                            );
                                            return;
                                          }
                                          setEditingIp(null);
                                          setIpDraft(null);
                                          loadData();
                                        } finally {
                                          setIpSaving(null);
                                        }
                                      }}
                                      className="rounded bg-[var(--accent)] px-2 py-1 text-xs font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
                                    >
                                      {ipSaving === ip.address ? "Saving…" : "Save"}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={ipSaving === ip.address}
                                      onClick={() => {
                                        setEditingIp(null);
                                        setIpDraft(null);
                                        setPublicIpError(null);
                                      }}
                                      className="rounded border border-[var(--card-border)] px-2 py-1 text-xs hover:bg-[var(--card)]"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex flex-wrap gap-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingIp(ip.address);
                                        setIpDraft({
                                          status: ip.status || "available",
                                          orderId: ip.orderId ?? "",
                                          userId:
                                            ip.reservedForUserId ??
                                            ip.userId ??
                                            "",
                                          vmid:
                                            ip.vmid != null && ip.vmid > 0
                                              ? String(ip.vmid)
                                              : "",
                                        });
                                        setPublicIpError(null);
                                      }}
                                      className="rounded border border-[var(--card-border)] px-2 py-1 text-xs hover:bg-[var(--card)]"
                                    >
                                      Edit
                                    </button>
                                    {ipIsHeldForUser(ip) ? (
                                      <button
                                        type="button"
                                        disabled={ipSaving === ip.address}
                                        onClick={async () => {
                                          if (!user) return;
                                          setPublicIpError(null);
                                          setIpSaving(ip.address);
                                          try {
                                            const res = await apiFetch(
                                              "/api/admin/public-ips",
                                              {
                                                method: "POST",
                                                headers: {
                                                  "Content-Type":
                                                    "application/json",
                                                },
                                                body: JSON.stringify({
                                                  action: "unreserve",
                                                  address: ip.address,
                                                }),
                                              }
                                            );
                                            const data = await res
                                              .json()
                                              .catch(() => ({}));
                                            if (!res.ok) {
                                              setPublicIpError(
                                                typeof data.error === "string"
                                                  ? data.error
                                                  : "Could not release that hold"
                                              );
                                              return;
                                            }
                                            await reloadPublicIps();
                                          } finally {
                                            setIpSaving(null);
                                          }
                                        }}
                                        className="rounded border border-[var(--card-border)] px-2 py-1 text-xs hover:bg-[var(--card)] disabled:opacity-50"
                                      >
                                        Release hold
                                      </button>
                                    ) : null}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            ) : null}
          </div>
        ) : null}

        {adminTab === "system" ? (
          <div>
            <AdminPageHeader
              title="System"
              description="Server logs, payment wallet settings, and who can open this admin panel."
            />
            <AdminSubnav
              value={systemView}
              onChange={(view) =>
                goAdmin(
                  "system",
                  view === "admins" ? "admins" : view === "payments" ? "payments" : undefined
                )
              }
              items={[
                { id: "logs", label: "Logs" },
                { id: "payments", label: "Payments" },
                { id: "admins", label: "Administrators" },
              ]}
            />
            <div className="mt-6">
              {systemView === "logs" ? (
                <AdminLogsPanel />
              ) : systemView === "payments" ? (
                <AdminPaymentSettingsPanel />
              ) : (
                <AdminsAdminPanel />
              )}
            </div>
          </div>
        ) : null}
      </div>

      <dialog
        ref={paymentDialogRef}
        aria-labelledby="admin-record-payment-title"
        className="fixed left-1/2 top-1/2 z-50 m-0 max-h-[90vh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--card-border)] bg-[var(--card)] p-6 text-[var(--foreground)] shadow-xl backdrop:bg-black/50"
        onClose={() => {
          setPaymentOrderId(null);
          setPaymentError(null);
          setPaymentBusy(false);
        }}
      >
        <div className="flex flex-col gap-4">
          <div>
            <p id="admin-record-payment-title" className="text-lg font-semibold">
              Record manual payment
            </p>
            <p className="mt-2 text-sm text-[var(--muted)]">
              Marks the subscription as paid off-chain and extends the billing cycle.
              Suspended VPS orders are reactivated when payment is recorded.
            </p>
          </div>
          <div>
            <label
              htmlFor="admin-payment-date"
              className="block text-xs text-[var(--muted)]"
            >
              Payment date
            </label>
            <input
              id="admin-payment-date"
              type="date"
              value={paymentDate}
              onChange={(e) => setPaymentDate(e.target.value)}
              className={`mt-1 ${ADMIN_FIELD}`}
              disabled={paymentBusy}
            />
          </div>
          <AdminRadioGroup
            name="admin-payment-months"
            label="Months covered"
            value={String(paymentMonths) as "1" | "2" | "3"}
            onChange={(next) => setPaymentMonths(parseInt(next, 10))}
            options={[
              { value: "1", label: "1 month" },
              { value: "2", label: "2 months" },
              { value: "3", label: "3 months" },
            ]}
          />
          <p className="text-xs text-[var(--muted)]">
            Expiration is the payment date plus the months selected above.
          </p>
          {paymentError ? (
            <p className="text-sm text-red-400" role="alert">
              {paymentError}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              className="rounded-lg border border-[var(--card-border)] px-4 py-2 text-sm hover:bg-[var(--background)]"
              onClick={() => paymentDialogRef.current?.close()}
              disabled={paymentBusy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
              onClick={() => void submitManualPayment()}
              disabled={paymentBusy || !paymentDate.trim()}
            >
              {paymentBusy ? "Saving…" : "Record payment"}
            </button>
          </div>
        </div>
      </dialog>

      {user ? (
        <DeleteVpsConfirmationDialog
          dialogRef={adminDeleteDialogRef}
          orderIdRef={adminDeleteOrderRef}
          userPublicKey={user.publicKey}
          onSuccess={() => {
            adminDeleteOrderRef.current = null;
            loadData();
          }}
          onDismiss={() => {
            adminDeleteOrderRef.current = null;
          }}
        />
      ) : null}

      {orderCopyToast ? (
        <div
          role="status"
          aria-live="polite"
          className={
            orderCopyToast.isError
              ? "pointer-events-none fixed z-[10000] max-w-[18rem] rounded-lg border border-red-500/35 bg-[var(--card)] px-2.5 py-1.5 text-xs text-red-400 shadow-lg"
              : "pointer-events-none fixed z-[10000] max-w-[18rem] rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-2.5 py-1.5 text-xs text-green-400 shadow-lg"
          }
          style={{
            left: orderCopyToast.x + 12,
            top: orderCopyToast.y + 12,
          }}
        >
          {orderCopyToast.message}
        </div>
      ) : null}
    </div>
  );
}

interface PublicIpPoolConfigState {
  gateway?: string;
  prefixLen?: number;
  dns?: string;
  updatedAt?: string;
}

function PublicIpPoolConfigPanel({ publicKey }: { publicKey: string }) {
  const [config, setConfig] = useState<PublicIpPoolConfigState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const [gateway, setGateway] = useState("");
  const [prefixLen, setPrefixLen] = useState("");
  const [dns, setDns] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiFetch(`/api/admin/public-ips/config`)
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data?.error || `Request failed (${r.status})`);
        return data as PublicIpPoolConfigState;
      })
      .then((data) => {
        if (cancelled) return;
        setConfig(data);
        setGateway(data.gateway ?? "");
        setPrefixLen(
          data.prefixLen != null ? String(data.prefixLen) : ""
        );
        setDns(data.dns ?? "");
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [publicKey]);

  async function save() {
    setSaving(true);
    setError(null);
    setSavedAt(null);
    try {
      const body: Record<string, unknown> = {
        gateway: gateway.trim() || null,
        dns: dns.trim() || null,
      };
      const trimmedPrefix = prefixLen.trim();
      body.prefixLen = trimmedPrefix === "" ? null : Number(trimmedPrefix);

      const res = await apiFetch("/api/admin/public-ips/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data?.error || `Request failed (${res.status})`);
      const next = data as PublicIpPoolConfigState;
      setConfig(next);
      setGateway(next.gateway ?? "");
      setPrefixLen(next.prefixLen != null ? String(next.prefixLen) : "");
      setDns(next.dns ?? "");
      setSavedAt(next.updatedAt ?? new Date().toISOString());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-4 rounded-2xl border border-[var(--card-border)] bg-[var(--card)]/50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">Pool routing config</h3>
        <span className="text-xs text-[var(--muted)]">
          Firestore <code className="rounded bg-[var(--background)] px-1">public_ips_config/default</code>
        </span>
      </div>
      <p className="mt-2 text-xs text-[var(--muted)]">
        Cloud-init <code className="rounded bg-[var(--background)] px-1">ipconfig0</code> needs
        a gateway. Without one, allocation is skipped even when addresses exist in the pool.
        Env vars (PUBLIC_IP_GATEWAY / PUBLIC_IP_PREFIX_LEN / PUBLIC_IP_DNS) are still honored as
        a fallback when these fields are blank.
      </p>
      {loading ? (
        <p className="mt-3 text-xs text-[var(--muted)]">Loading…</p>
      ) : (
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="block text-xs text-[var(--muted)]">Gateway (IPv4)</label>
            <input
              type="text"
              value={gateway}
              onChange={(e) => setGateway(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 text-sm font-mono"
              placeholder="23.116.71.254"
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--muted)]">Prefix length</label>
            <input
              type="number"
              min={0}
              max={32}
              value={prefixLen}
              onChange={(e) => setPrefixLen(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 text-sm font-mono"
              placeholder="32"
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--muted)]">DNS (comma-separated)</label>
            <input
              type="text"
              value={dns}
              onChange={(e) => setDns(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--card-border)] bg-[var(--background)] px-3 py-2 text-sm font-mono"
              placeholder="1.1.1.1,8.8.8.8"
            />
          </div>
        </div>
      )}
      {error && (
        <p className="mt-3 text-xs text-red-400">{error}</p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={saving || loading}
          className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--background)] hover:bg-[var(--accent-muted)] disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save config"}
        </button>
        {savedAt && (
          <span className="text-xs text-green-400">
            Saved {new Date(savedAt).toLocaleString()}
          </span>
        )}
        {!savedAt && config?.updatedAt && (
          <span className="text-xs text-[var(--muted)]">
            Last updated {new Date(config.updatedAt).toLocaleString()}
          </span>
        )}
      </div>
    </div>
  );
}
