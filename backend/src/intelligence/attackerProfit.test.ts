import assert from "node:assert/strict";
import test from "node:test";

import type { SandwichCandidate } from "./sandwichCandidate.js";
import {
  AttackerProfitReconstructionError,
  reconstructAttackerNetProfit,
  reconstructAttackerNetProfitFromRpc,
  type AttackerProfitEvidence,
  type AttackerProfitRpc,
} from "./attackerProfit.js";

const blockHash = `0x${"a".repeat(64)}`;
const frontHash = `0x${"1".repeat(64)}`;
const victimHash = `0x${"2".repeat(64)}`;
const backHash = `0x${"3".repeat(64)}`;
const recipient = "0x1111111111111111111111111111111111111111";
const token = "0x2222222222222222222222222222222222222222";
const native = "0x3333333333333333333333333333333333333333";

const swap = (transactionHash: string, transactionIndex: number, sender: string) => ({
  kind: "uniswap_v4_pool_manager_swap" as const,
  chainId: 11155111,
  poolManager: "0x4444444444444444444444444444444444444444",
  poolId: `0x${"b".repeat(64)}`,
  sender,
  amount0: "100",
  amount1: "-90",
  sqrtPriceX96: "79228162514264337593543950336",
  liquidity: "1000000",
  tick: 0,
  feePips: 3000,
  blockNumber: 100,
  blockHash,
  transactionHash,
  transactionIndex,
  logIndex: 0,
});

const candidate: SandwichCandidate = {
  kind: "sandwich_candidate",
  chainId: 11155111,
  poolManager: "0x4444444444444444444444444444444444444444",
  poolId: `0x${"b".repeat(64)}`,
  blockNumber: 100,
  blockHash,
  frontRun: swap(frontHash, 0, recipient),
  victim: swap(victimHash, 1, "0x5555555555555555555555555555555555555555"),
  backRun: swap(backHash, 2, recipient),
  confidence: "low",
  attributionStatus: "candidate",
  evidence: [],
  limitations: [],
};

function makeEvidence(): AttackerProfitEvidence {
  return {
    profitRecipientAddress: recipient,
    nativeAssetAddress: native,
    attribution: {
      source: "execution_trace",
      transactionHashes: [frontHash, backHash],
      sameRecipientConfirmed: true,
    },
    beneficiaryBalanceDeltas: [
      {
        transactionHash: frontHash,
        blockHash,
        accountAddress: recipient,
        assetAddress: token,
        amountDelta: "1000000000000000000",
        source: "execution_trace",
        excludesExecutionCosts: true,
      },
      {
        transactionHash: backHash,
        blockHash,
        accountAddress: recipient,
        assetAddress: token,
        amountDelta: "1",
        source: "execution_trace",
        excludesExecutionCosts: true,
      },
    ],
    gasCosts: [frontHash, backHash].map((transactionHash) => ({
      transactionHash,
      transactionIndex: transactionHash === frontHash ? 0 : 2,
      blockHash,
      gasUsed: "21000",
      effectiveGasPrice: "1000000000",
      nativeAssetAddress: native,
      receiptStatus: "success" as const,
    })),
    builderPayments: [{
      transactionHash: backHash,
      blockHash,
      payerAddress: recipient,
      recipientAddress: "0x6666666666666666666666666666666666666666",
      assetAddress: native,
      amount: "10000000000000",
      source: "execution_trace",
    }],
    builderPaymentTraceComplete: true,
    valuations: [
      {
        assetAddress: token,
        assetDecimals: 18,
        priceNumerator: "2",
        priceDenominator: "1",
        quoteCurrency: "USD",
        quoteDecimals: 2,
        blockHash,
        source: "independent_market_observation",
      },
      {
        assetAddress: native,
        assetDecimals: 18,
        priceNumerator: "2000",
        priceDenominator: "1",
        quoteCurrency: "USD",
        quoteDecimals: 2,
        blockHash,
        source: "trusted_oracle",
      },
    ],
  };
}


function profitRpc(overrides: {
  canonicalHash?: string;
  receiptIndex?: string;
  omitEffectiveGasPrice?: boolean;
  receiptTransactionHash?: string;
  canonicalHashAfterReceipt?: string;
} = {}): AttackerProfitRpc {
  let canonicalLookupCount = 0;
  return {
    async send(method, params) {
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_getBlockByHash") {
        return {
          hash: blockHash,
          number: "0x64",
          transactions: [frontHash, victimHash, backHash],
        };
      }
      if (method === "eth_getBlockByNumber") {
        canonicalLookupCount += 1;
        const hash = canonicalLookupCount > 1
          ? overrides.canonicalHashAfterReceipt ?? overrides.canonicalHash ?? blockHash
          : overrides.canonicalHash ?? blockHash;
        return { hash, number: "0x64" };
      }
      if (method === "eth_getTransactionReceipt") {
        const isFront = params[0] === frontHash;
        return {
          transactionHash: overrides.receiptTransactionHash ?? String(params[0]),
          blockHash,
          transactionIndex: overrides.receiptIndex ?? (isFront ? "0x0" : "0x2"),
          gasUsed: "0x5208",
          ...(overrides.omitEffectiveGasPrice ? {} : { effectiveGasPrice: "0x3b9aca00" }),
          status: "0x1",
        };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };
}

test("RPC-backed reconstruction fetches canonical transaction receipts and computes gas itself", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  const result = await reconstructAttackerNetProfitFromRpc(candidate, profitRpc(), evidence);
  assert.equal(result.netProfit, "188");
  assert.equal(result.gasCost, "10");
});

test("RPC-backed reconstruction rejects a receipt for a different transaction hash", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  await assert.rejects(
    reconstructAttackerNetProfitFromRpc(candidate, profitRpc({ receiptTransactionHash: victimHash }), evidence),
    /receipt is missing or has invalid block, index, gas, or status/,
  );
});

test("RPC-backed reconstruction rejects a block reorganization during receipt reads", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  await assert.rejects(
    reconstructAttackerNetProfitFromRpc(candidate, profitRpc({ canonicalHashAfterReceipt: `0x${"9".repeat(64)}` }), evidence),
    /changed canonical status during receipt reconstruction/,
  );
});

test("RPC-backed reconstruction rejects a non-canonical block", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  await assert.rejects(
    reconstructAttackerNetProfitFromRpc(candidate, profitRpc({ canonicalHash: `0x${"9".repeat(64)}` }), evidence),
    /not canonical/,
  );
});

test("RPC-backed reconstruction rejects a receipt at the wrong transaction index", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  await assert.rejects(
    reconstructAttackerNetProfitFromRpc(candidate, profitRpc({ receiptIndex: "0x2" }), evidence),
    /receipt is missing or has invalid block, index, gas, or status/,
  );
});

test("RPC-backed reconstruction rejects receipts without effective gas price", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  await assert.rejects(
    reconstructAttackerNetProfitFromRpc(candidate, profitRpc({ omitEffectiveGasPrice: true }), evidence),
    /receipt is missing or has invalid block, index, gas, or status/,
  );
});

test("reconstructs net profit from traced recipient flows, receipt gas, and builder payments", () => {
  const result = reconstructAttackerNetProfit(candidate, makeEvidence());
  assert.equal(result.netRecipientAssetDeltaValue, "200");
  assert.equal(result.gasCost, "10");
  assert.equal(result.builderPayments, "2");
  assert.equal(result.netProfit, "188");
  assert.equal(result.quoteCurrency, "USD");
  assert.equal(result.confidence, "low");
  assert.equal(result.attributionStatus, "reconstructed");
});

test("does not infer attacker profit from victim loss or swap event deltas alone", () => {
  const evidence = makeEvidence();
  evidence.beneficiaryBalanceDeltas = [];
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    AttackerProfitReconstructionError,
  );
});

test("rejects zero-valued signed balance deltas", () => {
  const evidence = makeEvidence();
  evidence.beneficiaryBalanceDeltas[0]!.amountDelta = "-0";
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /Beneficiary balance deltas/,
  );
});

test("requires attribution to bind both outer transactions in candidate order", () => {
  const evidence = makeEvidence();
  evidence.attribution.transactionHashes = [backHash, frontHash];
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /bind one recipient/,
  );
});

test("rejects a balance delta for a different recipient", () => {
  const evidence = makeEvidence();
  evidence.beneficiaryBalanceDeltas[0]!.accountAddress = "0x7777777777777777777777777777777777777777";
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /Beneficiary balance deltas/,
  );
});

test("requires beneficiary flow evidence for both outer transactions", () => {
  const evidence = makeEvidence();
  evidence.beneficiaryBalanceDeltas = evidence.beneficiaryBalanceDeltas.filter(
    (flow) => flow.transactionHash === frontHash,
  );
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /Beneficiary balance deltas/,
  );
});

test("rounds negative asset cash flows away from zero to avoid overstating profit", () => {
  const evidence = makeEvidence();
  evidence.beneficiaryBalanceDeltas = [
    {
      transactionHash: frontHash,
      blockHash,
      accountAddress: recipient,
      assetAddress: token,
      amountDelta: "-1",
      source: "execution_trace",
      excludesExecutionCosts: true,
    },
    {
      transactionHash: backHash,
      blockHash,
      accountAddress: recipient,
      assetAddress: token,
      amountDelta: "-2",
      source: "execution_trace",
      excludesExecutionCosts: true,
    },
  ];
  const result = reconstructAttackerNetProfit(candidate, evidence);
  assert.equal(result.netRecipientAssetDeltaValue, "-1");
});

test("requires exactly one mined gas receipt per outer transaction", () => {
  const evidence = makeEvidence();
  evidence.gasCosts.pop();
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /one valid receipt for each outer transaction/,
  );
});

test("requires gas costs to use the declared chain-native asset", () => {
  const evidence = makeEvidence();
  evidence.gasCosts[0]!.nativeAssetAddress = token;
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /one valid receipt for each outer transaction/,
  );
});

test("rejects a gas valuation asset that differs from the declared native asset", async () => {
  const { gasCosts: _ignored, ...evidence } = makeEvidence();
  evidence.nativeAssetAddress = token;
  await assert.rejects(
    reconstructAttackerNetProfitFromRpc(candidate, profitRpc(), evidence),
    /one valid receipt for each outer transaction/,
  );
});

test("requires complete builder-payment trace evidence", () => {
  const evidence = makeEvidence();
  evidence.builderPaymentTraceComplete = false as true;
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /complete trace evidence/,
  );
});

test("requires block-matched valuation for every profit and cost asset", () => {
  const evidence = makeEvidence();
  evidence.valuations[0]!.blockHash = `0x${"9".repeat(64)}`;
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /block-matched/,
  );
});

test("rejects unvalued assets rather than publishing a partial scalar net profit", () => {
  const evidence = makeEvidence();
  evidence.valuations.pop();
  assert.throws(
    () => reconstructAttackerNetProfit(candidate, evidence),
    /Every profit and cost asset requires/,
  );
});

test("includes reverted transaction gas because reverted execution still consumes gas", () => {
  const evidence = makeEvidence();
  evidence.gasCosts[1]!.receiptStatus = "reverted";
  const result = reconstructAttackerNetProfit(candidate, evidence);
  assert.equal(result.gasCost, "10");
});
