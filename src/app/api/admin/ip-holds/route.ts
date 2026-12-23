import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getService } from "@/lib/db";
import {
  cancelAdminHoldReservation,
  enqueueAdminHoldReservation,
  fulfillAvailableIpsForQueues,
  listAdminHoldReservations,
  listWaitlistEntries,
} from "@/lib/ip-hold-queue";

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    await fulfillAvailableIpsForQueues();
    const [reservations, waitlist] = await Promise.all([
      listAdminHoldReservations(),
      listWaitlistEntries(),
    ]);
    const serviceIds = [...new Set(waitlist.map((e) => e.serviceId))];
    const names = new Map<string, string>();
    await Promise.all(
      serviceIds.map(async (id) => {
        const svc = await getService(id);
        if (svc?.name) names.set(id, svc.name);
      })
    );
    return NextResponse.json({
      reservations: reservations.filter(
        (r) => r.status === "pending" || r.status === "fulfilled"
      ),
      waitlist: waitlist
        .filter((e) => e.status === "waiting" || e.status === "ready")
        .map((e) => ({
          ...e,
          serviceName: names.get(e.serviceId) ?? e.serviceId,
        })),
    });
  } catch (err) {
    console.error("[admin/ip-holds GET]", err);
    return NextResponse.json(
      { error: "Failed to load IP holds" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (action === "queue") {
      const userId = typeof body.userId === "string" ? body.userId.trim() : "";
      const reservation = await enqueueAdminHoldReservation(userId);
      return NextResponse.json({ ok: true, reservation });
    }
    if (action === "cancel") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        return NextResponse.json({ error: "id is required" }, { status: 400 });
      }
      await cancelAdminHoldReservation(id);
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json(
      { error: "action must be queue or cancel" },
      { status: 400 }
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to update IP hold queue";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
