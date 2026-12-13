use aiken/collection/list
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}

/// Can only ever mint in the transaction that spends `unique_ref`.
validator one_shot_token(unique_ref: OutputReference) {
  mint(_redeemer: Data, _policy_id: PolicyId, tx: Transaction) {
    let has_unique_input = list.any(
      tx.inputs,
      fn(input) { input.output_reference == unique_ref },
    )
    has_unique_input?
  }

  else(_) {
    fail
  }
}
