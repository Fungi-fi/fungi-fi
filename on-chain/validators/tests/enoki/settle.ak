//// Each failing test changes one thing in a valid transaction, see
//// `tests/enoki/example`.

use aiken/interval
use bonsai/types.{AssetClass}
use bonsai/v1/common.{to_value} as v1_common
use bonsai/v1/datums.{PoolConfig, Rational} as v1_datums
use bonsai/v2/datums.{
  Action, Deposit, Indices, Order, ParamsDatum, PendingOrder, SettleRedeemer,
  Valuation, VaultDatum, Withdraw,
}
use cardano/address.{Script}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{Input, Output, Transaction, placeholder}
use enoki/settle
use tests/enoki/example.{
  alice_order, bob_order, initial, initial_value, order, order_output, orders,
  other_hash, params, params_ref, settle_hash, settled, settled_value, share,
  vault, vault_input, vault_output, vault_st, vault_value,
}
use tests/fixtures.{
  input, misnamed, output, output_with, params_st, unknown, value,
}
use tests/v1/example.{
  alice_key, bob_key, external, feed_x, lp_x, lp_y, manager_at, manager_key,
  oracle_ref, pool_nft, pool_output, replace, t1, token_x, token_y, tokens_only,
  wallet,
} as v1

fn run_with(redeemer: SettleRedeemer, tx: Transaction) -> Bool {
  settle.settle.withdraw(params_st, vault_st, redeemer, Script(settle_hash), tx)
}

fn run(tx: Transaction) -> Bool {
  run_with(example.settle(), tx)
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

fn with_params(params: ParamsDatum<List<PoolConfig>>) -> Transaction {
  with_ref(example.settle_tx(), 0, params_ref(params))
}

fn with_settled(datum: VaultDatum) -> Transaction {
  with_output(example.settle_tx(), 2, vault_output(settled_value(), datum))
}

// ## The vault

test not_signed_by_manager() fail {
  run(
    with_input(
      example.settle_tx(),
      3,
      input(80, output(wallet(manager_key), value(50_000_000, []))),
    ),
  )
}

test signed_with_another_token() fail {
  run(
    with_input(
      example.settle_tx(),
      3,
      input(
        80,
        output(
          wallet(manager_key),
          value(50_000_000, [(misnamed(manager_at), 1)]),
        ),
      ),
    ),
  )
}

/// Some users keep their tokens in scripts
test manager_is_a_script() {
  run(
    with_input(
      example.settle_tx(),
      3,
      input(80, output(external, value(50_000_000, [(manager_at, 1)]))),
    ),
  )
}

test not_the_vault() fail {
  run(
    with_input(
      example.settle_tx(),
      0,
      input(
        0,
        output_with(
          vault,
          assets.merge(initial_value(), tokens_only(vault_st, -1)),
          initial(),
        ),
      ),
    ),
  )
}

test not_the_params() fail {
  let datum: Data = params()
  run(
    with_ref(
      example.settle_tx(),
      0,
      input(90, output_with(external, value(5_000_000, []), datum)),
    ),
  )
}

test something_is_pending() fail {
  run(
    with_input(
      example.settle_tx(),
      0,
      vault_input(
        initial_value(),
        VaultDatum {
          ..initial(),
          pending: [
            PendingOrder {
              sent: to_value(value(1, [])),
              min_return: to_value(value(1, [])),
            },
          ],
        },
      ),
    ),
  )
}

test range_is_too_wide() fail {
  run(
    Transaction {
      ..example.settle_tx(),
      validity_range: interval.between(t1, t1 + 300_001),
    },
  )
}

test moves_the_vault() fail {
  run(
    with_output(
      example.settle_tx(),
      2,
      output_with(external, settled_value(), settled()),
    ),
  )
}

test changes_the_staking_key() fail {
  run(
    with_output(
      example.settle_tx(),
      2,
      output_with(
        address.with_delegation_key(vault, manager_key),
        settled_value(),
        settled(),
      ),
    ),
  )
}

fn with_vault_value(value: Assets) -> Transaction {
  with_output(example.settle_tx(), 2, vault_output(value, settled()))
}

test takes_lovelace() fail {
  run(with_vault_value(assets.merge(settled_value(), assets.from_lovelace(-1))))
}

test takes_lp() fail {
  run(with_vault_value(assets.merge(settled_value(), tokens_only(lp_x, -1))))
}

test adds_a_token() fail {
  run(with_vault_value(assets.merge(settled_value(), tokens_only(unknown, 1))))
}

test mints_more() fail {
  run(
    Transaction {
      ..example.settle_tx(),
      mint: tokens_only(share, -1_270_072_992),
    },
  )
}

test mints_another_name() fail {
  let tx = example.settle_tx()
  run(
    Transaction {
      ..tx,
      mint: assets.merge(tx.mint, tokens_only(misnamed(share), 1)),
    },
  )
}

test wrong_total_shares() fail {
  run(with_settled(VaultDatum { ..settled(), total_shares: 48_729_927_006 }))
}

test wrong_nav() fail {
  run(with_settled(VaultDatum { ..settled(), nav: 66_760_000_001 }))
}

test wrong_invested() fail {
  run(with_settled(VaultDatum { ..settled(), invested: 60_000_000_001 }))
}

test wrong_cost() fail {
  run(with_settled(VaultDatum { ..settled(), cost: 45_000_000_001 }))
}

test wrong_last_activity() fail {
  run(with_settled(VaultDatum { ..settled(), last_activity: t1 + 1 }))
}

// ## Valuation

fn with_valuations(valuations: List<Valuation>) -> SettleRedeemer {
  SettleRedeemer { ..example.settle(), valuations }
}

fn value_x(value: Int) -> Valuation {
  Valuation { pool_idx: 0, pool_ref: 1, oracle_ref: 2, value }
}

fn value_y(value: Int) -> Valuation {
  Valuation { pool_idx: 1, pool_ref: 3, oracle_ref: 4, value }
}

test overvalued() fail {
  run_with(
    with_valuations([value_x(40_000_000_001), value_y(20_000_000_000)]),
    with_settled(
      VaultDatum { ..settled(), invested: 60_000_000_001, nav: 66_760_000_000 },
    ),
  )
}

test undervalued() fail {
  run_with(
    with_valuations([value_x(39_999_999_999), value_y(20_000_000_000)]),
    with_settled(
      VaultDatum { ..settled(), invested: 59_999_999_999, nav: 66_759_999_999 },
    ),
  )
}

test missing_valuation() fail {
  run_with(with_valuations([value_x(40_000_000_000)]), example.settle_tx())
}

test extra_valuation() fail {
  run_with(
    with_valuations(
      [value_x(40_000_000_000), value_y(20_000_000_000), value_y(0)],
    ),
    example.settle_tx(),
  )
}

test valued_with_another_pool() fail {
  run_with(
    with_valuations([value_y(40_000_000_000), value_y(20_000_000_000)]),
    example.settle_tx(),
  )
}

/// A single way of valuing everything, without any order
fn empty_tx(
  before: Assets,
  invested: Int,
  nav: Int,
  price: Rational,
  timestamp: Int,
) -> Transaction {
  Transaction {
    ..example.settle_tx(),
    inputs: [vault_input(before, initial()), v1.manager_input()],
    outputs: [
      vault_output(
        before,
        VaultDatum { ..initial(), invested, nav, last_activity: t1 },
      ),
    ],
    reference_inputs: replace(
      example.market_refs(t1),
      2,
      oracle_ref(92, feed_x, price, timestamp),
    ),
    mint: assets.zero,
  }
}

fn no_orders(valuations: List<Valuation>) -> SettleRedeemer {
  SettleRedeemer { indices: example.indices, manager_in: 1, valuations }
}

/// Nothing is set aside, because the cost is 45,000
test without_orders() {
  run_with(
    no_orders([value_x(40_000_000_000)]),
    empty_tx(
      vault_value(10_000_000_000, [(lp_x, 39_000_000_000)]),
      40_000_000_000,
      50_000_000_000,
      Rational(1, 4),
      t1 - 600_000,
    ),
  )
}

test oracle_is_too_old() fail {
  run_with(
    no_orders([value_x(40_000_000_000)]),
    empty_tx(
      vault_value(10_000_000_000, [(lp_x, 39_000_000_000)]),
      40_000_000_000,
      50_000_000_000,
      Rational(1, 4),
      t1 - 600_001,
    ),
  )
}

/// The oracle is 4% above the pool, so the value is 2% higher
test pool_is_far_from_oracle() fail {
  run_with(
    no_orders([value_x(40_792_156_108)]),
    empty_tx(
      vault_value(10_000_000_000, [(lp_x, 39_000_000_000)]),
      40_792_156_108,
      50_792_156_108,
      Rational(26, 100),
      t1,
    ),
  )
}

/// The same, with 1%
test pool_is_close_to_oracle() {
  run_with(
    no_orders([value_x(40_199_502_484)]),
    empty_tx(
      vault_value(10_000_000_000, [(lp_x, 39_000_000_000)]),
      40_199_502_484,
      50_199_502_484,
      Rational(2525, 10000),
      t1,
    ),
  )
}

/// 8,000 X left after removing liquidity are worth 2,000 Ada
fn leftover_value(asset: AssetClass) -> Assets {
  vault_value(10_000_000_000, [(lp_x, 39_000_000_000), (asset, 8_000_000_003)])
}

test leftover_asset() {
  run_with(
    no_orders([value_x(40_000_000_000), value_x(0)]),
    empty_tx(
      leftover_value(token_x),
      42_000_000_000,
      52_000_000_000,
      Rational(1, 4),
      t1,
    ),
  )
}

/// The claimed value doesn't matter
test leftover_asset_overvalued() fail {
  run_with(
    no_orders([value_x(40_000_000_000), value_x(3_000_000_000)]),
    empty_tx(
      leftover_value(token_x),
      43_000_000_000,
      53_000_000_000,
      Rational(1, 4),
      t1,
    ),
  )
}

test leftover_asset_of_another_pool() fail {
  run_with(
    no_orders([value_x(40_000_000_000), value_x(0)]),
    empty_tx(
      leftover_value(token_y),
      42_000_000_000,
      52_000_000_000,
      Rational(1, 4),
      t1,
    ),
  )
}

test pool_is_fake() fail {
  run(
    with_ref(
      example.settle_tx(),
      1,
      input(
        91,
        pool_output(
          misnamed(pool_nft),
          token_x,
          lp_x,
          2_000_000_000_000,
          8_000_000_000_000,
          3_900_000_000_000,
        ),
      ),
    ),
  )
}

test oracle_is_fake() fail {
  run(
    with_ref(
      example.settle_tx(),
      2,
      oracle_ref(92, misnamed(feed_x), Rational(1, 4), t1),
    ),
  )
}

// ## Orders

/// The vault stays as it should be, unlike what the order gets
fn with_alice(order: Output, payout: Output) -> Transaction {
  example.settle_tx()
    |> with_input(1, input(1, order))
    |> with_output(0, payout)
}

fn with_bob(order: Output, payout: Output) -> Transaction {
  example.settle_tx()
    |> with_input(2, input(2, order))
    |> with_output(1, payout)
}

fn alice_payout(lovelace: Int, shares: Int) -> Output {
  output(wallet(alice_key), value(lovelace, [(share, shares)]))
}

test deposit_gets_fewer_shares() fail {
  run(with_alice(alice_order(), alice_payout(2_000_000, 729_927_006)))
}

test deposit_gets_another_token() fail {
  run(
    with_alice(
      alice_order(),
      output(
        wallet(alice_key),
        value(2_000_000, [(misnamed(share), 729_927_007)]),
      ),
    ),
  )
}

test deposit_pays_a_higher_fee() fail {
  run(with_alice(alice_order(), alice_payout(1_999_999, 729_927_007)))
}

test paid_to_someone_else() fail {
  run(
    with_alice(
      alice_order(),
      output(wallet(bob_key), value(2_000_000, [(share, 729_927_007)])),
    ),
  )
}

fn alice_order_with(action: Action, min_out: Int) -> Output {
  order_output(1_002_300_000, [], order(alice_key, action, min_out))
}

test deposit_below_min_out() fail {
  run(
    with_alice(
      alice_order_with(Deposit(1_000_000_000), 729_927_008),
      alice_payout(2_000_000, 729_927_008),
    ),
  )
}

test paused_deposit() fail {
  run(with_params(ParamsDatum { ..params(), paused: True }))
}

/// Only Bob's order
fn bob_only() -> Transaction {
  Transaction {
    ..example.settle_tx(),
    inputs: [
      vault_input(initial_value(), initial()),
      input(2, bob_order()),
      v1.manager_input(),
    ],
    outputs: [
      output(wallet(bob_key), value(2_742_000_000, [])),
      vault_output(
        vault_value(
          7_260_000_000,
          [(lp_x, 39_000_000_000), (lp_y, 3_125_000_000)],
        ),
        VaultDatum {
          ..settled(),
          total_shares: 48_000_000_000,
          nav: 65_760_000_000,
        },
      ),
    ],
    mint: tokens_only(share, -2_000_000_000),
  }
}

fn bob_only_redeemer() -> SettleRedeemer {
  SettleRedeemer {
    ..example.settle(),
    indices: Indices { ..example.indices, vault_out: 1 },
    manager_in: 2,
  }
}

test paused_withdrawal() {
  run_with(
    bob_only_redeemer(),
    with_ref(
      bob_only(),
      0,
      params_ref(ParamsDatum { ..params(), paused: True }),
    ),
  )
}

fn bob_payout(lovelace: Int, shares: Int) -> Output {
  output(wallet(bob_key), value(lovelace, [(share, shares)]))
}

test withdrawal_gets_less() fail {
  run(with_bob(bob_order(), bob_payout(2_741_999_999, 0)))
}

test withdrawal_below_min_out() fail {
  run(
    with_bob(
      order_output(
        2_300_000,
        [(share, 2_000_000_000)],
        order(bob_key, Withdraw(2_000_000_000), 2_740_000_001),
      ),
      bob_payout(2_742_000_001, 0),
    ),
  )
}

fn bob_order_with_more() -> Output {
  order_output(
    2_300_000,
    [(share, 2_000_000_005)],
    order(bob_key, Withdraw(2_000_000_000), 2_740_000_000),
  )
}

test withdrawal_returns_the_rest() {
  run(with_bob(bob_order_with_more(), bob_payout(2_742_000_000, 5)))
}

test withdrawal_keeps_the_rest() fail {
  run(with_bob(bob_order_with_more(), bob_payout(2_742_000_000, 4)))
}

/// A single order, whatever it does to the vault
fn single(
  order: Output,
  payout: Output,
  lovelace: Int,
  shares: Int,
) -> Transaction {
  Transaction {
    ..bob_only(),
    inputs: [
      vault_input(initial_value(), initial()),
      input(2, order),
      v1.manager_input(),
    ],
    outputs: [
      payout,
      vault_output(
        assets.merge(initial_value(), assets.from_lovelace(lovelace)),
        VaultDatum {
          ..settled(),
          total_shares: 50_000_000_000 + shares,
          nav: 68_500_000_000 + lovelace,
        },
      ),
    ],
    mint: if shares == 0 {
      assets.zero
    } else {
      tokens_only(share, shares)
    },
  }
}

test single_deposit() {
  run_with(
    bob_only_redeemer(),
    single(
      alice_order(),
      alice_payout(2_000_000, 729_927_007),
      1_000_000_000,
      729_927_007,
    ),
  )
}

/// Would withdraw lovelace, by burning shares of the manager rounded the wrong way
test negative_deposit() fail {
  run_with(
    bob_only_redeemer(),
    single(
      alice_order_with(Deposit(-1_000_000_000), -729_927_008),
      output(wallet(alice_key), value(2_002_300_000, [])),
      -1_000_000_000,
      -729_927_008,
    ),
  )
}

test negative_withdrawal() fail {
  run_with(
    bob_only_redeemer(),
    single(
      order_output(
        2_300_000,
        [],
        order(bob_key, Withdraw(-1_000_000_000), -1_370_000_000),
      ),
      bob_payout(2_000_000, 1_000_000_000),
      1_370_000_000,
      1_000_000_000,
    ),
  )
}

test empty_deposit() fail {
  run_with(
    bob_only_redeemer(),
    single(
      alice_order_with(Deposit(0), 0),
      alice_payout(1_002_000_000, 0),
      0,
      0,
    ),
  )
}

test empty_withdrawal() fail {
  run_with(
    bob_only_redeemer(),
    single(
      order_output(2_300_000, [], order(bob_key, Withdraw(0), 0)),
      bob_payout(2_000_000, 0),
      0,
      0,
    ),
  )
}

// ## Attacks

/// Two orders of the same user need two payouts
test shared_payout() fail {
  run_with(
    SettleRedeemer { ..example.settle(), manager_in: 4 },
    Transaction {
      ..example.settle_tx(),
      inputs: [
        vault_input(initial_value(), initial()),
        input(1, alice_order()),
        input(2, bob_order()),
        input(3, alice_order()),
        v1.manager_input(),
      ],
      outputs: [
        alice_payout(2_000_000, 729_927_007),
        bob_payout(2_742_000_000, 0),
        vault_output(
          assets.merge(settled_value(), assets.from_lovelace(1_000_000_000)),
          VaultDatum {
            ..settled(),
            total_shares: 49_459_854_014,
            nav: 67_760_000_000,
          },
        ),
      ],
      mint: tokens_only(share, -540_145_986),
    },
  )
}

/// Every order must be filled, since the order's script lets all of them be spent.
test order_is_not_filled() fail {
  run_with(
    SettleRedeemer { ..example.settle(), manager_in: 4 },
    Transaction {
      ..example.settle_tx(),
      inputs: [
        vault_input(initial_value(), initial()),
        input(1, alice_order()),
        input(2, bob_order()),
        input(3, bob_order()),
        v1.manager_input(),
      ],
    },
  )
}

/// The manager chose `datum` in the DEX order
fn with_return(datum: Order) -> Transaction {
  single(
    output_with(vault, value(1_002_300_000, []), datum),
    alice_payout(2_000_000, 729_927_007),
    1_000_000_000,
    729_927_007,
  )
}

test return_disguised_as_deposit() fail {
  run_with(
    bob_only_redeemer(),
    with_return(order(alice_key, Deposit(1_000_000_000), 0)),
  )
}

/// Neither does this work with the token of the manager in it
test return_with_manager_token() fail {
  run_with(
    no_orders([value_x(40_000_000_000), value_y(20_000_000_000)]),
    Transaction {
      ..example.settle_tx(),
      inputs: [
        vault_input(initial_value(), initial()),
        input(1, output(vault, value(1_000_000_000, [(manager_at, 1)]))),
      ],
      outputs: [
        vault_output(
          initial_value(),
          VaultDatum {
            ..initial(),
            nav: 68_500_000_000,
            invested: 60_000_000_000,
            last_activity: t1,
          },
        ),
      ],
      mint: assets.zero,
    },
  )
}

/// Another vault could be satisfied by the same payouts
test along_with_another_script() fail {
  let tx = example.settle_tx()
  run(
    Transaction {
      ..tx,
      inputs: [
        vault_input(initial_value(), initial()),
        input(1, alice_order()),
        input(2, bob_order()),
        v1.manager_input(),
        input(
          81,
          output_with(
            address.from_script(other_hash),
            initial_value(),
            initial(),
          ),
        ),
      ],
    },
  )
}

test along_with_a_dex_order() fail {
  run(
    Transaction {
      ..example.settle_tx(),
      inputs: [
        vault_input(initial_value(), initial()),
        input(1, alice_order()),
        input(2, bob_order()),
        v1.manager_input(),
        input(81, example.zap_in_order()),
      ],
    },
  )
}

test order_without_datum() fail {
  run(
    with_alice(
      output(orders, value(1_002_300_000, [])),
      alice_payout(2_000_000, 729_927_007),
    ),
  )
}

// ## Certificates

test register() {
  settle.settle.publish(
    params_st,
    vault_st,
    Void,
    RegisterCredential { credential: Script(settle_hash), deposit: Never },
    placeholder,
  )
}

test unregister() fail {
  settle.settle.publish(
    params_st,
    vault_st,
    Void,
    UnregisterCredential { credential: Script(settle_hash), refund: Never },
    placeholder,
  )
}
