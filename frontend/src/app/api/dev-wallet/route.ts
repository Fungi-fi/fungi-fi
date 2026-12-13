import { Address, TransactionWitnessSet } from "@evolution-sdk/evolution";

import { devAccount, devWallet, DevWalletUnavailable, topupOnDevnet } from "@/lib/cardano/provider";
import { respond, UserError } from "@/lib/cardano/server";
import type { DevWalletRequest, DevWalletResponse } from "@/lib/cardano/types";

/**
 * The devnet's throwaway wallet, which signs here on the server: no browser wallet can
 * reach a local devnet. Refused on every other network (404).
 */
export async function POST(request: Request) {
  let dev: Awaited<ReturnType<typeof devWallet>>;
  try {
    dev = await devWallet();
  } catch (e) {
    if (e instanceof DevWalletUnavailable) return Response.json({ error: e.message }, { status: 404 });
    return respond(() => Promise.reject(e));
  }
  const { provider, wallet } = dev;

  return respond(async (): Promise<DevWalletResponse> => {
    const body = (await request.json()) as Partial<DevWalletRequest>;
    const address = Address.toBech32(await wallet.address());
    switch (body.op) {
      case "info":
        return { address, account: devAccount() };
      case "sign": {
        if (typeof body.txCbor !== "string" || !/^[0-9a-f]+$/i.test(body.txCbor)) {
          throw new UserError("Missing transaction.");
        }
        const witnessSet = await wallet.signTx(body.txCbor, { utxos: await wallet.getWalletUtxos() });
        return { witnessSetCbor: TransactionWitnessSet.toCBORHex(witnessSet) };
      }
      case "topup": {
        const ada = Number(body.ada);
        if (!Number.isFinite(ada) || ada <= 0 || ada > 100_000) throw new UserError("Ask the faucet for 1 to 100,000 ADA.");
        await topupOnDevnet(provider.conn, address, ada);
        return { ok: true };
      }
      default:
        throw new UserError("Unknown request.");
    }
  });
}
