/**
 * Runtime validation for backend response bodies.
 *
 * Single responsibility: narrow untrusted JSON from the backend into the typed
 * shapes in `lib/types.ts`, and read the backend's error envelope. No fetching,
 * no formatting, no React.
 *
 * Consumers: `useBackendHealth` (health), `usePolicy` (risk preview, policy
 * response, and error messages), and `context/TradeContext` (policy bounds).
 * Add a parser here instead of casting a `fetch` body inline.
 */
import type {
  BackendHealth,
  LiveProtectedQuoteResponse,
  PolicyResponse,
  RiskPreviewResult,
  SepoliaMonitorStatus,
} from "./types";

const DECIMAL_STRING = /^\d+$/;
const POSITIVE_DECIMAL_STRING = /^[1-9]\d*$/;

/** True for a non-negative integer in decimal string form, e.g. "1500000". */
export function isDecimalString(value: string): boolean {
  return DECIMAL_STRING.test(value);
}

/** True for a strictly positive integer in decimal string form, e.g. "1". */
export function isPositiveDecimalString(value: string): boolean {
  return POSITIVE_DECIMAL_STRING.test(value);
}

/**
 * Reads the `error` string out of a backend failure body.
 *
 * The backend always answers a failure with `{ error, code, requestId }`; when
 * the body is not that shape (a proxy page, a truncated response) the caller
 * gets its fallback instead of "[object Object]".
 */
export function apiErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === "string") return error;
  }
  return fallback;
}

const MONITOR_STATUSES = ["starting", "connected", "error", "disabled"];

function parseSepoliaMonitor(value: unknown): SepoliaMonitorStatus | undefined {
  if (!value || typeof value !== "object") return undefined;
  const monitor = value as Record<string, unknown>;
  if (
    typeof monitor.status !== "string" ||
    !MONITOR_STATUSES.includes(monitor.status)
  ) {
    return undefined;
  }
  const lastCheckedBlock = monitor.lastCheckedBlock;
  if (
    lastCheckedBlock !== undefined &&
    !(typeof lastCheckedBlock === "number" &&
      Number.isSafeInteger(lastCheckedBlock) &&
      lastCheckedBlock >= 0)
  ) {
    return undefined;
  }
  return {
    status: monitor.status,
    ...(typeof lastCheckedBlock === "number" ? { lastCheckedBlock } : {}),
  };
}

/**
 * Validates GET /health. Returns null when the body is not a health payload;
 * an unrecognised `sepoliaMonitor` shape is dropped rather than trusted so the
 * Network page never renders "[object Object]".
 */
export function parseHealthBody(body: unknown): BackendHealth | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.status !== "string") return null;

  const monitor = parseSepoliaMonitor(record.sepoliaMonitor);

  return {
    status: record.status,
    ...(typeof record.service === "string" ? { service: record.service } : {}),
    ...(typeof record.chainId === "number" ? { chainId: record.chainId } : {}),
    ...(typeof record.policySigningEnabled === "boolean"
      ? { policySigningEnabled: record.policySigningEnabled }
      : {}),
    ...(typeof record.localDemoMode === "boolean"
      ? { localDemoMode: record.localDemoMode }
      : {}),
    ...(monitor ? { sepoliaMonitor: monitor } : {}),
  };
}

function isRiskLevel(
  value: unknown,
): value is RiskPreviewResult["riskLevel"] {
  return value === "LOW" || value === "MEDIUM" || value === "HIGH";
}

export function parseRiskPreviewBody(body: unknown): RiskPreviewResult | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (
    typeof record.estimatedLoss !== "string" ||
    !DECIMAL_STRING.test(record.estimatedLoss) ||
    typeof record.estimatedFee !== "string" ||
    !DECIMAL_STRING.test(record.estimatedFee) ||
    typeof record.maxLoss !== "string" ||
    !DECIMAL_STRING.test(record.maxLoss) ||
    typeof record.maxFee !== "string" ||
    !DECIMAL_STRING.test(record.maxFee) ||
    !isRiskLevel(record.riskLevel) ||
    typeof record.model !== "string" ||
    typeof record.disclaimer !== "string"
  ) {
    return null;
  }
  return {
    estimatedLoss: record.estimatedLoss,
    estimatedFee: record.estimatedFee,
    maxLoss: record.maxLoss,
    maxFee: record.maxFee,
    riskLevel: record.riskLevel,
    model: record.model,
    disclaimer: record.disclaimer,
    requestedAmount: "",
    inputToken: "ETH",
    outputToken: "USDC",
    zeroForOne: false,
  };
}

export function parsePolicyResponseBody(body: unknown): PolicyResponse | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const policy = record.policy;
  if (!policy || typeof policy !== "object") return null;
  const p = policy as Record<string, unknown>;
  const stringFields = [
    "poolId",
    "trader",
    "nonce",
    "expiry",
    "maxLoss",
    "maxFee",
    "amountSpecified",
    "sqrtPriceLimitX96",
    "minAmountOut",
  ] as const;
  for (const key of stringFields) {
    if (typeof p[key] !== "string") return null;
  }

  if (typeof p.zeroForOne !== "boolean") return null;
  for (const key of ["estimatedLoss", "estimatedFee", "signature", "policyId"] as const) {
    if (typeof record[key] !== "string") return null;
  }
  if (
    !DECIMAL_STRING.test(p.maxLoss as string) ||
    !DECIMAL_STRING.test(p.maxFee as string) ||
    !DECIMAL_STRING.test(p.minAmountOut as string)
  ) {
    return null;
  }
  return {
    policy: {
      poolId: p.poolId as string,
      trader: p.trader as string,
      nonce: p.nonce as string,
      expiry: p.expiry as string,
      maxLoss: p.maxLoss as string,
      maxFee: p.maxFee as string,
      zeroForOne: p.zeroForOne as boolean,
      amountSpecified: p.amountSpecified as string,
      sqrtPriceLimitX96: p.sqrtPriceLimitX96 as string,
      minAmountOut: p.minAmountOut as string,
    },
    estimatedLoss: record.estimatedLoss as string,
    estimatedFee: record.estimatedFee as string,
    riskLevel:
      typeof record.riskLevel === "string" ? record.riskLevel : "LOW",
    signature: record.signature as string,
    policyId: record.policyId as string,
    requestId:
      typeof record.requestId === "string" ? record.requestId : "",
    demoMode: record.demoMode === true,
  };
}

export function parseLiveProtectedQuoteBody(
  body: unknown,
): LiveProtectedQuoteResponse | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const poolState = record.poolState;
  if (!poolState || typeof poolState !== "object") return null;
  const state = poolState as Record<string, unknown>;
  const poolId = record.poolId;
  const amountSpecified = record.amountSpecified;
  const amountOut = record.amountOut;
  const minAmountOut = record.minAmountOut;
  const sqrtPriceLimitX96 = record.sqrtPriceLimitX96;
  const quotedAt = record.quotedAt;
  const expiresAt = record.expiresAt;
  const quoteId = record.quoteId;
  const chainId = record.chainId;
  const zeroForOne = record.zeroForOne;
  const priceImpactBps = record.priceImpactBps;
  const feePips = record.feePips;
  const blockNumber = record.blockNumber;
  const blockHash = record.blockHash;
  const blockTimestamp = record.blockTimestamp;
  const sqrtPrice = state.sqrtPriceX96;
  const tick = state.tick;
  const liquidity = state.liquidity;
  if (
    typeof poolId !== "string" ||
    typeof amountSpecified !== "string" ||
    typeof amountOut !== "string" ||
    typeof minAmountOut !== "string" ||
    typeof sqrtPriceLimitX96 !== "string" ||
    typeof quotedAt !== "string" ||
    typeof expiresAt !== "string" ||
    typeof quoteId !== "string" ||
    typeof chainId !== "number" ||
    !Number.isSafeInteger(chainId) ||
    typeof zeroForOne !== "boolean" ||
    typeof priceImpactBps !== "number" ||
    !Number.isFinite(priceImpactBps) ||
    priceImpactBps < 0 ||
    priceImpactBps > 10_000 ||
    typeof feePips !== "number" ||
    !Number.isInteger(feePips) ||
    feePips < 0 ||
    feePips >= 1_000_000 ||
    typeof blockNumber !== "number" ||
    !Number.isSafeInteger(blockNumber) ||
    blockNumber < 0 ||
    typeof blockHash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(blockHash) ||
    typeof blockTimestamp !== "number" ||
    !Number.isSafeInteger(blockTimestamp) ||
    blockTimestamp < 0 ||
    typeof sqrtPrice !== "string" ||
    typeof tick !== "number" ||
    !Number.isInteger(tick) ||
    typeof liquidity !== "string"
  ) {
    return null;
  }
  if (
    !/^0x[0-9a-fA-F]{64}$/.test(poolId) ||
    !/^0x[0-9a-fA-F]{64}$/.test(quoteId) ||
    !/^-[1-9]\d*$/.test(amountSpecified) ||
    !isPositiveDecimalString(amountOut) ||
    !isPositiveDecimalString(minAmountOut) ||
    !isPositiveDecimalString(sqrtPriceLimitX96) ||
    !isDecimalString(sqrtPrice) ||
    !isDecimalString(liquidity) ||
    !Number.isFinite(Date.parse(quotedAt)) ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    BigInt(minAmountOut) > BigInt(amountOut) ||
    Date.parse(expiresAt) <= Date.parse(quotedAt)
  ) {
    return null;
  }
  return {
    chainId,
    poolId,
    zeroForOne,
    amountSpecified,
    amountOut,
    minAmountOut,
    priceImpactBps,
    sqrtPriceLimitX96,
    feePips,
    blockNumber,
    blockHash,
    blockTimestamp,
    quotedAt,
    expiresAt,
    quoteId,
    poolState: { sqrtPriceX96: sqrtPrice, tick, liquidity },
  };
}
