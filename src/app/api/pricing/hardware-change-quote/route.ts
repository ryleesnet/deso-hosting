import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import {
  buildHardwareChangeQuote,
  type HardwareChangeAction,
} from "@/lib/hardware-change-billing";

function parseAction(raw: string | null): HardwareChangeAction | null {
  if (raw === "plan" || raw === "disk_add" || raw === "disk_remove") return raw;
  return null;
}

export async function GET(req: NextRequest) {
  try {
    const auth = await requireUser(req);
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(req.url);
    const orderId = searchParams.get("orderId")?.trim() ?? "";
    const action = parseAction(searchParams.get("action"));
    if (!orderId || !action) {
      return NextResponse.json(
        { error: "orderId and action are required" },
        { status: 400 }
      );
    }

    const sizeRaw = searchParams.get("sizeGb");
    const diskRaw = searchParams.get("diskIndex");
    const result = await buildHardwareChangeQuote({
      orderId,
      publicKey: auth.publicKey,
      isAdmin: auth.isAdmin,
      action,
      targetServiceId: searchParams.get("targetServiceId") ?? undefined,
      sizeGb: sizeRaw != null ? Number(sizeRaw) : undefined,
      diskIndex: diskRaw != null ? Number(diskRaw) : undefined,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status }
      );
    }
    return NextResponse.json(result.quote);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Could not build hardware-change quote";
    return NextResponse.json({ error: message }, { status: 503 });
  }
}
