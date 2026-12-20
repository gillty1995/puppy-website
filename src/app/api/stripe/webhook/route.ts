import { headers } from "next/headers";
import { NextResponse } from "next/server";
import Stripe from "stripe";
import { applyPaidDeposit, applyPaidInvoice, finishCheckoutAttempt } from "@/lib/puppyPayments";
import { getStripe } from "@/lib/stripe";
import { deliverPaymentNotification, type PaymentNotification } from "@/data/puppies";
import {
  findWaitlistByPaymentIntentId,
  markWaitlistPaid,
  markWaitlistRefunded,
  isWaitlistRefundEligible,
} from "@/data/waitlist";
import { sendEmail } from "@/lib/mailer";

function getAdminEmail() {
  return process.env.ADMIN_EMAIL;
}

async function notifyAdmin(subject: string, lines: string[], replyTo?: string) {
  const adminEmail = getAdminEmail();
  if (!adminEmail) return;

  return await sendEmail({
    to: adminEmail,
    subject,
    text: lines.join("\n"),
    replyTo,
  });
}

export async function POST(request: Request) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return NextResponse.json(
      { error: "STRIPE_WEBHOOK_SECRET is not configured." },
      { status: 500 }
    );
  }

  const signature = (await headers()).get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing webhook signature." }, { status: 400 });
  }

  const rawBody = await request.text();

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid webhook signature." },
      { status: 400 }
    );
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as Stripe.Checkout.Session;
    const paymentType = session.metadata?.paymentType;
    if (paymentType === "waitlist_deposit" && event.type === "checkout.session.completed") {
      const waitlistId = session.metadata?.waitlistId;
      const paidAt = new Date().toISOString();
      const entry = await markWaitlistPaid({
        id: waitlistId,
        checkoutSessionId: session.id,
        paymentIntentId:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : undefined,
        stripeCustomerId:
          typeof session.customer === "string" ? session.customer : undefined,
        paidAt,
      });

      if (entry) {
        const refundEligibleAt = entry.refundEligibleAt
          ? new Date(entry.refundEligibleAt).toLocaleDateString()
          : "18 months from the deposit date";
        await notifyAdmin(
          `New waitlist deposit from ${entry.name}`,
          [
            `A new waitlist deposit has been paid.`,
            ``,
            `Name: ${entry.name}`,
            `Email: ${entry.email}`,
            `Phone: ${entry.phone || "n/a"}`,
            `Deposit: $${entry.depositAmount.toLocaleString()}`,
            `Paid at: ${paidAt}`,
            `Refund eligible after: ${refundEligibleAt}`,
            `Waitlist ID: ${entry.id}`,
          ],
          entry.email
        );
      }
    }

    if (paymentType === "deposit" && session.payment_status === "paid") {
      const result = await applyPaidDeposit(session);
      const notify = async (notification: Pick<PaymentNotification, "kind" | "puppyName">) => {
        const conflict = notification.kind === "deposit_conflict";
        const sent = await notifyAdmin(
          conflict ? "Puppy deposit requires reconciliation" : `Puppy deposit received for ${notification.puppyName}`,
          [
            conflict ? "A paid deposit could not be assigned without overwriting a reservation. Review it in Stripe." : "A puppy deposit payment has completed.",
            `Puppy ID: ${session.metadata?.puppyId}`,
            `Email: ${session.customer_details?.email || "n/a"}`,
            `Name: ${session.customer_details?.name || "n/a"}`,
            `Deposit: $${((session.amount_total ?? 0) / 100).toLocaleString()}`,
            `Session ID: ${session.id}`,
          ], session.customer_details?.email || undefined
        );
        if (!sent || sent.skipped) throw new Error("Payment notification email is not configured.");
      };
      if (result?.conflict && !result.puppy) await notify({ kind: "deposit_conflict", puppyName: "Unknown puppy" });
      else await deliverPaymentNotification(`deposit:${session.id}`, notify);
    }
  }

  if (event.type === "invoice.paid") {
    const invoice = event.data.object as Stripe.Invoice;
    const result = await applyPaidInvoice(invoice);
    if (invoice.metadata?.paymentType === "remaining_balance" && invoice.status === "paid") {
      const notify = async (notification: Pick<PaymentNotification, "kind" | "puppyName">) => {
        const conflict = notification.kind === "invoice_conflict";
        const sent = await notifyAdmin(
          conflict ? "Puppy invoice requires reconciliation" : `Puppy balance invoice paid for ${notification.puppyName}`,
          [
            conflict ? "An invoice was paid but does not match the locally recorded invoice. Review it in Stripe." : "The remaining balance invoice has been paid.",
            `Invoice ID: ${invoice.id}`,
            `Puppy ID: ${invoice.metadata?.puppyId}`,
            `Amount paid: $${(invoice.amount_paid / 100).toLocaleString()}`,
          ], invoice.customer_email || undefined
        );
        if (!sent || sent.skipped) throw new Error("Payment notification email is not configured.");
      };
      if (result?.conflict && !result.puppy) await notify({ kind: "invoice_conflict", puppyName: "Unknown puppy" });
      else await deliverPaymentNotification(`${result?.conflict ? "invoice-conflict" : "invoice"}:${invoice.id}`, notify);
    }
  }

  if (event.type === "invoice.payment_failed") {
    const invoice = event.data.object as Stripe.Invoice;
    await notifyAdmin(
      "Stripe invoice payment failed",
      [
        `An invoice payment failed.`,
        ``,
        `Invoice ID: ${invoice.id}`,
        `Customer email: ${invoice.customer_email || "n/a"}`,
        `Amount due: $${typeof invoice.amount_due === "number" ? (invoice.amount_due / 100).toLocaleString() : "n/a"}`,
        `Amount paid: $${typeof invoice.amount_paid === "number" ? (invoice.amount_paid / 100).toLocaleString() : "n/a"}`,
      ],
      invoice.customer_email || undefined
    );
  }

  if (event.type === "charge.refunded") {
    const charge = event.data.object as Stripe.Charge;
    const paymentIntentId =
      typeof charge.payment_intent === "string" ? charge.payment_intent : undefined;
    const waitlist = paymentIntentId
      ? await findWaitlistByPaymentIntentId(paymentIntentId)
      : undefined;

    if (waitlist && isWaitlistRefundEligible(waitlist)) {
      await markWaitlistRefunded({
        id: waitlist.id,
        paymentIntentId,
        chargeId: charge.id,
        refundedAmount:
          typeof charge.amount_refunded === "number"
            ? charge.amount_refunded / 100
            : undefined,
      });

      await notifyAdmin(
        `Waitlist refund issued for ${waitlist.name}`,
        [
          `A waitlist refund was processed.`,
          ``,
          `Name: ${waitlist.name}`,
          `Email: ${waitlist.email}`,
          `Charge ID: ${charge.id}`,
          `Payment Intent: ${paymentIntentId || "n/a"}`,
          `Refunded amount: $${typeof charge.amount_refunded === "number" ? (charge.amount_refunded / 100).toLocaleString() : "n/a"}`,
          `Waitlist ID: ${waitlist.id}`,
        ],
        waitlist.email
      );
    }
  }

  if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    const session = event.data.object as Stripe.Checkout.Session;
    // Delayed-payment recovery is specific to puppy reservations.
    if (event.type === "checkout.session.async_payment_failed" && session.metadata?.paymentType !== "deposit") {
      return NextResponse.json({ received: true });
    }
    await finishCheckoutAttempt(session);
    const paymentType = session.metadata?.paymentType || "checkout";
    await notifyAdmin(
      `Stripe checkout ${event.type === "checkout.session.expired" ? "expired" : "failed"} (${paymentType})`,
      [
        `A checkout session ended without completing payment.`,
        ``,
        `Session ID: ${session.id}`,
        `Customer email: ${session.customer_details?.email || session.customer_email || "n/a"}`,
        `Payment type: ${paymentType}`,
      ],
      session.customer_details?.email || session.customer_email || undefined
    );
  }

  return NextResponse.json({ received: true });
}
