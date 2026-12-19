import { NextRequest, NextResponse } from "next/server";
import {
  getOrder,
  getSubscriptionByOrder,
  deleteSubscription,
} from "@/lib/db";
import { requireUser } from "@/lib/api-auth";
import { cancelPaypalSubscription, paypalIsConfigured } from "@/lib/paypal";
import {
  destroyVmForOrderCancel,
  finalizeOrderCancellation,
  OrderCancelError,
} from "@/lib/order-cancel";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;

    const { orderId } = await params;
    const order = await getOrder(orderId);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    const canCancel = auth.isAdmin || order.userId === auth.publicKey;
    if (!canCancel) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
    }

    if (order.status === "cancelled") {
      // Retry leftover cleanup: a previous cancel may have marked the order
      // cancelled even though Proxmox destroy failed.
      await destroyVmForOrderCancel(order);
      const orphanedSub = await getSubscriptionByOrder(orderId);
      if (orphanedSub) {
        await deleteSubscription(orphanedSub.id);
      }
      return NextResponse.json({ success: true });
    }

    // Stop PayPal auto-billing FIRST, before we destroy anything — a failure
    // to cancel the PayPal subscription would leave the buyer being charged
    // for a VPS that no longer exists. We treat "already cancelled" errors
    // as soft-success.
    if (order.paypalSubscriptionId && paypalIsConfigured()) {
      try {
        await cancelPaypalSubscription(
          order.paypalSubscriptionId,
          "VPS cancelled by user"
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/422|400|not.*active/i.test(msg)) {
          console.error(
            "[order cancel] PayPal subscription cancel failed:",
            msg
          );
        }
      }
    }

    await finalizeOrderCancellation(order);

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof OrderCancelError) {
      console.error("[order cancel]", err.message);
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error(err);
    return NextResponse.json(
      { error: "Failed to cancel order" },
      { status: 500 }
    );
  }
}
