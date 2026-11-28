import { useCallback, useState } from "react";
import type { Address, Hex } from "viem";
import { encodeAbiParameters } from "viem";

import { READ_ONLY_DEMO_MODE, SEPOLIA_DEMO_MODE } from "../config/env";
import {
  SWAP_POOL_CONFIGURATION,
  SWAP_TOKENS,
  type TokenSymbol,
} from "../config/swapPool";
import { CONTRACTS } from "../lib/contracts";
import { erc20Abi, mevShieldRouterAbi } from "../lib/abis";
import {
  calculateMinimumOutput,
  DEMO_MIN_AMOUNT_OUT,
  hasSufficientQuoteWindow,
  isFreshDemoPoolReadiness,
  type ProtectedQuote,
  type SwapReadiness,
} from "../lib/protectedQuote";
import { logFrontend, safeError } from "../lib/observability";
import { appendActivity } from "../lib/activityStorage";
import { reportTransactionEvent } from "../lib/telemetry";
import type { ExecutionResponse, PolicyResponse } from "../lib/types";
import { getWalletClient, publicClient } from "../lib/viem";
import { canApproveInputToken } from "../lib/policyExecutionReadiness";

type UseExecutionArgs = {
  account: Address | null;
  setAccount: (address: Address) => void;
  ensureSepolia: () => Promise<void>;
  refreshBalance: (address: Address) => Promise<void>;
  refreshInputBalance: (address?: Address | null) => Promise<void>;
  inputToken: TokenSymbol;
  inputAmountBaseUnits: bigint | null;
  zeroForOne: boolean | null;
  slippageBps: number;
  protectedQuote: ProtectedQuote;
  quoteIsFresh: boolean;
  demoEstimateReady: boolean;
  swapReadiness: SwapReadiness;
  policy: PolicyResponse | null;
  policyRequestId: string;
  loadPolicyById: (id: Hex) => Promise<void>;
  refreshAllowance: () => Promise<void>;
  setActionStatus: (message: string) => void;
};

export function useExecution(args: UseExecutionArgs) {
  const [execution, setExecution] = useState<ExecutionResponse | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);
  const [isApprovingToken, setIsApprovingToken] = useState(false);

  const approveInputToken = useCallback(async () => {
    const {
      swapReadiness,
      policy,
      inputAmountBaseUnits,
      inputToken,
      zeroForOne,
      setAccount,
      ensureSepolia,
      refreshAllowance,
      setActionStatus,
      policyRequestId,
    } = args;

    if (READ_ONLY_DEMO_MODE || SEPOLIA_DEMO_MODE) {
      setActionStatus("Token approval is disabled in demo mode.");
      return;
    }
    if (!policy?.registered) {
      setActionStatus("Register a policy before approving the input token.");
      return;
    }
    if (!canApproveInputToken(swapReadiness.executionReasons)) {
      setActionStatus(
        swapReadiness.executionReasons[0] ??
          "The registered policy is not ready for token approval.",
      );
      return;
    }
    if (
      inputAmountBaseUnits === null ||
      inputAmountBaseUnits <= 0n ||
      zeroForOne === null
    ) {
      setActionStatus("Enter a valid amount and supported token pair first.");
      return;
    }

    const inputTokenAddress = SWAP_TOKENS[inputToken].address;
    if (inputTokenAddress === null) {
      setActionStatus("The selected input token is not configured for this pool.");
      return;
    }

    const requestId = policy.requestId || policyRequestId;
    setIsApprovingToken(true);
    setActionStatus("Checking token balance and allowance before approval...");

    try {
      const walletClient = getWalletClient();
      const [payer] = await walletClient.requestAddresses();
      if (!payer) throw new Error("Connect your wallet before approving the token.");
      await ensureSepolia();
      setAccount(payer);

      if (
        payer.toLowerCase() !== policy.policy.trader.toLowerCase() ||
        policy.policy.poolId.toLowerCase() !== SWAP_POOL_CONFIGURATION.poolId.toLowerCase() ||
        policy.policy.amountSpecified !== (-inputAmountBaseUnits).toString() ||
        policy.policy.zeroForOne !== zeroForOne ||
        BigInt(policy.policy.expiry) <= BigInt(Math.floor(Date.now() / 1000)) ||
        !args.quoteIsFresh ||
        args.protectedQuote.status !== "available" ||
        args.protectedQuote.amountInBaseUnits !== inputAmountBaseUnits ||
        args.protectedQuote.zeroForOne !== zeroForOne ||
        args.protectedQuote.poolId.toLowerCase() !== policy.policy.poolId.toLowerCase() ||
        args.protectedQuote.minAmountOutBaseUnits.toString() !== policy.policy.minAmountOut ||
        args.protectedQuote.sqrtPriceLimitX96 !== policy.policy.sqrtPriceLimitX96
      ) {
        throw new Error(
          "The registered policy no longer matches the connected wallet and fresh quote. Refresh protection and register a new policy.",
        );
      }

      const balance = await publicClient.readContract({
        address: inputTokenAddress,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [payer],
      });
      if (balance < inputAmountBaseUnits) {
        throw new Error("Insufficient input-token balance for this swap.");
      }

      const allowance = await publicClient.readContract({
        address: inputTokenAddress,
        abi: erc20Abi,
        functionName: "allowance",
        args: [payer, CONTRACTS.mevShieldRouter],
      });
      if (allowance >= inputAmountBaseUnits) {
        await refreshAllowance();
        setActionStatus("Token allowance is already sufficient. You can execute the protected swap.");
        return;
      }

      setActionStatus(
        "Approve the exact input-token amount for the MEVShield Router in your wallet. This transaction costs gas.",
      );
      const approvalHash = await walletClient.writeContract({
        address: inputTokenAddress,
        abi: erc20Abi,
        functionName: "approve",
        args: [CONTRACTS.mevShieldRouter, inputAmountBaseUnits],
        account: payer,
      });
      logFrontend("transaction_submitted", {
        requestId,
        txHash: approvalHash,
        transactionType: "token_approval",
      });
      await reportTransactionEvent(requestId, "token_approval_submitted", {
        txHash: approvalHash,
        amount: inputAmountBaseUnits.toString(),
        token: inputTokenAddress,
        spender: CONTRACTS.mevShieldRouter,
      });

      setActionStatus("Waiting for token approval confirmation...");
      const approvalReceipt = await publicClient.waitForTransactionReceipt({
        hash: approvalHash,
      });
      if (approvalReceipt.status !== "success") {
        throw new Error("Input-token approval transaction failed.");
      }

      const confirmedAllowance = await publicClient.readContract({
        address: inputTokenAddress,
        abi: erc20Abi,
        functionName: "allowance",
        args: [payer, CONTRACTS.mevShieldRouter],
      });
      if (confirmedAllowance < inputAmountBaseUnits) {
        throw new Error("Approval was mined, but the Router allowance is still below the required amount.");
      }

      await refreshAllowance();
      setActionStatus(
        "Token approval confirmed. Review the protected swap and select Execute protected swap when ready.",
      );
    } catch (error) {
      console.error(error);
      logFrontend("transaction_failed", {
        requestId,
        ...safeError(error),
        transactionType: "token_approval",
      });
      await reportTransactionEvent(requestId, "token_approval_failed", { error });
      setActionStatus(
        error instanceof Error ? error.message : "Input-token approval failed.",
      );
    } finally {
      setIsApprovingToken(false);
    }
  }, [args]);

  const executeProtectedSwap = useCallback(async () => {
    const { setActionStatus } = args;
    if (READ_ONLY_DEMO_MODE) {
      setActionStatus("Swap execution is disabled in the hosted read-only demo.");
      return;
    }

    const {
      swapReadiness,
      zeroForOne,
      policy,
      inputAmountBaseUnits,
      inputToken,
      protectedQuote,
      quoteIsFresh,
      demoEstimateReady,
      slippageBps,
      policyRequestId,
      setAccount,
      ensureSepolia,
      refreshBalance,
      refreshInputBalance,
      loadPolicyById,
    } = args;

    if (SWAP_POOL_CONFIGURATION.status === "unconfigured") {
      setActionStatus(SWAP_POOL_CONFIGURATION.message);
      return;
    }
    if (!swapReadiness.canExecute || zeroForOne === null) {
      setActionStatus(
        swapReadiness.executionReasons[0] ??
          "Protected execution checks are not complete.",
      );
      return;
    }
    if (!policy) {
      setActionStatus("Create a policy before executing the swap.");
      return;
    }

    // Narrowed once, after the guard above, so the rest of the function uses
    // non-null pool identity without a cast.
    const { poolId, poolKey } = SWAP_POOL_CONFIGURATION;

    const requestId = policy.requestId || policyRequestId;
    const amountBaseUnits = inputAmountBaseUnits;
    const amountSpecified =
      amountBaseUnits === null ? null : -amountBaseUnits;
    const sqrtPriceLimitX96 = policy.policy.sqrtPriceLimitX96;

    logFrontend("protected_swap_execution_started", {
      requestId,
      trader: policy.policy.trader,
      amount: amountSpecified?.toString(),
      policyHash: policy.policyId,
    });
    setIsExecuting(true);
    setExecution(null);
    setActionStatus("Executing protected swap...");

    try {
      const walletClient = getWalletClient();
      const [payer] = await walletClient.requestAddresses();
      if (!payer) {
        throw new Error("Connect a wallet before executing the swap.");
      }
      await ensureSepolia();
      setAccount(payer);

      if (BigInt(policy.policy.expiry) <= BigInt(Math.floor(Date.now() / 1000))) {
        throw new Error(
          "Policy expired. Create and register a new policy before executing.",
        );
      }

      if (
        amountBaseUnits === null ||
        amountBaseUnits <= 0n ||
        amountSpecified === null
      ) {
        throw new Error(
          `Enter a valid positive ${SWAP_TOKENS[inputToken].poolSymbol} amount before execution.`,
        );
      }
      const requiredMinimumOutput = SEPOLIA_DEMO_MODE
        ? DEMO_MIN_AMOUNT_OUT
        : protectedQuote.status === "available"
          ? calculateMinimumOutput(
              protectedQuote.amountOutBaseUnits,
              slippageBps,
            ) === protectedQuote.minAmountOutBaseUnits
            ? protectedQuote.minAmountOutBaseUnits
            : null
          : null;
      if (
        policy.policy.poolId !== poolId ||
        policy.policy.trader.toLowerCase() !==
          payer.toLowerCase() ||
        policy.policy.amountSpecified !== amountSpecified.toString() ||
        policy.policy.zeroForOne !== zeroForOne ||
        (protectedQuote.status === "available" &&
          (protectedQuote.zeroForOne !== zeroForOne ||
            policy.policy.sqrtPriceLimitX96 !==
              protectedQuote.sqrtPriceLimitX96)) ||
        requiredMinimumOutput === null ||
        policy.policy.minAmountOut !== requiredMinimumOutput.toString() ||
        (!SEPOLIA_DEMO_MODE &&
          (protectedQuote.status !== "available" || !quoteIsFresh)) ||
        (SEPOLIA_DEMO_MODE &&
          (!demoEstimateReady ||
            !isFreshDemoPoolReadiness(protectedQuote, Date.now())))
      ) {
        throw new Error(
          SEPOLIA_DEMO_MODE
            ? "The registered demo policy does not match the selected pair, direction, amount, or 1-unit minimum. Request a new policy."
            : "The registered policy does not match the selected pair, direction, and amount. Request a new policy.",
        );
      }

      const amountIn = amountBaseUnits;
      const inputTokenAddress = SWAP_TOKENS[inputToken].address;
      if (inputTokenAddress === null) {
        throw new Error("The selected input token is not configured for this pool.");
      }

      const inputBalance = await publicClient.readContract({
        address: inputTokenAddress,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [payer],
      });

      if (inputBalance < amountIn) {
        throw new Error(
          "Insufficient input-token balance. Fund the connected wallet with the selected pool's input token before executing.",
        );
      }

      const allowance = await publicClient.readContract({
        address: inputTokenAddress,
        abi: erc20Abi,
        functionName: "allowance",
        args: [payer, CONTRACTS.mevShieldRouter],
      });

      if (allowance < amountIn) {
        throw new Error(
          "Input-token approval is required before executing the protected swap.",
        );
      }
      if (
        !SEPOLIA_DEMO_MODE &&
        !hasSufficientQuoteWindow(
          protectedQuote,
          Date.now(),
          undefined,
          amountIn,
          poolId,
          zeroForOne,
        )
      ) {
        throw new Error(
          "The live quote expired before execution. Refresh the quote and create a new policy.",
        );
      }

      const hookData = encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              { name: "poolId", type: "bytes32" },
              { name: "trader", type: "address" },
              { name: "nonce", type: "uint256" },
              { name: "expiry", type: "uint256" },
              { name: "maxLoss", type: "uint256" },
              { name: "maxFee", type: "uint256" },
              { name: "zeroForOne", type: "bool" },
              { name: "amountSpecified", type: "int256" },
              { name: "sqrtPriceLimitX96", type: "uint160" },
              { name: "minAmountOut", type: "uint256" },
            ],
          },
          { type: "bytes" },
          { type: "uint256" },
          { type: "uint256" },
        ],
        [
          {
            poolId: policy.policy.poolId as Hex,
            trader: policy.policy.trader as Address,
            nonce: BigInt(policy.policy.nonce),
            expiry: BigInt(policy.policy.expiry),
            maxLoss: BigInt(policy.policy.maxLoss),
            maxFee: BigInt(policy.policy.maxFee),
            zeroForOne: policy.policy.zeroForOne,
            amountSpecified: BigInt(policy.policy.amountSpecified),
            sqrtPriceLimitX96: BigInt(sqrtPriceLimitX96),
            minAmountOut: BigInt(policy.policy.minAmountOut),
          },
          policy.signature as Hex,
          BigInt(policy.estimatedLoss),
          BigInt(policy.estimatedFee),
        ],
      );

      setActionStatus(
        "Estimating the protected swap before requesting wallet confirmation...",
      );
      const swapArgs = [
        poolKey,
        {
          zeroForOne,
          amountSpecified,
          sqrtPriceLimitX96: BigInt(sqrtPriceLimitX96),
        },
        hookData,
        payer,
      ] as const;

      const estimatedGas = await publicClient.estimateContractGas({
        address: CONTRACTS.mevShieldRouter,
        abi: mevShieldRouterAbi,
        functionName: "executeSwap",
        args: swapArgs,
        account: payer,
      });
      const gasLimit = estimatedGas + estimatedGas / 5n;
      setActionStatus(
        `Estimated swap gas: ${estimatedGas.toString()}. Confirm in your wallet; your wallet pays gas.`,
      );

      const txHash = await walletClient.writeContract({
        address: CONTRACTS.mevShieldRouter,
        abi: mevShieldRouterAbi,
        functionName: "executeSwap",
        args: swapArgs,
        gas: gasLimit,
        account: payer,
      });

      logFrontend("transaction_submitted", {
        requestId,
        txHash,
        transactionType: "protected_swap",
      });
      await reportTransactionEvent(requestId, "swap_submitted", {
        txHash,
        nonce: policy.policy.nonce,
      });

      setActionStatus("Waiting for swap confirmation...");
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
      });
      if (receipt.status !== "success") {
        throw new Error("Protected swap transaction failed.");
      }

      const result: ExecutionResponse = {
        txHash,
        blockNumber: Number(receipt.blockNumber),
        policyId: policy.policyId,
        payer,
        router: CONTRACTS.mevShieldRouter,
        recipient: payer,
      };

      setExecution(result);
      appendActivity({
        id: `${txHash}-exec`,
        time: Date.now(),
        pair: `${SWAP_TOKENS[inputToken].poolSymbol} / USDC`,
        amountIn: amountIn.toString(),
        amountOut: "—",
        minAmountOut: policy.policy.minAmountOut,
        status: "executed",
        txHash,
        policyId: policy.policyId as Hex,
      });
      setActionStatus(
        "Protected swap executed successfully; your wallet paid the transaction gas.",
      );

      await loadPolicyById(result.policyId as Hex);
      await refreshBalance(payer);
      await refreshInputBalance(payer);
    } catch (error) {
      console.error(error);
      logFrontend("transaction_failed", {
        requestId,
        ...safeError(error),
        transactionType: "protected_swap",
      });
      await reportTransactionEvent(requestId, "swap_failed", {
        error,
        nonce: policy.policy.nonce,
      });
      setActionStatus(
        error instanceof Error ? error.message : "Protected swap failed.",
      );
    } finally {
      setIsExecuting(false);
    }
  }, [args]);

  return {
    execution,
    setExecution,
    isExecuting,
    isApprovingToken,
    approveInputToken,
    executeProtectedSwap,
  };
}
