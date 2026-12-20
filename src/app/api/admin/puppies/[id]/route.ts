import { NextResponse } from "next/server";
import {
  archivePuppy,
  PuppyConflictError,
  readPuppyById,
  updatePuppy,
} from "@/data/puppies";
import { requireAdminApi } from "@/lib/admin";
import { getStripe } from "@/lib/stripe";
import { verifyRefundedTransfer } from "@/lib/puppyPayments";
import { storePuppyImage } from "@/lib/puppyImages";

function getFormValue(formData: FormData, key: string): string {
  return String(formData.get(key) || "").trim();
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  try {
    const { id } = await params;
    const existing = await readPuppyById(id);
    if (!existing) {
      return NextResponse.json({ error: "Puppy not found." }, { status: 404 });
    }

    const formData = await request.formData();
    const revision = Number(formData.get("revision") ?? NaN);
    const imageFile = formData.get("image");
    const nextImage =
      imageFile instanceof File ? await storePuppyImage(imageFile) : existing.image;
    const sexValue = getFormValue(formData, "sex");
    const sex = sexValue === "male" || sexValue === "female"
      ? sexValue
      : existing.sex;

    const updated = await updatePuppy(id, {
      name: getFormValue(formData, "name") || existing.name,
      image: nextImage,
      currentPrice:
        getFormValue(formData, "currentPrice") === ""
          ? null
          : Number(getFormValue(formData, "currentPrice") || existing.currentPrice || 0),
      depositAmount: Number(
        getFormValue(formData, "depositAmount") || existing.depositAmount
      ),
      status:
        getFormValue(formData, "status") === "reserved" ||
        getFormValue(formData, "status") === "adopted"
          ? (getFormValue(formData, "status") as "reserved" | "adopted")
          : "available",
      sex,
      age: getFormValue(formData, "age") || existing.age,
      color: getFormValue(formData, "color") || existing.color,
      description: getFormValue(formData, "description") || existing.description,
      skills: getFormValue(formData, "skills") || existing.skills,
      payment: {
        reservedByEmail: getFormValue(formData, "reservedByEmail"),
        reservedByName: getFormValue(formData, "reservedByName"),
      },
      resetPayment: formData.get("resetPayment") === "true",
    }, revision, (puppy) => verifyRefundedTransfer(getStripe(), puppy));

    if (!updated) return NextResponse.json({ error: "Puppy not found." }, { status: 404 });
    return NextResponse.json(updated);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unable to save puppy." },
      { status: err instanceof PuppyConflictError ? 409 : 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  const { id } = await params;
  const existing = await readPuppyById(id);
  if (!existing) {
    return NextResponse.json({ error: "Puppy not found." }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  try {
    const archived = await archivePuppy(id, body?.revision);
    if (!archived) return NextResponse.json({ error: "Puppy not found." }, { status: 404 });
    return NextResponse.json(archived);
  } catch (error) {
    return NextResponse.json({ error: error instanceof PuppyConflictError ? error.message : "Unable to archive puppy." }, { status: error instanceof PuppyConflictError ? 409 : 500 });
  }
}
