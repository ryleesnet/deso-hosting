/**
 * Pending IP holds and the customer waitlist.
 *
 * Admin reservations can be queued for a public key before an address is free.
 * Signed-in users can hold a plan with no payment. When an IP is released it is
 * claimed for the oldest admin reservation first, then the oldest waiting user,
 * so checkout never reopens on that address while someone is queued.
 */

import { FieldValue, getDb } from "@/lib/db-store";
import { getService } from "@/lib/db";
import {
  adminReleasePublicIpUserHold,
  adminReservePublicIpForUser,
  countHeldPublicIpsForUser,
  listPublicIpRecords,
  looksLikeDesoPublicKey,
} from "@/lib/public-ip-store";
import { isNewVpsCreationEnabled } from "@/lib/public-ip-pool";
import { sendDesoDirectMessage } from "@/lib/deso-dm";
import { fetchDesoUsernameByPublicKey } from "@/lib/deso-profile";

const COL_ADMIN_HOLDS = "ip_hold_reservations";
const COL_WAITLIST = "vps_waitlist";

export type AdminHoldStatus = "pending" | "fulfilled" | "cancelled";
export type WaitlistStatus = "waiting" | "ready" | "cancelled" | "fulfilled";

export interface AdminHoldReservation {
  id: string;
  userId: string;
  status: AdminHoldStatus;
  address?: string;
  createdAt: string;
  fulfilledAt?: string;
  cancelledAt?: string;
}

export interface VpsWaitlistEntry {
  id: string;
  userId: string;
  serviceId: string;
  status: WaitlistStatus;
  address?: string;
  createdAt: string;
  readyAt?: string;
  notifiedAt?: string;
  dmError?: string;
  cancelledAt?: string;
  fulfilledAt?: string;
  fulfilledOrderId?: string;
}

export interface UserWaitlistView {
  entry: VpsWaitlistEntry | null;
  queuePosition: number | null;
  serviceName: string | null;
  continuePath: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function appBaseUrl(): string {
  const base =
    process.env.APP_PUBLIC_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    "";
  return base.replace(/\/$/, "");
}

function continuePathFor(entry: Pick<VpsWaitlistEntry, "serviceId">): string {
  return `/services/${entry.serviceId}/order`;
}

async function greeting(userId: string): Promise<string> {
  const username = await fetchDesoUsernameByPublicKey(userId);
  if (username) return `@${username.replace(/^@/, "")}`;
  return "there";
}

function mapAdminHold(
  id: string,
  data: Partial<AdminHoldReservation>
): AdminHoldReservation {
  return {
    id,
    userId: String(data.userId ?? ""),
    status: (data.status as AdminHoldStatus) || "pending",
    address: data.address,
    createdAt: String(data.createdAt ?? ""),
    fulfilledAt: data.fulfilledAt,
    cancelledAt: data.cancelledAt,
  };
}

function mapWaitlist(
  id: string,
  data: Partial<VpsWaitlistEntry>
): VpsWaitlistEntry {
  return {
    id,
    userId: String(data.userId ?? ""),
    serviceId: String(data.serviceId ?? ""),
    status: (data.status as WaitlistStatus) || "waiting",
    address: data.address,
    createdAt: String(data.createdAt ?? ""),
    readyAt: data.readyAt,
    notifiedAt: data.notifiedAt,
    dmError: data.dmError,
    cancelledAt: data.cancelledAt,
    fulfilledAt: data.fulfilledAt,
    fulfilledOrderId: data.fulfilledOrderId,
  };
}

export async function listAdminHoldReservations(): Promise<
  AdminHoldReservation[]
> {
  const snap = await getDb().collection(COL_ADMIN_HOLDS).get();
  return snap.docs
    .map((d) => mapAdminHold(d.id, d.data() as Partial<AdminHoldReservation>))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function listWaitlistEntries(): Promise<VpsWaitlistEntry[]> {
  const snap = await getDb().collection(COL_WAITLIST).get();
  return snap.docs
    .map((d) => mapWaitlist(d.id, d.data() as Partial<VpsWaitlistEntry>))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function pendingAdminHolds(): Promise<AdminHoldReservation[]> {
  const all = await listAdminHoldReservations();
  return all.filter((r) => r.status === "pending");
}

async function waitingUsers(): Promise<VpsWaitlistEntry[]> {
  const all = await listWaitlistEntries();
  return all.filter((e) => e.status === "waiting");
}

async function activeWaitlistForUser(
  userId: string
): Promise<VpsWaitlistEntry | null> {
  const uid = userId.trim();
  const snap = await getDb()
    .collection(COL_WAITLIST)
    .where("userId", "==", uid)
    .get();
  const active = snap.docs
    .map((d) => mapWaitlist(d.id, d.data() as Partial<VpsWaitlistEntry>))
    .filter((e) => e.status === "waiting" || e.status === "ready")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return active[0] ?? null;
}

async function notifyUser(params: {
  userId: string;
  message: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    return await sendDesoDirectMessage(params.userId, params.message);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "DM send failed",
    };
  }
}

async function notifyAdminHoldReady(
  userId: string,
  address: string
): Promise<void> {
  const greet = await greeting(userId);
  const base = appBaseUrl();
  const link = base ? `${base}/services` : "/services";
  const message =
    `Hi ${greet}, a DeSoHosting public IP (${address}) is now reserved for your account. ` +
    `Sign in and create your VPS when you are ready. You will not be charged until you complete checkout: ${link}`;
  const sent = await notifyUser({ userId, message });
  if (!sent.ok) {
    console.warn(`[ip-hold-queue] admin-hold DM failed for ${userId}: ${sent.error}`);
  }
}

async function notifyWaitlistReady(entry: VpsWaitlistEntry): Promise<void> {
  const service = await getService(entry.serviceId);
  const plan = service?.name?.trim() || "VPS";
  const greet = await greeting(entry.userId);
  const path = continuePathFor(entry);
  const base = appBaseUrl();
  const link = base ? `${base}${path}` : path;
  const message =
    `Hi ${greet}, your ${plan} hold is ready. Sign in to finish creating and paying for the VPS. ` +
    `You are not charged until you complete checkout: ${link}`;
  const sent = await notifyUser({ userId: entry.userId, message });
  const ref = getDb().collection(COL_WAITLIST).doc(entry.id);
  if (sent.ok) {
    await ref.update({ notifiedAt: nowIso(), dmError: FieldValue.delete() });
  } else {
    await ref.update({ dmError: sent.error });
    console.warn(
      `[ip-hold-queue] waitlist DM failed for ${entry.userId}: ${sent.error}`
    );
  }
}

async function claimAvailableIpForUser(
  address: string,
  userId: string
): Promise<boolean> {
  try {
    await adminReservePublicIpForUser({ address, userId });
    return true;
  } catch (err) {
    console.warn(
      `[ip-hold-queue] could not hold ${address} for ${userId}:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/**
 * Assign free addresses to queued admin holds, then waiting customers.
 * Safe to call often; already-held or assigned IPs are skipped.
 */
let lastQueueFulfillAt = 0;
const QUEUE_FULFILL_MIN_MS = 20_000;

/** Drain the IP queues at most once per interval. Used by read-only storefront checks. */
export async function fulfillAvailableIpsForQueuesThrottled(): Promise<void> {
  const now = Date.now();
  if (now - lastQueueFulfillAt < QUEUE_FULFILL_MIN_MS) return;
  lastQueueFulfillAt = now;
  await fulfillAvailableIpsForQueues();
}

export async function fulfillAvailableIpsForQueues(): Promise<void> {
  lastQueueFulfillAt = Date.now();
  const { releaseExpiredCheckoutIpHolds } = await import("@/lib/checkout-ip-hold");
  await releaseExpiredCheckoutIpHolds();
  for (let i = 0; i < 32; i++) {
    const ips = (await listPublicIpRecords())
      .filter(
        (ip) =>
          ip.status === "available" &&
          !ip.orderId?.trim() &&
          !ip.reservedForUserId?.trim()
      )
      .sort((a, b) =>
        a.address.localeCompare(b.address, undefined, { numeric: true })
      );
    const ip = ips[0];
    if (!ip) return;

    const adminQueue = await pendingAdminHolds();
    const adminNext = adminQueue[0];
    if (adminNext) {
      const held = await claimAvailableIpForUser(ip.address, adminNext.userId);
      if (!held) continue;
      await getDb()
        .collection(COL_ADMIN_HOLDS)
        .doc(adminNext.id)
        .update({
          status: "fulfilled",
          address: ip.address,
          fulfilledAt: nowIso(),
        });
      await notifyAdminHoldReady(adminNext.userId, ip.address);
      continue;
    }

    const waitQueue = await waitingUsers();
    const waiter = waitQueue[0];
    if (!waiter) return;

    const held = await claimAvailableIpForUser(ip.address, waiter.userId);
    if (!held) continue;
    const readyAt = nowIso();
    await getDb().collection(COL_WAITLIST).doc(waiter.id).update({
      status: "ready",
      address: ip.address,
      readyAt,
    });
    await notifyWaitlistReady({
      ...waiter,
      status: "ready",
      address: ip.address,
      readyAt,
    });
  }
}

export async function enqueueAdminHoldReservation(
  userId: string
): Promise<AdminHoldReservation> {
  const uid = userId.trim();
  if (!looksLikeDesoPublicKey(uid)) {
    throw new Error("Valid DeSo public key is required");
  }

  const existing = (await pendingAdminHolds()).find((r) => r.userId === uid);
  if (existing) {
    await fulfillAvailableIpsForQueues();
    return existing;
  }

  const id = crypto.randomUUID();
  const row: AdminHoldReservation = {
    id,
    userId: uid,
    status: "pending",
    createdAt: nowIso(),
  };
  await getDb().collection(COL_ADMIN_HOLDS).doc(id).set(row);
  await fulfillAvailableIpsForQueues();
  const snap = await getDb().collection(COL_ADMIN_HOLDS).doc(id).get();
  return mapAdminHold(id, (snap.data() ?? row) as Partial<AdminHoldReservation>);
}

export async function cancelAdminHoldReservation(id: string): Promise<void> {
  const ref = getDb().collection(COL_ADMIN_HOLDS).doc(id.trim());
  const snap = await ref.get();
  if (!snap.exists) throw new Error("Reservation not found");
  const row = mapAdminHold(snap.id, snap.data() as Partial<AdminHoldReservation>);
  if (row.status !== "pending") {
    throw new Error("Only a pending reservation can be cancelled");
  }
  await ref.update({ status: "cancelled", cancelledAt: nowIso() });
}

export async function joinVpsWaitlist(params: {
  userId: string;
  serviceId: string;
}): Promise<VpsWaitlistEntry> {
  const userId = params.userId.trim();
  const serviceId = params.serviceId.trim();
  if (!userId) throw new Error("Authentication required");
  if (!serviceId) throw new Error("serviceId is required");

  const service = await getService(serviceId);
  if (!service || (!service.active && !service.testing)) {
    throw new Error("Service not found");
  }

  await fulfillAvailableIpsForQueues();

  const existing = await activeWaitlistForUser(userId);
  if (existing) return existing;

  if ((await countHeldPublicIpsForUser(userId)) > 0) {
    throw new Error(
      "An IP is already reserved for your account. Continue to checkout to create your VPS."
    );
  }
  if (await isNewVpsCreationEnabled(userId)) {
    throw new Error("A VPS is available now. Order a plan instead of joining the hold queue.");
  }

  const id = crypto.randomUUID();
  const row: VpsWaitlistEntry = {
    id,
    userId,
    serviceId,
    status: "waiting",
    createdAt: nowIso(),
  };
  await getDb().collection(COL_WAITLIST).doc(id).set(row);
  return row;
}

export async function leaveVpsWaitlist(userId: string): Promise<void> {
  const entry = await activeWaitlistForUser(userId);
  if (!entry) throw new Error("You are not holding a plan");

  if (entry.status === "ready" && entry.address?.trim()) {
    try {
      await adminReleasePublicIpUserHold(entry.address);
    } catch (err) {
      console.warn(
        `[ip-hold-queue] could not release waitlist IP ${entry.address}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  await getDb().collection(COL_WAITLIST).doc(entry.id).update({
    status: "cancelled",
    cancelledAt: nowIso(),
  });
  await fulfillAvailableIpsForQueues();
}

export async function markWaitlistFulfilledForUser(
  userId: string,
  orderId: string
): Promise<void> {
  const entry = await activeWaitlistForUser(userId);
  if (!entry) return;
  await getDb().collection(COL_WAITLIST).doc(entry.id).update({
    status: "fulfilled",
    fulfilledAt: nowIso(),
    fulfilledOrderId: orderId,
  });
}

export async function getUserWaitlistView(
  userId: string
): Promise<UserWaitlistView> {
  await fulfillAvailableIpsForQueuesThrottled();
  const entry = await activeWaitlistForUser(userId);
  if (!entry) {
    return {
      entry: null,
      queuePosition: null,
      serviceName: null,
      continuePath: null,
    };
  }
  const service = await getService(entry.serviceId);
  let queuePosition: number | null = null;
  if (entry.status === "waiting") {
    const waiting = await waitingUsers();
    queuePosition = waiting.findIndex((e) => e.id === entry.id) + 1;
    if (queuePosition <= 0) queuePosition = waiting.length + 1;
  }
  return {
    entry,
    queuePosition,
    serviceName: service?.name ?? null,
    continuePath:
      entry.status === "ready" ? continuePathFor(entry) : `/services`,
  };
}
