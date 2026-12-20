# Textile Poms

A responsive Pomeranian adoption website built with Next.js, TypeScript, and Tailwind CSS.  
Includes secure admin functionality and a contact form powered by Nodemailer.

---

## 🌐 Live Website

- **Link:** (https://textilepoms.com/)

---

## 🚀 Tech Stack

- **Framework:** Next.js
- **Language:** TypeScript
- **Styling:** Tailwind CSS
- **Animations:** Framer Motion
- **Icons:** React Icons
- **Email:** Nodemailer (Gmail SMTP with App Password)
- **State & Auth:** React Context (admin login)
- **Server:** Node.js
- **Deployment:** AWS EC2 · PM2 · Nginx

---

## ✨ Features

- **Responsive Design**  
  Fluid layouts for desktop, tablet, and mobile.
- **Puppy Listings & Details**  
  High-quality images, price, age, color, and description.
- **Admin Dashboard**
  - Secure login (username & password)
  - Create, edit, delete blog posts
  - Toggle comments on/off
- **Contact Form**
  - Collects email + message
  - Sends inquiries via Nodemailer
  - “Thank you” confirmation after submit
- **Blog & Comments**  
  Visitors can post comments.

---

## 💼 About Me

Gill Hermelin • Full-Stack Developer & Music Teacher
Portfolio & résumé: https://gillhermelin.hec.to

---

## Production content sync

Run `npm run sync-all` to take a fresh local backup of all protected live JSON
files, sync blog posts (including drafts and archived posts), merge approved
adoption reviews, refresh a private local pending review queue (`pendingReviews.local.json`), and pull legacy uploads. The synced pending queue is used by `npm run dev`; production continues using its protected live file.
S3/CDN-hosted images continue to use their stored URLs. Individual content syncs
(`npm run sync-posts` and `npm run sync-reviews`) also require a fresh backup.
The live snapshot is authoritative for posts and the pending queue; approved
reviews are merged by adoption ID, with live adoption fields taking precedence.
Previous local content is saved under `backups/live-data/before-sync-*` before
replacement. Keep these backups private. Deployment excludes live JSON files
from rsync so production content remains protected.

## Puppy deposit transfers

From the Puppy CRM, choose **Transfer Deposit** on a reserved puppy with a
verified Stripe deposit and no final invoice. Select a destination, review the
saved price and applied credit, then confirm. The original Stripe payment and
customer reference are retained. The source becomes available and the destination
becomes reserved. Send the remaining balance invoice from the destination record.

Only one payable checkout at a time is allowed per puppy; new checkout links expire after one hour. A conflicting or uncertain payment blocks the transfer. Review its Checkout
Session, invoice or pending invoice item in Stripe. An interrupted invoice can
be resumed from the CRM during the 23-hour retry window; the same operation IDs
are reused. For older ambiguous operations or a checkout attempt without a
matching Stripe session, reconcile with the Stripe Dashboard and preserve the
protected data backup before any manual data repair. Contact the developer if
reconciliation requires a data correction. Never clear an uncertain payment
reference simply to make a transfer eligible. Resetting a transferred deposit before invoicing is permitted only after its full refund has succeeded in Stripe. The transfer itself never requests a refund.

Run `npm run test:puppy-payments` with Node 22.18+ (native TypeScript support and
module hooks) or the current Node 25 development runtime to validate the payment
logic with synthetic Stripe objects and temporary data files.

Before production rollout, exercise the complete transfer and invoice flow in an
isolated Stripe test environment. Verify one Next.js application process is
serving the CRM and payment routes. The JSON mutation queue is process-wide. Pause payment traffic, drain in-flight requests, and stop the single `textilepoms` PM2 application. Use `DEPLOY_PAYMENT_CUTOVER_CONFIRMED=true npm run deploy` only after this maintenance step. The deploy flow verifies the stopped instance, takes a fresh backup, rechecks the maintenance gate before file transfer, and verifies the restarted instance and its HTTP health. Local `.env*` files and runtime JSON sidecars are excluded from deployment; configure production credentials independently. Verify the Stripe webhook subscriptions, including
`checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed` for delayed payment methods, and reconcile all payment events received during maintenance before
resuming production traffic. The protected `puppies.json` remains an array and
the additional fields are optional for existing records. Do not roll back to
older payment handlers after transfers have occurred without reconciling the
recorded session history and any in-flight payments.
