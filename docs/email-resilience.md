# Email Resilience — Retry Queue & Manual Resend

## Overview

All Resend API calls retry automatically up to 3 times before failing. If all retries are exhausted, the email is pushed to a Redis queue and retried by a Vercel cron job every 10 minutes. A manual resend endpoint is also available for support use.

---

## Retry Behaviour

### Client-side (buyer confirmation email)
`sendConfirmationEmail()` in `index.html` retries the `/api/sendEmail` fetch up to 3 times with a 3s/6s backoff before giving up silently (non-fatal — the success overlay is already shown).

### Server-side (all Resend calls)
Sends are retried up to 3 times with a 2s/4s backoff. A failed send from `api/sendEmail.js`, and a failed buyer confirmation after a mint in `api/oasis.js`, goes to the Redis queue (`lib/mailQueue.js`, see below); for the confirmation the owner is also told. Owner notifications are non-fatal and are not queued.

### Admin mark-minted (order whose mint outcome was unknown)
When an admin marks such an order minted in `admin.html`, `api/config.js` sends the buyer the same confirmation as a public mint, through `sendOrderConfirmation()` in `lib/confirmationEmail.js` (one Resend request, not queued). The answer carries `confirmation: 'sent' | 'no-email' | 'failed'`, and the admin page shows an alert on `'failed'`: then use the manual resend endpoint below. A successful admin retry-mint sends the confirmation like any public mint.

---

## Redis Email Queue

**Key:** `email-queue` (or `test:email-queue` in TEST_MODE)  
**Type:** Redis List (LPUSH to enqueue, RPOP to drain)

Each entry is a JSON object:
```json
{
  "payload": { "from": "...", "to": "...", "subject": "...", "html": "..." },
  "queuedAt": 1723196400000,
  "attempts": 0
}
```

Each run tries each queued email once. It stays in the queue until sent or until it exceeds **10 attempts**, at which point it is dropped with a console error. An email queued more than **24 hours** ago (or with no date) is never sent: it moves to `email-queue-held`, which expires after 30 days, and the run's answer counts it as `held`. If a buyer still needs it, use resend confirmation below.

The payment check (`/api/reconcile-orders`) requires `Authorization: Bearer <CRON_SECRET>` only when `CRON_SECRET` is set.

### Vercel Cron

`vercel.json` schedules a GET to `/api/sendEmail` every 10 minutes:
```json
{ "path": "/api/sendEmail", "schedule": "*/10 * * * *" }
```

The GET handler calls `handleProcessEmailQueue`, which drains up to 20 emails per invocation. If `CRON_SECRET` or `EMAIL_QUEUE_SECRET` is set, the request needs `Authorization: Bearer <CRON_SECRET>` (Vercel sends this to scheduled runs when `CRON_SECRET` is set in the project) or the `EMAIL_QUEUE_SECRET` query param. Retries reuse one `Idempotency-Key` per message, which the mail service honours for 24 hours:
```
GET /api/sendEmail?secret=YOUR_SECRET
```

---

## Manual Resend Endpoint

Use this when a customer reports not receiving their confirmation email.

**Request:**
```
POST /api/sendEmail
Content-Type: application/json

{
  "action": "resend-confirmation",
  "orderId": "<orderId from Redis / Stripe / logs>",
  "secret": "<EMAIL_QUEUE_SECRET>"
}
```

**What it does:**
1. Looks up `order:<orderId>` in Redis
2. Verifies status is `minted`
3. Reconstructs the confirmation email from order fields (`email`, `tier`, `mintTx`, `avatarActivationUrl`, `avatarCreated`)
4. Checks if the email is on the waitlist (to set the Early Bird flag)
5. Sends via `handleSendEmail` (which itself uses `resendWithRetry`)

**Responses:**
- `200 { success: true }` — email sent
- `400` — missing orderId, or order not yet minted
- `401` — wrong secret
- `404` — orderId not found in Redis

---

## Environment Variables

| Variable | Required | Purpose |
|---|---|---|
| `RESEND_API_KEY` | Yes | Resend API key |
| `EMAIL_FROM` | Yes | Verified sender address (e.g. `noreply@oasisomniverse.one`) |
| `EMAIL_QUEUE_SECRET` | Recommended | Protects the queue and manual resend endpoints |
| `CRON_SECRET` | With `EMAIL_QUEUE_SECRET` | Lets the scheduled run through |

---

## Checking Queue Depth

To see how many emails are queued:
```
redis-cli LLEN email-queue
```
Or inspect via Railway's Redis panel.

---

## Process Queue Manually (if cron is delayed)

```
POST /api/sendEmail
{ "action": "process-email-queue", "secret": "<EMAIL_QUEUE_SECRET>" }
```

Response:
```json
{ "success": true, "sent": 3, "failed": 0, "remaining": 0 }
```

---

## Resend activation

`{ "action": "resend-activation", "email": "..." }` (the portal's activate page) emails a fresh link to that address when one of the shop's orders created an avatar for it, at most once every 10 minutes. The answer is the same for every address, and the account changes only when the link is used. Each caller may ask 10 times in 10 minutes, after that the answer is HTTP 429. If sending the link fails, the failure is logged and the buyer can ask again at once. Once an account is activated, links made before that stop working.
