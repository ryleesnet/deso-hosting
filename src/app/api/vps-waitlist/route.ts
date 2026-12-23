import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import {
  getUserWaitlistView,
  joinVpsWaitlist,
  leaveVpsWaitlist,
} from "@/lib/ip-hold-queue";

export async function GET(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;

  try {
    const view = await getUserWaitlistView(auth.publicKey);
    return NextResponse.json(view);
  } catch (err) {
    console.error("[vps-waitlist GET]", err);
    return NextResponse.json(
      { error: "Failed to load hold queue" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json().catch(() => ({}));
    const serviceId =
      typeof body.serviceId === "string" ? body.serviceId.trim() : "";
    const entry = await joinVpsWaitlist({
      userId: auth.publicKey,
      serviceId,
    });
    const view = await getUserWaitlistView(auth.publicKey);
    return NextResponse.json({ ...view, entry: view.entry ?? entry });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to hold that plan";
    const status = message.includes("not found") ? 404 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;

  try {
    await leaveVpsWaitlist(auth.publicKey);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to leave the hold queue";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
