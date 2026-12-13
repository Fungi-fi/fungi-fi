//// What the adapters of `bonsai/v1/dex` and `bonsai/v1/oracle` must reject.

use aiken/builtin
use aiken/cbor
use bonsai/types.{AssetClass}
use bonsai/v1/datums.{MinswapV2, PoolConfig, Rational}
use bonsai/v1/dex.{
  DexOrderView, PoolView, StepRemove, StepSwap, StepZapIn, StepZapOut,
}
use bonsai/v1/oracle
use cardano/address.{Script, VerificationKey}
use cardano/transaction.{Output}
use minswap/types.{
  Asset, DAOSpecificAmount, Deposit, OAMSignature, OrderDatum, OrderStep,
  PoolDatum, SpecificAmount, SwapExactIn, ZapOut,
} as minswap
use tests/enoki/example.{dex_order_datum, dex_owner, vault} as enoki
use tests/fixtures.{misnamed, output_with, unknown, value}
use tests/v1/example.{
  alice_key, dex_orders_y, external, feed_x, feed_y, lp_x, lp_y, manager_key,
  oracle_ref, pool_datum, pool_nft, pool_output, pool_x, token_x, token_y,
  wallet,
}

// ## Pools

fn read_pool(reserve_a: Int, reserve_b: Int, lp_supply: Int) -> PoolView {
  dex.read_pool(
    pool_x(),
    pool_output(pool_nft, token_x, lp_x, reserve_a, reserve_b, lp_supply),
  )
}

/// What is in the datum, and not in the value
test pool() {
  read_pool(1, 2, 3) == PoolView { reserve_a: 1, reserve_b: 2, lp_supply: 3 }
}

test pool_needs_reserve_a() fail {
  read_pool(0, 2, 3) == PoolView { reserve_a: 0, reserve_b: 2, lp_supply: 3 }
}

test pool_needs_reserve_b() fail {
  read_pool(1, 0, 3) == PoolView { reserve_a: 1, reserve_b: 0, lp_supply: 3 }
}

test pool_needs_lp_supply() fail {
  read_pool(1, 2, 0) == PoolView { reserve_a: 1, reserve_b: 2, lp_supply: 0 }
}

test pool_needs_nft() fail {
  let output = pool_output(misnamed(pool_nft), token_x, lp_x, 1, 2, 3)
  dex.read_pool(pool_x(), output).reserve_a == 1
}

test pool_needs_asset() fail {
  let output = pool_output(pool_nft, token_y, lp_x, 1, 2, 3)
  dex.read_pool(pool_x(), output).reserve_a == 1
}

test pool_needs_lp_asset() fail {
  let output = pool_output(pool_nft, token_x, lp_y, 1, 2, 3)
  dex.read_pool(pool_x(), output).reserve_a == 1
}

/// Without Ada, `reserve_a` is something else
test pool_needs_ada() fail {
  let output = Output {
    ..pool_output(pool_nft, token_x, lp_x, 1, 2, 3),
    datum: transaction.InlineDatum(
      PoolDatum {
        ..pool_datum(token_x, 1, 2, 3),
        asset_a: Asset { policy_id: unknown.1st, asset_name: unknown.2nd },
      },
    ),
  }
  dex.read_pool(pool_x(), output).reserve_a == 1
}

/// The Ada/SNEK pool on mainnet, output 551bdfb5...#2
test mainnet_pool() {
  let nft: AssetClass = (
    #"f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c",
    "MSP",
  )
  let snek: AssetClass = (
    #"279c909f348e533da5808898f87f9a14bb2c3dfbbacccd631d927a3f",
    "SNEK",
  )
  let lp: AssetClass = (
    nft.1st,
    #"2ffadbb87144e875749122e0bbb9f535eeaa7f5660c6c4a91bcc4121e477f08d",
  )
  expect Some(datum) = cbor.deserialise(
    #"d8799fd8799fd87a9f581c1eae96baf29e27682ea3f815aba361a0c6059d45e4bfbe95bbd2f44affffd8799f4040ffd8799f581c279c909f348e533da5808898f87f9a14bb2c3dfbbacccd631d927a3f44534e454bff1b00000005da0770e51b000001c6f47bf41c1a2b94b81b18641864d8799f190e52ffd87980ff",
  )
  let output = output_with(
    external,
    value(
      1_954_034_547_135,
      [(nft, 1), (snek, 731_192_489), (lp, 9_223_372_011_722_018_596)],
    ),
    datum,
  )
  dex.read_pool(
    PoolConfig { ..pool_x(), pool_nft: nft, lp_asset: lp, asset_b: snek },
    output,
  ) == PoolView {
    reserve_a: 1_954_016_916_508,
    reserve_b: 731_166_747,
    lp_supply: 25_132_757_221,
  }
}

// ## Orders

/// The example's zap-in, after a change
fn read_order(update: fn(OrderDatum) -> OrderDatum) -> DexOrderView {
  let datum = dex_order_datum(
    dex_orders_y,
    StepZapIn { amount: 1_000, min_lp: 10 },
  )
  dex.read_order(
    MinswapV2,
    output_with(dex_orders_y, value(5_000, []), update(datum)),
  )
}

fn read_step(step: OrderStep) -> dex.DexStep {
  read_order(fn(order) { OrderDatum { ..order, step } }).step
}

test order() {
  read_order(fn(order) { order }) == DexOrderView {
    owner: dex_owner,
    destination: vault,
    lp_asset: lp_y,
    step: StepZapIn { amount: 1_000, min_lp: 10 },
    batcher_fee: 2_000_000,
  }
}

test order_of_a_key() {
  read_order(
    fn(order) { OrderDatum { ..order, canceller: OAMSignature(alice_key) } },
  ).owner == VerificationKey(alice_key)
}

test order_steps() {
  let amount = SpecificAmount(7)
  and {
    read_step(
      minswap.Withdraw {
        withdrawal_amount_option: amount,
        minimum_asset_a: 1,
        minimum_asset_b: 2,
        killable: True,
      },
    ) == StepRemove { amount: 7, min_a: 1, min_b: 2 },
    read_step(
      SwapExactIn {
        a_to_b_direction: False,
        swap_amount_option: amount,
        minimum_receive: 1,
        killable: True,
      },
    ) == StepSwap { amount: 7, min_out_ada: 1 },
    read_step(
      ZapOut {
        a_to_b_direction: False,
        withdrawal_amount_option: amount,
        minimum_receive: 1,
        killable: True,
      },
    ) == StepZapOut { amount: 7, min_out_ada: 1 },
  }
}

/// What it costs is either the fee or the tip
test order_expiry() {
  let cost = fn(tip) {
    read_order(
      fn(order) { OrderDatum { ..order, expiry_setting_opt: Some((1, tip)) } },
    ).batcher_fee
  }
  and {
    cost(1_999_999) == 2_000_000,
    cost(2_000_001) == 2_000_001,
  }
}

test order_refunds_someone_else() fail {
  read_order(
    fn(order) { OrderDatum { ..order, refund_receiver: wallet(manager_key) } },
  ).batcher_fee == 2_000_000
}

test order_pays_someone_else() fail {
  read_order(
    fn(order) { OrderDatum { ..order, success_receiver: wallet(manager_key) } },
  ).batcher_fee == 2_000_000
}

test order_deposits_both_assets() fail {
  read_step(
    Deposit {
      deposit_amount_option: DAOSpecificAmount {
        deposit_amount_a: 1_000,
        deposit_amount_b: 1,
      },
      minimum_lp: 10,
      killable: False,
    },
  ) == StepZapIn { amount: 1_000, min_lp: 10 }
}

test order_swaps_ada() fail {
  read_step(
    SwapExactIn {
      a_to_b_direction: True,
      swap_amount_option: SpecificAmount(7),
      minimum_receive: 1,
      killable: False,
    },
  ) == StepSwap { amount: 7, min_out_ada: 1 }
}

test order_zaps_out_to_the_other_asset() fail {
  read_step(
    ZapOut {
      a_to_b_direction: True,
      withdrawal_amount_option: SpecificAmount(7),
      minimum_receive: 1,
      killable: False,
    },
  ) == StepZapOut { amount: 7, min_out_ada: 1 }
}

/// Replaces a field with any data, encoded like Minswap's constructors
fn with_field(index: Int, field: Data) -> DexOrderView {
  let datum: Data = dex_order_datum(
    dex_orders_y,
    StepZapIn { amount: 1_000, min_lp: 10 },
  )
  let fields = builtin.un_constr_data(datum).2nd
  dex.read_order(
    MinswapV2,
    output_with(
      dex_orders_y,
      value(5_000, []),
      builtin.constr_data(0, example.replace(fields, index, field)),
    ),
  )
}

fn constr(tag: Int, fields: List<Data>) -> Data {
  builtin.constr_data(tag, fields)
}

fn int(value: Int) -> Data {
  builtin.i_data(value)
}

fn bytes(value: ByteArray) -> Data {
  builtin.b_data(value)
}

/// Checks the encoding too: the others would fail for any reason
test order_with_field() {
  and {
    with_field(0, constr(2, [bytes("owner")])).owner == Script("owner"),
    with_field(2, constr(0, [])).destination == vault,
    with_field(4, constr(0, [])).destination == vault,
    with_field(
      6,
      constr(4, [constr(0, [int(7), int(0)]), int(3), constr(0, [])]),
    ).step == StepZapIn { amount: 7, min_lp: 3 },
    with_field(8, constr(0, [builtin.list_data([int(1), int(5_000_000)])])).batcher_fee == 5_000_000,
  }
}

/// `OAMSpendScript`
test order_cancelled_by_spending() fail {
  with_field(0, constr(1, [bytes("owner")])).destination == vault
}

/// `OAMMintScript`, which the owner's script could never allow
test order_cancelled_by_minting() fail {
  with_field(0, constr(3, [bytes("owner")])).destination == vault
}

/// The vault could never spend it, if nobody knows the datum
test order_refunded_with_a_datum_hash() fail {
  with_field(2, constr(1, [bytes("hash")])).destination == vault
}

test order_paid_with_a_datum_hash() fail {
  with_field(4, constr(1, [bytes("hash")])).destination == vault
}

test order_paid_with_an_inline_datum() fail {
  with_field(4, constr(2, [bytes("hash")])).destination == vault
}

/// `DAOAll`: the amount isn't what is traded
test order_deposits_everything() fail {
  with_field(6, constr(4, [constr(1, [int(7), int(0)]), int(3), constr(0, [])])).destination == vault
}

/// `WAOAll`
test order_withdraws_everything() fail {
  with_field(6, constr(5, [constr(1, [int(7)]), int(1), int(2), constr(0, [])])).destination == vault
}

/// `StopLoss`, with the same fields as a swap
test order_is_a_stop_loss() fail {
  with_field(6, constr(1, [constr(0, []), constr(0, [int(7)]), int(3)])).destination == vault
}

/// `WithdrawImbalance`
test order_withdraws_another_ratio() fail {
  with_field(
    6,
    constr(8, [constr(0, [int(7)]), int(1), int(1), int(1), constr(0, [])]),
  ).destination == vault
}

/// `Donation`
test order_is_a_donation() fail {
  with_field(6, constr(10, [])).destination == vault
}

// ## Oracles

fn read_price(price: Rational) -> Bool {
  oracle.read_price(oracle_ref(92, feed_x, price, 100).output, feed_x, 100) == price
}

test price() {
  read_price(Rational(1, 4))
}

test price_needs_feed() fail {
  let output = oracle_ref(92, feed_y, Rational(1, 4), 100).output
  oracle.read_price(output, feed_x, 100) == Rational(1, 4)
}

test price_rejects_zero() fail {
  read_price(Rational(0, 1))
}

test price_rejects_negative() fail {
  read_price(Rational(-1, 1))
}

test price_rejects_zero_denominator() fail {
  read_price(Rational(1, 0))
}

test price_rejects_negative_denominator() fail {
  read_price(Rational(1, -1))
}
