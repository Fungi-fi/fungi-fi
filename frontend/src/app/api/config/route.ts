import { connection as atRequestTime } from "next/server";

import { connection } from "@/lib/cardano/env";
import { explorerBase, NETWORK_LABEL } from "@/lib/cardano/network";
import { devWalletAvailable } from "@/lib/cardano/provider";
import type { ConfigResponse } from "@/lib/cardano/types";

/** The network the server is on, read from fungi-fi's `.env` at request time (never prerendered). */
export async function GET() {
  await atRequestTime();
  const conn = connection();
  const body: ConfigResponse = {
    network: conn.network,
    label: NETWORK_LABEL[conn.network],
    explorer: explorerBase(conn.network),
    devWallet: devWalletAvailable(conn),
  };
  return Response.json(body);
}
