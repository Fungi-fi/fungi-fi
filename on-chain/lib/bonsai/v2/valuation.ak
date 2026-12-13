//// What the vault holds, at today's prices. For `settle`, and for `rebalance` when it
//// pays the performance fee.

use bonsai/types.{AssetClass}
use bonsai/v1/datums.{POSIXTime} as v1_datums
use bonsai/v1/nav
use bonsai/v2/common.{Params, price_pool}
use bonsai/v2/datums.{Valuation}
use cardano/assets.{AssetName, Lovelace, PolicyId}
use cardano/transaction.{Input}

/// Every asset that is held must be valued, in the order of the vault's value. Returns
/// the lovelace, and the value of everything else.
pub fn value_holdings(
  holdings: List<(PolicyId, AssetName, Int)>,
  valuations: List<Valuation>,
  lovelace: Lovelace,
  invested: Lovelace,
  vault_st: AssetClass,
  params: Params,
  reference_inputs: List<Input>,
  now: POSIXTime,
  return: fn(Lovelace, Lovelace) -> Bool,
) -> Bool {
  when holdings is {
    [] -> {
      expect (valuations == [])?
      return(lovelace, invested)
    }
    [(policy_id, asset_name, amount), ..rest] ->
      if policy_id == assets.ada_policy_id {
        value_holdings(
          rest,
          valuations,
          amount,
          invested,
          vault_st,
          params,
          reference_inputs,
          now,
          return,
        )
      } else if (policy_id, asset_name) == vault_st {
        value_holdings(
          rest,
          valuations,
          lovelace,
          invested,
          vault_st,
          params,
          reference_inputs,
          now,
          return,
        )
      } else {
        expect  
            [Valuation { pool_idx, pool_ref, oracle_ref, value }, ..valuations]
          = valuations
        let pool, view, price <- price_pool(
          params,
          reference_inputs,
          pool_idx,
          pool_ref,
          oracle_ref,
          now,
        )
        let asset = (policy_id, asset_name)
        let value = if asset == pool.lp_asset {
          expect nav.is_fair_value(value, amount, view, price)?
          value
        } else {
          // Left from removing liquidity, and not swapped yet
          expect (asset == pool.asset_b)?
          amount * price.num / price.den
        }
        value_holdings(
          rest,
          valuations,
          lovelace,
          invested + value,
          vault_st,
          params,
          reference_inputs,
          now,
          return,
        )
      }
  }
}
