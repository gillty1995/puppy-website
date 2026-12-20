import fs from "node:fs/promises";
import path from "node:path";

export interface PendingReview {
  adoptionId: string;
  name: string;
  review: string;
  createdAt?: string;
  rating?: number;
}

// Production keeps its protected runtime filename. Development always writes an
// ignored local queue, even when no production snapshot has been downloaded.
export function pendingReviewsPath() {
  return path.join(process.cwd(), "src", "data",
    process.env.NODE_ENV === "development" ? "pendingReviews.local.json" : "pendingReviews.json");
}

export async function readPendingReviews(): Promise<PendingReview[]> {
  try {
    const pending = JSON.parse(await fs.readFile(pendingReviewsPath(), "utf8"));
    if (!Array.isArray(pending)) throw new Error("Invalid pending review queue.");
    return pending;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
