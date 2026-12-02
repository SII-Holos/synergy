# Decision Record: Send a stable Claude Code protocol user_id so gateway-routed Anthropic sessions can hit prompt cache

Status: implemented

## Problem

Third-party gateways that front the Anthropic Messages API (the New API class of proxies) run multiple upstream channels behind one model and keep prompt caches per channel. To stay effective they offer channel affinity: requests carrying the Claude Code protocol identity `metadata.user_id` — shape `user_<account_uuid>_account__session_<session_uuid>` — are pinned to one channel by the session segment, so a conversation's KV cache stays reachable across turns. Synergy sent no `metadata.user_id` at all, so every Anthropic turn was routed to a random upstream channel and `cache_read_input_tokens` stayed at zero, with each turn re-billed at the full input rate. Verified behaviorally against a live gateway: identical requests with no user_id, an arbitrary user_id, or a single missing element all return zero cache reads across repeated calls, while the Claude Code-shaped identity returns a cache write followed by stable cache reads from the second request on.

## Decision

`ProviderTransform.options()` now injects `metadata: { userId }` for every `@ai-sdk/anthropic` transport using `ProviderTransform.sessionAssistantIdentity(sessionID)` (`packages/harness/src/provider/transform.ts`). The value derives a deterministic v4-shaped UUID from sha256(sessionID) and assembles the protocol shape with a synthetic account segment (`user_synergy_account__session_<uuid>`), so it is stable across every request of a session, distinct per session, and does not embed the raw session ID. One generated request-level Anthropic option per request has no prefix-matching interaction with prompt caching, unlike breakpoints. The `@ai-sdk/anthropic` SDK serializes `metadata.userId` to `metadata.user_id` on top-level requests. Non-Anthropic transports receive nothing.

## Alternatives considered

**Reuse the raw session ID as the user_id (e.g. `user_id = sessionID`).** Rejected: the gateway forwards `metadata.user_id` to upstream providers, and Synergy session IDs carry no privacy guarantee in upstream logs; routing only needs stability, so a hash-derived identity is sufficient.

**Add a session-id header instead of `metadata.user_id` (e.g. `X-Claude-Code-Session-Id`).** Rejected: Claude Code sends both, but observed gateway behavior keys affinity on the `__session_` segment of `metadata.user_id`; header extraction is not part of the New API affinity contract and would also require per-provider fetch plumbing instead of one provider-option line.

**Ask users to configure affinity on the gateway side instead.** Rejected as the primary fix: the identity field exists so clients declare their session; gateways cannot route Synergy traffic without it. The client sending the standard field is the fix that works with stock gateway deployments.

## Consequences

Anthropic conversations behind affinity-aware gateways now stick to one upstream channel per session: the first request pays the cache write and subsequent turns get cache reads at the discounted rate, where previously every turn paid full input. Direct Anthropic API calls additionally receive a `metadata.user_id` (visible in Anthropic logs) — spec-compliant, non-sensitive, and already the shape every Claude Code client sends. Verified by `packages/harness/test/provider/transform.test.ts` and live gateway probing (cache read tokens returned from the second identical request onward with the identity present, zero across six requests without it).
