use bonsai/v2/datums.{ParamsDatum}
use cardano/address.{Credential, Script, VerificationKey}
use cardano/script_context.{ScriptContext, Spending}
use cardano/transaction.{Transaction}
use enoki/vault
use tests/enoki/example.{
  other_hash, params, params_ref, settle_hash, vault_hash,
}
use tests/fixtures.{input, misnamed, output, output_with, params_st, ref, value}
use tests/v1/example.{external, replace} as v1

fn with_withdrawal(credential: Credential) -> Transaction {
  Transaction {
    ..example.settle_tx(),
    withdrawals: [Pair(VerificationKey(settle_hash), 5), Pair(credential, 0)],
  }
}

fn run(tx: Transaction) -> Bool {
  vault.vault.spend(params_st, None, 0, ref(0), tx)
}

test spend_with_action() {
  run(with_withdrawal(Script(settle_hash)))
}

test spend_without_action() fail {
  run(Transaction { ..example.settle_tx(), withdrawals: [] })
}

test spend_with_another_script() fail {
  run(with_withdrawal(Script(other_hash)))
}

test spend_with_a_key() fail {
  run(with_withdrawal(VerificationKey(settle_hash)))
}

test mint_with_action() {
  vault.vault.mint(
    params_st,
    0,
    vault_hash,
    with_withdrawal(Script(settle_hash)),
  )
}

test mint_without_action() fail {
  vault.vault.mint(
    params_st,
    0,
    vault_hash,
    Transaction { ..example.settle_tx(), withdrawals: [] },
  )
}

test action_was_removed() fail {
  let tx = example.settle_tx()
  run(
    Transaction {
      ..tx,
      reference_inputs: replace(
        tx.reference_inputs,
        0,
        params_ref(ParamsDatum { ..params(), actions: [other_hash] }),
      ),
    },
  )
}

/// Anyone can write these, with their own script
fn with_fake_params(is_misnamed: Bool) -> Transaction {
  let datum: Data = ParamsDatum { ..params(), actions: [other_hash] }
  let value = if is_misnamed {
    value(5_000_000, [(misnamed(params_st), 1)])
  } else {
    value(5_000_000, [])
  }
  Transaction {
    ..with_withdrawal(Script(other_hash)),
    reference_inputs: [input(90, output_with(external, value, datum))],
  }
}

test fake_params() fail {
  run(with_fake_params(False))
}

test fake_params_with_another_token() fail {
  run(with_fake_params(True))
}

test params_without_datum() fail {
  run(
    Transaction {
      ..with_withdrawal(Script(settle_hash)),
      reference_inputs: [
        input(90, output(external, value(5_000_000, [(params_st, 1)]))),
      ],
    },
  )
}

/// E.g. voting or registering with this script
test other_purposes() fail {
  vault.vault.else(
    params_st,
    ScriptContext {
      transaction: example.settle_tx(),
      redeemer: 0,
      info: Spending { output: ref(0), datum: None },
    },
  )
}
