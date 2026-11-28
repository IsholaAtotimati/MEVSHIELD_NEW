import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const policySource = readFileSync(new URL("./usePolicy.ts", import.meta.url), "utf8");
const executionSource = readFileSync(
  new URL("./useExecution.ts", import.meta.url),
  "utf8",
);

function position(source, fragment) {
  const index = source.indexOf(fragment);
  assert.notEqual(index, -1, `Expected source fragment: ${fragment}`);
  return index;
}

test("policy registration does not require or submit ERC-20 approval", () => {
  assert.equal(policySource.includes('functionName: "allowance"'), false);
  assert.equal(policySource.includes('functionName: "approve"'), false);

  const balanceRead = position(policySource, 'functionName: "balanceOf"');
  const authentication = position(
    policySource,
    "await authenticateWallet(walletClient, connectedAccount)",
  );
  const policyRequest = position(policySource, 'fetch(`${BACKEND_URL}/policy`');
  const registration = position(policySource, 'functionName: "registerPolicy"');
  const quoteWindowChecks = [
    ...policySource.matchAll(/hasSufficientQuoteWindow\(/g),
  ].map((match) => match.index);

  assert.ok(balanceRead < authentication);
  assert.ok(authentication < policyRequest);
  assert.ok(policyRequest < registration);
  assert.ok(quoteWindowChecks.length >= 3);
  assert.ok(policySource.includes("quoteId: signingQuote.quoteId"));
  assert.match(policySource, /signingQuote = refreshedQuote/);
});

test("token approval is a separate execution-preparation action and never auto-executes", () => {
  const approvalStart = position(executionSource, "const approveInputToken = useCallback");
  const executionStart = position(executionSource, "const executeProtectedSwap = useCallback");
  const approvalSource = executionSource.slice(approvalStart, executionStart);
  assert.match(approvalSource, /functionName: "approve"/);
  assert.match(approvalSource, /waitForTransactionReceipt/);
  assert.match(approvalSource, /approvalReceipt.status !== "success"/);
  assert.match(approvalSource, /confirmedAllowance/);
  assert.ok(approvalSource.includes("refreshAllowance()"));
  assert.doesNotMatch(approvalSource, /functionName: "executeSwap"/);

  const swapSource = executionSource.slice(executionStart);
  assert.doesNotMatch(swapSource, /functionName: "approve"/);
  assert.match(swapSource, /Input-token approval is required before executing the protected swap/);
  assert.match(swapSource, /estimateContractGas/);
});

test("failed approval and registration stop before later lifecycle steps", () => {
  const approvalFailure = position(
    executionSource,
    'throw new Error("Input-token approval transaction failed.")',
  );
  const approvalConfirmation = position(
    executionSource,
    "const confirmedAllowance = await publicClient.readContract",
  );
  const registrationFailure = position(
    policySource,
    'throw new Error("Policy registration transaction failed.")',
  );
  const policyState = position(policySource, "setPolicy({");

  assert.ok(approvalFailure < approvalConfirmation);
  assert.ok(registrationFailure < policyState);
});

test("frontend lifecycle contains no Deployment A address or fallback", () => {
  assert.doesNotMatch(policySource, /Deployment A|DEPLOYMENT_A|fallback/i);
  assert.doesNotMatch(executionSource, /Deployment A|DEPLOYMENT_A|fallback/i);
});
