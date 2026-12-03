import { describe, expect, it } from "vitest";
import { CREATABLE_POLICY_TYPES, isChainless, policyChainOptions } from "../src/policies.js";

describe("chains for new policies (salt-sdk 0.0.46)", () => {
  it("treats only the proposer lists as chainless", () => {
    const chainless = CREATABLE_POLICY_TYPES.map((t) => t.value).filter(isChainless);
    expect(chainless.sort()).toEqual(["denied_message_proposers", "denied_proposers"]);
  });

  it("offers only real chain IDs, never all chains", () => {
    const options = policyChainOptions();
    expect(options.length).toBeGreaterThan(0);
    expect(options.map((o) => o.value)).not.toContain("*");
    for (const { value } of options) expect(value).toMatch(/^\d+$/);
  });
});
