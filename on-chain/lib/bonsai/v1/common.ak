//// Rules that apply across the scripts. See §5.0 of `validatorSpecs.md`.

use aiken/collection/dict
use aiken/collection/list
use aiken/interval.{Finite, Interval}
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/datums.{
  POSIXTime, ParamsDatum, PendingDexOrder, PoolConfig, StateDatum, Value,
}
use cardano/address.{Credential}
use cardano/assets.{Assets, Lovelace, PolicyId}
use cardano/transaction.{Input, Output}

pub fn quantity(value: Assets, asset: AssetClass) -> Int {
  assets.quantity_of(value, asset.1st, asset.2nd)
}

/// Whether some input holds a token. This is how the admin and the manager sign.
pub fn holds(inputs: List<Input>, asset: AssetClass) -> Bool {
  list.any(inputs, fn(input) { quantity(input.output.value, asset) > 0 })
}

/// The input with a state thread token
pub fn find_thread(inputs: List<Input>, thread: AssetClass) -> Input {
  list.expect_find(
    inputs,
    fn(input) { quantity(input.output.value, thread) > 0 },
  )
}

pub fn find_thread_output(outputs: List<Output>, thread: AssetClass) -> Output {
  list.expect_find(outputs, fn(output) { quantity(output.value, thread) > 0 })
}

/// The pools are left undecoded, because most transitions only need a few.
pub fn find_params(
  reference_inputs: List<Input>,
  params_st: AssetClass,
) -> ParamsDatum<List<Data>> {
  let input = find_thread(reference_inputs, params_st)
  expect params: ParamsDatum<List<Data>> = inline_datum(input.output.datum)
  params
}

pub fn find_state(
  reference_inputs: List<Input>,
  state_st: AssetClass,
) -> StateDatum {
  let input = find_thread(reference_inputs, state_st)
  expect state: StateDatum = inline_datum(input.output.datum)
  state
}

pub fn pool_at(pools: List<Data>, index: Int) -> PoolConfig {
  expect pool: PoolConfig = list.expect_at(pools, index)
  pool
}

pub fn find_pending(
  pending: List<PendingDexOrder>,
  pid: Int,
) -> Option<PendingDexOrder> {
  when pending is {
    [] -> None
    [order, ..rest] ->
      if order.pid == pid {
        Some(order)
      } else {
        find_pending(rest, pid)
      }
  }
}

/// The bounds of the validity range, which can't be wider than `max_width`. The
/// lower bound is what the rules call "now".
pub fn time_range(
  range: Interval,
  max_width: POSIXTime,
) -> (POSIXTime, POSIXTime) {
  expect Finite(now) = range.lower_bound.bound_type
  expect Finite(until) = range.upper_bound.bound_type
  expect (until - now <= max_width)?
  (now, until)
}

pub fn has_credential(output: Output, credential: Credential) -> Bool {
  output.address.payment_credential == credential
}

/// Whether the mint of a policy is exactly `amount` tokens without a name.
pub fn mints(mint: Assets, policy_id: PolicyId, amount: Int) -> Bool {
  when mint |> assets.tokens(policy_id) |> dict.to_pairs is {
    [] -> amount == 0
    [Pair(asset_name, quantity)] -> asset_name == "" && quantity == amount
    _ -> False
  }
}

/// Whether `value` has at least everything in `required`, except that up to
/// `allowance` lovelace may be missing.
pub fn covers(value: Assets, required: Assets, allowance: Lovelace) -> Bool {
  assets.reduce(
    required,
    True,
    fn(policy_id, asset_name, quantity, is_covered) {
      let missing = if policy_id == assets.ada_policy_id {
        allowance
      } else {
        0
      }
      is_covered && assets.quantity_of(value, policy_id, asset_name) + missing >= quantity
    },
  )
}

pub fn to_value(value: Assets) -> Value {
  let data: Data = value
  expect value: Value = data
  value
}

/// Skips to the output at `index`, knowing that `outputs` starts at `from`.
///
/// Redeemers give indices in strictly ascending order, so that this never goes
/// back: that's cheap, and it guarantees that no output is counted twice.
pub fn skip_to(outputs: List<Output>, from: Int, index: Int) -> List<Output> {
  expect (index >= from)?
  list.drop(outputs, index - from)
}
