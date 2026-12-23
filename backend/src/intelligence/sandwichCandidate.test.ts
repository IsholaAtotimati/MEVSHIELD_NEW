import assert from "node:assert/strict";
import test from "node:test";

import { detectSandwichCandidates } from "./sandwichCandidate.js";
import type { NormalizedPoolManagerSwap } from "./swapEvent.js";

const poolManager = "0x1111111111111111111111111111111111111111";
const attackerRouter = "0x2222222222222222222222222222222222222222";
const victimRouter = "0x3333333333333333333333333333333333333333";
const poolId = `0x${"a".repeat(64)}`;
const blockHash = `0x${"b".repeat(64)}`;

function swap(
  transactionIndex: number,
  sender: string,
  amount0: string,
  amount1: string,
  overrides: Partial<NormalizedPoolManagerSwap> = {},
): NormalizedPoolManagerSwap {
  return {
    kind: "uniswap_v4_pool_manager_swap",
    chainId: 11155111,
    poolManager,
    poolId,
    sender,
    amount0,
    amount1,
    sqrtPriceX96: "79228162514264337593543950336",
    liquidity: "1000000",
    tick: 0,
    feePips: 3000,
    blockNumber: 100,
    blockHash,
    transactionHash: `0x${transactionIndex.toString(16).padStart(64, "0")}`,
    transactionIndex,
    logIndex: transactionIndex,
    ...overrides,
  };
}

const canonicalPattern = [
  swap(2, attackerRouter, "1000", "-900"),
  swap(3, victimRouter, "-500", "450"),
  swap(4, attackerRouter, "-950", "850"),
];

test("detects an ordered same-pool round-trip pattern as a low-confidence candidate", () => {
  const [candidate] = detectSandwichCandidates(canonicalPattern);

  assert.ok(candidate);
  assert.equal(candidate.kind, "sandwich_candidate");
  assert.equal(candidate.attributionStatus, "candidate");
  assert.equal(candidate.confidence, "low");
  assert.equal(candidate.frontRun.transactionIndex, 2);
  assert.equal(candidate.victim.transactionIndex, 3);
  assert.equal(candidate.backRun.transactionIndex, 4);
  assert.ok(candidate.limitations.some((item) => item.includes("shared router")));
  assert.ok(candidate.limitations.some((item) => item.includes("net profit")));
});

test("does not infer a sandwich from adjacent swaps without a same-sender round trip", () => {
  const swaps = [
    swap(2, attackerRouter, "1000", "-900"),
    swap(3, victimRouter, "-500", "450"),
  ];
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});

test("rejects patterns spanning different pools", () => {
  const swaps = [
    canonicalPattern[0]!,
    canonicalPattern[1]!,
    canonicalPattern[2]!,
  ];
  swaps[2] = swap(4, attackerRouter, "-950", "850", {
    poolId: `0x${"c".repeat(64)}`,
  });
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});

test("rejects patterns spanning different block hashes", () => {
  const swaps = [...canonicalPattern];
  swaps[2] = swap(4, attackerRouter, "-950", "850", {
    blockHash: `0x${"d".repeat(64)}`,
  });
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});

test("rejects a victim swap whose direction does not match the back-run", () => {
  const swaps = [
    canonicalPattern[0]!,
    swap(3, victimRouter, "500", "-450"),
    canonicalPattern[2]!,
  ];
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});

test("does not match outer swaps emitted by different event senders", () => {
  const swaps = [
    canonicalPattern[0]!,
    canonicalPattern[1]!,
    swap(4, "0x4444444444444444444444444444444444444444", "-950", "850"),
  ];
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});

test("does not match swaps with zero or same-sign pool deltas", () => {
  const swaps = [
    swap(2, attackerRouter, "1000", "0"),
    canonicalPattern[1]!,
    canonicalPattern[2]!,
  ];
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});

test("does not match if outer transactions are the same transaction", () => {
  const swaps = [...canonicalPattern];
  swaps[2] = swap(4, attackerRouter, "-950", "850", {
    transactionHash: swaps[0]!.transactionHash,
  });
  assert.deepEqual(detectSandwichCandidates(swaps), []);
});
