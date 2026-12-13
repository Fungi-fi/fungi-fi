//// The transactions of the worked example are accepted by every script that they run.

use bonsai/v2/datums.{Fill}
use cardano/address.{Script}
use enoki/exit
use enoki/order
use enoki/rebalance
use enoki/settle
use enoki/vault
use tests/enoki/example.{
  exit_hash, rebalance_hash, settle_hash, vault_hash, vault_st,
}
use tests/fixtures.{params_st, ref}

test settle_orders() {
  let tx = example.settle_tx()
  and {
    settle.settle.withdraw(
      params_st,
      vault_st,
      example.settle(),
      Script(settle_hash),
      tx,
    ),
    vault.vault.spend(params_st, None, 0, ref(0), tx),
    vault.vault.mint(params_st, 0, vault_hash, tx),
    order.order.spend(settle_hash, None, Fill, ref(1), tx),
    order.order.spend(settle_hash, None, Fill, ref(2), tx),
  }
}

test send() {
  let tx = example.send_tx()
  rebalance.rebalance.withdraw(
    params_st,
    vault_st,
    example.send(),
    Script(rebalance_hash),
    tx,
  ) && vault.vault.spend(params_st, None, 0, ref(0), tx)
}

test collect() {
  let tx = example.collect_tx()
  rebalance.rebalance.withdraw(
    params_st,
    vault_st,
    example.collect(),
    Script(rebalance_hash),
    tx,
  ) && vault.vault.spend(params_st, None, 0, ref(1), tx)
}

test unwind() {
  rebalance.rebalance.withdraw(
    params_st,
    vault_st,
    example.unwind(),
    Script(rebalance_hash),
    example.unwind_tx(),
  )
}

test unwound() {
  rebalance.rebalance.withdraw(
    params_st,
    vault_st,
    example.unwound(),
    Script(rebalance_hash),
    example.unwound_tx(),
  )
}

test exit() {
  let tx = example.exit_tx()
  and {
    exit.exit.withdraw(
      params_st,
      vault_st,
      example.exit(),
      Script(exit_hash),
      tx,
    ),
    vault.vault.spend(params_st, None, 0, ref(0), tx),
    vault.vault.mint(params_st, 0, vault_hash, tx),
  }
}
