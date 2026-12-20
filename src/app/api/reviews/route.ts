import { NextResponse } from "next/server";
import fs from "fs/promises";

import { requireAdminApi } from "@/lib/admin";
import { pendingReviewsPath, readPendingReviews } from "@/data/pendingReviews";

interface Review {
  adoptionId: string;
  name: string;
  review: string;
  createdAt?: string;
  rating?: number;
}

export async function POST(request: Request) {
  const review: Review = await request.json();
  const pending = await readPendingReviews();
  pending.push(review);
  await fs.writeFile(pendingReviewsPath(), JSON.stringify(pending, null, 2));
  return NextResponse.json({ ok: true });
}

export async function GET() {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;
  return NextResponse.json(await readPendingReviews());
}