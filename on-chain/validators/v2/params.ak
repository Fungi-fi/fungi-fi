use aiken/collection/list
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{find_thread, find_thread_output, holds} as v1_common
use bonsai/v1/datums.{PoolConfig, Rational} as v1_datums
use bonsai/v2/datums.{ParamsDatum}
use cardano/transaction.{OutputReference, Transaction}

/// Bounds the cost of valuing the vault, see the README.
pub const max_pools = 10

/// Holds the vault's configuration. The admin can change any of it, at any time, which
/// includes the scripts that control the vault.
///
/// The checks on the new datum don't limit the admin: they prevent a mistake from
/// breaking the vault.
validator params(params_st: AssetClass) {
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    _own_ref: OutputReference,
    tx: Transaction,
  ) {
    let input = find_thread(tx.inputs, params_st).output
    let output = find_thread_output(tx.outputs, params_st)

    // Only decodes what is needed from the previous datum, so that the rest of it can
    // always be repaired.
    expect [_, admin_at, ..]: List<Data> = inline_datum(input.datum)
    expect admin_at: AssetClass = admin_at

    expect config: ParamsDatum<List<PoolConfig>> = inline_datum(output.datum)
    and {
      holds(tx.inputs, admin_at)?,
      (output.address == input.address)?,
      is_fraction(config.perf_fee)?,
      is_fraction(config.min_buffer)?,
      is_fraction(config.max_slippage)?,
      is_fraction(config.max_oracle_dev)?,
      (config.max_dex_fee >= 0)?,
      (config.oracle_max_age >= 0)?,
      (config.max_range_width >= 0)?,
      (config.escape_timeout >= 0)?,
      (list.length(config.pools) <= max_pools)?,
      are_well_formed(config.pools)?,
    }
  }

  else(_) {
    fail
  }
}

fn is_fraction(value: Rational) -> Bool {
  value.den > 0 && value.num >= 0 && value.num <= value.den
}

fn are_well_formed(pools: List<PoolConfig>) -> Bool {
  when pools is {
    [] -> True
    [pool, ..rest] -> is_fraction(pool.max_weight) && are_well_formed(rest)
  }
}
