/**
 * Admin: preview or issue a DeSo / dUSDC refund for an order payment.
 *
 * GET  ?orderId=&kind=order|renewal&reference=
 * POST { orderId, kind?, reference?, cancelVps?, refundTxHash? }
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import {
  OrderCancelError,
  PaymentRefundError,
  previewPaymentRefund,
  refundOnchainPayment,
  type RefundKind,
} from "@/lib/payment-refunds";

function parseKind(raw: unknown): RefundKind | undefined {
  if (raw === "order" || raw === "renewal") return raw;
  return undefined;
}

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const orderId = req.nextUrl.searchParams.get("orderId")?.trim() || "";
    if (!orderId) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }
    const preview = await previewPaymentRefund({
      orderId,
      kind: parseKind(req.nextUrl.searchParams.get("kind")),
      reference: req.nextUrl.searchParams.get("reference")?.trim() || undefined,
    });
    return NextResponse.json({ preview });
  } catch (err) {
    if (err instanceof PaymentRefundError) {
      return NextResponse.json(
        { error: err.message, preview: err.preview ?? null },
        { status: err.status }
      );
    }
    console.error("[admin/refunds GET]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to preview refund" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json().catch(() => ({}))) as {
      orderId?: unknown;
      kind?: unknown;
      reference?: unknown;
      cancelVps?: unknown;
      refundTxHash?: unknown;
    };
    const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
    if (!orderId) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }

    const result = await refundOnchainPayment({
      orderId,
      kind: parseKind(body.kind),
      reference:
        typeof body.reference === "string" ? body.reference.trim() : undefined,
      cancelVps: body.cancelVps === true,
      refundTxHash:
        typeof body.refundTxHash === "string" ? body.refundTxHash : undefined,
      actorId: auth.publicKey,
    });

    return NextResponse.json({
      success: true,
      refundTxHash: result.refundTxHash,
      cancelled: result.cancelled,
      preview: result.preview,
    });
  } catch (err) {
    if (err instanceof PaymentRefundError) {
      return NextResponse.json(
        {
          error: err.message,
          preview: err.preview ?? null,
          needsManualRefund: err.needsManualRefund === true,
        },
        { status: err.status }
      );
    }
    if (err instanceof OrderCancelError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("[admin/refunds POST]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Refund failed" },
      { status: 500 }
    );
  }
}
