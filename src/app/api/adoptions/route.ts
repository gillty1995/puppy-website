import { NextResponse } from "next/server";
import { readAdoptions } from "@/data/adoptions";

export async function GET() {
  return NextResponse.json(await readAdoptions());
}
