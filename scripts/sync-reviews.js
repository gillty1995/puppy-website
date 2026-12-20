import { syncContent } from "./sync-content.js";

function mergeAdoptions(local, remote) {
  const byId = new Map(local.map((adoption) => [adoption.id, adoption]));
  for (const adoption of remote) {
    const previous = byId.get(adoption.id);
    const reviews = [...(previous?.reviews ?? []), ...(adoption.reviews ?? [])];
    const uniqueReviews = [...new Map(reviews.map((review) => [JSON.stringify(review), review])).values()];
    byId.set(adoption.id, { ...previous, ...adoption, reviews: uniqueReviews });
  }
  return [...byId.values()];
}

await syncContent([
  ["adoptions.json", mergeAdoptions],
  ["pendingReviews.json", undefined, "pendingReviews.local.json"],
]);
