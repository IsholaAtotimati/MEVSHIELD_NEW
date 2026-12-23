# MEV Intelligence Measurement Contract

## Purpose

MEVShield distinguishes three measurements that must never be conflated:

1. Market price impact: execution deterioration caused by the user's own trade against the observed pool state and fee schedule.
2. Potential MEV exposure: a simulated outcome under an explicitly described adversarial ordering. This is a scenario estimate, not evidence that an attacker is present.
3. Realized MEV: a post-execution attribution supported by mined transaction ordering, pool-state reconstruction, and a counterfactual replay.

## Provenance requirements

Every quote-backed measurement records chain ID, pool ID, block number, block hash, quote ID, and raw token amounts as integer strings.

All storage reads used to construct a snapshot must be pinned to the same block number. The block hash is retained so later monitoring can detect reorganization or provenance mismatch.

## Attribution rules

- Adjacent swaps alone do not establish a sandwich.
- Victim loss and attacker profit are separate values.
- Profit calculations must disclose missing gas, financing, or builder-payment data.
- A missing pending-transaction feed is reported as unknown or not observed, never as proof of safety.
- A simulated scenario must not be labelled as an observed attack.
- Counterfactual loss requires replay against a reconstructed pre-attack state, not merely comparison with a stale quote.
- PoolManager Swap deltas alone do not distinguish exact-input from exact-output execution. Victim counterfactual simulation must require transaction-decoding or execution-trace evidence, bound to the victim transaction, and verify the decoded input amount against the mined pool delta.
- A replay attestation must bind the canonical block and target transaction, account for every preceding transaction (including reverted transactions), and state that both pool and initialized-tick state were captured immediately before the target.
- The current attestation is structured caller-produced evidence, not a cryptographic proof. Until a trusted archive/fork replay adapter produces and independently validates it, historical state remains an explicit trust boundary.

## Current scope

Milestone 1 establishes block-pinned pool-state provenance and quote provenance. The branch includes mined swap decoding, a low-confidence sandwich-candidate screen, a victim-output counterfactual simulator, and validation of caller-produced replay attestations. It does not yet include a trusted archive/fork replay adapter, live intelligence-monitor integration, pending-transaction monitoring, or realized-profit attribution.
