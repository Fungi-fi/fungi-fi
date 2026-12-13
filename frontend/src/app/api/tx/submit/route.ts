import { respond, submitTx, UserError } from "@/lib/cardano/server";
import type { SubmitRequest, SubmitResponse } from "@/lib/cardano/types";

/** Submit a wallet-signed transaction through the server-side provider. */
export async function POST(request: Request) {
  return respond(async (): Promise<SubmitResponse> => {
    const body = (await request.json()) as Partial<SubmitRequest>;
    if (typeof body.signedTxCbor !== "string" || !/^[0-9a-f]+$/i.test(body.signedTxCbor)) {
      throw new UserError("Missing signed transaction.");
    }
    return { txHash: await submitTx(body.signedTxCbor) };
  });
}
