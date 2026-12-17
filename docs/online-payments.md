# Online payments (webhooks)

Customers can pay by uploading a Bankak receipt (see `manual-payment-activation.md`). An online
provider can confirm a payment instead: it calls us, and the same payment reference is settled, with
no receipt. **No provider is chosen yet.** What exists is the provider-neutral layer and one
reference adapter, `generic-hmac`, that any signing aggregator can be mapped onto.

## How a tenant turns it on

1. `PUT /payments/provider` `{ "provider": "generic-hmac" }` (tenant admin). The response carries the
   shared `secret` **once**; it is stored encrypted and can only be replaced (calling again rotates it,
   and the old secret stops working at once).
2. Give the provider the callback URL `POST {API}/webhooks/payments/generic-hmac/{tenant-slug}` and the secret.
3. `GET /payments/provider` shows what is on; `DELETE /payments/provider` turns it off (the URL then 404s).

## The callback contract (generic-hmac)

`POST` JSON with header `x-signature: sha256=<hex>`: HMAC-SHA256 of the **raw body**, keyed with the secret.

```json
{ "eventId": "evt_1", "type": "payment.succeeded", "reference": "<payment reference id>",
  "providerRef": "<their payment id>", "amount": "1500.00", "currency": "SDG",
  "createdAt": "2026-11-27T10:00:00Z" }
```

`type` is `payment.succeeded` or `payment.failed`; anything else is acknowledged and ignored.
`createdAt` must be within five minutes of our clock: a captured callback cannot be replayed later.

## What happens

| Case | Answer | Effect |
| --- | --- | --- |
| Unknown provider, tenant, or provider not switched on | 404 | nothing stored |
| Bad or missing signature, old timestamp | 401 | nothing stored |
| Signed but not a payment event | 400 | nothing stored |
| Paid, amount equals the reference, reference open | 201 `PROCESSED` | reference PAID, voucher delivered / wallet credited, ledger row gets `provider`/`providerRef`, audit entry |
| Same event again (retry) | 201 `duplicate: true` | nothing |
| A new event for an already paid reference | 201 `PROCESSED`, `already_settled` | nothing |
| Wrong amount, wrong currency, unknown reference (or another tenant's), cancelled or expired | 201 `REJECTED` + reason | callback kept for a person; **nothing settled** |
| `payment.failed` | 201 `PROCESSED` | nothing; the customer can try again |
| Our own error part-way | 5xx | the provider retries; the retry is processed again |

A `REJECTED` callback is a payment someone should look at: `GET /payments/callbacks?status=REJECTED`
lists them with the raw body. A receipt waiting for review on a reference that gets paid online is closed
(`Paid through generic-hmac`), so nobody approves it later.

A tenant's secret can only settle that tenant's own references.

## Adding a real provider

Write a `PaymentProviderAdapter` (`libs/payments/src/providers/`): `verify` (their signature scheme,
constant-time) and `parse` (their body to a `ProviderEvent`), and register it in `defaultProviders()`.
Starting a hosted checkout (sending the customer to the provider) is provider-specific and is added with
the first real adapter; it needs only the reference id and the amount.
