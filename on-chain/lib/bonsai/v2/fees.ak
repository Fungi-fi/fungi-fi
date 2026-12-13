//// The performance fee: a share of the earnings, paid when liquidity is turned back
//// into Ada.
////
//// The vault remembers what it paid for everything that isn't Ada, its `cost`.
//// Anything that this is worth above that are earnings, whatever the pool. The fee
//// on them is:
////
//// - **set aside** by `settle`, so that those who leave also pay for their part, and
////   those who join don't pay for what others earned
//// - **paid** by `rebalance`, in proportion to what is sold. The earnings are those at
////   that time: what was received for real, and what remains at today's prices. The
////   value at the latest `settle` doesn't count, since it can be gone by then.
////
//// Paying it doesn't change the price of a share: less is set aside afterwards. Not
//// paying it doesn't either: the earnings stay in the cost, which is lower by all that
//// was received, for a later sale.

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

/// The fee for trading, and the new cost. `received` is the Ada that came back from the
/// DEXes minus what was sent to them, so it's negative when adding liquidity.
/// `remaining` is what everything else is worth now.
pub fn realise(
  remaining: Lovelace,
  cost: Lovelace,
  received: Lovelace,
  perf_fee: Rational,
) -> (Lovelace, Lovelace) {
  let total = remaining + received
  if received > 0 && total > cost {
    let earnings = received * ( total - cost ) / total
    (earnings * perf_fee.num / perf_fee.den, cost - received + earnings)
  } else {
    // Losses stay in the cost, until they're recovered
    (0, cost - received)
  }
}
