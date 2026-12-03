import * as p from "@clack/prompts";
import type { Salt } from "salt-sdk";
import { formatUnits } from "viem";
import { feeFromSender } from "../fees.js";
import type { SaltWalletClient } from "../wallet.js";

/**
 * How much of `balance` a flow can spend once the sending account's own fees are left behind.
 *
 * When the Salt account sending a transaction pays its fee (Fees (x402) → The sending Salt account,
 * or an existing Salt account that is this one) in the token being spent, on the same chain, each fee
 * settles before its transaction. Spending the whole balance would then revert for want of funds, so
 * this takes `txs` fees off the top (a swap or bridge may need an approval first, which pays its own)
 * and says so. Returns null, after a warning, when the fees leave nothing to spend. Any other payer,
 * token or chain leaves the balance as it is, and so does a fee quote that can't be read.
 */
export async function spendableAfterFees(
  salt: Salt,
  walletClient: SaltWalletClient,
  opts: {
    account: { id: string; name: string };
    chainId: number;
    chainName: string;
    token: { address: string; symbol: string; decimals: number };
    balance: bigint;
    /** How many transactions the flow may submit, each paying a fee. */
    txs?: number;
    /** e.g. "sent", "swapped". */
    done: string;
  },
): Promise<bigint | null> {
  const { account, chainId, chainName, token, balance, txs = 1, done } = opts;
  let fee = 0n;
  try {
    fee = await feeFromSender(salt, walletClient, { accountId: account.id, chainId, token: token.address });
  } catch {
    // An unreadable fee quote leaves the amount alone; the payment itself reports any problem.
  }
  if (fee === 0n) return balance;
  const reserve = fee * BigInt(txs);
  const amount = (raw: bigint) => `${formatUnits(raw, token.decimals)} ${token.symbol}`;
  const spendable = balance > reserve ? balance - reserve : 0n;
  const why =
    `"${account.name}" pays the ${amount(fee)} fee for each transaction from this ${token.symbol} on ${chainName}, before the transaction runs` +
    (txs > 1 ? `, and this can take ${txs} transactions (an approval first)` : "");
  if (spendable === 0n) {
    p.log.warn(`${why}, which leaves nothing to spend. Nothing was signed or paid.`);
    return null;
  }
  p.log.info(`${why}, so up to ${amount(spendable)} can be ${done}.`);
  return spendable;
}
