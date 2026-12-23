import assert from "node:assert/strict";
import test from "node:test";

import { detectSandwichCandidates } from "./sandwichCandidate.js";
import {
  CounterfactualReconstructionError,
  reconstructVictimCounterfactual,
  type PreFrontRunPoolState,
} from "./victimCounterfactual.js";
import type { NormalizedPoolManagerSwap } from "./swapEvent.js";
import { sqrtRatioAtTick } from "../risk/tickMath.js";

const poolManager = "0x1111111111111111111111111111111111111111";
const attacker = "0x2222222222222222222222222222222222222222";
const victimSender = "0x3333333333333333333333333333333333333333";
const poolId = `0x${"a".repeat(64)}`;
const blockHash = `0x${"b".repeat(64)}`;

function swap(
  transactionIndex: number,
  sender: string,
  amount0: string,
  amount1: string,
): NormalizedPoolManagerSwap {
  return {
    kind: "uniswap_v4_pool_manager_swap",
    chainId: 11155111,
    poolManager,
    poolId,
    sender,
    amount0,
    amount1,
    sqrtPriceX96: (1n << 96n).toString(),
    liquidity: "1000000000000000000",
    tick: 0,
    feePips: 3000,
    blockNumber: 100,
    blockHash,
    transactionHash: `0x${transactionIndex.toString(16).padStart(64, "0")}`,
    transactionIndex,
    logIndex: transactionIndex,
  };
}

const swaps = [
  swap(2, attacker, "1000", "-900"),
  swap(3, victimSender, "-500", "450"),
  swap(4, attacker, "-950", "850"),
];
const candidate = detectSandwichCandidates(swaps)[0]!;

function preFrontRun(overrides: Partial<PreFrontRunPoolState> = {}): PreFrontRunPoolState {
  return {
    snapshot: {
      sqrtPriceX96: 1n << 96n,
      tick: 0,
      liquidity: 1_000_000_000_000_000_000n,
      protocolFee: 0n,
      lpFee: 3000n,
    },
    chainId: 11155111,
    poolId,
    blockNumber: 100,
    blockHash,
    beforeTransactionIndex: 2,
    statePosition: "immediately_before_front_run",
    tickStatePosition: "immediately_before_front_run",
    tickDataProvider: {
      async getTick() {
        throw new Error("No initialized ticks expected in this fixture.");
      },
      async nextInitializedTickWithinOneWord(_tick, lte) {
        return [lte ? -887272 : 887272, false];
      },
    },
    ...overrides,
  };
}

test("reconstructs victim output against the supplied pre-front-run pool state", async () => {
  const result = await reconstructVictimCounterfactual(
    candidate,
    preFrontRun(),
    60,
  );

  assert.equal(result.kind, "victim_counterfactual_loss");
  assert.equal(result.actualAmountOut, "450");
  assert.equal(result.inputAmount, "500");
  assert.equal(result.zeroForOne, false);
  assert.ok(BigInt(result.counterfactualAmountOut) > 0n);
  assert.equal(
    BigInt(result.estimatedVictimLoss),
    BigInt(result.counterfactualAmountOut) > 450n
      ? BigInt(result.counterfactualAmountOut) - 450n
      : 0n,
  );
  assert.equal(result.confidence, "low");
  assert.ok(result.limitations.some((item) => item.includes("does not retrieve")));
});

test("rejects a historical state that is not immediately before the front-run", async () => {
  await assert.rejects(
    reconstructVictimCounterfactual(
      candidate,
      preFrontRun({ beforeTransactionIndex: 1 }),
      60,
    ),
    CounterfactualReconstructionError,
  );
});

test("rejects a state from a different block hash", async () => {
  await assert.rejects(
    reconstructVictimCounterfactual(
      candidate,
      preFrontRun({ blockHash: `0x${"c".repeat(64)}` }),
      60,
    ),
    /same canonical block/,
  );
});

test("rejects invalid victim deltas rather than guessing exact-input direction", async () => {
  const invalidCandidate = detectSandwichCandidates([
    swaps[0]!,
    { ...swaps[1]!, amount0: "0", amount1: "450" },
    swaps[2]!,
  ])[0];
  assert.ok(invalidCandidate);
  await assert.rejects(
    reconstructVictimCounterfactual(invalidCandidate, preFrontRun(), 60),
    /valid exact-input two-token swap delta/,
  );
});

test("uses a directionally valid full-range price limit", () => {
  assert.ok(sqrtRatioAtTick(-887271) > 0n);
  assert.ok(sqrtRatioAtTick(887271) > sqrtRatioAtTick(-887271));
});
