use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use bonsai/utils.{inline_datum}
use bonsai/v2/datums.{Cancel, Fill, OrderRedeemer}
use cardano/address.{Script}
use cardano/transaction.{OutputReference, Transaction}

/// Holds an order until the `settle` action fills it, or its owner cancels it.
validator order(settle: ScriptHash) {
  spend(
    _datum: Option<Data>,
    redeemer: OrderRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    when redeemer is {
      // It fills every input from a script, so nothing else has to be checked here.
      Fill -> pairs.has_key(tx.withdrawals, Script(settle))?

      Cancel -> {
        // Only the owner is decoded, so that invalid orders can be cancelled too
        let own = transaction.resolve_input(tx.inputs, own_ref)
        expect [owner, ..]: List<Data> = inline_datum(own.datum)
        expect owner: VerificationKeyHash = owner
        list.has(tx.extra_signatories, owner)?
      }
    }
  }

  else(_) {
    fail
  }
}
