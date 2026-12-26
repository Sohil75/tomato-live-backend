# Payment success webhook

Configure the existing environment variable as:

```text
WEBHOOK_SECRET=whsec_aiopen_r2_test
```

Send `POST /api/payments/webhook` with a JSON body and an `X-Signature` header
in the format `t=<unix_timestamp>,v1=<64-hex-character-hmac>`. The HMAC-SHA256
input is the timestamp, a period, and the exact raw request bytes. Timestamps
more than five minutes from server time are rejected.

The request amount is expressed in the same currency units as `Order.total`
(for example, `1000` matches a total of `1000.00`).

Example body:

```json
{"id":"event_123","type":"payment.succeeded","data":{"order_id":"<order-uuid>","amount":1000}}
```

Generate a signature and send the exact same body bytes with curl:

```sh
BODY='{"id":"event_123","type":"payment.succeeded","data":{"order_id":"<order-uuid>","amount":1000}}'
TIMESTAMP=$(date +%s)
SIGNATURE=$(BODY="$BODY" TIMESTAMP="$TIMESTAMP" node -e '
  const { createHmac } = require("node:crypto");
  const message = `${process.env.TIMESTAMP}.${process.env.BODY}`;
  process.stdout.write(createHmac("sha256", process.env.WEBHOOK_SECRET).update(message).digest("hex"));
')
curl -X POST http://localhost:3000/api/payments/webhook \
  -H 'Content-Type: application/json' \
  -H "X-Signature: t=$TIMESTAMP,v1=$SIGNATURE" \
  --data-binary "$BODY"
```

Successful first delivery returns `200` with `duplicate: false`. Re-delivery
of the same event returns `200` with `duplicate: true`. Invalid signatures
return `401`, invalid payloads `400`, unknown orders `404`, mismatched amounts
`422`, and event-ID reuse or a second success payment for an already-paid order
`409`.

Payment processing locks the order row in a database transaction. The unique
`Payment.providerEventId` index provides a second idempotency guard against
concurrent deliveries. A successful webhook creates a `SUCCEEDED` payment
record; it does not change the order's delivery status.
