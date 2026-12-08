# Decision 0004: Atomic policy registration and protected swap

## Status

Implemented on `feat/atomic-policy-swap`; not deployed to Sepolia.

## Context

The existing lifecycle asks the wallet to submit `PolicyAuthorization.registerPolicy` and then submit a second router transaction. The hook consumes the registered policy during `beforeSwap`. Registration and consumption are separate transactions today.

The registry already trusts `PolicyAuthorization` as its registrar and consumer. `PolicyAuthorization.registerPolicy` verifies the backend EIP-712 signature before writing the registry record. This means the router can call the existing authorization contract without granting the router direct registry permissions.

## Decision

Add `MEVShieldAtomicRouter`, inheriting the existing router execution implementation. Its `executeSwapWithPolicy` entry point:

1. Requires the caller to be both the signed policy trader and the output recipient.
2. Requires the signed pool ID, direction, amount, price limit and non-zero minimum output to match the call.
3. Requires the pool key's hook address to equal the router's one-time configured trusted hook.
4. Calls `PolicyAuthorization.registerPolicyForExecution`, which verifies the EIP-712 signature and ensures the exact record is registered. This operation is idempotent for an exact match, so copying the signature and registering it first cannot grief the atomic execution. Conflicting pre-registrations are rejected.
5. Executes the existing PoolManager unlock/swap/settle path. The hook verifies the same signed policy and consumes its nonce.
6. Enforces the realized minimum output before settlement completes.

The old `PolicyAuthorization.registerPolicy` and `MEVShieldRouter.executeSwap` remain for compatibility. The UI uses only `executeSwapWithPolicy` for protected execution. The frontend verifies the atomic router's `policyAuthorization()` and `trustedHook()` getters and the hook's `trustedRouter()` getter against the configured deployment. A legacy router fails this independent verification: risk preview remains available, while policy signing and execution are blocked.

## Atomicity

Registration, hook authorization/consumption, swap, minimum-output enforcement and settlement occur in one EVM transaction. A revert at any later stage rolls back the earlier registry write and nonce consumption. The integration tests cover successful registration+consumption and rollback after a minimum-output failure.

## Trusted hook configuration

The router cannot know the hook address in its constructor because the hook is CREATE2-mined using constructor arguments that include the router address. Therefore the router owner sets the trusted hook exactly once after hook deployment. The atomic entry point rejects any pool key whose hook does not match this address.

Deployment must configure both `PolicyAuthorization.setAuthorizedHook(hook)` and `MEVShieldAtomicRouter.setTrustedHook(hook)` before initializing the pool.

## Deployment consequences

The current deployed hook trusts the old router immutably, and the current authorization has already configured its hook once. Neither can be repointed. A new authorization stack, atomic router and hook are therefore required. Since the hook address is part of the Uniswap v4 pool key, the new hook also requires a new pool ID and a newly initialized/liquidity-funded pool.

Do not enable the frontend or backend policy signing against the new router until:
- the new contracts are deployed and constructor/wiring reads are verified;
- the new hook has the expected BEFORE_SWAP permission bits and trusts the atomic router;
- the new pool is initialized and has active liquidity;
- the backend's verifier, authorization, hook, pool key and pool ID configuration match the deployment;
- the frontend's router, hook and token addresses match the same deployment;
- local integration tests and a pinned Sepolia-fork test pass.

The integration suite in `test/MEVShieldIntegration.t.sol` covers atomic
registration + consumption, rollback when minimum output fails, caller/trader
binding, exact pre-registration idempotency, conflicting pre-registration, and
trusted-hook configuration. The frontend readiness tests also verify that a
legacy router cannot enable signing or execution.

No deployment or transaction broadcast is authorized by this decision.

## Wallet UX

The preparation action obtains the existing cached SIWE session (prompting for a wallet message signature only when no valid session exists) and requests the backend-signed EIP-712 policy. It does not submit an on-chain registration transaction. The execute action submits one transaction to `executeSwapWithPolicy`.

ERC-20 approval remains a separate prerequisite when allowance is insufficient. It can be a one-time setup transaction; it is not hidden or silently bundled. Permit2/native permit support is a separate future change.
