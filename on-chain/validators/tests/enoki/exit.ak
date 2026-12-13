use aiken/interval
use bonsai/v2/datums.{ExitRedeemer, VaultDatum}
use cardano/address.{Script}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{Input, Output, Transaction, placeholder}
use enoki/exit
use tests/enoki/example.{
  exit_hash, initial, initial_value, return_output, sent, sent_value, share,
  vault, vault_input, vault_output, vault_st, vault_value, zap_in_order,
}
use tests/fixtures.{input, misnamed, output, output_with, params_st, value}
use tests/v1/example.{
  carol_key, external, lp_x, lp_y, range, replace, t1, tokens_only, wallet,
} as v1

const timeout = t1 - 80_000_000 + 1_209_600_000

fn run(tx: Transaction) -> Bool {
  run_with(1_000_000_000, tx)
}

fn run_with(shares: Int, tx: Transaction) -> Bool {
  exit.exit.withdraw(
    params_st,
    vault_st,
    ExitRedeemer { ..example.exit(), shares },
    Script(exit_hash),
    tx,
  )
}

fn with_output(item: Output) -> Transaction {
  let tx = example.exit_tx()
  Transaction { ..tx, outputs: replace(tx.outputs, 0, item) }
}

fn value_after() -> Assets {
  vault_value(9_800_000_000, [(lp_x, 38_220_000_000), (lp_y, 3_062_500_000)])
}

fn after() -> VaultDatum {
  VaultDatum {
    ..initial(),
    total_shares: 49_000_000_000,
    nav: 63_700_000_000,
    invested: 56_840_000_000,
    cost: 44_100_000_000,
  }
}

test valid() {
  run(with_output(vault_output(value_after(), after())))
}

test before_timeout() fail {
  run(Transaction { ..example.exit_tx(), validity_range: range(timeout) })
}

test range_is_too_wide() fail {
  run(
    Transaction {
      ..example.exit_tx(),
      validity_range: interval.between(timeout + 1, timeout + 300_002),
    },
  )
}

test burns_less() fail {
  run(
    Transaction { ..example.exit_tx(), mint: tokens_only(share, -999_999_999) },
  )
}

test burns_another_token() fail {
  run(
    Transaction {
      ..example.exit_tx(),
      mint: tokens_only(misnamed(share), -1_000_000_000),
    },
  )
}

fn with_value(value: Assets) -> Transaction {
  with_output(vault_output(value, after()))
}

test takes_more_lovelace() fail {
  run(with_value(assets.merge(value_after(), assets.from_lovelace(-1))))
}

test takes_more_lp() fail {
  run(with_value(assets.merge(value_after(), tokens_only(lp_y, -1))))
}

test moves_the_vault() fail {
  run(with_output(output_with(external, value_after(), after())))
}

test wrong_total_shares() fail {
  run(
    with_output(
      vault_output(value_after(), VaultDatum { ..after(), total_shares: 1 }),
    ),
  )
}

test wrong_nav() fail {
  run(
    with_output(vault_output(value_after(), VaultDatum { ..after(), nav: 1 })),
  )
}

test wrong_invested() fail {
  run(
    with_output(
      vault_output(value_after(), VaultDatum { ..after(), invested: 1 }),
    ),
  )
}

test wrong_cost() fail {
  run(
    with_output(vault_output(value_after(), VaultDatum { ..after(), cost: 1 })),
  )
}

test updates_activity() fail {
  run(
    with_output(
      vault_output(
        value_after(),
        VaultDatum { ..after(), last_activity: timeout + 1 },
      ),
    ),
  )
}

/// Mints shares
test negative_shares() fail {
  run_with(
    -1_000_000_000,
    Transaction {
      ..with_output(
        vault_output(
          vault_value(
            10_200_000_000,
            [(lp_x, 39_780_000_000), (lp_y, 3_187_500_000)],
          ),
          VaultDatum {
            ..initial(),
            total_shares: 51_000_000_000,
            nav: 66_300_000_000,
            invested: 59_160_000_000,
            cost: 45_900_000_000,
          },
        ),
      ),
      mint: tokens_only(share, 1_000_000_000),
    },
  )
}

test no_shares() fail {
  run_with(
    0,
    Transaction {
      ..with_output(vault_output(initial_value(), initial())),
      mint: assets.zero,
    },
  )
}

/// A third of 10 base units, rounded down
test rounds_in_favor_of_the_vault() {
  let before = VaultDatum { ..initial(), total_shares: 3, nav: 10 }
  let before = VaultDatum { ..before, invested: 10, cost: 10 }
  run_with(
    1,
    Transaction {
      ..example.exit_tx(),
      inputs: [vault_input(vault_value(10_000_000, [(lp_x, 10)]), before)],
      outputs: [
        vault_output(
          vault_value(6_666_667, [(lp_x, 7)]),
          VaultDatum { ..before, total_shares: 2, nav: 7, invested: 7, cost: 7 },
        ),
      ],
      mint: tokens_only(share, -1),
    },
  )
}

// ## Attacks

/// Exits along with something else. The vault doesn't account for it.
fn along_with(item: Output) -> Transaction {
  let tx = example.exit_tx()
  expect [vault, carol] = tx.inputs
  Transaction { ..tx, inputs: [vault, carol, input(81, item)] }
}

test along_with_a_wallet() {
  run(along_with(output(wallet(carol_key), value(2_000_000, []))))
}

test along_with_a_return() fail {
  run(along_with(return_output(value(2_000_000, [(lp_y, 155_500_000)]))))
}

/// Whoever fills or cancels this DEX order has to pay at the vault's address. Its
/// output would do, and the order could be kept.
test along_with_a_dex_order() fail {
  run(along_with(zap_in_order()))
}

/// What is in flight is left to the others
test with_pending_orders() {
  let before = sent()
  let part = fn(amount) {
    amount - amount * 1_000_000_000 / before.total_shares
  }
  run(
    Transaction {
      ..example.exit_tx(),
      inputs: [
        vault_input(sent_value(), before),
        input(1, output(wallet(carol_key), value(5_000_000, []))),
      ],
      outputs: [
        vault_output(
          vault_value(
            part(7_256_000_000),
            [(lp_x, part(39_000_000_000)), (lp_y, part(3_125_000_000))],
          ),
          VaultDatum {
            ..before,
            total_shares: before.total_shares - 1_000_000_000,
            nav: part(before.nav),
            invested: part(before.invested),
            cost: part(before.cost),
          },
        ),
      ],
      validity_range: range(t1 + 600_000 + 1_209_600_001),
    },
  )
}

test not_the_vault() fail {
  let item: Input = input(
    0,
    output_with(
      vault,
      assets.merge(initial_value(), tokens_only(vault_st, -1)),
      initial(),
    ),
  )
  let tx = example.exit_tx()
  run(
    Transaction {
      ..tx,
      inputs: replace(tx.inputs, 0, item),
      outputs: [
        vault_output(
          assets.merge(value_after(), tokens_only(vault_st, -1)),
          after(),
        ),
      ],
    },
  )
}

// ## Certificates

test register() {
  exit.exit.publish(
    params_st,
    vault_st,
    Void,
    RegisterCredential { credential: Script(exit_hash), deposit: Never },
    placeholder,
  )
}

test unregister() fail {
  exit.exit.publish(
    params_st,
    vault_st,
    Void,
    UnregisterCredential { credential: Script(exit_hash), refund: Never },
    placeholder,
  )
}
