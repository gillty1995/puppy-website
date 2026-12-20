import { NextResponse } from "next/server";
import fs from "fs/promises";
import { requireAdminApi } from "@/lib/admin";

import { pendingReviewsPath, readPendingReviews } from "@/data/pendingReviews";
import { readAdoptions, writeAdoptions } from "@/data/adoptions";

export async function POST(request: Request) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  const { index } = await request.json();
  const pending = await readPendingReviews();

  const adoptions = await readAdoptions();

  const review = pending[index];
  const adoption = adoptions.find((a) => a.id === review.adoptionId);
  if (adoption) {
    if (!adoption.reviews) adoption.reviews = [];
    adoption.reviews.push(review);
  }

  await writeAdoptions(adoptions);
  pending.splice(index, 1);
  await fs.writeFile(pendingReviewsPath(), JSON.stringify(pending, null, 2));
  return NextResponse.json({ ok: true });
}
