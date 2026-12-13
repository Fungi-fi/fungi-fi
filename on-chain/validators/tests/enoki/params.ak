use bonsai/v1/datums.{PoolConfig, Rational} as v1_datums
use bonsai/v2/datums.{ParamsDatum}
use cardano/transaction.{Output, Transaction, placeholder}
use enoki/params as validators
use tests/enoki/example.{other_hash, params, params_output}
use tests/fixtures.{input, misnamed, output, output_with, params_st, ref, value}
use tests/v1/example.{
  admin_at, admin_input, external, manager_key, pool_x, pool_y, wallet,
} as v1

fn as_data(data: Data) -> Data {
  data
}

fn run(before: Output, after: Output) -> Bool {
  validators.params.spend(
    params_st,
    None,
    Void,
    ref(0),
    Transaction {
      ..placeholder,
      inputs: [input(0, before), admin_input()],
      outputs: [after],
    },
  )
}

fn update(config: ParamsDatum<List<PoolConfig>>) -> Bool {
  run(params_output(params()), params_output(config))
}

/// Everything can change at once
test changes_everything() {
  update(
    ParamsDatum {
      actions: [other_hash],
      admin_at: misnamed(admin_at),
      manager_at: misnamed(admin_at),
      treasury: external,
      dex_owner: None,
      perf_fee: Rational(1, 1),
      pools: [pool_y()],
      min_buffer: Rational(0, 1),
      max_slippage: Rational(1, 1),
      max_oracle_dev: Rational(0, 1),
      max_dex_fee: 0,
      oracle_max_age: 0,
      max_range_width: 0,
      escape_timeout: 0,
      paused: True,
    },
  )
}

test not_signed_by_admin() fail {
  validators.params.spend(
    params_st,
    None,
    Void,
    ref(0),
    Transaction {
      ..placeholder,
      inputs: [
        input(0, params_output(params())),
        input(1, output(wallet(manager_key), value(5_000_000, []))),
      ],
      outputs: [params_output(params())],
    },
  )
}

/// The new admin can't let themselves in
test signed_by_the_new_admin() fail {
  run(
    params_output(ParamsDatum { ..params(), admin_at: misnamed(admin_at) }),
    params_output(params()),
  )
}

/// Only the admin's token is needed from the previous datum
test repairs_broken_params() {
  let broken: Data = [as_data(#""), as_data(admin_at)]
  run(params_output(broken), params_output(params()))
}

test moves_the_params() fail {
  let datum: Data = params()
  run(
    params_output(params()),
    output_with(external, value(5_000_000, [(params_st, 1)]), datum),
  )
}

test loses_the_token() fail {
  let datum: Data = params()
  let before = params_output(params())
  run(before, output_with(before.address, value(5_000_000, []), datum))
}

test unreadable_datum() fail {
  let datum: Data = [as_data(#""), as_data(admin_at)]
  run(params_output(params()), params_output(datum))
}

test negative_perf_fee() fail {
  update(ParamsDatum { ..params(), perf_fee: Rational(-1, 10) })
}

test perf_fee_over_1() fail {
  update(ParamsDatum { ..params(), perf_fee: Rational(11, 10) })
}

test zero_denominator() fail {
  update(ParamsDatum { ..params(), perf_fee: Rational(0, 0) })
}

test invalid_min_buffer() fail {
  update(ParamsDatum { ..params(), min_buffer: Rational(2, 1) })
}

test invalid_max_slippage() fail {
  update(ParamsDatum { ..params(), max_slippage: Rational(2, 1) })
}

test invalid_max_oracle_dev() fail {
  update(ParamsDatum { ..params(), max_oracle_dev: Rational(2, 1) })
}

test negative_max_dex_fee() fail {
  update(ParamsDatum { ..params(), max_dex_fee: -1 })
}

test negative_oracle_max_age() fail {
  update(ParamsDatum { ..params(), oracle_max_age: -1 })
}

test negative_max_range_width() fail {
  update(ParamsDatum { ..params(), max_range_width: -1 })
}

test negative_escape_timeout() fail {
  update(ParamsDatum { ..params(), escape_timeout: -1 })
}

fn many(count: Int) -> List<PoolConfig> {
  if count == 0 {
    []
  } else {
    [pool_x(), ..many(count - 1)]
  }
}

test max_pools() {
  update(ParamsDatum { ..params(), pools: many(10) })
}

test too_many_pools() fail {
  update(ParamsDatum { ..params(), pools: many(11) })
}

test invalid_max_weight() fail {
  update(
    ParamsDatum {
      ..params(),
      pools: [pool_x(), PoolConfig { ..pool_y(), max_weight: Rational(2, 1) }],
    },
  )
}
