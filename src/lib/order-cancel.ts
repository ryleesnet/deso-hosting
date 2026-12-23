/**
 * Cancel an order only after its VM is confirmed gone.
 *
 * Destroy used to be best-effort: a Proxmox failure was logged, then the
 * public IP was released and the order marked cancelled. That left the old
 * guest running (or stopped but intact) while the same address was issued to
 * a new VPS.
 */

import {
  deleteSubscription,
  getOrders,
  getSubscriptionByOrder,
  updateOrder,
  type Order,
} from "@/lib/db";
import { destroyVM, resolveCurrentNodeForVmid } from "@/lib/proxmox";
import { releasePublicIpAssignmentByOrderId } from "@/lib/public-ip-store";
import { fulfillAvailableIpsForQueues } from "@/lib/ip-hold-queue";

export class OrderCancelError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = "OrderCancelError";
    this.status = status;
  }
}

async function liveOrderOwningVmid(
  orderId: string,
  vmid: number
): Promise<Order | undefined> {
  const orders = await getOrders();
  return orders.find(
    (o) =>
      o.id !== orderId &&
      Number(o.vmid) === vmid &&
      o.status !== "cancelled"
  );
}

/**
 * Destroy the Proxmox guest for this order if it is still on the cluster.
 * Refuses to delete a VMID that a different non-cancelled order now owns.
 */
export async function destroyVmForOrderCancel(
  order: Pick<Order, "id" | "vmid" | "node" | "status">
): Promise<void> {
  const vmid = Number(order.vmid) || 0;
  if (vmid <= 0) return;

  const liveOwner = await liveOrderOwningVmid(order.id, vmid);
  if (liveOwner) {
    if (order.status === "cancelled") {
      // VMID was reused after this order was cancelled. Leave the new guest alone.
      return;
    }
    throw new OrderCancelError(
      `Cannot destroy VM ${vmid}: it is linked to active order ${liveOwner.id}`,
      409
    );
  }

  const located = await resolveCurrentNodeForVmid(vmid, order.node);
  if (!located) return;

  try {
    await destroyVM(located.node, vmid);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new OrderCancelError(
      `Failed to delete VM ${vmid} on ${located.node}: ${detail}`
    );
  }

  const stillThere = await resolveCurrentNodeForVmid(vmid);
  if (stillThere) {
    throw new OrderCancelError(
      `VM ${vmid} is still present on ${stillThere.node} after destroy`
    );
  }
}

/**
 * Destroy the VM, release its public IP, mark the order cancelled, and drop
 * the subscription row. IP release happens only after the VM is gone.
 */
export async function finalizeOrderCancellation(order: Order): Promise<void> {
  await destroyVmForOrderCancel(order);
  await releasePublicIpAssignmentByOrderId(order.id);
  await fulfillAvailableIpsForQueues();

  const cancelledAt = order.cancelledAt?.trim() || new Date().toISOString();
  await updateOrder(order.id, {
    status: "cancelled",
    cancelledAt,
  });

  const subscription = await getSubscriptionByOrder(order.id);
  if (subscription) {
    await deleteSubscription(subscription.id);
  }
}
