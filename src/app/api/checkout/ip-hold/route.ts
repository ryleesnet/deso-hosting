/**
 * Reserve or release a public IP for the signed-in user's current checkout.
 * DeSo / dUSDC checkout calls POST before the wallet payment starts.
 * PayPal holds the IP inside `/api/paypal/create-subscription`.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import {
  acquireCheckoutIpHold,
  releaseCheckoutIpHold,
} from "@/lib/checkout-ip-hold";
import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";

export async function POST(req: NextRequest) {
  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;

    const hold = await acquireCheckoutIpHold(auth.publicKey);
    return NextResponse.json({
      held: !hold.skipped,
      address: hold.address,
      expiresAt: hold.expiresAt,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : NEW_VPS_CAPACITY_MESSAGE;
    const status = message === NEW_VPS_CAPACITY_MESSAGE ? 503 : 500;
    if (status === 500) console.error("[checkout/ip-hold POST]", err);
    return NextResponse.json({ error: message }, { status });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;
    await releaseCheckoutIpHold(auth.publicKey);
    return NextResponse.json({ released: true });
  } catch (err) {
    console.error("[checkout/ip-hold DELETE]", err);
    return NextResponse.json(
      { error: "Could not release the checkout IP hold" },
      { status: 500 }
    );
  }
}
