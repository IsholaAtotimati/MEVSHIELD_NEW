import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import {
  decodePoolManagerSwapLog,
  InvalidPoolManagerSwapLogError,
} from "./swapEvent.js";

const manager = "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543";
const poolId = "0x" + "11".repeat(32);
const blockHash = "0x" + "22".repeat(32);
const transactionHash = "0x" + "33".repeat(32);
const iface = new Interface([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);
const encoded = iface.encodeEventLog(iface.getEvent("Swap")!, [
  poolId,
  "0x0000000000000000000000000000000000000001",
  -123456n,
  789012n,
  79228162514264337593543950336n,
  987654321n,
  -120,
  3000,
]);

const log = {
  address: manager,
  topics: encoded.topics,
  data: encoded.data,
  blockNumber: 100,
  blockHash,
  transactionHash,
  transactionIndex: 4,
  logIndex: 9,
};

test("decodes a mined v4 PoolManager Swap with exact integer amounts and ordering", () => {
  const decoded = decodePoolManagerSwapLog(log, manager, 11155111);
  assert.equal(decoded.kind, "uniswap_v4_pool_manager_swap");
  assert.equal(decoded.poolId, poolId);
  assert.equal(decoded.amount0, "-123456");
  assert.equal(decoded.amount1, "789012");
  assert.equal(decoded.sqrtPriceX96, "79228162514264337593543950336");
  assert.equal(decoded.liquidity, "987654321");
  assert.equal(decoded.tick, -120);
  assert.equal(decoded.feePips, 3000);
  assert.equal(decoded.blockNumber, 100);
  assert.equal(decoded.blockHash, blockHash);
  assert.equal(decoded.transactionHash, transactionHash);
  assert.equal(decoded.transactionIndex, 4);
  assert.equal(decoded.logIndex, 9);
});

test("rejects logs emitted by a different contract", () => {
  assert.throws(
    () => decodePoolManagerSwapLog({ ...log, address: "0x0000000000000000000000000000000000000002" }, manager, 11155111),
    InvalidPoolManagerSwapLogError,
  );
});

test("rejects logs without canonical inclusion metadata", () => {
  assert.throws(
    () => decodePoolManagerSwapLog({ ...log, blockHash: "0x1234" }, manager, 11155111),
    InvalidPoolManagerSwapLogError,
  );
});

test("rejects non-Swap topics", () => {
  assert.throws(
    () => decodePoolManagerSwapLog({ ...log, topics: ["0x" + "00".repeat(32)] }, manager, 11155111),
    InvalidPoolManagerSwapLogError,
  );
});
