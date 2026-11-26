# Reading payment screenshots

The API reads Bankak screenshots with Tesseract (English and Arabic), so a person does not have to
copy every number by hand. It **reads and checks; it never decides alone**: an unreadable or doubtful
receipt goes to a person exactly as before, and a receipt is only settled automatically when the tenant
has switched `autoSettleExactMatches` on **and** every check passes (see `libs/payments`).

## What it reads

| Screen | Read | Used for |
|---|---|---|
| Receipt: Transaction Details, Funds Transfer (English), the Arabic receipt | Trx. ID, date and time (Khartoum), amount, from and to account, status | `PaymentReceipt.parsed`, then the checks shown to the reviewer |
| Statement ("View Statement", English or Arabic) | each line: date, signed amount, Trx. ID, whether it is a fee | `POST /payments/statements/preview` |

A statement screenshot is only a **proposal**: `POST /payments/statements/preview` returns the lines and
anything it could not read, stores nothing, and the admin submits the corrected lines to
`POST /payments/statement-lines`. Only confirmed lines can settle a payment.

## How it reads (and why)

- **Receipts** are read twice (a "sparse" and a "block" pass) at the image's own size and merged. The sparse
  pass keeps an Arabic screen's account numbers in the right order; the block pass finds the status. If the two
  passes **disagree** about the Trx. ID, the amount or the time, none of them is trusted: the field is left
  unread and the receipt goes to a person.
- **Statements** are enlarged three times first. At the original size small coloured digits are misread
  (`+ 50,000` came back as `+ 0`); enlarging a receipt, on the other hand, made fields disappear. Each screen
  type gets the preprocessing that suits it. A line whose amount reads as zero is flagged, never kept.
- If reading fails for any reason (Tesseract missing, a timeout, an unreadable image) the upload still succeeds and
  the receipt is reviewed by a person.

## Running it

The api image needs Tesseract: build with `--build-arg WITH_OCR=true` (the deploy workflow does) and set
`OCR_ENGINE=tesseract`. Reading a receipt takes a few seconds of CPU inside the upload request.

## Improving it

Tested against real Bankak screenshots: three receipt screens and two statements, all read correctly except a
statement row cut off by the screenshot edge, which is flagged. Phone, app version and language change how the
screen looks. If a reading is wrong, keep the screenshot **outside the repository** (it holds real account
numbers) and add a synthetic fixture to `libs/payments/src/__fixtures__` that reproduces the misread text.
