//// Adapters for the DEXes: what the vault needs to know of their datums.
////
//// An adapter must **fail** for anything that it doesn't fully understand: fields
//// of an order that could redirect or change what is received must be checked, and
//// not ignored.

use aiken/math
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{quantity}
use bonsai/v1/datums.{DexId, MinswapV2, PoolConfig}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Lovelace, ada_asset_name, ada_policy_id}
use cardano/transaction.{Output}
use minswap/types.{
  Asset, DAOSpecificAmount, Deposit, EODNoDatum, OAMSignature, OAMWithdrawScript,
  OrderDatum, PoolDatum, SpecificAmount, SwapExactIn, Withdraw, ZapOut,
} as minswap

pub type PoolView {
  reserve_a: Lovelace,
  reserve_b: Int,
  lp_supply: Int,
}

/// Everything that the order returns, filled or not, goes to `destination` without any
/// datum.
pub type DexOrderView {
  /// Who can cancel the order
  owner: Credential,
  destination: Address,
  /// Of the pool that it trades with
  lp_asset: AssetClass,
  step: DexStep,
  /// The most that can be taken from what the order holds, besides what is traded
  batcher_fee: Lovelace,
}

/// `amount` is what is actually traded, i.e. without any fee or deposit.
pub type DexStep {
  StepZapIn { amount: Lovelace, min_lp: Int }
  StepRemove { amount: Int, min_a: Lovelace, min_b: Int }
  StepSwap { amount: Int, min_out_ada: Lovelace }
  /// Liquidity for Ada only: removes it, and swaps the other asset in the same order
  StepZapOut { amount: Int, min_out_ada: Lovelace }
}

/// Fails unless the output is the pool of this configuration, for its assets.
pub fn read_pool(pool: PoolConfig, output: Output) -> PoolView {
  expect quantity(output.value, pool.pool_nft) > 0
  let MinswapV2 = pool.dex
  let view = read_minswap_pool(pool, output)
  expect and {
      view.reserve_a > 0,
      view.reserve_b > 0,
      view.lp_supply > 0,
    }
  view
}

/// This doesn't check the pool, since orders for all of them can be at the same address.
/// `rebalance` does, with `lp_asset`.
pub fn read_order(dex: DexId, output: Output) -> DexOrderView {
  let MinswapV2 = dex
  read_minswap_order(output)
}

// ## Minswap V2

/// All the pools have the same NFT, and only one can exist for a pair of assets.
fn read_minswap_pool(pool: PoolConfig, output: Output) -> PoolView {
  expect  
      PoolDatum { asset_a, asset_b, total_liquidity, reserve_a, reserve_b, .. }: PoolDatum
    = inline_datum(output.datum)
  expect asset_a == Asset(ada_policy_id, ada_asset_name)
  expect to_asset_class(asset_b) == pool.asset_b
  // The datum doesn't have it, but every pool holds the LP tokens that aren't in
  // circulation. This catches a mistake in the params.
  expect quantity(output.value, pool.lp_asset) > 0
  PoolView { reserve_a, reserve_b, lp_supply: total_liquidity }
}

/// Decoding already rejects what `minswap/types` leaves out:
///
/// - **datums for what is returned.** The vault could never spend an output with the hash
///   of a datum that nobody knows.
/// - orders for all that the order holds, instead of a given amount
/// - a script that cancels in another way than by withdrawing
fn read_minswap_order(output: Output) -> DexOrderView {
  expect  
      OrderDatum {
        canceller,
        refund_receiver,
        refund_receiver_datum: EODNoDatum,
        success_receiver,
        success_receiver_datum: EODNoDatum,
        lp_asset,
        step,
        max_batcher_fee,
        expiry_setting_opt,
      }: OrderDatum
    = inline_datum(output.datum)
  expect refund_receiver == success_receiver

  let step = when step is {
    Deposit { deposit_amount_option, minimum_lp, .. } -> {
      let DAOSpecificAmount { deposit_amount_a, deposit_amount_b } = deposit_amount_option
      expect deposit_amount_b == 0
      StepZapIn { amount: deposit_amount_a, min_lp: minimum_lp }
    }
    Withdraw {
      withdrawal_amount_option: SpecificAmount(amount),
      minimum_asset_a,
      minimum_asset_b,
      ..
    } -> StepRemove { amount, min_a: minimum_asset_a, min_b: minimum_asset_b }
    SwapExactIn {
      a_to_b_direction,
      swap_amount_option: SpecificAmount(amount),
      minimum_receive,
      ..
    } -> {
      expect !a_to_b_direction
      StepSwap { amount, min_out_ada: minimum_receive }
    }
    ZapOut {
      a_to_b_direction,
      withdrawal_amount_option: SpecificAmount(amount),
      minimum_receive,
      ..
    } -> {
      expect !a_to_b_direction
      StepZapOut { amount, min_out_ada: minimum_receive }
    }
  }

  DexOrderView {
    owner: when canceller is {
      OAMSignature(hash) -> VerificationKey(hash)
      OAMWithdrawScript(hash) -> Script(hash)
    },
    destination: success_receiver,
    lp_asset: to_asset_class(lp_asset),
    step,
    // An order pays one or the other: the batcher that fills or kills it, or whoever
    // sends it back once it has expired. With a higher tip, what comes back might not
    // be enough to complete the order, and it would stay pending forever.
    batcher_fee: when expiry_setting_opt is {
      Some((_, max_tip)) -> math.max(max_tip, max_batcher_fee)
      None -> max_batcher_fee
    },
  }
}

fn to_asset_class(asset: Asset) -> AssetClass {
  (asset.policy_id, asset.asset_name)
}
