# Email Resilience — Retry Queue & Manual Resend

## Overview

All Resend API calls retry automatically up to 3 times before failing. If all retries are exhausted, the email is pushed to a Redis queue and retried by a Vercel cron job every 10 minutes. A manual resend endpoint is also available for support use.

---

## Retry Behaviour

### Client-side (buyer confirmation email)
`sendConfirmationEmail()` in `index.html` retries the `/api/sendEmail` fetch up to 3 times with a 3s/6s backoff before giving up silently (non-fatal — the success overlay is already shown).

### Server-side (all Resend calls)
`resendWithRetry()` in `api/sendEmail.js` and `api/oasis.js` retries each Resend API call up to 3 times with a 2s/4s backoff. If all 3 attempts fail, `sendEmail.js` pushes the payload to the Redis queue (see below). The owner notification in `oasis.js` is non-fatal and does not queue on failure.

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

Emails stay in the queue until successfully sent or until they exceed **10 attempts**, at which point they are dropped with a console error.

### Vercel Cron

`vercel.json` schedules a GET to `/api/sendEmail` every 10 minutes:
```json
{ "path": "/api/sendEmail", "schedule": "*/10 * * * *" }
```

The GET handler calls `handleProcessEmailQueue`, which drains up to 20 emails per invocation.

**Authentication:** the request must carry `Authorization: Bearer <CRON_SECRET>`. Vercel adds this header to cron requests by itself when a `CRON_SECRET` environment variable is set on the project, so `vercel.json` needs no change. The secret is compared once, in constant time. While `CRON_SECRET` is not set, every queue request is refused with 500 and nothing is sent. A secret in the query string or the body is not accepted. Ten wrong secrets from one address inside 15 minutes lock that address out (429 with `Retry-After`).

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

Wrong secrets are counted and locked out like the queue secret above.

**What it does:**
1. Looks up `order:<orderId>` in Redis
2. Verifies status is `minted`
3. Reconstructs the confirmation email from order fields (`email`, `tier`, `mintTx`) and, when an avatar was registered for the order and is still waiting, its activation link (looked up from the saved activation record, see below)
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
| `CRON_SECRET` | Yes | Bearer secret for the queue routes (cron GET and `process-email-queue`). Vercel sends it as `Authorization: Bearer <CRON_SECRET>` on each cron call. Unset: the queue is refused |
| `EMAIL_QUEUE_SECRET` | Yes for manual resend | Secret for the manual `resend-confirmation` action. Unset: the action is refused |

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
{ "action": "process-email-queue" }   with header  Authorization: Bearer <CRON_SECRET>
```

Response:
```json
{ "success": true, "sent": 3, "failed": 0, "remaining": 0 }
```

---

## Avatar Activation Link

When a buyer's email has no OASIS avatar yet, the mint registers one for the email stored on the paid order. The registration saves an activation record at once (`avatar-activation:<key>`, with pointers `avatar-activation-order:<orderId>` and `avatar-activation-email:<email>`; 30 days). The record holds the verification token when WEB4 returns one (current WEB4 leaves it out of the register answer) and no password. The buyer's email is not marked verified at mint.

Before the mint request, the order wallet is linked to that avatar for SolanaOASIS (`POST api/keys/link-provider-wallet-address-to-avatar-by-id`, signed in as the platform Wizard avatar, because an unverified avatar cannot sign in). WEB4 accepts `SendToAddressAfterMinting` only for a wallet linked to the recipient avatar, and answers a wallet that is already linked with success. If the link is refused, no mint is sent: the order goes back to `paid` and the reason is kept in `lastMintError` (masked like a log line: no full email or wallet address).

The NFT is only ever minted to the avatar of the order email, never to the platform avatar. An order without an email is refused before it takes the mint lock or a supply place. If no avatar can be found or registered for the email, no mint is sent: the order goes back to `paid`, its supply place and lock are released, and the reason is kept in `lastMintError`; a later attempt resolves the avatar again.

- The link is never in an API response. `sendOrderConfirmation()` adds it to the confirmation email, which goes only to the email stored on the order, on the public mint, the admin retry and mark-minted. An avatar created on an attempt that failed or had an unknown outcome gets its link when the order is finally minted.
- Redeeming the link (`action: activate` with email, key and a new password) verifies the email, sets the password and deletes the record. The email is verified with the stored token when there is one, otherwise through the Wizard-only `POST /api/avatar/{avatarId}/verify` route of WEB4, signed in as the platform avatar. If the email cannot be verified, no password is set and the link stays usable (WEB4 refuses the sign-in of an unverified avatar). Older records without an order id (made before this flow, when the key was also returned in the mint answer) still need their stored token. Redeeming is limited per address and email.
- `action: resend-activation` (email only) sends the stored link again, only to the email of a minted order, limited to 3 per email and 5 per address per hour. It changes no password and does not sign in as the platform avatar. Its answer is the same whether or not an avatar exists, and is sent no sooner than 1.5 s after the request passed the limits (as for the gift, discount and waitlist code requests), also when the email could not be sent, so its timing does not show which addresses have a waiting avatar.
- The link in the email is the only way to activate; an older activation link in a stored order is shown only on the admin page.
