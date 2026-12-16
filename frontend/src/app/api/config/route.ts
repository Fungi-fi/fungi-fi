import { existsSync } from "node:fs";

import { connection as atRequestTime } from "next/server";

import { connection } from "@/lib/cardano/env";
import { explorerBase, NETWORK_LABEL } from "@/lib/cardano/network";
import { devWalletAvailable } from "@/lib/cardano/provider";
import type { ConfigResponse } from "@/lib/cardano/types";
import { vaultRecordPath } from "@/lib/fungi/vault";
import { VAULT_IDS } from "@/lib/vaults";

/** The network the server is on, read from fungi-fi's `.env` at request time (never prerendered). */
export async function GET() {
  await atRequestTime();
  const conn = connection();
  const body: ConfigResponse = {
    network: conn.network,
    label: NETWORK_LABEL[conn.network],
    explorer: explorerBase(conn.network),
    devWallet: devWalletAvailable(conn),
    // Only whether its record is there: the chain is asked when a wallet is connected.
    deployed: VAULT_IDS.filter((id) => existsSync(vaultRecordPath(conn, id))),
  };
  return Response.json(body);
}
