import { buildTx, respond, UserError } from "@/lib/cardano/server";
import type { BuildRequest } from "@/lib/cardano/types";

/** Build an unsigned transaction for the browser wallet to sign. */
export async function POST(request: Request) {
  return respond(async () => {
    const body = (await request.json()) as BuildRequest;
    if (typeof body?.address !== "string") throw new UserError("Missing wallet address.");
    if (!Array.isArray(body.utxos)) body.utxos = [];
    return buildTx(body);
  });
}
