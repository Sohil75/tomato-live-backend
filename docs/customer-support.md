# Customer order support

## Endpoint

`POST /api/support/chat` and its compatibility alias
`POST /api/support/ask` require a bearer access token. Both paths use the same
validation and handler. Customers can ask about their own orders; restaurant
users and riders are limited to orders allowed by the existing order-access
rules.

```sh
curl http://localhost:3000/api/support/chat \
  -H 'Authorization: Bearer <access-token>' \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is the status and ETA?","order_id":"<order-uuid>"}'
```

`message` is required, trimmed, and limited to 2,000 characters.
`order_id` is optional when a UUID is included in the message. The endpoint is
rate-limited to 15 requests per minute per client IP.

The response contains `answer`, `order_id`, `order_status`, `eta_minutes`,
`delay_classification`, and `source` (`AI` or `FALLBACK`). Unrelated questions
receive a safe help prompt and no order information. Payment status and
customer/rider personal data are not supported by this endpoint.

## AI provider configuration

The provider uses an OpenAI-compatible chat-completions endpoint. Configure all
three environment variables to enable it:

```text
SUPPORT_LLM_API_KEY=<provider-key>
SUPPORT_LLM_BASE_URL=https://provider.example/v1
SUPPORT_LLM_MODEL=<tool-capable-model>
```

The API key is sent only in the provider Authorization header. Provider calls
time out after eight seconds and are limited to three tool-call rounds and five
tool calls. The model selects backend tools; the server composes the final
factual answer from authorized tool results rather than trusting model-written
order facts.

With no `SUPPORT_LLM_API_KEY`, requests use the deterministic database-backed
fallback and return `source: "FALLBACK"`. Provider timeouts or errors also use
that fallback. Missing or incomplete order/ETA data is returned as `null` or
`UNKNOWN`, not guessed.

## Backend tools and delay rules

The assistant can call `get_order_status(orderId)`,
`get_order_details(orderId)`, `get_order_eta(orderId)`, and
`classify_delivery_delay(orderId)`. Each tool independently checks the
requester's existing order access. Tool results exclude customer identity,
delivery coordinates, and rider location/private details.

Delay classification is a support triage heuristic, not a delivery promise:

- For `PLACED`, `ACCEPTED`, and `READY`, use elapsed time since that status's
  recorded timestamp.
- For `PICKED_UP`, add current ETA to elapsed time since `pickedUpAt`.
- Up to 15 minutes is `ON_TIME`; over 15 through 30 is `SLIGHT_DELAY`; over
  30 is `SIGNIFICANT_DELAY`.
- Missing/future stage timestamps, missing pickup ETA, and terminal statuses
  return `UNKNOWN`.

No delivery promise is stored in the schema, so the classification does not
claim that an order is late relative to a promised arrival time.
