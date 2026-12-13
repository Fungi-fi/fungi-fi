// Wait until a devnet that was just started can be used, then exit 0:
//
//   node scripts/wait-ready.mjs [seconds]     (default 150; exit 1 after that)
//
//   1. the node forges blocks and the indexer has caught up: HTTP 200 alone, including a
//      genesis tip, is not readiness;
//   2. the faucet can submit: on slow machines its first top-ups fail with HTTP 500. A
//      top-up returns once its transaction is in a block.
//
// Used by devnet-test.sh and full.mjs.
const url = "http://localhost:8080/api/v1/blocks/latest";
const adminUrl = "http://localhost:10000/local-cluster/api/admin/devnet/tip";
const faucetUrl = "http://localhost:10000/local-cluster/api/addresses/topup";
// An enterprise address with an all-zero key hash. Nobody can spend from it,
// so the probe's ADA never shows up in a test wallet.
const probeAddress = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

const seconds = Number(process.argv[2] ?? 150);
if (!(seconds > 0)) {
  console.error("usage: node scripts/wait-ready.mjs [seconds]");
  process.exit(1);
}
const deadline = Date.now() + seconds * 1_000;
let firstHeight;
let chainReady = false;
let lastFaucet = "no response";

const get = (u) => fetch(u, { signal: AbortSignal.timeout(5_000) });

async function probe() {
  if (!chainReady) {
    const [res, admin] = await Promise.all([get(url), get(adminUrl)]);
    if (!res.ok || !admin.ok) return false;
    const block = await res.json();
    const { tips } = await admin.json();
    const tip = tips?.find((t) => t.nodeName === "node-1");
    if (!Number.isInteger(tip?.blockNumber) || tip.blockNumber < 0) return false;
    if (!Number.isInteger(block.height) || block.height < 0) return false;
    firstHeight ??= tip.blockNumber;
    chainReady = tip.blockNumber > firstHeight && block.height >= firstHeight;
    if (!chainReady) return false;
  }
  const res = await fetch(faucetUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address: probeAddress, adaAmount: 2 }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) lastFaucet = `HTTP ${res.status} ${await res.text()}`;
  return res.ok;
}

for (;;) {
  try {
    if (await probe()) process.exit(0);
  } catch (err) {
    if (chainReady) lastFaucet = String(err);
  }
  if (Date.now() > deadline) {
    console.error(
      chainReady
        ? `timed out waiting for the devnet faucet (last response: ${lastFaucet})`
        : "timed out waiting for the devnet node and indexer",
    );
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 3_000));
}
