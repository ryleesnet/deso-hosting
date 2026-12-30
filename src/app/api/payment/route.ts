import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";

/**
 * Legacy unpaid renewal endpoint. Checkout renewals must go through
 * `/api/billing/renew`, which verifies the on-chain payment.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  return NextResponse.json(
    {
      error:
        "This endpoint no longer accepts payments. Renew through /api/billing/renew with a verified transaction hash.",
    },
    { status: 410 }
  );
}
