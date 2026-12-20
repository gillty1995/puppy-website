import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import {
  defaultPuppies,
  DEFAULT_PUPPY_SKILLS,
} from "@/data/defaultPuppies";

export type PuppyStatus = "available" | "reserved" | "adopted";
export type PuppySex = "male" | "female";

export interface PuppyPaymentState {
  depositPaidAmount?: number;
  depositPaidAt?: string;
  depositSessionId?: string;
  reservedByEmail?: string;
  reservedByName?: string;
  stripeCustomerId?: string;
  finalInvoiceId?: string;
  finalInvoiceUrl?: string;
  finalInvoiceStatus?: string;
  finalPaidAt?: string;
  finalInvoiceAmountCents?: number;
}

export interface DepositTransfer {
  id: string;
  sourceId: string;
  destinationId: string;
  sessionId: string;
  amount: number;
  transferredAt: string;
  adminId: string;
}

export interface CheckoutAttempt {
  id: string;
  createdAt: string;
  sessionId?: string;
}

export interface InvoiceOperation {
  id: string;
  createdAt: string;
  email: string;
  name: string;
  puppyName: string;
  amountCents: number;
  customerId?: string;
  invoiceId?: string;
  itemId?: string;
}

export interface PaymentConflict {
  sessionId: string;
  amount: number;
  recordedAt: string;
}

export interface PaymentNotification {
  key: string;
  kind: "deposit" | "invoice" | "deposit_conflict" | "invoice_conflict";
  puppyName: string;
  deliveredAt?: string;
}

export class PuppyConflictError extends Error {}

export interface PuppyRecord {
  id: string;
  litterId?: string;
  name: string;
  image: string;
  currentPrice: number | null;
  depositAmount: number;
  status: PuppyStatus;
  sex?: PuppySex;
  age: string;
  color: string;
  description: string;
  skills?: string;
  payment?: PuppyPaymentState;
  archivedAt?: string;
  revision?: number;
  depositTransfers?: DepositTransfer[];
  processedDepositSessionIds?: string[];
  checkoutAttempts?: CheckoutAttempt[];
  invoiceOperation?: InvoiceOperation;
  paymentConflicts?: PaymentConflict[];
  paymentNotifications?: PaymentNotification[];
}

const filePath = path.join(process.cwd(), "src", "data", "puppies.json");

function createLitterId() {
  return `litter-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
}

function createPuppyId(base?: string) {
  return `${base || "puppy"}-${randomUUID()}`;
}

function dedupePuppiesById(puppies: PuppyRecord[]): PuppyRecord[] {
  const deduped = new Map<string, PuppyRecord>();
  for (const puppy of puppies) {
    deduped.set(puppy.id, puppy);
  }
  return Array.from(deduped.values());
}

function normalizePuppy(puppy: Partial<PuppyRecord>, fallbackLitterId?: string): PuppyRecord {
  return {
    id: typeof puppy.id === "string" && puppy.id ? puppy.id : createPuppyId(),
    litterId: puppy.litterId || fallbackLitterId || undefined,
    name: typeof puppy.name === "string" ? puppy.name : "Unnamed Puppy",
    image: typeof puppy.image === "string" ? puppy.image : "/images/coming-soon.jpg",
    currentPrice:
      typeof puppy.currentPrice === "number" ? puppy.currentPrice : null,
    depositAmount:
      typeof puppy.depositAmount === "number" ? puppy.depositAmount : 1000,
    status:
      puppy.status === "reserved" || puppy.status === "adopted"
        ? puppy.status
        : "available",
    sex:
      puppy.sex === "male" || puppy.sex === "female" ? puppy.sex : undefined,
    age: typeof puppy.age === "string" ? puppy.age : "",
    color: typeof puppy.color === "string" ? puppy.color : "",
    description:
      typeof puppy.description === "string" ? puppy.description : "",
    skills:
      typeof puppy.skills === "string" && puppy.skills.trim()
        ? puppy.skills
        : DEFAULT_PUPPY_SKILLS,
    payment:
      puppy.payment && typeof puppy.payment === "object"
        ? {
            ...puppy.payment,
          }
        : undefined,
    revision: puppy.revision ?? 0,
    depositTransfers: puppy.depositTransfers,
    processedDepositSessionIds: puppy.processedDepositSessionIds,
    checkoutAttempts: puppy.checkoutAttempts,
    invoiceOperation: puppy.invoiceOperation,
    paymentConflicts: puppy.paymentConflicts,
    paymentNotifications: puppy.paymentNotifications,
    archivedAt:
      typeof puppy.archivedAt === "string" && puppy.archivedAt
        ? puppy.archivedAt
        : undefined,
  };
}

function createDefaultLitter(): PuppyRecord[] {
  const litterId = createLitterId();
  return defaultPuppies.map((puppy) =>
    normalizePuppy(
      {
        ...puppy,
        id: createPuppyId(puppy.id),
        litterId,
        archivedAt: undefined,
        payment: undefined,
      },
      litterId
    )
  );
}

// Next.js can load route handlers in separate bundles. Share the queue across
// those bundles in the single application process used by the PM2 deployment.
const mutationState = globalThis as typeof globalThis & {
  textilePomsPuppyMutation?: Promise<void>;
};

async function loadPuppies(): Promise<PuppyRecord[]> {
  const raw = await fs.readFile(filePath, "utf-8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("Invalid puppy data file.");
  return dedupePuppiesById(parsed.map((entry) => normalizePuppy(entry)));
}

async function writeAtomic(puppies: PuppyRecord[]): Promise<void> {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(puppies.map((puppy) => normalizePuppy(puppy)), null, 2), { mode: 0o600 });
    await fs.rename(temp, filePath);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export async function mutatePuppies<T>(
  operation: (puppies: PuppyRecord[], save: () => Promise<void>) => Promise<T>
): Promise<T> {
  const previous = mutationState.textilePomsPuppyMutation ?? Promise.resolve();
  let release!: () => void;
  mutationState.textilePomsPuppyMutation = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    let puppies: PuppyRecord[];
    try {
      puppies = await loadPuppies();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      puppies = createDefaultLitter();
      await writeAtomic(puppies);
    }
    let snapshots = new Map(puppies.map((puppy) => [puppy.id, JSON.stringify(normalizePuppy(puppy))]));
    const save = async () => {
      for (const puppy of puppies) {
        if (snapshots.get(puppy.id) !== JSON.stringify(normalizePuppy(puppy))) {
          puppy.revision = (puppy.revision ?? 0) + 1;
        }
      }
      await writeAtomic(puppies);
      snapshots = new Map(puppies.map((puppy) => [puppy.id, JSON.stringify(normalizePuppy(puppy))]));
    };
    return await operation(puppies, save);
  } finally {
    release();
  }
}

export async function readAllPuppies(): Promise<PuppyRecord[]> {
  try {
    return await loadPuppies();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return mutatePuppies(async (puppies) => puppies);
  }
}

export async function readPuppies(): Promise<PuppyRecord[]> {
  return (await readAllPuppies()).filter((puppy) => !puppy.archivedAt);
}

export async function readArchivedPuppies(): Promise<PuppyRecord[]> {
  return (await readAllPuppies()).filter((puppy) => Boolean(puppy.archivedAt));
}

export function requireRevision(puppy: PuppyRecord, expected: unknown) {
  if (expected !== (puppy.revision ?? 0)) {
    throw new PuppyConflictError("This puppy changed. Refresh the CRM and try again.");
  }
}

export function rememberDeposit(puppy: PuppyRecord, sessionId: string) {
  puppy.processedDepositSessionIds = [...new Set([...(puppy.processedDepositSessionIds ?? []), sessionId])];
}

export function depositAlreadyProcessed(puppies: PuppyRecord[], sessionId: string) {
  return puppies.some((puppy) => puppy.payment?.depositSessionId === sessionId ||
    puppy.processedDepositSessionIds?.includes(sessionId) ||
    puppy.depositTransfers?.some((transfer) => transfer.sessionId === sessionId));
}

export function queuePaymentNotification(puppy: PuppyRecord, key: string, kind: PaymentNotification["kind"]) {
  if (puppy.paymentNotifications?.some((notification) => notification.key === key)) return;
  puppy.paymentNotifications = [...(puppy.paymentNotifications ?? []), { key, kind, puppyName: puppy.name }];
}

const notificationState = globalThis as typeof globalThis & { textilePomsPaymentDeliveries?: Map<string, Promise<boolean>> };

export async function deliverPaymentNotification(key: string, send: (notification: PaymentNotification) => Promise<void>) {
  const deliveries = notificationState.textilePomsPaymentDeliveries ??= new Map();
  const existing = deliveries.get(key);
  if (existing) return existing;
  const delivery = (async () => {
    const notification = (await readAllPuppies()).flatMap(puppy => puppy.paymentNotifications ?? []).find(entry => entry.key === key);
    if (!notification || notification.deliveredAt) return false;
    await send(notification);
    await mutatePuppies(async (puppies, save) => {
      const pending = puppies.flatMap(puppy => puppy.paymentNotifications ?? []).find(entry => entry.key === key);
      if (pending && !pending.deliveredAt) {
        pending.deliveredAt = new Date().toISOString();
        await save();
      }
    });
    return true;
  })();
  deliveries.set(key, delivery);
  try {
    return await delivery;
  } finally {
    deliveries.delete(key);
  }
}

export function hasReservationPayment(puppy: PuppyRecord) {
  const payment = puppy.payment;
  return Boolean(payment?.depositSessionId || payment?.depositPaidAmount || payment?.stripeCustomerId ||
    payment?.finalInvoiceId || payment?.finalInvoiceStatus || payment?.finalPaidAt || payment?.finalInvoiceUrl ||
    puppy.invoiceOperation || puppy.paymentConflicts?.length);
}

export function publicPuppyStatus(puppy: PuppyRecord): PuppyStatus {
  return puppy.status === "available" && hasReservationPayment(puppy) ? "reserved" : puppy.status;
}

export async function readPuppyById(id: string): Promise<PuppyRecord | undefined> {
  const puppies = await readPuppies();
  return puppies.find((puppy) => puppy.id === id);
}

export async function readPuppyByIdIncludingArchived(
  id: string
): Promise<PuppyRecord | undefined> {
  const puppies = await readAllPuppies();
  return puppies.find((puppy) => puppy.id === id);
}

export interface PuppyDraft {
  name: string;
  image: string;
  currentPrice: number | null;
  depositAmount: number;
  status: PuppyStatus;
  sex?: PuppySex;
  age: string;
  color: string;
  description: string;
  skills?: string;
  payment?: PuppyPaymentState;
  litterId?: string;
}

export async function createPuppy(puppy: PuppyDraft): Promise<PuppyRecord> {
  return mutatePuppies(async (puppies, save) => {
    const created = normalizePuppy({ ...puppy, id: createPuppyId(puppy.name) }, puppy.litterId || createLitterId());
    puppies.push(created);
    await save();
    return created;
  });
}

export async function updatePuppy(
  id: string,
  updates: Partial<PuppyDraft> & { resetPayment?: boolean },
  expectedRevision: number,
  verifyTransferredReset?: (puppy: PuppyRecord) => Promise<void>
): Promise<PuppyRecord | undefined> {
  return mutatePuppies(async (puppies, save) => {
    const index = puppies.findIndex((puppy) => puppy.id === id && !puppy.archivedAt);
    if (index === -1) return undefined;
    const current = puppies[index];
    requireRevision(current, expectedRevision);
    if (current.invoiceOperation) throw new PuppyConflictError("Resolve the pending invoice before editing this puppy.");
    if (updates.resetPayment && current.payment?.depositSessionId && current.depositTransfers?.some(entry => entry.sessionId === current.payment?.depositSessionId)) {
      if (current.payment.finalInvoiceId || current.payment.finalInvoiceStatus || !verifyTransferredReset) {
        throw new PuppyConflictError("A transferred paid deposit must be reconciled in Stripe before resetting it. Transfer it to another puppy if appropriate.");
      }
      await verifyTransferredReset(current);
    }
    if (updates.resetPayment && current.payment?.depositSessionId) {
      rememberDeposit(current, current.payment.depositSessionId);
    }
    if (!updates.resetPayment && updates.status === "available" && current.payment?.depositSessionId) {
      throw new PuppyConflictError("A paid deposit must be resolved before making this puppy available.");
    }
    const payment = updates.resetPayment
      ? { reservedByEmail: updates.payment?.reservedByEmail || "", reservedByName: updates.payment?.reservedByName || "" }
      : { ...current.payment, ...updates.payment };
    puppies[index] = normalizePuppy({ ...current, ...updates, payment }, current.litterId);
    await save();
    return puppies[index];
  });
}

export async function archivePuppy(id: string, expectedRevision: number): Promise<PuppyRecord | undefined> {
  return mutatePuppies(async (puppies, save) => {
    const puppy = puppies.find((entry) => entry.id === id && !entry.archivedAt);
    if (!puppy) return undefined;
    requireRevision(puppy, expectedRevision);
    if (puppy.invoiceOperation) throw new PuppyConflictError("Resolve the pending invoice before archiving this puppy.");
    puppy.archivedAt = new Date().toISOString();
    await save();
    return puppy;
  });
}

export async function deletePuppyRecord(id: string, expectedRevision: number): Promise<boolean> {
  return mutatePuppies(async (puppies, save) => {
    const index = puppies.findIndex((puppy) => puppy.id === id && puppy.archivedAt);
    if (index < 0) return false;
    const puppy = puppies[index];
    requireRevision(puppy, expectedRevision);
    if (puppy.invoiceOperation || puppy.depositTransfers?.length || puppy.paymentConflicts?.length || puppy.checkoutAttempts?.length || puppy.paymentNotifications?.some(entry => !entry.deliveredAt)) {
      throw new PuppyConflictError("This record has payment history that must be preserved.");
    }
    puppies.splice(index, 1);
    await save();
    return true;
  });
}

export async function resetCurrentLitter(expected: Record<string, number>) {
  return mutatePuppies(async (puppies, save) => {
    const active = puppies.filter((puppy) => !puppy.archivedAt);
    if (Object.keys(expected).length !== active.length) throw new PuppyConflictError("The active litter changed. Refresh and try again.");
    for (const puppy of active) {
      requireRevision(puppy, expected[puppy.id]);
      if (puppy.invoiceOperation) throw new PuppyConflictError("Resolve pending invoices before resetting the litter.");
      puppy.archivedAt = new Date().toISOString();
    }
    const freshPuppies = createDefaultLitter();
    const result = { activeCount: active.length, archivedCount: puppies.length - active.length, freshPuppies };
    puppies.push(...freshPuppies);
    await save();
    return result;
  });
}

export function getRemainingBalance(puppy: PuppyRecord): number {
  const currentPrice = puppy.currentPrice ?? 0;
  const depositPaid = puppy.payment?.depositPaidAmount ?? 0;
  return Math.max(currentPrice - depositPaid, 0);
}

export function formatPuppyPrice(puppy: Pick<PuppyRecord, "status" | "currentPrice">): string {
  if (puppy.status === "adopted") return "ADOPTED";
  if (puppy.status === "reserved") return "RESERVED";
  if (typeof puppy.currentPrice !== "number") return "Contact for pricing";
  return `$${puppy.currentPrice.toLocaleString()} USD`;
}
