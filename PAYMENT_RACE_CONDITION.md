# Payment Race Condition with an External Payment Gateway

**Applies to:** the last-seat race when money moves through a third-party gateway
(Stripe, Adyen, Fasspay, etc.) instead of an in-house `pay` endpoint.

## 1. The real-world problem

Our current `confirmPayment` treats "pay" as a synchronous, in-house operation. Real payments are not:

1. **PCI-DSS**: card details are captured and processed by the **gateway**, never by us
   (SAQ-A when we redirect to a gateway-hosted page / hosted field). We do not store,
   transmit, or see PAN/CVV. That means "pay" = *redirect the parent to the gateway*.
2. **Asynchronous and externally timed**: the gateway charges the card and tells us the result
   via **webhook** (and a redirect back to our site) — on the gateway's schedule, not ours.
3. **Money has a life of its own**: both racers can genuinely finish paying at the gateway.
   Each may get a `charge.succeeded` notification. But there is only one seat.

So we have **two sources of truth**:
- **Money** — owned by the gateway.
- **Seats** — owned by our database.

The last-seat race is really: *two `charge.succeeded` events racing to claim one seat.*
The loser has already paid and must be **refunded automatically**.

```
User A ──create payment intent──▶ Gateway  ◀──create payment intent── User B
   │                                   │                                 │
   │  redirect to gateway-hosted page  │  (card data handled by gateway, │
   │  (PCI: no card data in our sys)   │   not us)                       │
   │                                   │                                 │
   ├── A pays ──▶ charge.succeeded ────┤◀── B pays ── charge.succeeded ──┤
   │                                   │                                 │
   │        webhook: B is first to claim the last seat                    │
   │                                   │                                 │
   │   claim fails (class now full)    │   claim succeeds → A confirmed  │
   │        │                          │                                 │
   │    refund B's charge (automatic)  │                                 │
```

**Invariant we must engineer:** at most one `confirmed` booking per seat, *and* every
payment the gateway took is eventually either tied to a confirmed seat or refunded.

## 2. Where the payment happens (PCI-compliant flow)

We never render card inputs. Two supported patterns, both redirect the parent away from us:

- **Hosted Checkout / Payment Page** (SAQ-A): parent is redirected to `pay-gateway.example/checkout/{sid}`;
  gateway shows card form, charges, then redirects back to our `return_url` and fires webhooks.
  Most gateways **charge immediately** on completion of the hosted page.
- **Payment Intents** (e.g. Stripe PaymentIntent): server-side we create the intent, get a
  `client_secret`, the frontend redirects to gateway-hosted confirmation (3DS etc.), and the
  result arrives by webhook. Optionally **authorize-then-capture** (see §6).

Both give us the same server-to-server integration surface:
| Our action | Gateway call | What comes back |
|------------|--------------|-----------------|
| Start payment | `create_payment_intent(amount, booking_id)` | `payment_intent_id`, `redirect_url` |
| Result | webhook | `payment_intent.id`, `status` (`succeeded`/`requires…`/`canceled`) |
| Refund loser | `create_refund(payment_intent.id)` | `refund_id`, async `refund.succeeded` webhook |
| Recon (nightly) | `list_charges(created_gt=…)` | charge rows to match against our DB |

**Do not** let frontend JS report payment success to the backend; frontends lie and can be
retried. Only signed webhooks (or, for read paths, server-to-server API calls) decide.

## 3. Seat claim is unchanged — the webhook just becomes its trigger

The atomic seat claim we already built (`confirmPayment`'s transaction) is still correct; the
only change is *who calls it and what happens on the rejection branch*.

```
handleChargeSucceeded(charge):
  begin
    select booking for update
    select trial_class for update                      -- serialize by class row
    count confirmed                                   -- re-read under lock
    if duplicate confirmed exists -> mark dup, commit, (refund if Paid) 
    if confirmed_count < capacity:
        insert payment captured / tie charge to booking
        set booking = confirmed
        commit
        return confirmed
    else:                                             -- THE LOSER
        set booking = payment_failed (reason='seat_lost')
        enqueue refund for this charge + login
        commit
        return seat_lost
  end
```

Exactly one webhook handler observes `count < capacity`; the other deterministically sees the
class full (thanks to `SELECT … FOR UPDATE` on `trial_classes`, already in place). This is the
same mechanism as today — the race we solve is unchanged, the money flow around it is the change.

## 4. The loser path: automatic refund

Because a hosted checkout charges immediately, the loser is **genuinely charged** before we can
reject. Sequence:

```
charge.succeeded (B) ─▶ seat_lost ─▶ enqueue "refund charge_B"
                                     ▼
                     call gateway create_refund(payment_intent_B)
                                     ▼
              payments.refund_status = refund_pending   (keep charge_B tied to the failed booking)
                                     ▼
              webhook refund.succeeded ─▶ payments.refund_status = refunded   (idempotent)
                                     ▼
              (on refund_failed webhook → alert + recon job, money still owed to parent)
```

Key rules:
- **Refunds are initiated by a worker/idempotency-keyed job**, not inside the webhook call, so a
  gateway outage can't break the money flow; the refund request is durable (row + outbox) first.
- **Idempotent**: `create_refund` carries a unique refund key (`refund:charge_B`); a retry either
  returns the existing refund or a "has_active_refund" — we never double-refund.
- **Never refund the winner.** Refund is only triggered on the `seat_lost` branch (or a duplicate /
  policy rejection after charge). Guard: refunds are looked up by `payments.booking_id` joined to a
  non-confirmed status in the same transaction that set `payment_failed`.

## 5. Avoiding the refund where possible: authorize-then-capture

If the gateway supports it (Stripe `automatic_capture=false` / `setup` + manual capture; many PSP
hosted pages do **not**), the better flow is:

1. `create_payment_intent` **authorizes** funds only — the card is *held*, not moved.
2. Webhook for *authorization* claims the seat under the same row lock.
3. Winner → `capture` (money moves once, only for them).
4. Loser → nothing to refund; **void/release the auth hold** (gateway release is free and instant,
   and the auth expires anyway in ~7 days).

Excellent property: **the loser's money never moves**, no refund fee or float. Tradeoff: auth holds
block the parent's card for days if we crash before release — mitigated by expiry + recon. This is
the recommended design **if and only if** the chosen gateway supports direct-post authorize/capture.
With common hosted-payment-page setups it does not, so the refund pipeline in §4 is the required fallback.

## 6. Hardening the webhook layer

- **At-least-once delivery + idempotent handlers**: gateways retry. Every handler is keyed by
  `gateway_event_id` / `payment_intent_id` with a unique DB constraint (`payments.gateway_charge_id`)
  so duplicate deliveries are no-ops, not double-confirms or double-refunds.
- **Signature verification** (e.g. HMAC/webhook-secret) before any handler reads the payload, plus
  a constant-time compare. Reject + `4xx` on mismatch.
- **Retries / DLQ**: on transient errors the webhook returns non-2xx and the gateway retries; any
  event that outlives its retries lands in a dead-letter table for manual review.
- **Ordering**: two `charge.succeeded` events for the same class arrive in arbitrary order — the DB
  row lock makes that irrelevant (first to lock wins), which is a deliberate, documented property.

## 7. Data model additions (kept small)

Extend the current `payment_attempts` into a gateway-aware `payments` table:

```
payments (
  id             serial pk,
  booking_id     int  not null references bookings(id),
  gateway_charge_id  text  not null unique,          -- idempotency backstop
  payment_intent_id  text,
  gateway_status TEXT CHECK (in ('authorized','succeeded','failed','canceled','expired')),
  refund_status  TEXT CHECK (in ('none','refund_pending','refunded','refund_failed','voided')),
  refund_id      text unique,                        -- unique refund key
  amount_cents   int  not null,
  created_at     timestamptz default now(),
  updated_at     timestamptz default now()
)
```

Booking statuses stay as committed: `pending_payment → confirmed | payment_failed | cancelled`.
`payment_failed` **no longer implies money state** — the money question is answered by `payments`
(`refund_status=refunded` for the charged loser, `none` for a declined card). This keeps "did the
parent lose a seat?" and "did the parent lose money?" as separately queryable facts.

## 8. Failure & reconciliation (the gaps no webhook covers)

| Failure | What can go wrong | Recovery |
|---------|-------------------|----------|
| Abandoned checkout | Intent created, parent never pays. Seat **not** reserved (good), no action needed | None — nothing to clean |
| Webhook lost | Gateway paid, our system never told | Nightly recon: `list_charges` vs `payments` by `gateway_charge_id`; match orphan charges → reconcile seat or refund |
| Refund stuck | `refund_pending` forever | Alert after timeout; recon retries; `refund_failed` → manual ops |
| Auth never voided | Loser's card held (authorize-capture mode) | Auth auto-expires; recon voids stale auths |

The nightly recon job statistically guarantees the invariant even if a webhook is missed — that is
the safety net, not the happy path.

## 9. Where checks belong (explicit address of task.md)

| Check | Where |
|-------|-------|
| "Seat available?" displayed | UI (best-effort hint only; never authoritative) |
| Redirect to gateway, show status | UI / frontend |
| Raise `payment_intent` / `capture` / `refund` calls | **Server** (secrets never leave it) |
| Capacity guard + duplicate guard + seat claim | **Database** (row lock, unique partial index) |
| Verify webhook signature | **Server** (edge of webhook route) |
| Refund initiation + retries + recon | **Background job / scheduler** |
| Stale auth release, orphan-charge reconcile | **Background job** |

UI never decides winners; the DB decides seats; the gateway decides money; a job heals the edges.

## 10. Current implementation → gateway-aware mapping

| Now | Become |
|-----|--------|
| `POST /api/bookings/:id/pay` (synchronous mock) | `POST /api/bookings/:id/pay` → creates `payment_intent`, returns `redirect_url`; frontend redirects |
| `confirmPayment(simulateFailure)` | `handleChargeSucceeded(charge)` — same transaction, now driven by webhook; rejection branch enqueues refund |
| `simulateFailure` mock | `payments.gateway_status='failed'` path (declined card tests); `seat_lost` remains the loser path |
| `payment_attempts` (status: succeeded/failed) | `payments` table (§7) with gateway + refund fields |
| — | `routeWebhook` (signature verify) + `refundWorker` + `reconJob` |

The four test cases in `TEST_PLAN.md` still describe the observable behavior we must prove:
2.1/3.2 (duplicate & capacity), 4.1 (declined never confirms), 5.1/5.3 (exactly one confirm).
What **changes** is that 4.2/4.3 and the new loser path are exercised through webhook-shaped events,
and 5.2 (reversal) finally has a real mechanism: the loser's refund.

## 11. Tradeoffs accepted

- **Charge-then-refund (hosted page, default):** simplest integration, SAQ-A; loser pays *then* is
  refunded → money float + round-trip refund fees + a few days delay for the parent. Refund pipeline
  and recon are mandatory.
- **Authorize-then-capture:** money never moves for the loser (no refund) but requires the gateway to
  support manual capture, and stale auths can hold a parent's funds until expiry. Recommended only
  when the gateway offers it.
- **Seats decided only on paid webhook:** eliminates abandoned-checkout seat hogging/expiry code, at
  the cost of refunding genuine losers.
- **We deliberately do not:** re-introduce booking-time seat holds (broadcast/expiry complexity),
  trust `return_url` redirects for truth, or store any card data.

## 12. What I recommend next (if we implement)

1. Keep `handleChargeSucceeded` = current `confirmPayment` transaction (already proven by tests).
2. Add `payments` table + idempotent webhook route (signature verify, unique `gateway_charge_id`).
3. Add `refundWorker` (outbox → `create_refund`, idempotency key) driven by the `seat_lost` branch.
4. Add nightly `reconJob` (orphan charges / stuck refunds / stale auths).
5. Extend tests: webhook double-delivery (no double refund), B-pays-then-refunded, auth-void instead of refund when gateway supports capture.