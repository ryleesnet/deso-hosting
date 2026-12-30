/**
 * Appwrite persistence (server-side only).
 * Configure APPWRITE_* credentials in `.env` (see `.env.example`).
 */

import { getDb } from "@/lib/db-store";
import { attachOrderLogContext } from "@/lib/app-log";
import type { PaymentToken } from "@/lib/deso-tokens";

const COL_SERVICES = "services";
const COL_ORDERS = "orders";
const COL_SUBSCRIPTIONS = "subscriptions";
const COL_RENEWAL_TXS = "renewal_txs";
const COL_BILLING_DM_NOTIFICATIONS = "billing_dm_notifications";
/** Global OS images (label → cloud image file) shown at checkout and reinstall. */
const COL_OS_TEMPLATES = "os_templates";
/** Cached PayPal Product + Plan objects created for each `services/{id}` snapshot (see src/lib/paypal.ts). */
const COL_PAYPAL_PLANS = "paypal_plans";
/** Idempotency store for inbound PayPal webhook events, doc id = PayPal `event.id`. */
const COL_PAYPAL_EVENTS = "paypal_events";

const OS_TEMPLATE_ID_RE = /^[a-z][a-z0-9_-]{0,62}$/i;
const MAX_HOSTED_OS_TEMPLATES = 100;

/** Assignable OS image for checkout / reinstall; stored per plan or per order. */
export type ServiceImageProfile = {
  /** Stable slug for APIs (document-safe id). */
  id: string;
  /** Display name for checkout / dashboard / reinstall. */
  label: string;
  /**
   * Cloud-image filename (or absolute path) on the Proxmox host. New VMs and
   * reinstalls import this qcow2 via `cloudimg:import/<file>` (`qm importdisk`).
   *
   * Bare filenames are resolved against `PROXMOX_CLOUD_IMAGE_STORAGE` (default
   * `cloudimg`); values starting with `/` are used as absolute paths.
   */
  imageFile?: string;
  /**
   * @deprecated Leftover Proxmox template VMID from the old clone flow.
   * Ignored for provisioning; kept so existing database rows still parse.
   */
  templateVmid?: number;
};

export interface VPSService {
  id: string;
  name: string;
  description: string;
  vcpu: number;
  ram: number; // MB (MiB for Proxmox); admin uses GB → always multiple of 1024
  storage: number; // GB
  /** Monthly price in USD cents (e.g. 999 = $9.99). Primary catalogue price. */
  priceUsdCents?: number;
  /** @deprecated Legacy: DeSo nanos/mo when priceUsdCents was not used. */
  priceNanos?: number;
  /** @deprecated Prefer `TEMPLATE_CATALOG_JSON` or OS templates on individual orders (`orders.imageProfiles`). */
  proxmoxTemplate?: number;
  proxmoxNode?: string;
  /**
   * @deprecated Prefer storing OS templates per order (`orders.imageProfiles`)
   * or defining `TEMPLATE_CATALOG_JSON` in the environment instead of catalogue plans.
   */
  imageProfiles?: ServiceImageProfile[];
  active: boolean;
  /**
   * Admin-only plan flag. Testing plans are hidden from the public catalog and
   * checkout, only appear in `/api/services` when the caller is an admin, and
   * only admins can create orders against them (used for staging / smoke-test
   * SKUs like a $0.01 plan). Independent of `active` so admins can also mark a
   * testing plan inactive without changing its testing scope.
   */
  testing?: boolean;
  createdAt: string;
}

export interface Order {
  id: string;
  userId: string; // DeSo public key
  serviceId: string;
  vmid: number;
  node: string;
  status: "pending" | "provisioning" | "active" | "suspended" | "cancelled";
  createdAt: string;
  /** Set when status becomes `cancelled`; used for retention before database order doc is purged. */
  cancelledAt?: string;
  expiresAt?: string;
  /** Guest login name from DeSo username — applied via Proxmox cloud-init (ciuser). */
  vmLoginUsername?: string;
  /** Plaintext initial password; restrict database access in production. */
  vmLoginPassword?: string;
  /**
   * Optional caller-supplied Proxmox display name for the VM (validated
   * against Proxmox's DNS-friendly naming rules at order time). When empty we
   * fall back to `deso-<first 8 of orderId>`. Preserved across reinstalls so
   * the guest keeps its name after a full re-clone.
   */
  vmDisplayName?: string;
  /** Additional data disks beyond the plan root disk, sizes in GB (Proxmox). */
  extraDisksGb?: number[];
  /**
   * Image profile id installed after the last successful provision or reinstall.
   */
  cloneImageProfileId?: string;
  /**
   * @deprecated Leftover Proxmox template VMID from the old clone flow.
   */
  cloneTemplateVmid?: number;
  /**
   * Per-VPS override for the OS image catalogue. When empty/absent the host uses the global list
   * in the database `os_templates`, then `TEMPLATE_CATALOG_JSON`, then leftover plan fields on the SKU.
   */
  imageProfiles?: ServiceImageProfile[];
  /** Static public IPv4 from the pool (Proxmox cloud-init ipconfig0). */
  publicIpv4?: string;
  /**
   * OpenSSH public key lines for cloud-init `sshkeys` on Proxmox (newline-separated).
   * Private keys are never stored; use paste-at-order or one-time download for generated pairs.
   */
  cloudInitSshKeys?: string;
  /**
   * Last failure surfaced from the auto-provision/configure flow (clone, hardware, cloud-init).
   * Cleared on a successful retry. Populated when the VM was cloned but post-clone configuration
   * failed, so the dashboard can show the user *why* the order is stuck and offer a retry.
   */
  provisionError?: string;
  /** Optional second NIC on an isolated per-user VLAN for private VM-to-VM traffic (10.200.0.0/24). */
  privateLanEnabled?: boolean;
  /** Proxmox bridge tag; same value for all of this user's VMs that use private LAN. */
  privateLanVlan?: number;
  /** Assigned host address, e.g. 10.200.0.7 */
  privateLanIp?: string;
  /**
   * Set while upgrade/downgrade (halt → resize CPU/RAM/disk → start) runs on the hypervisor so
   * the dashboard can poll and disable overlapping actions.
   */
  adjustingPlan?: boolean;
  /**
   * Set while extra-disk attach/detach runs (guest stopped briefly).
   */
  hardwareMaintenance?: boolean;
  /** Set while a vzdump backup restore runs (stop → restore → start). */
  backupRestoreInProgress?: boolean;
  /**
   * When a plan change, disk change, or backup restore started.
   * The status poll clears those flags if this is older than the maintenance limit,
   * so a crashed background job cannot keep the dashboard reading database.
   */
  asyncJobStartedAt?: string;
  /**
   * Payment rail used to place this order. Absent on legacy DESO-only orders.
   * "paypal" means recurring billing is handled off-chain by PayPal (see
   * `paypalSubscriptionId`); everything else uses DeSo Identity transfers.
   */
  paymentProvider?: "deso" | "paypal";
  /**
   * Token used for the initial charge: DESO, DUSDC, or PAYPAL.
   * Absent on older orders; PayPal orders can still be identified by
   * `paymentProvider === "paypal"`.
   */
  paymentToken?: PaymentToken;
  /**
   * On-chain checkout transaction (hex or base58) for the initial DESO/dUSDC
   * payment. Used to refund that charge later. Absent on older orders.
   */
  paymentTxHash?: string;
  /**
   * PayPal Billing Agreement (Subscriptions v1) id for this order — present
   * when `paymentProvider === "paypal"`. We use it to (a) verify the initial
   * approval, (b) cancel/refund on VPS cancel, and (c) look up the current
   * `next_billing_time` when a `PAYMENT.SALE.COMPLETED` webhook arrives.
   */
  paypalSubscriptionId?: string;
  /** PayPal Plan id snapshot at order time (so we know what price + surcharge was captured). */
  paypalPlanId?: string;
  /** Payer email PayPal returned at approval — kept for support/refunds. */
  paypalPayerEmail?: string;
  /** Total USD cents PayPal is billing (base plan + surcharge); snapshot for admin display. */
  paypalMonthlyUsdCents?: number;
  /**
   * Paid upgrade that has not finished applying yet. Lets a retry skip a second
   * charge if Proxmox failed after the on-chain payment was accepted.
   */
  pendingHardwareChange?: {
    kind: "plan" | "disk_add";
    targetServiceId?: string;
    sizeGb?: number;
    txHash: string;
    paidUsdCents: number;
    paymentToken: "DESO" | "DUSDC";
    paidAt: string;
  };
  /** Mid-cycle upgrade / extra-disk payments collected after the original checkout. */
  hardwareChangePayments?: {
    txHash: string;
    paidAt: string;
    usdCents: number;
    paymentToken: "DESO" | "DUSDC";
    kind: "plan" | "disk_add";
  }[];
}

export interface Subscription {
  id: string;
  orderId: string;
  userId: string;
  lastPaymentAt: string;
  nextPaymentAt: string;
  amountNanos: number;
  status: "active" | "past_due" | "cancelled";
  /** Payment rail: "deso" (default) or "paypal". Absent = legacy DESO-only records. */
  paymentProvider?: "deso" | "paypal";
  /** PayPal Subscription id if this is billed through PayPal (mirrors `Order.paypalSubscriptionId`). */
  paypalSubscriptionId?: string;
}

function db() {
  return getDb();
}

/**
 * Orders this process has already loaded. The dashboard power poll uses it so
 * `/api/vm/live` can ask Proxmox without reading database again.
 */
const ownedVmCache = new Map<
  string,
  { userId: string; vmid: number; node: string; status: Order["status"] }
>();

function rememberOrderVm(order: Order) {
  ownedVmCache.set(order.id, {
    userId: order.userId,
    vmid: order.vmid,
    node: order.node,
    status: order.status,
  });
}

function forgetOrderVm(orderId: string) {
  ownedVmCache.delete(orderId);
}

/**
 * Order identity for the Proxmox power poll. Cache hits do not touch database.
 * A miss reads that one order and caches it.
 */
export async function getOrderForLiveStatus(
  orderId: string,
  userId: string
): Promise<
  | { id: string; userId: string; vmid: number; node: string; status: Order["status"] }
  | undefined
> {
  const cached = ownedVmCache.get(orderId);
  if (cached) {
    if (cached.userId !== userId) return undefined;
    return { id: orderId, ...cached };
  }
  const order = await getOrder(orderId);
  if (!order || order.userId !== userId) return undefined;
  return {
    id: order.id,
    userId: order.userId,
    vmid: order.vmid,
    node: order.node,
    status: order.status,
  };
}

/** Drop undefined fields so stored JSON stays compact. */
function toStoredDoc(obj: object): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

// Services (short TTL cache: catalog is small and changes rarely; cuts repeated reads from dashboard polling, etc.)

let servicesCache: { at: number; data: VPSService[] } | null = null;
const SERVICES_CACHE_MS = 60_000;

function invalidateServicesCache() {
  servicesCache = null;
}

export async function getServices(): Promise<VPSService[]> {
  const now = Date.now();
  if (servicesCache && now - servicesCache.at < SERVICES_CACHE_MS) {
    return servicesCache.data;
  }
  const snap = await db().collection(COL_SERVICES).get();
  const list = snap.docs.map(
    (d) => ({ id: d.id, ...d.data() }) as VPSService
  );
  const sorted = list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  servicesCache = { at: now, data: sorted };
  return sorted;
}

export async function getService(id: string): Promise<VPSService | undefined> {
  const cached = await getServices();
  const hit = cached.find((service) => service.id === id);
  if (hit) return hit;
  const doc = await db().collection(COL_SERVICES).doc(id).get();
  if (!doc.exists) return undefined;
  return { id: doc.id, ...doc.data() } as VPSService;
}

export async function addService(
  service: Omit<VPSService, "id" | "createdAt">
): Promise<VPSService> {
  const newService: VPSService = {
    ...service,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };
  await db()
    .collection(COL_SERVICES)
    .doc(newService.id)
    .set(toStoredDoc(newService));
  invalidateServicesCache();
  return newService;
}

export async function updateService(
  id: string,
  updates: Partial<Omit<VPSService, "id" | "createdAt">>
): Promise<VPSService | undefined> {
  const ref = db().collection(COL_SERVICES).doc(id);
  const cur = await ref.get();
  if (!cur.exists) return undefined;
  const merged = { ...cur.data(), ...updates };
  await ref.set(toStoredDoc(merged), { merge: true });
  const after = await ref.get();
  invalidateServicesCache();
  return { id: after.id, ...after.data() } as VPSService;
}

export async function deleteService(id: string): Promise<void> {
  await db().collection(COL_SERVICES).doc(id).delete();
  invalidateServicesCache();
}

// Orders

export async function getOrders(): Promise<Order[]> {
  const snap = await db().collection(COL_ORDERS).get();
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Order);
  for (const order of list) rememberOrderVm(order);
  return list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

export async function getOrdersByUser(userId: string): Promise<Order[]> {
  const snap = await db()
    .collection(COL_ORDERS)
    .where("userId", "==", userId)
    .get();
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Order);
  for (const order of list) rememberOrderVm(order);
  return list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

export async function getOrder(id: string): Promise<Order | undefined> {
  const doc = await db().collection(COL_ORDERS).doc(id).get();
  if (!doc.exists) return undefined;
  const order = { id: doc.id, ...doc.data() } as Order;
  rememberOrderVm(order);
  attachOrderLogContext(order);
  return order;
}

/** One order for a PayPal Billing Subscription id. Single-field equality; at most one read. */
export async function getOrderByPaypalSubscriptionId(
  subscriptionId: string
): Promise<Order | undefined> {
  const id = subscriptionId.trim();
  if (!id) return undefined;
  const snap = await db()
    .collection(COL_ORDERS)
    .where("paypalSubscriptionId", "==", id)
    .limit(1)
    .get();
  if (snap.empty) return undefined;
  const d = snap.docs[0];
  const order = { id: d.id, ...d.data() } as Order;
  rememberOrderVm(order);
  attachOrderLogContext(order);
  return order;
}

export async function addOrder(
  order: Omit<Order, "id" | "createdAt">
): Promise<Order> {
  const newOrder: Order = {
    ...order,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };
  await db()
    .collection(COL_ORDERS)
    .doc(newOrder.id)
    .set(toStoredDoc(newOrder));
  rememberOrderVm(newOrder);
  attachOrderLogContext(newOrder);
  return newOrder;
}

export async function updateOrder(
  id: string,
  updates: Partial<Omit<Order, "id" | "createdAt">>
): Promise<Order | undefined> {
  const ref = db().collection(COL_ORDERS).doc(id);
  const cur = await ref.get();
  if (!cur.exists) return undefined;
  await ref.set(
    toStoredDoc({ ...cur.data(), ...updates }),
    { merge: true }
  );
  const after = await ref.get();
  const updated = { id: after.id, ...after.data() } as Order;
  rememberOrderVm(updated);
  return updated;
}

// Subscriptions

export async function getSubscriptions(): Promise<Subscription[]> {
  const snap = await db().collection(COL_SUBSCRIPTIONS).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Subscription);
}

/** All subscriptions for a user (dashboard / billing); avoids reading every subscription in the project. */
export async function getSubscriptionsByUser(
  userId: string
): Promise<Subscription[]> {
  const snap = await db()
    .collection(COL_SUBSCRIPTIONS)
    .where("userId", "==", userId)
    .get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Subscription);
}

export async function getSubscriptionByOrder(
  orderId: string
): Promise<Subscription | undefined> {
  const snap = await db()
    .collection(COL_SUBSCRIPTIONS)
    .where("orderId", "==", orderId)
    .limit(1)
    .get();
  if (snap.empty) return undefined;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() } as Subscription;
}

export async function addSubscription(
  sub: Omit<Subscription, "id">
): Promise<Subscription> {
  const newSub: Subscription = {
    ...sub,
    id: crypto.randomUUID(),
  };
  await db()
    .collection(COL_SUBSCRIPTIONS)
    .doc(newSub.id)
    .set(toStoredDoc(newSub));
  return newSub;
}

export async function updateSubscription(
  id: string,
  updates: Partial<Omit<Subscription, "id">>
): Promise<Subscription | undefined> {
  const ref = db().collection(COL_SUBSCRIPTIONS).doc(id);
  const cur = await ref.get();
  if (!cur.exists) return undefined;
  await ref.set(
    toStoredDoc({ ...cur.data(), ...updates }),
    { merge: true }
  );
  const after = await ref.get();
  return { id: after.id, ...after.data() } as Subscription;
}

export async function deleteSubscription(id: string): Promise<void> {
  await db().collection(COL_SUBSCRIPTIONS).doc(id).delete();
}

export async function deleteOrder(id: string): Promise<void> {
  await db().collection(COL_ORDERS).doc(id).delete();
  forgetOrderVm(id);
}

/** Processed renewal payments (idempotency store; doc id = tx hash hex OR `paypal_<sale.id>`). */
export interface RenewalTxRecord {
  /**
   * For DESO/DUSDC: 64-char lower-case hex of the on-chain tx hash.
   * For PAYPAL:      `paypal_<PayPal sale/capture id>` (any string; not hex).
   */
  txHashHex: string;
  /** Legacy single-order records only — batch records use `orderIds`. */
  orderId?: string;
  /** Legacy single-order records only — batch records use `subscriptionIds`. */
  subscriptionId?: string;
  /**
   * Total DESO-equivalent nanos paid in this renewal transaction. For non-DESO
   * payment tokens (dUSDC, PayPal) this is the current-rate equivalent so
   * historical reporting stays in DESO-nanos units. For PayPal it may be `0`
   * when a rate is not readily available at webhook processing time.
   */
  amountNanos: number;
  /** Number of billing months covered (1–3). Omit on legacy records. */
  months?: number;
  /**
   * Payment token/rail used to pay this renewal. Omitted on legacy records
   * (which were all DESO-native BASIC_TRANSFERs).
   */
  paymentToken?: PaymentToken;
  /** Ordered set of order IDs covered by this single on-chain transaction (batch payments). */
  orderIds?: string[];
  /** Ordered set of subscription IDs covered (parallel to `orderIds`). */
  subscriptionIds?: string[];
  /** USD cents this payment represents (populated by PayPal webhook; optional otherwise). */
  usdCents?: number;
  processedAt: string;
}

/**
 * Normalize a renewal identifier into the canonical database doc id.
 * - DESO/DUSDC on-chain tx hash → lower-case, `0x`-stripped hex.
 * - PayPal sale id              → `paypal_<lower-cased id>` (any string).
 */
export function normalizeRenewalTxHashHex(raw: string): string {
  const t = raw.trim();
  const lower = t.toLowerCase();
  if (lower.startsWith("paypal_")) return lower;
  return lower.replace(/^0x/, "");
}

/** True if `id` looks like a PayPal renewal record (opaque id, not on-chain hex). */
function isPaypalRenewalId(id: string): boolean {
  return id.startsWith("paypal_");
}

const COL_ORDER_PAYMENT_CLAIMS = "order_payment_claims";

/**
 * Reserve an on-chain checkout payment so the same tx cannot provision two VMs.
 * Also rejects hashes already stored on an order or renewal record.
 */
export async function claimOrderPaymentTx(params: {
  txHashHex: string;
  userId: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const id = normalizeRenewalTxHashHex(params.txHashHex);
  if (!/^[0-9a-f]{64}$/.test(id)) {
    return { ok: false, reason: "Invalid payment transaction id" };
  }

  const existingRenewal = await getRenewalTxByHash(id);
  if (existingRenewal) {
    return {
      ok: false,
      reason: "This transaction was already used for a renewal",
    };
  }

  const orders = await getOrders();
  const reused = orders.find((order) => {
    const stored = order.paymentTxHash
      ? normalizeRenewalTxHashHex(order.paymentTxHash)
      : "";
    if (stored === id) return true;
    return (order.hardwareChangePayments ?? []).some(
      (payment) => normalizeRenewalTxHashHex(payment.txHash) === id
    );
  });
  if (reused) {
    return {
      ok: false,
      reason: "This transaction was already used for another order",
    };
  }

  try {
    await db().runTransaction(async (tx) => {
      const ref = db().collection(COL_ORDER_PAYMENT_CLAIMS).doc(id);
      const snap = await tx.get(ref);
      if (snap.exists) {
        throw new Error("PAYMENT_TX_ALREADY_CLAIMED");
      }
      tx.set(ref, {
        txHashHex: id,
        userId: params.userId,
        claimedAt: new Date().toISOString(),
      });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("PAYMENT_TX_ALREADY_CLAIMED")) {
      return {
        ok: false,
        reason: "This transaction was already used for another order",
      };
    }
    throw err;
  }

  return { ok: true };
}

export async function attachOrderPaymentClaim(
  txHashHex: string,
  orderId: string
): Promise<void> {
  const id = normalizeRenewalTxHashHex(txHashHex);
  if (!id) return;
  await db()
    .collection(COL_ORDER_PAYMENT_CLAIMS)
    .doc(id)
    .set({ orderId }, { merge: true });
}

export async function releaseOrderPaymentClaim(txHashHex: string): Promise<void> {
  const id = normalizeRenewalTxHashHex(txHashHex);
  if (!id) return;
  await db().collection(COL_ORDER_PAYMENT_CLAIMS).doc(id).delete();
}

export async function getRenewalTxByHash(
  txHashHex: string
): Promise<RenewalTxRecord | undefined> {
  const id = normalizeRenewalTxHashHex(txHashHex);
  if (!isPaypalRenewalId(id) && !/^[0-9a-f]{64}$/.test(id)) return undefined;
  const doc = await db().collection(COL_RENEWAL_TXS).doc(id).get();
  if (!doc.exists) return undefined;
  return doc.data() as RenewalTxRecord;
}

/** Every recorded renewal or PayPal sale, newest first. */
export async function listRenewalTxs(): Promise<RenewalTxRecord[]> {
  const snap = await db().collection(COL_RENEWAL_TXS).get();
  const list = snap.docs.map((d) => {
    const data = d.data() as RenewalTxRecord;
    return { ...data, txHashHex: data.txHashHex || d.id };
  });
  return list.sort((a, b) => (a.processedAt < b.processedAt ? 1 : -1));
}

export async function commitSubscriptionRenewalWithTxRecord(params: {
  txHashHex: string;
  orderId: string;
  subscriptionId: string;
  /** Total nanos for this payment (sum of months). PayPal renewals may pass 0 when no DESO rate is available. */
  totalPaidNanos: number;
  /** Months of coverage (1–3). */
  months: number;
  /** Snapshot: one month in nanos written to the subscription row. */
  subscriptionMonthlyNanos: number;
  /** Token used to pay; omit for legacy DESO renewals. */
  paymentToken?: PaymentToken;
  /** Optional USD cents amount for auditability (mainly populated by PayPal webhook). */
  usdCents?: number;
  lastPaymentAt: string;
  nextPaymentAt: string;
}): Promise<"applied" | "idempotent"> {
  const id = normalizeRenewalTxHashHex(params.txHashHex);
  const renewalRef = db().collection(COL_RENEWAL_TXS).doc(id);
  const subRef = db().collection(COL_SUBSCRIPTIONS).doc(params.subscriptionId);

  return db().runTransaction(async (transaction) => {
    const renewalSnap = await transaction.get(renewalRef);
    if (renewalSnap.exists) {
      const d = renewalSnap.data() as RenewalTxRecord;
      if (d.orderId !== params.orderId) {
        throw new Error("TX_CONFLICT_ORDER");
      }
      return "idempotent";
    }

    const subSnap = await transaction.get(subRef);
    if (!subSnap.exists) {
      throw new Error("SUBSCRIPTION_GONE");
    }

    const record: RenewalTxRecord = {
      txHashHex: id,
      orderId: params.orderId,
      subscriptionId: params.subscriptionId,
      amountNanos: params.totalPaidNanos,
      months: params.months,
      ...(params.paymentToken ? { paymentToken: params.paymentToken } : {}),
      ...(typeof params.usdCents === "number" && Number.isFinite(params.usdCents)
        ? { usdCents: Math.max(0, Math.floor(params.usdCents)) }
        : {}),
      processedAt: params.lastPaymentAt,
    };
    transaction.set(renewalRef, toStoredDoc(record));

    transaction.update(subRef, {
      lastPaymentAt: params.lastPaymentAt,
      nextPaymentAt: params.nextPaymentAt,
      status: "active",
      amountNanos: params.subscriptionMonthlyNanos,
    });

    return "applied";
  });
}

/**
 * Apply one on-chain transaction to N subscriptions atomically (batch renewal).
 *
 * Idempotency: The `renewal_txs/{txHash}` doc is authoritative for whether the
 * transaction has been consumed. If it exists we require its recorded
 * `orderIds` to match the caller's request exactly — this stops a payer from
 * paying $X to cover orders {A,B} and later trying to re-declare the same
 * tx as also covering {C,D}.
 */
export async function commitBatchSubscriptionRenewalWithTxRecord(params: {
  txHashHex: string;
  /** Deterministically ordered set of item updates (order + subscription + snapshot nanos + new dates). */
  items: Array<{
    orderId: string;
    subscriptionId: string;
    months: number;
    /** One-month snapshot for the subscription row. */
    subscriptionMonthlyNanos: number;
    /** Per-order share of the total tx amount (nanos, DESO-equivalent). */
    perOrderPaidNanos: number;
    nextPaymentAt: string;
  }>;
  /** Total DESO-equivalent nanos paid across all items. */
  totalPaidNanos: number;
  paymentToken?: PaymentToken;
  lastPaymentAt: string;
}): Promise<"applied" | "idempotent"> {
  const txId = normalizeRenewalTxHashHex(params.txHashHex);
  if (!isPaypalRenewalId(txId) && !/^[0-9a-f]{64}$/.test(txId)) {
    throw new Error("Invalid txHash");
  }
  if (params.items.length === 0) {
    throw new Error("Empty batch");
  }

  const orderIdsSorted = [...params.items]
    .map((i) => i.orderId)
    .sort((a, b) => a.localeCompare(b));

  const renewalRef = db().collection(COL_RENEWAL_TXS).doc(txId);
  const subRefs = params.items.map((i) => ({
    item: i,
    ref: db().collection(COL_SUBSCRIPTIONS).doc(i.subscriptionId),
  }));

  return db().runTransaction(async (transaction) => {
    const renewalSnap = await transaction.get(renewalRef);
    if (renewalSnap.exists) {
      const d = renewalSnap.data() as RenewalTxRecord;
      const recorded =
        (d.orderIds && d.orderIds.length ? d.orderIds : d.orderId ? [d.orderId] : []) ?? [];
      const recordedSorted = [...recorded].sort((a, b) => a.localeCompare(b));
      const same =
        recordedSorted.length === orderIdsSorted.length &&
        recordedSorted.every((id, idx) => id === orderIdsSorted[idx]);
      if (!same) {
        throw new Error("TX_CONFLICT_ORDER");
      }
      return "idempotent";
    }

    const subSnaps = await Promise.all(
      subRefs.map(async ({ item, ref }) => ({
        item,
        ref,
        snap: await transaction.get(ref),
      }))
    );
    for (const { snap } of subSnaps) {
      if (!snap.exists) throw new Error("SUBSCRIPTION_GONE");
    }

    const record: RenewalTxRecord = {
      txHashHex: txId,
      amountNanos: params.totalPaidNanos,
      months: params.items[0]?.months ?? 1,
      orderIds: orderIdsSorted,
      subscriptionIds: [...params.items]
        .sort((a, b) => a.orderId.localeCompare(b.orderId))
        .map((i) => i.subscriptionId),
      ...(params.paymentToken ? { paymentToken: params.paymentToken } : {}),
      processedAt: params.lastPaymentAt,
    };
    transaction.set(renewalRef, toStoredDoc(record));

    for (const { item, ref } of subRefs) {
      transaction.update(ref, {
        lastPaymentAt: params.lastPaymentAt,
        nextPaymentAt: item.nextPaymentAt,
        status: "active",
        amountNanos: item.subscriptionMonthlyNanos,
      });
    }

    return "applied";
  });
}

/** Admin-recorded off-chain payment — updates subscription dates and reactivates billing. */
export async function recordManualSubscriptionPayment(params: {
  subscriptionId: string;
  lastPaymentAt: string;
  nextPaymentAt: string;
}): Promise<void> {
  const updated = await updateSubscription(params.subscriptionId, {
    lastPaymentAt: params.lastPaymentAt,
    nextPaymentAt: params.nextPaymentAt,
    status: "active",
  });
  if (!updated) {
    throw new Error("SUBSCRIPTION_GONE");
  }
}

export type BillingDmNotificationKind =
  | "renewal_minus_5"
  | "renewal_due"
  | "renewal_plus_5"
  | "suspend_minus_5"
  | "suspend_due"
  | "suspend_plus_5"
  | "manual_past_due";

export interface BillingDmNotificationRecord {
  orderId: string;
  subscriptionId: string;
  userId: string;
  kind: BillingDmNotificationKind;
  /** UTC date key for the subscription `nextPaymentAt` when sent (billing cycle anchor). */
  billingAnchorDate: string;
  sentAt: string;
}

export async function getBillingDmNotification(
  orderId: string,
  kind: BillingDmNotificationKind,
  billingAnchorDate: string
): Promise<BillingDmNotificationRecord | undefined> {
  const id = `${orderId}:${kind}:${billingAnchorDate}`;
  const doc = await db().collection(COL_BILLING_DM_NOTIFICATIONS).doc(id).get();
  if (!doc.exists) return undefined;
  return doc.data() as BillingDmNotificationRecord;
}

export async function recordBillingDmNotification(
  record: BillingDmNotificationRecord
): Promise<void> {
  const id = `${record.orderId}:${record.kind}:${record.billingAnchorDate}`;
  await db()
    .collection(COL_BILLING_DM_NOTIFICATIONS)
    .doc(id)
    .set(toStoredDoc(record));
}

// --- Global OS templates (database `os_templates`) — checkout / reinstall catalogue

/** Admin row plus {@link ServiceImageProfile} shaped fields (document id == `id`). */
export type HostedOsTemplateRecord = ServiceImageProfile & {
  active: boolean;
  sortOrder: number;
  createdAt: string;
};

let hostedOsTemplatesCache: {
  at: number;
  data: ServiceImageProfile[];
} | null = null;

const HOSTED_OS_TEMPLATES_CACHE_MS = 30_000;

function invalidateHostedOsTemplatesCache(): void {
  hostedOsTemplatesCache = null;
}

function parseHostedTemplateDoc(
  docId: string,
  raw: Record<string, unknown>
): HostedOsTemplateRecord | null {
  if (!OS_TEMPLATE_ID_RE.test(docId)) return null;
  const label =
    typeof raw.label === "string"
      ? raw.label.trim().slice(0, 160)
      : "";
  if (!label) return null;
  const tvmidRaw = raw.templateVmid;
  const templateVmid =
    typeof tvmidRaw === "number"
      ? Math.floor(tvmidRaw)
      : parseInt(String(tvmidRaw ?? "").trim(), 10);
  const templateVmidSan =
    Number.isFinite(templateVmid) && templateVmid > 0 ? templateVmid : undefined;
  const active = raw.active !== false;
  const sortOrderRaw = raw.sortOrder;
  const sortOrder =
    typeof sortOrderRaw === "number" && Number.isFinite(sortOrderRaw)
      ? sortOrderRaw
      : typeof sortOrderRaw === "string"
        ? parseInt(sortOrderRaw, 10)
        : 0;
  const sortOrderSan = Number.isFinite(sortOrder) ? sortOrder : 0;
  const createdAt =
    typeof raw.createdAt === "string"
      ? raw.createdAt
      : new Date().toISOString();
  const imageFile =
    typeof raw.imageFile === "string" && raw.imageFile.trim()
      ? raw.imageFile.trim().slice(0, 512)
      : undefined;
  return {
    id: docId,
    label,
    active,
    sortOrder: sortOrderSan,
    createdAt,
    ...(templateVmidSan != null ? { templateVmid: templateVmidSan } : {}),
    ...(imageFile ? { imageFile } : {}),
  };
}

/** Active profiles for checkout/API (sorted). Short-TTL memoized inside this process. */
export async function readActiveOsTemplateProfiles(): Promise<ServiceImageProfile[]> {
  const now = Date.now();
  if (
    hostedOsTemplatesCache &&
    now - hostedOsTemplatesCache.at < HOSTED_OS_TEMPLATES_CACHE_MS
  ) {
    return hostedOsTemplatesCache.data;
  }
  const snap = await db().collection(COL_OS_TEMPLATES).get();
  const rows = snap.docs
    .map((d) => parseHostedTemplateDoc(d.id, d.data() as Record<string, unknown>))
    .filter((r): r is HostedOsTemplateRecord => r !== null && r.active && Boolean(r.imageFile?.trim()))
    .sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.label.localeCompare(b.label) ||
        a.id.localeCompare(b.id)
    )
    .map(({ id, label, templateVmid, imageFile }) => ({
      id,
      label,
      ...(templateVmid != null ? { templateVmid } : {}),
      ...(imageFile ? { imageFile } : {}),
    }));

  hostedOsTemplatesCache = { at: now, data: rows };
  return rows;
}

/** Full list including inactive templates (Admin UI). */
export async function listHostedOsTemplatesAdmin(): Promise<
  HostedOsTemplateRecord[]
> {
  const snap = await db().collection(COL_OS_TEMPLATES).get();
  const rows = snap.docs
    .map((d) => parseHostedTemplateDoc(d.id, d.data() as Record<string, unknown>))
    .filter((r): r is HostedOsTemplateRecord => r !== null)
    .sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.label.localeCompare(b.label) ||
        a.id.localeCompare(b.id)
    );
  return rows;
}

export async function createHostedOsTemplate(params: {
  id: string;
  label: string;
  active?: boolean;
  sortOrder?: number;
  imageFile?: string | null;
  /** @deprecated Ignored for provisioning; stored only if provided. */
  templateVmid?: number;
}): Promise<HostedOsTemplateRecord | { error: string }> {
  const id = params.id.trim().toLowerCase();
  if (!OS_TEMPLATE_ID_RE.test(id)) {
    return {
      error:
        'Template id must start with a letter and use only letters, numbers, underscores, and hyphens (max 63 chars after the first letter).',
    };
  }
  const label = params.label.trim().slice(0, 160);
  if (!label) {
    return { error: "Label is required." };
  }
  let imageFile: string | undefined;
  if (typeof params.imageFile === "string" && params.imageFile.trim()) {
    const validated = validateOsTemplateImageFile(params.imageFile);
    if (typeof validated === "object") return { error: validated.error };
    imageFile = validated;
  }
  if (!imageFile) {
    return { error: "Image file is required (qcow2 on the Proxmox import storage)." };
  }
  const tvmid = Math.floor(Number(params.templateVmid));
  const templateVmid =
    Number.isFinite(tvmid) && tvmid > 0 ? tvmid : undefined;
  const ref = db().collection(COL_OS_TEMPLATES).doc(id);
  const exists = await ref.get();
  if (exists.exists) return { error: `Template id "${id}" already exists.` };

  const countSnap = await db()
    .collection(COL_OS_TEMPLATES)
    .limit(MAX_HOSTED_OS_TEMPLATES + 1)
    .get();
  if (countSnap.docs.length >= MAX_HOSTED_OS_TEMPLATES) {
    return {
      error: `At most ${MAX_HOSTED_OS_TEMPLATES} global OS templates are allowed.`,
    };
  }

  const active = params.active !== false;
  const sortOrder =
    params.sortOrder != null && Number.isFinite(Number(params.sortOrder))
      ? Math.floor(Number(params.sortOrder))
      : 0;
  const createdAt = new Date().toISOString();

  await ref.set(
    toStoredDoc({
      label,
      active,
      sortOrder,
      createdAt,
      imageFile,
      ...(templateVmid != null ? { templateVmid } : {}),
    })
  );
  invalidateHostedOsTemplatesCache();
  return {
    id,
    label,
    active,
    sortOrder,
    createdAt,
    imageFile,
    ...(templateVmid != null ? { templateVmid } : {}),
  };
}

/**
 * Basic validation for a cloud-image reference stored on OS templates:
 * either a bare filename (resolved against `PROXMOX_CLOUD_IMAGE_DIR` at import
 * time) or an absolute host path. Reject shell metacharacters + `..` segments
 * so an admin typo cannot inject into the Proxmox API disk config string.
 */
export function validateOsTemplateImageFile(
  raw: string
): string | { error: string } {
  const s = raw.trim();
  if (!s) return { error: "Image file cannot be empty." };
  if (s.length > 512) return { error: "Image file path is too long." };
  if (/[\s"'`;|&$<>*?()\\]/.test(s)) {
    return { error: "Image file contains invalid characters." };
  }
  if (s.includes("..")) {
    return { error: "Image file must not contain '..' path segments." };
  }
  return s;
}

export async function updateHostedOsTemplate(
  id: string,
  updates: Partial<{
    label: string;
    templateVmid: number;
    active: boolean;
    sortOrder: number;
    /** `null` clears the imageFile. */
    imageFile: string | null;
  }>
): Promise<HostedOsTemplateRecord | { error: string } | undefined> {
  const docId = id.trim().toLowerCase();
  if (!OS_TEMPLATE_ID_RE.test(docId)) return { error: "Invalid template id." };
  const ref = db().collection(COL_OS_TEMPLATES).doc(docId);
  const cur = await ref.get();
  if (!cur.exists) return undefined;
  const curRow = parseHostedTemplateDoc(docId, cur.data() as Record<string, unknown>);
  if (!curRow) return { error: "Corrupt OS template row." };

  let label = curRow.label;
  if (typeof updates.label === "string") {
    label = updates.label.trim().slice(0, 160);
  }
  let templateVmid = curRow.templateVmid;
  if (updates.templateVmid != null) {
    const tvmid = Math.floor(Number(updates.templateVmid));
    if (!Number.isFinite(tvmid) || tvmid <= 0) {
      templateVmid = undefined;
    } else {
      templateVmid = tvmid;
    }
  }
  const active =
    typeof updates.active === "boolean" ? updates.active : curRow.active;
  const sortOrder =
    updates.sortOrder != null && Number.isFinite(Number(updates.sortOrder))
      ? Math.floor(Number(updates.sortOrder))
      : curRow.sortOrder;

  if (!label) return { error: "Label cannot be empty." };

  let imageFile: string | undefined = curRow.imageFile;
  let imageFileFieldChanged = false;
  if (updates.imageFile === null) {
    imageFile = undefined;
    imageFileFieldChanged = true;
  } else if (typeof updates.imageFile === "string") {
    const trimmed = updates.imageFile.trim();
    if (trimmed === "") {
      imageFile = undefined;
    } else {
      const validated = validateOsTemplateImageFile(trimmed);
      if (typeof validated === "object") return { error: validated.error };
      imageFile = validated;
    }
    imageFileFieldChanged = true;
  }

  if (!imageFile) {
    return { error: "Image file is required (qcow2 on the Proxmox import storage)." };
  }

  const merged: HostedOsTemplateRecord = {
    id: docId,
    label,
    active,
    sortOrder,
    createdAt: curRow.createdAt,
    imageFile,
    ...(templateVmid != null ? { templateVmid } : {}),
  };

  const docPatch: Record<string, unknown> = {
    label,
    active,
    sortOrder,
    createdAt: curRow.createdAt,
    imageFile,
    templateVmid: templateVmid ?? null,
  };

  await ref.set(toStoredDoc(docPatch), { merge: true });
  invalidateHostedOsTemplatesCache();
  return merged;
}

export async function deleteHostedOsTemplate(
  id: string
): Promise<boolean> {
  const docId = id.trim().toLowerCase();
  if (!OS_TEMPLATE_ID_RE.test(docId)) return false;
  const ref = db().collection(COL_OS_TEMPLATES).doc(docId);
  const cur = await ref.get();
  if (!cur.exists) return false;
  await ref.delete();
  invalidateHostedOsTemplatesCache();
  return true;
}

// --- PayPal ----------------------------------------------------------------

/**
 * Cached PayPal Product + Plan (Billing Plans v1) for a given priced snapshot.
 * Keyed by `${serviceId}:${monthlyUsdCents}:${env}` so a price change or an env
 * switch (sandbox↔live) allocates a fresh Plan instead of reusing a stale one.
 */
export interface PaypalPlanRecord {
  /** `${serviceId}:${monthlyUsdCents}:${env}` */
  id: string;
  serviceId: string;
  /** Monthly total including any PayPal surcharge, in USD cents. */
  monthlyUsdCents: number;
  /** "sandbox" | "live" */
  env: string;
  /** PayPal Catalog Product id (`PROD-...`). */
  paypalProductId: string;
  /** PayPal Billing Plan id (`P-...`). */
  paypalPlanId: string;
  createdAt: string;
}

export function paypalPlanCacheId(
  serviceId: string,
  monthlyUsdCents: number,
  env: string
): string {
  return `${serviceId}:${Math.max(0, Math.floor(monthlyUsdCents))}:${env}`;
}

export async function getPaypalPlanRecord(
  id: string
): Promise<PaypalPlanRecord | undefined> {
  const doc = await db().collection(COL_PAYPAL_PLANS).doc(id).get();
  if (!doc.exists) return undefined;
  return doc.data() as PaypalPlanRecord;
}

export async function putPaypalPlanRecord(rec: PaypalPlanRecord): Promise<void> {
  await db().collection(COL_PAYPAL_PLANS).doc(rec.id).set(toStoredDoc(rec));
}

/**
 * PayPal webhook event idempotency: we `set` the event id inside a transaction
 * with `create` semantics; a duplicate delivery finds the doc and skips.
 */
export async function recordPaypalEventIfNew(
  eventId: string,
  eventType: string
): Promise<"new" | "duplicate"> {
  const trimmed = eventId.trim();
  if (!trimmed) return "duplicate";
  const ref = db().collection(COL_PAYPAL_EVENTS).doc(trimmed);
  try {
    await ref.create({
      eventId: trimmed,
      eventType,
      processedAt: new Date().toISOString(),
    });
    return "new";
  } catch (e) {
    // database `create` throws when the doc already exists — treat as duplicate.
    const msg = e instanceof Error ? e.message : String(e);
    if (/already exists/i.test(msg)) return "duplicate";
    throw e;
  }
}
