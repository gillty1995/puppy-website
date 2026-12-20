import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, beforeEach, test } from "node:test";
import Stripe from "stripe";

const root = fileURLToPath(new URL("../", import.meta.url));
// Resolve the existing Next.js aliases in the native Node test runner.
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "@/lib/stripe") return next("data:text/javascript,export const getStripe=()=>globalThis.testStripe;", context);
  if (specifier === "@/lib/mailer") return next("data:text/javascript,export const sendEmail=async(args)=>globalThis.testMailer(args);", context);
  if (specifier === "next/headers") return next("data:text/javascript,export const headers=async()=>new Headers(globalThis.testHeaders);", context);
  if (specifier.startsWith("@/")) return next(pathToFileURL(path.join(root, "src", `${specifier.slice(2)}.ts`)).href, context);
  if (specifier === "next/server") return next("next/server.js", context);
  if (specifier === "next/navigation") return next("next/navigation.js", context);
  if (specifier === "@clerk/nextjs/server") return next("data:text/javascript,export const auth=async()=>({userId:globalThis.testAdminId});export const currentUser=async()=>({primaryEmailAddress:{emailAddress:globalThis.testAdminEmail}});", context);
  return next(specifier, context);
} });
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "textile-puppy-payments-"));
await fs.mkdir(path.join(temp, "src/data"), { recursive: true });
const file = path.join(temp, "src/data/puppies.json");
const cwd = process.cwd();
process.chdir(temp);
const data = await import("../src/data/puppies.ts");
const payments = await import("../src/lib/puppyPayments.ts");
const { createBalanceInvoice } = await import("../src/lib/puppyInvoices.ts");
const { POST: transferRoute } = await import("../src/app/api/admin/puppies/[id]/transfer-deposit/route.ts");
const { POST: webhookRoute } = await import("../src/app/api/stripe/webhook/route.ts");
const { GET: pendingReviewRoute } = await import("../src/app/api/reviews/route.ts");
const { pendingReviewsPath, readPendingReviews } = await import("../src/data/pendingReviews.ts");

const deposit = { depositPaidAmount: 1000, depositPaidAt: "2026-01-01T12:00:00Z", depositSessionId: "cs_test_original", reservedByEmail: "buyer@example.test", reservedByName: "Test Buyer", stripeCustomerId: "cus_test_buyer" };
const puppy = (id, fields = {}) => ({ id, name: id, currentPrice: 3000, depositAmount: 1000, status: "available", age: "", color: "", description: "", image: "/test.jpg", ...fields });
const fixture = () => [puppy("source", { status: "reserved", payment: { ...deposit } }), puppy("destination", { currentPrice: 3500, depositAmount: 1500 }), puppy("other", { currentPrice: 2500 }), puppy("archived", { archivedAt: "2025-01-01" })];
const original = () => ({ id: deposit.depositSessionId, mode: "payment", status: "complete", payment_status: "paid", currency: "usd", amount_total: 100000, customer: deposit.stripeCustomerId, metadata: { paymentType: "deposit", puppyId: "source" }, payment_intent: { status: "succeeded", amount_received: 100000, currency: "usd", customer: deposit.stripeCustomerId, latest_charge: { id: "ch_test", paid: true, amount_refunded: 0, disputed: false } }, customer_details: { email: deposit.reservedByEmail, name: deposit.reservedByName } });
const request = (overrides = {}) => ({ id: "transfer-1", sourceId: "source", destinationId: "destination", sourceRevision: 0, destinationRevision: 0, sessionId: deposit.depositSessionId, adminId: "admin_test", ...overrides });
const read = () => data.readAllPuppies();
const find = async (id) => (await read()).find((entry) => entry.id === id);
const write = (records) => fs.writeFile(file, JSON.stringify(records));
const list = (values) => async function* () { yield* values; };
function fakeStripe({ session = original(), sessions = [session], invoices = [], pendingItems = [], failSend = false, failItem = false, finalizeBeforeSendFailure = false, paidOnSend = false } = {}) {
  const calls = [];
  let createdInvoice;
  let createdItem;
  let failFirstSend = failSend;
  let failFirstItem = failItem;
  const sentKeys = new Set();
  const stripe = {
    checkout: { sessions: { retrieve: async (id) => { assert.equal(id, session.id); return session; }, list: list(sessions) } },
    refunds: { list: list([]) },
    paymentIntents: { retrieve: async () => ({ status: "processing" }) },
    customers: { update: async (id, fields, options) => { calls.push(["customer", id, fields, options]); return { id }; }, create: async (fields, options) => { calls.push(["new_customer", fields, options]); return { id: "cus_manual" }; } },
    invoices: {
      list: list(invoices),
      create: async (fields, options) => { calls.push(["invoice", fields, options]); createdInvoice = { id: "in_test", customer: fields.customer, status: "draft", total: 0, currency: "usd", metadata: fields.metadata }; return createdInvoice; },
      retrieve: async () => ({ ...createdInvoice }),
      sendInvoice: async (id, fields, options) => {
        calls.push(["send", id, options]);
        if (sentKeys.has(options.idempotencyKey)) return createdInvoice;
        createdInvoice.status = "open";
        if (finalizeBeforeSendFailure) { finalizeBeforeSendFailure = false; throw new Error("finalized before email"); }
        sentKeys.add(options.idempotencyKey);
        calls.push(["delivered", id]);
        createdInvoice.status = paidOnSend ? "paid" : "open";
        createdInvoice.hosted_invoice_url = "https://example.test/invoice";
        if (failFirstSend) { failFirstSend = false; throw new Error("connection interrupted after send"); }
        return createdInvoice;
      },
    },
    invoiceItems: {
      list: list(pendingItems),
      create: async (fields, options) => { calls.push(["item", fields, options]); if (!createdItem) { createdItem = { id: "ii_test" }; createdInvoice.total += fields.amount; } if (failFirstItem) { failFirstItem = false; throw new Error("connection interrupted after item"); } return createdItem; },
    },
  };
  return { stripe, calls };
}

beforeEach(async () => { await write(fixture()); });
after(async () => { process.chdir(cwd); await fs.rm(temp, { recursive: true, force: true }); });

test("moves the original credit, preserves archive and history, and is idempotent", async () => {
  const { stripe, calls } = fakeStripe();
  const result = await payments.transferDeposit(stripe, request());
  assert.equal(result.alreadyCompleted, false);
  const source = await find("source"), destination = await find("destination");
  assert.equal(source.status, "available"); assert.equal(source.payment, undefined);
  assert.equal(destination.status, "reserved"); assert.deepEqual(destination.payment, deposit);
  assert.equal(destination.depositAmount, 1500); assert.equal(data.getRemainingBalance(destination), 2500);
  assert.ok((await find("archived")).archivedAt); assert.equal(source.depositTransfers.length, 1);
  assert.deepEqual(source.depositTransfers, destination.depositTransfers);
  assert.equal((await payments.transferDeposit(stripe, request())).alreadyCompleted, true);
  assert.equal(await payments.applyPaidDeposit(original()), null);
  assert.equal((await find("source")).status, "available");
  assert.deepEqual(calls, []); // Transfer performs no Stripe writes.
  await payments.transferDeposit(stripe, request({ id: "transfer-2", sourceId: "destination", destinationId: "other", sourceRevision: destination.revision }));
  assert.equal(data.getRemainingBalance(await find("other")), 1500);
  assert.equal((await find("other")).depositTransfers.length, 2);
  assert.equal(await payments.applyPaidDeposit(original()), null);
});

test("rejects invalid destination, prior invoice, unpaid/refunded/disputed deposit and stale revision with no changes", async () => {
  for (const [name, modify, options, overrides] of [
    ["reserved", rows => { rows[1].status = "reserved"; }, {}, {}],
    ["archived", rows => { rows[1].archivedAt = "2025-01-01"; }, {}, {}],
    ["unknown price", rows => { rows[1].currentPrice = null; }, {}, {}],
    ["price below credit", rows => { rows[1].currentPrice = 999; }, {}, {}],
    ["invoice", rows => { rows[0].payment.finalInvoiceId = "in_old"; }, {}, {}],
    ["invoice in Stripe", () => {}, { invoices: [{ metadata: { puppyId: "source", paymentType: "remaining_balance" } }] }, {}],
    ["destination invoice", () => {}, { invoices: [{ status: "open", metadata: { puppyId: "destination", paymentType: "remaining_balance" } }] }, {}],
    ["destination pending item", () => {}, { pendingItems: [{ metadata: { puppyId: "destination", paymentType: "remaining_balance" } }] }, {}],
    ["unpaid", () => {}, { session: { ...original(), payment_status: "unpaid" } }, {}],
    ["refund", () => {}, { session: { ...original(), payment_intent: { ...original().payment_intent, latest_charge: { paid: true, amount_refunded: 1000, disputed: false } } } }, {}],
    ["dispute", () => {}, { session: { ...original(), payment_intent: { ...original().payment_intent, latest_charge: { paid: true, amount_refunded: 0, disputed: true } } } }, {}],
    ["stale", () => {}, {}, { destinationRevision: 5 }],
  ]) {
    const rows = fixture(); modify(rows); await write(rows);
    const before = await fs.readFile(file, "utf8");
    await assert.rejects(payments.transferDeposit(fakeStripe(options).stripe, request(overrides)), data.PuppyConflictError, name);
    assert.equal(await fs.readFile(file, "utf8"), before, name);
  }
});

test("blocks legacy open checkout, unpaid completed checkout, unmatched paid session and uncertain checkout creation", async () => {
  for (const [status, payment_status] of [["open", "unpaid"], ["complete", "unpaid"], ["complete", "paid"]]) {
    const other = { ...original(), id: "cs_other", status, payment_status, metadata: { paymentType: "deposit", puppyId: "destination" } };
    await assert.rejects(payments.transferDeposit(fakeStripe({ sessions: [original(), other] }).stripe, request()), /unresolved Stripe checkout/);
  }
  const rows = fixture(); rows[1].checkoutAttempts = [{ id: "uncertain", createdAt: "2026-01-01" }]; await write(rows);
  await assert.rejects(payments.transferDeposit(fakeStripe().stripe, request()), /could not be reconciled/);
  const expired = { ...original(), id: "cs_expired", status: "expired", metadata: { paymentType: "deposit", puppyId: "destination", checkoutAttemptId: "uncertain" } };
  await payments.transferDeposit(fakeStripe({ sessions: [original(), expired] }).stripe, request());
  assert.deepEqual((await find("destination")).checkoutAttempts, []);
});

test("serializes competing transfers and rejects stale admin updates", async () => {
  const { stripe } = fakeStripe();
  const outcomes = await Promise.allSettled([payments.transferDeposit(stripe, request()), payments.transferDeposit(stripe, request({ id: "transfer-2", destinationId: "other" }))]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await read()).filter(entry => entry.payment?.depositSessionId === deposit.depositSessionId).length, 1);
  await assert.rejects(data.updatePuppy("source", { status: "reserved" }, 0), /changed/);
});

test("a failed Stripe read or failed atomic rename preserves both original records", async () => {
  const { stripe } = fakeStripe();
  const before = await fs.readFile(file, "utf8");
  const retrieve = stripe.checkout.sessions.retrieve;
  stripe.checkout.sessions.retrieve = async () => { throw new Error("Stripe offline"); };
  await assert.rejects(payments.transferDeposit(stripe, request()), /offline/);
  stripe.checkout.sessions.retrieve = retrieve;
  const rename = fs.rename;
  fs.rename = async () => { throw new Error("rename failed"); };
  try { await assert.rejects(payments.transferDeposit(stripe, request()), /rename failed/); }
  finally { fs.rename = rename; }
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ["puppies.json"]);
  await payments.transferDeposit(stripe, request()); // lock was released after failure
});

test("replays, conflicting payments and archived history remain safe after transfer", async () => {
  await payments.transferDeposit(fakeStripe().stripe, request());
  const different = { ...original(), id: "cs_other", metadata: { paymentType: "deposit", puppyId: "destination" } };
  assert.equal((await payments.applyPaidDeposit(different)).conflict, true);
  assert.equal((await payments.applyPaidDeposit(different)).conflict, true);
  assert.equal((await find("destination")).paymentConflicts.length, 1);
  assert.equal((await find("destination")).payment.depositSessionId, deposit.depositSessionId);
  const source = await find("source");
  await data.updatePuppy("source", { resetPayment: true, status: "available" }, source.revision);
  assert.equal(await payments.applyPaidDeposit(original()), null);
  const archived = await data.archivePuppy("source", (await find("source")).revision);
  await assert.rejects(data.deletePuppyRecord("source", archived.revision), /payment history/);
  assert.ok((await find("archived")).archivedAt);
});

test("normal paid checkout reserves available puppy and waitlist/unpaid events do not credit it", async () => {
  const session = { ...original(), id: "cs_normal", metadata: { paymentType: "deposit", puppyId: "destination" } };
  assert.equal(await payments.applyPaidDeposit({ ...session, payment_status: "unpaid" }), null);
  assert.equal(await payments.applyPaidDeposit({ ...session, metadata: { paymentType: "waitlist_deposit", puppyId: "destination" } }), null);
  assert.equal((await payments.applyPaidDeposit(session)).conflict, false);
  assert.equal((await find("destination")).status, "reserved");
  assert.equal(await payments.applyPaidDeposit(session), null);
  const malformedPaid = { ...session, id: "cs_invalid", customer: null, metadata: { paymentType: "deposit", puppyId: "other" } };
  assert.equal((await payments.applyPaidDeposit(malformedPaid)).conflict, true);
  assert.equal((await find("other")).status, "available");
  assert.equal(data.publicPuppyStatus(await find("other")), "reserved");
  assert.equal((await find("other")).paymentConflicts[0].sessionId, "cs_invalid");
});

test("balance invoice uses original customer, correct amount, specific invoice item and stable retry keys", async () => {
  const { stripe, calls } = fakeStripe({ failItem: true, failSend: true });
  await payments.transferDeposit(stripe, request());
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, ""), /after item/);
  assert.ok((await find("destination")).invoiceOperation);
  await assert.rejects(payments.transferDeposit(stripe, request({ id: "transfer-next", sourceId: "destination", destinationId: "other", sourceRevision: (await find("destination")).revision })), /no final invoice/);
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, ""), /after send/);
  const result = await createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "");
  assert.equal(result.invoiceId, "in_test"); assert.equal(result.status, "open");
  assert.equal(calls.filter(entry => entry[0] === "invoice").length, 1);
  const sends = calls.filter(entry => entry[0] === "send");
  assert.equal(sends.length, 2);
  assert.equal(sends[0][2].idempotencyKey, sends[1][2].idempotencyKey);
  assert.equal(calls.filter(entry => entry[0] === "delivered").length, 1);
  const items = calls.filter(entry => entry[0] === "item");
  assert.equal(items[0][1].amount, 250000); assert.equal(items[0][1].invoice, "in_test");
  assert.equal(items[0][1].customer, deposit.stripeCustomerId);
  assert.equal(items[0][2].idempotencyKey, items[1][2].idempotencyKey);
  const invoice = { id: "in_test", customer: deposit.stripeCustomerId, status: "paid", total: 250000, metadata: { puppyId: "destination", paymentType: "remaining_balance" } };
  assert.equal((await payments.applyPaidInvoice({ ...invoice, id: "in_wrong" })).conflict, true);
  assert.equal((await payments.applyPaidInvoice({ ...invoice, total: 100000 })).conflict, true);
  assert.equal((await payments.applyPaidInvoice(invoice)).conflict, false);
  assert.equal((await find("destination")).status, "adopted");
  assert.equal(await payments.applyPaidInvoice(invoice), null);
});

test("transfer API denies unauthenticated and non-admin callers before touching Stripe", async () => {
  const before = await fs.readFile(file, "utf8");
  const params = { params: Promise.resolve({ id: "source" }) };
  const req = () => new Request("http://localhost/api/admin/puppies/source/transfer-deposit", { method: "POST", body: JSON.stringify(request()) });
  process.env.CLERK_ADMIN_EMAILS = "admin@example.test";
  globalThis.testAdminId = undefined;
  assert.equal((await transferRoute(req(), params)).status, 401);
  globalThis.testAdminId = "non-admin"; globalThis.testAdminEmail = "other@example.test";
  assert.equal((await transferRoute(req(), params)).status, 403);
  assert.equal(await fs.readFile(file, "utf8"), before);
});

test("checkout creation and transfer serialize, including a lost Stripe response", async () => {
  const sessions = [original()];
  const { stripe } = fakeStripe({ sessions });
  let calls = 0;
  stripe.checkout.sessions.create = async (fields) => {
    calls++;
    const session = { ...original(), id: "cs_new", status: "open", payment_status: "unpaid", metadata: fields.metadata, url: "https://example.test/checkout" };
    sessions.push(session);
    return session;
  };
  const results = await Promise.allSettled([
    payments.createPuppyCheckout(stripe, "destination", "https://example.test"),
    payments.transferDeposit(stripe, request()),
  ]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  const target = await find("destination");
  assert.equal(target.checkoutAttempts[0].sessionId, "cs_new");
  await assert.rejects(payments.transferDeposit(stripe, request({ destinationRevision: target.revision })), /unresolved Stripe checkout/);
  sessions[1].status = "expired";
  await payments.finishCheckoutAttempt(sessions[1]);
  await payments.transferDeposit(stripe, request({ destinationRevision: (await find("destination")).revision }));
  await assert.rejects(payments.createPuppyCheckout(stripe, "destination", "https://example.test"), /not currently available/);
  assert.equal(calls, 1);
  // A lost create response cannot turn into a silently eligible transfer.
  await write(fixture());
  stripe.checkout.sessions.create = async () => { throw new Error("unknown checkout outcome"); };
  await assert.rejects(payments.createPuppyCheckout(stripe, "other", "https://example.test"), /unknown checkout outcome/);
  assert.ok((await find("other")).checkoutAttempts[0]);
  await assert.rejects(payments.transferDeposit(stripe, request({ destinationId: "other", destinationRevision: (await find("other")).revision })), /could not be reconciled/);
});

test("concurrent invoice and transfer only let the first validated operation proceed", async () => {
  const { stripe, calls } = fakeStripe();
  const results = await Promise.allSettled([createBalanceInvoice(stripe, "source", 0, ""), payments.transferDeposit(stripe, request())]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.equal((await find("source")).payment.finalInvoiceId, "in_test");
  assert.equal((await find("destination")).status, "available");
  assert.equal(calls.filter(entry => entry[0] === "send").length, 1);
  await write(fixture());
  const other = fakeStripe();
  const reverse = await Promise.allSettled([payments.transferDeposit(other.stripe, request()), createBalanceInvoice(other.stripe, "source", 0, "")]);
  assert.equal(reverse[0].status, "fulfilled");
  assert.equal(reverse[1].status, "rejected");
  assert.equal(other.calls.length, 0);
});

test("exclusive Checkout Sessions and invoices reject both conflicting operation orders", async () => {
  const sessions = [original()];
  const { stripe, calls } = fakeStripe({ sessions });
  stripe.checkout.sessions.create = async (fields) => {
    const session = { ...original(), id: "cs_exclusive", status: "open", payment_status: "unpaid", metadata: fields.metadata, url: "https://example.test/checkout" };
    assert.ok(fields.expires_at > Date.now() / 1000);
    sessions.push(session);
    return session;
  };
  const outcomes = await Promise.allSettled([payments.createPuppyCheckout(stripe, "destination", "https://example.test"), payments.createPuppyCheckout(stripe, "destination", "https://example.test")]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "buyer@example.test"), /unresolved Stripe checkout/);
  assert.deepEqual(calls, []);
  sessions[1].status = "expired";
  await createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "buyer@example.test");
  await assert.rejects(payments.createPuppyCheckout(stripe, "destination", "https://example.test"), /not currently available/);
});

test("legacy orphan invoice or pending item blocks checkout and invoice even without local customer", async () => {
  for (const options of [{ invoices: [{ status: "open", metadata: { puppyId: "destination", paymentType: "remaining_balance" } }] }, { pendingItems: [{ metadata: { puppyId: "destination", paymentType: "remaining_balance" } }] }]) {
    const { stripe, calls } = fakeStripe(options);
    await assert.rejects(createBalanceInvoice(stripe, "destination", 0, "buyer@example.test"), /invoice/);
    await assert.rejects(payments.createPuppyCheckout(stripe, "destination", "https://example.test"), /invoice/);
    assert.deepEqual(calls, []);
  }
});

test("transferred credit cannot be reset while paid or partially refunded; settled full refund permits reset", async () => {
  const { stripe } = fakeStripe();
  await payments.transferDeposit(stripe, request());
  const reset = { resetPayment: true, status: "available" };
  const revision = (await find("destination")).revision;
  await assert.rejects(data.updatePuppy("destination", reset, revision), /reconciled/);
  await assert.rejects(data.updatePuppy("destination", reset, revision, puppy => payments.verifyRefundedTransfer(stripe, puppy)), /still paid/);
  const partial = original(); partial.payment_intent.latest_charge.amount_refunded = 100;
  await assert.rejects(data.updatePuppy("destination", reset, revision, puppy => payments.verifyRefundedTransfer(fakeStripe({ session: partial }).stripe, puppy)), /still paid/);
  const full = original(); full.payment_intent.latest_charge.amount_refunded = 100000; full.payment_intent.latest_charge.refunded = true;
  const refunded = fakeStripe({ session: full }).stripe;
  refunded.refunds.list = list([{ status: "pending", amount: 100000 }]);
  await assert.rejects(data.updatePuppy("destination", reset, revision, puppy => payments.verifyRefundedTransfer(refunded, puppy)), /not settled/);
  assert.equal((await find("destination")).payment.depositSessionId, deposit.depositSessionId);
  refunded.refunds.list = list([{ status: "succeeded", amount: 100000 }]);
  await data.updatePuppy("destination", reset, revision, puppy => payments.verifyRefundedTransfer(refunded, puppy));
  assert.equal((await find("destination")).status, "available");
  assert.equal(await payments.applyPaidDeposit(original()), null);
  assert.equal((await find("destination")).depositTransfers.length, 1);
});

test("definite provider rejection clears only a fresh operation; unknown outcomes remain blocked", async () => {
  const invalid = new Stripe.errors.StripeInvalidRequestError({ message: "Invalid parameter", type: "invalid_request_error", statusCode: 400 });
  const { stripe } = fakeStripe();
  stripe.checkout.sessions.create = async () => { throw invalid; };
  await assert.rejects(payments.createPuppyCheckout(stripe, "destination", "https://example.test"), /Invalid parameter/);
  assert.deepEqual((await find("destination")).checkoutAttempts, []);
  await payments.transferDeposit(stripe, request({ destinationRevision: (await find("destination")).revision }));
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "invalid-email"), /valid buyer email/);
  assert.equal((await find("destination")).invoiceOperation, undefined);
  const originalUpdate = stripe.customers.update;
  stripe.customers.update = async () => { throw invalid; };
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "buyer@example.test"), /Invalid parameter/);
  assert.equal((await find("destination")).invoiceOperation, undefined);
  stripe.customers.update = async () => { throw new Error("customer unknown outcome"); };
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "buyer@example.test"), /unknown outcome/);
  assert.ok((await find("destination")).invoiceOperation);
  stripe.customers.update = async () => { throw invalid; };
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "buyer@example.test"), /Invalid parameter/);
  assert.ok((await find("destination")).invoiceOperation);
  stripe.customers.update = originalUpdate;
  await createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "buyer@example.test");
  assert.equal((await find("destination")).invoiceOperation, undefined);
});

test("an open invoice finalized before email is sent can resume delivery", async () => {
  const { stripe, calls } = fakeStripe({ finalizeBeforeSendFailure: true });
  await payments.transferDeposit(stripe, request());
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, ""), /finalized before email/);
  assert.ok((await find("destination")).invoiceOperation);
  assert.equal(calls.filter(entry => entry[0] === "delivered").length, 0);
  await createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "");
  assert.equal(calls.filter(entry => entry[0] === "delivered").length, 1);
  assert.equal((await find("destination")).invoiceOperation, undefined);
});

test("deposit and invoice notifications survive SMTP failure and replay without duplicate delivery", async () => {
  const session = { ...original(), id: "cs_notice", metadata: { paymentType: "deposit", puppyId: "other" } };
  await payments.applyPaidDeposit(session);
  let sent = 0;
  let send = async () => { throw new Error("SMTP unavailable"); };
  await assert.rejects(data.deliverPaymentNotification("deposit:cs_notice", send), /SMTP unavailable/);
  assert.equal(await payments.applyPaidDeposit(session), null);
  send = async () => { sent++; };
  await Promise.all([data.deliverPaymentNotification("deposit:cs_notice", send), data.deliverPaymentNotification("deposit:cs_notice", send)]);
  assert.equal(sent, 1);
  assert.equal(await data.deliverPaymentNotification("deposit:cs_notice", send), false);
  assert.equal((await find("other")).payment.depositSessionId, "cs_notice");
  const { stripe } = fakeStripe({ paidOnSend: true });
  await payments.transferDeposit(stripe, request());
  await createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "");
  const invoice = { id: "in_test", customer: deposit.stripeCustomerId, total: 250000, status: "paid", metadata: { puppyId: "destination", paymentType: "remaining_balance" } };
  assert.equal(await payments.applyPaidInvoice(invoice), null);
  await assert.rejects(data.deliverPaymentNotification("invoice:in_test", async () => { throw new Error("SMTP unavailable"); }), /SMTP unavailable/);
  assert.equal(await payments.applyPaidInvoice(invoice), null);
  assert.equal(await data.deliverPaymentNotification("invoice:in_test", send), true);
  assert.equal(await data.deliverPaymentNotification("invoice:in_test", send), false);
  assert.equal(sent, 2);
});

test("authorized transfer route uses authenticated admin, and signed webhook retry recovers mail without moving credit", async () => {
  const { stripe } = fakeStripe();
  globalThis.testStripe = stripe;
  globalThis.testAdminId = "local-admin";
  globalThis.testAdminEmail = "admin@example.test";
  process.env.CLERK_ADMIN_EMAILS = "admin@example.test";
  const response = await transferRoute(new Request("http://localhost/api/admin/puppies/source/transfer-deposit", { method: "POST", body: JSON.stringify(request()) }), { params: Promise.resolve({ id: "source" }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).transfer.adminId, "local-admin");
  // A real signature verifier parses the synthetic event; all other provider calls remain mocked.
  stripe.webhooks = new Stripe("sk_test_synthetic").webhooks;
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_synthetic";
  process.env.ADMIN_EMAIL = "admin@example.test";
  const depositEvent = { type: "checkout.session.completed", data: { object: { ...original(), id: "cs_signed", metadata: { paymentType: "deposit", puppyId: "other" } } } };
  const payload = JSON.stringify(depositEvent);
  const req = () => new Request("http://localhost/api/stripe/webhook", { method: "POST", body: payload });
  globalThis.testHeaders = { "stripe-signature": "invalid" };
  assert.equal((await webhookRoute(req())).status, 400);
  globalThis.testHeaders = { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET }) };
  let delivered = 0;
  globalThis.testMailer = async () => { throw new Error("SMTP temporary failure"); };
  await assert.rejects(webhookRoute(req()), /SMTP temporary failure/);
  assert.equal((await find("other")).payment.depositSessionId, "cs_signed");
  globalThis.testMailer = async () => { delivered++; return { skipped: false }; };
  assert.equal((await webhookRoute(req())).status, 200);
  assert.equal((await webhookRoute(req())).status, 200);
  assert.equal(delivered, 1);
  const waitlistFailure = JSON.stringify({ type: "checkout.session.async_payment_failed", data: { object: { ...original(), metadata: { paymentType: "waitlist_deposit" } } } });
  globalThis.testHeaders = { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload: waitlistFailure, secret: process.env.STRIPE_WEBHOOK_SECRET }) };
  assert.equal((await webhookRoute(new Request("http://localhost/api/stripe/webhook", { method: "POST", body: waitlistFailure }))).status, 200);
  assert.equal(delivered, 1);
  assert.equal((await find("destination")).payment.depositSessionId, deposit.depositSessionId);
});

test("pending review data uses a private development queue and the public GET requires admin", async () => {
  const originalEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "development";
    assert.equal(path.basename(pendingReviewsPath()), "pendingReviews.local.json");
    assert.deepEqual(await readPendingReviews(), []);
    await writeJsonPending([{ adoptionId: "a", name: "Synthetic", review: "private" }]);
    globalThis.testAdminId = undefined;
    assert.equal((await pendingReviewRoute()).status, 401);
    globalThis.testAdminId = "non-admin"; globalThis.testAdminEmail = "other@example.test";
    assert.equal((await pendingReviewRoute()).status, 403);
    globalThis.testAdminId = "local-admin"; globalThis.testAdminEmail = "admin@example.test";
    assert.equal((await pendingReviewRoute()).status, 200);
    process.env.NODE_ENV = "production";
    assert.equal(path.basename(pendingReviewsPath()), "pendingReviews.json");
  } finally {
    if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv;
  }
});
async function writeJsonPending(records) { await fs.writeFile(pendingReviewsPath(), JSON.stringify(records)); }

test("a definitive draft rejection allows correction, whereas an idempotency conflict retains the operation", async () => {
  const { stripe } = fakeStripe();
  await payments.transferDeposit(stripe, request());
  const draft = stripe.invoices.create;
  const invalid = new Stripe.errors.StripeInvalidRequestError({ message: "Draft rejected", type: "invalid_request_error", statusCode: 400 });
  stripe.invoices.create = async () => { throw invalid; };
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, ""), /Draft rejected/);
  assert.equal((await find("destination")).invoiceOperation, undefined);
  const conflict = new Stripe.errors.StripeInvalidRequestError({ message: "key in use", type: "invalid_request_error", statusCode: 409, code: "idempotency_key_in_use" });
  stripe.invoices.create = async () => { throw conflict; };
  await assert.rejects(createBalanceInvoice(stripe, "destination", (await find("destination")).revision, ""), /key in use/);
  assert.ok((await find("destination")).invoiceOperation);
  stripe.invoices.create = draft;
  await createBalanceInvoice(stripe, "destination", (await find("destination")).revision, "");
  assert.equal((await find("destination")).invoiceOperation, undefined);
});

test("failed delayed checkout can be released, while processing payment remains blocked", async () => {
  const terminal = { ...original(), id: "cs_failed", status: "complete", payment_status: "unpaid", payment_intent: "pi_failed", metadata: { paymentType: "deposit", puppyId: "destination", checkoutAttemptId: "attempt_failed" } };
  const rows = fixture(); rows[1].checkoutAttempts = [{ id: "attempt_failed", sessionId: terminal.id, createdAt: "2026-01-01" }]; await write(rows);
  const { stripe } = fakeStripe({ sessions: [original(), terminal] });
  await assert.rejects(payments.transferDeposit(stripe, request()), /unresolved Stripe checkout/);
  stripe.paymentIntents.retrieve = async () => ({ status: "requires_payment_method" });
  await payments.finishCheckoutAttempt(terminal);
  await payments.transferDeposit(stripe, request({ destinationRevision: (await find("destination")).revision }));
  assert.equal((await find("destination")).payment.depositSessionId, deposit.depositSessionId);
});

test("Loom appears when deployment preserves older adoption data and approved reviews retain the new entry", async () => {
  const savedEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const adoptionsFile = path.join(temp, "src/data/adoptions.json");
    const previous = [{ id: "7", details: "Previous adoption", photo: "/images/adoption7.jpeg", reviews: [{ adoptionId: "7", name: "Synthetic", review: "Existing approved review" }] }];
    await fs.writeFile(adoptionsFile, JSON.stringify(previous));
    const { GET } = await import("../src/app/api/adoptions/route.ts");
    const { POST: acceptReview } = await import("../src/app/api/adoptions/review/accept/route.ts");
    const first = await (await GET()).json();
    assert.deepEqual(first[0], previous[0]);
    assert.deepEqual(first[1], { id: "8", details: "Loom with her new family!", photo: "/images/adoption8.jpeg", reviews: [] });
    assert.deepEqual(JSON.parse(await fs.readFile(adoptionsFile, "utf8")), previous);
    const review = { adoptionId: "8", name: "Synthetic reviewer", review: "Wonderful adoption", rating: 5 };
    await fs.writeFile(path.join(temp, "src/data/pendingReviews.json"), JSON.stringify([review]));
    process.env.CLERK_ADMIN_EMAILS = "admin@example.test";
    globalThis.testAdminId = "local-admin";
    globalThis.testAdminEmail = "admin@example.test";
    const response = await acceptReview(new Request("http://localhost/api/adoptions/review/accept", { method: "POST", body: JSON.stringify({ index: 0 }) }));
    assert.equal(response.status, 200);
    const after = await (await GET()).json();
    assert.equal(after.length, 2);
    assert.deepEqual(after[0], previous[0]);
    assert.deepEqual(after[1].reviews, [review]);
    assert.deepEqual(JSON.parse(await fs.readFile(adoptionsFile, "utf8")), after);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(temp, "src/data/pendingReviews.json"), "utf8")), []);
  } finally {
    if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
  }
});
