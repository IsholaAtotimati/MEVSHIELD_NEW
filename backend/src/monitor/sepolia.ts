import {
  AbiCoder,
  Interface,
  JsonRpcProvider,
  getAddress,
  isAddress,
  keccak256,
} from "ethers";

import { logEvent } from "../observability/logger.js";
import {
  clearPolicyRequest,
  requestIdForPolicy,
} from "../observability/requestCorrelation.js";
import {
  resolveHookAddress,
  resolveRegistryAddress,
  resolveRouterAddress,
  resolveSepoliaRpcUrl,
} from "../config/env.js";
import {
  LOCAL_CHAIN_ID,
  SEPOLIA_CHAIN_ID,
  isLocalChainEnabled,
} from "../config/runtimeConfig.js";

const POLL_INTERVAL_MS = 12_000;
const MAX_RETRY_INTERVAL_MS = 60_000;

export function monitorRetryDelayMs(failureCount: number): number {
  const safeFailureCount = Math.max(1, Math.floor(failureCount));
  return Math.min(
    POLL_INTERVAL_MS * 2 ** Math.min(safeFailureCount - 1, 10),
    MAX_RETRY_INTERVAL_MS,
  );
}

/**
 * The monitor follows whichever chain the backend is pinned to. On the local
 * Docker stack that is anvil at 31337, so the scanner accepts it only when the
 * explicit local-chain gate is open. Otherwise Sepolia remains the only chain.
 */
function monitoredChainId(env: NodeJS.ProcessEnv): number {
  return isLocalChainEnabled(env) ? LOCAL_CHAIN_ID : SEPOLIA_CHAIN_ID;
}

const registryInterface = new Interface([
  "event PolicyRegistered(bytes32 indexed policyId, bytes32 indexed poolId, address indexed trader, uint256 nonce, uint256 expiry, uint256 maxLoss, uint256 maxFee, uint256 minAmountOut)",
]);

const hookInterface = new Interface([
  "event SwapPolicyEnforced(bytes32 indexed poolId, address indexed trader, uint256 nonce, uint256 maxLoss, uint256 maxFee)",
]);

const policyRegisteredTopic = registryInterface.getEvent(
  "PolicyRegistered",
)!.topicHash;
const swapPolicyEnforcedTopic = hookInterface.getEvent(
  "SwapPolicyEnforced",
)!.topicHash;

export type SepoliaMonitorStatus =
  | "starting"
  | "connected"
  | "error"
  | "disabled";

export type SepoliaMonitorSnapshot = {
  status: SepoliaMonitorStatus;
  lastCheckedBlock?: number;
};

type MonitorState = {
  status: SepoliaMonitorStatus;
  lastCheckedBlock?: number;
  timer?: NodeJS.Timeout;
  stop: () => void;
};

let monitorState: MonitorState | undefined;

export function startSepoliaMonitor(): () => SepoliaMonitorSnapshot {
  if (monitorState) {
    return () => ({
      status: monitorState?.status ?? "disabled",
      ...(monitorState?.lastCheckedBlock !== undefined
        ? { lastCheckedBlock: monitorState.lastCheckedBlock }
        : {}),
    });
  }

  const rpcUrl = resolveSepoliaRpcUrl(process.env);
  const registryAddress = resolveRegistryAddress(process.env);
  const hookAddress = resolveHookAddress(process.env);
  // Optional here, unlike loadBackendConfig: the monitor still scans when the
  // router is unset, and only uses it as a receipt label fallback.
  const routerAddress = resolveRouterAddress(process.env);

  const missing = [
    ["SEPOLIA_RPC_URL or RPC_URL", rpcUrl],
    ["POLICY_REGISTRY_ADDRESS or POLICY_REGISTRY", registryAddress],
    ["HOOK_ADDRESS or MEVSHIELD_HOOK_ADDRESS", hookAddress],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    logEvent("warn", "sepolia_monitor_disabled", { missing });
    monitorState = {
      status: "disabled",
      stop: () => undefined,
    };
    return () => ({ status: monitorState?.status ?? "disabled" });
  }

  if (!isAddress(registryAddress) || !isAddress(hookAddress)) {
    throw new Error("Sepolia monitor contract addresses are invalid");
  }
  if (routerAddress && !isAddress(routerAddress)) {
    throw new Error("Sepolia monitor router address is invalid");
  }

  const registry = getAddress(registryAddress);
  const hook = getAddress(hookAddress);
  const router = routerAddress ? getAddress(routerAddress) : undefined;

  const expectedChainId = monitoredChainId(process.env);

  const provider = new JsonRpcProvider(rpcUrl, expectedChainId, {
    staticNetwork: true,
  });

  let status: SepoliaMonitorStatus = "starting";
  let lastScannedBlock: number | undefined;
  let hasConnected = false;
  let pollRunning = false;
  let stopped = false;
  let consecutiveFailures = 0;

  const stop = () => {
    stopped = true;
    if (monitorState?.timer) {
      clearTimeout(monitorState.timer);
    }
    void provider.destroy();
  };

  monitorState = { status, stop };

  const updateStatus = (next: SepoliaMonitorStatus) => {
    status = next;
    if (monitorState) {
      monitorState.status = next;
    }
  };

  const recordLastCheckedBlock = (blockNumber: number) => {
    lastScannedBlock = blockNumber;
    if (monitorState) {
      monitorState.lastCheckedBlock = blockNumber;
    }
  };

  const processLog = async (
    log: Awaited<ReturnType<JsonRpcProvider["getLogs"]>>[number],
  ) => {
    const isPolicyRegistration =
      log.address.toLowerCase() === registry.toLowerCase() &&
      log.topics[0]?.toLowerCase() === policyRegisteredTopic.toLowerCase();
    const eventInterface = isPolicyRegistration
      ? registryInterface
      : hookInterface;
    const parsed = eventInterface.parseLog(log);

    if (!parsed) {
      logEvent("warn", "sepolia_event_decode_failed", {
        contract: log.address,
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.index,
      });
      return;
    }

    const args = parsed.args;
    const policyId = isPolicyRegistration
      ? String(args.policyId)
      : keccak256(
          AbiCoder.defaultAbiCoder().encode(
            ["bytes32", "address", "uint256"],
            [args.poolId, args.trader, args.nonce],
          ),
        );
    const requestId = requestIdForPolicy(policyId);
    const eventFields = {
      ...(requestId ? { requestId } : {}),
      eventName: parsed.name,
      contract: getAddress(log.address),
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
      logIndex: log.index,
      policyId,
      poolId: String(args.poolId),
      trader: String(args.trader),
      nonce: String(args.nonce),
      ...(isPolicyRegistration
        ? {
            expiry: String(args.expiry),
            maxLoss: String(args.maxLoss),
            maxFee: String(args.maxFee),
            minAmountOut: String(args.minAmountOut),
          }
        : {
            maxLoss: String(args.maxLoss),
            maxFee: String(args.maxFee),
          }),
    };

    logEvent("info", "sepolia_contract_event", eventFields);

    if (!requestId) {
      return;
    }

    try {
      const receipt = await provider.getTransactionReceipt(
        log.transactionHash,
      );
      if (!receipt) {
        throw new Error("Transaction receipt is not available yet");
      }
      const gasUsed = receipt.gasUsed.toString();
      const statusCode = receipt.status;

      if (isPolicyRegistration) {
        logEvent("info", "policy_registration_confirmed", {
          requestId,
          txHash: log.transactionHash,
          blockNumber: log.blockNumber,
          gasUsed,
          status: statusCode,
          contract: registry,
          nonce: String(args.nonce),
        });
      } else {
        logEvent("info", "swap_confirmed", {
          requestId,
          txHash: log.transactionHash,
          blockNumber: log.blockNumber,
          gasUsed,
          status: statusCode,
          router: receipt.to
            ? getAddress(receipt.to)
            : router,
          hook: hook,
          nonce: String(args.nonce),
        });
        clearPolicyRequest(policyId);
      }
    } catch (error) {
      logEvent("error", "sepolia_receipt_lookup_failed", {
        ...(requestId ? { requestId } : {}),
        txHash: log.transactionHash,
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage:
          error instanceof Error ? error.message : String(error),
      });
    }
  };

  const poll = async () => {
    if (pollRunning || stopped) {
      return;
    }

    pollRunning = true;
    try {
      const actualChainId = BigInt(await provider.send("eth_chainId", []));
      if (actualChainId !== BigInt(expectedChainId)) {
        updateStatus("error");
        logEvent("error", "sepolia_monitor_wrong_chain", {
          expectedChainId,
          actualChainId: actualChainId.toString(),
        });
        stop();
        return;
      }

      const latestBlock = await provider.getBlockNumber();

      if (!hasConnected) {
        hasConnected = true;
        logEvent("info", "sepolia_monitor_connected", {
          chainId: expectedChainId,
          latestBlock,
          registry,
          hook,
        });
      } else if (status === "error") {
        logEvent("info", "sepolia_monitor_reconnected", {
          chainId: expectedChainId,
          latestBlock,
        });
      }
      consecutiveFailures = 0;
      updateStatus("connected");

      if (latestBlock !== lastScannedBlock) {
        logEvent("info", "sepolia_new_block", {
          blockNumber: latestBlock,
        });
      }

      const fromBlock =
        lastScannedBlock === undefined
          ? latestBlock
          : lastScannedBlock + 1;

      if (fromBlock <= latestBlock) {
        const logs = await provider.getLogs({
          address: [registry, hook],
          topics: [[policyRegisteredTopic, swapPolicyEnforcedTopic]],
          fromBlock,
          toBlock: latestBlock,
        });
        for (const log of logs) {
          await processLog(log);
        }
        recordLastCheckedBlock(latestBlock);
      }
    } catch (error) {
      const wasConnected = status === "connected";
      consecutiveFailures += 1;
      updateStatus("error");
      logEvent("error", "sepolia_monitor_error", {
        ...(wasConnected ? { recoveredConnectionLost: true } : {}),
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage:
          error instanceof Error ? error.message : String(error),
      });
    } finally {
      pollRunning = false;
      if (!stopped) {
        const delay = consecutiveFailures === 0
          ? POLL_INTERVAL_MS
          : monitorRetryDelayMs(consecutiveFailures);
        const nextTimer = setTimeout(() => void poll(), delay);
        nextTimer.unref();
        if (monitorState) {
          monitorState.timer = nextTimer;
        }
      }
    }
  };

  void poll();

  return () => ({
    status,
    ...(lastScannedBlock !== undefined
      ? { lastCheckedBlock: lastScannedBlock }
      : {}),
  });
}
