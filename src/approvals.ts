import type { AccountMessage, AccountTransaction, Approval, ApprovalErrorReason, EvmSignature } from "salt-sdk";

/**
 * Transactions and messages held for approval (salt-sdk 0.0.46).
 *
 * A policy can carry an `approval`, which makes it a gate rather than a rule: a transaction or
 * message outside its params isn't rejected but held until every approver the policy names
 * approves. The ceremony doesn't throw for that. It resolves with the record in state `approve`
 * and nothing signed: a transaction has no broadcast receipt, and a message's `signature` is
 * `null`. Once it's approved, the proposer signs it before the deadline with
 * `salt.resumeApprovedTx` / `salt.resumeApprovedMessage`, which this app doesn't do yet.
 */

const RESUME_NOTE =
  "Once it's approved, the proposer has to sign it before that deadline (salt-sdk's resumeApprovedTx / resumeApprovedMessage). This app can't do that step yet.";

/** Who has to approve, and by when, in one line. */
export function describeApproval(approval: Approval | null | undefined): string {
  if (!approval || approval.approvers.length === 0) return "It's waiting for its approvers.";
  const by = new Date(approval.expiresAt).toLocaleString();
  return `Waiting on ${approval.approvers.join(", ")} to approve, by ${by}.`;
}

function heldNote(kind: "transaction" | "message", id: string, approval: Approval | null | undefined): string {
  const what = kind === "transaction" ? "It wasn't signed or sent." : "It wasn't signed.";
  return `Held for approval: a policy on this account needs this ${kind} (${id}) approved first. ${what}\n${describeApproval(approval)}\n${RESUME_NOTE}`;
}

/** True when Salt held this transaction for approval instead of signing it. */
export function isHeldForApproval(transaction: AccountTransaction): boolean {
  return transaction.state === "approve";
}

/** What to tell the user about a transaction Salt held for approval. */
export function heldTransactionNote(transaction: AccountTransaction): string {
  return heldNote("transaction", transaction.id, transaction.approval);
}

/**
 * Thrown where a flow needs the signature or transaction to carry on (an integration posting a
 * signed order, a multi-step deposit) but Salt held it for approval. The message says who has to
 * approve; `formatSaltError` passes it through.
 */
export class HeldForApprovalError extends Error {
  constructor(
    readonly kind: "transaction" | "message",
    readonly recordId: string,
    readonly approval: Approval | null,
  ) {
    super(heldNote(kind, recordId, approval));
    this.name = "HeldForApprovalError";
  }
}

/** The signature from a message-signing ceremony, or a `HeldForApprovalError` if Salt held the message. */
export function signatureOrHeld(result: { signature: EvmSignature | null; message: AccountMessage }): EvmSignature {
  if (result.signature) return result.signature;
  throw new HeldForApprovalError("message", result.message.id, result.message.approval);
}

/** What each `ApprovalError` reason means for the user. */
export const APPROVAL_ERROR_HINT: Record<ApprovalErrorReason, string> = {
  pending: "Its approvers haven't all approved yet.",
  approval_denied: "An approver denied it. That's final: propose it again to start over.",
  approval_expired: "It wasn't approved and signed before its deadline. That's final: propose it again to start over.",
  approver_not_found:
    "An approver its policy names can no longer approve, for example because they're no longer an active collaborator. An owner has to change that policy's approvers.",
};
