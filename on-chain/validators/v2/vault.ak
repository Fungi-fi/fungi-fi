use aiken/builtin
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v2/common.{holder_at}
use bonsai/v2/datums.{VaultRedeemer}
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}

/// Holds all the assets of the vault, and what the DEXes return. It's also the policy of
/// its shares.
///
/// This only checks that one of the actions in the params runs. They're trusted, so each
/// of them **must**:
///
/// - require the vault's thread token in an input, and check the output with it
/// - account for, or refuse, every other input from the vault's address
/// - refuse any other input from a script that it doesn't know: the DEXes pay to the
///   vault's address, and would take its output for that
/// - check the exact mint of the shares
validator vault(params_st: AssetClass) {
  spend(
    _datum: Option<Data>,
    redeemer: VaultRedeemer,
    _own_ref: OutputReference,
    tx: Transaction,
  ) {
    runs_action(tx, redeemer, params_st)
  }

  mint(redeemer: VaultRedeemer, _own_policy: PolicyId, tx: Transaction) {
    runs_action(tx, redeemer, params_st)
  }

  else(_) {
    fail
  }
}

fn runs_action(tx: Transaction, params_ref: Int, params_st: AssetClass) -> Bool {
  let params = holder_at(tx.reference_inputs, params_ref, params_st)
  // Only decodes the first field, so that this is cheap
  expect actions: List<ScriptHash> = inline_datum(params.datum)
    |> builtin.un_list_data
    |> builtin.head_list
  list.any(
    tx.withdrawals,
    fn(withdrawal) {
      when withdrawal.1st is {
        Script(hash) -> list.has(actions, hash)
        _ -> False
      }
    },
  )?
}
