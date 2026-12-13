//// Maths of the vault, with the numbers of the worked example and at the boundaries.

use enoki/v1/datums.{Rational}
use enoki/v1/dex.{PoolView}
use enoki/v1/nav

const pool: PoolView =
  PoolView {
    reserve_a: 2_000_000_000_000,
    reserve_b: 8_000_000_000_000,
    lp_supply: 3_900_000_000_000,
  }

const price: Rational = Rational(1, 4)

test fair_value_is_exact() {
  and {
    nav.is_fair_value(40_000_000_000, 39_000_000_000, pool, price),
    !nav.is_fair_value(39_999_999_999, 39_000_000_000, pool, price),
    !nav.is_fair_value(40_000_000_001, 39_000_000_000, pool, price),
    !nav.is_fair_value(-40_000_000_000, 39_000_000_000, pool, price),
  }
}

/// 2 * sqrt(3 * 5 * 7 / 2) * 11 / 13 = 12.26..
test fair_value_rounds_down() {
  let pool = PoolView { reserve_a: 3, reserve_b: 5, lp_supply: 13 }
  let price = Rational(7, 2)
  and {
    nav.is_fair_value(12, 11, pool, price),
    !nav.is_fair_value(11, 11, pool, price),
    !nav.is_fair_value(13, 11, pool, price),
  }
}

/// 2 / 100
test fair_value_of_dust() {
  let pool = PoolView { reserve_a: 1, reserve_b: 1, lp_supply: 100 }
  nav.is_fair_value(0, 1, pool, Rational(1, 1))
}

/// Swapping without fees keeps the product of the reserves
test fair_value_ignores_the_spot_price() {
  let pool = PoolView {
    ..pool,
    reserve_a: 8_000_000_000_000,
    reserve_b: 2_000_000_000_000,
  }
  nav.is_fair_value(40_000_000_000, 39_000_000_000, pool, price)
}

test deviation() {
  let near = fn(reserve_a) {
    nav.is_near_oracle(
      PoolView { reserve_a, reserve_b: 4_000, lp_supply: 1 },
      price,
      Rational(2, 100),
    )
  }
  and {
    near(1_000),
    near(980),
    near(1_020),
    !near(979),
    !near(1_021),
  }
}

test min_lp() {
  let is_min = fn(min_lp) {
    nav.is_min_lp(min_lp, 1_000_000_000, pool, price, Rational(1, 100))
  }
  and {
    is_min(965_250_000),
    is_min(965_250_001),
    !is_min(965_249_999),
    !is_min(-965_250_000),
  }
}

test min_lp_with_full_slippage() {
  nav.is_min_lp(0, 1_000_000_000, pool, price, Rational(1, 1))
}

test min_removed() {
  let is_min = fn(min) {
    nav.is_min_removed(
      min,
      975_000_000,
      pool.reserve_a,
      pool.lp_supply,
      Rational(1, 100),
    )
  }
  is_min(495_000_000) && !is_min(494_999_999)
}

test min_swapped() {
  let is_min = fn(min) {
    nav.is_min_swapped(min, 4_000_000, price, Rational(1, 100))
  }
  is_min(990_000) && !is_min(989_999)
}

test perf_fee() {
  let hwm = Rational(13, 10)
  and {
    nav.is_above_hwm(70_000_000_000, 50_000_000_000, hwm),
    !nav.is_above_hwm(65_000_000_000, 50_000_000_000, hwm),
    nav.perf_fee_shares(70_000_000_000, 50_000_000_000, hwm, Rational(1, 10)) == 359_712_230,
  }
}

test settlement() {
  let total = 70_000_000_000
  let shares = 50_359_712_230
  and {
    nav.to_shares(1_000_000_000, total, shares) == 719_424_460,
    nav.to_shares(200_000_000, total, shares) == 143_884_892,
    nav.to_lovelace(2_000_000_000, total, shares) == 2_780_000_000,
  }
}
