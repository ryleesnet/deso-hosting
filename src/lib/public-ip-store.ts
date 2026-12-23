/**
 * Firestore-backed public IPv4 inventory: each address is a document so you can
 * see assignment (user / order / VM) in the Firebase console or future admin UI.
 */

import { FieldValue } from "firebase-admin/firestore";
import { randomInt } from "crypto";
import { getFirestoreDb } from "@/lib/firebase-admin";

const COL_PUBLIC_IPS = "public_ips";

export type PublicIpStatus = "available" | "assigned" | "reserved";

export interface PublicIpRecord {
  address: string;
  status: PublicIpStatus;
  /** DeSo public key */
  userId?: string;
  /**
   * DeSo public key this address is held for. Survives assign/release so a
   * cancelled VM returns the IP to that user instead of the shared pool.
   * The user does not need an account yet — matching happens at login/order.
   */
  reservedForUserId?: string;
  /**
   * True while this address is held for an in-progress checkout or a just-paid
   * order that has not been assigned yet. Distinguishes that temporary hold
   * from a durable admin / waitlist reservation.
   */
  checkoutHold?: boolean;
  /** Present only while a checkout is in progress and still expirable. */
  checkoutHoldExpiresAt?: string;
  orderId?: string;
  vmid?: number;
  /** Proxmox node name */
  node?: string;
  notes?: string;
  assignedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Reasonable minimum length for a DeSo public key payload (base58). */
export function looksLikeDesoPublicKey(k: string): boolean {
  const t = k.trim();
  return t.length >= 32 && t.length <= 256;
}

function unusedHoldForUser(
  data: Partial<PublicIpRecord>,
  userId: string
): boolean {
  const held = data.reservedForUserId?.trim();
  if (!held || held !== userId) return false;
  if (data.orderId?.trim()) return false;
  if (data.status === "assigned") return false;
  return true;
}

function shuffleInPlace<T>(arr: T[]): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    const t = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = t;
  }
}

export async function isFirestorePublicIpPoolSeeded(): Promise<boolean> {
  const agg = await getFirestoreDb().collection(COL_PUBLIC_IPS).count().get();
  return agg.data().count > 0;
}

export async function countAvailablePublicIps(): Promise<number> {
  const agg = await getFirestoreDb()
    .collection(COL_PUBLIC_IPS)
    .where("status", "==", "available")
    .count()
    .get();
  return agg.data().count;
}

/** Unused addresses held for this public key (not yet attached to an order). */
export async function countHeldPublicIpsForUser(userId: string): Promise<number> {
  const uid = userId.trim();
  if (!uid) return 0;
  const snap = await getFirestoreDb()
    .collection(COL_PUBLIC_IPS)
    .where("reservedForUserId", "==", uid)
    .get();
  return snap.docs.filter((d) =>
    unusedHoldForUser(d.data() as PublicIpRecord, uid)
  ).length;
}

/**
 * Atomically pick an address for this user and mark it assigned.
 * Prefers an unused hold for `userId`, then a shared-pool available address.
 * Addresses held for other users are never taken from the shared pool.
 */
export async function allocatePublicIpAssignment(params: {
  userId: string;
  orderId: string;
  vmid?: number;
  node?: string;
}): Promise<string> {
  const db = getFirestoreDb();
  const now = new Date().toISOString();
  const userId = params.userId.trim();

  return db.runTransaction(async (tx) => {
    const heldSnap = await tx.get(
      db.collection(COL_PUBLIC_IPS).where("reservedForUserId", "==", userId)
    );
    const heldDocs = heldSnap.docs.filter((doc) =>
      unusedHoldForUser(doc.data() as PublicIpRecord, userId)
    );

    let chosen = heldDocs[0];
    if (heldDocs.length > 0) {
      shuffleInPlace(heldDocs);
      chosen = heldDocs[0];
    } else {
      const q = db
        .collection(COL_PUBLIC_IPS)
        .where("status", "==", "available")
        .limit(48);
      const snap = await tx.get(q);
      const docs = snap.docs.filter((doc) => {
        const held = (doc.data() as PublicIpRecord).reservedForUserId?.trim();
        return !held;
      });
      if (docs.length === 0) {
        throw new Error(
          "Public IPv4 pool exhausted (no addresses with status=available in Firestore). Add or seed addresses."
        );
      }
      shuffleInPlace(docs);
      chosen = docs[0];
    }

    if (!chosen) {
      throw new Error(
        "Public IPv4 pool exhausted (no addresses with status=available in Firestore). Add or seed addresses."
      );
    }

    const data = chosen.data() as PublicIpRecord;
    const addr = data.address?.trim() || chosen.id;
    const checkoutHold = data.checkoutHold === true;
    const patch: Record<string, unknown> = {
      status: "assigned",
      userId,
      orderId: params.orderId,
      assignedAt: now,
      updatedAt: now,
      checkoutHold: FieldValue.delete(),
      checkoutHoldExpiresAt: FieldValue.delete(),
    };
    // Checkout holds are temporary. Durable waitlist / admin holds stay on the
    // row so a later cancel returns the IP to that customer.
    if (checkoutHold) {
      patch.reservedForUserId = FieldValue.delete();
    }
    if (params.vmid != null && params.vmid > 0) {
      patch.vmid = params.vmid;
    }
    if (params.node?.trim()) {
      patch.node = params.node.trim();
    }
    tx.update(chosen.ref, patch);
    return addr;
  });
}

/**
 * Clear assignment for any row tied to this order (returns addresses to the pool).
 */
export async function releasePublicIpAssignmentByOrderId(
  orderId: string
): Promise<void> {
  const db = getFirestoreDb();
  const snap = await db
    .collection(COL_PUBLIC_IPS)
    .where("orderId", "==", orderId)
    .get();
  if (snap.empty) return;

  const now = new Date().toISOString();
  const batch = db.batch();
  for (const doc of snap.docs) {
    const data = doc.data() as PublicIpRecord;
    const heldFor = data.reservedForUserId?.trim();
    if (heldFor) {
      batch.update(doc.ref, {
        status: "reserved",
        userId: heldFor,
        reservedForUserId: heldFor,
        orderId: FieldValue.delete(),
        vmid: FieldValue.delete(),
        node: FieldValue.delete(),
        assignedAt: FieldValue.delete(),
        checkoutHold: FieldValue.delete(),
        checkoutHoldExpiresAt: FieldValue.delete(),
        updatedAt: now,
      });
    } else {
      batch.update(doc.ref, {
        status: "available",
        userId: FieldValue.delete(),
        orderId: FieldValue.delete(),
        vmid: FieldValue.delete(),
        node: FieldValue.delete(),
        assignedAt: FieldValue.delete(),
        checkoutHold: FieldValue.delete(),
        checkoutHoldExpiresAt: FieldValue.delete(),
        updatedAt: now,
      });
    }
  }
  await batch.commit();
}

/**
 * After provisioning, attach Proxmox vmid/node to the IP row for this order.
 */
export async function updatePublicIpMachineForOrder(
  orderId: string,
  vmid: number,
  node: string
): Promise<void> {
  const db = getFirestoreDb();
  const snap = await db
    .collection(COL_PUBLIC_IPS)
    .where("orderId", "==", orderId)
    .get();
  if (snap.empty) return;

  const now = new Date().toISOString();
  const batch = db.batch();
  for (const doc of snap.docs) {
    batch.update(doc.ref, {
      vmid,
      node: node.trim(),
      updatedAt: now,
    });
  }
  await batch.commit();
}

export async function listPublicIpRecords(): Promise<PublicIpRecord[]> {
  const snap = await getFirestoreDb().collection(COL_PUBLIC_IPS).get();
  return snap.docs.map((d) => {
    const x = d.data() as Partial<PublicIpRecord>;
    return { ...x, address: x.address ?? d.id } as PublicIpRecord;
  });
}

const VALID_STATUSES: PublicIpStatus[] = ["available", "assigned", "reserved"];

/**
 * Admin: patch assignment fields on a pool row (document id = IPv4 string).
 */
export async function adminPatchPublicIpRecord(params: {
  address: string;
  status: PublicIpStatus;
  userId?: string;
  orderId?: string;
  vmid?: number | null;
}): Promise<void> {
  const addr = params.address.trim();
  if (!addr) throw new Error("address required");

  if (!VALID_STATUSES.includes(params.status)) {
    throw new Error(`status must be one of: ${VALID_STATUSES.join(", ")}`);
  }

  const db = getFirestoreDb();
  const ref = db.collection(COL_PUBLIC_IPS).doc(addr);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new Error(`No public_ips document for ${addr}`);
  }

  const now = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: params.status,
    address: addr,
    updatedAt: now,
  };

  const uid = params.userId?.trim();
  if (uid) patch.userId = uid;
  else patch.userId = FieldValue.delete();

  const oid = params.orderId?.trim();
  if (oid) patch.orderId = oid;
  else patch.orderId = FieldValue.delete();

  const vm = params.vmid;
  if (vm != null && Number.isFinite(vm) && Number(vm) > 0) {
    patch.vmid = Number(vm);
  } else {
    patch.vmid = FieldValue.delete();
  }

  if (params.status === "available") {
    patch.reservedForUserId = FieldValue.delete();
    patch.checkoutHold = FieldValue.delete();
    patch.checkoutHoldExpiresAt = FieldValue.delete();
  } else     if (params.status === "reserved" && uid && looksLikeDesoPublicKey(uid)) {
    patch.reservedForUserId = uid;
    patch.userId = uid;
    patch.checkoutHold = FieldValue.delete();
    patch.checkoutHoldExpiresAt = FieldValue.delete();
  } else if (params.status === "reserved") {
    patch.reservedForUserId = FieldValue.delete();
  }

  await ref.update(patch);
}

/**
 * Hold an unused address for a DeSo public key. The user does not need to
 * have logged in yet. Assigned addresses (in use by an order) cannot be held.
 */
export async function adminReservePublicIpForUser(params: {
  address: string;
  userId: string;
}): Promise<void> {
  const addr = params.address.trim();
  const uid = params.userId.trim();
  if (!addr) throw new Error("address required");
  if (!looksLikeDesoPublicKey(uid)) {
    throw new Error("Valid DeSo public key is required");
  }

  const db = getFirestoreDb();
  const ref = db.collection(COL_PUBLIC_IPS).doc(addr);
  const now = new Date().toISOString();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new Error(`No public_ips document for ${addr}`);
    }
    const data = snap.data() as PublicIpRecord;
    if (data.status === "assigned" || data.orderId?.trim()) {
      throw new Error(
        `${addr} is assigned to an order and cannot be reserved for a user`
      );
    }
    const existingHold = data.reservedForUserId?.trim();
    if (existingHold && existingHold !== uid) {
      throw new Error(`${addr} is already reserved for another user`);
    }
    tx.update(ref, {
      status: "reserved",
      userId: uid,
      reservedForUserId: uid,
      checkoutHold: FieldValue.delete(),
      checkoutHoldExpiresAt: FieldValue.delete(),
      orderId: FieldValue.delete(),
      vmid: FieldValue.delete(),
      node: FieldValue.delete(),
      assignedAt: FieldValue.delete(),
      updatedAt: now,
    });
  });
}

/**
 * Drop a user hold. Unused holds return to the shared pool. If the address is
 * currently assigned to that user's VM, only the hold is cleared so a later
 * cancel returns the IP to the shared pool.
 */
export async function adminReleasePublicIpUserHold(
  address: string
): Promise<void> {
  const addr = address.trim();
  if (!addr) throw new Error("address required");

  const db = getFirestoreDb();
  const ref = db.collection(COL_PUBLIC_IPS).doc(addr);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new Error(`No public_ips document for ${addr}`);
  }
  const data = snap.data() as PublicIpRecord;
  if (!data.reservedForUserId?.trim()) {
    throw new Error(`${addr} is not reserved for a user`);
  }

  const now = new Date().toISOString();
  if (data.status === "assigned" || data.orderId?.trim()) {
    await ref.update({
      reservedForUserId: FieldValue.delete(),
      updatedAt: now,
    });
    return;
  }

  await ref.update({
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
}

export const PUBLIC_IPS_COLLECTION = COL_PUBLIC_IPS;
