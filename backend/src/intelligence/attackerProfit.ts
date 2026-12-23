import { isAddress, isHexString } from "ethers";

import type { SandwichCandidate } from "./sandwichCandidate.js";

export type TracedBeneficiaryBalanceDelta = {
  transactionHash: string;
  blockHash: string;
  accountAddress: string;
  assetAddress: string;
  /** Signed raw-unit balance change for the nominated profit recipient. */
  amountDelta: string;
  source: "execution_trace" | "trace_balance_diff";
  /** Must exclude gas and separately itemized builder payments. */
  excludesExecutionCosts: true;
};

export type TracedGasCost = {
  transactionHash: string;
  transactionIndex: number;
  blockHash: string;
  gasUsed: string;
  effectiveGasPrice: string;
  nativeAssetAddress: string;
  receiptStatus: "success" | "reverted";
};

export type TracedBuilderPayment = {
  transactionHash: string;
  blockHash: string;
  payerAddress: string;
  recipientAddress: string;
  assetAddress: string;
  amount: string;
  source: "execution_trace";
};

export type ProfitAssetValuation = {
  assetAddress: string;
  assetDecimals: number;
  /** Quote-currency units per whole token, represented as an exact fraction. */
  priceNumerator: string;
  priceDenominator: string;
  quoteCurrency: string;
  quoteDecimals: number;
  blockHash: string;
  source: "trusted_oracle" | "independent_market_observation";
};

export type AttackerProfitEvidence = {
  /** The address whose traced balance changes are being measured. */
  profitRecipientAddress: string;
  /** Evidence linking the nominated account to both outer candidate transactions. */
  attribution: {
    source: "execution_trace" | "explicit_transaction_attribution";
    transactionHashes: [string, string];
    sameRecipientConfirmed: true;
  };
  beneficiaryBalanceDeltas: TracedBeneficiaryBalanceDelta[];
  gasCosts: TracedGasCost[];
  builderPayments: TracedBuilderPayment[];
  /** True only when complete traces were inspected for both transactions. */
  builderPaymentTraceComplete: true;
  valuations: ProfitAssetValuation[];
  /** Chain-native asset used to value mined receipt gas costs. */
  nativeAssetAddress: string;
};

export type AttackerNetProfitMeasurement = {
  kind: "attacker_net_profit_reconstruction";
  chainId: number;
  poolId: string;
  blockNumber: number;
  blockHash: string;
  frontRunTransactionHash: string;
  backRunTransactionHash: string;
  profitRecipientAddress: string;
  quoteCurrency: string;
  quoteDecimals: number;
  netRecipientAssetDeltaValue: string;
  gasCost: string;
  builderPayments: string;
  netProfit: string;
  assetFlows: Array<{ assetAddress: string; netAmountDelta: string }>;
  evidence: string[];
  limitations: string[];
  confidence: "low";
  attributionStatus: "reconstructed";
};


export type AttackerProfitRpc = {
  send(method: string, params: unknown[]): Promise<unknown>;
};

type ProfitRpcBlock = {
  hash?: string;
  number?: string;
  transactions?: Array<string | { hash?: string }>;
};

type ProfitRpcReceipt = {
  transactionHash?: string;
  blockHash?: string;
  transactionIndex?: string;
  gasUsed?: string;
  effectiveGasPrice?: string;
  status?: string;
};

/**
 * RPC-backed entry point: obtains canonical block position and actual mined
 * receipt gas for both outer transactions. Beneficiary balance deltas and
 * builder-payment traces still require a trusted execution-trace adapter.
 */
export async function reconstructAttackerNetProfitFromRpc(
  candidate: SandwichCandidate,
  rpc: AttackerProfitRpc,
  evidence: Omit<AttackerProfitEvidence, "gasCosts">,
): Promise<AttackerNetProfitMeasurement> {
  const { frontRun, backRun } = candidate;
  if (
    !validHash(candidate.blockHash) ||
    !validHash(frontRun.transactionHash) ||
    !validHash(backRun.transactionHash) ||
    !Number.isSafeInteger(frontRun.transactionIndex) ||
    !Number.isSafeInteger(backRun.transactionIndex) ||
    frontRun.transactionIndex < 0 ||
    backRun.transactionIndex <= frontRun.transactionIndex ||
    !validAddress(evidence.nativeAssetAddress)
  ) {
    throw new AttackerProfitReconstructionError("Candidate provenance or native gas asset is invalid.");
  }
  const chainId = await rpc.send("eth_chainId", []);
  if (typeof chainId !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainId) || BigInt(chainId) !== BigInt(candidate.chainId)) {
    throw new AttackerProfitReconstructionError("Profit RPC is connected to a different or invalid chain.");
  }
  const block = await rpc.send("eth_getBlockByHash", [candidate.blockHash, false]) as ProfitRpcBlock | null;
  if (
    !block ||
    block.hash?.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    !block.number ||
    !Array.isArray(block.transactions)
  ) {
    throw new AttackerProfitReconstructionError("Profit RPC did not return the candidate's canonical block and transaction list.");
  }
  const canonicalBlock = await rpc.send("eth_getBlockByNumber", [block.number, false]) as ProfitRpcBlock | null;
  if (
    !canonicalBlock ||
    canonicalBlock.hash?.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    canonicalBlock.number?.toLowerCase() !== block.number.toLowerCase()
  ) {
    throw new AttackerProfitReconstructionError("Candidate block hash is not canonical at its declared height.");
  }
  const blockNumber = Number(BigInt(block.number));
  if (!Number.isSafeInteger(blockNumber) || blockNumber !== candidate.blockNumber) {
    throw new AttackerProfitReconstructionError("Candidate block number does not match the canonical RPC block.");
  }
  const hashes = block.transactions.map((transaction) =>
    typeof transaction === "string" ? transaction : transaction.hash,
  );
  if (
    hashes.some((hash) => typeof hash !== "string" || !validHash(hash)) ||
    new Set((hashes as string[]).map((hash) => hash.toLowerCase())).size !== hashes.length
  ) {
    throw new AttackerProfitReconstructionError("Canonical block contains invalid or duplicate transaction hashes.");
  }
  const transactionPairs = [
    { hash: frontRun.transactionHash, index: frontRun.transactionIndex },
    { hash: backRun.transactionHash, index: backRun.transactionIndex },
  ];
  const gasCosts: TracedGasCost[] = [];
  for (const expected of transactionPairs) {
    if (hashes[expected.index]?.toLowerCase() !== expected.hash.toLowerCase()) {
      throw new AttackerProfitReconstructionError("Candidate outer transaction does not occupy its declared canonical block index.");
    }
    const receipt = await rpc.send("eth_getTransactionReceipt", [expected.hash]) as ProfitRpcReceipt | null;
    if (
      !receipt ||
      receipt.transactionHash?.toLowerCase() !== expected.hash.toLowerCase() ||
      receipt.blockHash?.toLowerCase() !== candidate.blockHash.toLowerCase() ||
      typeof receipt.transactionIndex !== "string" ||
      !/^0x[0-9a-fA-F]+$/.test(receipt.transactionIndex) ||
      BigInt(receipt.transactionIndex) !== BigInt(expected.index) ||
      typeof receipt.gasUsed !== "string" ||
      !/^0x[0-9a-fA-F]+$/.test(receipt.gasUsed) ||
      BigInt(receipt.gasUsed) === 0n ||
      typeof receipt.effectiveGasPrice !== "string" ||
      !/^0x[0-9a-fA-F]+$/.test(receipt.effectiveGasPrice) ||
      (receipt.status !== "0x0" && receipt.status !== "0x1")
    ) {
      throw new AttackerProfitReconstructionError("A mined outer-transaction receipt is missing or has invalid block, index, gas, or status evidence.");
    }
    gasCosts.push({
      transactionHash: expected.hash,
      transactionIndex: expected.index,
      blockHash: candidate.blockHash,
      gasUsed: BigInt(receipt.gasUsed).toString(),
      effectiveGasPrice: BigInt(receipt.effectiveGasPrice).toString(),
      nativeAssetAddress: evidence.nativeAssetAddress,
      receiptStatus: receipt.status === "0x1" ? "success" : "reverted",
    });
  }
  const canonicalBlockAfterReceipts = await rpc.send("eth_getBlockByNumber", [block.number, false]) as ProfitRpcBlock | null;
  if (canonicalBlockAfterReceipts?.hash?.toLowerCase() !== candidate.blockHash.toLowerCase()) {
    throw new AttackerProfitReconstructionError("Candidate block changed canonical status during receipt reconstruction.");
  }
  if (!validAddress(evidence.nativeAssetAddress)) {
    throw new AttackerProfitReconstructionError("RPC-backed profit evidence must identify a valid chain-native gas asset.");
  }
  return reconstructAttackerNetProfit(candidate, { ...evidence, gasCosts });
}

export class AttackerProfitReconstructionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttackerProfitReconstructionError";
  }
}

const UINT = /^(0|[1-9][0-9]*)$/;
const INT = /^-?(0|[1-9][0-9]*)$/;

function validHash(value: string): boolean {
  return isHexString(value, 32);
}

function validAddress(value: string): boolean {
  return isAddress(value);
}

function pow10(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new AttackerProfitReconstructionError("Asset and quote decimals must be integers between 0 and 36.");
  }
  return 10n ** BigInt(decimals);
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) {
    throw new AttackerProfitReconstructionError("Cost valuation requires a non-negative numerator and positive denominator.");
  }
  return (numerator + denominator - 1n) / denominator;
}

function valuationValue(
  amount: bigint,
  valuation: ProfitAssetValuation,
  quoteDecimals: number,
  roundCostUp: boolean,
): bigint {
  const numerator = BigInt(valuation.priceNumerator);
  const denominator = BigInt(valuation.priceDenominator);
  if (numerator <= 0n || denominator <= 0n) {
    throw new AttackerProfitReconstructionError("Asset valuation price fraction must be positive.");
  }
  const scaledNumerator = amount * numerator * pow10(quoteDecimals);
  const scaledDenominator = pow10(valuation.assetDecimals) * denominator;
  if (roundCostUp) return ceilDiv(scaledNumerator, scaledDenominator);
  if (scaledNumerator < 0n) return -ceilDiv(-scaledNumerator, scaledDenominator);
  return scaledNumerator / scaledDenominator;
}

/**
 * Computes a conservative quote-currency result from trace-derived beneficiary
 * balance deltas and actual receipt gas costs. This does not infer profit from
 * victim loss or PoolManager event deltas. All evidence is caller-supplied and
 * must come from a trusted trace/attribution pipeline.
 */
export function reconstructAttackerNetProfit(
  candidate: SandwichCandidate,
  evidence: AttackerProfitEvidence,
): AttackerNetProfitMeasurement {
  const { frontRun, backRun } = candidate;
  const requiredHashes = [frontRun.transactionHash.toLowerCase(), backRun.transactionHash.toLowerCase()];
  const recipient = evidence?.profitRecipientAddress;

  if (
    !evidence ||
    !validAddress(recipient) ||
    !evidence.attribution ||
    !evidence.attribution.sameRecipientConfirmed ||
    !["execution_trace", "explicit_transaction_attribution"].includes(evidence.attribution.source) ||
    !Array.isArray(evidence.attribution.transactionHashes) ||
    evidence.attribution.transactionHashes.length !== 2 ||
    evidence.attribution.transactionHashes.some((hash, index) => typeof hash !== "string" || hash.toLowerCase() !== requiredHashes[index]) ||
    !Array.isArray(evidence.beneficiaryBalanceDeltas) ||
    !Array.isArray(evidence.gasCosts) ||
    !Array.isArray(evidence.builderPayments) ||
    !Array.isArray(evidence.valuations) ||
    evidence.builderPaymentTraceComplete !== true
  ) {
    throw new AttackerProfitReconstructionError("Profit attribution must bind one recipient and complete trace evidence to both outer candidate transactions.");
  }

  if (
    frontRun.transactionHash.toLowerCase() === backRun.transactionHash.toLowerCase() ||
    frontRun.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    backRun.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    frontRun.transactionIndex >= backRun.transactionIndex
  ) {
    throw new AttackerProfitReconstructionError("Candidate outer transactions do not form a valid ordered pair in the same block.");
  }

  const expectedHashSet = new Set(requiredHashes);
  const flows = evidence.beneficiaryBalanceDeltas;
  if (flows.length === 0 || requiredHashes.some((hash) => !flows.some((flow) => typeof flow.transactionHash === "string" && flow.transactionHash.toLowerCase() === hash)) || flows.some((flow) =>
    !validHash(flow.transactionHash) ||
    !validHash(flow.blockHash) ||
    !expectedHashSet.has(flow.transactionHash.toLowerCase()) ||
    flow.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    !validAddress(flow.accountAddress) ||
    flow.accountAddress.toLowerCase() !== recipient.toLowerCase() ||
    !validAddress(flow.assetAddress) ||
    !INT.test(flow.amountDelta) ||
    BigInt(flow.amountDelta) === 0n ||
    (flow.source !== "execution_trace" && flow.source !== "trace_balance_diff") ||
    flow.excludesExecutionCosts !== true
  )) {
    throw new AttackerProfitReconstructionError("Beneficiary balance deltas must be non-zero, trace-derived, cost-exclusive, and bound to both candidate transactions.");
  }

  const gas = evidence.gasCosts;
  if (
    gas.length !== 2 ||
    requiredHashes.some((hash) => gas.filter((item) => typeof item.transactionHash === "string" && item.transactionHash.toLowerCase() === hash).length !== 1) ||
    gas.some((item) =>
      !validHash(item.transactionHash) ||
      !validHash(item.blockHash) ||
      !expectedHashSet.has(item.transactionHash.toLowerCase()) ||
      item.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
      item.transactionIndex !== (item.transactionHash.toLowerCase() === requiredHashes[0] ? frontRun.transactionIndex : backRun.transactionIndex) ||
      !validAddress(item.nativeAssetAddress) ||
      item.nativeAssetAddress.toLowerCase() !== evidence.nativeAssetAddress.toLowerCase() ||
      !UINT.test(item.gasUsed) ||
      BigInt(item.gasUsed) === 0n ||
      !UINT.test(item.effectiveGasPrice) ||
      item.receiptStatus !== "success" && item.receiptStatus !== "reverted"
    )
  ) {
    throw new AttackerProfitReconstructionError("Actual gas costs require one valid receipt for each outer transaction.");
  }

  if (evidence.builderPayments.some((payment) =>
    !validHash(payment.transactionHash) ||
    !validHash(payment.blockHash) ||
    !expectedHashSet.has(payment.transactionHash.toLowerCase()) ||
    payment.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
    !validAddress(payment.payerAddress) ||
    payment.payerAddress.toLowerCase() !== recipient.toLowerCase() ||
    !validAddress(payment.recipientAddress) ||
    !validAddress(payment.assetAddress) ||
    !UINT.test(payment.amount) ||
    payment.amount === "0" ||
    payment.source !== "execution_trace"
  )) {
    throw new AttackerProfitReconstructionError("Builder payments must be positive, trace-proven transfers from the nominated recipient in an outer transaction.");
  }

  const valuationMap = new Map<string, ProfitAssetValuation>();
  for (const valuation of evidence.valuations) {
    if (!validAddress(valuation.assetAddress)) {
      throw new AttackerProfitReconstructionError("Asset valuation address is invalid.");
    }
    const key = valuation.assetAddress.toLowerCase();
    if (
      !validHash(valuation.blockHash) ||
      valuation.blockHash.toLowerCase() !== candidate.blockHash.toLowerCase() ||
      !UINT.test(valuation.priceNumerator) ||
      !UINT.test(valuation.priceDenominator) ||
      BigInt(valuation.priceNumerator) === 0n ||
      BigInt(valuation.priceDenominator) === 0n ||
      typeof valuation.quoteCurrency !== "string" ||
      !/^[A-Z0-9]{2,12}$/.test(valuation.quoteCurrency) ||
      (valuation.source !== "trusted_oracle" && valuation.source !== "independent_market_observation")
    ) {
      throw new AttackerProfitReconstructionError("Asset valuations must be positive, block-matched, and sourced from an approved observation.");
    }
    pow10(valuation.assetDecimals);
    pow10(valuation.quoteDecimals);
    if (valuationMap.has(key)) {
      throw new AttackerProfitReconstructionError("Each asset must have exactly one valuation.");
    }
    valuationMap.set(key, valuation);
  }

  const allAssets = new Set<string>([
    ...flows.map((flow) => flow.assetAddress.toLowerCase()),
    ...gas.map((item) => item.nativeAssetAddress.toLowerCase()),
    ...evidence.builderPayments.map((payment) => payment.assetAddress.toLowerCase()),
  ]);
  if ([...allAssets].some((asset) => !valuationMap.has(asset))) {
    throw new AttackerProfitReconstructionError("Every profit and cost asset requires a block-matched valuation.");
  }

  const quoteCurrencies = new Set([...valuationMap.values()].map((value) => value.quoteCurrency));
  const quoteDecimalsSet = new Set([...valuationMap.values()].map((value) => value.quoteDecimals));
  if (quoteCurrencies.size !== 1 || quoteDecimalsSet.size !== 1) {
    throw new AttackerProfitReconstructionError("All asset valuations must use the same quote currency and precision.");
  }
  const quoteCurrency = [...quoteCurrencies][0]!;
  const quoteDecimals = [...quoteDecimalsSet][0]!;

  const assetTotals = new Map<string, bigint>();
  for (const flow of flows) {
    const key = flow.assetAddress.toLowerCase();
    const amount = BigInt(flow.amountDelta);
    assetTotals.set(key, (assetTotals.get(key) ?? 0n) + amount);
  }
  let netRecipientAssetDeltaValue = 0n;
  for (const [asset, amount] of assetTotals) {
    netRecipientAssetDeltaValue += valuationValue(amount, valuationMap.get(asset)!, quoteDecimals, false);
  }

  let gasCost = 0n;
  for (const item of gas) {
    const cost = BigInt(item.gasUsed) * BigInt(item.effectiveGasPrice);
    gasCost += valuationValue(cost, valuationMap.get(item.nativeAssetAddress.toLowerCase())!, quoteDecimals, true);
  }

  let builderPayments = 0n;
  for (const payment of evidence.builderPayments) {
    builderPayments += valuationValue(
      BigInt(payment.amount),
      valuationMap.get(payment.assetAddress.toLowerCase())!,
      quoteDecimals,
      true,
    );
  }

  const netProfit = netRecipientAssetDeltaValue - gasCost - builderPayments;
  return {
    kind: "attacker_net_profit_reconstruction",
    chainId: candidate.chainId,
    poolId: candidate.poolId,
    blockNumber: candidate.blockNumber,
    blockHash: candidate.blockHash,
    frontRunTransactionHash: frontRun.transactionHash,
    backRunTransactionHash: backRun.transactionHash,
    profitRecipientAddress: recipient,
    quoteCurrency,
    quoteDecimals,
    netRecipientAssetDeltaValue: netRecipientAssetDeltaValue.toString(),
    gasCost: gasCost.toString(),
    builderPayments: builderPayments.toString(),
    netProfit: netProfit.toString(),
    assetFlows: [...assetTotals.entries()].map(([assetAddress, amount]) => ({
      assetAddress,
      netAmountDelta: amount.toString(),
    })),
    evidence: [
      "Recipient balance deltas are supplied by transaction-level execution traces for the outer candidate transactions; their signed value is the recipient's net asset change, not gross swap proceeds.",
      "Gas costs are calculated from each mined receipt's gasUsed multiplied by effectiveGasPrice.",
      "Builder payments are included only when explicitly identified in complete execution traces.",
      "Every asset is valued using a block-matched rational price observation in one quote currency.",
    ],
    limitations: [
      "This calculation does not establish malicious intent or prove that the nominated recipient beneficially owns the transaction origin.",
      "The trace, attribution, and valuation providers are trusted inputs; this module validates their binding and structure, not their truth.",
      "Balance-delta evidence must exclude gas and builder payments to avoid double counting.",
      "Unobserved off-chain financing, inventory hedging, rebates, private order-flow payments, and costs outside the two candidate transactions are excluded.",
      "Price observations are point valuations; valuation uncertainty and market impact of liquidating the inventory are not included.",
      "Confidence remains low until the trace and attribution pipeline is independently validated against real mined transactions.",
    ],
    confidence: "low",
    attributionStatus: "reconstructed",
  };
}
