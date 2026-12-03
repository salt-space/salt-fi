import * as p from "@clack/prompts";
import type { Policy, Salt } from "salt-sdk";
import { type Address, type PublicClient } from "viem";
import { HeldForApprovalError, isHeldForApproval } from "../approvals.js";
import { formatSaltError, txHashFromError } from "../errors.js";
import { chainLabel, policyCheckGasFields, POLICY_TYPE_LABEL } from "../policies.js";
import type { SaltWalletClient } from "../wallet.js";

/**
 * Shared transaction pre-flight + submission helpers, used by any flow that
 * submits an account transaction via a Salt MPC ceremony (Swap, Bridge, …).
 * Extracted from the swap flow so cross-chain and same-chain flows share one
 * battle-tested policy check + ceremony tracker.
 */

const STAGE_LABEL: Record<string, string> = {
  proposing: "proposing...",
  signing: "signing...",
  broadcasting: "broadcasting...",
  confirming: "waiting to be mined...",
};

export interface SubmitParams {
  accountId: string;
  to: string;
  value: bigint;
  data: string;
  chainId: number;
  userAddress: Address;
  walletClient: SaltWalletClient;
  publicClient: PublicClient;
}

/**
 * Run a `submitTx` ceremony to completion with spinner progress, returning the
 * broadcast tx hash. Recovers from a local receipt-wait timeout by re-checking
 * the chain directly (the ceremony itself already broadcast). Re-throws on
 * genuine failure, and throws `HeldForApprovalError` if a policy held the
 * transaction for approval: the multi-step flows that call this (approve, then
 * swap) can't carry on without it.
 */
export async function submitAndTrack(salt: Salt, params: SubmitParams, label: string): Promise<string | undefined> {
  const s = p.spinner();
  s.start(`${label}...`);
  try {
    const ceremony = await salt.submitTx(params);
    ceremony.on("stateChanged", (event) => {
      s.message(`${label} — ${STAGE_LABEL[event.stage] ?? `${event.stage}...`}`);
    });
    ceremony.on("presence", (event) => {
      s.message(`${label} — waiting for signers: ${event.joined}/${event.total} joined`);
    });
    const { transaction } = await ceremony.wait();
    if (isHeldForApproval(transaction)) throw new HeldForApprovalError("transaction", transaction.id, transaction.approval);
    s.stop(`${label} — complete`);
    return transaction.broadcastReceipt?.transactionHash;
  } catch (err) {
    if (err instanceof HeldForApprovalError) {
      s.stop(`${label} — held for approval`);
      throw err;
    }
    // The ceremony broadcasts before it confirms, so an error here is usually a
    // receipt-lookup problem (slow / flaky / archive-gated RPC), not a failed tx.
    // If we can recover the broadcast hash the tx is already on-chain — return it
    // (never surface "failed") so the caller reports the hash instead of implying
    // nothing happened, which could trigger a dangerous re-submit.
    const hash = txHashFromError(err);
    if (hash) {
      s.message(`${label} — broadcast, confirming on-chain...`);
      try {
        const receipt = await params.publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
        s.stop(`${label} — complete`);
        return receipt.transactionHash;
      } catch {
        s.stop(`${label} — broadcast; confirm on the explorer`);
        return hash;
      }
    }
    s.stop(`${label} — failed`);
    throw err;
  }
}

/** A transaction a flow will submit, with the label to whitelist if a policy blocks its `to`. */
export interface PreflightTx {
  label: string;
  to: Address;
  data: `0x${string}`;
  whitelistNickname: string;
}

/**
 * Outcome of the policy pre-check:
 * - `clear`   — no breach (or an owner fixed the whitelist); ask the normal confirm.
 * - `proceed` — breach, or a gate that will hold it for approval, but the user
 *               opted to submit anyway (already an explicit go-ahead, so skip the
 *               redundant confirm).
 * - `abort`   — cancelled; don't submit.
 */
export type PolicyDecision = "clear" | "proceed" | "abort";

function dedupeById(policies: Policy[]): Policy[] {
  const seen = new Set<string>();
  const out: Policy[] = [];
  for (const pol of policies) {
    if (!seen.has(pol.id)) {
      seen.add(pol.id);
      out.push(pol);
    }
  }
  return out;
}

/** Offer to submit despite a policy breach — it will very likely be rejected. */
async function promptProceedAnyway(operation: string): Promise<PolicyDecision> {
  const anyway = await p.confirm({
    message: `Try the ${operation} anyway? It will very likely be rejected — a Robo Guardian refuses to sign on a policy breach.`,
    initialValue: false,
  });
  return !p.isCancel(anyway) && anyway === true ? "proceed" : "abort";
}

/**
 * Run Salt's policy check against each transaction a flow will submit and
 * surface the results. Salt evaluates each call's `to` against the account's
 * policies, so the common blocker is an allowed-recipients whitelist that
 * doesn't include the contract being called (e.g. the swap router or the bridge
 * contract, and/or a sell token being approved). An owner can add the missing
 * addresses inline; anyone else can proceed and see it fail.
 *
 * `operation` is the user-facing noun for the action ("swap", "bridge") woven
 * into the prompts. See {@link PolicyDecision} for the outcomes.
 */
export async function resolvePolicies(
  salt: Salt,
  accountId: string,
  selfAddress: string,
  chainId: string,
  isOwner: boolean,
  txs: PreflightTx[],
  operation: string,
): Promise<PolicyDecision> {
  const runChecks = async () => {
    const nonce = await salt.getAccountNonce(accountId, Number(chainId));
    const gasFields = await policyCheckGasFields(salt, Number(chainId));
    const out: { tx: PreflightTx; check: Awaited<ReturnType<Salt["runPoliciesCheck"]>> }[] = [];
    for (const tx of txs) {
      const check = await salt.runPoliciesCheck(accountId, {
        nonce,
        amount: "0",
        from: selfAddress,
        to: tx.to,
        network: chainId,
        data: tx.data,
        ...gasFields,
      });
      out.push({ tx, check });
    }
    return out;
  };

  let results;
  try {
    results = await runChecks();
  } catch (err) {
    p.log.warn(`Couldn't check account policies (${(err as Error).message}). Proceeding without a policy check.`);
    return "clear";
  }

  // Surface every policy that applies to this operation, with a pass/fail mark. From salt-sdk
  // 0.0.46 a policy with an approval is a gate: one this triggers holds it for approval (⏸)
  // rather than rejecting it. `?? []` in case the API predates approvals.
  const rejectedIds = new Set(results.flatMap((r) => r.check.rejectedPolicies.map((pol) => pol.id)));
  const awaitingIds = new Set(results.flatMap((r) => (r.check.awaitingApprovalPolicies ?? []).map((pol) => pol.id)));
  const mark = (pol: Policy) => (rejectedIds.has(pol.id) ? "✗" : awaitingIds.has(pol.id) ? "⏸" : "✓");
  const applicable = dedupeById(results.flatMap((r) => r.check.networkPolicies));
  if (applicable.length > 0) {
    p.note(
      applicable.map((pol) => `${mark(pol)} ${POLICY_TYPE_LABEL[pol.type] ?? pol.type} · ${chainLabel(pol.chain)}`).join("\n"),
      `Account policies that apply to this ${operation}`,
    );
  }

  const rejected = dedupeById(results.flatMap((r) => r.check.rejectedPolicies));
  if (rejected.length === 0) {
    if (awaitingIds.size === 0) return "clear";
    p.log.warn(
      `A policy on this account (⏸) needs this ${operation} approved first, so Salt will hold it for approval instead of sending it. ` +
        "This app can't sign it once it's approved.",
    );
    const go = await p.confirm({ message: `Propose the ${operation} anyway?`, initialValue: false });
    return !p.isCancel(go) && go === true ? "proceed" : "abort";
  }

  // Blockers other than the whitelist can't be auto-resolved here.
  const nonWhitelist = rejected.filter((pol) => pol.type !== "allowed_recipients");
  if (nonWhitelist.length > 0) {
    p.log.error(
      `This ${operation} is blocked by policies that can't be resolved here:\n` +
        nonWhitelist.map((pol) => `  • ${POLICY_TYPE_LABEL[pol.type] ?? pol.type}`).join("\n") +
        '\nAn owner can adjust these via "Manage policies".',
    );
    return promptProceedAnyway(operation);
  }

  // Only allowed-recipients blocks remain. A rejected tx's `to` is the address
  // that whitelist is missing — collect them per blocking policy. Salt checks this
  // chain's whitelist and the "*" one as a single combined list, so a breach names
  // both but adding the address to either is enough: prefer this chain's own,
  // which doesn't widen what's allowed on every other chain.
  const fixes = new Map<string, { policy: Policy; additions: { address: string; nickname: string }[] }>();
  for (const { tx, check } of results) {
    const whitelists = check.rejectedPolicies.filter((pol) => pol.type === "allowed_recipients");
    const pol = whitelists.find((w) => w.chain === chainId) ?? whitelists[0];
    if (!pol) continue;
    const entry = fixes.get(pol.id) ?? { policy: pol, additions: [] };
    if (!entry.additions.some((a) => a.address.toLowerCase() === tx.to.toLowerCase())) {
      entry.additions.push({ address: tx.to, nickname: tx.whitelistNickname });
    }
    fixes.set(pol.id, entry);
  }

  const neededList = [
    ...new Set([...fixes.values()].flatMap((f) => f.additions.map((a) => `${a.nickname} (${a.address})`))),
  ];
  p.log.warn(
    `This account has an allowed-recipients whitelist, and this ${operation} needs these addresses on it:\n` +
      neededList.map((x) => `  • ${x}`).join("\n"),
  );

  if (!isOwner) {
    p.log.info(
      "You're not an owner of this organisation, so you can't change the whitelist. Ask an owner to add the " +
        `addresses above ("Manage policies" → the allowed-recipients policy), then run the ${operation} again.`,
    );
    return promptProceedAnyway(operation);
  }

  const addNow = await p.confirm({ message: "You're an owner — add these to the whitelist now?" });
  if (p.isCancel(addNow)) return "abort";
  if (!addNow) return promptProceedAnyway(operation);

  const s = p.spinner();
  s.start("Updating whitelist");
  try {
    for (const { policy, additions } of fixes.values()) {
      const existing = (policy.params as { recipients?: { address: string; nickname?: string }[] }).recipients ?? [];
      const merged = [...existing];
      for (const add of additions) {
        if (!merged.some((r) => r.address.toLowerCase() === add.address.toLowerCase())) merged.push(add);
      }
      await salt.updateAccountPolicy(policy.id, { recipients: merged });
    }
    s.stop("Whitelist updated");
  } catch (err) {
    s.stop("Failed to update whitelist");
    p.log.error(formatSaltError(err));
    return promptProceedAnyway(operation);
  }

  // Re-check to confirm the operation is now allowed (e.g. in case another policy also applies).
  try {
    const recheck = await runChecks();
    const stillRejected = dedupeById(recheck.flatMap((r) => r.check.rejectedPolicies));
    if (stillRejected.length > 0) {
      p.log.error(
        "Still blocked after the whitelist update:\n" +
          stillRejected.map((pol) => `  • ${POLICY_TYPE_LABEL[pol.type] ?? pol.type}`).join("\n"),
      );
      return promptProceedAnyway(operation);
    }
  } catch {
    // Whitelist was updated; if the re-check errors, let the submit be the source of truth.
  }
  p.log.success(`Whitelist updated — the ${operation} is now allowed.`);
  return "clear";
}
