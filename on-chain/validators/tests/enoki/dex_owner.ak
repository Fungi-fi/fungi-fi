use bonsai/v2/datums.{VaultDatum}
use cardano/address.{Script}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Output, Transaction, placeholder,
}
use enoki/dex_owner as validators
use minswap/types.{OAMSignature, OrderDatum} as minswap
use tests/enoki/example.{
  dex_owner, params, params_ref, remove_order, return_output, sent, sent_value,
  vault_input, vault_output, vault_st, zap_in_order,
}
use tests/fixtures.{input, output, output_with, params_st, ref, unknown, value}
use tests/v1/example.{
  alice_key, external, fee_input, lp_x, manager_input, manager_key, range, t1,
  wallet,
} as v1

fn vault_ref() -> Input {
  input(95, vault_output(sent_value(), sent()))
}

/// Cancels the order of the example, as the manager. Up to 5 Ada can be missing.
fn cancel_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(1, zap_in_order()), manager_input()],
    reference_inputs: [params_ref(params())],
    outputs: [return_output(value(999_000_000, []))],
    validity_range: range(t1 + 2_000_000),
  }
}

fn run(tx: Transaction) -> Bool {
  validators.dex_owner.withdraw(params_st, vault_st, Void, dex_owner, tx)
}

test by_manager() {
  run(cancel_tx())
}

test by_spending() {
  let tx = cancel_tx()
  let own = input(
    2,
    output(
      address.from_script(
        #"c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6",
      ),
      value(1, []),
    ),
  )
  validators.dex_owner.spend(
    params_st,
    vault_st,
    None,
    Void,
    ref(2),
    Transaction { ..tx, inputs: [own, ..tx.inputs] },
  )
}

fn by_anyone(now: Int) -> Transaction {
  Transaction {
    ..cancel_tx(),
    inputs: [input(1, zap_in_order()), fee_input(alice_key)],
    reference_inputs: [params_ref(params()), vault_ref()],
    validity_range: range(now),
  }
}

const timeout = t1 + 600_000 + 1_209_600_000

test by_anyone_after_timeout() {
  run(by_anyone(timeout + 1))
}

test by_anyone_before_timeout() fail {
  run(by_anyone(timeout))
}

/// Anyone can write such a datum
test by_anyone_with_a_fake_vault() fail {
  run(
    Transaction {
      ..by_anyone(timeout),
      reference_inputs: [
        params_ref(params()),
        input(
          95,
          output_with(
            external,
            value(2_000_000, []),
            VaultDatum { ..sent(), last_activity: 0 },
          ),
        ),
      ],
    },
  )
}

fn refunded(outputs: List<Output>) -> Bool {
  run(Transaction { ..cancel_tx(), outputs })
}

test refunds_less() fail {
  refunded([return_output(value(998_999_999, []))])
}

test refunds_someone_else() fail {
  refunded([output(wallet(manager_key), value(1_004_000_000, []))])
}

/// The vault could never spend it, if nobody knows the datum
test refunds_with_a_datum_hash() fail {
  refunded(
    [
      Output {
        ..return_output(value(1_004_000_000, [])),
        datum: DatumHash(
          #"00000000000000000000000000000000000000000000000000000000000000ff",
        ),
      },
    ],
  )
}

/// `rebalance` would refuse it, and the order would stay pending
test refunds_with_another_token() fail {
  refunded([return_output(value(1_004_000_000, [(unknown, 1)]))])
}

test refunds_in_any_output() {
  refunded(
    [
      output(wallet(manager_key), value(5_000_000, [])),
      return_output(value(1_004_000_000, [])),
    ],
  )
}

/// Two orders
fn cancel_both(outputs: List<Output>) -> Bool {
  run(
    Transaction {
      ..cancel_tx(),
      inputs: [
        input(1, zap_in_order()),
        input(2, remove_order()),
        input(3, zap_in_order()),
        manager_input(),
      ],
      outputs,
    },
  )
}

fn zap_in_refund() -> Output {
  return_output(value(1_002_000_000, []))
}

fn remove_refund(lp: Int) -> Output {
  return_output(value(2_000_000, [(lp_x, lp)]))
}

test cancels_several() {
  cancel_both([zap_in_refund(), remove_refund(3_900_000_000), zap_in_refund()])
}

test shared_refund() fail {
  cancel_both([zap_in_refund(), remove_refund(3_900_000_000)])
}

test keeps_lp() fail {
  cancel_both([zap_in_refund(), remove_refund(3_899_999_999), zap_in_refund()])
}

/// The output of the vault would count as a refund
test along_with_the_vault() fail {
  let tx = cancel_tx()
  run(
    Transaction {
      ..tx,
      inputs: [vault_input(sent_value(), sent()), ..tx.inputs],
      outputs: [vault_output(sent_value(), sent())],
    },
  )
}

/// Something is wrong if it finds no order
test nothing_to_cancel() fail {
  run(Transaction { ..cancel_tx(), inputs: [manager_input()] })
}

/// Those of other users of the DEX aren't refunded
test ignores_other_owners() {
  let order = zap_in_order()
  expect InlineDatum(datum) = order.datum
  expect datum: OrderDatum = datum
  let other = Output {
    ..order,
    datum: InlineDatum(
      OrderDatum { ..datum, canceller: OAMSignature(alice_key) },
    ),
  }
  let tx = cancel_tx()
  run(Transaction { ..tx, inputs: [input(0, other), ..tx.inputs] })
}

// ## Certificates

test register() {
  validators.dex_owner.publish(
    params_st,
    vault_st,
    Void,
    RegisterCredential { credential: Script("owner"), deposit: Never },
    placeholder,
  )
}

test unregister() fail {
  validators.dex_owner.publish(
    params_st,
    vault_st,
    Void,
    UnregisterCredential { credential: Script("owner"), refund: Never },
    placeholder,
  )
}
