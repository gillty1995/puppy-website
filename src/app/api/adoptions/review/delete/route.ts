import { NextResponse } from "next/server";
import fs from "fs/promises";
import { requireAdminApi } from "@/lib/admin";

import { pendingReviewsPath, readPendingReviews } from "@/data/pendingReviews";

export async function POST(request: Request) {
  try {
    const unauthorized = await requireAdminApi();
    if (unauthorized) return unauthorized;

    const { index } = await request.json();
      const pending = await readPendingReviews();

    if (!Number.isInteger(index) || index < 0 || index >= pending.length) {
      return NextResponse.json(
        { ok: false, error: "invalid_index" },
        { status: 400 }
      );
    }

    pending.splice(index, 1);
    await fs.writeFile(pendingReviewsPath(), JSON.stringify(pending, null, 2));

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("/api/adoptions/review/delete error:", err);
    return NextResponse.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
