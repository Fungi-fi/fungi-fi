//// Datums and redeemers of Bonsai v1. See §4 of `validatorSpecs.md`.
////
//// Records are encoded as plain lists (`@list`), and sums as constructors.
////
//// > [!WARNING]
//// > Don't use generic functions like `list.any` or `list.find` on lists of these
//// > records. Aiken 1.1.24 compiles each of them once for all the records of a
//// > script, even though `@list` ones have another representation: whichever comes
//// > second crashes. Write a recursive function instead. `list.length`, `reverse`
//// > and `concat` are fine, since they don't look at the elements.

use aiken/crypto.{VerificationKeyHash}
use bonsai/types.{AssetClass}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, Lovelace, PolicyId}

/// Share token base units
pub type Shares =
  Int

/// Milliseconds
pub type POSIXTime =
  Int

/// Encoded like the ledger's values
pub type Value =
  Pairs<PolicyId, Pairs<AssetName, Int>>

/// `den` is always positive
@list
pub type Rational {
  num: Int,
  den: Int,
}

// ## Params

/// The vault's configuration. The admin can change any of it with `Update`.
///
/// `pools` is either `List<PoolConfig>`, or `List<Data>` for the scripts that
/// don't need to decode all of them.
@list
pub type ParamsDatum<pools> {
  admin_at: AssetClass,
  manager_at: AssetClass,
  scripts: ScriptRefs,
  // Fees
  treasury: Address,
  /// Share of the growth above the high-water mark
  perf_fee: Rational,
  /// Paid to the treasury for each settled order
  service_fee: Lovelace,
  min_order_fee: Lovelace,
  min_ada: Lovelace,
  min_deposit: Lovelace,
  // Strategy
  /// The index in this list identifies a pool in redeemers and in the state
  pools: pools,
  max_positions: Int,
  max_pending: Int,
  /// Fraction of `mark_nav` that can't be zapped into pools
  min_buffer: Rational,
  max_slippage: Rational,
  max_oracle_dev: Rational,
  /// Max overhead of a DEX order: batcher fee and deposit
  max_dex_fee: Lovelace,
  // Timing
  oracle_max_age: POSIXTime,
  max_range_width: POSIXTime,
  settle_window: POSIXTime,
  dex_order_ttl: POSIXTime,
  /// Inactivity of the manager after which anyone can `Escape` and `Collect`
  escape_timeout: POSIXTime,
  /// Where `Migrate` sends the holdings
  successor: Option<Address>,
  /// Blocks new deposits only
  paused: Bool,
}

@list
pub type ScriptRefs {
  state_address: Address,
  inbox_address: Address,
  shares_policy: PolicyId,
  order_policy: PolicyId,
  /// Who can cancel the DEX orders. `None` is a key of the manager.
  dex_owner: Option<Credential>,
}

/// Selects the adapter in `bonsai/v1/dex`. The order of the constructors is
/// permanent.
pub type DexId {
  MinswapV2
}

/// An ADA/`asset_b` pool
@list
pub type PoolConfig {
  dex: DexId,
  pool_nft: AssetClass,
  lp_asset: AssetClass,
  asset_b: AssetClass,
  /// NFT of the oracle that prices `asset_b` in lovelace
  oracle_feed: AssetClass,
  order_address: Address,
  /// Max fraction of `mark_nav`
  max_weight: Rational,
  /// Whether new capital is allowed. Liquidity can always be removed.
  active: Bool,
}

// ## State

pub type Phase {
  Open
  Settling
  Rebalancing
  Migrated
}

@list
pub type StateDatum {
  phase: Phase,
  /// Round of the new orders
  open_round: Int,
  /// Round of the latest `Mark`
  marked_round: Int,
  /// Includes the virtual dead shares, which were never minted
  total_shares: Shares,
  /// `mark_nav / mark_shares` is the price of the whole settlement
  mark_nav: Lovelace,
  mark_shares: Shares,
  mark_time: POSIXTime,
  /// Value of each position at the latest `Mark`, plus what was zapped into it
  /// since then. Empty while `Open`.
  mark_values: Pairs<Int, Lovelace>,
  /// High-water mark, in lovelace per share base unit
  hwm: Rational,
  pending: List<PendingDexOrder>,
  next_pending_id: Int,
  /// Time of the latest transition by the manager
  last_activity: POSIXTime,
}

pub type DexOrderKind {
  ZapIn
  RemoveLiquidity
  SwapToAda
}

@list
pub type PendingDexOrder {
  pid: Int,
  pool_idx: Int,
  kind: DexOrderKind,
  sent: Value,
  min_return: Value,
  expires_at: POSIXTime,
}

// ## Inbox

pub type InboxDatum {
  OrderDatum(Order)
  /// Something coming back from a DEX, for the pending order with that `pid`
  ReturnDatum(Int)
}

pub type Action {
  Deposit(Lovelace)
  Withdraw(Shares)
}

@list
pub type Order {
  /// Who can cancel
  owner: VerificationKeyHash,
  /// Where the payout goes
  src: Address,
  action: Action,
  order_fee: Lovelace,
  round: Int,
  /// In shares for a deposit, and in lovelace for a withdrawal
  min_out: Int,
}

// ## Redeemers
//
// Lists of inputs and outputs must be in ascending order of their index. See
// `bonsai/v1/common`.

pub type StateRedeemer {
  /// Takes the NAV, and charges the performance fee. One valuation for each LP
  /// token in the state, in the order of its value.
  Mark { valuations: List<PoolValuation>, treasury_out: Int }
  /// Fills orders at the price of the latest `Mark`
  Settle { fills: List<Fill>, treasury_out: Int }
  EndSettle
  /// Sends orders to DEXes
  Rebalance { dex_orders: List<DexOrderOut> }
  /// Takes in what the DEXes returned
  Collect { absorbs: List<Absorb> }
  OpenRound
  /// Exit with a share of the holdings when the manager is gone
  Escape { shares: Shares, payout_out: Int }
  /// Moves all the holdings to the successor
  Migrate { successor_out: Int }
}

@list
pub type PoolValuation {
  pool_idx: Int,
  pool_ref: Int,
  oracle_ref: Int,
  value: Lovelace,
}

@list
pub type Fill {
  order_in: Int,
  payout_out: Int,
  /// The order can't be filled at this price, and is returned
  refund: Bool,
}

@list
pub type DexOrderOut {
  out_idx: Int,
  pool_idx: Int,
  pool_ref: Int,
  oracle_ref: Int,
  kind: DexOrderKind,
}

@list
pub type Absorb {
  in_idx: Int,
  /// The pending order that this completes, or `None` for a donation
  matches: Option<Int>,
}

pub type InboxRedeemer {
  Forward
  Cancel
  AdminSweep
}

pub type ParamsRedeemer {
  Update
}

pub type DexOwnerRedeemer {
  CancelToInbox
}
