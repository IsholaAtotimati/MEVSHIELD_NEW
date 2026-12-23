import type { NormalizedPoolManagerSwap } from "./swapEvent.js";

/**
 * A deliberately conservative, block-local pattern screen.
 *
 * This identifies ordering patterns worth reconstructing; it does not prove
 * malicious intent, identify the end-user, or calculate attacker profit.
 */
export type SandwichCandidate = {
  kind: "sandwich_candidate";
  chainId: number;
  poolManager: string;
  poolId: string;
  blockNumber: number;
  blockHash: string;
  frontRun: NormalizedPoolManagerSwap;
  victim: NormalizedPoolManagerSwap;
  backRun: NormalizedPoolManagerSwap;
  confidence: "low";
  attributionStatus: "candidate";
  evidence: string[];
  limitations: string[];
};

function direction(swap: NormalizedPoolManagerSwap): "zero_for_one" | "one_for_zero" | "invalid" {
  const amount0 = BigInt(swap.amount0);
  const amount1 = BigInt(swap.amount1);
  if (amount0 > 0n && amount1 < 0n) return "zero_for_one";
  if (amount0 < 0n && amount1 > 0n) return "one_for_zero";
  return "invalid";
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameHash(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * A candidate requires a same-pool, same-block round trip by the same
 * PoolManager event sender, with an intervening swap in the reverse direction.
 *
 * PoolManager Swap.sender is the immediate caller (often a router), not
 * necessarily the EOA or economic actor. Therefore candidates remain low
 * confidence and must not be presented as confirmed sandwiches.
 */
export function detectSandwichCandidates(
  swaps: readonly NormalizedPoolManagerSwap[],
): SandwichCandidate[] {
  const candidates: SandwichCandidate[] = [];
  const ordered = [...swaps].sort(
    (a, b) => a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex,
  );

  for (let frontIndex = 0; frontIndex < ordered.length; frontIndex += 1) {
    const frontRun = ordered[frontIndex]!;
    const frontDirection = direction(frontRun);
    if (frontDirection === "invalid") continue;

    for (let backIndex = frontIndex + 2; backIndex < ordered.length; backIndex += 1) {
      const backRun = ordered[backIndex]!;
      if (
        frontRun.chainId !== backRun.chainId ||
        frontRun.blockNumber !== backRun.blockNumber ||
        !sameHash(frontRun.blockHash, backRun.blockHash) ||
        !sameAddress(frontRun.poolManager, backRun.poolManager) ||
        frontRun.poolId.toLowerCase() !== backRun.poolId.toLowerCase() ||
        !sameAddress(frontRun.sender, backRun.sender) ||
        frontRun.transactionIndex >= backRun.transactionIndex ||
        sameHash(frontRun.transactionHash, backRun.transactionHash) ||
        direction(backRun) === "invalid" ||
        direction(backRun) === frontDirection
      ) continue;

      for (let victimIndex = frontIndex + 1; victimIndex < backIndex; victimIndex += 1) {
        const victim = ordered[victimIndex]!;
        if (
          victim.chainId !== frontRun.chainId ||
          victim.blockNumber !== frontRun.blockNumber ||
          !sameHash(victim.blockHash, frontRun.blockHash) ||
          !sameAddress(victim.poolManager, frontRun.poolManager) ||
          victim.poolId.toLowerCase() !== frontRun.poolId.toLowerCase() ||
          victim.transactionIndex <= frontRun.transactionIndex ||
          victim.transactionIndex >= backRun.transactionIndex ||
          sameHash(victim.transactionHash, frontRun.transactionHash) ||
          sameHash(victim.transactionHash, backRun.transactionHash) ||
          direction(victim) !== direction(backRun)
        ) continue;

        candidates.push({
          kind: "sandwich_candidate",
          chainId: frontRun.chainId,
          poolManager: frontRun.poolManager,
          poolId: frontRun.poolId,
          blockNumber: frontRun.blockNumber,
          blockHash: frontRun.blockHash,
          frontRun,
          victim,
          backRun,
          confidence: "low",
          attributionStatus: "candidate",
          evidence: [
            "Three distinct mined transactions occur in front-run, victim, back-run order.",
            "All three swaps reference the same PoolManager, pool ID, block number, and block hash.",
            "The outer swaps share the same PoolManager event sender and have opposite swap directions.",
            "The intervening victim swap has the same direction as the outer back-run.",
          ],
          limitations: [
            "PoolManager Swap.sender is the immediate caller and may be a shared router; it does not prove common beneficial ownership.",
            "Ordering and direction alone do not prove malicious intent or a sandwich attack.",
            "Victim counterfactual output and attacker net profit have not been reconstructed.",
            "Gas costs, builder payments, financing costs, and other transaction effects are not included.",
          ],
        });
      }
    }
  }

  return candidates;
}
