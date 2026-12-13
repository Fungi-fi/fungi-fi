use bonsai/v2/datums.{Cancel, Deposit, Fill, Order}
use cardano/address.{Script, VerificationKey}
use cardano/transaction.{Output, Transaction, placeholder}
use enoki/order
use tests/enoki/example.{
  alice_order, order_output, orders, other_hash, rebalance_hash, settle_hash,
}
use tests/fixtures.{input, output, output_with, ref, value}
use tests/v1/example.{alice_key, bob_key, fee_input, wallet} as v1

fn fill(tx: Transaction) -> Bool {
  order.order.spend(settle_hash, None, Fill, ref(1), tx)
}

test filled() {
  fill(example.settle_tx())
}

test filled_without_settling() fail {
  fill(Transaction { ..example.settle_tx(), withdrawals: [] })
}

/// Rebalancing can't take orders, even though it can spend from the vault
test filled_by_another_action() fail {
  fill(
    Transaction {
      ..example.settle_tx(),
      withdrawals: [
        Pair(Script(rebalance_hash), 0),
        Pair(Script(other_hash), 0),
        Pair(VerificationKey(settle_hash), 0),
      ],
    },
  )
}

fn cancel(order: Output, signatory: ByteArray) -> Bool {
  order.order.spend(
    settle_hash,
    None,
    Cancel,
    ref(1),
    Transaction {
      ..placeholder,
      inputs: [input(1, order), fee_input(signatory)],
      outputs: [output(wallet(signatory), order.value)],
      extra_signatories: [signatory],
    },
  )
}

test cancelled_by_owner() {
  cancel(alice_order(), alice_key)
}

test cancelled_by_someone_else() fail {
  cancel(alice_order(), bob_key)
}

/// Even when the order can never be filled
test invalid_order_is_cancelled() {
  let datum: Data = [alice_key, "invalid"]
  cancel(output_with(orders, value(5_000_000, []), datum), alice_key)
}

test invalid_order_is_cancelled_by_someone_else() fail {
  let datum: Data = [alice_key, bob_key]
  cancel(output_with(orders, value(5_000_000, []), datum), bob_key)
}

/// The payout's address doesn't give any right
test cancelled_by_recipient() fail {
  cancel(
    order_output(
      1_002_300_000,
      [],
      Order {
        owner: alice_key,
        payout: wallet(bob_key),
        action: Deposit(1_000_000_000),
        fee: 300_000,
        min_out: 0,
      },
    ),
    bob_key,
  )
}
