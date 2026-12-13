//// The pools, the oracles and the wallets of the worked example.

use aiken/collection/list
use aiken/interval.{Interval}
use bonsai/types.{AssetClass}
use bonsai/v1/datums.{MinswapV2, POSIXTime, PoolConfig, Rational}
use bonsai/v1/oracle.{OracleView}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{Assets, Lovelace}
use cardano/transaction.{Input, Output}
use minswap/types.{Asset, PoolDatum} as minswap
use tests/fixtures.{input, output, output_with, value}

// ## Assets

pub const admin_at: AssetClass =
  (#"13131313131313131313131313131313131313131313131313131313", "admin")

pub const manager_at: AssetClass =
  (#"13131313131313131313131313131313131313131313131313131313", "manager")

/// Minswap has the same for all the pools
pub const pool_nft: AssetClass =
  (#"15151515151515151515151515151515151515151515151515151515", "MSP")

pub const lp_x: AssetClass =
  (#"15151515151515151515151515151515151515151515151515151515", "X")

pub const lp_y: AssetClass =
  (#"15151515151515151515151515151515151515151515151515151515", "Y")

pub const token_x: AssetClass =
  (#"16161616161616161616161616161616161616161616161616161616", "X")

pub const token_y: AssetClass =
  (#"17171717171717171717171717171717171717171717171717171717", "Y")

pub const feed_x: AssetClass =
  (#"18181818181818181818181818181818181818181818181818181818", "X")

pub const feed_y: AssetClass =
  (#"18181818181818181818181818181818181818181818181818181818", "Y")

// ## Addresses

pub const params_address: Address =
  address.from_script(
    #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
  )

pub const dex_orders_x: Address =
  address.from_script(
    #"c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4",
  )

pub const dex_orders_y: Address =
  address.from_script(
    #"c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5",
  )

pub const dex_owner: Credential =
  Script(#"c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6")

pub const external: Address =
  address.from_script(
    #"c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7",
  )

pub const alice_key =
  #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"

pub const bob_key = #"d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2"

pub const carol_key =
  #"d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5"

pub const manager_key =
  #"d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6d6"

pub const treasury_key =
  #"d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7"

pub fn wallet(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

// ## Pools and oracles

pub fn pool_x() -> PoolConfig {
  PoolConfig {
    dex: MinswapV2,
    pool_nft,
    lp_asset: lp_x,
    asset_b: token_x,
    oracle_feed: feed_x,
    order_address: dex_orders_x,
    max_weight: Rational(60, 100),
    active: True,
  }
}

pub fn pool_y() -> PoolConfig {
  PoolConfig {
    dex: MinswapV2,
    pool_nft,
    lp_asset: lp_y,
    asset_b: token_y,
    oracle_feed: feed_y,
    order_address: dex_orders_y,
    max_weight: Rational(60, 100),
    active: True,
  }
}

pub fn to_asset(asset: AssetClass) -> Asset {
  Asset { policy_id: asset.1st, asset_name: asset.2nd }
}

pub fn pool_datum(
  asset_b: AssetClass,
  reserve_a: Lovelace,
  reserve_b: Int,
  lp_supply: Int,
) -> PoolDatum {
  PoolDatum {
    pool_batching_stake_credential: "batching",
    asset_a: Asset { policy_id: "", asset_name: "" },
    asset_b: to_asset(asset_b),
    total_liquidity: lp_supply,
    reserve_a,
    reserve_b,
    base_fee_a_numerator: 30,
    base_fee_b_numerator: 30,
    fee_sharing_numerator_opt: Some(1666),
    allow_dynamic_fee: False,
  }
}

/// The value also has the protocol's fees, and the LP tokens that aren't in circulation
pub fn pool_output(
  nft: AssetClass,
  asset_b: AssetClass,
  lp_asset: AssetClass,
  reserve_a: Lovelace,
  reserve_b: Int,
  lp_supply: Int,
) -> Output {
  output_with(
    external,
    value(
      reserve_a + 4_500_000,
      [
        (nft, 1),
        (asset_b, reserve_b + 1_000),
        (lp_asset, 9_223_372_036_854_775_807 - lp_supply),
      ],
    ),
    pool_datum(asset_b, reserve_a, reserve_b, lp_supply),
  )
}

pub fn pool_x_ref() -> Input {
  input(
    91,
    pool_output(
      pool_nft,
      token_x,
      lp_x,
      2_000_000_000_000,
      8_000_000_000_000,
      3_900_000_000_000,
    ),
  )
}

pub fn pool_y_ref() -> Input {
  input(
    93,
    pool_output(
      pool_nft,
      token_y,
      lp_y,
      400_000_000_000,
      40_000_000_000,
      125_000_000_000,
    ),
  )
}

pub fn oracle_ref(
  index: Int,
  feed: AssetClass,
  price: Rational,
  timestamp: POSIXTime,
) -> Input {
  input(
    index,
    output_with(
      external,
      value(2_000_000, [(feed, 1)]),
      OracleView { price, timestamp },
    ),
  )
}

// ## Transactions

/// Time of the settlement
pub const t1 = 1_700_000_000_000

pub fn tokens_only(asset: AssetClass, quantity: Int) -> Assets {
  assets.from_asset(asset.1st, asset.2nd, quantity)
}

pub fn manager_input() -> Input {
  input(80, output(wallet(manager_key), value(50_000_000, [(manager_at, 1)])))
}

pub fn admin_input() -> Input {
  input(81, output(wallet(manager_key), value(50_000_000, [(admin_at, 1)])))
}

pub fn fee_input(key: ByteArray) -> Input {
  input(82, output(wallet(key), value(50_000_000, [])))
}

/// One minute from `now`
pub fn range(now: POSIXTime) -> Interval {
  interval.between(now, now + 60_000)
}

pub fn replace(items: List<a>, index: Int, item: a) -> List<a> {
  list.indexed_map(
    items,
    fn(i, other) {
      if i == index {
        item
      } else {
        other
      }
    },
  )
}
