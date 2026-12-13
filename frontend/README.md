# FungiFi 🍄

A mushroom-themed Cardano wallet companion built with Next.js 16 and the
[Evolution SDK](https://github.com/IntersectMBO/evolution-sdk). The UI is a set of floating cards:

| Card | What it does |
| --- | --- |
| **The Forager** | Detects CIP-30 browser wallets (Lace, Eternl, …), connects and disconnects |
| **Forest Floor** | Wallet balance, tokens, UTxOs, and how much is stored in the cellar |
| **The Cellar** | **Deposit** ADA into, and **withdraw** it from, a personal vault |
| **Spore Post** | Send ADA to any address |
| **Mycelium Log** | Transactions submitted from this browser, with explorer links |
| **Field Notes** | Network, provider, faucet link |

## Run it

```bash
npm install
cp .env.example .env.local   # optional: the defaults work
npm run dev
```

Open http://localhost:3000, switch your wallet to the **preprod** testnet, and get test ADA from the
[faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).

| Variable | Default | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_CARDANO_NETWORK` | `preprod` | `preprod`, `preview` or `mainnet` |
| `BLOCKFROST_PROJECT_ID` | none | Server-only. If unset, the public Koios API is used |
| `KOIOS_TOKEN` / `KOIOS_URL` | none | Optional Koios overrides |

## How it works

Evolution SDK splits work so that keys and provider credentials never mix:

```
Browser (CIP-30 wallet)              Next.js route handlers (provider)
───────────────────────              ─────────────────────────────────
Client.make(chain).withCip30(api)    Client.make(chain).withBlockfrost|withKoios(...)
 address(), getUtxos()  ──────────►  /api/tx/build: read-only client .withAddress(user)
                                     builds the unsigned tx (coin selection + fee)
 signTx(txCbor) ◄────────────────── txCbor
 addVKeyWitnessesHex ─────────────►  /api/tx/submit → provider.submitTx
```

- `src/lib/cardano/server.ts`: provider client, cellar derivation, and the transaction builders
- `src/lib/cardano/browser.ts`: wallet detection, connect, and build → sign → submit
- `src/components/wallet/WalletProvider.tsx`: React state shared by the cards

### The Cellar (deposit / withdraw)

The cellar is a per-user **native script** (`ScriptPubKey(owner payment key hash)`), so only the
owner's key can spend from it. There's no Plutus and no collateral. Its address reuses the owner's
stake credential, so ADA in the cellar stays delegated.

- **Deposit**: pay ADA to the cellar address.
- **Withdraw**: `attachScript` → `collectFrom(all cellar UTxOs)` → `addSigner(owner)`. Whatever
  stays behind is paid back to the cellar, and the rest goes to the wallet as change. Note that
  `attachScript` must come before `collectFrom`, or the builder asks for a Plutus redeemer.

Anyone can deposit into a cellar if they know its address. Only the owner can withdraw.
