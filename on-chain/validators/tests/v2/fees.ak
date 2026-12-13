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
  realise(54_000, 45_000, 6_000, ten_percent) == (150, 40_500)
}

test selling_everything() {
  realise(0, 45_000, 60_000, ten_percent) == (1_500, 0)
}

test selling_everything_for_its_cost() {
  realise(0, 45_000, 45_000, ten_percent) == (0, 0)
}

/// It was worth more when the vault was last valued, which doesn't matter
test selling_everything_at_a_loss() {
  realise(0, 45_000, 44_000, ten_percent) == (0, 1_000)
}

test selling_with_a_loss() {
  realise(40_000, 60_000, 5_000, ten_percent) == (0, 55_000)
}

/// The loss of 15,000 is first recovered
test recovering_from_a_loss() {
  let (_, cost) = realise(40_000, 60_000, 5_000, ten_percent)
  and {
    unrealised(40_000 + 15_000, cost, ten_percent) == 0,
    unrealised(40_000 + 15_010, cost, ten_percent) == 1,
  }
}

/// An earlier sale didn't pay the fee on its 1,000 of earnings
test selling_what_was_left_for_later() {
  realise(0, -1_000, 500, ten_percent) == (150, 0)
}

test adding_liquidity() {
  realise(61_000, 45_000, -1_002, ten_percent) == (0, 46_002)
}

test nothing_received() {
  realise(60_000, 45_000, 0, ten_percent) == (0, 45_000)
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
  let remaining = invested - received
  let (fee, cost) = realise(remaining, cost, received, perf_fee)
  let after = nav(received - fee, remaining, cost, perf_fee)
  // Rounding
  math.abs(after - before) <= 1
}

/// Nor does leaving it for later
test not_paying_does_not_change_the_nav(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  nav(received, invested - received, cost - received, perf_fee) == nav(
    0,
    invested,
    cost,
    perf_fee,
  )
}

test fee_is_at_most_what_was_set_aside(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let (fee, _) = realise(invested - received, cost, received, perf_fee)
  fee >= 0 && fee <= unrealised(invested, cost, perf_fee)
}

/// Selling it in two parts doesn't avoid the fee
test fee_is_the_same_in_parts(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let remaining = invested - received
  let (all, _) = realise(0, cost, invested, perf_fee)
  let (first, cost) = realise(remaining, cost, received, perf_fee)
  let (second, _) = realise(0, cost, remaining, perf_fee)
  math.abs(first + second - all) <= 1
}

/// Neither does leaving it for later
test fee_is_the_same_when_paid_later(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let (all, _) = realise(0, cost, invested + 1, perf_fee)
  let (later, _) = realise(
    0,
    cost - received,
    invested + 1 - received,
    perf_fee,
  )
  later == all
}

/// Once everything is sold, the fee is on what was really earned
test no_fee_without_a_profit(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  let (fee, left) = realise(0, cost, received, perf_fee)
  if received > cost {
    fee == ( received - cost ) * perf_fee.num / perf_fee.den && left == 0
  } else {
    fee == 0 && left == cost - received && invested > 0
  }
}

test losses_are_carried(case via cases) {
  let Case { invested, cost, received, perf_fee } = case
  // Always a loss
  let cost = invested + cost
  let loss = cost - invested
  let remaining = invested - received
  let (fee, cost) = realise(remaining, cost, received, perf_fee)
  fee == 0 && cost - remaining == loss
}
