import * as p from "@clack/prompts";
import type { Salt } from "salt-sdk";
import { formatSaltError } from "../errors.js";
import { ADDRESS_PATTERN, buildResolveLabel, type ResolveLabel, type WhitelistEntry, whitelistOn } from "../policies.js";
import { select } from "../prompts.js";

/** One recipient the Send picker offers. */
export interface RecipientChoice {
  address: string;
  label: string;
  hint?: string;
  /** What to call the recipient in the confirmation, when it has a name. */
  name?: string;
}

/**
 * The Send recipient picker's choices, before "Other address". The account's whitelist on the
 * chain comes first, each address named by the nickname its policy gives it or else by an org
 * account or collaborator with that address. Then the organisation's other accounts that aren't
 * already listed. While a whitelist applies, those accounts are marked as blocked: they stay
 * selectable, and Salt refuses a send to them when it checks the transaction's policies.
 */
export function recipientChoices(opts: {
  whitelist: WhitelistEntry[] | undefined;
  otherAccounts: { name: string; evmAddress?: string }[];
  resolveLabel: ResolveLabel;
  chainName: string;
}): RecipientChoice[] {
  const { whitelist, otherAccounts, resolveLabel, chainName } = opts;
  const listed = new Set(whitelist?.map((w) => w.address.toLowerCase()));
  const whitelisted = (whitelist ?? []).map((w): RecipientChoice => {
    const name = w.nickname || resolveLabel(w.address);
    const note = `whitelisted on ${chainName}`;
    return name ? { address: w.address, label: name, hint: `${w.address} · ${note}`, name } : { address: w.address, label: w.address, hint: note };
  });
  const accounts = otherAccounts.flatMap((a): RecipientChoice[] => {
    if (!a.evmAddress || listed.has(a.evmAddress.toLowerCase())) return [];
    const hint = whitelist ? `${a.evmAddress} · blocked on ${chainName} by the account's policies` : a.evmAddress;
    return [{ address: a.evmAddress, label: a.name, hint, name: a.name }];
  });
  return [...whitelisted, ...accounts];
}

/**
 * Asks who to send to from `account` on `chainId`: an address on the account's whitelist there,
 * another account in the organisation, or one entered by hand. Returns the address and how to name
 * it in the confirmation, or null if cancelled.
 *
 * Reading the policies can fail (a slow API, an access level that can't read them). The picker then
 * lists the organisation's accounts as before: Salt still checks the whitelist when the transaction
 * is proposed.
 */
export async function pickRecipient(
  salt: Salt,
  opts: {
    organisationId: string;
    account: { id: string; name: string };
    accounts: { id: string; name: string; evmAddress?: string }[];
    chainId: string;
    chainName: string;
  },
): Promise<{ to: string; label: string } | null> {
  const { organisationId, account, accounts, chainId, chainName } = opts;

  const s = p.spinner();
  s.start(`Reading "${account.name}"'s whitelist`);
  const [policies, organisation] = await Promise.allSettled([
    salt.listAccountPolicies(account.id),
    salt.getOrganisationById(organisationId),
  ]);
  s.clear();

  let whitelist: WhitelistEntry[] | undefined;
  if (policies.status === "fulfilled") {
    whitelist = whitelistOn(policies.value, chainId);
  } else {
    p.log.warn(`Couldn't read "${account.name}"'s policies, so its whitelist isn't listed here: ${formatSaltError(policies.reason)}`);
  }
  if (whitelist?.length === 0) {
    p.log.warn(`"${account.name}" has a whitelist on ${chainName} with no address it can send to, so Salt blocks every send there.`);
  }
  // Collaborator names are only labels: without them, the org's account names still apply.
  const collaborators = organisation.status === "fulfilled" ? organisation.value.organisation.collaborators : [];
  const choices = recipientChoices({
    whitelist,
    otherAccounts: accounts.filter((a) => a.id !== account.id),
    resolveLabel: buildResolveLabel(accounts, collaborators),
    chainName,
  });

  const OTHER_ADDRESS = "__other" as const;
  if (choices.length > 0) {
    const picked = await select<string>({
      message: whitelist?.length ? `Recipient (whitelisted on ${chainName} first)` : "Recipient",
      options: [
        ...choices.map(({ address, label, hint }) => ({ value: address, label, ...(hint ? { hint } : {}) })),
        {
          value: OTHER_ADDRESS,
          label: "Other address (enter manually)",
          ...(whitelist ? { hint: `Salt blocks it unless it's whitelisted on ${chainName}` } : {}),
        },
      ],
    });
    if (p.isCancel(picked)) return null;
    if (picked !== OTHER_ADDRESS) {
      const name = choices.find((c) => c.address === picked)?.name;
      return { to: picked, label: name ? `${name} (${picked})` : picked };
    }
  }

  const typed = await p.text({
    message: "Recipient address",
    placeholder: "0x1234567890123456789012345678901234567890",
    validate: (value) => (!value || !ADDRESS_PATTERN.test(value) ? "Enter a valid 0x-prefixed address" : undefined),
  });
  if (p.isCancel(typed)) return null;
  if (whitelist && !whitelist.some((w) => w.address.toLowerCase() === typed.toLowerCase())) {
    p.log.warn(`Salt blocks a send to ${typed}: it isn't among the recipients "${account.name}"'s policies allow on ${chainName}.`);
  }
  return { to: typed, label: typed };
}
