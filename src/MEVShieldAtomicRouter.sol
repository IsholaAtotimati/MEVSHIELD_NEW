// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";

import {MEVShieldRouter} from "./MEVShieldRouter.sol";
import {PolicyAuthorization} from "./PolicyAuthorization.sol";
import {PolicyVerifier} from "./PolicyVerifier.sol";
import {MEVShieldHook} from "./MEVShieldHook.sol";

/// @title MEVShieldAtomicRouter
/// @notice Registers a backend-signed policy and executes its protected swap
///         in one EVM transaction. Any later revert rolls registration back.
contract MEVShieldAtomicRouter is MEVShieldRouter {
    using PoolIdLibrary for PoolKey;

    PolicyAuthorization public immutable policyAuthorization;
    address public immutable owner;
    address public trustedHook;

    error InvalidAuthorization();
    error HookAlreadyConfigured();
    error InvalidHook();

    constructor(IPoolManager poolManager_, PolicyAuthorization authorization_) MEVShieldRouter(poolManager_) {
        if (address(authorization_) == address(0) || address(authorization_).code.length == 0) {
            revert InvalidAuthorization();
        }
        policyAuthorization = authorization_;
        owner = msg.sender;
    }

    /// @notice Bind this router to the one hook deployed with it.
    /// @dev Must be configured once after CREATE2 hook deployment and before pool use.
    function setTrustedHook(address hook) external {
        if (msg.sender != owner) revert Unauthorized();
        if (trustedHook != address(0)) revert HookAlreadyConfigured();
        if (hook == address(0) || hook.code.length == 0) revert InvalidHook();

        MEVShieldHook hookContract = MEVShieldHook(hook);
        if (
            hookContract.trustedRouter() != address(this)
                || address(hookContract.authorization()) != address(policyAuthorization)
                || hookContract.authorization().authorizedHook() != hook
                || address(hookContract.poolManager()) != address(poolManager)
        ) revert InvalidHook();

        trustedHook = hook;
    }

    /// @notice Register the signed policy and execute the matching swap atomically.
    /// @dev The caller must be the signed trader and the output recipient.
    /// @param key Uniswap v4 pool key.
    /// @param params Exact swap parameters signed by the policy.
    /// @param hookData ABI-encoded (Policy, signature, estimatedLoss, estimatedFee).
    /// @param recipient Must equal msg.sender.
    function executeSwapWithPolicy(
        PoolKey calldata key,
        IPoolManager.SwapParams calldata params,
        bytes calldata hookData,
        address recipient
    ) external payable returns (BalanceDelta delta) {
        if (recipient == address(0) || recipient != msg.sender) revert InvalidRecipient();
        if (trustedHook == address(0) || address(key.hooks) != trustedHook) revert InvalidHook();

        (Policy memory policy, bytes memory signature,,) = abi.decode(hookData, (Policy, bytes, uint256, uint256));

        if (policy.trader != msg.sender) revert UnauthorizedTrader();
        if (
            policy.poolId != PoolId.unwrap(key.toId()) || policy.zeroForOne != params.zeroForOne
                || policy.amountSpecified != params.amountSpecified
                || policy.sqrtPriceLimitX96 != params.sqrtPriceLimitX96 || policy.minAmountOut == 0
        ) {
            revert InvalidMinimumOutput();
        }

        PolicyVerifier.Policy memory signedPolicy = PolicyVerifier.Policy({
            poolId: policy.poolId,
            trader: policy.trader,
            nonce: policy.nonce,
            expiry: policy.expiry,
            maxLoss: policy.maxLoss,
            maxFee: policy.maxFee,
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96,
            minAmountOut: policy.minAmountOut
        });

        // This call verifies the EIP-712 signature and registers the policy.
        // The subsequent swap consumes it in the hook. Both state transitions
        // are reverted if any later operation in this transaction fails.
        policyAuthorization.registerPolicyForExecution(signedPolicy, signature);

        return _executeSwap(key, params, hookData, recipient, msg.sender, msg.value);
    }
}
