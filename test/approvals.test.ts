import { ApprovalError, type AccountMessage, type AccountTransaction, type Approval, type EvmSignature, type Policy } from "salt-sdk";
import { describe, expect, it } from "vitest";
import { HeldForApprovalError, heldTransactionNote, isHeldForApproval, signatureOrHeld } from "../src/approvals.js";
import { formatSaltError } from "../src/errors.js";
import { describePolicy, formatWindow } from "../src/policies.js";

const CFO = "0x1234567890123456789012345678901234567890";
const approval: Approval = { approvers: [CFO], expiresAt: "2026-12-03T14:00:00.000Z", responses: [] };

describe("signatureOrHeld", () => {
  it("returns the signature when the message was signed", () => {
    const signature = { r: "0x01", s: "0x02", v: 27n } as unknown as EvmSignature;
    expect(signatureOrHeld({ signature, message: { id: "m1" } as AccountMessage })).toBe(signature);
  });

  it("throws HeldForApprovalError, naming the approvers, when Salt held the message", () => {
    const message = { id: "m1", state: "approve", approval } as unknown as AccountMessage;
    expect(() => signatureOrHeld({ signature: null, message })).toThrow(HeldForApprovalError);
    try {
      signatureOrHeld({ signature: null, message });
    } catch (err) {
      expect(formatSaltError(err)).toMatch(/^Held for approval: .*message \(m1\).*It wasn't signed\./);
      expect(formatSaltError(err)).toContain(`Waiting on ${CFO} to approve`);
    }
  });
});

describe("held transactions", () => {
  it("are told apart by their state", () => {
    expect(isHeldForApproval({ state: "approve" } as AccountTransaction)).toBe(true);
    expect(isHeldForApproval({ state: "success" } as AccountTransaction)).toBe(false);
  });

  it("say nothing was signed or sent, and who has to approve", () => {
    const note = heldTransactionNote({ id: "t1", state: "approve", approval } as unknown as AccountTransaction);
    expect(note).toMatch(/transaction \(t1\).*It wasn't signed or sent\./);
    expect(note).toContain(CFO);
  });

  it("still read sensibly without approval details", () => {
    expect(heldTransactionNote({ id: "t1", state: "approve", approval: null } as unknown as AccountTransaction)).toContain(
      "It's waiting for its approvers.",
    );
  });
});

describe("formatSaltError · ApprovalError", () => {
  it("explains a denial is final", () => {
    expect(formatSaltError(new ApprovalError("approval_denied", "Transaction t1 was denied"))).toBe(
      "Transaction t1 was denied\nAn approver denied it. That's final: propose it again to start over.",
    );
  });

  it("says an owner has to fix a policy naming an approver who can't approve", () => {
    expect(formatSaltError(new ApprovalError("approver_not_found", "Approver missing"))).toMatch(/An owner has to change that policy's approvers\./);
  });
});

describe("describePolicy · approval", () => {
  const limit = {
    id: "p1",
    type: "transaction_limit_token_denominated",
    chain: "421614",
    params: { limits: [{ address: "0x0000000000000000000000000000000000000000", amount: "5" }] },
  } as unknown as Policy;

  it("shows a gate's approvers, by name where known, and window", () => {
    const gated = { ...limit, approval: { window: 3600, approvers: [CFO] } } as Policy;
    expect(describePolicy(gated, (a) => (a === CFO ? "CFO" : undefined))).toContain(`approval: held for CFO (${CFO}) to approve, within 1 hour`);
  });

  it("adds nothing for a rule", () => {
    expect(describePolicy(limit)).not.toContain("approval");
    expect(describePolicy({ ...limit, approval: null } as Policy)).not.toContain("approval");
  });
});

describe("formatWindow", () => {
  it.each([
    [1, "1 second"],
    [45, "45 seconds"],
    [60, "1 minute"],
    [5400, "90 minutes"],
    [7200, "2 hours"],
    [86_400, "1 day"],
    [90_000, "25 hours"],
  ])("formats %i seconds as %j", (seconds, text) => {
    expect(formatWindow(seconds)).toBe(text);
  });
});
