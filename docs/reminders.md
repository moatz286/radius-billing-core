# Customer reminders (SMS / WhatsApp)

The job-worker texts customers about their subscription, once per period, through a gateway the provider chooses.
Everything below needs the `messaging.manage` permission (administrators without a staff role have it).
Super admins pass `tenantId`, as elsewhere.

## What is sent

| Trigger | Who | When |
| --- | --- | --- |
| `expirySoon` | Active subscribers whose period ends within `daysBefore` days (default 3), **not** on automatic renewal | Once per period |
| `expired` | Subscribers whose period ended in the last 2 days | Once per period |
| `debtSuspended` | Subscribers suspended for debt in the last 2 days | Once per debt |

Customers with no phone number are left out. A number that is not valid is logged as `SKIPPED`. A renewal starts a new period, so it earns
a new reminder. Switching reminders on does not text customers whose period ended long ago.

## Settings

`GET /settings/reminders` and `PATCH /settings/reminders` (send only what changes):

```json
{
  "enabled": true,
  "provider": "webhook",
  "countryCode": "249",
  "webhook": { "url": "https://sms.example.com/send", "secret": "token" },
  "twilio": { "accountSid": "AC…", "from": "+1555…", "channel": "sms", "authToken": "…" },
  "triggers": { "expirySoon": { "enabled": true, "daysBefore": 3 }, "expired": { "enabled": true }, "debtSuspended": { "enabled": true } },
  "templates": { "expired": "Hi {name}, your plan {plan} ended on {expiry}" }
}
```

- `enabled` is the master switch; `provider` is `webhook` or `twilio` (or `null`). Switching on needs a complete gateway (400 otherwise); `ready` in the response says whether it is.
- Secrets (`webhook.secret`, `twilio.authToken`) are write-only: stored encrypted, the response shows `secretSet` only. Send `null` to remove one.
- `countryCode` is added to numbers written locally (`0912345678` becomes `+249912345678`).
- `templates`: a text replaces the default, `null` goes back to it. Placeholders: `{name} {username} {plan} {expiry} {days} {balance}`
  (`{balance}` is the amount owed; `{expiry}` is a Khartoum day). The response lists `defaultTemplates` and `placeholders`.

### Gateways

- **webhook**: any HTTP gateway. The server POSTs `{ "to": "+249…", "text": "…", "reference": "<log id>", "kind": "EXPIRY_SOON" }`
  with `Authorization: Bearer <secret>` when a secret is set. Any 2xx counts as sent; a JSON `id` in the reply is kept. The address must be `https://` and public.
- **twilio**: Twilio's Messages API; `channel` is `sms` or `whatsapp`.

## Try it, then read the log

- `POST /settings/reminders/test` `{ "phone": "0912345678", "text": "…" }` sends one message now and returns the log row (`status` `SENT` or `FAILED` with the reason).
- `GET /messages?status=&kind=&subscriberId=&limit=&cursor=` is the send log, newest first, `{ items, nextCursor }`. `status` is `PENDING`,
  `SENDING`, `SENT`, `FAILED` or `SKIPPED`; `kind` is `EXPIRY_SOON`, `EXPIRED`, `DEBT_SUSPENDED` or `TEST`.
- A failed send is tried again 5 and 30 minutes later, then stays `FAILED` with `error`. `POST /messages/:id/retry` gives it three more tries.
- If reminders are switched off while a message waits, it is marked `SKIPPED` instead of going out.

## Operating it

The job-worker runs it every minute (queue, then send up to 100 messages, stopping after 30 seconds). It needs `SECRET_ENCRYPTION_KEY`
(the same value as the API) to read the stored gateway secret.

## Sending a card to a customer

`POST /vouchers/send` `{ "codes": ["ABCD-1234", "…"], "phone": "0912345678" }` (up to 20 cards, one message). Administrators and resellers may use it;
a reseller can only send their own cards. It uses the gateway set up above and works **even with the reminders master switch off**
(a person asked for it); the gateway itself must be ready (400 otherwise). Unknown or other people's cards answer 404; deleted, disabled, expired
or used-up cards answer 400.

- The message goes out immediately. The reply is the log row (`kind: "CARD"`): `SENT`, or `PENDING` with `error` when the gateway failed, in which
  case the worker tries again after 5 and 30 minutes.
- The text is `cardTemplate` (`PATCH /settings/reminders`, `null` = default; placeholders `{plan} {code} {provider}`; defaults and placeholders are in `GET /settings/reminders`
  as `defaultCardTemplate` and `cardPlaceholders`). Several cards are joined by a blank line.
- A card's code is a login, so `GET /messages` shows it hidden but for the last three characters. The audit log records `voucher.send`.
- 30 requests a minute per user.
