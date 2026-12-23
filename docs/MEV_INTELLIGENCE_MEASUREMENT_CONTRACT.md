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
- Replay attestations are structured evidence, not cryptographic proofs. The archive RPC and its trace implementation remain trusted infrastructure.

## Historical state reconstruction

`backend/src/intelligence/historicalReplayAdapter.ts` implements a fail-closed archive trace adapter:

1. Fetch the target block by hash and independently resolve its height to the same canonical hash; fetch its parent by hash and verify block-number continuity and chain ID. Parent storage reads use the EIP-1898 block-hash selector with `requireCanonical: true`.
2. Request `debug_traceBlockByHash` using Geth's `prestateTracer` with `diffMode: true`.
3. Require one ordered trace result for every transaction in the block and receipts for every transaction preceding the target. Each preceding receipt must match the requested block hash and exact transaction index. Reverted transactions are retained in the replay record.
4. Read PoolManager storage at the parent block, then apply each preceding transaction's PoolManager storage pre/post diffs in order. A diff whose pre-value does not continue from the previous state is rejected.
5. Decode the pool slot0 and active liquidity from the reconstructed storage. The tick provider lazily reconstructs bitmap and tick storage using the same parent baseline plus ordered diffs.
6. Return the reconstructed snapshot, tick provider, and replay attestation for the counterfactual engine.

The adapter requires an archive/debug RPC that supports `debug_traceBlockByHash` and Geth's `prestateTracer` diff mode. Providers that do not support this method, return partial traces, omit receipts, or return inconsistent storage diffs fail closed. It is not enabled in the live monitor or API by default.

### Reconstruction limits

- This adapter reconstructs PoolManager storage. It does not replay arbitrary hook contracts, external contracts, token behavior, oracle state, or other dependencies.
- The counterfactual assumes the victim's fee and relevant hook behavior can be held constant. Dynamic-fee pools and hooks whose state changes affect swap execution require additional replay coverage before the result can be treated as reliable.
- The RPC provider is trusted to execute the canonical block correctly and return truthful traces. The attestation validator checks structure and consistency; it cannot independently prove the RPC's execution.
- The victim exact-input evidence must still come from a trusted transaction decoder or execution-trace source, bound to the victim hash and matching the mined PoolManager input delta.
- The simulator estimates victim output loss only. It does not calculate attacker net profit or prove malicious intent.

## Current scope

The branch includes block-pinned quote provenance, mined PoolManager Swap decoding, a low-confidence sandwich-candidate screen, historical PoolManager state reconstruction from archive traces, replay-attestation validation, and a victim exact-input counterfactual simulator.

M5 adds an evidence-driven attacker net-profit calculator and RPC-backed receipt adapter. The adapter checks chain ID, resolves the candidate block by hash and height, verifies each outer transaction's exact canonical block index, binds each mined receipt to its transaction hash/block/index, validates receipt status and effective gas fields, and rechecks the block hash after receipt reads. Gas is computed as `gasUsed × effectiveGasPrice`, including reverted transactions, and each gas record must use the declared chain-native asset. The calculator requires trace-derived, signed balance changes for one nominated recipient across both outer candidate transactions; explicit attribution binding both hashes; complete builder-payment trace coverage; and one block-matched rational valuation per profit/cost asset in a shared quote currency and precision. Costs are rounded conservatively away from overstating profit. It deliberately does not infer attacker profit from victim loss or PoolManager event deltas. The calculator reports low confidence and retains explicit exclusions for off-chain financing, inventory hedging, rebates, private order-flow payments, valuation uncertainty, and liquidation impact. Its trace/attribution evidence is supplied by a trusted caller; it is not yet wired to a production trace ingestion service.

The branch still does not include live intelligence-monitor/API integration, pending-transaction monitoring, or general hook/external-state replay. A successful profit calculation is not proof of malicious intent or beneficial ownership of the nominated recipient.
