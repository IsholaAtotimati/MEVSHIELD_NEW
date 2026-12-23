import { Interface, getAddress, isAddress } from "ethers";

/**
 * Canonical Uniswap v4 PoolManager Swap event.
 *
 * The event records pool deltas and post-swap pool state. It does not by itself
 * identify a sandwich, the end-user, or an attacker's profit.
 */
const poolManagerInterface = new Interface([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);

const swapTopic = poolManagerInterface.getEvent("Swap")!.topicHash;

export type PoolManagerSwapLog = {
  address: string;
  topics: readonly string[];
  data: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
};

export type NormalizedPoolManagerSwap = {
  kind: "uniswap_v4_pool_manager_swap";
  chainId: number;
  poolManager: string;
  poolId: string;
  sender: string;
  amount0: string;
  amount1: string;
  sqrtPriceX96: string;
  liquidity: string;
  tick: number;
  feePips: number;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
};

export class InvalidPoolManagerSwapLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPoolManagerSwapLogError";
  }
}

/**
 * Decode a mined PoolManager Swap log into lossless base-unit fields.
 * Rejects logs from any other address and logs without canonical inclusion data.
 */
export function decodePoolManagerSwapLog(
  log: PoolManagerSwapLog,
  expectedPoolManager: string,
  chainId: number,
): NormalizedPoolManagerSwap {
  if (!isAddress(expectedPoolManager) || !isAddress(log.address)) {
    throw new InvalidPoolManagerSwapLogError("PoolManager address is invalid.");
  }
  const poolManager = getAddress(expectedPoolManager);
  if (getAddress(log.address) !== poolManager) {
    throw new InvalidPoolManagerSwapLogError(
      "Swap log was not emitted by the configured PoolManager.",
    );
  }
  if (log.topics[0]?.toLowerCase() !== swapTopic.toLowerCase()) {
    throw new InvalidPoolManagerSwapLogError("Log is not a PoolManager Swap event.");
  }
  if (
    !Number.isSafeInteger(chainId) ||
    chainId <= 0 ||
    !Number.isSafeInteger(log.blockNumber) ||
    log.blockNumber < 0 ||
    !Number.isSafeInteger(log.transactionIndex) ||
    log.transactionIndex < 0 ||
    !Number.isSafeInteger(log.logIndex) ||
    log.logIndex < 0 ||
    !/^0x[0-9a-fA-F]{64}$/.test(log.blockHash) ||
    !/^0x[0-9a-fA-F]{64}$/.test(log.transactionHash)
  ) {
    throw new InvalidPoolManagerSwapLogError(
      "Swap log is missing valid mined-transaction provenance.",
    );
  }

  let parsed;
  try {
    parsed = poolManagerInterface.parseLog({
      topics: [...log.topics],
      data: log.data,
    });
  } catch {
    throw new InvalidPoolManagerSwapLogError("PoolManager Swap event data is malformed.");
  }
  if (!parsed) {
    throw new InvalidPoolManagerSwapLogError("PoolManager Swap event could not be decoded.");
  }

  return {
    kind: "uniswap_v4_pool_manager_swap",
    chainId,
    poolManager,
    poolId: String(parsed.args.id),
    sender: getAddress(String(parsed.args.sender)),
    amount0: (parsed.args.amount0 as bigint).toString(),
    amount1: (parsed.args.amount1 as bigint).toString(),
    sqrtPriceX96: (parsed.args.sqrtPriceX96 as bigint).toString(),
    liquidity: (parsed.args.liquidity as bigint).toString(),
    tick: Number(parsed.args.tick),
    feePips: Number(parsed.args.fee),
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    transactionHash: log.transactionHash,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
  };
}
