# Reading payment screenshots

The API reads Bankak screenshots so a person does not have to copy every number by hand. It **reads and
checks; it never decides alone**: an unreadable or doubtful receipt goes to a person exactly as before, and a
receipt is only settled automatically when the tenant has switched `autoSettleExactMatches` on **and** every
check passes (see `libs/payments`).

## What it reads

| Screen | Read | Used for |
|---|---|---|
| Receipt: Transaction Details, Funds Transfer (English), the Arabic receipt | Trx. ID, date and time (Khartoum), amount, from and to account, status | `PaymentReceipt.parsed`, then the checks shown to the reviewer |
| Statement ("View Statement", English or Arabic) | each line: date, signed amount, Trx. ID, whether it is a fee | `POST /payments/statements/preview` |

A statement screenshot is only a **proposal**: `POST /payments/statements/preview` returns the lines and
anything it could not read, stores nothing, and the admin submits the corrected lines to
`POST /payments/statement-lines`. Only confirmed lines can settle a payment.

## Engines (`OCR_ENGINE`)

| | |
|---|---|
| `vision` (deployed) | Google Cloud Vision `documentTextDetection` with Arabic and English hints, the same call the Sudarad project uses for IDs. One request per receipt or statement. The runtime service account needs the Vision API enabled and `roles/serviceusage.serviceUsageConsumer` (Terraform does both). Billed per image by Google. |
| `tesseract` | Self-hosted. Needs the `tesseract` program: build the image with `--build-arg WITH_OCR=true`. Less accurate (see below). |
| `none` (default) | No reading: every receipt is read by a person. |

Tested on real Bankak screens (three receipts, two statements): **Cloud Vision read all five correctly** with a
single pass, including the Arabic fee rows and both accounts on every receipt. Tesseract needed two passes merged
and a 3x enlargement for statements to get there, and still mislabelled fees. A statement row cut off by the
screenshot edge is flagged by either engine, never guessed.

## How it works

- Vision returns words with boxes. They are grouped into lines by height and written **left to right as the screen
  shows them**, which keeps an account number's groups in the displayed order on an Arabic (right-to-left) screen.
  Vision splits `25-Nov-2026` into pieces and may group an account oddly (`1113 022339320001`), so dates, times and
  16-digit accounts are put back into their usual shape before the parsers read them.
- With Tesseract a receipt is read twice (a "sparse" and a "block" pass) and merged. If two readings **disagree**
  about the Trx. ID, amount or time, neither is trusted: the field is left unread and a person decides.
- A statement line whose amount reads as zero is flagged, never kept.
- If reading fails for any reason (no permission, a timeout, an unreadable image) the upload still succeeds and the
  receipt is reviewed by a person. The failure is logged.

## Improving it

Phone, app version and language change how the screen looks. If a reading is wrong, keep the screenshot **outside the
repository** (it holds real account numbers) and add a synthetic case to `libs/payments/src/vision.spec.ts` (a few
invented words with boxes) that reproduces the misread.
