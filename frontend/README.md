# FungiFi frontend 🍄

The users' side of fungi-fi's vaults ([`spec/vault.md`](../spec/vault.md)), built with Next.js 16 and the
[Evolution SDK](https://github.com/IntersectMBO/evolution-sdk). A user can:

- **deposit**: place an order that pays Ada into a vault, for its shares;
- **withdraw**: place an order that hands shares back, for Ada;
- **cancel** either one, until it's filled.

The page has a card for each of the three vaults, [Conservative, Balanced and Aggressive](../yieldStrategies.md),
with how each can lose Ada. Their shares are separate: those of one vault are worth nothing to another. A vault
that isn't set up on the network says so, and the others work. On preprod or mainnet, its card shows "Coming soon"
instead of the deposit and withdrawal form; on the devnet it says how to set it up.

The page doesn't fill orders. The vault's manager does, with `settle`: [Porcini](../spec/porcini.md)
decides when, and `just vault keeper` builds the transaction and asks before sending it. Shares are minted
and paid at the NAV of that `settle`, so the figures the page shows before then are estimates.

> **Not audited, and not ready for mainnet** (see `spec/vault.md`, Open points). It runs on the local
> devnet and on preprod, where deposits, withdrawals and cancels were tested on 2026-12-13.

## Run it on the devnet

The short way is `just -f devnet/Justfile full`, which does steps 1 to 5 in one terminal with a keeper that
doesn't ask, and then step 6 in another: see the project's
[`README.md`](../README.md#run-everything-on-a-local-devnet). To do it by hand, each of these runs in its own terminal, from fungi-fi's root:

```bash
just -f devnet/Justfile dev                 # 1. the local chain; writes INDEXER_URL into .env
just -f off-chain/Justfile minswap all      # 2. once per devnet: Minswap, its tokens and pools
just -f off-chain/Justfile vault setup      # 3. once per devnet: the Balanced vault; writes vault.json.
                                            #    --vault conservative (or aggressive) for the others
just -f porcini/Justfile dev                # 4. the vault's live value, and the manager's decisions
just -f off-chain/Justfile vault keeper     # 5. the manager: settles orders, asking y/n first
just -f frontend/Justfile dev               # 6. this page, on http://localhost:3001
```

Steps 2 and 3 need `MNEMONIC` in `off-chain/.env.local` (see `off-chain/.env.example`). Porcini (4) is
optional. Without it, the page shows the vault's value at the latest `settle`, and nobody decides when to
settle: run `just -f off-chain/Justfile vault settle` yourself.

On the page, open the wallet menu and choose **Devnet wallet**, then:

1. **Get 1,000 ADA from the devnet faucet** (in the wallet menu).
2. **Deposit** 100 ADA. The order shows under *Your waiting orders*.
3. Let the manager settle: say `y` to the keeper, or run `vault settle`. Within about 10 s the order
   disappears and your shares show in *Your position*.
4. **Withdraw** (an ADA value, or *Withdraw all*), then settle again: the Ada comes back to the wallet.
5. Place an order and **Cancel** it before a settle: everything comes back, less the network fee.

`just -f off-chain/Justfile vault status` and Porcini's `GET http://127.0.0.1:3000/vault` show the same
figures from the manager's side.

### The devnet wallet

No browser wallet (Lace, Eternl, …) can reach a local devnet. So on the devnet, and only there, the server
holds a throwaway recovery phrase and signs for the page. It uses `DEV_MNEMONIC` from
`frontend/.env.local`, else `MNEMONIC` from `off-chain/.env.local`, at account 5 (`DEV_ACCOUNT`). That's the
same user as `just vault deposit`, so the CLI and the page see the same shares and orders. Its route
(`/api/dev-wallet`) answers 404 on any other network.

## Run it on a public network

Without `INDEXER_URL`, the page uses `NEXT_PUBLIC_CARDANO_NETWORK` or else `CARDANO_NETWORK`, and preprod if
neither is set. fungi-fi's `.env` sets `CARDANO_NETWORK=preview`, where there's no vault, so for preprod put
`CARDANO_NETWORK=preprod` in `frontend/.env.local`, with a blank `INDEXER_URL=` if a devnet wrote one
([all the steps](../README.md#run-the-web-app-on-preprod)). The page connects CIP-30 browser wallets, and reads
where the vaults are from `off-chain/minswap/deployed/<network>/`, which isn't in git: `vault.json` is the Balanced
one, next to `vault-conservative.json` and `vault-aggressive.json`. Without its file, a card says that there's no
such vault.

| Variable (in `frontend/.env.local`) | Default | Notes |
| --- | --- | --- |
| `PORCINI_URL` | `http://127.0.0.1:3000` | For the vaults' live value. Optional |
| `FUNGI_FI_DIR` | `..` | fungi-fi's root: `.env`, `off-chain/` |
| `DEV_MNEMONIC`, `DEV_ACCOUNT` | off-chain's `MNEMONIC`, 5 | Devnet only |
| `BLOCKFROST_PROJECT_ID` | none | Public networks. Without it, the public Koios API |
| `KOIOS_TOKEN` / `KOIOS_URL` | none | Optional Koios overrides |

## How it works

```
Browser                                  Next.js route handlers (server)
───────                                  ───────────────────────────────
GET /api/config ──────────────────────►  network, from fungi-fi's .env (devnet if INDEXER_URL), and which vaults have a record
wallet address (+ CIP-30 UTxOs) ──────►  /api/wallet: balance, and for each vault: its value, my shares, my orders
                                         (every order names its vault)
                                         /api/tx/build: the unsigned order (or cancel)
CIP-30 signTx, or /api/dev-wallet ◄────  txCbor
signed tx ────────────────────────────►  /api/tx/submit → provider.submitTx
```

- `src/lib/vaults.ts`: the three vaults' ids, and the words on their cards. Keep the ids in step with
  `off-chain/vault/vaults.ts` and `porcini/src/strategies.ts`.
- `src/lib/fungi/vault.ts`: where a vault is (its record), its datums, the order datum, Porcini.
  A port of `off-chain/vault/data.ts`, since components share no code: keep it in step.
- `src/lib/cardano/server.ts`: the wallet's context, the summary, and the three transactions.
- `src/lib/cardano/provider.ts`: Yaci (with the fixes from `off-chain/src/node.ts`), Blockfrost or Koios,
  and the devnet wallet.
- `src/lib/cardano/browser.ts`, `src/components/wallet/WalletProvider.tsx`: wallets, and the page's state.
  It looks again every 10 s for 5 minutes after a transaction, and while one of your orders waits.

### The transactions

| Action | What it does |
| --- | --- |
| Deposit | Pays `amount + 3 ADA` to the order address, with an inline order datum: `[owner, payout, Deposit(amount), fee 1 ADA, min_out 1]` |
| Withdraw | Pays the shares and 3 ADA to the order address, with `Withdraw(shares)` |
| Cancel | Spends your orders with the `Cancel` redeemer, using the order script's reference UTxO, signed by your key |

Of the 3 ADA, the manager keeps 1 for filling the order, and 2 come back with the shares or the Ada.
`min_out` is 1, as for the CLI. The vault fills the order at its NAV, whatever the page estimated.

## Checks

```bash
just -f frontend/Justfile test     # typecheck and lint
just -f frontend/Justfile build    # production build
```
