# Protocol specification

This folder holds the **specification** of fungi-fi: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `giftcard.md`). Add new ones next
  to it and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`giftcard.md`](giftcard.md): the gift-card example protocol shipped with the
  generated project. The project's own protocol is the vault.
- [`vault.md`](vault.md): the vault that users deposit into, its validators and
  transactions, and the Minswap orders that it can send. Also how
  [three vaults](vault.md#more-than-one-vault), each with its own strategy, live side by side.
- [`minswap-deployment.md`](minswap-deployment.md): deploying Minswap's DEX V2
  contracts (vendored at `vendor/minswap-dex-v2`) onto the local devnet.
- [`devnet-tokens.md`](devnet-tokens.md): the test tokens fungi-fi mints
  on the devnet to pair in pools, the wallet that holds them, and where they
  are recorded.
- [`devnet-pools.md`](devnet-pools.md): the pools the devnet starts with,
  copies of the largest mainnet pools (prices, depth and fees), and the
  deployment step that creates them.
- [`devnet-traders.md`](devnet-traders.md): the fungi-fi protocol wallet and
  the trader wallets, and the transaction that hands the traders a random
  share of the test tokens, drawn afresh for each devnet.
- [`devnet-simulation.md`](devnet-simulation.md): simulated trading on one
  or more devnet pools: random traders swap, chaining orders, and the devnet batcher
  fills them; a bounded run and a background service.
- [`minswap-create-pool.md`](minswap-create-pool.md): creating a Minswap DEX V2
  liquidity pool from any wallet, on the devnet, preprod or mainnet.
- [`minswap-liquidity.md`](minswap-liquidity.md): adding and removing liquidity
  (deposit and withdraw orders, cancelling them, and the batch that fills them).
- [`minswap-swap.md`](minswap-swap.md): swapping on a Minswap DEX V2 pool
  (`SwapExactIn` orders, filled by the same batch).
- [`minswap-zap-out.md`](minswap-zap-out.md): removing liquidity as a single
  asset (`ZapOut` orders, filled by the same batch).
- [`minswap-order-expiry.md`](minswap-order-expiry.md): the optional order
  expiry, and returning expired orders (`CancelExpiredOrderByAnyone`).
- [`minswap-script-owner.md`](minswap-script-owner.md): the same Minswap
  transactions with a script (fungi-fi's always-succeeding `txValidator`, from
  before the vault) owning the funds: receiver datums, the datum store,
  and what a batcher and canceller must attach.
- [`minswap-lp-fees.md`](minswap-lp-fees.md): how liquidity providers earn
  (trading fee, protocol fee sharing, dynamic fee), how fungi-fi measures the
  yield, the fee-admin transactions, and what mainnet's operators do
  (calibration).
- [`porcini.md`](porcini.md): Porcini, the decision engine: exact Minswap
  quotes, pool yield, the conservative allocation and rebalance rules, and what
  the vault's manager should do next.
