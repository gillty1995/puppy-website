import { NextResponse } from "next/server";
import { PuppyConflictError } from "@/data/puppies";
import { requireAdminApi } from "@/lib/admin";
import { getStripe } from "@/lib/stripe";
import { createBalanceInvoice, InvoiceInputError } from "@/lib/puppyInvoices";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;
  const { id } = await params;
  const body = await request.json().catch(() => null);
  try {
    return NextResponse.json(await createBalanceInvoice(getStripe(), id, body?.revision, body?.email));
  } catch (error) {
    if (error instanceof InvoiceInputError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: error instanceof PuppyConflictError ? error.message : "Unable to complete the balance invoice. Refresh the CRM before retrying." },
      { status: error instanceof PuppyConflictError ? 409 : 503 });
  }
}
