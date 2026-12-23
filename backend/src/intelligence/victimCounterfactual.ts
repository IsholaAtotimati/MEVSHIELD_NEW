import type { SandwichCandidate } from "./sandwichCandidate.js";
import {
  ProtectedQuoteError,
  simulateV4ExactInput,
  type V4PoolSnapshot,
} from "../risk/v4Quote.js";
import { sqrtRatioAtTick } from "../risk/tickMath.js";
import {
  validateHistoricalReplayAttestation,
  type HistoricalReplayAttestation,
} from "./historicalReplayAttestation.js";

const MIN_SIMULATION_TICK = -887_271;
const MAX_SIMULATION_TICK = 887_271;
const MIN_AMOUNT = 1n;

/**
 * The tick provider must expose initialized ticks as they existed immediately
 * before the suspected front-run. Reading tick storage at block N-1 is not
 * sufficient if liquidity was changed earlier in block N.
 */
export type HistoricalTickDataProvider = {
  getTick(tick: number): Promise<{ liquidityNet: string | number | bigint }>;
  nextInitializedTickWithinOneWord(
    tick: number,
    lte: boolean,
    tickSpacing: number,
  ): Promise<[number, boolean]>;
};

export type VictimExecutionModeEvidence = {
  mode: "exact_input";
  source: "decoded_transaction" | "execution_trace";
  transactionHash: string;
  inputAmount: string;
};

export type PreFrontRunPoolState = {
  snapshot: V4PoolSnapshot;
  victimExecutionMode: VictimExecutionModeEvidence;
  chainId: number;
  poolId: string;
  blockNumber: number;
  blockHash: string;
  beforeTransactionIndex: number;
  statePosition: "immediately_before_front_run";
  tickStatePosition: "immediately_before_front_run";
  replayAttestation: HistoricalReplayAttestation;
  tickDataProvider: HistoricalTickDataProvider;
};

export type VictimCounterfactualMeasurement = {
  kind: "victim_counterfactual_loss";
  chainId: number;
  poolId: string;
  victimTransactionHash: string;
  blockNumber: number;
  blockHash: string;
  transactionIndex: number;
  actualAmountOut: string;
  counterfactualAmountOut: string;
  counterfactualMinusActual: string;
  estimatedVictimLoss: string;
  inputAmount: string;
  zeroForOne: boolean;
  feePips: number;
  stateBasis: "immediately_before_suspected_front_run";
  confidence: "low";
  assumptions: string[];
  limitations: string[];
};

export class CounterfactualReconstructionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CounterfactualReconstructionError";
  }
}

/**
 * Re-simulates the victim's exact-input swap against a supplied historical
 * state immediately before the suspected front-run. This deliberately does
 * not fetch or infer historical state: the caller must provide and attest to
 * both pool and initialized-tick state at the same transaction position.
 *
 * Positive PoolManager deltas are input owed to the pool; negative deltas are
 * output paid by the pool. A negative counterfactual-minus-actual value means
 * the victim received more than in the counterfactual and is not a loss.
 */
export async function reconstructVictimCounterfactual(
  candidate: SandwichCandidate,
  preFrontRun: PreFrontRunPoolState,
  tickSpacing: number,
): Promise<VictimCounterfactualMeasurement> {
  const { frontRun, victim, backRun } = candidate;
  if (
    !preFrontRun.victimExecutionMode ||
    preFrontRun.victimExecutionMode.mode !== "exact_input" ||
    (preFrontRun.victimExecutionMode.source !== "decoded_transaction" &&
      preFrontRun.victimExecutionMode.source !== "execution_trace") ||
    typeof preFrontRun.victimExecutionMode.transactionHash !== "string" ||
    preFrontRun.victimExecutionMode.transactionHash.toLowerCase() !==
      victim.transactionHash.toLowerCase() ||
    typeof preFrontRun.victimExecutionMode.inputAmount !== "string" ||
    !/^[1-9][0-9]*$/.test(preFrontRun.victimExecutionMode.inputAmount)
  ) {
    throw new CounterfactualReconstructionError(
      "Victim exact-input mode must be established by transaction decoding or execution tracing for the same victim transaction.",
    );
  }
  if (
    preFrontRun.chainId !== candidate.chainId ||
    preFrontRun.poolId.toLowerCase() !== candidate.poolId.toLowerCase() ||
    preFrontRun.blockNumber !== candidate.blockNumber ||
    preFrontRun.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    preFrontRun.beforeTransactionIndex !== frontRun.transactionIndex ||
    preFrontRun.statePosition !== "immediately_before_front_run" ||
    preFrontRun.tickStatePosition !== "immediately_before_front_run"
  ) {
    throw new CounterfactualReconstructionError(
      "Historical pool and tick state must be proven immediately before the candidate front-run in the same canonical block.",
    );
  }
  try {
    validateHistoricalReplayAttestation(preFrontRun.replayAttestation, {
      chainId: candidate.chainId,
      blockNumber: candidate.blockNumber,
      blockHash: candidate.blockHash,
      targetTransactionIndex: frontRun.transactionIndex,
      targetTransactionHash: frontRun.transactionHash,
    });
  } catch (error) {
    throw new CounterfactualReconstructionError(
      error instanceof Error ? error.message : "Historical replay attestation is invalid.",
    );
  }
  if (
    frontRun.transactionIndex >= victim.transactionIndex ||
    victim.transactionIndex >= backRun.transactionIndex ||
    frontRun.poolId.toLowerCase() !== victim.poolId.toLowerCase() ||
    victim.poolId.toLowerCase() !== backRun.poolId.toLowerCase()
  ) {
    throw new CounterfactualReconstructionError(
      "Candidate transaction ordering or pool identity is inconsistent.",
    );
  }

  const amount0 = BigInt(victim.amount0);
  const amount1 = BigInt(victim.amount1);
  let amountIn: bigint;
  let actualAmountOut: bigint;
  let zeroForOne: boolean;
  if (amount0 > 0n && amount1 < 0n) {
    amountIn = amount0;
    actualAmountOut = -amount1;
    zeroForOne = true;
  } else if (amount1 > 0n && amount0 < 0n) {
    amountIn = amount1;
    actualAmountOut = -amount0;
    zeroForOne = false;
  } else {
    throw new CounterfactualReconstructionError(
      "Victim event does not contain a valid exact-input two-token swap delta.",
    );
  }
  if (amountIn < MIN_AMOUNT || actualAmountOut < MIN_AMOUNT) {
    throw new CounterfactualReconstructionError(
      "Victim swap input and output must both be positive.",
    );
  }

  if (BigInt(preFrontRun.victimExecutionMode.inputAmount) !== amountIn) {
    throw new CounterfactualReconstructionError(
      "Decoded or traced victim input amount does not match the mined PoolManager input delta.",
    );
  }
  if (
    !Number.isInteger(tickSpacing) ||
    tickSpacing <= 0 ||
    !Number.isInteger(victim.feePips) ||
    victim.feePips < 0 ||
    victim.feePips >= 1_000_000
  ) {
    throw new CounterfactualReconstructionError(
      "Victim fee or pool tick spacing is invalid.",
    );
  }

  const priceLimit = sqrtRatioAtTick(
    zeroForOne ? MIN_SIMULATION_TICK : MAX_SIMULATION_TICK,
  );
  let counterfactualAmountOut: bigint;
  try {
    counterfactualAmountOut = await simulateV4ExactInput(
      preFrontRun.snapshot,
      tickSpacing,
      victim.feePips,
      amountIn,
      zeroForOne,
      priceLimit,
      preFrontRun.tickDataProvider,
    );
  } catch (error) {
    if (error instanceof ProtectedQuoteError) {
      throw new CounterfactualReconstructionError(
        `Counterfactual swap could not be fully simulated: ${error.message}`,
      );
    }
    throw error;
  }

  const counterfactualMinusActual = counterfactualAmountOut - actualAmountOut;
  return {
    kind: "victim_counterfactual_loss",
    chainId: candidate.chainId,
    poolId: candidate.poolId,
    victimTransactionHash: victim.transactionHash,
    blockNumber: candidate.blockNumber,
    blockHash: candidate.blockHash,
    transactionIndex: victim.transactionIndex,
    actualAmountOut: actualAmountOut.toString(),
    counterfactualAmountOut: counterfactualAmountOut.toString(),
    counterfactualMinusActual: counterfactualMinusActual.toString(),
    estimatedVictimLoss: (counterfactualMinusActual > 0n
      ? counterfactualMinusActual
      : 0n).toString(),
    inputAmount: amountIn.toString(),
    zeroForOne,
    feePips: victim.feePips,
    stateBasis: "immediately_before_suspected_front_run",
    confidence: "low",
    assumptions: [
      "The supplied pool snapshot and initialized-tick data represent the exact state immediately before the suspected front-run.",
      "Exact-input mode and its specified input amount are supplied by transaction decoding or execution tracing for the victim transaction; PoolManager Swap deltas alone do not distinguish exact-input from exact-output execution.",

      "The counterfactual removes the suspected front-run while holding the victim input, pool fee, and pre-front-run liquidity configuration constant.",
    ],
    limitations: [
      "The replay attestation is caller-produced structured evidence, not a cryptographic proof; the replay adapter must be trusted and independently audited.",
      "The execution-mode evidence is caller-supplied structured metadata and must be produced by a trusted decoder or trace adapter.",
      "Liquidity modifications, dynamic-fee changes, hooks, or other state changes before the victim can invalidate the supplied counterfactual state unless they are replayed.",
      "This is a victim-output counterfactual, not proof that the candidate was malicious or that an attacker captured the difference.",
      "Attacker proceeds, gas, builder payments, financing costs, and other transaction effects are excluded.",
    ],
  };
}
