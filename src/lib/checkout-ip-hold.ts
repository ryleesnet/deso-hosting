/**
 * Short-lived public-IP holds for in-progress checkouts.
 *
 * Capacity checks alone cannot stop a burst of buyers from paying after the
 * last addresses are gone. Checkout now reserves one IP for the signed-in
 * user before PayPal / DeSo payment starts. The hold is converted to a normal
 * assignment when the order is created, released if the buyer cancels, and
 * expired automatically if checkout is abandoned.
 */

import { FieldValue } from "firebase-admin/firestore";
import { getFirestoreDb } from "@/lib/firebase-admin";
import {
  PUBLIC_IPS_COLLECTION,
  countHeldPublicIpsForUser,
  type PublicIpRecord,
} from "@/lib/public-ip-store";
import { isPublicIpPoolConfigured } from "@/lib/public-ip-pool";
import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";

const COL_CHECKOUT_HOLDS = "checkout_ip_holds";
export const CHECKOUT_IP_HOLD_TTL_MS = 30 * 60 * 1000;

export type CheckoutIpHold = {
  userId: string;
  address: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

function nowIso(d = new Date()): string {
  return d.toISOString();
}

function expiresAtIso(from = new Date()): string {
  return new Date(from.getTime() + CHECKOUT_IP_HOLD_TTL_MS).toISOString();
}

function isExpired(expiresAt: string | undefined, now = Date.now()): boolean {
  if (!expiresAt?.trim()) return true;
  const t = Date.parse(expiresAt);
  return !Number.isFinite(t) || t <= now;
}

function unusedCheckoutHold(
  data: Partial<PublicIpRecord>,
  userId: string
): boolean {
  if (data.checkoutHold !== true) return false;
  if (data.reservedForUserId?.trim() !== userId) return false;
  if (data.orderId?.trim()) return false;
  if (data.status === "assigned") return false;
  return true;
}

async function unusedHoldAddressForUser(
  userId: string
): Promise<string | null> {
  const snap = await getFirestoreDb()
    .collection(PUBLIC_IPS_COLLECTION)
    .where("reservedForUserId", "==", userId)
    .get();
  const held = snap.docs.find((doc) => {
    const data = doc.data() as PublicIpRecord;
    if (data.reservedForUserId?.trim() !== userId) return false;
    if (data.orderId?.trim()) return false;
    if (data.status === "assigned") return false;
    return true;
  });
  if (!held) return null;
  const data = held.data() as PublicIpRecord;
  return data.address?.trim() || held.id;
}

/**
 * Drop abandoned checkout holds so those addresses can return to the pool.
 * Durable admin / waitlist holds are left alone.
 */
export async function releaseExpiredCheckoutIpHolds(): Promise<number> {
  const db = getFirestoreDb();
  const now = Date.now();
  const snap = await db.collection(COL_CHECKOUT_HOLDS).get();
  let released = 0;

  for (const doc of snap.docs) {
    const row = doc.data() as Partial<CheckoutIpHold>;
    if (!isExpired(row.expiresAt, now)) continue;
    const userId = String(row.userId ?? doc.id).trim();
    const address = String(row.address ?? "").trim();
    if (userId && address) {
      const releasedIp = await releaseCheckoutHoldAddress(userId, address);
      if (releasedIp) released += 1;
    }
    await doc.ref.delete();
  }

  return released;
}

async function releaseCheckoutHoldAddress(
  userId: string,
  address: string
): Promise<boolean> {
  const db = getFirestoreDb();
  const ref = db.collection(PUBLIC_IPS_COLLECTION).doc(address);
  const now = nowIso();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const data = snap.data() as PublicIpRecord;
    if (!unusedCheckoutHold(data, userId)) return false;
    tx.update(ref, {
      status: "available",
      userId: FieldValue.delete(),
      reservedForUserId: FieldValue.delete(),
      checkoutHold: FieldValue.delete(),
      checkoutHoldExpiresAt: FieldValue.delete(),
      orderId: FieldValue.delete(),
      vmid: FieldValue.delete(),
      node: FieldValue.delete(),
      assignedAt: FieldValue.delete(),
      updatedAt: now,
    });
    return true;
  });
}

/**
 * Reserve one public IP for this user for the checkout window.
 * Reuses an existing unused hold (checkout, waitlist, or admin reservation).
 * One user can hold at most one unused address.
 */
export async function acquireCheckoutIpHold(
  userId: string
): Promise<{ address: string | null; expiresAt: string | null; skipped: boolean }> {
  const uid = userId.trim();
  if (!uid) throw new Error("Authentication required");

  if (!(await isPublicIpPoolConfigured())) {
    return { address: null, expiresAt: null, skipped: true };
  }

  await releaseExpiredCheckoutIpHolds();
  const { fulfillAvailableIpsForQueues } = await import("@/lib/ip-hold-queue");
  await fulfillAvailableIpsForQueues();

  const existingAddress = await unusedHoldAddressForUser(uid);
  if (existingAddress) {
    const expiresAt = await refreshCheckoutHoldIfOwned(uid, existingAddress);
    return { address: existingAddress, expiresAt, skipped: false };
  }

  if ((await countHeldPublicIpsForUser(uid)) > 0) {
    const address = await unusedHoldAddressForUser(uid);
    return { address, expiresAt: null, skipped: false };
  }

  const db = getFirestoreDb();
  const lockRef = db.collection(COL_CHECKOUT_HOLDS).doc(uid);
  const now = new Date();
  const createdAt = nowIso(now);
  const expiresAt = expiresAtIso(now);

  const address = await db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(lockRef);
    if (lockSnap.exists) {
      const lock = lockSnap.data() as Partial<CheckoutIpHold>;
      const lockedAddress = String(lock.address ?? "").trim();
      if (lockedAddress && !isExpired(lock.expiresAt, now.getTime())) {
        const ipRef = db.collection(PUBLIC_IPS_COLLECTION).doc(lockedAddress);
        const ipSnap = await tx.get(ipRef);
        if (ipSnap.exists && unusedCheckoutHold(ipSnap.data() as PublicIpRecord, uid)) {
          tx.update(ipRef, {
            checkoutHoldExpiresAt: expiresAt,
            updatedAt: createdAt,
          });
          tx.set(lockRef, {
            userId: uid,
            address: lockedAddress,
            expiresAt,
            createdAt: String(lock.createdAt ?? createdAt),
            updatedAt: createdAt,
          });
          return lockedAddress;
        }
      }
    }

    const heldSnap = await tx.get(
      db.collection(PUBLIC_IPS_COLLECTION).where("reservedForUserId", "==", uid)
    );
    const existingHeld = heldSnap.docs.find((doc) => {
      const data = doc.data() as PublicIpRecord;
      if (data.orderId?.trim()) return false;
      if (data.status === "assigned") return false;
      return true;
    });
    if (existingHeld) {
      const data = existingHeld.data() as PublicIpRecord;
      return data.address?.trim() || existingHeld.id;
    }

    const availableSnap = await tx.get(
      db
        .collection(PUBLIC_IPS_COLLECTION)
        .where("status", "==", "available")
        .limit(48)
    );
    const candidates = availableSnap.docs.filter((doc) => {
      const data = doc.data() as PublicIpRecord;
      return !data.reservedForUserId?.trim() && !data.orderId?.trim();
    });
    const chosen = candidates[0];
    if (!chosen) {
      throw new Error(NEW_VPS_CAPACITY_MESSAGE);
    }

    const data = chosen.data() as PublicIpRecord;
    const addr = data.address?.trim() || chosen.id;
    tx.update(chosen.ref, {
      status: "reserved",
      userId: uid,
      reservedForUserId: uid,
      checkoutHold: true,
      checkoutHoldExpiresAt: expiresAt,
      orderId: FieldValue.delete(),
      vmid: FieldValue.delete(),
      node: FieldValue.delete(),
      assignedAt: FieldValue.delete(),
      updatedAt: createdAt,
    });
    tx.set(lockRef, {
      userId: uid,
      address: addr,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    });
    return addr;
  });

  return { address, expiresAt, skipped: false };
}

async function refreshCheckoutHoldIfOwned(
  userId: string,
  address: string
): Promise<string | null> {
  const db = getFirestoreDb();
  const ipRef = db.collection(PUBLIC_IPS_COLLECTION).doc(address);
  const lockRef = db.collection(COL_CHECKOUT_HOLDS).doc(userId);
  const now = new Date();
  const updatedAt = nowIso(now);
  const expiresAt = expiresAtIso(now);

  return db.runTransaction(async (tx) => {
    const ipSnap = await tx.get(ipRef);
    if (!ipSnap.exists) return null;
    const data = ipSnap.data() as PublicIpRecord;
    if (!unusedCheckoutHold(data, userId)) {
      return data.checkoutHoldExpiresAt ?? null;
    }
    tx.update(ipRef, {
      checkoutHoldExpiresAt: expiresAt,
      updatedAt,
    });
    const lockSnap = await tx.get(lockRef);
    const createdAt = lockSnap.exists
      ? String((lockSnap.data() as Partial<CheckoutIpHold>).createdAt ?? updatedAt)
      : updatedAt;
    tx.set(lockRef, {
      userId,
      address,
      expiresAt,
      createdAt,
      updatedAt,
    });
    return expiresAt;
  });
}

/** Release this user's unused checkout hold. Waitlist / admin holds stay put. */
export async function releaseCheckoutIpHold(userId: string): Promise<void> {
  const uid = userId.trim();
  if (!uid) return;

  const db = getFirestoreDb();
  const lockRef = db.collection(COL_CHECKOUT_HOLDS).doc(uid);
  const lockSnap = await lockRef.get();
  if (!lockSnap.exists) return;

  const lock = lockSnap.data() as Partial<CheckoutIpHold>;
  const address = String(lock.address ?? "").trim();
  if (address) {
    await releaseCheckoutHoldAddress(uid, address);
  }
  await lockRef.delete();

  const { fulfillAvailableIpsForQueues } = await import("@/lib/ip-hold-queue");
  await fulfillAvailableIpsForQueues();
}

/**
 * Order creation succeeded: keep the IP reserved for this user until
 * provisioning assigns it, but drop the checkout lock / expiry.
 */
export async function consumeCheckoutIpHold(userId: string): Promise<void> {
  const uid = userId.trim();
  if (!uid) return;

  const db = getFirestoreDb();
  const lockRef = db.collection(COL_CHECKOUT_HOLDS).doc(uid);
  const lockSnap = await lockRef.get();
  if (!lockSnap.exists) return;

  const lock = lockSnap.data() as Partial<CheckoutIpHold>;
  const address = String(lock.address ?? "").trim();
  if (address) {
    const ipRef = db.collection(PUBLIC_IPS_COLLECTION).doc(address);
    const ipSnap = await ipRef.get();
    if (ipSnap.exists) {
      const data = ipSnap.data() as PublicIpRecord;
      if (unusedCheckoutHold(data, uid)) {
        await ipRef.update({
          checkoutHold: true,
          checkoutHoldExpiresAt: FieldValue.delete(),
          updatedAt: nowIso(),
        });
      }
    }
  }
  await lockRef.delete();
}
