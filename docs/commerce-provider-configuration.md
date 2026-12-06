# Commerce provider configuration

Renivet has one provider boundary for payment and delivery. `mock` mode uses deterministic in-process responses and exercises the same application services, workers, idempotency and persistence paths as remote modes. It is the only default for development and test.

## Variables

```text
RAZORPAY_MODE=mock|sandbox|production
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
RAZORPAY_BASE_URL=https://api.razorpay.com
DELHIVERY_MODE=mock|sandbox|production
DELHIVERY_API_TOKEN=
DELHIVERY_BASE_URL=https://staging-express.delhivery.com
COMMERCE_WORKER_ENABLED=false
```

Sandbox and production modes fail closed unless their credentials and HTTPS base URLs are present. Production never falls back to mock mode. Secrets belong only in the local secret store or repository Actions secrets; they must never be committed or sent to the frontend.

## Local acceptance

1. Copy `.env.example` to a disposable local `.env` and keep both provider modes as `mock`.
2. Start disposable PostgreSQL, Redis and Typesense, apply migrations, seed the guarded catalogue, and run `npm run build`.
3. Run `node scripts/run-ren2-169-commerce-workers.cjs` with `COMMERCE_WORKER_ENABLED=true` in that process environment only. The runner refuses non-disposable databases and does not activate application-startup workers.
4. Execute the authenticated commerce integration and browser suites. Mock payments cover order creation, pending/unknown reconciliation, duplicate webhooks, capture verification and refunds; mock delivery covers serviceability and COD eligibility.

## Provider certification handoff

For Razorpay, obtain a sandbox key ID/secret and webhook secret from the owner-controlled Razorpay sandbox, set `RAZORPAY_MODE=sandbox`, use the sandbox API base URL, and register the webhook endpoint `/api/v1/payments/razorpay/webhook`. Generate a signed capture event for the exact payment attempt and retain the provider order/capture/refund references, signatures, response status and reconciliation evidence.

For Delhivery, obtain a sandbox token and HTTPS base URL from the owner-controlled account, set `DELHIVERY_MODE=sandbox`, and run the PIN serviceability/COD matrix including serviceable, unserviceable, timeout and malformed-response cases.

Certification is not satisfied by mock evidence. Production activation, live charges, shipments, independent review and release gates remain separate owner approvals.

