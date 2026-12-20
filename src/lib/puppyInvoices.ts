import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { getRemainingBalance, mutatePuppies, PuppyConflictError, requireRevision, queuePaymentNotification } from "@/data/puppies";
import { assertNoOtherCheckouts, assertNoPriorInvoice, isDefinitiveStripeRejection, verifyPaidDeposit } from "@/lib/puppyPayments";

export class InvoiceInputError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export async function createBalanceInvoice(stripe: Stripe, id: string, revision: unknown, emailOverride: unknown) {
  return mutatePuppies(async (puppies, save) => {
    const puppy = puppies.find((entry) => entry.id === id && !entry.archivedAt);
    if (!puppy) throw new InvoiceInputError("Puppy not found.", 404);
    requireRevision(puppy, revision);
    if (puppy.paymentConflicts?.length) throw new PuppyConflictError("Resolve conflicting payments before sending an invoice.");
    await assertNoOtherCheckouts(stripe, puppies, [puppy]);
    // An already recorded invoice can be reopened without creating or sending another invoice.
    if (!puppy.invoiceOperation && puppy.payment?.finalInvoiceId) {
      const invoice = await stripe.invoices.retrieve(puppy.payment.finalInvoiceId);
      return { invoiceId: invoice.id, invoiceUrl: invoice.hosted_invoice_url, status: invoice.status };
    }
    if (puppy.status === "adopted") throw new PuppyConflictError("This puppy is already adopted.");
    if (puppy.payment?.depositSessionId) await verifyPaidDeposit(stripe, puppy);
    let operation = puppy.invoiceOperation;
    const newOperation = !operation;
    if (!operation) {
      const email = (typeof emailOverride === "string" && emailOverride.trim()) || puppy.payment?.reservedByEmail;
      const amount = getRemainingBalance(puppy);
      const amountCents = Math.round(amount * 100);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InvoiceInputError("Add a valid buyer email before sending the balance invoice.", 400);
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
        throw new InvoiceInputError("This puppy does not have a remaining balance.", 400);
      }
      await assertNoPriorInvoice(stripe, [puppy]);
      operation = { id: randomUUID(), createdAt: new Date().toISOString(), email,
        name: puppy.payment?.reservedByName || puppy.name, puppyName: puppy.name, amountCents };
      puppy.invoiceOperation = operation;
      await save();
    }
    // Stripe can prune idempotency keys after 24 hours. Older uncertain operations require reconciliation.
    if (Date.now() - Date.parse(operation.createdAt) >= 23 * 60 * 60 * 1000) {
      throw new PuppyConflictError("The pending invoice needs to be reconciled in Stripe before retrying.");
    }
    const key = (step: string) => ({ idempotencyKey: `puppy-invoice-${operation.id}-${step}` });
    const metadata = { puppyId: puppy.id, puppyName: operation.puppyName, paymentType: "remaining_balance", invoiceOperationId: operation.id };
    if (!operation.customerId) {
      let customer: Stripe.Customer;
      try {
        customer = puppy.payment?.stripeCustomerId
          ? await stripe.customers.update(puppy.payment.stripeCustomerId, { email: operation.email }, key("customer"))
          : await stripe.customers.create({ email: operation.email, name: operation.name, metadata: { puppyId: puppy.id, puppyName: operation.puppyName } }, key("customer"));
      } catch (error) {
        if (newOperation && isDefinitiveStripeRejection(error)) {
          puppy.invoiceOperation = undefined;
          await save();
        }
        throw error;
      }
      operation.customerId = customer.id;
      puppy.payment = { ...puppy.payment, stripeCustomerId: customer.id, reservedByEmail: operation.email };
      await save();
    }
    if (!operation.invoiceId) {
      let invoice: Stripe.Invoice;
      try {
        invoice = await stripe.invoices.create({ customer: operation.customerId, collection_method: "send_invoice",
          days_until_due: 7, auto_advance: false, pending_invoice_items_behavior: "exclude", metadata }, key("draft"));
      } catch (error) {
        if (newOperation && isDefinitiveStripeRejection(error)) {
          puppy.invoiceOperation = undefined;
          await save();
        }
        throw error;
      }
      operation.invoiceId = invoice.id;
      puppy.payment = { ...puppy.payment, finalInvoiceId: invoice.id, finalInvoiceStatus: invoice.status ?? undefined, finalInvoiceAmountCents: operation.amountCents };
      await save();
    }
    let invoice = await stripe.invoices.retrieve(operation.invoiceId);
    const matchesOperation = (candidate: Stripe.Invoice) => candidate.id === operation.invoiceId &&
      (typeof candidate.customer === "string" ? candidate.customer : candidate.customer?.id) === operation.customerId &&
      candidate.metadata?.invoiceOperationId === operation.id && candidate.metadata?.puppyId === puppy.id &&
      candidate.metadata?.paymentType === "remaining_balance";
    if (!matchesOperation(invoice)) throw new PuppyConflictError("The Stripe invoice does not match this payment operation.");
    if (invoice.status === "draft") {
      if (!operation.itemId) {
        const item = await stripe.invoiceItems.create({ customer: operation.customerId, invoice: operation.invoiceId,
          amount: operation.amountCents, currency: "usd", description: `Remaining balance for ${operation.puppyName}`, metadata }, key("item"));
        operation.itemId = item.id;
        await save();
      }
      invoice = await stripe.invoices.retrieve(operation.invoiceId);
      if (!matchesOperation(invoice) || invoice.total !== operation.amountCents || invoice.currency !== "usd") {
        throw new PuppyConflictError("The draft invoice total differs from the remaining balance. Review it in Stripe.");
      }
    } else if (invoice.status !== "open" && invoice.status !== "paid") {
      throw new PuppyConflictError("The existing invoice needs to be reviewed in Stripe.");
    } else if (!operation.itemId || invoice.total !== operation.amountCents || invoice.currency !== "usd") {
      throw new PuppyConflictError("The existing invoice differs from the expected balance. Review it in Stripe.");
    }
    // Open means finalized, not necessarily emailed. Retrying the original send
    // key is safe within the persisted retry window even if the response was lost.
    if (invoice.status === "draft" || invoice.status === "open") {
      invoice = await stripe.invoices.sendInvoice(operation.invoiceId, {}, key("send"));
    }
    if (!matchesOperation(invoice) || invoice.total !== operation.amountCents || invoice.currency !== "usd" ||
      (invoice.status !== "open" && invoice.status !== "paid")) {
      throw new PuppyConflictError("Stripe returned an unexpected invoice state. Review the invoice before continuing.");
    }
    puppy.payment = { ...puppy.payment, finalInvoiceId: invoice.id, finalInvoiceAmountCents: operation.amountCents, finalInvoiceUrl: invoice.hosted_invoice_url ?? undefined,
      finalInvoiceStatus: invoice.status ?? undefined };
    if (invoice.status === "paid") {
      puppy.status = "adopted";
      puppy.payment.finalPaidAt = new Date().toISOString();
      queuePaymentNotification(puppy, `invoice:${invoice.id}`, "invoice");
    }
    puppy.invoiceOperation = undefined;
    await save();
    return { invoiceId: invoice.id, invoiceUrl: invoice.hosted_invoice_url, status: invoice.status };
  });
}
