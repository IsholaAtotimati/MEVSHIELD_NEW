import assert from "node:assert/strict";
import test from "node:test";
import { getAddress } from "ethers";

import { poolStorageSlots } from "../risk/v4Quote.js";
import { detectSandwichCandidates } from "./sandwichCandidate.js";
import { reconstructVictimCounterfactual } from "./victimCounterfactual.js";
import type { NormalizedPoolManagerSwap } from "./swapEvent.js";
import {
  HistoricalReplayUnavailableError,
  reconstructPreFrontRunPoolState,
  type HistoricalReplayRpc,
} from "./historicalReplayAdapter.js";

const manager = getAddress("0x1111111111111111111111111111111111111111");
const poolId = `0x${"a".repeat(64)}`;
const blockHash = `0x${"b".repeat(64)}`;
const parentHash = `0x${"c".repeat(64)}`;
const txHashes = [0, 1, 2].map((n) => `0x${(n + 1).toString(16).padStart(64, "0")}`);
const slots = poolStorageSlots(poolId);
const slot0 = (1n << 96n) | (3000n << 208n);
const parentLiquidity = 1_000_000n;
const replayedLiquidity = 2_000_000n;

function word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function storageDiff(value: bigint) {
  return {
    [manager.toLowerCase()]: {
      storage: {
        [word(slots.liquidity)]: word(value),
      },
    },
  };
}

function mockRpc(overrides: {
  chainId?: string;
  traces?: unknown;
  parentLiquidity?: bigint;
  canonicalBlockHash?: string;
  receiptBlockHash?: string;
  receiptTransactionIndex?: string;
} = {}): HistoricalReplayRpc {
  const traces = overrides.traces ?? [
    {
      txHash: txHashes[0],
      result: {
        pre: storageDiff(parentLiquidity),
        post: storageDiff(replayedLiquidity),
      },
    },
    {
      txHash: txHashes[1],
      result: { pre: {}, post: {} },
    },
    {
      txHash: txHashes[2],
      result: { pre: {}, post: {} },
    },
  ];

  return {
    async send(method: string, params: unknown[]) {
      if (method === "eth_chainId") return overrides.chainId ?? "0xaa36a7";
      if (method === "eth_getBlockByNumber") {
        return {
          hash: overrides.canonicalBlockHash ?? blockHash,
          number: "0x64",
          transactions: [],
        };
      }
      if (method === "eth_getBlockByHash") {
        const hash = params[0];
        if (hash === blockHash) {
          return {
            hash: blockHash,
            parentHash,
            number: "0x64",
            transactions: txHashes.map((txHash) => ({ hash: txHash })),
          };
        }
        if (hash === parentHash) {
          return { hash: parentHash, number: "0x63", transactions: [] };
        }
      }
      if (method === "debug_traceBlockByHash") return traces;
      if (method === "eth_getTransactionReceipt") {
        return {
          status: params[0] === txHashes[1] ? "0x0" : "0x1",
          blockHash: overrides.receiptBlockHash ?? blockHash,
          transactionIndex: overrides.receiptTransactionIndex ?? (params[0] === txHashes[0] ? "0x0" : "0x1"),
        };
      }
      if (method === "eth_getStorageAt") {
        const slot = String(params[1]).toLowerCase();
        if (slot === word(slots.state).toLowerCase()) return word(slot0);
        if (slot === word(slots.liquidity).toLowerCase()) {
          return word(overrides.parentLiquidity ?? parentLiquidity);
        }
        return word(0n);
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };
}

const request = {
  chainId: 11155111,
  poolManager: manager,
  poolId,
  tickSpacing: 60,
  blockHash,
  targetTransactionIndex: 2,
  targetTransactionHash: txHashes[2]!,
  victimExecutionMode: {
    mode: "exact_input" as const,
    source: "execution_trace" as const,
    transactionHash: txHashes[2]!,
    inputAmount: "1000",
  },
};

test("reconstructs pool state from parent storage plus every preceding transaction diff", async () => {
  const result = await reconstructPreFrontRunPoolState(mockRpc(), request);

  assert.equal(result.snapshot.liquidity, replayedLiquidity);
  assert.equal(result.snapshot.sqrtPriceX96, 1n << 96n);
  assert.equal(result.beforeTransactionIndex, 2);
  assert.equal(result.replayAttestation.replayedTransactions.length, 2);
  assert.deepEqual(
    result.replayAttestation.replayedTransactions.map((tx) => tx.status),
    ["success", "reverted"],
  );
  assert.equal(result.replayAttestation.poolStateCapturedBeforeTarget, true);
  assert.equal(result.replayAttestation.tickStateCapturedBeforeTarget, true);
});

test("tick provider reads bitmap and tick storage at the same replayed position", async () => {
  const result = await reconstructPreFrontRunPoolState(mockRpc(), request);
  assert.deepEqual(
    await result.tickDataProvider.nextInitializedTickWithinOneWord(0, true, 60),
    [0, false],
  );
  assert.equal((await result.tickDataProvider.getTick(0)).liquidityNet, "0");
});

test("rejects a block hash that is no longer canonical at its height", async () => {
  await assert.rejects(
    reconstructPreFrontRunPoolState(
      mockRpc({ canonicalBlockHash: `0x${"9".repeat(64)}` }),
      request,
    ),
    /not the canonical block at its declared height/,
  );
});

test("rejects an RPC connected to a different chain", async () => {
  await assert.rejects(
    reconstructPreFrontRunPoolState(mockRpc({ chainId: "0x1" }), request),
    HistoricalReplayUnavailableError,
  );
});

test("rejects preceding receipts that do not match the target block position", async () => {
  await assert.rejects(
    reconstructPreFrontRunPoolState(
      mockRpc({ receiptTransactionIndex: "0x2" }),
      request,
    ),
    /does not match the canonical block and transaction index/,
  );
});

test("rejects duplicate transaction hashes in the canonical block", async () => {
  const duplicateTransactions = [txHashes[0], txHashes[0], txHashes[2]].map((hash) => ({ hash }));
  const rpc = mockRpc();
  const duplicateRpc: HistoricalReplayRpc = {
    async send(method, params) {
      if (method === "eth_getBlockByHash" && params[0] === blockHash) {
        return { hash: blockHash, parentHash, number: "0x64", transactions: duplicateTransactions };
      }
      if (method === "eth_getBlockByNumber") return { hash: blockHash, number: "0x64", transactions: [] };
      return rpc.send(method, params);
    },
  };
  await assert.rejects(
    reconstructPreFrontRunPoolState(duplicateRpc, request),
    /transaction hashes must be unique/,
  );
});

test("rejects a trace response that omits a transaction", async () => {
  await assert.rejects(
    reconstructPreFrontRunPoolState(mockRpc({ traces: [] }), request),
    /trace is incomplete/,
  );
});

test("rejects traces that are not in canonical transaction order", async () => {
  const traces = [
    { txHash: txHashes[1], result: { pre: {}, post: {} } },
    { txHash: txHashes[0], result: { pre: {}, post: {} } },
    { txHash: txHashes[2], result: { pre: {}, post: {} } },
  ];
  await assert.rejects(
    reconstructPreFrontRunPoolState(mockRpc({ traces }), request),
    /ordered by canonical transaction index/,
  );
});

test("rejects storage diffs that do not continue from parent state", async () => {
  const traces = [
    {
      txHash: txHashes[0],
      result: {
        pre: storageDiff(parentLiquidity + 1n),
        post: storageDiff(replayedLiquidity),
      },
    },
    { txHash: txHashes[1], result: { pre: {}, post: {} } },
    { txHash: txHashes[2], result: { pre: {}, post: {} } },
  ];
  await assert.rejects(
    reconstructPreFrontRunPoolState(mockRpc({ traces }), request),
    /does not continue from the parent baseline/,
  );
});

test("rejects a target hash that is not at the declared canonical block index", async () => {
  await assert.rejects(
    reconstructPreFrontRunPoolState(mockRpc(), {
      ...request,
      targetTransactionHash: `0x${"9".repeat(64)}`,
    }),
    /not at the declared index/,
  );
});


test("feeds the reconstructed archive state directly into victim counterfactual simulation", async () => {
  const makeSwap = (
    transactionIndex: number,
    sender: string,
    amount0: string,
    amount1: string,
  ): NormalizedPoolManagerSwap => ({
    kind: "uniswap_v4_pool_manager_swap",
    chainId: 11155111,
    poolManager: manager,
    poolId,
    sender,
    amount0,
    amount1,
    sqrtPriceX96: (1n << 96n).toString(),
    liquidity: replayedLiquidity.toString(),
    tick: 0,
    feePips: 3000,
    blockNumber: 100,
    blockHash,
    transactionHash: txHashes[transactionIndex]!,
    transactionIndex,
    logIndex: transactionIndex,
  });
  const attacker = getAddress("0x2222222222222222222222222222222222222222");
  const victim = getAddress("0x3333333333333333333333333333333333333333");
  const candidate = detectSandwichCandidates([
    makeSwap(0, attacker, "1000", "-900"),
    makeSwap(1, victim, "-400", "450"),
    makeSwap(2, attacker, "-950", "850"),
  ])[0];
  assert.ok(candidate);

  const historicalState = await reconstructPreFrontRunPoolState(mockRpc(), {
    ...request,
    targetTransactionIndex: 0,
    targetTransactionHash: txHashes[0]!,
    victimExecutionMode: {
      mode: "exact_input",
      source: "execution_trace",
      transactionHash: txHashes[1]!,
      inputAmount: "450",
    },
  });
  const measurement = await reconstructVictimCounterfactual(candidate, historicalState, 60);

  assert.equal(measurement.victimTransactionHash, txHashes[1]);
  assert.equal(measurement.actualAmountOut, "400");
  assert.equal(measurement.inputAmount, "450");
  assert.ok(BigInt(measurement.counterfactualAmountOut) > 0n);
  assert.equal(measurement.stateBasis, "immediately_before_suspected_front_run");
});
