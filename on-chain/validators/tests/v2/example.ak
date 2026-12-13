//// A worked example, close to §8 of `validatorSpecs.md`, with a valid transaction for
//// each action. All the tests start from these.
////
//// The vault has 10,000 Ada, and liquidity worth 60,000 Ada that cost 45,000. The fee
//// on these earnings is 1,500, so the NAV is 68,500 Ada for 50,000 shares.

use bonsai/types.{AssetClass}
use bonsai/v1/common.{to_value} as v1_common
use bonsai/v1/datums.{POSIXTime, PoolConfig, Rational} as v1_datums
use bonsai/v1/dex.{DexStep, StepRemove, StepSwap, StepZapIn, StepZapOut}
use bonsai/v2/datums.{
  Action, Deposit, DexOrderOut, ExitRedeemer, Indices, Order, ParamsDatum,
  PendingOrder, RebalanceRedeemer, SettleRedeemer, Valuation, VaultDatum,
  Withdraw,
}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{Assets, Lovelace}
use cardano/transaction.{Input, Output, Transaction, placeholder}
use minswap/types.{
  DAOSpecificAmount, EODNoDatum, OAMWithdrawScript, OrderDatum, OrderStep,
  SpecificAmount, SwapExactIn, ZapOut,
} as minswap
use tests/fixtures.{input, output, output_with, params_st, state_st, value}
use tests/v1/example.{
  admin_at, alice_key, bob_key, carol_key, dex_orders_x, dex_orders_y, lp_x,
  lp_y, manager_at, manager_input, manager_key, oracle_ref, params_address,
  pool_x, pool_x_ref, pool_y, pool_y_ref, range, t1, token_x, token_y,
  tokens_only, treasury_key, wallet,
} as v1

pub const vault_st: AssetClass = state_st

// ## Scripts

pub const vault_hash =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

pub const settle_hash =
  #"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"

pub const rebalance_hash =
  #"e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3"

pub const exit_hash =
  #"e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4"

pub const order_hash =
  #"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"

pub const other_hash =
  #"e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6"

pub const dex_owner: Credential = v1.dex_owner

pub const vault: Address = address.from_script(vault_hash)

pub const orders: Address = address.from_script(order_hash)

pub const share: AssetClass = (vault_hash, "")

// ## Params

pub fn params() -> ParamsDatum<List<PoolConfig>> {
  ParamsDatum {
    actions: [settle_hash, rebalance_hash, exit_hash],
    admin_at,
    manager_at,
    treasury: wallet(treasury_key),
    dex_owner: Some(dex_owner),
    perf_fee: Rational(1, 10),
    pools: [pool_x(), pool_y()],
    min_buffer: Rational(10, 100),
    max_slippage: Rational(1, 100),
    max_oracle_dev: Rational(2, 100),
    max_dex_fee: 5_000_000,
    oracle_max_age: 600_000,
    max_range_width: 300_000,
    escape_timeout: 1_209_600_000,
    paused: False,
  }
}

pub fn params_output(datum: Data) -> Output {
  output_with(params_address, value(5_000_000, [(params_st, 1)]), datum)
}

pub fn params_ref(params: ParamsDatum<List<PoolConfig>>) -> Input {
  input(90, params_output(params))
}

/// Params, pool X, oracle X, pool Y, oracle Y
pub fn market_refs(now: POSIXTime) -> List<Input> {
  [
    params_ref(params()),
    pool_x_ref(),
    oracle_ref(92, v1.feed_x, Rational(1, 4), now - 120_000),
    pool_y_ref(),
    oracle_ref(94, v1.feed_y, Rational(10, 1), now - 90_000),
  ]
}

// ## Vault

pub fn vault_value(
  lovelace: Lovelace,
  others: List<(AssetClass, Int)>,
) -> Assets {
  value(lovelace, [(vault_st, 1), ..others])
}

pub fn vault_output(value: Assets, datum: VaultDatum) -> Output {
  output_with(vault, value, datum)
}

/// The vault is always spent from `ref(0)`
pub fn vault_input(value: Assets, datum: VaultDatum) -> Input {
  input(0, vault_output(value, datum))
}

pub const indices: Indices =
  Indices { params_ref: 0, vault_in: 0, vault_out: 0 }

/// Before settling. The NAV and the time are those of the previous time.
pub fn initial() -> VaultDatum {
  VaultDatum {
    total_shares: 50_000_000_000,
    nav: 65_000_000_000,
    invested: 58_000_000_000,
    cost: 45_000_000_000,
    pending: [],
    last_activity: t1 - 80_000_000,
  }
}

pub fn initial_value() -> Assets {
  vault_value(10_000_000_000, [(lp_x, 39_000_000_000), (lp_y, 3_125_000_000)])
}

/// 1,000 Ada in, and 2,740 out
pub fn settled() -> VaultDatum {
  VaultDatum {
    total_shares: 48_729_927_007,
    nav: 66_760_000_000,
    invested: 60_000_000_000,
    cost: 45_000_000_000,
    pending: [],
    last_activity: t1,
  }
}

pub fn settled_value() -> Assets {
  vault_value(8_260_000_000, [(lp_x, 39_000_000_000), (lp_y, 3_125_000_000)])
}

/// 1,000 Ada sent to pool Y, where 1 LP token is worth 6.4
pub fn sent() -> VaultDatum {
  VaultDatum {
    ..settled(),
    pending: [
      PendingOrder {
        sent: to_value(value(1_004_000_000, [])),
        min_return: to_value(tokens_only(lp_y, 154_687_500)),
      },
    ],
    last_activity: t1 + 600_000,
  }
}

pub fn sent_value() -> Assets {
  vault_value(7_256_000_000, [(lp_x, 39_000_000_000), (lp_y, 3_125_000_000)])
}

pub fn collected() -> VaultDatum {
  VaultDatum {
    ..settled(),
    invested: 61_002_000_000,
    cost: 46_002_000_000,
    last_activity: t1 + 1_200_000,
  }
}

pub fn collected_value() -> Assets {
  vault_value(7_258_000_000, [(lp_x, 39_000_000_000), (lp_y, 3_280_500_000)])
}

// ## Orders

pub fn order(key: ByteArray, action: Action, min_out: Int) -> Order {
  Order { owner: key, payout: wallet(key), action, fee: 300_000, min_out }
}

pub fn order_output(
  lovelace: Lovelace,
  funds: List<(AssetClass, Int)>,
  order: Order,
) -> Output {
  output_with(orders, value(lovelace, funds), order)
}

pub fn alice_order() -> Output {
  order_output(
    1_002_300_000,
    [],
    order(alice_key, Deposit(1_000_000_000), 729_927_007),
  )
}

pub fn bob_order() -> Output {
  order_output(
    2_300_000,
    [(share, 2_000_000_000)],
    order(bob_key, Withdraw(2_000_000_000), 2_740_000_000),
  )
}

// ## Settle

pub fn settle() -> SettleRedeemer {
  SettleRedeemer {
    indices: Indices { ..indices, vault_out: 2 },
    manager_in: 3,
    valuations: [
      Valuation {
        pool_idx: 0,
        pool_ref: 1,
        oracle_ref: 2,
        value: 40_000_000_000,
      },
      Valuation {
        pool_idx: 1,
        pool_ref: 3,
        oracle_ref: 4,
        value: 20_000_000_000,
      },
    ],
  }
}

pub fn settle_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      vault_input(initial_value(), initial()),
      input(1, alice_order()),
      input(2, bob_order()),
      manager_input(),
    ],
    reference_inputs: market_refs(t1),
    outputs: [
      output(wallet(alice_key), value(2_000_000, [(share, 729_927_007)])),
      output(wallet(bob_key), value(2_742_000_000, [])),
      vault_output(settled_value(), settled()),
      output(wallet(manager_key), value(50_000_000, [(manager_at, 1)])),
    ],
    mint: tokens_only(share, -1_270_072_993),
    validity_range: range(t1),
    withdrawals: [Pair(Script(settle_hash), 0)],
  }
}

// ## Rebalance

pub fn minswap_step(step: DexStep) -> OrderStep {
  when step is {
    StepZapIn { amount, min_lp } ->
      minswap.Deposit {
        deposit_amount_option: DAOSpecificAmount {
          deposit_amount_a: amount,
          deposit_amount_b: 0,
        },
        minimum_lp: min_lp,
        killable: False,
      }
    StepRemove { amount, min_a, min_b } ->
      minswap.Withdraw {
        withdrawal_amount_option: SpecificAmount(amount),
        minimum_asset_a: min_a,
        minimum_asset_b: min_b,
        killable: False,
      }
    StepSwap { amount, min_out_ada } ->
      SwapExactIn {
        a_to_b_direction: False,
        swap_amount_option: SpecificAmount(amount),
        minimum_receive: min_out_ada,
        killable: False,
      }
    StepZapOut { amount, min_out_ada } ->
      ZapOut {
        a_to_b_direction: False,
        withdrawal_amount_option: SpecificAmount(amount),
        minimum_receive: min_out_ada,
        killable: False,
      }
  }
}

/// For the pool that uses this address in the example
pub fn dex_order_datum(address: Address, step: DexStep) -> OrderDatum {
  expect Script(owner) = dex_owner
  OrderDatum {
    canceller: OAMWithdrawScript(owner),
    refund_receiver: vault,
    refund_receiver_datum: EODNoDatum,
    success_receiver: vault,
    success_receiver_datum: EODNoDatum,
    lp_asset: v1.to_asset(
      if address == dex_orders_x {
        lp_x
      } else {
        lp_y
      },
    ),
    step: minswap_step(step),
    max_batcher_fee: 2_000_000,
    expiry_setting_opt: None,
  }
}

pub fn dex_order(address: Address, value: Assets, step: DexStep) -> Output {
  output_with(address, value, dex_order_datum(address, step))
}

pub fn zap_in_order() -> Output {
  dex_order(
    dex_orders_y,
    value(1_004_000_000, []),
    StepZapIn { amount: 1_000_000_000, min_lp: 154_687_500 },
  )
}

pub fn send() -> RebalanceRedeemer {
  RebalanceRedeemer {
    indices: Indices { ..indices, vault_out: 1 },
    manager_in: Some(1),
    treasury_out: 0,
    returns: [],
    orders: [
      DexOrderOut {
        pool_idx: 1,
        pool_ref: 3,
        oracle_ref: 4,
        position: 20_000_000_000,
      },
    ],
    valuations: None,
  }
}

pub fn send_tx() -> Transaction {
  let now = t1 + 600_000
  Transaction {
    ..placeholder,
    inputs: [vault_input(settled_value(), settled()), manager_input()],
    reference_inputs: market_refs(now),
    outputs: [zap_in_order(), vault_output(sent_value(), sent())],
    validity_range: range(now),
    withdrawals: [Pair(Script(rebalance_hash), 0)],
  }
}

pub fn return_output(value: Assets) -> Output {
  output(vault, value)
}

pub fn collect() -> RebalanceRedeemer {
  RebalanceRedeemer {
    indices,
    manager_in: Some(2),
    treasury_out: 1,
    returns: [0],
    orders: [],
    valuations: None,
  }
}

/// Nothing is paid to the treasury, since this only adds liquidity
pub fn collect_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      vault_input(sent_value(), sent()),
      input(1, return_output(value(2_000_000, [(lp_y, 155_500_000)]))),
      manager_input(),
    ],
    reference_inputs: [params_ref(params())],
    outputs: [vault_output(collected_value(), collected())],
    validity_range: range(t1 + 1_200_000),
    withdrawals: [Pair(Script(rebalance_hash), 0)],
  }
}

/// Removes 10% of the position in X, and swaps 10 Y that the vault holds
pub fn unwind() -> RebalanceRedeemer {
  RebalanceRedeemer {
    ..send(),
    indices: Indices { ..indices, vault_out: 2 },
    orders: [
      DexOrderOut { pool_idx: 0, pool_ref: 1, oracle_ref: 2, position: 0 },
      DexOrderOut { pool_idx: 1, pool_ref: 3, oracle_ref: 4, position: 0 },
    ],
  }
}

pub fn remove_order() -> Output {
  dex_order(
    dex_orders_x,
    value(4_000_000, [(lp_x, 3_900_000_000)]),
    StepRemove {
      amount: 3_900_000_000,
      min_a: 1_980_000_000,
      min_b: 7_920_000_000,
    },
  )
}

pub fn swap_order() -> Output {
  dex_order(
    dex_orders_y,
    value(4_000_000, [(token_y, 10_000_000)]),
    StepSwap { amount: 10_000_000, min_out_ada: 99_000_000 },
  )
}

/// Latest first
pub fn unwinding() -> VaultDatum {
  VaultDatum {
    ..settled(),
    pending: [
      PendingOrder {
        sent: to_value(value(4_000_000, [(token_y, 10_000_000)])),
        min_return: to_value(value(99_000_000, [])),
      },
      PendingOrder {
        sent: to_value(value(4_000_000, [(lp_x, 3_900_000_000)])),
        min_return: to_value(value(1_980_000_000, [(token_x, 7_920_000_000)])),
      },
    ],
    last_activity: t1 + 600_000,
  }
}

pub fn unwinding_value() -> Assets {
  vault_value(8_252_000_000, [(lp_x, 35_100_000_000), (lp_y, 3_125_000_000)])
}

pub fn unwind_tx() -> Transaction {
  Transaction {
    ..send_tx(),
    inputs: [
      vault_input(
        assets.merge(settled_value(), tokens_only(token_y, 10_000_000)),
        settled(),
      ),
      manager_input(),
    ],
    outputs: [
      remove_order(),
      swap_order(),
      vault_output(unwinding_value(), unwinding()),
    ],
  }
}

/// The returns come in another order. 2,002 + 102 Ada came back, for 8 sent: 2,096
/// were received. What remains is worth 58,000, so 15,096 of 60,096 are earnings, and
/// about 526.5 of what was received. The fee is 10% of that.
pub fn unwound_tx() -> Transaction {
  Transaction {
    ..collect_tx(),
    inputs: [
      vault_input(unwinding_value(), unwinding()),
      input(1, return_output(value(2_002_000_000, [(token_x, 8_000_000_000)]))),
      input(2, return_output(value(102_000_000, []))),
      manager_input(),
    ],
    reference_inputs: market_refs(t1 + 1_200_000),
    outputs: [
      vault_output(
        vault_value(
          10_303_348_882,
          [
            (lp_x, 35_100_000_000), (lp_y, 3_125_000_000),
            (token_x, 8_000_000_000),
          ],
        ),
        VaultDatum {
          ..settled(),
          invested: 58_000_000_000,
          cost: 43_430_511_182,
          last_activity: t1 + 1_200_000,
        },
      ),
      output(wallet(treasury_key), value(52_651_118, [])),
    ],
  }
}

pub fn unwound() -> RebalanceRedeemer {
  RebalanceRedeemer {
    ..collect(),
    manager_in: Some(3),
    returns: [1, 0],
    valuations: Some(
      [value_x(36_000_000_000), value_y(20_000_000_000), value_x(0)],
    ),
  }
}

/// `market_refs` has the pool and its price
pub fn value_x(value: Lovelace) -> Valuation {
  Valuation { pool_idx: 0, pool_ref: 1, oracle_ref: 2, value }
}

pub fn value_y(value: Lovelace) -> Valuation {
  Valuation { pool_idx: 1, pool_ref: 3, oracle_ref: 4, value }
}

// ## Exit

pub fn exit() -> ExitRedeemer {
  ExitRedeemer { indices, shares: 1_000_000_000 }
}

/// 1,000 of 50,000 shares
pub fn exit_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      vault_input(initial_value(), initial()),
      input(
        1,
        output(wallet(carol_key), value(5_000_000, [(share, 1_000_000_000)])),
      ),
    ],
    reference_inputs: [params_ref(params())],
    outputs: [
      vault_output(
        vault_value(
          9_800_000_000,
          [(lp_x, 38_220_000_000), (lp_y, 3_062_500_000)],
        ),
        VaultDatum {
          ..initial(),
          total_shares: 49_000_000_000,
          nav: 63_700_000_000,
          invested: 56_840_000_000,
          cost: 44_100_000_000,
        },
      ),
    ],
    mint: tokens_only(share, -1_000_000_000),
    validity_range: range(t1 - 80_000_000 + 1_209_600_001),
    withdrawals: [Pair(Script(exit_hash), 0)],
  }
}
