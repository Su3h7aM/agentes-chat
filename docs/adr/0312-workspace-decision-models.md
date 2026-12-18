# 0312. Workspace decision models on existing provider credentials

- Status: Accepted
- Date: 2026-12-18

## Context

Jev (System One) picks who answers, makes calibrated judgments and finds image targets using the
server's key. A workspace may want an existing OpenRouter key or custom chat endpoint to decide
instead. No setting keeps Jev, its tariff and platform cap; an explicit choice never falls back to
installation Jev, whose secret and billing belong to the server. Noul, Choice, Score and Box are a
different contract from chat.

## Decision

1. `organization_settings.decisions` holds `{ credentialId, model, visionModel, endpoint? }`; null
   means installation Jev. `visionModel: null` turns off image/Box judgments; `endpoint` is custom-only.
2. Existing credentials are reused, never copied: Jev/TypeSafe (null); OpenRouter (live key to
   `/api/alpha/decisions`, exact model ids); Custom (live custom chat endpoint, decision URL derived
   from its base: `/systemone` stays, `/v1` gets `/systemone`, otherwise `/v1/systemone`).
3. `decisions.endpoint` may name a complete custom URL, used exactly after normal outbound checks
   (https and public address unless private endpoints are allowed, no URL credentials). OpenRouter
   refuses an override.
4. Credentials resolve per call (workspace, provider, revocation, decryption); API returns metadata
   only, never the key.
5. A candidate is probed before saving: Noul, Choice, Score and, with vision, Box on a synthetic
   image. Failure writes nothing, keeps the previous setting and names the failing side without
   endpoint error text.
6. One target serves router and judge. A broken override leaves it unusable: router falls back to
   small model, plan or rules; judge to its local LLM. It never retries installation Jev.
7. OpenRouter/custom calls record credential id and `billed_to = org`; reported cost is kept
   (OpenRouter requires one, custom defaults to zero). TypeSafe Jev keeps its tariff/platform cap.
8. No provider call while on hold/suspended; a hold during a probe keeps the setting out. Revoking
   or deleting a decision credential is refused; consolidation remaps it; `release` clears it.
9. `/api/app/organizations/{orgId}/decisions` `GET`/`PUT`/`DELETE` require `manage_credentials`;
   audit stores credential id, model ids and custom URL, never the key.
