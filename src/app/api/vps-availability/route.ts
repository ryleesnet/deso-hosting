import { NextRequest, NextResponse } from "next/server";
import { isNewVpsCreationEnabled } from "@/lib/public-ip-pool";
import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";
import { PUBLIC_KEY_HEADER } from "@/lib/api-auth-headers";
import { verifyDesoJwt } from "@/lib/deso-jwt";
import { fulfillAvailableIpsForQueuesThrottled } from "@/lib/ip-hold-queue";

async function optionalCallerPublicKey(
  req: NextRequest
): Promise<string | undefined> {
  const authHeader = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(authHeader);
  const jwt = m ? m[1]!.trim() : "";
  const publicKey = (req.headers.get(PUBLIC_KEY_HEADER) ?? "").trim();
  if (!jwt || !publicKey) return undefined;
  const result = await verifyDesoJwt(jwt, publicKey);
  if (!result.ok) return undefined;
  return result.mainPublicKey;
}

/** Public capacity check used to grey out new-VPS checkout when the IP pool is empty. */
export async function GET(req: NextRequest) {
  try {
    const userId = await optionalCallerPublicKey(req);
    await fulfillAvailableIpsForQueuesThrottled();
    const creationEnabled = await isNewVpsCreationEnabled(userId);
    return NextResponse.json({
      creationEnabled,
      message: creationEnabled ? null : NEW_VPS_CAPACITY_MESSAGE,
    });
  } catch (err) {
    console.error("[vps-availability]", err);
    // Fail open so a transient database error does not freeze the storefront.
    return NextResponse.json({ creationEnabled: true, message: null });
  }
}
