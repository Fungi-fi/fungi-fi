//// Maths of the vault. See §6 of `validatorSpecs.md`.
////
//// Square roots and divisions are computed off-chain, and checked here with
//// integer multiplications. For a pool with reserves `ra` (lovelace) and `rb`, and
//// `l` LP tokens, when the oracle's price is `p`, the fair value of `h` LP tokens
//// is `2 * sqrt(ra * rb * p) * h / l`.

use bonsai/v1/datums.{Rational, Shares}
use bonsai/v1/dex.{PoolView}
use cardano/assets.{Lovelace}

/// Whether `value` is the fair value of `lp` tokens, rounded down.
pub fn is_fair_value(
  value: Lovelace,
  lp: Int,
  pool: PoolView,
  price: Rational,
) -> Bool {
  let PoolView { reserve_a, reserve_b, lp_supply } = pool
  let unit = price.den * lp_supply * lp_supply
  let square = 4 * reserve_a * reserve_b * price.num * lp * lp
  and {
    value >= 0,
    value * value * unit <= square,
    square < ( value + 1 ) * ( value + 1 ) * unit,
  }
}

/// Whether the pool's spot price is close enough to the oracle's.
pub fn is_near_oracle(
  pool: PoolView,
  price: Rational,
  max_deviation: Rational,
) -> Bool {
  let spot = pool.reserve_a * price.den
  let oracle = pool.reserve_b * price.num
  let deviation = if spot > oracle {
    spot - oracle
  } else {
    oracle - spot
  }
  deviation * max_deviation.den <= max_deviation.num * oracle
}

/// Whether `min_lp` is at least the fair amount of LP tokens for `lovelace`, minus
/// the slippage.
pub fn is_min_lp(
  min_lp: Int,
  lovelace: Lovelace,
  pool: PoolView,
  price: Rational,
  max_slippage: Rational,
) -> Bool {
  let PoolView { reserve_a, reserve_b, lp_supply } = pool
  let kept = lovelace * lp_supply * ( max_slippage.den - max_slippage.num )
  let min = min_lp * max_slippage.den
  and {
    min_lp >= 0,
    min * min * 4 * reserve_a * reserve_b * price.num >= kept * kept * price.den,
  }
}

/// Whether `min_out` is at least `lp`'s share of a reserve, minus the slippage.
pub fn is_min_removed(
  min_out: Int,
  lp: Int,
  reserve: Int,
  lp_supply: Int,
  max_slippage: Rational,
) -> Bool {
  min_out * lp_supply * max_slippage.den >= lp * reserve * (
    max_slippage.den - max_slippage.num
  )
}

/// Whether `min_out` is at least the fair value of `lp` tokens, minus the slippage. The
/// opposite of `is_min_lp`.
pub fn is_min_zapped_out(
  min_out: Lovelace,
  lp: Int,
  pool: PoolView,
  price: Rational,
  max_slippage: Rational,
) -> Bool {
  let PoolView { reserve_a, reserve_b, lp_supply } = pool
  let kept = lp * ( max_slippage.den - max_slippage.num )
  let min = min_out * max_slippage.den * lp_supply
  and {
    min_out >= 0,
    min * min * price.den >= 4 * reserve_a * reserve_b * price.num * kept * kept,
  }
}

/// Whether `min_out` is at least the value of `amount` at the oracle's price, minus
/// the slippage.
pub fn is_min_swapped(
  min_out: Lovelace,
  amount: Int,
  price: Rational,
  max_slippage: Rational,
) -> Bool {
  min_out * price.den * max_slippage.den >= amount * price.num * (
    max_slippage.den - max_slippage.num
  )
}

/// `part <= fraction * total`
pub fn is_within(part: Int, fraction: Rational, total: Int) -> Bool {
  part * fraction.den <= fraction.num * total
}

/// Whether the price per share is above the high-water mark.
pub fn is_above_hwm(nav: Lovelace, shares: Shares, hwm: Rational) -> Bool {
  nav * hwm.den > hwm.num * shares
}

/// New shares that are worth `perf_fee` of the growth above the high-water mark,
/// once minted.
pub fn perf_fee_shares(
  nav: Lovelace,
  shares: Shares,
  hwm: Rational,
  perf_fee: Rational,
) -> Shares {
  // The fee in lovelace is `fee / unit`
  let unit = hwm.den * perf_fee.den
  let fee = ( nav * hwm.den - hwm.num * shares ) * perf_fee.num
  fee * shares / ( nav * unit - fee )
}

/// Shares for a deposit, rounded down
pub fn to_shares(
  lovelace: Lovelace,
  mark_nav: Lovelace,
  mark_shares: Shares,
) -> Shares {
  lovelace * mark_shares / mark_nav
}

/// Lovelace for a withdrawal, rounded down
pub fn to_lovelace(
  shares: Shares,
  mark_nav: Lovelace,
  mark_shares: Shares,
) -> Lovelace {
  shares * mark_nav / mark_shares
}
