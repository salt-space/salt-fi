import { formatUnits } from "viem";
import { CHAINLESS_POLICY_TYPES, type ContractParamRestrictionOperator, type Policy, type PolicyType, type Salt } from "salt-sdk";
import { CHAIN_NAME_BY_ID } from "./chains.js";

export const NATIVE_ADDRESS = "0x0000000000000000000000000000000000000000";
export const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

/** Fixed gas limit used only to satisfy runPoliciesCheck's required payload shape (see below). */
const POLICY_CHECK_GAS_LIMIT = "500000";

/**
 * Gas/fee fields for a {@link Salt.runPoliciesCheck} payload.
 *
 * salt-sdk 0.0.42 made `gas` / `maxFeePerGas` / `maxPriorityFeePerGas` (decimal-string wei)
 * REQUIRED on `TransactionObjectParams` — including the read-only policy pre-flight, which
 * evaluates policies but never signs or submits. Our policies are recipient / transaction-limit
 * based and don't evaluate gas, so the check's outcome doesn't depend on these values; we fill
 * the fees from the live network price (`salt.getGasPrice`) and a generous fixed gas limit.
 *
 * Best-effort: if the fee read fails the check still runs (a zero fee is a valid EIP-1559 value,
 * and this is advisory — not the transaction that eventually gets signed).
 */
export async function policyCheckGasFields(
  salt: Salt,
  chainId: number,
): Promise<{ gas: string; maxFeePerGas: string; maxPriorityFeePerGas: string }> {
  try {
    const g = await salt.getGasPrice(chainId);
    return {
      gas: POLICY_CHECK_GAS_LIMIT,
      maxFeePerGas: g.maxFeePerGas.toString(),
      maxPriorityFeePerGas: g.maxPriorityFeePerGas.toString(),
    };
  } catch {
    return { gas: POLICY_CHECK_GAS_LIMIT, maxFeePerGas: "0", maxPriorityFeePerGas: "0" };
  }
}

/** Fallback name lookup for addresses with no nickname stored on the policy itself. */
export type ResolveLabel = (address: string) => string | undefined;

/**
 * Builds a fallback label lookup for policy addresses: an unlabeled whitelist
 * entry is often another account in the org, or a collaborator's own signing
 * address, so show the name rather than a bare hex string.
 */
export function buildResolveLabel(
  accounts: { evmAddress?: string; name: string }[],
  members: { address: string; name?: string | null }[],
): ResolveLabel {
  const byAddress = new Map<string, string>();
  for (const account of accounts) if (account.evmAddress) byAddress.set(account.evmAddress.toLowerCase(), account.name);
  for (const member of members) if (member.name) byAddress.set(member.address.toLowerCase(), member.name);
  return (address) => byAddress.get(address.toLowerCase());
}

export const POLICY_TYPE_LABEL: Record<PolicyType, string> = {
  allowed_recipients: "Allowed recipients (whitelist)",
  denied_recipients: "Denied recipients (blocklist)",
  denied_proposers: "Denied proposers",
  denied_message_proposers: "Denied message proposers",
  transaction_limit_token_denominated: "Per-transaction limit",
  contract_param_restriction: "Contract call restriction",
};

/** Policy types this app can create: all of them. */
export const CREATABLE_POLICY_TYPES: { value: PolicyType; label: string; hint: string }[] = [
  { value: "allowed_recipients", label: POLICY_TYPE_LABEL.allowed_recipients, hint: "only these addresses may receive funds" },
  { value: "denied_recipients", label: POLICY_TYPE_LABEL.denied_recipients, hint: "these addresses may not receive funds" },
  { value: "denied_proposers", label: POLICY_TYPE_LABEL.denied_proposers, hint: "these signers may not initiate transfers (all chains)" },
  {
    value: "denied_message_proposers",
    label: POLICY_TYPE_LABEL.denied_message_proposers,
    hint: "these signers may not request message signatures (all chains)",
  },
  {
    value: "transaction_limit_token_denominated",
    label: POLICY_TYPE_LABEL.transaction_limit_token_denominated,
    hint: "cap the size of a single transfer, per token",
  },
  {
    value: "contract_param_restriction",
    label: POLICY_TYPE_LABEL.contract_param_restriction,
    hint: "restrict arguments of a contract call",
  },
];

/** Types whose params are a `{ recipients: [...] }` array. */
export const RECIPIENT_TYPES: PolicyType[] = [
  "allowed_recipients",
  "denied_recipients",
  "denied_proposers",
  "denied_message_proposers",
];

/** Types that list the account's own signers, matched against the proposer rather than a recipient. */
export const PROPOSER_TYPES: PolicyType[] = ["denied_proposers", "denied_message_proposers"];

/** Types that govern message signatures rather than transactions. */
export const MESSAGE_POLICY_TYPES: PolicyType[] = ["denied_message_proposers"];

/**
 * Whether a policy type applies on every network, with chain `"*"`: the two proposer lists
 * (salt-sdk's `CHAINLESS_POLICY_TYPES`). From salt-sdk 0.0.46 every other type names one chain,
 * and the SDK refuses to create one on `"*"`. Policies of those types made on `"*"` before then
 * can still be read, edited and deleted.
 */
export function isChainless(type: PolicyType): boolean {
  return CHAINLESS_POLICY_TYPES.includes(type);
}

export const POLICY_OPERATORS: { value: ContractParamRestrictionOperator; label: string }[] = [
  { value: "eq", label: "eq — equals" },
  { value: "neq", label: "neq — not equal" },
  { value: "lt", label: "lt — less than (numeric)" },
  { value: "lte", label: "lte — less than or equal (numeric)" },
  { value: "gt", label: "gt — greater than (numeric)" },
  { value: "gte", label: "gte — greater than or equal (numeric)" },
];

/** The chains a new policy of a type that isn't {@link isChainless} can name: one chain each. */
export function policyChainOptions(): { value: string; label: string }[] {
  return Object.entries(CHAIN_NAME_BY_ID).map(([id, name]) => ({ value: id, label: `${name} (${id})` }));
}

export function chainLabel(chain: string): string {
  if (chain === "*") return "all chains";
  return CHAIN_NAME_BY_ID[chain] ? `${CHAIN_NAME_BY_ID[chain]} (${chain})` : chain;
}

/** An address an account's whitelist lets it send to, with the nickname a policy gives it. */
export interface WhitelistEntry {
  address: string;
  nickname?: string;
}

/**
 * Who an account's whitelist lets it send to on `chainId`. Salt checks the chain's own
 * `allowed_recipients` list and the all-chains (`*`) one as one combined list, so an address on
 * either is listed: the chain's own entries first, then the all-chains ones. An address also on a
 * `denied_recipients` list there (the chain's or the all-chains one) is left out, since the
 * blocklist still applies. Each address appears once, matched case-insensitively, with the first
 * nickname any list gives it. Undefined when no whitelist applies on the chain, so any address
 * not denied may receive.
 */
export function whitelistOn(policies: Policy[], chainId: string): WhitelistEntry[] | undefined {
  const applies = (policy: Policy) => policy.chain === chainId || policy.chain === "*";
  const recipients = (policy: Policy) => (policy.params as { recipients?: WhitelistEntry[] }).recipients ?? [];
  const whitelists = policies
    .filter((policy) => policy.type === "allowed_recipients" && applies(policy))
    // The chain's own list first; sort is stable, so policy order holds otherwise.
    .sort((a, b) => Number(a.chain === "*") - Number(b.chain === "*"));
  if (whitelists.length === 0) return undefined;
  const denied = new Set(
    policies
      .filter((policy) => policy.type === "denied_recipients" && applies(policy))
      .flatMap(recipients)
      .map((r) => r.address.toLowerCase()),
  );
  const byAddress = new Map<string, WhitelistEntry>();
  for (const r of whitelists.flatMap(recipients)) {
    const key = r.address.toLowerCase();
    if (denied.has(key)) continue;
    const seen = byAddress.get(key);
    if (!seen) byAddress.set(key, { address: r.address, ...(r.nickname ? { nickname: r.nickname } : {}) });
    else if (!seen.nickname && r.nickname) seen.nickname = r.nickname;
  }
  return [...byAddress.values()];
}

/**
 * A contract_param_restriction template: pre-fills the function/param/operator
 * so the user only supplies the compared value (usually an address). "Custom"
 * (no preset) lets them enter every field by hand.
 */
export interface ContractPreset {
  label: string;
  functionSignature: string;
  paramIndex: number;
  operator: ContractParamRestrictionOperator;
  /** Prompt shown when collecting the compared value. */
  valuePrompt: string;
}

export const CONTRACT_PRESETS: ContractPreset[] = [
  {
    label: "ERC-20 transfer — only to a specific recipient",
    functionSignature: "transfer(address,uint256)",
    paramIndex: 0,
    operator: "eq",
    valuePrompt: "Recipient address the transfer must go to",
  },
  {
    label: "ERC-20 approve — only a specific spender",
    functionSignature: "approve(address,uint256)",
    paramIndex: 0,
    operator: "eq",
    valuePrompt: "Spender address that may be approved",
  },
];

/**
 * Human-readable multi-line description of a policy, for lists and
 * confirmations. `resolveLabel` is an optional fallback name lookup (by
 * address) for recipient entries with no explicit nickname stored on the
 * policy — e.g. a known org collaborator or another account in the org.
 */
export function describePolicy(policy: Policy, resolveLabel?: (address: string) => string | undefined): string {
  const header = `${POLICY_TYPE_LABEL[policy.type] ?? policy.type}  •  ${chainLabel(policy.chain)}`;
  const lines: string[] = [];
  const params = policy.params as Record<string, unknown>;

  if (Array.isArray(params.recipients)) {
    for (const r of params.recipients as { address: string; nickname?: string }[]) {
      const label = r.nickname || resolveLabel?.(r.address);
      lines.push(`  ${label ? `${label} — ` : ""}${r.address}`);
    }
  } else if (Array.isArray(params.limits)) {
    for (const l of params.limits as { address: string; amount: string }[]) {
      const token = l.address.toLowerCase() === NATIVE_ADDRESS ? "native currency" : `token ${l.address}`;
      lines.push(`  ${l.amount} base units on ${token}`);
    }
  } else if (Array.isArray(params.restrictions)) {
    for (const r of params.restrictions as {
      contractAddress: string;
      functionSignature: string;
      paramIndex: number;
      operator: string;
      value: string;
    }[]) {
      lines.push(`  ${r.functionSignature} arg[${r.paramIndex}] ${r.operator} ${r.value} @ ${r.contractAddress}`);
    }
  }

  // salt-sdk 0.0.46: a policy with an approval is a gate. What it covers is held for approval
  // rather than rejected.
  if (policy.approval) {
    const approvers = policy.approval.approvers.map((a) => {
      const label = resolveLabel?.(a);
      return label ? `${label} (${a})` : a;
    });
    lines.push(`  approval: held for ${approvers.join(", ")} to approve, within ${formatWindow(policy.approval.window)}`);
  }

  return lines.length > 0 ? `${header}\n${lines.join("\n")}` : header;
}

/** An approval window in seconds, in the largest whole unit: "1 hour", "90 minutes", "45 seconds". */
export function formatWindow(seconds: number): string {
  const units: [number, string][] = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
  ];
  for (const [size, name] of units) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return `${n} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** Format a base-unit amount for display alongside the raw value. */
export function formatLimitAmount(amount: string, decimals: number): string {
  try {
    return `${formatUnits(BigInt(amount), decimals)} (raw ${amount})`;
  } catch {
    return `raw ${amount}`;
  }
}
