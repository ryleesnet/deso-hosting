import { NextResponse } from "next/server";
import { isNewVpsCreationEnabled } from "@/lib/public-ip-pool";
import { NEW_VPS_CAPACITY_MESSAGE } from "@/lib/vps-capacity";

/** Public capacity check used to grey out new-VPS checkout when the IP pool is empty. */
export async function GET() {
  try {
    const creationEnabled = await isNewVpsCreationEnabled();
    return NextResponse.json({
      creationEnabled,
      message: creationEnabled ? null : NEW_VPS_CAPACITY_MESSAGE,
    });
  } catch (err) {
    console.error("[vps-availability]", err);
    // Fail open so a transient Firestore error does not freeze the storefront.
    return NextResponse.json({ creationEnabled: true, message: null });
  }
}
