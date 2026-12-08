# Atomic Sepolia migration runbook

## Status

Preparation only. The atomic router, authorization stack, and replacement hook are implemented on `feat/atomic-policy-swap`, and CI passes. They have **not** been deployed to Sepolia. No transaction has been broadcast by this runbook.

This runbook deliberately separates deployment, pool initialization, liquidity provisioning, application configuration, and live swap testing. Do not enable policy signing or execution until every gate below passes.

## 0. Preconditions and secrets

Use the repository branch `feat/atomic-policy-swap` at the reviewed commit. Confirm the working tree is clean and that Foundry tests pass.

The deployment script pins both the deployer and authorized EIP-712 signer to:

```text
0x016B78a30CE176EF0B90c122e8677e13aAB2A815
```

The script defaults `SIGNER_PRIVATE_KEY` to `DEPLOYER_PRIVATE_KEY`. If a separate signer key is used, it must derive the same pinned signer address; otherwise deployment reverts. The deployer needs Sepolia ETH for gas.

Keep private keys in a local, ignored dotenv file or inject them into the shell. Never commit them, put them in a Vite variable, or paste them into chat. Do not change the expected signer/deployer address to bypass a failed check.

Create a local `.env.sepolia` at the repository root (dotenv files are ignored by Git) with:

```bash
SEPOLIA_RPC_URL=<your Sepolia RPC URL>
DEPLOYER_PRIVATE_KEY=0x<deployer private key>
# Optional only when it is a separately managed key for the same pinned address:
# SIGNER_PRIVATE_KEY=0x<authorized signer private key>
```

Load it in the WSL shell:

```bash
set -a
source .env.sepolia
set +a
```

Before any broadcast, independently confirm the active RPC is Sepolia, the derived deployer address is the pinned address, and the deployer has enough Sepolia ETH. Do not print or share the private key.

## 1. Verify source and deployment script without broadcasting

From the repository root:

```bash
git switch feat/atomic-policy-swap
git status --short
forge fmt --check
forge build
forge test -vv
```

Simulate the atomic deployment against Sepolia. This command does not broadcast:

```bash
forge script script/DeploySepolia.s.sol:DeploySepolia \
  --rpc-url "$SEPOLIA_RPC_URL" -vvvv
```

Review the simulation output. It must show the expected deployer and signer, the Sepolia PoolManager, a valid mined CREATE2 hook address, and successful deployment/configuration calls. Stop if any precondition fails.

## 2. Deploy the replacement atomic contract stack

Only after reviewing the simulation and explicitly deciding to deploy, broadcast:

```bash
forge script script/DeploySepolia.s.sol:DeploySepolia \
  --rpc-url "$SEPOLIA_RPC_URL" --broadcast -vvvv
```

Record the addresses printed for:

- `PolicyRegistry`
- `PolicyVerifier`
- `PolicyAuthorization`
- `MEVShieldHook`
- `MEVShieldAtomicRouter`
- authorized signer
- CREATE2 salt

The PoolManager remains the configured Sepolia v4 PoolManager. Do not reuse the old router, authorization, verifier, registry, or hook addresses. The old hook trusts the legacy router and cannot be repointed.

After broadcast, verify deployed bytecode and the following on-chain links using read-only calls:

- Atomic router `poolManager()` equals the configured Sepolia PoolManager.
- Atomic router `policyAuthorization()` equals the new authorization.
- Atomic router `trustedHook()` equals the new hook.
- Hook `poolManager()` equals the configured PoolManager.
- Hook `authorization()` equals the new authorization.
- Hook `trustedRouter()` equals the new atomic router.
- Authorization `registry()` and `verifier()` equal the new registry and verifier.
- Authorization `authorizedHook()` equals the new hook.
- Registry `authorizedRegistrar()` and `authorizedConsumer()` equal the new authorization.
- Verifier `authorizedSigner()` equals the pinned signer.
- Hook address has only the required BEFORE_SWAP permission bits.

Do not continue if a link is missing or mismatched.

## 3. Derive the replacement pool ID

The replacement pool uses the existing Sepolia test USDC and WETH currencies, fee 3000, tick spacing 60, and the **new hook address**:

- currency0: `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (USDC)
- currency1: `0xfff9976782d46cc05630d1f6ebab18b2324d6b14` (WETH)
- fee: `3000`
- tick spacing: `60`
- hooks: the newly deployed hook

Derive the pool ID from the exact tuple with Foundry:

```bash
POOL_ID=$(cast keccak "$(cast abi-encode \
  'f((address,address,uint24,int24,address))' \
  '(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238,0xfff9976782d46cc05630d1f6ebab18b2324d6b14,3000,60,<NEW_HOOK_ADDRESS>)')")
echo "$POOL_ID"
```

Replace `<NEW_HOOK_ADDRESS>` with the exact deployed hook address. Verify the result independently against the pool ID emitted by a script or a second implementation. Do not use the old pool ID.

## 4. Run the read-only migration preflight

Export the addresses from the deployment output:

```bash
export ROUTER_ADDRESS=<NEW_ATOMIC_ROUTER>
export HOOK_ADDRESS=<NEW_HOOK>
export POLICY_AUTHORIZATION_ADDRESS=<NEW_AUTHORIZATION>
export POLICY_REGISTRY_ADDRESS=<NEW_REGISTRY>
export POLICY_VERIFIER_ADDRESS=<NEW_VERIFIER>
export EXPECTED_AUTHORIZED_SIGNER=0x016B78a30CE176EF0B90c122e8677e13aAB2A815
export EXPECTED_POOL_ID=<NEW_POOL_ID>
```

Run:

```bash
forge script script/PreflightSepoliaMigration.s.sol:PreflightSepoliaMigration \
  --rpc-url "$SEPOLIA_RPC_URL" -vvvv
```

This script is read-only. Before pool initialization it is expected to report the pool as not executable; the contract links and hook permission checks should pass. It must not report a configuration or wiring mismatch.

## 5. Choose and initialize the new pool price

The initial price is an economic input, not a value to guess. Agree the initial USDC/WETH price with the liquidity provider and independently calculate the raw `sqrtPriceX96` for the pool's currency order (USDC is currency0; WETH is currency1). The pool price is the raw-unit ratio:

```text
raw WETH per USDC = (sqrtPriceX96 / 2^96)^2
human WETH per USDC = raw ratio / 1e12
human USDC per WETH = reciprocal
```

Set the deployment addresses and chosen price:

```bash
export ROUTER_ADDRESS=<NEW_ATOMIC_ROUTER>
export HOOK_ADDRESS=<NEW_HOOK>
export POLICY_AUTHORIZATION=<NEW_AUTHORIZATION>
export POLICY_REGISTRY=<NEW_REGISTRY>
export POLICY_VERIFIER=<NEW_VERIFIER>
export EXPECTED_POOL_ID=<NEW_POOL_ID>
export POOL_INITIAL_SQRT_PRICE_X96=<OWNER_APPROVED_INTEGER>
```

Simulate initialization first:

```bash
forge script script/InitializeSepoliaProtectedPool.s.sol:InitializeSepoliaProtectedPool \
  --rpc-url "$SEPOLIA_RPC_URL" -vvvv
```

Check the implied tick and independently validate the human-unit price and direction. Only then, after explicit approval from the pool owner, broadcast initialization:

```bash
forge script script/InitializeSepoliaProtectedPool.s.sol:InitializeSepoliaProtectedPool \
  --rpc-url "$SEPOLIA_RPC_URL" --broadcast -vvvv
```

Initialization creates the pool state but **does not add liquidity**.

## 6. Plan and add liquidity

The existing `script/PrepareSepoliaPool.s.sol` supports a dynamic `HOOK_ADDRESS` and `EXPECTED_POOL_ID`; it also checks the replacement pool key. Its `run()` path is read-only. It requires:

- `POOL_SETUP_STAGE=liquidity`
- `POOL_INITIAL_SQRT_PRICE_X96`
- `POOL_LP_OWNER` and `POOL_POSITION_RECIPIENT`
- aligned `POOL_TICK_LOWER` and `POOL_TICK_UPPER` that contain the current tick
- `POOL_LIQUIDITY`
- `POOL_AMOUNT0_MAX` (USDC raw 6-decimal units)
- `POOL_AMOUNT1_MAX` (WETH raw 18-decimal units)
- `POOL_POSITION_DEADLINE` (within 30 minutes)

The script validates USDC/WETH balances, ERC-20 approvals to Permit2, Permit2 allowances to the Uniswap v4 PositionManager, and the PositionManager/Permit2 code hashes. The LP owner must decide the amounts, range, and recipient. Do not infer these values from the old pool.

Run the read-only plan:

```bash
export POOL_SETUP_STAGE=liquidity
forge script script/PrepareSepoliaPool.s.sol:PrepareSepoliaPool \
  --rpc-url "$SEPOLIA_RPC_URL" -vvvv
```

Review the exact token maxima, tick range, liquidity, recipient, deadline, and calldata. If approvals are missing, the LP owner must separately approve only the intended amounts and review each wallet prompt.

The script's explicit execution path requires `POOL_SETUP_EXECUTE=true` and a deployer key whose address equals `POOL_LP_OWNER`. After the LP owner reviews and approves the plan, set that flag locally and execute:

```bash
export POOL_SETUP_EXECUTE=true
forge script script/PrepareSepoliaPool.s.sol:PrepareSepoliaPool \
  --sig "executeLiquidity()" --rpc-url "$SEPOLIA_RPC_URL" --broadcast -vvvv
```

This is a separate liquidity-provider transaction, not part of the user swap flow.

## 7. Verify the new pool and migration wiring

Re-run the read-only preflight with the new addresses and pool ID:

```bash
forge script script/PreflightSepoliaMigration.s.sol:PreflightSepoliaMigration \
  --rpc-url "$SEPOLIA_RPC_URL" -vvvv
```

Require all of the following:

- Contract configuration and deployment links are consistent.
- Hook permission bits are correct.
- Router price-limit getter is available and equals 600 ticks.
- Derived pool ID matches `EXPECTED_POOL_ID`.
- Pool state is readable and initialized.
- Active liquidity is greater than zero.

Then run the relevant Sepolia fork tests against the replacement deployment and inspect actual deployed bytecode. A successful deployment transaction alone is not sufficient verification.

## 8. Configure the backend only after the preflight passes

Keep policy signing disabled until Steps 1–7 pass and the backend has been tested against the new deployment.

Set the following Railway/backend variables consistently:

```text
CHAIN_ID=11155111
MEVSHIELD_V2_DEPLOYMENT_VERIFIED=true
MEVSHIELD_V2_POLICY_ENABLED=true
MEVSHIELD_SEPOLIA_SIGNER_ADDRESS=<PINNED_SIGNER>
MEVSHIELD_SEPOLIA_VERIFIER_ADDRESS=<NEW_VERIFIER>
MEVSHIELD_SEPOLIA_ROUTER_ADDRESS=<NEW_ATOMIC_ROUTER>
MEVSHIELD_SEPOLIA_REGISTRY_ADDRESS=<NEW_REGISTRY>
MEVSHIELD_SEPOLIA_AUTHORIZATION_ADDRESS=<NEW_AUTHORIZATION>
MEVSHIELD_SEPOLIA_HOOK_ADDRESS=<NEW_HOOK>
MEVSHIELD_SEPOLIA_POOL_ID=<NEW_POOL_ID>
PROTECTED_POOL_CURRENCY0=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238
PROTECTED_POOL_CURRENCY1=0xfff9976782d46cc05630d1f6ebab18b2324d6b14
PROTECTED_POOL_FEE=3000
PROTECTED_POOL_TICK_SPACING=60
PROTECTED_POOL_HOOK=<NEW_HOOK>
PROTECTED_POOL_ID=<NEW_POOL_ID>
POLICY_VERIFIER_ADDRESS=<NEW_VERIFIER>
VERIFIER_ADDRESS=<NEW_VERIFIER>
POLICY_VERIFIER=<NEW_VERIFIER>
POLICY_REGISTRY_ADDRESS=<NEW_REGISTRY>
POLICY_REGISTRY=<NEW_REGISTRY>
POLICY_AUTHORIZATION_ADDRESS=<NEW_AUTHORIZATION>
POLICY_AUTHORIZATION=<NEW_AUTHORIZATION>
HOOK_ADDRESS=<NEW_HOOK>
MEVSHIELD_HOOK_ADDRESS=<NEW_HOOK>
ROUTER_ADDRESS=<NEW_ATOMIC_ROUTER>
MEVSHIELD_ROUTER=<NEW_ATOMIC_ROUTER>
SIGNER_PRIVATE_KEY=<SECRET_FOR_PINNED_SIGNER>
SEPOLIA_RPC_URL=<BACKEND_RPC_URL>
```

The aliases must agree exactly (case-insensitive for addresses). Keep `MEVSHIELD_SEPOLIA_DEMO_ENABLED=false`. Use a production secret store for `SIGNER_PRIVATE_KEY`; never put it in Git or frontend configuration. Ensure the backend has its required production Redis configuration and exact Vercel origin for CORS.

Start with policy signing disabled, run backend health and risk-preview checks, then verify the backend reads the new pool and constructs a policy for the new pool ID. Only enable `MEVSHIELD_V2_POLICY_ENABLED=true` after the backend signing path and EIP-712 domain are confirmed against the new verifier.

## 9. Configure the frontend only after backend verification

Set these Vercel build variables and redeploy:

```text
VITE_CHAIN_ID=11155111
VITE_RPC_URL=<BROWSER_REACHABLE_SEPOLIA_RPC>
VITE_API_URL=<RAILWAY_HTTPS_URL>
VITE_POOL_MANAGER_ADDRESS=0xE03A1074c86CFeDd5C142C4F04F1a1536e203543
VITE_POLICY_REGISTRY_ADDRESS=<NEW_REGISTRY>
VITE_POLICY_VERIFIER_ADDRESS=<NEW_VERIFIER>
VITE_POLICY_AUTHORIZATION_ADDRESS=<NEW_AUTHORIZATION>
VITE_MEVSHIELD_HOOK_ADDRESS=<NEW_HOOK>
VITE_MEVSHIELD_ROUTER_ADDRESS=<NEW_ATOMIC_ROUTER>
VITE_AUTHORIZED_SIGNER_ADDRESS=<PINNED_SIGNER>
VITE_TOKEN0_ADDRESS=0xfff9976782d46cc05630d1f6ebab18b2324d6b14
VITE_TOKEN1_ADDRESS=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238
VITE_MINIMUM_OUTPUT_V2_DEPLOYMENT_VERIFIED=true
VITE_READ_ONLY_DEMO_MODE=false
VITE_SEPOLIA_DEMO_MODE=false
```

The frontend computes the pool ID from the sorted currency addresses and configured hook. Confirm it matches the preflight's new pool ID. The app independently checks the atomic router's authorization and trusted-hook getters plus the hook's trusted-router getter. If those checks fail, keep signing/execution disabled.

## 10. End-to-end acceptance test

Use a funded test wallet and a small, explicitly approved Sepolia test amount. Test in this order:

1. Connect wallet; confirm chain is Sepolia and the displayed pool ID matches the new deployment.
2. Run **Check Risk**. It must not request a wallet signature or submit a transaction.
3. Review the risk output and quote expiry.
4. Select **Protect & Execute Swap**. If SIWE has no valid cached session, expect one wallet message-signature prompt; this is authentication, not a transaction.
5. Confirm the backend returns a valid EIP-712 policy for the exact trader, pool ID, direction, amount, price limit, minimum output, nonce, and expiry.
6. If allowance is insufficient, expect a separate ERC-20 approval transaction. The app must not silently approve.
7. With allowance sufficient, confirm there is exactly one on-chain transaction for `executeSwapWithPolicy`.
8. Inspect the transaction trace/events: policy registration, hook validation/consumption, swap, settlement, and minimum-output enforcement must occur atomically.
9. Verify a failed minimum-output condition reverts the entire transaction, leaving no registered policy or consumed nonce.
10. Verify replay, mismatched trader, wrong pool, and expired policy attempts fail.

The UX target is one risk-check click followed by one protected-execution click. A first-time SIWE message signature and a required token approval are separate prerequisites; do not describe the flow as zero prompts.

## Rollback and safety

- Do not point the UI or backend at a partial deployment.
- Do not set either verification flag to true until the matching deployment and pool pass the checks above.
- Do not reuse the old pool ID or old hook.
- If any contract link, pool price, liquidity, EIP-712 signer/domain, or end-to-end test fails, leave policy signing disabled and restore the read-only frontend configuration.
- This is an experimental testnet deployment, not an independent security audit or production approval.
