//// Datums and redeemers of Bonsai v2. See the README.
////
//// Pools, prices and DEX orders are the same as in v1: see `bonsai/v1/datums`,
//// also for its warning about lists of `@list` records.

use aiken/crypto.{ScriptHash, VerificationKeyHash}
use bonsai/types.{AssetClass}
use bonsai/v1/datums.{POSIXTime, Rational, Shares, Value}
use cardano/address.{Address, Credential}
use cardano/assets.{Lovelace}

// ## Params

/// The vault's configuration. The admin can change any of it.
///
/// `pools` is either `List<PoolConfig>`, or `List<Data>` for the scripts that
/// don't need to decode all of them.
@list
pub type ParamsDatum<pools> {
  /// Scripts that can spend from the vault and mint its shares, by withdrawing.
  /// They **must check everything**, see `validators/enoki/vault`. This stays the first
  /// field, the only one that the vault reads.
  actions: List<ScriptHash>,
  admin_at: AssetClass,
  manager_at: AssetClass,
  treasury: Address,
  /// Who can cancel the DEX orders. `None` is a key of the manager.
  dex_owner: Option<Credential>,
  /// Share of the earnings, when liquidity is turned back into Ada
  perf_fee: Rational,
  /// The index in this list identifies a pool in redeemers
  pools: pools,
  /// Fraction of the NAV that can't be zapped into pools
  min_buffer: Rational,
  max_slippage: Rational,
  max_oracle_dev: Rational,
  /// Max overhead of a DEX order: batcher fee and deposit
  max_dex_fee: Lovelace,
  oracle_max_age: POSIXTime,
  max_range_width: POSIXTime,
  /// Inactivity of the manager after which anyone can exit, take in what the DEXes
  /// returned, and cancel DEX orders
  escape_timeout: POSIXTime,
  /// Blocks deposits only
  paused: Bool,
}

// ## Vault

@list
pub type VaultDatum {
  /// Includes the virtual dead shares, which were never minted
  total_shares: Shares,
  /// Value of the vault after the latest `settle`, without the fee on its earnings
  nav: Lovelace,
  /// Value of everything but Ada at the latest `settle`, adjusted by what was traded
  /// since then. Only for information: no script relies on it.
  invested: Lovelace,
  /// What was paid for it. It's more than its value after a loss, and can be negative
  /// after a sale that didn't pay the fee. See `bonsai/v2/fees`.
  cost: Lovelace,
  /// The DEX orders in flight
  pending: List<PendingOrder>,
  /// Time of the latest transaction of the manager
  last_activity: POSIXTime,
}

@list
pub type PendingOrder {
  sent: Value,
  min_return: Value,
}

// ## Orders

pub type Action {
  Deposit(Lovelace)
  Withdraw(Shares)
}

/// Nothing checks an order until it's filled. It must hold:
///
/// - for a deposit: `amount + fee` lovelace, plus the min Ada of the payout
/// - for a withdrawal: the shares, `fee`, and the min Ada of the order
///
/// Whatever remains is paid back, but **only Ada and shares**: any other token would be
/// lost.
@list
pub type Order {
  /// Who can cancel. This stays the first field, the only one needed for that.
  owner: VerificationKeyHash,
  /// Where the result goes
  payout: Address,
  action: Action,
  /// Kept by the manager
  fee: Lovelace,
  /// In shares for a deposit, and in lovelace for a withdrawal
  min_out: Int,
}

// ## Redeemers

/// For the vault, both to spend and to mint: index of the params in the reference
/// inputs
pub type VaultRedeemer =
  Int

pub type OrderRedeemer {
  Fill
  Cancel
}

/// Where to find what every action needs
@list
pub type Indices {
  params_ref: Int,
  vault_in: Int,
  vault_out: Int,
}

/// Fills all the inputs from scripts, except for the vault and the manager's. The
/// output at the same position among the outputs pays for each of them: the first
/// order by the first output, and so on.
@list
pub type SettleRedeemer {
  indices: Indices,
  manager_in: Int,
  /// One for each asset in the vault but Ada, in the order of its value
  valuations: List<Valuation>,
}

@list
pub type Valuation {
  pool_idx: Int,
  pool_ref: Int,
  oracle_ref: Int,
  /// Of the LP tokens. Ignored for the pool's other asset.
  value: Lovelace,
}

/// Takes in all the inputs from the vault's address, and sends orders to DEXes: they
/// are the first outputs.
@list
pub type RebalanceRedeemer {
  indices: Indices,
  /// `None` when it's not the manager
  manager_in: Option<Int>,
  /// Only used if there's a fee
  treasury_out: Int,
  /// For each input that is taken in, the position of the order that it completes
  /// among those that remain, or a negative number if there's none
  returns: List<Int>,
  orders: List<DexOrderOut>,
  /// What the vault holds once everything was taken in, as for `settle`, to pay the fee
  /// on what was sold. With `None`, no fee is paid and it's left for a later sale, so
  /// that taking in never depends on the prices.
  valuations: Option<List<Valuation>>,
}

/// In ascending order of `pool_idx`: there can only be one for each pool.
@list
pub type DexOrderOut {
  pool_idx: Int,
  pool_ref: Int,
  oracle_ref: Int,
  /// Value of the pool's LP tokens that the vault holds. Only used to add liquidity.
  position: Lovelace,
}

@list
pub type ExitRedeemer {
  indices: Indices,
  shares: Shares,
}
