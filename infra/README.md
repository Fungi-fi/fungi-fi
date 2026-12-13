# Infrastructure (fungi-fi)

This component provisions a local Cardano infrastructure stack using
[`cardano-up`](https://github.com/blinklabs-io/cardano-up). The providers you
selected are managed together as a single cardano-up **context** named
`fungi-fi` (network: `CARDANO_NETWORK` in `../.env`, which is `preview`; to change it
later, run `teardown` first):

- **Cardano Node** — cardano-up package `cardano-node`
- **Kupo** — cardano-up package `kupo`
- **Ogmios** — cardano-up package `ogmios`

## Prerequisites

- **Docker** running.
- **`cardano-up`** on your `PATH` — run `cardano-init doctor` for install help.

## Usage

```sh
just -f infra/Justfile dev      # provision the stack and write ../.env (long-running)
just -f infra/Justfile clean    # stop the stack (chain data is preserved)
just -f infra/Justfile teardown # remove the stack and its chain data
```

`dev` creates/uses the `fungi-fi` context, installs the
providers (cardano-up resolves dependencies such as `cardano-node`
automatically), brings the Docker services up, and writes the connection
details into the project's `../.env` (`INDEXER_URL`, `OGMIOS_URL`, `NODE_SOCKET_PATH`).

> **No component works with this stack yet.** It sets `INDEXER_URL` to Kupo's address, and
> the off-chain code, Porcini and the web app all take an `INDEXER_URL` for the Yaci devnet's
> Blockfrost-compatible API, which Kupo doesn't have. Nothing reads `OGMIOS_URL` or
> `NODE_SOCKET_PATH`. Blank `INDEXER_URL` again before you use the other components: `clean`
> and `teardown` leave it as it is.

The `-c/--context` flag scopes every command to this project's stack, so it
never disturbs your global active cardano-up context or other projects.

## Notes

- This component aggregates **all** `--infra` providers into one stack; there is
  no per-provider subdirectory.
- `cardano-up`'s state is machine-global (under `~/.config/cardano-up` and
  `~/.local/share/cardano-up`), not stored in this repo. The Justfile here is
  just a thin, project-scoped driver over it.
