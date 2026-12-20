import { NextResponse } from "next/server";
import { PuppyConflictError, resetCurrentLitter } from "@/data/puppies";
import { requireAdminApi } from "@/lib/admin";

export async function POST(request: Request) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;
  const body = await request.json().catch(() => null);
  if (!body?.revisions || typeof body.revisions !== "object" || Array.isArray(body.revisions)) {
    return NextResponse.json({ error: "Refresh the CRM before resetting the litter." }, { status: 400 });
  }
  try {
    return NextResponse.json(await resetCurrentLitter(body.revisions));
  } catch (error) {
    return NextResponse.json({ error: error instanceof PuppyConflictError ? error.message : "Unable to reset the litter." }, { status: error instanceof PuppyConflictError ? 409 : 500 });
  }
}
