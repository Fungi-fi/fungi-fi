//// Each failing test changes one thing in a valid transaction, see
//// `tests/enoki/example`.

use aiken/interval
use bonsai/types.{AssetClass}
use bonsai/v1/common.{to_value} as v1_common
use bonsai/v1/datums.{PoolConfig, Rational} as v1_datums
use bonsai/v1/dex.{DexStep, StepRemove, StepSwap, StepZapIn, StepZapOut}
use bonsai/v2/datums.{
  DexOrderOut, Indices, ParamsDatum, PendingOrder, RebalanceRedeemer, Valuation,
  VaultDatum,
}
use cardano/address.{Address, Script}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use enoki/rebalance
use minswap/types.{OAMSignature,
  OrderAuthorizationMethod, OrderDatum} as minswap
use tests/enoki/example.{
  alice_order, collected, collected_value, dex_order, params, params_ref,
  rebalance_hash, return_output, sent, sent_value, settled, settled_value, share,
  swap_order, unwinding, unwinding_value, vault, vault_input, vault_output,
  vault_st, vault_value, zap_in_order,
}
use tests/fixtures.{input, output, output_with, params_st, unknown, value}
use tests/v1/example.{
  alice_key, bob_key, dex_orders_x, dex_orders_y, external, feed_y, lp_x, lp_y,
  manager_at, manager_input, manager_key, oracle_ref, pool_x, pool_y, range,
  replace, t1, token_x, token_y, tokens_only, treasury_key, wallet,
} as v1

fn run(redeemer: RebalanceRedeemer, tx: Transaction) -> Bool {
  rebalance.rebalance.withdraw(
    params_st,
    vault_st,
    redeemer,
    Script(rebalance_hash),
    tx,
  )
}

fn send(tx: Transaction) -> Bool {
  run(example.send(), tx)
}

fn collect(tx: Transaction) -> Bool {
  run(example.collect(), tx)
}

fn with_input(tx: Transaction, index: Int, item: Input) -> Transaction {
  Transaction { ..tx, inputs: replace(tx.inputs, index, item) }
}

fn with_ref(tx: Transaction, index: Int, item: Input) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: replace(tx.reference_inputs, index, item),
  }
}

fn with_output(tx: Transaction, index: Int, item: Output) -> Transaction {
  Transaction { ..tx, outputs: replace(tx.outputs, index, item) }
}

fn with_params(
  tx: Transaction,
  params: ParamsDatum<List<PoolConfig>>,
) -> Transaction {
  with_ref(tx, 0, params_ref(params))
}

fn unsigned() -> Input {
  input(80, output(wallet(manager_key), value(50_000_000, [])))
}

// ## The vault

test send_not_signed() fail {
  send(with_input(example.send_tx(), 1, unsigned()))
}

test collect_not_signed() fail {
  collect(with_input(example.collect_tx(), 2, unsigned()))
}

test not_the_vault() fail {
  send(
    with_input(
      example.send_tx(),
      0,
      input(
        0,
        output_with(
          vault,
          assets.merge(settled_value(), tokens_only(vault_st, -1)),
          settled(),
        ),
      ),
    ),
  )
}

test range_is_too_wide() fail {
  let now = t1 + 600_000
  send(
    Transaction {
      ..example.send_tx(),
      validity_range: interval.between(now, now + 300_001),
    },
  )
}

test moves_the_vault() fail {
  send(
    with_output(
      example.send_tx(),
      1,
      output_with(external, sent_value(), sent()),
    ),
  )
}

test takes_lovelace() fail {
  send(
    with_output(
      example.send_tx(),
      1,
      vault_output(assets.merge(sent_value(), assets.from_lovelace(-1)), sent()),
    ),
  )
}

test takes_lp() fail {
  send(
    with_output(
      example.send_tx(),
      1,
      vault_output(assets.merge(sent_value(), tokens_only(lp_x, -1)), sent()),
    ),
  )
}

test mints_shares() fail {
  send(Transaction { ..example.send_tx(), mint: tokens_only(share, 1) })
}

test burns_shares() fail {
  send(Transaction { ..example.send_tx(), mint: tokens_only(share, -1) })
}

fn with_sent(datum: VaultDatum) -> Transaction {
  with_output(example.send_tx(), 1, vault_output(sent_value(), datum))
}

test changes_shares() fail {
  send(with_sent(VaultDatum { ..sent(), total_shares: 1 }))
}

test changes_nav() fail {
  send(with_sent(VaultDatum { ..sent(), nav: 1 }))
}

test changes_invested() fail {
  send(with_sent(VaultDatum { ..sent(), invested: 1 }))
}

test changes_cost() fail {
  send(with_sent(VaultDatum { ..sent(), cost: 1 }))
}

test wrong_last_activity() fail {
  send(with_sent(VaultDatum { ..sent(), last_activity: t1 }))
}

test forgets_pending() fail {
  send(with_sent(VaultDatum { ..sent(), pending: [] }))
}

test wrong_sent() fail {
  send(
    with_sent(
      VaultDatum {
        ..sent(),
        pending: [
          PendingOrder {
            sent: to_value(value(1_000_000_000, [])),
            min_return: to_value(tokens_only(lp_y, 154_687_500)),
          },
        ],
      },
    ),
  )
}

test wrong_min_return() fail {
  send(
    with_sent(
      VaultDatum {
        ..sent(),
        pending: [
          PendingOrder {
            sent: to_value(value(1_004_000_000, [])),
            min_return: to_value(tokens_only(lp_y, 154_687_499)),
          },
        ],
      },
    ),
  )
}

// ## Orders

fn with_order(order: Output) -> Transaction {
  with_output(example.send_tx(), 0, order)
}

fn with_datum(update: fn(OrderDatum) -> OrderDatum) -> Transaction {
  let order = zap_in_order()
  expect InlineDatum(datum) = order.datum
  expect datum: OrderDatum = datum
  with_order(Output { ..order, datum: InlineDatum(update(datum)) })
}

test sent_to_another_address() fail {
  send(with_order(Output { ..zap_in_order(), address: external }))
}

test sent_to_another_dex() fail {
  send(with_order(Output { ..zap_in_order(), address: dex_orders_x }))
}

/// Minswap has the same address for the orders of all the pools
test sent_to_another_pool() fail {
  send(
    with_datum(
      fn(order) { OrderDatum { ..order, lp_asset: v1.to_asset(lp_x) } },
    ),
  )
}

fn returned_to(address: Address) -> Transaction {
  with_datum(
    fn(order) {
      OrderDatum {
        ..order,
        success_receiver: address,
        refund_receiver: address,
      }
    },
  )
}

test returned_to_the_vault() {
  send(returned_to(vault))
}

test returned_to_someone_else() fail {
  send(returned_to(wallet(manager_key)))
}

test returned_to_another_staking_key() fail {
  send(returned_to(address.with_delegation_key(vault, manager_key)))
}

fn owned_by(canceller: OrderAuthorizationMethod) -> Transaction {
  with_datum(fn(order) { OrderDatum { ..order, canceller } })
}

test owned_by_someone_else() fail {
  send(owned_by(OAMSignature(manager_key)))
}

test owned_by_a_key() {
  send(
    Transaction {
      ..owned_by(OAMSignature(manager_key)),
      extra_signatories: [manager_key],
    }
      |> with_params(ParamsDatum { ..params(), dex_owner: None }),
  )
}

test owned_by_a_key_that_does_not_sign() fail {
  send(
    Transaction {
      ..owned_by(OAMSignature(alice_key)),
      extra_signatories: [manager_key],
    }
      |> with_params(ParamsDatum { ..params(), dex_owner: None }),
  )
}

test owned_by_an_unknown_script() fail {
  send(
    example.send_tx()
      |> with_params(ParamsDatum { ..params(), dex_owner: None }),
  )
}

fn with_fee(max_batcher_fee: Int) -> Transaction {
  with_datum(fn(order) { OrderDatum { ..order, max_batcher_fee } })
}

/// The batcher's fee is within what the order holds
test batcher_fee_is_too_high() fail {
  send(with_fee(4_000_001))
}

test batcher_fee_limits() {
  and {
    send(with_fee(0)),
    send(with_fee(4_000_000)),
  }
}

test batcher_fee_is_negative() fail {
  send(with_fee(-1))
}

fn with_tip(max_tip: Int) -> Transaction {
  with_datum(
    fn(order) {
      OrderDatum { ..order, expiry_setting_opt: Some((t1 + 900_000, max_tip)) }
    },
  )
}

test expires() {
  send(with_tip(4_000_000))
}

/// What comes back once it has expired wouldn't complete the order
test tip_is_too_high() fail {
  send(with_tip(4_000_001))
}

/// Sends the order for Y, whatever its amounts
fn zap(
  lovelace: Int,
  others: List<(AssetClass, Int)>,
  step: DexStep,
) -> Transaction {
  let sent_value = value(lovelace, others)
  expect StepZapIn { min_lp, .. } = step
  Transaction {
    ..example.send_tx(),
    outputs: [
      dex_order(dex_orders_y, sent_value, step),
      vault_output(
        assets.merge(settled_value(), assets.negate(sent_value)),
        VaultDatum {
          ..sent(),
          pending: [
            PendingOrder {
              sent: to_value(sent_value),
              min_return: to_value(tokens_only(lp_y, min_lp)),
            },
          ],
        },
      ),
    ],
  }
}

fn step(amount: Int, min_lp: Int) -> DexStep {
  StepZapIn { amount, min_lp }
}

test overhead() {
  send(zap(1_005_000_000, [], step(1_000_000_000, 154_687_500)))
}

test overhead_is_too_high() fail {
  send(zap(1_005_000_001, [], step(1_000_000_000, 154_687_500)))
}

test sends_another_token() fail {
  send(zap(1_004_000_000, [(lp_x, 1)], step(1_000_000_000, 154_687_500)))
}

test min_lp_is_too_low() fail {
  send(zap(1_004_000_000, [], step(1_000_000_000, 154_687_499)))
}

test empty_zap_in() fail {
  send(zap(4_000_000, [], step(0, 0)))
}

/// The buffer must be 6,676 Ada, so 1,584 can be sent
test keeps_the_buffer() {
  send(zap(1_584_000_000, [], step(1_580_000_000, 244_406_250)))
}

test breaks_the_buffer() fail {
  send(zap(1_584_000_001, [], step(1_580_000_000, 244_406_250)))
}

fn pools(max_weight: Rational, active: Bool) -> ParamsDatum<List<PoolConfig>> {
  ParamsDatum {
    ..params(),
    pools: [pool_x(), PoolConfig { ..pool_y(), max_weight, active }],
  }
}

/// 21,000 / 66,760
test max_weight() {
  send(with_params(example.send_tx(), pools(Rational(21_000, 66_760), True)))
}

test over_max_weight() fail {
  send(with_params(example.send_tx(), pools(Rational(20_999, 66_760), True)))
}

test inactive_pool() fail {
  send(with_params(example.send_tx(), pools(Rational(60, 100), False)))
}

fn with_order_out(order: DexOrderOut) -> RebalanceRedeemer {
  RebalanceRedeemer { ..example.send(), orders: [order] }
}

test position_is_undervalued() fail {
  run(
    with_order_out(
      DexOrderOut {
        pool_idx: 1,
        pool_ref: 3,
        oracle_ref: 4,
        position: 19_999_999_999,
      },
    ),
    example.send_tx(),
  )
}

test position_of_another_pool() fail {
  run(
    with_order_out(
      DexOrderOut { pool_idx: 1, pool_ref: 1, oracle_ref: 2, position: 0 },
    ),
    example.send_tx(),
  )
}

test oracle_is_too_old() fail {
  send(
    with_ref(
      example.send_tx(),
      4,
      oracle_ref(94, feed_y, Rational(10, 1), t1 - 1),
    ),
  )
}

/// Two orders for the same pool, to go over its max weight
test same_pool_twice() fail {
  let order = DexOrderOut {
    pool_idx: 1,
    pool_ref: 3,
    oracle_ref: 4,
    position: 20_000_000_000,
  }
  let output = dex_order(
    dex_orders_y,
    value(504_000_000, []),
    step(500_000_000, 77_343_750),
  )
  let pending = PendingOrder {
    sent: to_value(value(504_000_000, [])),
    min_return: to_value(tokens_only(lp_y, 77_343_750)),
  }
  run(
    RebalanceRedeemer {
      ..example.send(),
      indices: Indices { ..example.indices, vault_out: 2 },
      orders: [order, order],
    },
    Transaction {
      ..example.send_tx(),
      outputs: [
        output,
        output,
        vault_output(
          vault_value(
            7_252_000_000,
            [(lp_x, 39_000_000_000), (lp_y, 3_125_000_000)],
          ),
          VaultDatum { ..sent(), pending: [pending, pending] },
        ),
      ],
    },
  )
}

// ## Removing liquidity

/// The second order of `unwind` is replaced
fn unwind_with(
  order: Output,
  min_return: Assets,
  vault: Assets,
  params: ParamsDatum<List<PoolConfig>>,
) -> Bool {
  let tx = example.unwind_tx()
  expect [_, remove] = unwinding().pending
  run(
    example.unwind(),
    tx
      |> with_params(params)
      |> with_output(1, order)
      |> with_output(
          2,
          vault_output(
            vault,
            VaultDatum {
              ..unwinding(),
              pending: [
                PendingOrder {
                  sent: to_value(order.value),
                  min_return: to_value(min_return),
                },
                remove,
              ],
            },
          ),
        ),
  )
}

fn swap(amount: Int, min_out_ada: Int) -> Output {
  dex_order(
    dex_orders_y,
    value(4_000_000, [(token_y, 10_000_000)]),
    StepSwap { amount, min_out_ada },
  )
}

test swap_at_the_limit() {
  unwind_with(swap_order(), value(99_000_000, []), unwinding_value(), params())
}

test swap_for_too_little() fail {
  unwind_with(
    swap(10_000_000, 98_999_999),
    value(98_999_999, []),
    unwinding_value(),
    params(),
  )
}

/// The rest would be lost to the DEX
test swap_sends_more() fail {
  unwind_with(
    swap(9_000_000, 99_000_000),
    value(99_000_000, []),
    unwinding_value(),
    params(),
  )
}

/// Lets the manager waste lovelace, so it's refused
test empty_swap() fail {
  unwind_with(
    dex_order(
      dex_orders_y,
      value(4_000_000, []),
      StepSwap { amount: 0, min_out_ada: 1 },
    ),
    value(1, []),
    assets.merge(unwinding_value(), tokens_only(token_y, 10_000_000)),
    params(),
  )
}

fn remove_y(amount: Int, min_a: Int, min_b: Int) -> Output {
  dex_order(
    dex_orders_y,
    if amount == 0 {
      value(4_000_000, [])
    } else {
      value(4_000_000, [(lp_y, amount)])
    },
    StepRemove { amount, min_a, min_b },
  )
}

/// 0.1% of the pool has 400 Ada and 40 Y
fn remove_y_value(amount: Int) -> Assets {
  assets.merge(
    unwinding_value(),
    value(0, [(token_y, 10_000_000), (lp_y, -amount)]),
  )
}

/// This is always possible, even if the pool isn't active, whatever its weight is
test remove_from_inactive_pool() {
  unwind_with(
    remove_y(125_000_000, 396_000_000, 39_600_000),
    value(396_000_000, [(token_y, 39_600_000)]),
    remove_y_value(125_000_000),
    pools(Rational(0, 1), False),
  )
}

test remove_for_too_little_ada() fail {
  unwind_with(
    remove_y(125_000_000, 395_999_999, 39_600_000),
    value(395_999_999, [(token_y, 39_600_000)]),
    remove_y_value(125_000_000),
    params(),
  )
}

test remove_for_too_few_tokens() fail {
  unwind_with(
    remove_y(125_000_000, 396_000_000, 39_599_999),
    value(396_000_000, [(token_y, 39_599_999)]),
    remove_y_value(125_000_000),
    params(),
  )
}

test empty_remove() fail {
  unwind_with(
    remove_y(0, 1, 1),
    value(1, [(token_y, 1)]),
    remove_y_value(0),
    params(),
  )
}

// 0.1% of the pool is worth 800 Ada

fn zap_out_y(amount: Int, min_out_ada: Int) -> Output {
  dex_order(
    dex_orders_y,
    if amount == 0 {
      value(4_000_000, [])
    } else {
      value(4_000_000, [(lp_y, amount)])
    },
    StepZapOut { amount, min_out_ada },
  )
}

/// Like removing, whatever the pool's weight is
test zap_out_at_the_limit() {
  unwind_with(
    zap_out_y(125_000_000, 792_000_000),
    value(792_000_000, []),
    remove_y_value(125_000_000),
    pools(Rational(0, 1), False),
  )
}

test zap_out_for_too_little() fail {
  unwind_with(
    zap_out_y(125_000_000, 791_999_999),
    value(791_999_999, []),
    remove_y_value(125_000_000),
    params(),
  )
}

test empty_zap_out() fail {
  unwind_with(zap_out_y(0, 1), value(1, []), remove_y_value(0), params())
}

/// The earnings are realised at once, in a single round
test zap_out_is_collected() {
  let pending = PendingOrder {
    sent: to_value(value(4_000_000, [(lp_x, 3_900_000_000)])),
    min_return: to_value(value(3_960_000_000, [])),
  }
  let before = VaultDatum { ..unwinding(), pending: [pending] }
  // 3,988 + 2 Ada, for 4 sent: 3,986 received. 14,986 of 59,986 are earnings, so about
  // 995.8 of it.
  run(
    RebalanceRedeemer {
      ..example.collect(),
      valuations: Some(
        [example.value_x(36_000_000_000), example.value_y(20_000_000_000)],
      ),
    },
    Transaction {
      ..example.collect_tx(),
      reference_inputs: example.market_refs(t1 + 1_200_000),
      inputs: [
        vault_input(unwinding_value(), before),
        input(1, return_output(value(3_990_000_000, []))),
        manager_input(),
      ],
      outputs: [
        vault_output(
          vault_value(
            12_142_419_772,
            [(lp_x, 35_100_000_000), (lp_y, 3_125_000_000)],
          ),
          VaultDatum {
            ..settled(),
            invested: 56_000_000_000,
            cost: 42_009_802_287,
            last_activity: t1 + 1_200_000,
          },
        ),
        output(wallet(treasury_key), value(99_580_228, [])),
      ],
    },
  )
}

/// The buffer is only for adding liquidity
test remove_below_the_buffer() {
  run(
    example.unwind(),
    with_params(
      example.unwind_tx(),
      ParamsDatum { ..params(), min_buffer: Rational(1, 1) },
    ),
  )
}

// ## Returns

fn with_return(
  item: Output,
  value: Assets,
  invested: Int,
  cost: Int,
) -> Transaction {
  example.collect_tx()
    |> with_input(1, input(1, item))
    |> with_output(
        0,
        vault_output(value, VaultDatum { ..collected(), invested, cost }),
      )
}

fn returned(lovelace: Int, y: Int) -> Transaction {
  with_return(
    return_output(
      value(
        lovelace,
        if y == 0 {
          []
        } else {
          [(lp_y, y)]
        },
      ),
    ),
    vault_value(
      7_256_000_000 + lovelace,
      [(lp_x, 39_000_000_000), (lp_y, 3_125_000_000 + y)],
    ),
    61_004_000_000 - lovelace,
    46_004_000_000 - lovelace,
  )
}

test returns_the_minimum() {
  collect(returned(2_000_000, 154_687_500))
}

test returns_less() fail {
  collect(returned(2_000_000, 154_687_499))
}

/// Nothing is owed to the treasury
test cancelled() {
  collect(returned(999_000_000, 0))
}

test cancelled_for_less() fail {
  collect(returned(998_999_999, 0))
}

/// Whatever datum it has
test returns_with_a_datum() {
  collect(
    with_return(
      output_with(vault, value(2_000_000, [(lp_y, 155_500_000)]), 42),
      collected_value(),
      61_002_000_000,
      46_002_000_000,
    ),
  )
}

test returns_an_unknown_token() fail {
  collect(
    with_return(
      return_output(value(2_000_000, [(lp_y, 155_500_000), (unknown, 1)])),
      assets.merge(collected_value(), tokens_only(unknown, 1)),
      61_002_000_000,
      46_002_000_000,
    ),
  )
}

test keeps_a_return() fail {
  collect(
    with_output(
      example.collect_tx(),
      0,
      vault_output(
        assets.merge(collected_value(), tokens_only(lp_y, -1)),
        collected(),
      ),
    ),
  )
}

test wrong_invested() fail {
  collect(
    with_output(
      example.collect_tx(),
      0,
      vault_output(
        collected_value(),
        VaultDatum { ..collected(), invested: 61_002_000_001 },
      ),
    ),
  )
}

test wrong_cost() fail {
  collect(
    with_output(
      example.collect_tx(),
      0,
      vault_output(
        collected_value(),
        VaultDatum { ..collected(), cost: 46_002_000_001 },
      ),
    ),
  )
}

test more_returns_than_inputs() fail {
  run(
    RebalanceRedeemer { ..example.collect(), returns: [0, -1] },
    example.collect_tx(),
  )
}

test more_inputs_than_returns() fail {
  run(
    RebalanceRedeemer { ..example.collect(), returns: [] },
    example.collect_tx(),
  )
}

/// Everything else is valid, but the order would be forgotten: what it returns later
/// wouldn't be missed. The 2 Ada count as received.
test return_is_not_matched() fail {
  run(
    RebalanceRedeemer { ..example.collect(), returns: [-1] },
    Transaction {
      ..example.collect_tx(),
      outputs: [
        vault_output(
          collected_value(),
          VaultDatum {
            ..settled(),
            invested: 59_998_000_000,
            cost: 44_998_000_000,
            last_activity: t1 + 1_200_000,
          },
        ),
      ],
    },
  )
}

/// The same donation, when nothing was in flight
test donation_alone() {
  run(
    RebalanceRedeemer { ..example.collect(), returns: [-1] },
    Transaction {
      ..example.collect_tx(),
      inputs: [
        vault_input(sent_value(), VaultDatum { ..sent(), pending: [] }),
        input(1, return_output(value(2_000_000, [(lp_y, 155_500_000)]))),
        manager_input(),
      ],
      outputs: [
        vault_output(
          collected_value(),
          VaultDatum {
            ..settled(),
            invested: 59_998_000_000,
            cost: 44_998_000_000,
            last_activity: t1 + 1_200_000,
          },
        ),
      ],
    },
  )
}

/// Inputs are sorted by the ledger, so the vault can be anywhere
test vault_after_returns() {
  let tx = example.collect_tx()
  run(
    RebalanceRedeemer {
      ..example.collect(),
      indices: Indices { ..example.indices, vault_in: 3 },
      manager_in: Some(1),
      returns: [0, -1],
    },
    Transaction {
      ..tx,
      inputs: [
        input(1, return_output(value(2_000_000, [(lp_y, 155_500_000)]))),
        manager_input(),
        input(2, return_output(value(3_000_000, []))),
        vault_input(sent_value(), sent()),
      ],
      outputs: [
        vault_output(
          assets.merge(collected_value(), assets.from_lovelace(3_000_000)),
          VaultDatum {
            ..collected(),
            invested: 60_999_000_000,
            cost: 45_999_000_000,
          },
        ),
      ],
    },
  )
}

/// All the orders at once
test missing_return() fail {
  run(
    RebalanceRedeemer { ..example.unwound(), manager_in: Some(2), returns: [1] },
    Transaction {
      ..example.unwound_tx(),
      inputs: [
        vault_input(unwinding_value(), unwinding()),
        input(
          1,
          return_output(value(2_002_000_000, [(token_x, 8_000_000_000)])),
        ),
        manager_input(),
      ],
    },
  )
}

test returns_matched_with_the_wrong_orders() fail {
  run(
    RebalanceRedeemer { ..example.unwound(), returns: [0, 0] },
    example.unwound_tx(),
  )
}

/// A donation is taken in along with the return. Its Ada doesn't count as earnings,
/// since less was received than what was sent.
test donation() {
  let tx = example.collect_tx()
  run(
    RebalanceRedeemer {
      ..example.collect(),
      manager_in: Some(3),
      returns: [0, -1],
    },
    Transaction {
      ..tx,
      inputs: [
        vault_input(sent_value(), sent()),
        input(1, return_output(value(2_000_000, [(lp_y, 155_500_000)]))),
        input(2, return_output(value(3_000_000, [(token_x, 7)]))),
        manager_input(),
      ],
      outputs: [
        vault_output(
          assets.merge(collected_value(), value(3_000_000, [(token_x, 7)])),
          VaultDatum {
            ..collected(),
            invested: 60_999_000_000,
            cost: 45_999_000_000,
          },
        ),
      ],
    },
  )
}

// ## Performance fee

fn unwound_with(treasury: Output) -> Bool {
  run(example.unwound(), with_output(example.unwound_tx(), 1, treasury))
}

test fee_is_paid() {
  unwound_with(output(wallet(treasury_key), value(52_651_119, [])))
}

test fee_is_not_paid_in_full() fail {
  unwound_with(output(wallet(treasury_key), value(52_651_117, [])))
}

test fee_is_paid_to_someone_else() fail {
  unwound_with(output(wallet(manager_key), value(52_651_118, [])))
}

fn valued_with(valuations: Option<List<Valuation>>) -> RebalanceRedeemer {
  RebalanceRedeemer { ..example.unwound(), valuations }
}

/// What was valued must be what the vault holds now
test fee_without_one_asset() fail {
  run(
    valued_with(
      Some([example.value_x(36_000_000_000), example.value_y(20_000_000_000)]),
    ),
    example.unwound_tx(),
  )
}

test fee_with_a_wrong_value() fail {
  run(
    valued_with(
      Some(
        [
          example.value_x(36_000_000_001),
          example.value_y(20_000_000_000),
          example.value_x(0),
        ],
      ),
    ),
    example.unwound_tx(),
  )
}

test fee_at_an_old_price() fail {
  run(
    example.unwound(),
    Transaction {
      ..example.unwound_tx(),
      reference_inputs: example.market_refs(t1),
    },
  )
}

fn unwound_to(lovelace: Int, invested: Int, cost: Int) -> Transaction {
  let tx = example.unwound_tx()
  expect [vault_after, _] = tx.outputs
  Transaction {
    ..tx,
    outputs: [
      vault_output(
        assets.merge(
          vault_after.value,
          assets.from_lovelace(lovelace - assets.lovelace_of(vault_after.value)),
        ),
        VaultDatum {
          ..settled(),
          invested,
          cost,
          last_activity: t1 + 1_200_000,
        },
      ),
    ],
  }
}

/// Taking in never needs a price. The earnings stay in the cost.
test fee_is_left_for_later() {
  let tx = unwound_to(10_356_000_000, 57_904_000_000, 42_904_000_000)
  run(
    valued_with(None),
    Transaction { ..tx, reference_inputs: [params_ref(params())] },
  )
}

/// But not hidden
test fee_is_left_out_of_the_cost() fail {
  run(
    valued_with(None),
    unwound_to(10_356_000_000, 57_904_000_000, 43_430_511_182),
  )
}

/// The same, for a vault with another datum
fn unwound_after(old: VaultDatum, invested: Int, cost: Int) -> Transaction {
  unwound_to(10_356_000_000, invested, cost)
    |> with_input(0, vault_input(unwinding_value(), old))
}

/// It was worth 70,000 when it was last settled, and cost 62,000. Now it's worth
/// 60,096 with what was received, so nothing was earned.
test no_fee_on_a_gain_that_is_gone() {
  run(
    example.unwound(),
    unwound_after(
      VaultDatum {
        ..unwinding(),
        invested: 70_000_000_000,
        cost: 62_000_000_000,
      },
      58_000_000_000,
      59_904_000_000,
    ),
  )
}

/// Everything is sold, for 3,986 Ada: no price is needed to know what was earned
fn sold_everything(cost: Int, fee: Int, cost_after: Int) -> Bool {
  let pending = PendingOrder {
    sent: to_value(value(4_000_000, [(lp_x, 3_900_000_000)])),
    min_return: to_value(value(3_960_000_000, [])),
  }
  let before = VaultDatum {
    ..unwinding(),
    // As of the latest settlement: it doesn't matter
    invested: 9_999_000_000,
    cost,
    pending: [pending],
  }
  run(
    RebalanceRedeemer { ..example.collect(), valuations: Some([]) },
    Transaction {
      ..example.collect_tx(),
      inputs: [
        vault_input(vault_value(1_000_000_000, []), before),
        input(1, return_output(value(3_990_000_000, []))),
        manager_input(),
      ],
      outputs: [
        vault_output(
          vault_value(4_990_000_000 - fee, []),
          VaultDatum {
            ..before,
            invested: 0,
            cost: cost_after,
            pending: [],
            last_activity: t1 + 1_200_000,
          },
        ),
        output(wallet(treasury_key), value(fee, [])),
      ],
    },
  )
}

test everything_is_sold_with_a_profit() {
  sold_everything(3_886_000_000, 10_000_000, 0)
}

test everything_is_sold_with_a_loss() {
  sold_everything(4_086_000_000, 0, 100_000_000)
}

/// The treasury's output can't be one of the orders, if it was at a DEX's address
test fee_is_a_dex_order() fail {
  let tx = example.unwound_tx()
  let now = t1 + 1_200_000
  expect [vault_after, ..] = tx.outputs
  expect InlineDatum(datum) = vault_after.datum
  expect datum: VaultDatum = datum
  run(
    RebalanceRedeemer {
      ..example.unwound(),
      indices: Indices { ..example.indices, vault_out: 1 },
      treasury_out: 0,
      orders: example.send().orders,
    },
    Transaction {
      ..tx,
      reference_inputs: replace(
        example.market_refs(now),
        0,
        params_ref(ParamsDatum { ..params(), treasury: dex_orders_y }),
      ),
      outputs: [
        zap_in_order(),
        vault_output(
          assets.merge(vault_after.value, assets.from_lovelace(-1_004_000_000)),
          VaultDatum { ..datum, pending: sent().pending },
        ),
      ],
      validity_range: range(now),
    },
  )
}

/// Collecting and sending in the same transaction
fn all_at_once(treasury_out: Int) -> Bool {
  let tx = example.unwound_tx()
  let now = t1 + 1_200_000
  expect [vault_after, treasury] = tx.outputs
  expect InlineDatum(datum) = vault_after.datum
  expect datum: VaultDatum = datum
  run(
    RebalanceRedeemer {
      ..example.unwound(),
      indices: Indices { ..example.indices, vault_out: 2 },
      treasury_out,
      orders: example.send().orders,
    },
    Transaction {
      ..tx,
      reference_inputs: example.market_refs(now),
      outputs: [
        zap_in_order(),
        treasury,
        vault_output(
          assets.merge(vault_after.value, assets.from_lovelace(-1_004_000_000)),
          VaultDatum { ..datum, pending: sent().pending },
        ),
      ],
      validity_range: range(now),
    },
  )
}

test collect_and_send() {
  all_at_once(1)
}

// ## Without the manager

fn after_timeout(now: Int, last_activity: Int) -> Transaction {
  Transaction {
    ..example.collect_tx(),
    inputs: [
      vault_input(sent_value(), sent()),
      input(1, return_output(value(2_000_000, [(lp_y, 155_500_000)]))),
      input(2, output(wallet(bob_key), value(10_000_000, []))),
    ],
    outputs: [
      vault_output(
        collected_value(),
        VaultDatum { ..collected(), last_activity },
      ),
    ],
    validity_range: range(now),
  }
}

fn by_anyone() -> RebalanceRedeemer {
  RebalanceRedeemer { ..example.collect(), manager_in: None }
}

const timeout = t1 + 600_000 + 1_209_600_000

test anyone_after_timeout() {
  run(by_anyone(), after_timeout(timeout + 1, t1 + 600_000))
}

test anyone_before_timeout() fail {
  run(by_anyone(), after_timeout(timeout, t1 + 600_000))
}

/// Only the manager's transactions count as activity
test anyone_updates_activity() fail {
  run(by_anyone(), after_timeout(timeout + 1, timeout + 1))
}

test anyone_sends_orders() fail {
  let now = timeout + 1
  let tx = example.send_tx()
  run(
    RebalanceRedeemer { ..example.send(), manager_in: None },
    Transaction {
      ..tx,
      reference_inputs: example.market_refs(now),
      outputs: [
        zap_in_order(),
        vault_output(sent_value(), VaultDatum { ..sent(), last_activity: t1 }),
      ],
      validity_range: range(now),
    },
  )
}

// ## Attacks

/// Two vaults could share the treasury's output
test along_with_another_script() fail {
  let tx = example.collect_tx()
  collect(
    Transaction {
      ..tx,
      inputs: [
        vault_input(sent_value(), sent()),
        input(1, return_output(value(2_000_000, [(lp_y, 155_500_000)]))),
        manager_input(),
        input(81, output(external, value(2_000_000, []))),
      ],
    },
  )
}

/// A DEX would take the vault's output for what it has to pay
test along_with_a_dex_order() fail {
  let tx = example.send_tx()
  send(
    Transaction {
      ..tx,
      inputs: [
        vault_input(settled_value(), settled()),
        manager_input(),
        input(81, zap_in_order()),
      ],
    },
  )
}

test along_with_an_order() fail {
  let tx = example.send_tx()
  send(
    Transaction {
      ..tx,
      inputs: [
        vault_input(settled_value(), settled()),
        manager_input(),
        input(81, alice_order()),
      ],
    },
  )
}

test manager_is_a_script() {
  send(
    with_input(
      example.send_tx(),
      1,
      input(80, output(external, value(50_000_000, [(manager_at, 1)]))),
    ),
  )
}

/// A return that isn't accounted for
test return_is_ignored() fail {
  let tx = example.send_tx()
  send(
    Transaction {
      ..tx,
      inputs: [
        vault_input(settled_value(), settled()),
        manager_input(),
        input(81, return_output(value(2_000_000, []))),
      ],
    },
  )
}

// ## Certificates

test register() {
  rebalance.rebalance.publish(
    params_st,
    vault_st,
    Void,
    RegisterCredential { credential: Script(rebalance_hash), deposit: Never },
    placeholder,
  )
}

test unregister() fail {
  rebalance.rebalance.publish(
    params_st,
    vault_st,
    Void,
    UnregisterCredential { credential: Script(rebalance_hash), refund: Never },
    placeholder,
  )
}
