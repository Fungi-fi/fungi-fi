use cardano/transaction.{Transaction, placeholder}
use one_shot_token
use tests/fixtures.{params_st, policy, ref, tokens}

fn mint(spent: Int) -> Bool {
  let tx = Transaction {
    ..placeholder,
    inputs: [
      fixtures.input(7, fixtures.output(fixtures.user, fixtures.value(1, []))),
      fixtures.input(
        spent,
        fixtures.output(fixtures.user, fixtures.value(1, [])),
      ),
    ],
    mint: tokens(params_st, 1),
  }
  one_shot_token.one_shot_token.mint(ref(1), Void, policy(params_st), tx)
}

test with_unique_input() {
  mint(1)
}

/// The Plutarch script returned `False` here, which Plutus V2 accepts.
test without_unique_input() fail {
  mint(2)
}
