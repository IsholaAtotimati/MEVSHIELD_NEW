# MEVShield
### Programmable Execution Protection for DeFi

MEVShield is an experimental execution-protection infrastructure for EVM-based decentralized exchanges, built around **Uniswap v4 Hooks**.

It combines deterministic pre-trade risk assessment, EIP-712-compatible signed execution policies, and on-chain enforcement to give users and applications greater control over swap execution.

Rather than relying exclusively on frontend warnings or estimated slippage, MEVShield connects user-defined execution constraints to cryptographically authorized swap requests and validates applicable conditions during execution.

**Core technologies:** Solidity · Foundry · Uniswap v4 · TypeScript · Node.js · viem · EIP-712

**Project status:** Experimental MVP — testnet development.

> **Important:** MEVShield is experimental software. It does not guarantee protection against all forms of MEV, sandwich attacks, slippage, or financial loss. It has not undergone an independent security audit and should not be used with funds that cannot be afforded to lose.

---

## Table of Contents

- [The Problem](#the-problem)
- [Our Approach](#our-approach)
- [Core Features](#core-features)
- [How It Works](#how-it-works)
- [Architecture](#architecture)
- [Execution Policy](#execution-policy)
- [Risk Assessment](#risk-assessment)
- [Technology Stack](#technology-stack)
- [Repository Structure](#repository-structure)
- [Getting Started](#getting-started)
- [Environment Configuration](#environment-configuration)
- [Development and Testing](#development-and-testing)
- [Security Model](#security-model)
- [Known Limitations](#known-limitations)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Responsible Disclosure](#responsible-disclosure)
- [License](#license)

---

## The Problem

Decentralized exchanges allow users to trade directly through smart contracts. However, transactions submitted to public blockchains can be exposed to changing pool conditions, adverse execution, transaction ordering, and other MEV-related risks.

Common challenges include:

- **Uncertain execution:** The actual swap result can differ from the result a trader expects.
- **Adverse price movement:** Pool prices may change before or during transaction execution.
- **Transaction ordering:** Searchers and other participants may influence transaction ordering.
- **Limited execution controls:** Swap interfaces may not expose comprehensive, application-enforced execution policies.
- **Fragmented risk management:** Risk assessment, transaction authorization, and on-chain execution are often implemented separately.

A quote or frontend warning alone cannot guarantee that a swap executes under the conditions a user expects.

MEVShield explores a different approach: connect pre-trade risk assessment with explicitly authorized execution conditions that can be checked on-chain.

## Our Approach

MEVShield introduces a policy-controlled swap execution flow:

1. Assess a proposed swap before execution.
2. Calculate a deterministic risk estimate.
3. Construct a structured execution policy.
4. Authorize the policy using cryptographic signing.
5. Verify the policy and authorization on-chain.
6. Execute through a router integrated with Uniswap v4.
7. Reject execution when an enforced condition is violated.

The objective is to make execution constraints explicit and verifiable rather than relying solely on interface warnings.

**Design principle: Assess before execution. Authorize explicitly. Enforce on-chain.**

---

## Core Features

### 1. Deterministic pre-trade risk assessment

The backend evaluates proposed swap parameters against the current pool state and returns a deterministic price-impact estimate.

The current implementation uses a simplified rule-based model. It is not an AI model, a live-market predictive system, or a guarantee of realized execution cost.

### 2. Cryptographically authorized execution policies

Structured policy data defines the conditions under which a swap is intended to execute.

The authorization workflow uses EIP-712-compatible structured signing and supporting verification components.

### 3. Uniswap v4 Hook integration

The Solidity contracts integrate with the Uniswap v4 `PoolManager` and use a custom hook to participate in swap execution.

### 4. Price-limit validation

The router validates requested swap price limits before calling the pool manager.

It also restricts the distance between the current tick and the requested price-limit tick. The current implementation uses a source-level constant of 600 ticks.

### 5. Minimum-output enforcement

The router checks whether the swap output satisfies the minimum-output condition encoded in the execution policy.

### 6. Policy authorization and replay controls

The policy-related contracts support authorization, validation, expiry, and policy-use controls.

### 7. Execution observability

Transaction receipts, swap events, policy checks, and execution results can be used to investigate the protected execution path.

---

## How It Works

The following diagram represents the intended architecture and execution flow.

```text
                  USER / DAPP
                      |
                      v
               Submit Swap Request
                      |
                      v
                MEVShield Backend
                      |
             +--------+--------+
             |                 |
             v                 v
       Risk Assessment   Policy Construction
             |                 |
             +--------+--------+
                      |
                      v
              Policy Authorization
                      |
                      v
                MEVShield Router
                      |
                      v
              PoolManager.unlock()
                      |
                      v
             Router Unlock Callback
                      |
                      v
              Validate Price Limit
                      |
                      v
               PoolManager.swap()
                      |
                      v
                MEVShield Hook
                      |
                      v
           Policy / Authorization Checks
                      |
                +-----+-----+
                |           |
                v           v
              Reject     Continue
                            |
                            v
                   Minimum Output Check
                            |
                            v
                    Settle / Take Tokens
                            |
                            v
                     Transaction Result
```

The exact validation sequence depends on the implementation and execution path. The diagram describes the intended system architecture; it is not evidence that every component has been verified in a live deployment.

### Execution lifecycle

**Step 1 — Submit a swap request**

The application submits the proposed pool, swap direction, and amount.

**Step 2 — Assess execution risk**

The backend evaluates the request using its current deterministic risk-assessment logic.

**Step 3 — Construct an execution policy**

The policy contains relevant execution parameters, including the pool, trader, nonce, expiry, risk constraints, swap direction, amount, price limit, and minimum output.

**Step 4 — Authorize the policy**

The applicable signing and verification components establish whether the policy has valid authorization.

**Step 5 — Submit through the router**

The router processes the protected swap request and interacts with the Uniswap v4 pool manager.

**Step 6 — Validate execution conditions**

The hook and router enforce their respective authorization and execution checks.

**Step 7 — Settle or revert**

If the transaction completes successfully, the router settles the required token balances and delivers the output.

If an enforced condition fails and the transaction reverts, the transaction's state changes are reverted atomically.

---

## Architecture

MEVShield is organized into three primary layers.

### 1. Application layer

The frontend provides the user-facing workflow for entering swap details, reviewing risk information, and interacting with the backend and wallet.

Responsibilities:

- Collect swap parameters.
- Request risk assessments.
- Display policy and execution status.
- Connect to an EVM-compatible wallet.
- Submit supported contract interactions.
- Display transaction results.

### 2. Backend layer

The backend supports risk assessment, policy construction, signing-related workflows, and execution diagnostics.

Responsibilities:

- Validate incoming requests.
- Calculate deterministic risk estimates.
- Construct policy data.
- Support policy signing and signature verification.
- Expose API endpoints to the frontend.
- Support execution monitoring and diagnostics.

The backend's risk assessment is not itself a security guarantee. Security-critical execution conditions must be enforced by the appropriate on-chain components.

### 3. Smart-contract layer

The smart-contract system connects authorized execution policies to Uniswap v4 swap execution.

| Contract | Responsibility |
|---|---|
| `MEVShieldRouter` | Coordinates protected swaps, price-limit validation, minimum-output enforcement, and settlement. |
| `MEVShieldHook` | Participates in Uniswap v4 swap execution and enforces applicable policy checks. |
| `PolicyAuthorization` | Supports policy authorization and consumption controls. |
| `PolicyVerifier` | Supports policy and signature verification. |
| `PolicyRegistry` | Stores and validates policy-related state. |

The contracts work together. No individual component should be assumed to provide complete protection in isolation.

---

## Execution Policy

A MEVShield policy binds authorization to specific swap conditions.

The current router policy structure includes:

| Field | Purpose |
|---|---|
| `poolId` | Identifies the intended Uniswap v4 pool. |
| `trader` | Identifies the trader associated with the policy. |
| `nonce` | Supports replay protection and policy-use tracking. |
| `expiry` | Defines when the policy expires. |
| `maxLoss` | Defines the maximum loss estimate accepted by the current hook check. |
| `maxFee` | Defines the maximum fee estimate accepted by the current hook check. |
| `zeroForOne` | Specifies the swap direction. |
| `amountSpecified` | Binds the policy to the requested swap amount. |
| `sqrtPriceLimitX96` | Specifies the requested price boundary. |
| `minAmountOut` | Specifies the minimum acceptable output amount. |

The policy is intended to bind authorization to the actual execution request. A mismatch between the policy and submitted swap parameters must not be treated as valid authorization.

### Important enforcement boundary

The current implementation has an important limitation:

- `maxLoss` and `maxFee` are compared against caller-supplied estimate values received through `hookData`.
- These checks constrain what the caller asserts; they do not independently measure the realized loss or fee.
- The router performs the realized minimum-output check.
- The router also enforces the price-limit tick-distance restriction.

This distinction matters. The current implementation should not be described as independently enforcing realized loss and fee caps.

The enforcement boundary is documented in:

`docs/reviews/2026-10-28-code-review.md`

The exact EIP-712 domain, nonce lifecycle, expiry behavior, and authorization rules should be confirmed against the current contract implementations before production integration.

---

## Risk Assessment

The backend estimates price impact using the current pool state for the proposed trade size.

It reads:

- `sqrtPriceX96`
- Active pool liquidity
- Swap fee

The current model uses active liquidity as a simplified constant-product depth proxy.

**The current risk engine does not:**

- Read the mempool.
- Detect sandwich attacks.
- Predict future execution conditions.
- Use an AI model.
- Guarantee realized execution cost.

### Current calculation

Let:

- `amount` = absolute value of `amountSpecified`
- `zeroForOne` = swap direction
- `L` = active liquidity
- `sqrtP` = `sqrtPriceX96`

The current calculation follows this structure:

```text
fee          = amount * feePips / 1_000_000
amountIn     = amount - fee
estimatedFee = fee

zeroForOne:
  nextSqrt = ceil(L * 2^96 * sqrtP /
                  (L * 2^96 + amountIn * sqrtP))

  amountOut = L * (sqrtP - nextSqrt) / 2^96

  outputValueInInput =
      amountOut * 2^96 / sqrtP * 2^96 / sqrtP

oneForZero:
  nextSqrt = sqrtP + amountIn * 2^96 / L

  amountOut =
      L * 2^96 * (nextSqrt - sqrtP) /
      (nextSqrt * sqrtP)

  outputValueInInput =
      amountOut * sqrtP / 2^96 * sqrtP / 2^96

estimatedLoss = amountIn - outputValueInInput
lossBps       = estimatedLoss * 10_000 / amount
maxLoss       = estimatedLoss * 2
maxFee        = estimatedFee * 2
```

`estimatedLoss` represents the shortfall versus selling the post-fee input at the spot price without price curvature.

The swap fee is represented separately as `estimatedFee`. Integer division rounds the output value down.

### Risk classification

| Loss in basis points | Risk level |
|---|---|
| `<= 10` | LOW |
| `<= 50` | MEDIUM |
| `> 50` | HIGH |

If active liquidity cannot support the trade, including when there is no liquidity, the input exhausts the virtual reserve, the next price leaves Uniswap tick bounds, or the quote rounds to zero output, the backend assigns the full input amount as `estimatedLoss` and classifies the result as HIGH.

A failed pool read returns an error. The server does not fall back to an arbitrary `amount / 1000` estimate.

Both `/risk-preview` and `/policy` use this risk-assessment function.

### Risk model limitations

The current model assumes active liquidity remains available for the entire trade.

It does not walk neighboring ticks. Therefore, a swap that moves outside the current liquidity range can cost more than the estimate.

It also does not account for:

- Other transactions executing before the swap.
- Gas costs.
- Future liquidity changes.
- Whether a minimum-output condition will cause the transaction to revert.
- Actual realized loss independently measured by the hook.

The current `maxLoss` and `maxFee` values are twice their corresponding estimates. The hook compares the signed caps against caller-supplied values in `hookData`; it does not measure the realized loss or fee.

---

## Technology Stack

| Layer | Technologies |
|---|---|
| Smart contracts | Solidity |
| Development and testing | Foundry, Forge |
| DEX integration | Uniswap v4 |
| Backend | Node.js, TypeScript |
| Frontend | React, TypeScript, Vite |
| Wallet and contract interaction | viem |
| Cryptographic authorization | EIP-712-compatible structured signing and verification |
| Development environment | Git, Linux/WSL, npm |

Exact dependency versions are defined by the repository's Foundry configuration and package lockfiles.

---

## Repository Structure

The repository contains the following major components:

```text
MEVSHIELD_NEW/
├── src/
│   ├── MEVShieldHook.sol
│   ├── MEVShieldRouter.sol
│   ├── PolicyAuthorization.sol
│   ├── PolicyRegistry.sol
│   └── PolicyVerifier.sol
│
├── test/
│   ├── MEVShieldHook.t.sol
│   ├── MEVShieldIntegration.t.sol
│   ├── PolicyAuthorization.t.sol
│   ├── PolicyRegistry.t.sol
│   ├── PolicyVerifier.t.sol
│   └── SepoliaForkCurrentPoolQuote.t.sol
│
├── script/
│   └── deployment and setup scripts
│
├── backend/
│   ├── src/
│   │   ├── risk/
│   │   ├── policy/
│   │   ├── signer/
│   │   └── monitor/
│   └── package.json
│
├── frontend/
│   ├── src/
│   └── package.json
│
├── foundry.toml
└── README.md
```

This is a high-level representation. Individual files and directories may change during development.

---

## Getting Started

### Prerequisites

Install:

- Git
- Node.js and npm
- Foundry (`forge`, `cast`, and `anvil`)
- An EVM-compatible wallet for testnet interaction
- RPC access to the intended network

### 1. Clone the repository

```bash
git clone https://github.com/IsholaAtotimati/MEVSHIELD_NEW.git

cd MEVSHIELD_NEW
```

### 2. Install smart-contract dependencies and build

```bash
forge install
forge build
```

If dependencies are already managed in the repository, follow the existing Foundry configuration rather than reinstalling them unnecessarily.

### 3. Install backend dependencies

```bash
cd backend
npm install
```

Use the scripts defined in `backend/package.json` to run the backend.

### 4. Install frontend dependencies

```bash
cd ../frontend
npm install
```

Use the scripts defined in `frontend/package.json` to run and build the frontend.

### 5. Configure environment variables

Create local environment files using the provided examples:

- Backend: `backend/.env.example`
- Frontend: `frontend/.env.example`

Configure the required RPC endpoints, contract addresses, and application settings for the intended test environment.

**Never commit private keys, API secrets, signing keys, or populated environment files.**

### 6. Run the components

Start the backend and frontend using their respective package scripts.

Confirm that:

- The frontend connects to the correct backend.
- The configured contract addresses belong to the intended network.
- The router, hook, and policy contracts use consistent addresses.
- The application is not accidentally connected to an unintended network.

Do not run deployment, pool initialization, liquidity provisioning, approval, or swap scripts simply to test the installation. Review each script and confirm its network, addresses, assumptions, and intended effects first.

---

## Environment Configuration

MEVShield depends on consistent configuration across the frontend, backend, and smart contracts.

| Configuration | Purpose |
|---|---|
| RPC URL | Connects to the intended EVM network. |
| Chain ID | Helps prevent accidental use of the wrong network. |
| PoolManager address | Identifies the Uniswap v4 execution contract. |
| Hook address | Identifies the MEVShield hook. |
| Router address | Identifies the protected swap router. |
| Authorization address | Identifies the policy authorization component. |
| Registry and verifier addresses | Identify associated policy contracts. |
| Policy feature flag | Controls the relevant policy workflow. |
| Minimum-output verification flag | Controls whether the deployment is recognized as verified for that protection. |

The exact environment-variable names and requirements should be taken from the current environment examples and configuration code.

Before enabling protected execution on a deployed network, verify that all configured addresses belong to the same network and the intended deployment.

A locally compiled contract is not proof that deployed bytecode matches the current source.

---

## Development and Testing

Testing is essential because MEVShield's security depends on interactions among the router, hook, policy contracts, and pool manager.

### Build contracts

```bash
forge build
```

### Run smart-contract tests

```bash
forge test -vv
```

### Run integration tests

```bash
forge test --match-path test/MEVShieldIntegration.t.sol -vv
```

### Run targeted price-limit tests

```bash
forge test \
  --match-path test/MEVShieldIntegration.t.sol \
  --match-test 'test_RouterRejectsPriceLimitBeyondTickDistanceZeroForOne|test_RouterRejectsPriceLimitBeyondTickDistanceOneForZero|test_RouterRejectsPriceLimitEqualToCurrentPrice' \
  -vv
```

### Test areas

The repository's documented test areas include:

- Valid and invalid policy authorization.
- Expired policies and nonce/replay handling.
- Pool ID and swap-parameter mismatches.
- Invalid and excessively distant price limits.
- Minimum-output violations.
- Invalid callers and recipients.
- Token settlement and output delivery.
- Unexpected native ETH and refund behavior.
- Hook permission and pool configuration assumptions.
- End-to-end execution in controlled local or forked environments.

Run the tests locally and inspect their output before reporting a passing test count.

### Fork testing

Fork tests help evaluate interactions with a deployed protocol at a selected block.

Their results depend on RPC availability and the state of the selected pool.

A passing fork test does not prove that:

- A current live pool has adequate liquidity.
- A deployed contract matches the local source.
- Future transactions will execute successfully.
- All possible adversarial conditions have been tested.

### Deployment verification

Before enabling protected execution on a deployed network, verify:

1. Deployed runtime bytecode matches the intended build.
2. Constructor arguments and immutable dependencies are correct.
3. Hook permissions and pool key are correct.
4. Authorization, registry, and verifier components are configured correctly.
5. Signed policies match executed swap parameters.
6. Price limits and minimum output are enforced.
7. Settlement and token balances behave as expected.
8. End-to-end tests pass against a suitable, independently verified test environment.

### Sepolia pool initialization planning

The script:

`script/PlanCurrentSepoliaPoolInitialization.s.sol`

provides a read-only initialization plan. It validates the approved current Sepolia pool key, confirms that the hook points to the expected PoolManager, and prints initialization calldata without sending a transaction.

It requires an explicit `POOL_INITIAL_SQRT_PRICE_X96` value. It does not choose a price or create a liquidity plan.

Run it against an approved Sepolia RPC endpoint without `--broadcast`:

```bash
POOL_INITIAL_SQRT_PRICE_X96=<owner-approved-integer> \
forge script script/PlanCurrentSepoliaPoolInitialization.s.sol:PlanCurrentSepoliaPoolInitialization \
  --rpc-url "$SEPOLIA_RPC_URL"
```

For currency0 USDC (6 decimals) and currency1 WETH (18 decimals), Uniswap v4 interprets the pool price as the raw-unit ratio:

```text
raw WETH per USDC =
    (sqrtPriceX96 / 2^96)^2

human WETH per USDC =
    raw WETH per USDC / 10^12

human USDC per WETH =
    1 / human WETH per USDC
```

Independently calculate the value from the exact integer `sqrtPriceX96` using arbitrary-precision arithmetic. Compare the human-unit quote against an owner-approved independent reference price and verify the quote direction.

Do not infer a price from the pool ID or previous scripts.

The initialization tick is obtained from:

`TickMath.getTickAtSqrtPrice(sqrtPriceX96)`

A later liquidity range must be chosen explicitly. Both boundaries must be multiples of the pool's 60-tick spacing, with:

```text
tickLower <= currentTick < tickUpper
```

For negative ticks, round the lower boundary down toward negative infinity, not toward zero.

Do not prepare a liquidity plan until the LP owner and recipient are supplied and read-only checks confirm their token balances, ERC-20 approvals to Permit2, Permit2 allowances to the PositionManager, and the PositionManager/Permit2 addresses, code presence, and approved code hashes.

The initialization planner intentionally does not inspect or print those owner-specific values.

---

## Security Model

MEVShield is designed to enforce explicit execution conditions. It does not eliminate every possible source of execution risk.

### Security principles

**Fail closed**

Invalid authorization or violated execution conditions should reject the protected swap.

**Bind authorization to intent**

The authorized policy should match the intended pool and swap parameters.

**Validate on-chain**

Backend calculations and frontend warnings must not replace contract-level enforcement of security-critical constraints.

**Limit execution parameters**

Price limits and minimum-output constraints help prevent execution outside explicitly defined boundaries.

**Preserve atomicity**

A reverting transaction must not leave partial swap state changes committed.

**Verify deployments**

Deployed bytecode, constructor configuration, hook permissions, and policy components must be verified rather than inferred from local source code.

### Threats the design aims to constrain

Depending on the execution path and verified implementation:

- Execution beyond an accepted price boundary.
- Output below an enforced minimum.
- Unauthorized or mismatched policy use.
- Invalid swap parameters.
- Certain invalid or replayed policy requests.

### Threats not eliminated

MEVShield does not claim to eliminate:

- All sandwich attacks or transaction-ordering manipulation.
- Network congestion, failed transactions, or gas costs.
- Oracle manipulation or incorrect external price information.
- Smart-contract vulnerabilities in dependencies.
- Liquidity shortages and market volatility.
- Compromised signing keys or incorrect authorization configuration.
- Risks from unverified deployments or unsupported pool configurations.

### Audit status

MEVShield is experimental and should not be considered production-audited based on its local test suite.

No completed independent security audit is claimed.

Before handling meaningful user funds, the project requires comprehensive security review, deployment verification, and adversarial testing.

A source review dated 28 October 2026 is recorded in:

`docs/reviews/2026-10-28-code-review.md`

This document records the current enforcement boundary. It is not an independent security audit.

---

## Known Limitations

The current MVP has the following limitations:

1. **Simplified risk model:** The deterministic assessment is not a complete market-aware prediction of loss or MEV exposure.
2. **Quote and simulation requirements:** Reliable execution decisions require validated quotes and transaction simulation.
3. **Testnet dependency:** Successful operation depends on correctly configured contracts and suitable pool state.
4. **Deployment consistency:** Local source and deployed bytecode must be independently matched before relying on a deployment.
5. **Policy rollout controls:** Policy execution and minimum-output verification should remain disabled until their deployment and end-to-end checks are complete.
6. **No production guarantee:** The MVP is not a substitute for an independent audit or a guarantee of profitable or safe swaps.
7. **Loss and fee enforcement boundary:** The hook compares `maxLoss` and `maxFee` against caller-supplied estimates rather than independently measured realized values.
8. **Sepolia pool condition:** The active Sepolia pool used during earlier development encountered an invalid operational price state. It must not be treated as a healthy pool for further swap testing. Use a newly validated, controlled test environment.

---

## Roadmap

### Phase 1 — Reliable execution foundation

- [x] Implement core router, hook, and policy contract architecture.
- [x] Add initial deterministic risk assessment.
- [x] Add price-limit validation to the current router source.
- [x] Add minimum-output enforcement to the current router source.
- [x] Add initial unit and integration tests.
- [ ] Verify intended router bytecode against deployment.
- [ ] Establish a safe, correctly initialized test pool.
- [ ] Complete end-to-end policy-protected swap validation.

### Phase 2 — Stronger risk assessment

- [ ] Integrate a validated quote and simulation path.
- [ ] Improve pool-state and price-impact analysis.
- [ ] Calibrate risk thresholds using documented test scenarios.
- [ ] Compare predicted risk against observed execution results.
- [ ] Improve risk explanations and diagnostic information.

### Phase 3 — Stronger security and observability

- [ ] Conduct an independent smart-contract security review.
- [ ] Expand fuzzing, invariant testing, and adversarial testing.
- [ ] Improve policy lifecycle and replay-protection tests.
- [ ] Add more comprehensive transaction and policy monitoring.
- [ ] Verify deployment reproducibility and runtime bytecode.

### Phase 4 — Broader integration

- [ ] Improve developer integration documentation.
- [ ] Evaluate additional EVM networks and compatible pools.
- [ ] Develop clearer application and wallet integration interfaces.
- [ ] Evaluate additional execution-protection strategies using measurable results.

A completed roadmap item describes development progress, not independent verification of production readiness.

---

## Contributing

Contributions, bug reports, security feedback, and technical discussion are welcome.

A useful contribution should:

1. Explain the problem or proposed improvement.
2. Identify the affected component.
3. Include tests where appropriate.
4. Describe security implications and assumptions.
5. Avoid undocumented changes to deployment or authorization behavior.

For smart-contract changes, run the relevant Foundry tests before opening a pull request.

Development instructions:

- `docs/guides/developing.md`
- `docs/guides/committing.md`
- `docs/runbook/how-to-test.md`

Do not include private keys, credentials, populated `.env` files, or sensitive production data in commits or issue reports.

---

## Responsible Disclosure

If you discover a potential vulnerability, avoid exploiting it against third-party systems or moving funds to demonstrate impact.

Please report the affected contract or component, relevant execution conditions, and a minimal reproducible test case through the project's designated private security-reporting channel.

A public security-reporting contact should be added before the repository is used for a public vulnerability disclosure process.

---

## License

The Solidity files include MIT license identifiers.

Confirm the repository's root license file and dependency licenses before declaring licensing terms for the entire project.

If the project is intended to be MIT-licensed, include the corresponding `LICENSE` file at the repository root.

---

## Project Summary

MEVShield explores a policy-controlled approach to decentralized exchange execution by connecting deterministic pre-trade risk assessment, cryptographically authorized execution policies, and on-chain enforcement.

Its central objective is to make swap execution constraints explicit and verifiable.

The current implementation is an experimental foundation. Its next milestone is to establish a verified deployment and demonstrate a complete policy-protected swap flow in a controlled test environment before enabling broader use.

**Assess before execution. Authorize explicitly. Enforce on-chain.**
