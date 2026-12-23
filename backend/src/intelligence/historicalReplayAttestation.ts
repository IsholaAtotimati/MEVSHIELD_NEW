import { isHexString } from "ethers";

export type ReplayedTransaction = {
  transactionIndex: number;
  transactionHash: string;
  status: "success" | "reverted";
};

/**
 * Caller-produced evidence from an archive/fork replay adapter.
 *
 * This is a structured attestation, not a cryptographic proof. The adapter
 * remains responsible for faithfully replaying the canonical block from its
 * parent state and reading pool + tick storage before the target transaction.
 */
export type HistoricalReplayAttestation = {
  method: "archive_block_replay";
  chainId: number;
  blockNumber: number;
  blockHash: string;
  parentBlockHash: string;
  targetTransactionIndex: number;
  targetTransactionHash: string;
  canonicalTransactionHashes: string[];
  replayedTransactions: ReplayedTransaction[];
  poolStateCapturedBeforeTarget: boolean;
  tickStateCapturedBeforeTarget: boolean;
  replayComplete: boolean;
};

export class InvalidHistoricalReplayAttestationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidHistoricalReplayAttestationError";
  }
}

function isHash(value: string): boolean {
  return isHexString(value, 32);
}

/**
 * Fail closed unless the adapter declares a complete, contiguous replay of
 * every transaction before the candidate front-run in the same block.
 * Reverted transactions count: they were executed, even though their state
 * changes were rolled back.
 */
export function validateHistoricalReplayAttestation(
  attestation: HistoricalReplayAttestation,
  expected: {
    chainId: number;
    blockNumber: number;
    blockHash: string;
    targetTransactionIndex: number;
    targetTransactionHash: string;
  },
): void {
  if (
    !attestation ||
    typeof attestation.blockHash !== "string" ||
    typeof attestation.parentBlockHash !== "string" ||
    typeof attestation.targetTransactionHash !== "string" ||
    !Array.isArray(attestation.canonicalTransactionHashes) ||
    !Array.isArray(attestation.replayedTransactions) ||
    attestation.method !== "archive_block_replay" ||
    attestation.chainId !== expected.chainId ||
    attestation.blockNumber !== expected.blockNumber ||
    attestation.blockHash.toLowerCase() !== expected.blockHash.toLowerCase() ||
    attestation.targetTransactionIndex !== expected.targetTransactionIndex ||
    attestation.targetTransactionHash.toLowerCase() !==
      expected.targetTransactionHash.toLowerCase()
  ) {
    throw new InvalidHistoricalReplayAttestationError(
      "Replay attestation does not match the candidate front-run and canonical block.",
    );
  }

  if (
    !isHash(attestation.blockHash) ||
    !isHash(attestation.parentBlockHash) ||
    !isHash(attestation.targetTransactionHash) ||
    !Number.isSafeInteger(attestation.targetTransactionIndex) ||
    attestation.targetTransactionIndex < 0
  ) {
    throw new InvalidHistoricalReplayAttestationError(
      "Replay attestation contains invalid block or transaction provenance.",
    );
  }

  if (
    !attestation.replayComplete ||
    !attestation.poolStateCapturedBeforeTarget ||
    !attestation.tickStateCapturedBeforeTarget
  ) {
    throw new InvalidHistoricalReplayAttestationError(
      "Replay must be complete and capture both pool and tick state immediately before the target transaction.",
    );
  }

  if (
    attestation.canonicalTransactionHashes.length <= attestation.targetTransactionIndex ||
    attestation.canonicalTransactionHashes.some((hash) => !isHash(hash)) ||
    attestation.canonicalTransactionHashes[attestation.targetTransactionIndex]?.toLowerCase() !==
      attestation.targetTransactionHash.toLowerCase()
  ) {
    throw new InvalidHistoricalReplayAttestationError(
      "Canonical transaction hashes must identify the target transaction at its declared block index.",
    );
  }

  const canonicalHashes = attestation.canonicalTransactionHashes.map((hash) =>
    hash.toLowerCase(),
  );
  if (new Set(canonicalHashes).size !== canonicalHashes.length) {
    throw new InvalidHistoricalReplayAttestationError(
      "Canonical block transaction hashes must be unique.",
    );
  }

  if (attestation.replayedTransactions.length !== attestation.targetTransactionIndex) {
    throw new InvalidHistoricalReplayAttestationError(
      "Replay must include every transaction preceding the target transaction.",
    );
  }

  const seenHashes = new Set<string>();
  for (let index = 0; index < attestation.replayedTransactions.length; index += 1) {
    const transaction = attestation.replayedTransactions[index]!;
    if (
      transaction.transactionIndex !== index ||
      !isHash(transaction.transactionHash) ||
      transaction.transactionHash.toLowerCase() !==
        attestation.canonicalTransactionHashes[index]?.toLowerCase() ||
      seenHashes.has(transaction.transactionHash.toLowerCase()) ||
      (transaction.status !== "success" && transaction.status !== "reverted")
    ) {
      throw new InvalidHistoricalReplayAttestationError(
        "Replayed transactions must be unique, valid, and contiguous from transaction index zero.",
      );
    }
    seenHashes.add(transaction.transactionHash.toLowerCase());
  }
}
