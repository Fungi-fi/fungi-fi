//// Adapter for the price oracle.
////
//// > [!CAUTION]
//// > **This is a placeholder format, not an actual oracle.** Before deploying,
//// > replace `OracleView` with the actual datum of the chosen provider.

use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{quantity}
use bonsai/v1/datums.{POSIXTime, Rational}
use cardano/transaction.{Output}

@list
pub type OracleView {
  /// Lovelace per base unit of the asset
  price: Rational,
  timestamp: POSIXTime,
}

/// The price of a feed, which must not be older than `oldest`.
pub fn read_price(
  output: Output,
  feed: AssetClass,
  oldest: POSIXTime,
) -> Rational {
  expect quantity(output.value, feed) > 0
  expect OracleView { price, timestamp }: OracleView = inline_datum(
    output.datum,
  )
  expect (timestamp >= oldest)?
  expect price.num > 0 && price.den > 0
  price
}
