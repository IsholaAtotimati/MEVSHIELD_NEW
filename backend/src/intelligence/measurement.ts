/**
 * Shared measurement contracts for MEV intelligence.
 * Market impact, simulated exposure, and realized attribution are distinct.
 * A simulated scenario is never evidence that an attack was observed.
 */
export type MeasurementConfidence = "low" | "medium" | "high";

export type QuoteProvenance = {
  chainId: number;
  poolId: string;
  blockNumber: number;
  blockHash: string;
  quoteId: string;
};

export type MarketImpactMeasurement = QuoteProvenance & {
  kind: "market_price_impact";
  amountIn: string;
  expectedAmountOut: string;
  priceImpactBps: number;
};

export type PotentialMevExposureMeasurement = QuoteProvenance & {
  kind: "potential_mev_exposure";
  baselineAmountOut: string;
  adversarialAmountOut: string;
  estimatedVictimLoss: string;
  exposureBps: number;
  scenario: "sandwich" | "price_movement";
  assumptions: string[];
  confidence: MeasurementConfidence;
};

export type RealizedMevMeasurement = {
  kind: "realized_mev";
  chainId: number;
  poolId: string;
  victimTransactionHash: string;
  blockNumber: number;
  blockHash: string;
  transactionIndex: number;
  actualAmountOut: string;
  counterfactualAmountOut?: string;
  estimatedVictimLoss?: string;
  attackerNetProfit?: string;
  evidence: string[];
  confidence: MeasurementConfidence;
  attributionStatus: "unverified" | "candidate" | "reconstructed";
};

export type CombinedMevAssessment = {
  marketImpact: MarketImpactMeasurement;
  potentialExposure?: PotentialMevExposureMeasurement;
  realizedMev?: RealizedMevMeasurement;
  pendingThreat: "observed" | "not_observed" | "unknown";
  overallConfidence: MeasurementConfidence;
};
