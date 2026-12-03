import * as p from "@clack/prompts";
import type { Salt } from "salt-sdk";
import { createAccountFlow, listAccounts, renameAccountFlow, verifyAccountBackupFlow } from "./commands/accounts.js";
import { signMessageFlow } from "./commands/sign.js";
import { accountBalancesFlow } from "./commands/balances.js";
import { bridgeFlow } from "./commands/bridge.js";
import { createOrganisationFlow, setUpRoboFlow } from "./commands/create-organisation.js";
import { faucetFlow } from "./commands/faucet.js";
import {
  chooseFeePayerFlow,
  feeBalancesFlow,
  feeStatusLine,
  presignBatchFlow,
  showFeeQuoteFlow,
  togglePresignFlow,
  viewFeePaymentsFlow,
  viewStashFlow,
} from "./commands/fees.js";
import { gettingStartedFlow } from "./commands/getting-started.js";
import {
  hinkalBalanceFlow,
  hinkalDepositFlow,
  hinkalReceiveFlow,
  hinkalTransferFlow,
  hinkalWithdrawFlow,
} from "./commands/hinkal.js";
import {
  hyperliquidDepositFlow,
  hyperliquidEarnFlow,
  hyperliquidGettingStartedFlow,
  hyperliquidMoveFundsFlow,
  hyperliquidPortfolioFlow,
  hyperliquidPositionsFlow,
  hyperliquidTradeFlow,
} from "./commands/hyperliquid.js";
import { manageInvitations } from "./commands/invitations.js";
import { listenForNudgesFlow } from "./commands/nudges.js";
import { strategiesFlow } from "./commands/strategies.js";
import { inviteMemberFlow, listOrganisations, manageCollaboratorsFlow } from "./commands/organisations.js";
import { policyChatFlow } from "./commands/policy-chat.js";
import { policyManagementFlow } from "./commands/policy-management.js";
import { activateRoboFlow, backUpRoboSeedFlow, checkRoboStatusFlow } from "./commands/robos.js";
import { alephCreditsFlow, alephVmsFlow } from "./commands/aleph-robo.js";
import { sendTransactionFlow } from "./commands/send.js";
import { swapFlow } from "./commands/swap.js";
import { network } from "./env.js";
import { isAuthExpired } from "./errors.js";
import { supportsFees } from "./fees.js";
import { findLedgerError } from "./ledger.js";
import { select } from "./prompts.js";
import { clearStoredSession } from "./session.js";
import type { SaltWalletClient } from "./wallet.js";

const EXIT = "__exit" as const;
type Action = () => Promise<void>;
type MenuEntry = { value: string; label: string; hint?: string; run: Action };
type Outcome = "ok" | "exit-app";

export async function runMenu(salt: Salt, walletClient: SaltWalletClient): Promise<void> {
  const selfAddress = walletClient.account.address;

  // Run a flow, translating an expired session into a clean app exit (the one
  // error that can't be recovered mid-session — everything else bubbles up).
  const execute = async (action: Action): Promise<Outcome> => {
    try {
      await action();
      return "ok";
    } catch (err) {
      if (isAuthExpired(err)) {
        clearStoredSession(selfAddress);
        p.log.error("Your session expired. Please restart the app to sign in again.");
        return "exit-app";
      }
      // Rejecting on the Ledger (or finding it locked) ends this action, not the app.
      const ledgerError = findLedgerError(err);
      if (ledgerError) {
        p.log.error(ledgerError.message);
        return "ok";
      }
      throw err;
    }
  };

  // A grouped submenu that loops until Esc (back to the top menu).
  const openSubmenu = async (title: string, entries: MenuEntry[]): Promise<Outcome> => {
    while (true) {
      const choice = await select({
        message: title,
        options: entries.map(({ value, label, hint }) => ({ value, label, hint })),
      });
      if (p.isCancel(choice)) return "ok";
      const entry = entries.find((e) => e.value === choice);
      if (entry && (await execute(entry.run)) === "exit-app") return "exit-app";
    }
  };

  const groups: Record<string, { title: string; entries: MenuEntry[] }> = {
    org: {
      title: "Organisation",
      entries: [
        { value: "create-org", label: "Create organisation", run: () => createOrganisationFlow(salt, walletClient).then(() => {}) },
        { value: "invite-member", label: "Invite collaborators", run: () => inviteMemberFlow(salt).then(() => {}) },
        { value: "manage-collaborators", label: "Manage collaborators", hint: "edit, suspend or restore", run: () => manageCollaboratorsFlow(salt, selfAddress) },
        { value: "invites", label: "Manage your invitations", run: () => manageInvitations(salt) },
        { value: "orgs", label: "List your organisations", run: () => listOrganisations(salt, selfAddress) },
      ],
    },
    robos: {
      title: "Robo Guardians",
      entries: [
        { value: "robo-setup", label: "Set up Robo Guardians", run: () => setUpRoboFlow(salt, walletClient) },
        { value: "robo-activate", label: "Activate Robo Guardians (2FA)", hint: "required after setup — robos can't sign until activated", run: () => activateRoboFlow(salt, walletClient) },
        { value: "robo-status", label: "Check robo guardians", run: () => checkRoboStatusFlow(salt) },
        { value: "robo-seed", label: "Back up robo seed", hint: "save the encrypted seed that rebuilds these robos on a new machine", run: () => backUpRoboSeedFlow(salt) },
        { value: "aleph-vms", label: "Aleph Cloud VMs (experimental)", hint: "robos hosted on Aleph: status, resume setup, SSH, delete", run: () => alephVmsFlow(salt, walletClient) },
        { value: "aleph-credits", label: "Aleph credits (experimental)", hint: "the Aleph wallet's credits, and buying more with USDC or ETH", run: () => alephCreditsFlow() },
      ],
    },
    accounts: {
      title: "Accounts",
      entries: [
        { value: "create-account", label: "Create account", run: () => createAccountFlow(salt, walletClient) },
        { value: "accounts", label: "List accounts", run: () => listAccounts(salt) },
        { value: "rename-account", label: "Rename account", hint: "owners who are also signers", run: () => renameAccountFlow(salt, walletClient) },
        { value: "sign-message", label: "Sign a message", hint: "personal_sign — proves account ownership, no funds move", run: () => signMessageFlow(salt, walletClient) },
        { value: "verify-backup", label: "Verify account backup", hint: "confirm keyshares are backed up + recoverable", run: () => verifyAccountBackupFlow(salt, walletClient) },
        { value: "listen-nudges", label: "Listen for account nudges", run: () => listenForNudgesFlow(salt, walletClient) },
      ],
    },
    assets: {
      title: "Assets",
      entries: [
        { value: "balances", label: "View balances", hint: "token holdings per account", run: () => accountBalancesFlow(salt) },
        // Faucets are testnet-only — hide the item on mainnet, where it makes no sense.
        ...(network.saltEnv === "mainnet"
          ? []
          : [{ value: "faucet", label: "Faucet for Salt accounts", run: () => faucetFlow(salt) }]),
        { value: "send", label: "Send assets", run: () => sendTransactionFlow(salt, walletClient) },
        { value: "swap", label: "Swap assets", run: () => swapFlow(salt, walletClient) },
        { value: "bridge", label: "Bridge assets", hint: "move funds across chains (via LI.FI)", run: () => bridgeFlow(salt, walletClient) },
      ],
    },
    policies: {
      title: "Policies",
      entries: [
        { value: "manage-policies", label: "Manage policies", run: () => policyManagementFlow(salt, walletClient) },
        { value: "policy-chat", label: "Policy chat", run: () => policyChatFlow(salt, walletClient) },
      ],
    },
    // Only offered on a salt-sdk with the fee API (see src/fees.ts).
    fees: {
      title: "Fees (x402)",
      entries: [
        { value: "fee-quote", label: "Show what Salt charges", hint: "per operation, per chain", run: () => showFeeQuoteFlow(salt) },
        { value: "fee-payer", label: "Choose who pays", hint: "signer / sponsor wallet / Salt account / sending account / nobody", run: () => chooseFeePayerFlow(salt, walletClient) },
        { value: "fee-presign", label: "Toggle pre-signed payment", hint: "sign up front (one request) vs pay on the 402", run: () => togglePresignFlow() },
        { value: "fee-batch", label: "Pre-sign a batch", hint: "sign N fee authorisations now, spend one per call later", run: () => presignBatchFlow(salt, walletClient) },
        { value: "fee-stash", label: "View / clear the pre-signed stash", run: () => viewStashFlow() },
        { value: "fee-balances", label: "Check payer USDC balances", run: () => feeBalancesFlow(salt, walletClient) },
        { value: "fee-history", label: "View fee payments", hint: "per organisation", run: () => viewFeePaymentsFlow(salt) },
      ],
    },
    privacy: {
      title: "Privacy (Hinkal)",
      entries: [
        { value: "hinkal-balance", label: "Shielded balance", hint: "what this account holds privately", run: () => hinkalBalanceFlow(salt, walletClient) },
        { value: "hinkal-deposit", label: "Deposit", hint: "public → shielded; the only publicly visible leg", run: () => hinkalDepositFlow(salt, walletClient) },
        { value: "hinkal-withdraw", label: "Withdraw", hint: "shielded → any public address, relayed by Hinkal", run: () => hinkalWithdrawFlow(salt, walletClient) },
        { value: "hinkal-transfer", label: "Transfer", hint: "shielded → shielded; sender, recipient and amount all private", run: () => hinkalTransferFlow(salt, walletClient) },
        { value: "hinkal-receive", label: "My receiving code", hint: "share out of band to be paid privately", run: () => hinkalReceiveFlow(salt, walletClient) },
      ],
    },
    hyperliquid: {
      title: "Hyperliquid",
      entries: [
        { value: "hl-getting-started", label: "Getting Started", run: () => hyperliquidGettingStartedFlow(salt, walletClient) },
        { value: "hl-deposit", label: "Deposit from Arbitrum", hint: "USDC on Arbitrum One → HyperCore", run: () => hyperliquidDepositFlow(salt, walletClient) },
        { value: "hl-move-funds", label: "Move Funds", run: () => hyperliquidMoveFundsFlow(salt, walletClient) },
        { value: "hl-trade", label: "Trade", run: () => hyperliquidTradeFlow(salt, walletClient) },
        { value: "hl-strategies", label: "Strategies ▸", run: () => strategiesFlow(salt, walletClient) },
        { value: "hl-portfolio", label: "Portfolio", run: () => hyperliquidPortfolioFlow(salt, walletClient) },
        { value: "hl-positions", label: "Positions", run: () => hyperliquidPositionsFlow(salt, walletClient) },
        { value: "hl-earn", label: "Earn (HLP vault)", hint: "deposit USDC to HLP for a share of HL revenue", run: () => hyperliquidEarnFlow(salt, walletClient) },
      ],
    },
  };

  while (true) {
    const choice = await select({
      message: "What would you like to do?",
      escAction: "exit",
      options: [
        { value: "getting-started", label: "Getting started", hint: "guided first-time setup" },
        { value: "org", label: "Organisation ▸" },
        { value: "robos", label: "Robo Guardians ▸" },
        { value: "accounts", label: "Accounts ▸" },
        { value: "assets", label: "Assets ▸" },
        { value: "policies", label: "Policies ▸" },
        ...(supportsFees(salt) ? [{ value: "fees", label: "Fees (x402) ▸", hint: feeStatusLine() }] : []),
        { value: "privacy", label: "Privacy (Hinkal) ▸" },
        { value: "hyperliquid", label: "Hyperliquid ▸" },
        { value: EXIT, label: "Exit" },
      ],
    });

    if (p.isCancel(choice) || choice === EXIT) {
      p.outro("Goodbye!");
      return;
    }

    const outcome =
      choice === "getting-started"
        ? await execute(() => gettingStartedFlow(salt, walletClient))
        : await openSubmenu(groups[choice].title, groups[choice].entries);

    if (outcome === "exit-app") return;
  }
}
