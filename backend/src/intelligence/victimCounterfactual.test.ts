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
import {
  validateHistoricalReplayAttestation,
  InvalidHistoricalReplayAttestationError,
  type HistoricalReplayAttestation,
} from "./historicalReplayAttestation.js";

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
  swap(3, victimSender, "-400", "450"),
  swap(4, attacker, "-950", "850"),
];
const candidate = detectSandwichCandidates(swaps)[0]!;

function replayAttestation(overrides: Partial<HistoricalReplayAttestation> = {}): HistoricalReplayAttestation {
  return {
    method: "archive_block_replay",
    chainId: 11155111,
    blockNumber: 100,
    blockHash,
    parentBlockHash: `0x${"c".repeat(64)}`,
    targetTransactionIndex: 2,
    targetTransactionHash: swap(2, attacker, "1000", "-900").transactionHash,
    canonicalTransactionHashes: [
      `0x${"1".repeat(64)}`,
      `0x${"2".repeat(64)}`,
      swap(2, attacker, "1000", "-900").transactionHash,
      swap(3, victimSender, "-400", "450").transactionHash,
      swap(4, attacker, "-950", "850").transactionHash,
    ],
    replayedTransactions: [
      { transactionIndex: 0, transactionHash: `0x${"1".repeat(64)}`, status: "success" },
      { transactionIndex: 1, transactionHash: `0x${"2".repeat(64)}`, status: "reverted" },
    ],
    poolStateCapturedBeforeTarget: true,
    tickStateCapturedBeforeTarget: true,
    replayComplete: true,
    ...overrides,
  };
}

function preFrontRun(overrides: Partial<PreFrontRunPoolState> = {}): PreFrontRunPoolState {
  return {
    victimExecutionMode: {
      mode: "exact_input",
      source: "execution_trace",
      transactionHash: candidate.victim.transactionHash,
      inputAmount: "450",
    },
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
    replayAttestation: replayAttestation(),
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
  assert.equal(result.actualAmountOut, "400");
  assert.equal(result.inputAmount, "450");
  assert.equal(result.zeroForOne, false);
  assert.ok(BigInt(result.counterfactualAmountOut) > 0n);
  assert.equal(
    BigInt(result.estimatedVictimLoss),
    BigInt(result.counterfactualAmountOut) > 400n
      ? BigInt(result.counterfactualAmountOut) - 400n
      : 0n,
  );
  assert.equal(result.confidence, "low");
  assert.ok(result.limitations.some((item) => item.includes("not a cryptographic proof")));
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
  const invalidCandidate = {
    ...candidate,
    victim: { ...candidate.victim, amount0: "0" },
  };
  await assert.rejects(
    reconstructVictimCounterfactual(invalidCandidate, preFrontRun(), 60),
    /valid exact-input two-token swap delta/,
  );
});

test("uses a directionally valid full-range price limit", () => {
  assert.ok(sqrtRatioAtTick(-887271) > 0n);
  assert.ok(sqrtRatioAtTick(887271) > sqrtRatioAtTick(-887271));
});

test("rejects incomplete historical replay rather than trusting position labels", async () => {
  await assert.rejects(
    reconstructVictimCounterfactual(
      candidate,
      preFrontRun({
        replayAttestation: replayAttestation({
          replayedTransactions: [
            { transactionIndex: 1, transactionHash: `0x${"2".repeat(64)}`, status: "success" },
          ],
        }),
      }),
      60,
    ),
    /every transaction preceding/,
  );
});

test("validates every preceding transaction and permits reverted transactions", () => {
  assert.doesNotThrow(() => validateHistoricalReplayAttestation(replayAttestation(), {
    chainId: 11155111,
    blockNumber: 100,
    blockHash,
    targetTransactionIndex: 2,
    targetTransactionHash: swap(2, attacker, "1000", "-900").transactionHash,
  }));
});

test("rejects replay metadata that does not identify the front-run transaction", () => {
  assert.throws(
    () => validateHistoricalReplayAttestation(
      replayAttestation({ targetTransactionIndex: 3 }),
      {
        chainId: 11155111,
        blockNumber: 100,
        blockHash,
        targetTransactionIndex: 2,
        targetTransactionHash: swap(2, attacker, "1000", "-900").transactionHash,
      },
    ),
    InvalidHistoricalReplayAttestationError,
  );
});

test("rejects replayed transaction hashes that differ from the canonical block", () => {
  assert.throws(
    () => validateHistoricalReplayAttestation(
      replayAttestation({
        replayedTransactions: [
          { transactionIndex: 0, transactionHash: `0x${"9".repeat(64)}`, status: "success" },
          { transactionIndex: 1, transactionHash: `0x${"2".repeat(64)}`, status: "reverted" },
        ],
      }),
      {
        chainId: 11155111,
        blockNumber: 100,
        blockHash,
        targetTransactionIndex: 2,
        targetTransactionHash: swap(2, attacker, "1000", "-900").transactionHash,
      },
    ),
    /contiguous from transaction index zero/,
  );
});


test("rejects duplicate transaction hashes anywhere in the canonical block", () => {
  const duplicateHash = `0x${"8".repeat(64)}`;
  assert.throws(
    () => validateHistoricalReplayAttestation(
      replayAttestation({
        canonicalTransactionHashes: [
          duplicateHash,
          duplicateHash,
          swap(2, attacker, "1000", "-900").transactionHash,
          swap(3, victimSender, "-400", "450").transactionHash,
          swap(4, attacker, "-950", "850").transactionHash,
        ],
        replayedTransactions: [
          { transactionIndex: 0, transactionHash: duplicateHash, status: "success" },
          { transactionIndex: 1, transactionHash: duplicateHash, status: "success" },
        ],
      }),
      {
        chainId: 11155111,
        blockNumber: 100,
        blockHash,
        targetTransactionIndex: 2,
        targetTransactionHash: swap(2, attacker, "1000", "-900").transactionHash,
      },
    ),
    /must be unique/,
  );
});


test("rejects counterfactual reconstruction without exact-input execution evidence", async () => {
  const { victimExecutionMode: _ignored, ...withoutEvidence } = preFrontRun();
  await assert.rejects(
    reconstructVictimCounterfactual(candidate, withoutEvidence as PreFrontRunPoolState, 60),
    /exact-input mode must be established/,
  );
});

test("rejects exact-input evidence bound to a different transaction", async () => {
  await assert.rejects(
    reconstructVictimCounterfactual(
      candidate,
      preFrontRun({
        victimExecutionMode: {
          mode: "exact_input",
          source: "decoded_transaction",
          transactionHash: `0x${"9".repeat(64)}`,
          inputAmount: "450",
        },
      }),
      60,
    ),
    /same victim transaction/,
  );
});


test("rejects execution evidence whose input amount differs from the mined pool delta", async () => {
  await assert.rejects(
    reconstructVictimCounterfactual(
      candidate,
      preFrontRun({
        victimExecutionMode: {
          mode: "exact_input",
          source: "execution_trace",
          transactionHash: candidate.victim.transactionHash,
          inputAmount: "451",
        },
      }),
      60,
    ),
    /does not match the mined PoolManager input delta/,
  );
});
