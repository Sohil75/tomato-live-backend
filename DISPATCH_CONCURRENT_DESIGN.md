# Rider dispatch concurrency design

## Assignment model

`Order.assignedRiderId` is the only direct rider assignment. It is nullable and
uses `ON DELETE SET NULL`. A partial unique index ensures at most one accepted
`DispatchOffer` can exist per order. Existing offer history is retained.

`DispatchOutbox` stores one outbox row per order. Order creation and outbox
creation occur in the same Prisma transaction, so a committed order is always
followed by a durable dispatch record.

## Offer timing

Offers are configured with a 30-second lifetime. Acceptance locks the
order, rider, and offer, then reads the locked offer state and compares
`expiresAt` with PostgreSQL `clock_timestamp()`. This is wall-clock time at the
check, not the transaction-start time returned by `NOW()`. If an offer expires
while waiting for a lock, its `EXPIRED` state commits before the API returns
HTTP 410. A competing offer expired before its own deadline returns HTTP 409.
Rejected or expired offers do not assign the order.

## Atomic acceptance

Offer acceptance is a serializable Prisma transaction. It acquires PostgreSQL
row locks in a consistent order:

1. Lock the order row.
2. Lock the rider row.
3. Lock the offer row.

The offer identity is read first only to determine which order to lock; its
status and expiration are not used until the locked offer row is read. Reject
uses the same lock order so acceptance and rejection cannot both win.

Inside the transaction, acceptance verifies the rider profile and offer
ownership, current pending status, database wall-clock time, order assignment,
order cancellation state, and active assigned-order count. It then assigns
the rider, accepts the offer, expires competing pending offers, and completes
the outbox record in the same commit.

The direct `assignedRiderId` field, partial accepted-offer unique index, row
locks, and serializable transaction provide defense in depth. Application code
alone is not used to decide assignment or capacity.
Serialization and deadlock errors are retried at most three times. Exhausted
transaction conflicts return HTTP 409; other database errors remain errors.

## Offer creation and cancellation

Offer discovery may happen outside a database transaction, but creation does
not. Before creating an offer, the worker locks the order row and rechecks its
current state, assignment, and pending offers. Every worker uses this same
order-row lock, so duplicate or concurrent jobs cannot create multiple
simultaneous pending offers. A unique order/rider history constraint prevents
re-offering to a rider who already received an offer.

Only unassigned `PLACED`, `ACCEPTED`, and `READY` orders are dispatchable. Order
cancellation updates the order, expires any pending offers, and completes its
outbox row in one transaction. Both cancellation and dispatch creation contend
on the order row: if dispatch commits first, cancellation expires that offer;
if cancellation commits first, the worker observes the terminal state and
creates no offer.

## No-rider retries

When discovery finds no eligible rider, the worker leaves the outbox in
`FAILED` with its next retry at least 60 seconds later. A valid rider location
update can enqueue a retry scan, globally throttled to one scan per 10 seconds.
Each scan considers at most 25 eligible, undispatched orders and atomically
claims each outbox row before publishing the normal idempotent order job. The
periodic outbox relay remains the fallback if a location-triggered scan is
missed. This bounds queue traffic while allowing newly available riders to
trigger earlier dispatch attempts.

## Queue reliability

BullMQ receives an outbox-backed job ID and retries job processing. Queue
publishing is retried by the dedicated worker's outbox relay. A publishing
failure leaves the outbox pending or failed rather than silently discarding it.
The stable BullMQ job ID prevents duplicate queue jobs for the same outbox row.
Dispatch jobs are safe to process more than once because order eligibility and
pending offers are rechecked under the order lock.
