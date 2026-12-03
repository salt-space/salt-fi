import type { Policy } from "salt-sdk";
import { describe, expect, it } from "vitest";
import { recipientChoices } from "../src/commands/recipient.js";
import { buildResolveLabel, whitelistOn } from "../src/policies.js";

const A = "0x00000000000000000000000000000000000000aA";
const B = "0x00000000000000000000000000000000000000bB";
const C = "0x00000000000000000000000000000000000000cC";
const D = "0x00000000000000000000000000000000000000dD";
const ARB_SEPOLIA = "421614";

const policy = (type: string, chain: string, recipients: { address: string; nickname?: string }[]): Policy =>
  ({ id: `${type}-${chain}`, type, chain, params: { recipients } }) as unknown as Policy;

describe("whitelistOn", () => {
  it("is undefined when no whitelist applies on the chain, whatever other chains or blocklists say", () => {
    expect(whitelistOn([], ARB_SEPOLIA)).toBeUndefined();
    expect(whitelistOn([policy("allowed_recipients", "84532", [{ address: A }])], ARB_SEPOLIA)).toBeUndefined();
    expect(whitelistOn([policy("denied_recipients", ARB_SEPOLIA, [{ address: A }])], ARB_SEPOLIA)).toBeUndefined();
  });

  it("lists the chain's own whitelist, or an all-chains one, keeping nicknames", () => {
    expect(whitelistOn([policy("allowed_recipients", ARB_SEPOLIA, [{ address: A, nickname: "Treasury" }, { address: B }])], ARB_SEPOLIA)).toEqual([
      { address: A, nickname: "Treasury" },
      { address: B },
    ]);
    expect(whitelistOn([policy("allowed_recipients", "*", [{ address: A }])], "84532")).toEqual([{ address: A }]);
  });

  it("combines the chain's whitelist with the all-chains one: an address on either, the chain's own first", () => {
    const policies = [
      policy("allowed_recipients", "*", [{ address: C }, { address: B.toLowerCase(), nickname: "Ops" }]),
      policy("allowed_recipients", ARB_SEPOLIA, [{ address: A }, { address: B }]),
    ];
    expect(whitelistOn(policies, ARB_SEPOLIA)).toEqual([{ address: A }, { address: B, nickname: "Ops" }, { address: C }]);
  });

  it("leaves out an address on a blocklist that applies there, the chain's or the all-chains one", () => {
    const allowed = policy("allowed_recipients", ARB_SEPOLIA, [{ address: A }, { address: B }, { address: C }]);
    expect(whitelistOn([allowed, policy("denied_recipients", "*", [{ address: A.toLowerCase() }])], ARB_SEPOLIA)).toEqual([{ address: B }, { address: C }]);
    expect(whitelistOn([allowed, policy("denied_recipients", ARB_SEPOLIA, [{ address: B }])], ARB_SEPOLIA)).toEqual([{ address: A }, { address: C }]);
    expect(whitelistOn([allowed, policy("denied_recipients", "84532", [{ address: C }])], ARB_SEPOLIA)).toHaveLength(3);
  });

  it("is an empty list, not undefined, when a whitelist applies but allows nobody", () => {
    expect(whitelistOn([policy("allowed_recipients", ARB_SEPOLIA, [])], ARB_SEPOLIA)).toEqual([]);
    expect(whitelistOn([policy("allowed_recipients", ARB_SEPOLIA, [{ address: A }]), policy("denied_recipients", ARB_SEPOLIA, [{ address: A }])], ARB_SEPOLIA)).toEqual([]);
  });

  it("lists a repeated address once, taking a later nickname if the first entry had none", () => {
    expect(whitelistOn([policy("allowed_recipients", ARB_SEPOLIA, [{ address: A }, { address: A.toLowerCase(), nickname: "Later" }])], ARB_SEPOLIA)).toEqual([
      { address: A, nickname: "Later" },
    ]);
  });

  it("ignores policies of other types", () => {
    expect(whitelistOn([policy("denied_proposers", ARB_SEPOLIA, [{ address: A }])], ARB_SEPOLIA)).toBeUndefined();
  });
});

describe("recipientChoices", () => {
  const accounts = [
    { name: "Savings", evmAddress: B },
    { name: "Payroll", evmAddress: C },
    { name: "Not set up yet" },
  ];
  const resolveLabel = buildResolveLabel(accounts, [{ address: D, name: "Alice" }]);
  const chainName = "Arbitrum Sepolia";

  it("names whitelisted addresses by nickname, then by org account or collaborator, else by address", () => {
    const choices = recipientChoices({
      whitelist: [{ address: A, nickname: "Treasury" }, { address: B }, { address: D }, { address: "0x00000000000000000000000000000000000000eE" }],
      otherAccounts: [],
      resolveLabel,
      chainName,
    });
    expect(choices).toEqual([
      { address: A, label: "Treasury", hint: `${A} · whitelisted on Arbitrum Sepolia`, name: "Treasury" },
      { address: B, label: "Savings", hint: `${B} · whitelisted on Arbitrum Sepolia`, name: "Savings" },
      { address: D, label: "Alice", hint: `${D} · whitelisted on Arbitrum Sepolia`, name: "Alice" },
      { address: "0x00000000000000000000000000000000000000eE", label: "0x00000000000000000000000000000000000000eE", hint: "whitelisted on Arbitrum Sepolia" },
    ]);
  });

  it("follows the whitelist with the org's other set-up accounts not already on it, marked as blocked", () => {
    const choices = recipientChoices({ whitelist: [{ address: B.toLowerCase() }], otherAccounts: accounts, resolveLabel, chainName });
    expect(choices.map((c) => c.label)).toEqual(["Savings", "Payroll"]);
    expect(choices[1]).toEqual({ address: C, label: "Payroll", hint: `${C} · blocked on Arbitrum Sepolia by the account's policies`, name: "Payroll" });
  });

  it("lists the org's other accounts as before when no whitelist applies (or it couldn't be read)", () => {
    expect(recipientChoices({ whitelist: undefined, otherAccounts: accounts, resolveLabel, chainName })).toEqual([
      { address: B, label: "Savings", hint: B, name: "Savings" },
      { address: C, label: "Payroll", hint: C, name: "Payroll" },
    ]);
  });
});
