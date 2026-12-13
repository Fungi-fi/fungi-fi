import { getSummary, respond, stringList, UserError } from "@/lib/cardano/server";
import type { WalletRequest } from "@/lib/cardano/types";

/** Balances for the connected wallet and its cellar. */
export async function POST(request: Request) {
  return respond(async () => {
    const body = (await request.json()) as Partial<WalletRequest>;
    if (typeof body.address !== "string") throw new UserError("Missing wallet address.");
    return getSummary(body.address, stringList(body.utxos), stringList(body.spent));
  });
}
