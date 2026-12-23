# Billing link proofs

Hosted Billing identifies an Etebase account only through opaque, single-use link proofs. The web app asks the hosted Etebase server for a proof (`POST /api/v1/billing/link-proof/`, Etebase-authenticated) and sends only that proof to Billing. Billing exchanges it once at `POST /api/v1/billing/link-proof/consume/` with a dedicated machine key. The hosted web app never sends an Etebase session token to Billing. Billing has no access to Etebase token tables. Do not put any secret values in source control or tickets.

## Configuration

1. Provision the same dedicated `ETEBASE_BILLING_LINK_PROOF_MACHINE_KEY` on the hosted Etebase server and Billing. Configure Billing's `ETEBASE_SERVER_URL` with its HTTPS URL.
2. Billing's `/health/link-proof` endpoint answers `200` only after an authenticated check against `GET /api/v1/billing/link-proof/ready/`. The web deployment gate waits for it, so a web image that produces proofs never goes live against a Billing service that cannot consume them.
3. After a deploy, confirm that hosted signup provisioning, paid-signup finalization and fresh login use link proofs, and that self-host/custom-server journeys make no hosted Billing proof calls.

Missing machine-key configuration intentionally makes proof consumption fail closed; it does not prevent a self-hosted Etebase server from starting.

## Retired bearer identity path

The temporary bearer-based identity route used during the August cutover (`GET /api/v1/billing/billing-identity/`) and its `ETEBASE_LEGACY_BEARER_IDENTITY_ROLLOUT_ENABLED` flag have been removed. The route answers `404` whatever the environment says. The flag is no longer read and can be removed from the hosted server's environment. Billing ignores the retired `etebaseSessionToken` field. A session token alone cannot prove identity. If the request also includes a valid link proof, Billing uses that proof.

## Status proofs

The server also issues a second, purpose-specific proof for the Android subscription notice: `POST /api/v1/billing/status-proof/` (Etebase-authenticated, returns `{statusProof}`) and `POST /api/v1/billing/status-proof/consume/` (same machine key, accepts only `{statusProof}`, returns `{username}`). Status proofs use the `billing_status` purpose: they are rate limited, replaced and consumed separately from login proofs, can never be exchanged at the login consume route, and are removed by the same cleanup command. A server that predates these routes answers 404, and Billing and Android then show no notice; neither falls back to a login proof or a bearer token. No migration or new configuration is needed.
