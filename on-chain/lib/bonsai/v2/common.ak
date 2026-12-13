//// Rules that apply across the scripts.

use aiken/collection/list
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{pool_at, quantity}
use bonsai/v1/datums.{POSIXTime, PoolConfig, Rational} as v1_datums
use bonsai/v1/dex.{PoolView}
use bonsai/v1/nav
use bonsai/v1/oracle
use bonsai/v2/datums.{ParamsDatum}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{Input, Output}

pub type Params =
  ParamsDatum<List<Data>>

/// The output at an index of the inputs, which must hold a token. This is how the
/// scripts find the vault and the params.
pub fn holder_at(inputs: List<Input>, index: Int, token: AssetClass) -> Output {
  let output = list.expect_at(inputs, index).output
  expect (quantity(output.value, token) > 0)?
  output
}

/// Whether the input at an index holds a token. This is how the admin and the manager
/// sign.
pub fn holds_at(inputs: List<Input>, index: Int, token: AssetClass) -> Bool {
  quantity(list.expect_at(inputs, index).output.value, token) > 0
}

/// The pools are left undecoded, because most transactions only need a few.
pub fn params_at(
  reference_inputs: List<Input>,
  index: Int,
  params_st: AssetClass,
) -> Params {
  expect params: ParamsDatum<List<Data>> = inline_datum(
    holder_at(reference_inputs, index, params_st).datum,
  )
  params
}

/// The reserves of a pool, and the price of its asset. The oracle must be recent, and
/// the pool must be close to it.
pub fn price_pool(
  params: Params,
  reference_inputs: List<Input>,
  pool_idx: Int,
  pool_ref: Int,
  oracle_ref: Int,
  now: POSIXTime,
  return: fn(PoolConfig, PoolView, Rational) -> Bool,
) -> Bool {
  let pool = pool_at(params.pools, pool_idx)
  let view = dex.read_pool(
    pool,
    list.expect_at(reference_inputs, pool_ref).output,
  )
  let price = oracle.read_price(
    list.expect_at(reference_inputs, oracle_ref).output,
    pool.oracle_feed,
    now - params.oracle_max_age,
  )
  expect nav.is_near_oracle(view, price, params.max_oracle_dev)?
  return(pool, view, price)
}

/// Scripts that run by withdrawing have to be registered once. They can't be
/// unregistered, since that would disable them.
pub fn is_registration(certificate: Certificate) -> Bool {
  when certificate is {
    RegisterCredential { .. } -> True
    _ -> False
  }
}
