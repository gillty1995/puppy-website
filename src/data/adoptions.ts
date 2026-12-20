import fs from "node:fs/promises";
import path from "node:path";
import type { PendingReview } from "@/data/pendingReviews";

interface Adoption {
  id: string;
  details: string;
  photo: string;
  reviews?: PendingReview[];
}

const filePath = path.join(process.cwd(), "src", "data", "adoptions.json");

// Deployment deliberately preserves adoptions.json. Include new adoption entries
// alongside the live records until the first approved review persists them.
const newAdoptions: Adoption[] = [
  { id: "8", details: "Loom with her new family!", photo: "/images/adoption8.jpeg", reviews: [] },
];

export async function readAdoptions(): Promise<Adoption[]> {
  const adoptions: Adoption[] = JSON.parse(await fs.readFile(filePath, "utf8"));
  if (!Array.isArray(adoptions)) throw new Error("Invalid adoption records.");
  const existingIds = new Set(adoptions.map((adoption) => adoption.id));
  return [...adoptions, ...newAdoptions.filter((adoption) => !existingIds.has(adoption.id)).map((adoption) => ({ ...adoption, reviews: [] }))];
}

export async function writeAdoptions(adoptions: Adoption[]): Promise<void> {
  await fs.writeFile(filePath, JSON.stringify(adoptions, null, 2));
}
