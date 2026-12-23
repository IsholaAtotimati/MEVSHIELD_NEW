import { getAddress, isAddress, isHexString } from "ethers";

import {
  decodeV4PoolSnapshot,
  poolStorageSlots,
  tickBitmapStorageSlot,
  tickInfoStorageSlot,
  type V4PoolSnapshot,
} from "../risk/v4Quote.js";
import type {
  HistoricalTickDataProvider,
  PreFrontRunPoolState,
  VictimExecutionModeEvidence,
} from "./victimCounterfactual.js";
import type {
  HistoricalReplayAttestation,
  ReplayedTransaction,
} from "./historicalReplayAttestation.js";

type RpcBlock = {
  hash?: string;
  parentHash?: string;
  number?: string;
  transactions?: Array<string | { hash?: string }>;
};

type AccountStateDiff = {
  storage?: Record<string, string>;
};

type TraceResult = {
  txHash?: string;
  result?: {
    pre?: Record<string, AccountStateDiff>;
    post?: Record<string, AccountStateDiff>;
  };
};

export type HistoricalReplayRpc = {
  send(method: string, params: unknown[]): Promise<unknown>;
};

export type HistoricalReplayRequest = {
  chainId: number;
  poolManager: string;
  poolId: string;
  tickSpacing: number;
  blockHash: string;
  targetTransactionIndex: number;
  targetTransactionHash: string;
  victimExecutionMode: VictimExecutionModeEvidence;
};

/**
 * Reconstructs PoolManager storage immediately before a transaction by
 * applying Geth's prestateTracer diffMode writes for every earlier transaction
 * to the parent-block storage baseline.
 *
 * This requires an archive/debug RPC that supports debug_traceBlockByHash and
 * Geth's prestateTracer diffMode. Unsupported or incomplete trace responses
 * fail closed. The RPC provider remains a trust boundary; this is not a
 * cryptographic proof of execution.
 */
export async function reconstructPreFrontRunPoolState(
  rpc: HistoricalReplayRpc,
  request: HistoricalReplayRequest,
): Promise<PreFrontRunPoolState> {
  if (
    !Number.isSafeInteger(request.chainId) ||
    request.chainId <= 0 ||
    !isAddress(request.poolManager) ||
    !/^0x[0-9a-fA-F]{64}$/.test(request.poolId) ||
    !Number.isInteger(request.tickSpacing) ||
    request.tickSpacing <= 0 ||
    !isHexString(request.blockHash, 32) ||
    !isHexString(request.targetTransactionHash, 32) ||
    !Number.isSafeInteger(request.targetTransactionIndex) ||
    request.targetTransactionIndex < 0
  ) {
    throw new HistoricalReplayUnavailableError("Historical replay request has invalid chain, pool, or transaction provenance.");
  }

  const manager = getAddress(request.poolManager);
  const chainIdResult = await rpc.send("eth_chainId", []);
  if (typeof chainIdResult !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainIdResult)) {
    throw new HistoricalReplayUnavailableError("Archive RPC returned an invalid chain ID.");
  }
  const actualChainId = BigInt(chainIdResult);
  if (actualChainId !== BigInt(request.chainId)) {
    throw new HistoricalReplayUnavailableError("Archive RPC is connected to a different chain.");
  }
  const block = await rpc.send("eth_getBlockByHash", [request.blockHash, true]) as RpcBlock | null;
  if (
    !block ||
    block.hash?.toLowerCase() !== request.blockHash.toLowerCase() ||
    !block.parentHash ||
    !isHexString(block.parentHash, 32) ||
    !block.number ||
    !Array.isArray(block.transactions)
  ) {
    throw new HistoricalReplayUnavailableError("Archive RPC did not return the requested canonical block with parent and transactions.");
  }

  const canonicalBlock = await rpc.send("eth_getBlockByNumber", [block.number, false]) as RpcBlock | null;
  if (
    !canonicalBlock ||
    canonicalBlock.hash?.toLowerCase() !== request.blockHash.toLowerCase() ||
    canonicalBlock.number?.toLowerCase() !== block.number.toLowerCase()
  ) {
    throw new HistoricalReplayUnavailableError("Requested block hash is not the canonical block at its declared height.");
  }

  const canonicalHashes = block.transactions.map((transaction) =>
    typeof transaction === "string" ? transaction : transaction.hash,
  );
  if (
    canonicalHashes.some((hash) => typeof hash !== "string" || !isHexString(hash, 32)) ||
    canonicalHashes[request.targetTransactionIndex]?.toLowerCase() !== request.targetTransactionHash.toLowerCase()
  ) {
    throw new HistoricalReplayUnavailableError("Target transaction is not at the declared index in the requested canonical block.");
  }

  const normalizedCanonicalHashes = (canonicalHashes as string[]).map((hash) => hash.toLowerCase());
  if (new Set(normalizedCanonicalHashes).size !== normalizedCanonicalHashes.length) {
    throw new HistoricalReplayUnavailableError("Canonical block transaction hashes must be unique.");
  }

  const traces = await rpc.send("debug_traceBlockByHash", [
    request.blockHash,
    { tracer: "prestateTracer", tracerConfig: { diffMode: true } },
  ]) as TraceResult[];

  if (!Array.isArray(traces) || traces.length !== canonicalHashes.length) {
    throw new HistoricalReplayUnavailableError("Archive RPC trace is incomplete; expected one prestate diff for every block transaction.");
  }

  const orderedTraces = traces.slice(0, request.targetTransactionIndex);
  const replayedTransactions: ReplayedTransaction[] = [];
  for (let index = 0; index < canonicalHashes.length; index += 1) {
    const trace = traces[index];
    if (
      !trace ||
      typeof trace.txHash !== "string" ||
      trace.txHash.toLowerCase() !== canonicalHashes[index]!.toLowerCase() ||
      !trace.result ||
      !trace.result.pre ||
      !trace.result.post
    ) {
      throw new HistoricalReplayUnavailableError("Trace results must be complete and ordered by canonical transaction index.");
    }
    if (index < request.targetTransactionIndex) {
      const receipt = await rpc.send("eth_getTransactionReceipt", [canonicalHashes[index]]) as {
        status?: string;
        blockHash?: string;
        transactionIndex?: string;
      } | null;
      if (
        !receipt ||
        (receipt.status !== "0x0" && receipt.status !== "0x1") ||
        receipt.blockHash?.toLowerCase() !== request.blockHash.toLowerCase() ||
        typeof receipt.transactionIndex !== "string" ||
        !/^0x[0-9a-fA-F]+$/.test(receipt.transactionIndex) ||
        BigInt(receipt.transactionIndex) !== BigInt(index)
      ) {
        throw new HistoricalReplayUnavailableError("A preceding transaction receipt is missing or does not match the canonical block and transaction index.");
      }
      replayedTransactions.push({
        transactionIndex: index,
        transactionHash: canonicalHashes[index]!,
        status: receipt.status === "0x1" ? "success" : "reverted",
      });
    }
  }

  const blockNumber = Number(BigInt(block.number));
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new HistoricalReplayUnavailableError("Canonical block number is invalid.");
  }
  const parentBlock = await rpc.send("eth_getBlockByHash", [block.parentHash, false]) as RpcBlock | null;
  if (
    !parentBlock ||
    parentBlock.hash?.toLowerCase() !== block.parentHash.toLowerCase() ||
    !parentBlock.number
  ) {
    throw new HistoricalReplayUnavailableError("Archive RPC could not verify the parent block used as the replay baseline.");
  }
  const parentBlockNumber = BigInt(parentBlock.number);
  if (parentBlockNumber + 1n !== BigInt(block.number)) {
    throw new HistoricalReplayUnavailableError("Parent block number is not immediately before the target block.");
  }

  const poolSlots = poolStorageSlots(request.poolId);
  const readHistoricalStorage = async (slot: bigint): Promise<bigint> => {
    const slotHex = `0x${slot.toString(16).padStart(64, "0")}`;
    const baseline = await rpc.send("eth_getStorageAt", [
      manager,
      slotHex,
      { blockHash: block.parentHash, requireCanonical: true },
    ]);
    if (typeof baseline !== "string" || !isHexString(baseline, 32)) {
      throw new HistoricalReplayUnavailableError("Archive RPC returned malformed parent-block storage.");
    }

    let current = BigInt(baseline);
    for (let index = 0; index < orderedTraces.length; index += 1) {
      const result = orderedTraces[index]!.result!;
      const before = findAccountState(result.pre!, manager);
      const after = findAccountState(result.post!, manager);
      const beforeValue = findStorageValue(before?.storage, slotHex);
      const afterValue = findStorageValue(after?.storage, slotHex);
      if (beforeValue !== undefined || afterValue !== undefined) {
        if (beforeValue === undefined || afterValue === undefined) {
          throw new HistoricalReplayUnavailableError("Trace diff omitted one side of a changed PoolManager storage slot.");
        }
        if (BigInt(beforeValue) !== current) {
          throw new HistoricalReplayUnavailableError("Trace storage pre-state does not continue from the parent baseline and preceding transaction diffs.");
        }
        current = BigInt(afterValue);
      }
    }
    return current;
  };

  const [slot0Word, liquidityWord] = await Promise.all([
    readHistoricalStorage(poolSlots.state),
    readHistoricalStorage(poolSlots.liquidity),
  ]);
  let snapshot: V4PoolSnapshot;
  try {
    snapshot = decodeV4PoolSnapshot(slot0Word, liquidityWord);
  } catch (error) {
    throw new HistoricalReplayUnavailableError(
      error instanceof Error ? `Replayed PoolManager state is invalid: ${error.message}` : "Replayed PoolManager state is invalid.",
    );
  }

  const tickDataProvider: HistoricalTickDataProvider = {
    async getTick(tick) {
      const word = await readHistoricalStorage(tickInfoStorageSlot(poolSlots.ticks, tick));
      return { liquidityNet: BigInt.asIntN(128, word >> 128n).toString() };
    },
    async nextInitializedTickWithinOneWord(tick, lte, tickSpacing) {
      const compressed = Math.floor(tick / tickSpacing);
      const wordPosition = lte ? compressed >> 8 : (compressed + 1) >> 8;
      const slot = tickBitmapStorageSlot(poolSlots.tickBitmap, wordPosition);
      const bitmap = await readHistoricalStorage(slot);
      if (lte) {
        const bitPosition = compressed & 0xff;
        const masked = bitmap & ((1n << BigInt(bitPosition + 1)) - 1n);
        if (masked === 0n) {
          return [(compressed - bitPosition) * tickSpacing, false];
        }
        const mostSignificantBit = masked.toString(2).length - 1;
        return [(compressed - (bitPosition - mostSignificantBit)) * tickSpacing, true];
      }
      const nextCompressed = compressed + 1;
      const bitPosition = nextCompressed & 0xff;
      const mask = ((1n << 256n) - 1n) ^ ((1n << BigInt(bitPosition)) - 1n);
      const masked = bitmap & mask;
      if (masked === 0n) {
        return [(nextCompressed + (255 - bitPosition)) * tickSpacing, false];
      }
      let leastSignificantBit = 0;
      let value = masked;
      while ((value & 1n) === 0n) {
        value >>= 1n;
        leastSignificantBit += 1;
      }
      return [(nextCompressed + leastSignificantBit - bitPosition) * tickSpacing, true];
    },
  };

  const canonicalBlockAfterReplay = await rpc.send("eth_getBlockByNumber", [block.number, false]) as RpcBlock | null;
  if (canonicalBlockAfterReplay?.hash?.toLowerCase() !== request.blockHash.toLowerCase()) {
    throw new HistoricalReplayUnavailableError("Canonical block changed during historical state reconstruction.");
  }

  const attestation: HistoricalReplayAttestation = {
    method: "archive_block_replay",
    chainId: request.chainId,
    blockNumber,
    blockHash: request.blockHash,
    parentBlockHash: block.parentHash,
    targetTransactionIndex: request.targetTransactionIndex,
    targetTransactionHash: request.targetTransactionHash,
    canonicalTransactionHashes: canonicalHashes as string[],
    replayedTransactions,
    poolStateCapturedBeforeTarget: true,
    tickStateCapturedBeforeTarget: true,
    replayComplete: true,
  };

  return {
    snapshot,
    victimExecutionMode: request.victimExecutionMode,
    chainId: request.chainId,
    poolId: request.poolId,
    blockNumber,
    blockHash: request.blockHash,
    beforeTransactionIndex: request.targetTransactionIndex,
    statePosition: "immediately_before_front_run",
    tickStatePosition: "immediately_before_front_run",
    replayAttestation: attestation,
    tickDataProvider,
  };
}

export class HistoricalReplayUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoricalReplayUnavailableError";
  }
}

function findAccountState(
  accounts: Record<string, AccountStateDiff>,
  address: string,
): AccountStateDiff | undefined {
  const key = Object.keys(accounts).find((candidate) => candidate.toLowerCase() === address.toLowerCase());
  return key ? accounts[key] : undefined;
}

function findStorageValue(
  storage: Record<string, string> | undefined,
  slot: string,
): string | undefined {
  if (!storage) return undefined;
  const key = Object.keys(storage).find((candidate) => candidate.toLowerCase() === slot.toLowerCase());
  if (!key) return undefined;
  const value = storage[key];
  if (typeof value !== "string" || !isHexString(value, 32)) {
    throw new HistoricalReplayUnavailableError("Trace contains malformed storage diff values.");
  }
  return value;
}
