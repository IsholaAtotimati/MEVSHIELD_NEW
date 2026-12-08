// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Deployers} from "../lib/v4-core/test/utils/Deployers.sol";
import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {CustomRevert} from "v4-core/libraries/CustomRevert.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IERC20Minimal} from "v4-core/interfaces/external/IERC20Minimal.sol";
import {BeforeSwapDeltaLibrary} from "v4-core/types/BeforeSwapDelta.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";

import {MEVShieldHook} from "../src/MEVShieldHook.sol";
import {PolicyRegistry} from "../src/PolicyRegistry.sol";
import {PolicyVerifier} from "../src/PolicyVerifier.sol";
import {PolicyAuthorization} from "../src/PolicyAuthorization.sol";
import {MEVShieldRouter} from "../src/MEVShieldRouter.sol";
import {MEVShieldAtomicRouter} from "../src/MEVShieldAtomicRouter.sol";

contract MEVShieldIntegrationTest is Deployers {
    using PoolIdLibrary for PoolKey;

    PolicyRegistry internal registry;
    PolicyVerifier internal verifier;
    PolicyAuthorization internal authorization;
    MEVShieldAtomicRouter internal mevShieldRouter;

    MEVShieldHook internal implementation;
    MEVShieldHook internal hook;

    uint256 internal signerPrivateKey = 0xA11CE;
    address internal signer;

    uint256 internal expiry;

    function setUp() public {
        /*
         * ------------------------------------------------------------
         * 1. Deploy the real v4 PoolManager + test routers
         * ------------------------------------------------------------
         */
        deployFreshManagerAndRouters();

        /*
         * ------------------------------------------------------------
         * 2. Deploy MEVShield authorization stack
         * ------------------------------------------------------------
         */
        registry = new PolicyRegistry();
        registry.setAuthorizedRegistrar(address(this));
        verifier = new PolicyVerifier();
        authorization = new PolicyAuthorization(address(registry), address(verifier));
        mevShieldRouter = new MEVShieldAtomicRouter(manager, authorization);

        signer = vm.addr(signerPrivateKey);

        verifier.setAuthorizedSigner(signer);
        registry.setAuthorizedConsumer(address(authorization));

        /*
         * ------------------------------------------------------------
         * 3. Deploy hook implementation
         *
         * The implementation is deployed normally so its immutable
         * PoolManager + Authorization addresses are embedded correctly.
         * ------------------------------------------------------------
         */
        implementation = new MEVShieldHook(manager, authorization, address(mevShieldRouter));

        /*
         * ------------------------------------------------------------
         * 4. Give the hook a valid BEFORE_SWAP permission address.
         *
         * Uniswap v4 encodes hook permissions in the low bits of the
         * hook address.
         *
         * BEFORE_SWAP_FLAG = 1 << 7 = 0x80
         * ------------------------------------------------------------
         */
        address hookAddress = address(uint160(0x100000 | Hooks.BEFORE_SWAP_FLAG));

        vm.etch(hookAddress, address(implementation).code);

        hook = MEVShieldHook(hookAddress);
        authorization.setAuthorizedHook(hookAddress);
        mevShieldRouter.setTrustedHook(hookAddress);

        /*
         * ------------------------------------------------------------
         * 5. Deploy two test ERC20s and initialize a real pool.
         *
         * The pool has ONLY BEFORE_SWAP enabled, so v4 will call our
         * beforeSwap hook but will not call the reverting afterSwap hook.
         * ------------------------------------------------------------
         */
        deployMintAndApprove2Currencies();

        (key,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(address(hook)), 3000, SQRT_PRICE_1_1);

        expiry = block.timestamp + 1 days;
    }

    function _policy() internal view returns (MEVShieldHook.Policy memory policy) {
        policy = MEVShieldHook.Policy({
            poolId: PoolId.unwrap(key.toId()),
            /*
             * IMPORTANT:
             *
             * PoolSwapTest calls PoolManager.swap().
             * Therefore PoolManager -> Hook sees PoolSwapTest as sender.
             */
            trader: address(swapRouter),
            nonce: 1,
            expiry: expiry,
            maxLoss: 100e6,
            maxFee: 5000,
            zeroForOne: true,
            amountSpecified: -100e6,
            /*
             * 1:1 price limit.
             */
            sqrtPriceLimitX96: MIN_PRICE_LIMIT,
            minAmountOut: 1
        });
    }

    function _routerPolicy() internal view returns (MEVShieldHook.Policy memory policy) {
        policy = MEVShieldHook.Policy({
            poolId: PoolId.unwrap(key.toId()),
            // The policy identifies the original wallet calling the router.
            trader: address(this),
            nonce: 100,
            expiry: expiry,
            maxLoss: 100e6,
            maxFee: 5000,
            zeroForOne: true,
            amountSpecified: -100e6,
            sqrtPriceLimitX96: TickMath.getSqrtPriceAtTick(-500),
            minAmountOut: 1
        });
    }

    function _signPolicy(MEVShieldHook.Policy memory policy) internal view returns (bytes memory signature) {
        bytes32 digest = verifier.hashPolicy(
            PolicyVerifier.Policy({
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
            })
        );

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPrivateKey, digest);

        signature = abi.encodePacked(r, s, v);
    }

    function _hookData() internal returns (bytes memory) {
        MEVShieldHook.Policy memory policy = _policy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory signature = _signPolicy(policy);

        /*
         * Keep actualLoss and actualFee within the signed limits.
         */
        return abi.encode(policy, signature, policy.maxLoss, policy.maxFee);
    }

    function _wrappedHookError(bytes4 innerError) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(hook),
            IHooks.beforeSwap.selector,
            abi.encodeWithSelector(innerError),
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    function test_Integration_RealPoolManagerRejectsDirectExecution() public {
        MEVShieldHook.Policy memory policy = _policy();

        bytes memory signature = _signPolicy(policy);

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        IPoolManager.SwapParams memory params =
            IPoolManager.SwapParams({zeroForOne: true, amountSpecified: -100e6, sqrtPriceLimitX96: MIN_PRICE_LIMIT});

        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);

        vm.expectRevert(_wrappedHookError(MEVShieldHook.UnauthorizedRouter.selector));

        swapRouter.swap(key, params, PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), hookData);

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_ReplayedPolicyFails() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory signature = _signPolicy(policy);
        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        // First execution succeeds and consumes the policy.
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertTrue(registry.isConsumed(policy.trader, policy.nonce));

        // The same signed policy cannot be used again.
        vm.expectRevert();

        mevShieldRouter.executeSwap(key, params, hookData, address(this));
    }

    function test_Integration_WrongPoolPolicyFails() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.poolId = keccak256("wrong-pool");

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        vm.expectRevert(MEVShieldRouter.InvalidMinimumOutput.selector);
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_WrongSwapParametersFail() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified - 100e6,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        vm.expectRevert(MEVShieldRouter.InvalidMinimumOutput.selector);
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_MaxLossExceededFailsWithoutConsumingPolicy() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss + 1, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);

        vm.expectRevert(_wrappedHookError(MEVShieldHook.MaxLossExceeded.selector));
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_MaxFeeExceededFailsWithoutConsumingPolicy() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee + 1);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);

        vm.expectRevert(_wrappedHookError(MEVShieldHook.MaxFeeExceeded.selector));
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_WrongWalletCannotExecutePolicy() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        address attacker = makeAddr("attacker");

        vm.expectRevert(MEVShieldRouter.UnauthorizedTrader.selector);
        vm.prank(attacker);
        mevShieldRouter.executeSwap(key, params, hookData, attacker);

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_RecipientMustBeTheSignedTrader() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );
        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        vm.expectRevert(MEVShieldRouter.InvalidRecipient.selector);
        mevShieldRouter.executeSwap(key, params, hookData, makeAddr("different-recipient"));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_MEVShieldRouterExecutesProtectedSwap() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory signature = _signPolicy(policy);

        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        /*
         * The test contract is the user/payer.
         * The router pulls the input token during PoolManager settlement.
         */
        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);

        assertGt(key.currency0.balanceOf(address(this)), 0);

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        /*
         * Successful execution proves:
         *
         * user
         *   -> MEVShieldRouter
         *   -> PoolManager.unlock()
         *   -> PoolManager.swap()
         *   -> MEVShieldHook
         *   -> PolicyAuthorization
         *   -> PolicyVerifier
         *   -> PolicyRegistry.consumePolicy()
         */
        assertTrue(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_RouterEnforcesMinimumOutputBeforeTakingCurrency0() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.minAmountOut = type(uint128).max;
        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );
        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);
        uint256 outputBefore = key.currency1.balanceOf(address(this));

        vm.expectPartialRevert(MEVShieldRouter.MinimumOutputNotMet.selector);
        mevShieldRouter.executeSwap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: policy.zeroForOne,
                amountSpecified: policy.amountSpecified,
                sqrtPriceLimitX96: policy.sqrtPriceLimitX96
            }),
            hookData,
            address(this)
        );

        assertEq(key.currency1.balanceOf(address(this)), outputBefore);
        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_RouterEnforcesMinimumOutputForReverseDirection() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 101;
        policy.zeroForOne = false;
        policy.amountSpecified = -int256(1e18);
        policy.sqrtPriceLimitX96 = TickMath.getSqrtPriceAtTick(500);
        policy.minAmountOut = 1;
        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );
        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IERC20Minimal(Currency.unwrap(key.currency1)).approve(address(mevShieldRouter), type(uint256).max);
        uint256 outputBefore = key.currency0.balanceOf(address(this));

        mevShieldRouter.executeSwap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: policy.zeroForOne,
                amountSpecified: policy.amountSpecified,
                sqrtPriceLimitX96: policy.sqrtPriceLimitX96
            }),
            hookData,
            address(this)
        );

        assertGt(key.currency0.balanceOf(address(this)), outputBefore);
        assertTrue(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_RouterRejectsPriceLimitBeyondTickDistanceZeroForOne() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 301;
        policy.sqrtPriceLimitX96 = TickMath.getSqrtPriceAtTick(-601);

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        vm.expectPartialRevert(MEVShieldRouter.PriceLimitTooFar.selector);
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_RouterRejectsPriceLimitBeyondTickDistanceOneForZero() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 302;
        policy.zeroForOne = false;
        policy.amountSpecified = -int256(1e18);
        policy.sqrtPriceLimitX96 = TickMath.getSqrtPriceAtTick(601);

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        vm.expectPartialRevert(MEVShieldRouter.PriceLimitTooFar.selector);
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_RouterRejectsPriceLimitEqualToCurrentPrice() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 303;
        policy.sqrtPriceLimitX96 = TickMath.getSqrtPriceAtTick(0);

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        vm.expectRevert(MEVShieldRouter.InvalidPriceLimit.selector);
        mevShieldRouter.executeSwap(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_Integration_MEVShieldRouterExecutesProtectedNativeEthSwapAndRefundsExcess() public {
        vm.deal(address(this), 5 ether);

        (PoolKey memory nativeKey,) = initPoolAndAddLiquidityETH(
            Currency.wrap(address(0)), currency1, IHooks(address(hook)), 3000, SQRT_PRICE_1_1, 1 ether
        );

        MEVShieldHook.Policy memory policy = MEVShieldHook.Policy({
            poolId: PoolId.unwrap(nativeKey.toId()),
            trader: address(this),
            nonce: 200,
            expiry: expiry,
            maxLoss: 100e6,
            maxFee: 5000,
            zeroForOne: true,
            amountSpecified: -int256(1e15),
            sqrtPriceLimitX96: TickMath.getSqrtPriceAtTick(-500),
            minAmountOut: 1
        });

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory signature = _signPolicy(policy);
        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        uint256 amountIn = 1e15;
        uint256 excess = 1e14;
        uint256 balanceBefore = address(this).balance;

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        mevShieldRouter.executeSwap{value: amountIn + excess}(nativeKey, params, hookData, address(this));

        assertTrue(registry.isConsumed(policy.trader, policy.nonce));
        assertEq(balanceBefore - address(this).balance, amountIn);
        assertEq(address(mevShieldRouter).balance, 0);
    }

    function test_Integration_NativeSwapRejectsInsufficientETH() public {
        vm.deal(address(this), 5 ether);

        (PoolKey memory nativeKey,) = initPoolAndAddLiquidityETH(
            Currency.wrap(address(0)), currency1, IHooks(address(hook)), 3000, SQRT_PRICE_1_1, 1 ether
        );

        MEVShieldHook.Policy memory policy = MEVShieldHook.Policy({
            poolId: PoolId.unwrap(nativeKey.toId()),
            trader: address(this),
            nonce: 201,
            expiry: expiry,
            maxLoss: 100e6,
            maxFee: 5000,
            zeroForOne: true,
            amountSpecified: -int256(1e15),
            sqrtPriceLimitX96: TickMath.getSqrtPriceAtTick(-500),
            minAmountOut: 1
        });

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        vm.expectRevert(MEVShieldRouter.InsufficientNativeValue.selector);
        mevShieldRouter.executeSwap{value: 1 wei}(nativeKey, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
        assertEq(address(mevShieldRouter).balance, 0);
    }

    function test_Integration_ERC20SwapRejectsUnexpectedETH() public {
        vm.deal(address(this), 1 ether);

        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 202;

        registry.registerPolicy(
            policy.poolId,
            policy.trader,
            policy.nonce,
            policy.expiry,
            policy.maxLoss,
            policy.maxFee,
            policy.minAmountOut
        );

        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);

        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        vm.expectRevert(MEVShieldRouter.UnexpectedNativeValue.selector);
        mevShieldRouter.executeSwap{value: 1 wei}(key, params, hookData, address(this));

        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
        assertEq(address(mevShieldRouter).balance, 0);
    }

    function test_AtomicRouterRegistersAndConsumesPolicyInOneSwapTransaction() public {
        registry.setAuthorizedRegistrar(address(authorization));

        MEVShieldHook.Policy memory policy = _routerPolicy();
        bytes memory signature = _signPolicy(policy);
        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);
        assertFalse(registry.isRegistered(policy.trader, policy.nonce));
        assertFalse(registry.isConsumed(policy.trader, policy.nonce));

        mevShieldRouter.executeSwapWithPolicy(key, params, hookData, address(this));

        assertTrue(registry.isRegistered(policy.trader, policy.nonce));
        assertTrue(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_AtomicRouterRollsBackRegistrationAndConsumptionWhenSwapReverts() public {
        registry.setAuthorizedRegistrar(address(authorization));

        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 101;
        policy.minAmountOut = type(uint128).max;

        bytes memory signature = _signPolicy(policy);
        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);
        uint256 inputBefore = key.currency0.balanceOf(address(this));
        uint256 outputBefore = key.currency1.balanceOf(address(this));

        vm.expectPartialRevert(MEVShieldRouter.MinimumOutputNotMet.selector);
        mevShieldRouter.executeSwapWithPolicy(key, params, hookData, address(this));

        assertFalse(registry.isRegistered(policy.trader, policy.nonce));
        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
        assertEq(key.currency0.balanceOf(address(this)), inputBefore);
        assertEq(key.currency1.balanceOf(address(this)), outputBefore);
    }

    function test_AtomicRouterRejectsAnotherWalletBeforeRegisteringPolicy() public {
        registry.setAuthorizedRegistrar(address(authorization));

        MEVShieldHook.Policy memory policy = _routerPolicy();
        bytes memory hookData = abi.encode(policy, _signPolicy(policy), policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        address attacker = makeAddr("atomic-attacker");
        vm.expectRevert(MEVShieldRouter.UnauthorizedTrader.selector);
        vm.prank(attacker);
        mevShieldRouter.executeSwapWithPolicy(key, params, hookData, attacker);

        assertFalse(registry.isRegistered(policy.trader, policy.nonce));
        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_AtomicRouterContinuesWhenExactPolicyWasRegisteredFirst() public {
        registry.setAuthorizedRegistrar(address(authorization));

        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 102;
        bytes memory signature = _signPolicy(policy);
        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        // Simulate someone copying the signed payload and registering it first.
        authorization.registerPolicy(
            PolicyVerifier.Policy({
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
            }),
            signature
        );

        IERC20Minimal(Currency.unwrap(key.currency0)).approve(address(mevShieldRouter), type(uint256).max);
        mevShieldRouter.executeSwapWithPolicy(key, params, hookData, address(this));

        assertTrue(registry.isRegistered(policy.trader, policy.nonce));
        assertTrue(registry.isConsumed(policy.trader, policy.nonce));
    }

    function test_AtomicRouterRejectsPreRegisteredPolicyWithDifferentSwapParameters() public {
        registry.setAuthorizedRegistrar(address(authorization));

        MEVShieldHook.Policy memory registeredPolicy = _routerPolicy();
        registeredPolicy.nonce = 104;
        MEVShieldHook.Policy memory executionPolicy = _routerPolicy();
        executionPolicy.nonce = 104;
        executionPolicy.amountSpecified = registeredPolicy.amountSpecified - 1;

        bytes memory registeredSignature = _signPolicy(registeredPolicy);
        authorization.registerPolicy(
            PolicyVerifier.Policy({
                poolId: registeredPolicy.poolId,
                trader: registeredPolicy.trader,
                nonce: registeredPolicy.nonce,
                expiry: registeredPolicy.expiry,
                maxLoss: registeredPolicy.maxLoss,
                maxFee: registeredPolicy.maxFee,
                zeroForOne: registeredPolicy.zeroForOne,
                amountSpecified: registeredPolicy.amountSpecified,
                sqrtPriceLimitX96: registeredPolicy.sqrtPriceLimitX96,
                minAmountOut: registeredPolicy.minAmountOut
            }),
            registeredSignature
        );

        bytes memory executionSignature = _signPolicy(executionPolicy);
        bytes memory hookData = abi.encode(
            executionPolicy, executionSignature, executionPolicy.maxLoss, executionPolicy.maxFee
        );
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: executionPolicy.zeroForOne,
            amountSpecified: executionPolicy.amountSpecified,
            sqrtPriceLimitX96: executionPolicy.sqrtPriceLimitX96
        });

        vm.expectRevert(PolicyAuthorization.PolicyMismatch.selector);
        mevShieldRouter.executeSwapWithPolicy(key, params, hookData, address(this));

        assertTrue(registry.isRegistered(executionPolicy.trader, executionPolicy.nonce));
        assertFalse(registry.isConsumed(executionPolicy.trader, executionPolicy.nonce));
    }

    function test_AtomicRouterRejectsHookNotAuthorizedByPolicyAuthorization() public {
        MEVShieldAtomicRouter candidateRouter = new MEVShieldAtomicRouter(manager, authorization);
        MEVShieldHook mismatchedHook = new MEVShieldHook(manager, authorization, address(candidateRouter));

        vm.expectRevert(MEVShieldAtomicRouter.InvalidHook.selector);
        candidateRouter.setTrustedHook(address(mismatchedHook));
    }

    function test_AtomicRouterRejectsConflictingPreRegisteredPolicy() public {
        MEVShieldHook.Policy memory policy = _routerPolicy();
        policy.nonce = 103;
        MEVShieldHook.Policy memory conflicting = _routerPolicy();
        conflicting.nonce = 103;
        conflicting.maxLoss += 1;

        registry.registerPolicy(
            conflicting.poolId,
            conflicting.trader,
            conflicting.nonce,
            conflicting.expiry,
            conflicting.maxLoss,
            conflicting.maxFee,
            conflicting.minAmountOut
        );

        bytes memory signature = _signPolicy(policy);
        bytes memory hookData = abi.encode(policy, signature, policy.maxLoss, policy.maxFee);
        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
            zeroForOne: policy.zeroForOne,
            amountSpecified: policy.amountSpecified,
            sqrtPriceLimitX96: policy.sqrtPriceLimitX96
        });

        registry.setAuthorizedRegistrar(address(authorization));
        vm.expectRevert(PolicyAuthorization.PolicyMismatch.selector);
        mevShieldRouter.executeSwapWithPolicy(key, params, hookData, address(this));

        assertTrue(registry.isRegistered(policy.trader, policy.nonce));
        assertFalse(registry.isConsumed(policy.trader, policy.nonce));
    }
}
