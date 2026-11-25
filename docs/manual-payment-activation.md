# Manual payment activation (receipt upload)

**Decision:** an admin activates users who paid, by hand. When paying, the customer
uploads a screenshot of the Bankak receipt. No bank-statement import or auto-matching
in the first release; this supersedes the statement-matching flow in the blueprint
(section 4.5), which stays a later option.

## Flow
1. Customer picks a plan -> API creates a `PENDING` Transaction + payment reference
   (exact amount in SDG, expiry) and shows the tenant's BOK account / Bankak QR.
2. Customer pays in Bankak, then uploads the receipt image and types the **Trx. ID**.
3. Transaction becomes `AWAITING_REVIEW`; the admin sees the receipt in a review queue.
4. Admin approves -> same DB transaction: voucher/plan activated, radcheck/radusergroup
   written, Transaction `SUCCEEDED`, audit log entry. Or rejects with a reason.
5. Customer is notified (portal status page polls `GET /portal/payments/:id`).

## What the Bankak receipt shows (what the reviewer checks)
Two screens exist (Transaction Details, and the green "Funds Transfer" confirmation).
Both carry: **Trx. ID**, Date & Time, From account, To account, To Account Title,
Amount, Comment (usually N/A). Transaction Details also shows Trx. type and **Status**.

Reviewer checklist:
- Status is `Success` (Transaction Details screen).
- **To account / title** is the tenant's account.
- **Amount** equals the reference amount exactly (`95000.00` and `95,000.00` are both valid).
- **Date & Time** is after the reference was created and before it expired.
- **Trx. ID** has never been used on another payment.
- Receipt Trx. ID matches the one the customer typed.

Receipts are screenshots and can be edited, so they are evidence for the admin, not
proof. Until statement import exists, confirm against the real Bankak/BOK account
history before approving.

## Data to store
`PaymentReceipt`: transactionId, storageKey, mimeType, sizeBytes, sha256,
claimedTrxId (**unique**), uploadedAt, reviewedBy, reviewedAt, decision, reason.
Unique `claimedTrxId` and the `sha256` stop the same receipt being reused.

## Upload rules
- Accept JPEG, PNG, WebP; max ~5 MB; validate by content, not extension; strip EXIF.
- Public portal endpoint, so throttle it strictly (per IP and per reference).
- **Cloud Run has no durable disk.** Store files in a private Cloud Storage bucket
  (key in the DB), serve to admins via short-lived signed URLs only.
- Never put real receipts or account numbers in the repo or in test fixtures.

## Open questions
- Should the customer also see a "wrong transfer / refund" path?
- Reseller top-ups: same receipt flow, or admin-credited only?
