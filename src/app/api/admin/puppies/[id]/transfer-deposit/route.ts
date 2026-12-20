import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { requireAdminApi } from "@/lib/admin";
import { getStripe } from "@/lib/stripe";
import { transferDeposit } from "@/lib/puppyPayments";
import { PuppyConflictError } from "@/data/puppies";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id: sourceId } = await params;
  const body = await request.json().catch(() => null);
  if (!body || typeof body.id !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(body.id) ||
    typeof body.destinationId !== "string" || typeof body.sessionId !== "string" ||
    !Number.isSafeInteger(body.sourceRevision) || !Number.isSafeInteger(body.destinationRevision)) {
    return NextResponse.json({ error: "Invalid transfer request." }, { status: 400 });
  }
  try {
    const result = await transferDeposit(getStripe(), { id: body.id, sourceId, destinationId: body.destinationId,
      sessionId: body.sessionId, sourceRevision: body.sourceRevision, destinationRevision: body.destinationRevision, adminId: userId });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof PuppyConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: "Unable to verify or save the deposit transfer. Refresh before retrying." }, { status: 503 });
  }
}
