# Support tickets and FAQ

Customers open tickets from the customer app and the provider's staff answer them. Needs the customer app switched on (`/settings/customer-app`).
Staff routes need the `support.manage` permission (administrators without a staff role have it); a super admin passes `tenantId`.

## Customer app (customer token, like the other `/app` routes)

| Route | |
| --- | --- |
| `POST /app/tickets` `{ subject (≤120), body (≤2000) }` | opens a ticket (201). At most **5** not-closed tickets at once: 409 `TOO_MANY_OPEN_TICKETS`. 10 a minute. |
| `GET /app/tickets?limit=&cursor=` | their tickets, latest activity first: `{ items: [{ id, subject, status, createdAt, lastMessageAt, closedAt }], nextCursor }` |
| `GET /app/tickets/:id` | the ticket with `messages: [{ id, author: SUBSCRIBER or STAFF, body, createdAt }]` |
| `POST /app/tickets/:id/reply` `{ body }` | adds a message and sets the ticket back to `OPEN`. A closed ticket is 409 `TICKET_CLOSED`. |
| `POST /app/tickets/:id/close` | the customer closes it |
| `GET /app/faq` | the provider's active questions, in order: `[{ id, question, answer, sortOrder, isActive }]` |

Another customer's ticket is 404.

## Staff

| Route | |
| --- | --- |
| `GET /support/tickets?status=&subscriberId=&limit=&cursor=` | `{ items, nextCursor, openCount }`; each item has `subscriber: { id, username, fullName, phone }`. `openCount` is every ticket waiting for an answer. |
| `GET /support/tickets/:id` | ticket, subscriber and messages |
| `POST /support/tickets/:id/reply` `{ body }` | answers; status becomes `ANSWERED`. Closed: 409 `TICKET_CLOSED`. |
| `POST /support/tickets/:id/close`, `.../reopen` | |
| `GET /faq`, `POST /faq`, `PATCH /faq/:id`, `DELETE /faq/:id` | `{ question (≤300), answer (≤3000), sortOrder, isActive }` |

Status: `OPEN` (waiting for staff), `ANSWERED` (waiting for the customer), `CLOSED`. Replies, closing, reopening and FAQ changes are in the activity log (`ticket.*`, `faq.*`).

## Telegram alerts for the provider's staff

A provider can have a Telegram bot tell a chat when a customer opens a ticket or a payment receipt is waiting for review.

- `GET /settings/telegram` (`messaging.manage`): `{ enabled, ready, tokenSet, chatId, events: { ticket, receipt } }`. The token is never returned.
- `PATCH /settings/telegram` (platform owner, send only what changes): `{ enabled?, botToken?, chatId?, events? }`. `botToken` is the token from @BotFather
  (`null` removes it); `chatId` is the chat number (groups are negative) or `@channelname`. Switching on needs both (400 otherwise). The token is stored encrypted
  and needs `SECRET_ENCRYPTION_KEY`.
- `POST /settings/telegram/test` `{ tenantId? }` (platform owner): sends one message now; the reply is `{ ok, error }` with Telegram's reason when it fails.

Alerts are best effort: a failing Telegram never fails the ticket or the payment, and nothing is retried. Messages go only to `api.telegram.org`.
