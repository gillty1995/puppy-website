import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import {
  depositAlreadyProcessed, hasReservationPayment, mutatePuppies, PuppyConflictError,
  rememberDeposit, requireRevision, queuePaymentNotification, type DepositTransfer, type PuppyRecord,
} from "@/data/puppies";

function objectId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

export function originalDepositPuppyId(puppy: PuppyRecord) {
  return puppy.depositTransfers?.find((transfer) => transfer.sessionId === puppy.payment?.depositSessionId)?.sourceId ?? puppy.id;
}

// Only provider responses that definitively reject these creation/update requests
// are safe to clear. Timeouts, unknown failures and idempotency conflicts stay recorded.
export function isDefinitiveStripeRejection(error: unknown) {
  return error instanceof Stripe.errors.StripeInvalidRequestError &&
    (error.statusCode === 400 || error.statusCode === 404) && error.code !== "idempotency_key_in_use";
}

async function verifyDepositCharge(stripe: Stripe, puppy: PuppyRecord) {
  const payment = puppy.payment;
  const amount = Math.round((payment?.depositPaidAmount ?? 0) * 100);
  if (!payment?.depositSessionId || !payment.stripeCustomerId || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new PuppyConflictError("This puppy does not have a verifiable Stripe deposit.");
  }
  const session = await stripe.checkout.sessions.retrieve(payment.depositSessionId, { expand: ["payment_intent.latest_charge"] });
  const intent = typeof session.payment_intent === "object" ? session.payment_intent : null;
  const charge = intent && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (session.mode !== "payment" || session.status !== "complete" || session.payment_status !== "paid" ||
    session.metadata?.paymentType !== "deposit" || session.metadata.puppyId !== originalDepositPuppyId(puppy) ||
    session.currency !== "usd" || session.amount_total !== amount || objectId(session.customer) !== payment.stripeCustomerId ||
    !intent || intent.status !== "succeeded" || intent.amount_received !== amount || intent.currency !== "usd" ||
    objectId(intent.customer) !== payment.stripeCustomerId || !charge || !charge.paid || charge.disputed) {
    throw new PuppyConflictError("Stripe could not verify an intact paid deposit. Review the payment before continuing.");
  }
  return { session, charge, amount };
}

export async function verifyPaidDeposit(stripe: Stripe, puppy: PuppyRecord) {
  const { session, charge } = await verifyDepositCharge(stripe, puppy);
  if (charge.amount_refunded !== 0) throw new PuppyConflictError("The deposit has been refunded. Review the payment before continuing.");
  return session;
}

export async function verifyRefundedTransfer(stripe: Stripe, puppy: PuppyRecord) {
  const { charge, amount } = await verifyDepositCharge(stripe, puppy);
  if (charge.amount_refunded !== amount || !charge.refunded) {
    throw new PuppyConflictError("This transferred deposit is still paid. Transfer it again or reconcile the full refund in Stripe before resetting.");
  }
  let refunded = 0;
  for await (const refund of stripe.refunds.list({ charge: charge.id, limit: 100 })) {
    if (refund.status === "succeeded") refunded += refund.amount;
  }
  if (refunded !== amount) throw new PuppyConflictError("The full refund has not settled in Stripe.");
  await assertNoPriorInvoice(stripe, [puppy], puppy.id);
}

export async function assertNoOtherCheckouts(stripe: Stripe, puppies: PuppyRecord[], candidates: PuppyRecord[]) {
  const candidateIds = new Set(candidates.map((puppy) => puppy.id));
  const known = new Map<string, Stripe.Checkout.Session>();
  const attemptIds = new Set<string>();
  // List all pages: legacy sessions have no local checkout-attempt record or metadata filter.
  for await (const session of stripe.checkout.sessions.list({ limit: 100 })) {
    if (session.metadata?.paymentType !== "deposit" || !candidateIds.has(session.metadata.puppyId)) continue;
    known.set(session.id, session);
    if (session.metadata.checkoutAttemptId) attemptIds.add(session.metadata.checkoutAttemptId);
    if (session.status === "expired" || depositAlreadyProcessed(puppies, session.id)) continue;
    if (session.status === "complete" && session.payment_status === "unpaid" && session.payment_intent) {
      const intent = await stripe.paymentIntents.retrieve(objectId(session.payment_intent)!);
      if (intent.status === "canceled" || intent.status === "requires_payment_method") continue;
    }
    throw new PuppyConflictError("A puppy has an unresolved Stripe checkout. Wait for it to finish or review it in Stripe before continuing.");
  }
  for (const puppy of candidates) {
    for (const attempt of puppy.checkoutAttempts ?? []) {
      if (attempt.sessionId ? known.has(attempt.sessionId) || depositAlreadyProcessed(puppies, attempt.sessionId) : attemptIds.has(attempt.id)) continue;
      throw new PuppyConflictError("A checkout attempt could not be reconciled. Review it in Stripe before continuing.");
    }
  }
}

export async function assertNoPriorInvoice(stripe: Stripe, candidates: PuppyRecord[], strictSourceId?: string) {
  const candidatesById = new Map(candidates.map((puppy) => [puppy.id, puppy]));
  // Search by puppy metadata across customers. Legacy operations may never have
  // saved their customer ID locally, and an old invoice can still be payable.
  for await (const invoice of stripe.invoices.list({ limit: 100 })) {
    if (invoice.metadata?.paymentType !== "remaining_balance") continue;
    const puppy = candidatesById.get(invoice.metadata.puppyId);
    if (!puppy) continue;
    const unresolved = invoice.status !== "void" && invoice.status !== "paid";
    const currentCustomer = puppy.payment?.stripeCustomerId;
    if (unresolved || (puppy.id === strictSourceId && objectId(invoice.customer) === currentCustomer) || (invoice.status === "paid" && (!currentCustomer || objectId(invoice.customer) === currentCustomer))) {
      throw new PuppyConflictError("A balance invoice already exists. Review it in Stripe before continuing.");
    }
  }
  for await (const item of stripe.invoiceItems.list({ pending: true, limit: 100 })) {
    if (item.metadata?.paymentType === "remaining_balance" && candidatesById.has(item.metadata.puppyId)) {
      throw new PuppyConflictError("An unfinished balance invoice exists. Review it in Stripe before continuing.");
    }
  }
}

export interface TransferRequest {
  id: string;
  sourceId: string;
  destinationId: string;
  sourceRevision: number;
  destinationRevision: number;
  sessionId: string;
  adminId: string;
}

export async function transferDeposit(stripe: Stripe, request: TransferRequest) {
  return mutatePuppies(async (puppies, save) => {
    const prior = puppies.flatMap((puppy) => puppy.depositTransfers ?? []).find((transfer) => transfer.id === request.id);
    if (prior) {
      if (prior.sourceId !== request.sourceId || prior.destinationId !== request.destinationId || prior.sessionId !== request.sessionId || prior.adminId !== request.adminId) {
        throw new PuppyConflictError("This transfer request was already used.");
      }
      return { transfer: prior, alreadyCompleted: true,
        source: puppies.find((puppy) => puppy.id === prior.sourceId),
        destination: puppies.find((puppy) => puppy.id === prior.destinationId) };
    }
    const source = puppies.find((puppy) => puppy.id === request.sourceId && !puppy.archivedAt);
    const destination = puppies.find((puppy) => puppy.id === request.destinationId && !puppy.archivedAt);
    if (!source || !destination || source === destination) throw new PuppyConflictError("Choose two different active puppies.");
    requireRevision(source, request.sourceRevision);
    requireRevision(destination, request.destinationRevision);
    const payment = source.payment;
    if (source.status !== "reserved" || !payment || !payment.depositSessionId || payment.depositSessionId !== request.sessionId ||
      payment.finalInvoiceId || payment.finalInvoiceStatus || payment.finalInvoiceUrl || payment.finalPaidAt || source.invoiceOperation || source.paymentConflicts?.length) {
      throw new PuppyConflictError("The source must have a paid reservation and no final invoice or unresolved payments.");
    }
    if (puppies.some((puppy) => puppy.id !== source.id && puppy.payment?.depositSessionId === payment.depositSessionId)) {
      throw new PuppyConflictError("The deposit is already associated with another puppy. Review it before transferring.");
    }
    if (destination.status !== "available" || hasReservationPayment(destination) || destination.payment?.reservedByEmail || destination.payment?.reservedByName) {
      throw new PuppyConflictError("The destination puppy already has a reservation or payment information.");
    }
    const price = Math.round((destination.currentPrice ?? 0) * 100);
    const amount = Math.round((payment.depositPaidAmount ?? 0) * 100);
    if (!Number.isSafeInteger(price) || !Number.isSafeInteger(amount) || amount <= 0 || price < amount) {
      throw new PuppyConflictError("The destination must have a known price that covers the paid deposit.");
    }
    await verifyPaidDeposit(stripe, source);
    await assertNoOtherCheckouts(stripe, puppies, [source, destination]);
    await assertNoPriorInvoice(stripe, [source, destination], source.id);
    // The Stripe deposit itself remains intact. Both records change in one local write.
    const transfer: DepositTransfer = {
      id: request.id, sourceId: source.id, destinationId: destination.id, sessionId: payment.depositSessionId,
      amount: amount / 100, transferredAt: new Date().toISOString(), adminId: request.adminId,
    };
    rememberDeposit(source, transfer.sessionId);
    rememberDeposit(destination, transfer.sessionId);
    source.depositTransfers = [...(source.depositTransfers ?? []), transfer];
    // Copy this session's existing transfer chain so Stripe's original puppy metadata remains verifiable.
    const chain = source.depositTransfers.filter((entry) => entry.sessionId === transfer.sessionId);
    destination.depositTransfers = [...new Map([...(destination.depositTransfers ?? []), ...chain].map((entry) => [entry.id, entry])).values()];
    destination.payment = {
      depositPaidAmount: payment.depositPaidAmount, depositPaidAt: payment.depositPaidAt, depositSessionId: payment.depositSessionId,
      reservedByEmail: payment.reservedByEmail, reservedByName: payment.reservedByName, stripeCustomerId: payment.stripeCustomerId,
    };
    source.payment = undefined;
    source.status = "available";
    destination.status = "reserved";
    // All attempts have been reconciled against Stripe. The durable processed references remain.
    source.checkoutAttempts = [];
    destination.checkoutAttempts = [];
    await save();
    return { transfer, alreadyCompleted: false, source, destination };
  });
}

export async function applyPaidDeposit(session: Stripe.Checkout.Session) {
  if (session.metadata?.paymentType !== "deposit" || session.payment_status !== "paid") return null;
  const validPayment = session.status === "complete" && session.currency === "usd" &&
    Number.isSafeInteger(session.amount_total) && (session.amount_total ?? 0) > 0 && Boolean(objectId(session.customer));
  return mutatePuppies(async (puppies, save) => {
    if (depositAlreadyProcessed(puppies, session.id)) return null;
    const puppy = puppies.find((entry) => entry.id === session.metadata?.puppyId);
    if (!puppy) return { conflict: true, puppy: undefined };
    if (puppy.paymentConflicts?.some((entry) => entry.sessionId === session.id)) return { conflict: true, puppy };
    puppy.checkoutAttempts = puppy.checkoutAttempts?.filter((entry) => entry.sessionId !== session.id && entry.id !== session.metadata?.checkoutAttemptId);
    if (!validPayment || puppy.archivedAt || puppy.status !== "available" || hasReservationPayment(puppy)) {
      puppy.paymentConflicts = [...(puppy.paymentConflicts ?? []), { sessionId: session.id, amount: (session.amount_total ?? 0) / 100, recordedAt: new Date().toISOString() }];
      queuePaymentNotification(puppy, `deposit:${session.id}`, "deposit_conflict");
      await save();
      return { conflict: true, puppy };
    }
    rememberDeposit(puppy, session.id);
    queuePaymentNotification(puppy, `deposit:${session.id}`, "deposit");
    puppy.status = "reserved";
    puppy.payment = {
      depositPaidAmount: session.amount_total! / 100,
      depositPaidAt: new Date().toISOString(), depositSessionId: session.id,
      reservedByEmail: session.customer_details?.email || puppy.payment?.reservedByEmail,
      reservedByName: session.customer_details?.name || puppy.payment?.reservedByName,
      stripeCustomerId: objectId(session.customer),
    };
    await save();
    return { conflict: false, puppy };
  });
}

export async function applyPaidInvoice(invoice: Stripe.Invoice) {
  if (invoice.metadata?.paymentType !== "remaining_balance" || invoice.status !== "paid") return null;
  return mutatePuppies(async (puppies, save) => {
    const puppy = puppies.find((entry) => entry.id === invoice.metadata?.puppyId);
    if (!puppy) return { conflict: true, puppy };
    if (puppy.payment?.finalInvoiceId !== invoice.id || objectId(invoice.customer) !== puppy.payment?.stripeCustomerId ||
      (puppy.payment.finalInvoiceAmountCents !== undefined && invoice.total !== puppy.payment.finalInvoiceAmountCents)) {
      queuePaymentNotification(puppy, `invoice-conflict:${invoice.id}`, "invoice_conflict");
      await save();
      return { conflict: true, puppy };
    }
    if (puppy.payment.finalPaidAt) return null;
    queuePaymentNotification(puppy, `invoice:${invoice.id}`, "invoice");
    puppy.status = "adopted";
    puppy.payment = { ...puppy.payment, finalInvoiceUrl: invoice.hosted_invoice_url ?? puppy.payment.finalInvoiceUrl,
      finalInvoiceStatus: "paid", finalPaidAt: new Date().toISOString() };
    puppy.invoiceOperation = undefined;
    await save();
    return { conflict: false, puppy };
  });
}

export async function finishCheckoutAttempt(session: Stripe.Checkout.Session) {
  if (session.metadata?.paymentType !== "deposit") return;
  await mutatePuppies(async (puppies, save) => {
    const puppy = puppies.find((entry) => entry.id === session.metadata?.puppyId);
    if (!puppy?.checkoutAttempts?.length) return;
    puppy.checkoutAttempts = puppy.checkoutAttempts.filter((entry) => entry.sessionId !== session.id && entry.id !== session.metadata?.checkoutAttemptId);
    await save();
  });
}

export class CheckoutInputError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export async function createPuppyCheckout(stripe: Stripe, puppyId: string, siteUrl: string) {
  return mutatePuppies(async (puppies, save) => {
    const puppy = puppies.find((entry) => entry.id === puppyId && !entry.archivedAt);

    if (!puppy) {
      throw new CheckoutInputError("Puppy not found.", 404);
    }

    if (puppy.status !== "available" || hasReservationPayment(puppy)) {
      throw new PuppyConflictError("This puppy is not currently available for reservation.");
    }

    const amountCents = Math.round(puppy.depositAmount * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new PuppyConflictError("This puppy does not have a valid deposit price.");
    }
    await assertNoOtherCheckouts(stripe, puppies, [puppy]);
    await assertNoPriorInvoice(stripe, [puppy]);
    const attempt = { id: randomUUID(), createdAt: new Date().toISOString(), sessionId: undefined as string | undefined };
    puppy.checkoutAttempts = [attempt];
    await save();
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create({
        mode: "payment",
        expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
        billing_address_collection: "auto",
        success_url: `${siteUrl}/reserve/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${siteUrl}/reserve/cancel?puppy=${puppy.id}`,
        customer_creation: "always",
        payment_intent_data: {
          metadata: {
            puppyId: puppy.id,
            puppyName: puppy.name,
            paymentType: "deposit",
          },
        },
        metadata: {
          puppyId: puppy.id,
          puppyName: puppy.name,
          paymentType: "deposit",
          checkoutAttemptId: attempt.id,
        },
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: amountCents,
              product_data: {
                name: `${puppy.name} Reservation Deposit`,
                description: `Deposit toward ${puppy.name}'s adoption fee at Textile Poms.`,
              },
            },
          },
        ],
      }, { idempotencyKey: `puppy-checkout-${attempt.id}` });
    } catch (error) {
      if (isDefinitiveStripeRejection(error)) {
        puppy.checkoutAttempts = [];
        await save();
      }
      throw error;
    }
    attempt.sessionId = session.id;
    await save();
    return { url: session.url };
  });
}
