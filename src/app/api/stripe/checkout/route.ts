import { NextResponse } from "next/server";
import { PuppyConflictError } from "@/data/puppies";
import { CheckoutInputError, createPuppyCheckout } from "@/lib/puppyPayments";
import { getStripe } from "@/lib/stripe";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || new URL(request.url).origin;
    return NextResponse.json(await createPuppyCheckout(getStripe(), String(body?.puppyId ?? ""), siteUrl));
  } catch (error) {
    if (error instanceof CheckoutInputError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof PuppyConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: "Unable to start checkout. Please try again or contact us." }, { status: 500 });
  }
}
