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

## Current scope

Milestone 1 establishes block-pinned pool-state provenance and quote provenance. It does not yet implement pending-transaction monitoring, sandwich detection, counterfactual replay, or realized-profit attribution.
