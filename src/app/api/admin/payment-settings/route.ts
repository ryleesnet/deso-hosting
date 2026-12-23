import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import {
  getPaymentSettings,
  setPaymentSettings,
} from "@/lib/payment-settings";
import {
  getPaymentWalletDesoBalanceNanos,
  getPaymentWalletSigningStatus,
} from "@/lib/deso-payment-wallet";
import { listRecentDesoDusdcConversions } from "@/lib/deso-dusdc-convert";
import { getDesoPaymentRecipientPublicKey } from "@/lib/payment-public-key";

async function payload() {
  const settings = await getPaymentSettings();
  let desoBalanceNanos: number | null = null;
  let balanceError: string | null = null;
  try {
    desoBalanceNanos = await getPaymentWalletDesoBalanceNanos();
  } catch (err) {
    balanceError = err instanceof Error ? err.message : String(err);
  }
  const conversions = await listRecentDesoDusdcConversions().catch(() => []);
  const signing = await getPaymentWalletSigningStatus();
  return {
    ...settings,
    paymentPublicKey: getDesoPaymentRecipientPublicKey(),
    canSign: signing.canSign,
    signingError: signing.error,
    signingMode: signing.isDerivedKey ? "derived" : "owner",
    derivedPublicKey: signing.derivedPublicKey ?? null,
    desoBalanceNanos,
    balanceError,
    conversions,
  };
}

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json(await payload());
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to read payment settings";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const auth = await requireAdmin(req);
    if (!auth.ok) return auth.response;
    const body = (await req.json().catch(() => ({}))) as {
      autoConvertDesoToDusdc?: unknown;
    };
    if (typeof body.autoConvertDesoToDusdc !== "boolean") {
      return NextResponse.json(
        { error: "autoConvertDesoToDusdc must be true or false" },
        { status: 400 }
      );
    }
    await setPaymentSettings({
      autoConvertDesoToDusdc: body.autoConvertDesoToDusdc,
    });
    return NextResponse.json(await payload());
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to update payment settings";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
