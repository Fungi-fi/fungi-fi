use aiken/collection/list
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{mints, time_range} as v1_common
use bonsai/v1/datums.{Shares} as v1_datums
use bonsai/v2/common.{holder_at, is_registration, params_at}
use bonsai/v2/datums.{ExitRedeemer, Indices, VaultDatum}
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Transaction}

/// Burns shares for the same part of each asset, when the manager is gone. This needs
/// neither prices nor anyone's approval, but leaves out what is in flight.
validator exit(params_st: AssetClass, vault_st: AssetClass) {
  withdraw(redeemer: ExitRedeemer, _own: Credential, tx: Transaction) {
    let Transaction { inputs, outputs, .. } = tx
    let ExitRedeemer { indices, shares } = redeemer
    let Indices { params_ref, vault_in, vault_out } = indices

    let params = params_at(tx.reference_inputs, params_ref, params_st)
    let vault = holder_at(inputs, vault_in, vault_st)
    expect old: VaultDatum = inline_datum(vault.datum)
    let (now, _) = time_range(tx.validity_range, params.max_range_width)

    let VaultDatum { total_shares, .. } = old
    // Without the part of these shares, rounded up
    let remaining = fn(amount) { amount - amount * shares / total_shares }
    let output = list.expect_at(outputs, vault_out)
    expect Script(vault_hash) = vault.address.payment_credential
    and {
      (now > old.last_activity + params.escape_timeout)?,
      (shares > 0)?,
      mints(tx.mint, vault_hash, -shares)?,
      // What the DEXes returned can't be taken along. Neither can their orders: a DEX
      // pays to the vault's address, and would take the vault's output for that.
      (list.count(inputs, is_from_script) == 1)?,
      (output.address == vault.address)?,
      // Whoever runs this gets everything else. No need to check where it goes.
      (output.value == take_share(vault.value, shares, total_shares, vault_st))?,
      (output.datum == InlineDatum(
        VaultDatum {
          ..old,
          total_shares: total_shares - shares,
          nav: remaining(old.nav),
          invested: remaining(old.invested),
          cost: remaining(old.cost),
        },
      ))?,
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    is_registration(certificate)
  }

  else(_) {
    fail
  }
}

fn is_from_script(input: Input) -> Bool {
  when input.output.address.payment_credential is {
    Script(_) -> True
    VerificationKey(_) -> False
  }
}

/// What remains in the vault
fn take_share(
  value: Assets,
  shares: Shares,
  total_shares: Shares,
  vault_st: AssetClass,
) -> Assets {
  assets.reduce(
    value,
    value,
    fn(policy_id, asset_name, amount, remaining) {
      if (policy_id, asset_name) == vault_st {
        remaining
      } else {
        assets.add(
          remaining,
          policy_id,
          asset_name,
          -(amount * shares / total_shares),
        )
      }
    },
  )
}
