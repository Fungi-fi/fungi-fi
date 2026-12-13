//// The performance fee: a share of the earnings, paid when liquidity is turned back
//// into Ada.
////
//// The vault remembers what it paid for everything that isn't Ada, its `cost`.
//// Anything that this is worth above that are earnings, whatever the pool. The fee
//// on them is:
////
//// - **set aside** by `settle`, so that those who leave also pay for their part, and
////   those who join don't pay for what others earned
//// - **paid** by `rebalance`, in proportion to what is sold
////
//// Paying it doesn't change the price of a share: less is set aside afterwards.

use bonsai/v1/datums.{Rational}
use cardano/assets.{Lovelace}

/// Fee on the earnings that weren't realised yet, rounded up.
pub fn unrealised(
  invested: Lovelace,
  cost: Lovelace,
  perf_fee: Rational,
) -> Lovelace {
  if invested > cost {
    let Rational { num, den } = perf_fee
    ( ( invested - cost ) * num + den - 1 ) / den
  } else {
    0
  }
}

/// Updates what is invested, and its cost, after trading. `received` is the Ada that
/// came back from the DEXes minus what was sent to them, so it's negative when adding
/// liquidity.
///
/// Returns the fee, what is invested, and its cost.
pub fn realise(
  invested: Lovelace,
  cost: Lovelace,
  received: Lovelace,
  perf_fee: Rational,
) -> (Lovelace, Lovelace, Lovelace) {
  if received <= 0 {
    (0, invested - received, cost - received)
  } else {
    let sold = if received < invested {
      received
    } else {
      invested
    }
    let earnings = if invested > cost && invested > 0 {
      sold * ( invested - cost ) / invested
    } else {
      // Losses stay in the cost, until they're recovered
      0
    }
    (
      earnings * perf_fee.num / perf_fee.den,
      invested - sold,
      cost - received + earnings,
    )
  }
}
