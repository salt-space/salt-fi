import * as p from "@clack/prompts";
import type { Salt } from "salt-sdk";
import { buildTransferTransaction, TransferType } from "salt-sdk";
import { createPublicClient, formatUnits, http } from "viem";
import { CHAIN_BY_ID, CHAIN_NAME_BY_ID, explorerTxUrl, rpcUrl, SEND_NETWORK_IDS } from "../chains.js";
import { reportError, txHashFromError } from "../errors.js";
import { feeCeremonyNote } from "../fees.js";
import { fetchTokenPricesUsd, tokenPriceKey } from "../lifi.js";
import { pickOrganisation, promptTokenAmount, select } from "../prompts.js";
import { fetchAccountTokens, formatBalanceHint } from "../token-balances.js";
import type { SaltWalletClient } from "../wallet.js";
import { spendableAfterFees } from "./fee-reserve.js";

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const NATIVE_ADDRESS = "0x0000000000000000000000000000000000000000";

// Native currency is always shown; beyond that, only these well-known
// symbols count as "mainstream" — testnet price data is unreliable enough
// that filtering on the API's `price` field risks either hiding everything
// or showing junk, so a small curated allowlist is the more predictable bar.
const MAINSTREAM_SYMBOLS = new Set(["USDC", "USDT", "DAI", "WETH", "WBTC", "MATIC", "POL"]);

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms)),
  ]);
}

// Ongoing spinner text while currently in each stage.
const STAGE_LABEL: Record<string, string> = {
  proposing: "Transaction proposing...",
  signing: "Transaction signing...",
  broadcasting: "Transaction broadcasting...",
  confirming: "Waiting for the transaction to be mined...",
};

// Printed as a permanent line once a stage finishes (i.e. when the *next*
// stage starts) — so, e.g., broadcasting completing is still visible after
// the spinner has moved on to "confirming", making clear it's been handed
// off from Salt to the chain itself. No entry for "confirming": that's
// covered by the final success message once ceremony.wait() resolves. No
// entries for "proposing"/"signing" either — those get dynamic, per-stage
// timed messages instead (see the stateChanged handler).
const STAGE_COMPLETE_LABEL: Record<string, string> = {
  broadcasting: "Transaction broadcast successfully",
};

export async function sendTransactionFlow(salt: Salt, walletClient: SaltWalletClient): Promise<void> {
  const selfAddress = walletClient.account.address;

  const organisationId = await pickOrganisation(salt, "Send from which organisation?");
  if (!organisationId) return;

  let accounts;
  try {
    accounts = await salt.getAccounts(organisationId);
  } catch (err) {
    reportError(err);
    return;
  }

  const eligibleAccounts = accounts.filter(
    (account) =>
      Boolean(account.evmAddress) &&
      account.signers.some((signer) => signer.toLowerCase() === selfAddress.toLowerCase()),
  );
  if (eligibleAccounts.length === 0) {
    p.log.info("No accounts here are both fully set up and ones you're a signer on.");
    return;
  }

  const accountId = await select({
    message: "Send from which account?",
    options: eligibleAccounts.map((account) => ({
      value: account.id,
      label: account.name,
      hint: account.evmAddress ?? "pending setup",
    })),
  });
  if (p.isCancel(accountId)) return;
  const account = eligibleAccounts.find((a) => a.id === accountId)!;

  const s = p.spinner();
  s.start("Fetching balances");
  // Track chains whose RPC read failed so we can warn rather than silently hide
  // an asset the account actually holds there (looks identical to "no balance").
  const failedChains: string[] = [];
  let tokens;
  let prices = new Map<string, number>();
  try {
    tokens = await fetchAccountTokens(account.evmAddress as string, {
      raw: true,
      networks: SEND_NETWORK_IDS,
      onChainError: (chainId) => failedChains.push(chainId),
    });
    prices = await fetchTokenPricesUsd(tokens.map((t) => ({ chainId: t.chainId, address: t.address })));
    s.stop(`Found ${tokens.length} token balance(s)`);
  } catch (err) {
    s.stop("Failed to fetch balances");
    reportError(err);
    return;
  }

  if (failedChains.length > 0) {
    const names = failedChains.map((id) => CHAIN_NAME_BY_ID[id] ?? id).join(", ");
    p.log.warn(
      `Couldn't read ${names} (RPC error or timeout) — assets there won't be listed.\n` +
        `Point that chain at a reliable RPC with SALT_RPC_<chainId>, or raise SALT_BALANCE_TIMEOUT_MS.`,
    );
  }

  const sendable = tokens.filter(
    (token) =>
      token.balance > 0n && (token.address.toLowerCase() === NATIVE_ADDRESS || MAINSTREAM_SYMBOLS.has(token.symbol.toUpperCase())),
  );
  if (sendable.length === 0) {
    p.log.info(
      "No mainstream assets with a balance found across " + Object.values(CHAIN_NAME_BY_ID).join(", ") + ".",
    );
    return;
  }

  const tokenIndex = await select({
    message: "Send which asset?",
    options: sendable.map((token, index) => ({
      value: index,
      label: `${token.symbol} on ${CHAIN_NAME_BY_ID[token.chainId] ?? token.chainId}`,
      hint: formatBalanceHint(token.balance, token.decimals, prices.get(tokenPriceKey(token.chainId, token.address))),
    })),
  });
  if (p.isCancel(tokenIndex)) return;
  const token = sendable[tokenIndex];
  const isNative = token.address.toLowerCase() === NATIVE_ADDRESS;
  const chainName = CHAIN_NAME_BY_ID[token.chainId] ?? token.chainId;

  const chain = CHAIN_BY_ID[token.chainId];
  if (!chain) {
    p.log.error(`Unsupported chain ID: ${token.chainId}`);
    return;
  }
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl(token.chainId)) });

  // For native sends, leave room for gas so the amount prompt doesn't offer
  // (or accept) the full balance only to fail submitting. Doesn't need to be
  // precise — a plain-transfer gas limit (21,000) at the current gas price is
  // a reasonable reserve; ERC20 balances aren't affected since gas is always
  // paid in the chain's native currency, not the token being sent.
  // Bounded with a timeout — a slow/unresponsive public RPC shouldn't be able
  // to hang the whole flow with no visible feedback.
  let maxSendable = token.balance;
  if (isNative) {
    const gasSpinner = p.spinner();
    gasSpinner.start("Estimating gas");
    try {
      const gasPrice = await withTimeout(publicClient.getGasPrice(), 5000);
      const estimatedGasCost = gasPrice * 21_000n;
      maxSendable = token.balance > estimatedGasCost ? token.balance - estimatedGasCost : 0n;
      gasSpinner.stop("Gas estimated");
    } catch {
      gasSpinner.stop("Couldn't estimate gas (RPC too slow) — using full balance");
    }
  }
  // When the account pays its own fee in this token on this chain, the fee settles first, so leave it
  // behind: sending the whole balance would revert.
  const afterFee = await spendableAfterFees(salt, walletClient, { account, chainId: Number(token.chainId), chainName, token, balance: maxSendable, done: "sent" });
  if (afterFee === null) return;
  const feeReserved = afterFee < maxSendable;
  maxSendable = afterFee;

  const OTHER_ADDRESS = "__other" as const;
  const otherAccountsInOrg = accounts.filter((account) => account.id !== accountId && Boolean(account.evmAddress));

  let to: string | undefined;
  let recipientLabel: string | undefined;

  if (otherAccountsInOrg.length > 0) {
    const recipientChoice = await select({
      message: "Recipient",
      options: [
        ...otherAccountsInOrg.map((account) => ({
          value: account.id,
          label: account.name,
          hint: account.evmAddress,
        })),
        { value: OTHER_ADDRESS, label: "Other address (enter manually)" },
      ],
    });
    if (p.isCancel(recipientChoice)) return;
    if (recipientChoice !== OTHER_ADDRESS) {
      const recipientAccount = otherAccountsInOrg.find((account) => account.id === recipientChoice);
      to = recipientAccount?.evmAddress;
      recipientLabel = `${recipientAccount?.name} (${to})`;
    }
  }

  if (to === undefined) {
    const manualTo = await p.text({
      message: "Recipient address",
      placeholder: "0x1234567890123456789012345678901234567890",
      validate: (value) => (!value || !ADDRESS_PATTERN.test(value) ? "Enter a valid 0x-prefixed address" : undefined),
    });
    if (p.isCancel(manualTo)) return;
    to = manualTo;
    recipientLabel = to;
  }

  const value = await promptTokenAmount({
    verb: "send",
    symbol: token.symbol,
    decimals: token.decimals,
    maxRaw: maxSendable,
    note: isNative ? ", after reserving estimated gas" : feeReserved ? ", after leaving the fee" : "",
  });
  if (value === null) return;
  // Formatted amount for the confirm/result messages below (so "max" shows as the
  // resolved number, not the literal word).
  const amountInput = formatUnits(value, token.decimals);

  const confirmed = await p.confirm({
    message: `Send ${amountInput} ${token.symbol} on ${chainName} to ${recipientLabel}?`,
  });
  if (p.isCancel(confirmed) || !confirmed) return;

  const baseTransferParams = {
    accountId,
    to,
    value,
    userAddress: selfAddress,
    walletClient,
    publicClient,
    chainId: Number(token.chainId),
  };
  const transferParams = buildTransferTransaction(
    isNative
      ? { type: TransferType.Native, ...baseTransferParams }
      : { type: TransferType.ERC20, tokenAddress: token.address, ...baseTransferParams },
  );

  const s2 = p.spinner();
  s2.start("Submitting transaction");
  try {
    const ceremony = await salt.submitTx(transferParams);

    let previousStage: string | undefined;
    const stageEnteredAt: Record<string, number> = {};
    // First `presence` event where every expected signer has joined — lets
    // "signed in Xs" be split further into nudge/huddle-join time vs. the
    // MPC signing rounds themselves.
    let huddleReadyAt: number | undefined;

    ceremony.on("stateChanged", (event) => {
      const now = Date.now();
      stageEnteredAt[event.stage] ??= now;

      if (previousStage === "proposing") {
        const seconds = ((now - stageEnteredAt.proposing) / 1000).toFixed(1);
        // A Salt-account fee payer runs its own MPC ceremony inside this stage; say how much of it that was.
        p.log.message(`Transaction proposed in ${seconds}s (tx record + policy check)${feeCeremonyNote()}`);
      } else if (previousStage === "signing") {
        const seconds = ((now - stageEnteredAt.signing) / 1000).toFixed(1);
        const cryptoNote =
          huddleReadyAt !== undefined ? ` (${((now - huddleReadyAt) / 1000).toFixed(1)}s of that was the MPC round)` : "";
        p.log.message(`Transaction signed in ${seconds}s${cryptoNote}`);
      } else if (previousStage) {
        const justCompleted = STAGE_COMPLETE_LABEL[previousStage];
        if (justCompleted) p.log.message(justCompleted);
      }

      previousStage = event.stage;
      s2.message(STAGE_LABEL[event.stage] ?? `Transaction ${event.stage}...`);
    });
    ceremony.on("presence", (event) => {
      if (huddleReadyAt === undefined && event.joined === event.total) {
        huddleReadyAt = Date.now();
      }
      s2.message(`Waiting for signers: ${event.joined}/${event.total} joined`);
    });

    const { transaction } = await ceremony.wait();
    s2.stop("Transaction complete");
    p.log.success(
      `Sent ${amountInput} ${token.symbol} on ${chainName}\n` +
        `  transaction id: ${transaction.id}\n` +
        (transaction.broadcastReceipt ? `  tx hash: ${transaction.broadcastReceipt.transactionHash}` : "  (no broadcast receipt yet)"),
    );
    if (transaction.broadcastReceipt) {
      // Labelled to match the lines above, but printed bare (outside clack's
      // box) so the URL stays a single clickable string — see faucet.ts.
      const explorer = explorerTxUrl(token.chainId, transaction.broadcastReceipt.transactionHash);
      if (explorer) console.log(`  tx link: ${explorer}`);
    }
  } catch (err) {
    // The ceremony BROADCASTS the transaction before it waits for the receipt,
    // so an error here is usually a receipt-lookup problem (slow / flaky /
    // archive-gated RPC), NOT a failed transfer. If we can recover the broadcast
    // hash, the transaction is already on-chain — confirm it if we can, but
    // never report "failed" (that could trigger a dangerous re-send).
    const hash = txHashFromError(err);
    if (hash) {
      s2.message("Broadcast succeeded — confirming on-chain...");
      try {
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
        const ok = receipt.status === "success";
        s2.stop(ok ? "Transaction complete" : "Transaction reverted on-chain");
        (ok ? p.log.success : p.log.error)(
          `${ok ? "Sent" : "Reverted"}: ${amountInput} ${token.symbol} on ${chainName}\n` +
            `  tx hash: ${receipt.transactionHash}\n  status: ${receipt.status}`,
        );
      } catch {
        // Couldn't confirm from here (e.g. the RPC that broke is still broken) —
        // but the transaction WAS broadcast. Report the hash; do NOT say failed.
        s2.stop("Transaction broadcast — couldn't confirm from this RPC");
        p.log.warn(
          `Your ${amountInput} ${token.symbol} transfer was broadcast to ${chainName}, but this RPC couldn't confirm it.\n` +
            `  tx hash: ${hash}\n` +
            `  ⚠ It is very likely already on-chain — verify on the explorer below BEFORE re-sending.`,
        );
      }
      const explorer = explorerTxUrl(token.chainId, hash);
      if (explorer) console.log(`  tx link: ${explorer}`);
      return;
    }
    // No hash to recover — the broadcast itself never happened.
    s2.stop("Transaction failed");
    reportError(err);
  }
}
