// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, getGiftCardValidators } from "fungi-fi-off-chain";
//
// Node-only helpers (reading configuration from the environment, building an
// Evolution SDK signing client from a mnemonic) live behind the
// "fungi-fi-off-chain/node" subpath so they never reach a browser
// bundle. `createGiftCard` / `redeemGiftCard` return unsigned transactions, so
// a backend can build with a read-only client (`.withAddress(userAddress)`) and
// leave signing to the user's wallet; a frontend that builds needs a provider,
// then `.withCip30(walletApi)`.
export * from "./contract.js";
