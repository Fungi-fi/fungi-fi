use aiken/builtin
use aiken/math
use bonsai/v1/datums.{Rational}
use bonsai/v2/fees.{realise, unrealised}

const ten_percent = Rational(1, 10)

test set_aside() {
  unrealised(60_000, 45_000, ten_percent) == 1_500
}

test set_aside_rounds_up() {
  unrealised(45_001, 45_000, ten_percent) == 1
}

test nothing_set_aside_after_a_loss() {
  unrealised(45_000, 60_000, ten_percent) == 0
}

/// A quarter of what is sold are earnings
test selling_with_a_gain() {
  realise(60_000, 45_000, 6_000, ten_percent) == (150, 54_000, 40_500)
}

test selling_everything() {
  realise(60_000, 45_000, 60_000, ten_percent) == (1_500, 0, 0)
}

/// The rest of the gain stays in the negative cost, for the next time
test selling_for_more_than_expected() {
  realise(60_000, 45_000, 61_000, ten_percent) == (1_500, 0, -1_000)
}

/// Nothing is left to compare with, until the vault is valued again
test selling_what_is_not_invested() {
  realise(0, -1_000, 500, ten_percent) == (0, 0, -1_500)
}

test selling_with_a_loss() {
  realise(45_000, 60_000, 5_000, ten_percent) == (0, 40_000, 55_000)
}

/// The loss of 15,000 is first recovered
test recovering_from_a_loss() {
  let (_, invested, cost) = realise(45_000, 60_000, 5_000, ten_percent)
  and {
    unrealised(invested + 15_000, cost, ten_percent) == 0,
    unrealised(invested + 15_010, cost, ten_percent) == 1,
  }
}

test adding_liquidity() {
  realise(60_000, 45_000, -1_002, ten_percent) == (0, 61_002, 46_002)
}

test nothing_received() {
  realise(60_000, 45_000, 0, ten_percent) == (0, 60_000, 45_000)
}

// ## Properties

type Case {
  invested: Int,
  cost: Int,
  received: Int,
  perf_fee: Rational,
}

fn byte(prng: PRNG) -> Option<(PRNG, Int)> {
  when prng is {
    Seeded { seed, choices } -> {
      let choice = builtin.index_bytearray(seed, 0)
      Some(
        (
          Seeded {
            seed: builtin.blake2b_256(seed),
            choices: builtin.cons_bytearray(choice, choices),
          },
          choice,
        ),
      )
    }
    Replayed { cursor, choices } ->
      if cursor >= 1 {
        let cursor = cursor - 1
        Some(
          (
            Replayed { cursor, choices },
            builtin.index_bytearray(choices, cursor),
          ),
        )
      } else {
        None
      }
  }
}

fn number(bytes: Int, total: Int, prng: PRNG) -> Option<(PRNG, Int)> {
  if bytes == 0 {
    Some((prng, total))
  } else {
    when byte(prng) is {
      Some((prng, value)) -> number(bytes - 1, total * 256 + value, prng)
      None -> None
    }
  }
}

/// Amounts of up to a million Ada, and selling up to what is invested
fn cases(prng: PRNG) -> Option<(PRNG, Case)> {
  when numbers([5, 5, 5, 1], prng) is {
    Some((prng, [invested, cost, received, fee])) ->
      Some(
        (
          prng,
          Case {
            invested: invested + 1,
            cost,
            received: received % ( invested + 1 ) + 1,
            perf_fee: Rational(fee, 255),
          },
        ),
      )
    _ -> None
  }
}

/// One for each size, in bytes
fn numbers(sizes: List<Int>, prng: PRNG) -> Option<(PRNG, List<Int>)> {
  when sizes is {
    [] -> Some((prng, []))
    [size, ..rest] ->
      when number(size, 0, prng) is {
        None -> None
        Some((prng, value)) ->
          when numbers(rest, prng) is {
            None -> None
            Some((prng, values)) -> Some((prng, [value, ..values]))
          }
      }
  }
}

/// What the vault is worth to its holders, when it has some Ada too
fn nav(lovelace: Int, invested: Int, cost: Int, perf_fee: Rational) -> Int {
  lovelace + invested - unrealised(invested, cost, perf_fee)
}

test paying_does_not_change_the_nav(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let before = nav(0, invested, cost, perf_fee)
  let (fee, invested, cost) = realise(invested, cost, received, perf_fee)
  let after = nav(received - fee, invested, cost, perf_fee)
  // Rounding
  math.abs(after - before) <= 1
}

test fee_is_at_most_what_was_set_aside(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let (fee, _, _) = realise(invested, cost, received, perf_fee)
  fee >= 0 && fee <= unrealised(invested, cost, perf_fee)
}

/// Selling it in two parts doesn't avoid the fee
test fee_is_the_same_in_parts(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let (all, _, _) = realise(invested, cost, invested, perf_fee)
  let (first, invested, cost) = realise(invested, cost, received, perf_fee)
  let (second, _, _) = realise(invested, cost, invested, perf_fee)
  math.abs(first + second - all) <= 1
}

test losses_are_carried(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  // Always a loss
  let cost = invested + cost
  let loss = cost - invested
  let (fee, invested, cost) = realise(invested, cost, received, perf_fee)
  fee == 0 && cost - invested == loss
}
