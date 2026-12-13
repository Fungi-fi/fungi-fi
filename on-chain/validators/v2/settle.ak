use aiken/collection/list
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{mints, quantity, time_range} as v1_common
use bonsai/v1/datums.{POSIXTime, Shares} as v1_datums
use bonsai/v1/nav
use bonsai/v2/common.{
  Params, holder_at, holds_at, is_registration, params_at, price_pool,
}
use bonsai/v2/datums.{
  Deposit, Indices, Order, SettleRedeemer, Valuation, VaultDatum, Withdraw,
}
use bonsai/v2/fees
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{AssetName, Lovelace, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}

/// Values the vault, and fills orders at that price.
///
/// Only the manager can run it, and nothing can be in flight: it would be missing from
/// the value.
validator settle(params_st: AssetClass, vault_st: AssetClass) {
  withdraw(redeemer: SettleRedeemer, _own: Credential, tx: Transaction) {
    let Transaction { inputs, reference_inputs, outputs, .. } = tx
    let SettleRedeemer { indices, manager_in, valuations } = redeemer
    let Indices { params_ref, vault_in, vault_out } = indices

    let params = params_at(reference_inputs, params_ref, params_st)
    let vault = holder_at(inputs, vault_in, vault_st)
    expect old: VaultDatum = inline_datum(vault.datum)
    let (now, _) = time_range(tx.validity_range, params.max_range_width)
    expect holds_at(inputs, manager_in, params.manager_at)?
    expect (old.pending == [])?

    let lovelace, invested <- value_holdings(
      assets.flatten(vault.value),
      valuations,
      0,
      0,
      vault_st,
      params,
      reference_inputs,
      now,
    )
    let nav = lovelace + invested - fees.unrealised(
      invested,
      old.cost,
      params.perf_fee,
    )

    expect Script(vault_hash) = vault.address.payment_credential
    let deposited, minted <- fill_orders(
      inputs,
      0,
      outputs,
      0,
      0,
      vault_in,
      manager_in,
      vault.address.payment_credential,
      (vault_hash, ""),
      nav,
      old.total_shares,
      params.paused,
    )
    let output = list.expect_at(outputs, vault_out)
    and {
      mints(tx.mint, vault_hash, minted)?,
      (output.address == vault.address)?,
      (output.value == assets.add(vault.value, "", "", deposited))?,
      (output.datum == InlineDatum(
        VaultDatum {
          total_shares: old.total_shares + minted,
          nav: nav + deposited,
          invested,
          cost: old.cost,
          pending: [],
          last_activity: now,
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

// The functions below are in continuation-passing style, so that all of their checks
// run before the result can be used: Aiken doesn't evaluate a binding that the taken
// branch doesn't use.

/// Every asset that is held must be valued, in the order of the vault's value. Returns
/// the lovelace, and the value of everything else.
fn value_holdings(
  holdings: List<(PolicyId, AssetName, Int)>,
  valuations: List<Valuation>,
  lovelace: Lovelace,
  invested: Lovelace,
  vault_st: AssetClass,
  params: Params,
  reference_inputs: List<Input>,
  now: POSIXTime,
  return: fn(Lovelace, Lovelace) -> Bool,
) -> Bool {
  when holdings is {
    [] -> {
      expect (valuations == [])?
      return(lovelace, invested)
    }
    [(policy_id, asset_name, amount), ..rest] ->
      if policy_id == assets.ada_policy_id {
        value_holdings(
          rest,
          valuations,
          amount,
          invested,
          vault_st,
          params,
          reference_inputs,
          now,
          return,
        )
      } else if (policy_id, asset_name) == vault_st {
        value_holdings(
          rest,
          valuations,
          lovelace,
          invested,
          vault_st,
          params,
          reference_inputs,
          now,
          return,
        )
      } else {
        expect  
            [Valuation { pool_idx, pool_ref, oracle_ref, value }, ..valuations]
          = valuations
        let pool, view, price <- price_pool(
          params,
          reference_inputs,
          pool_idx,
          pool_ref,
          oracle_ref,
          now,
        )
        let asset = (policy_id, asset_name)
        let value = if asset == pool.lp_asset {
          expect nav.is_fair_value(value, amount, view, price)?
          value
        } else {
          // Left from removing liquidity, and not swapped yet
          expect (asset == pool.asset_b)?
          amount * price.num / price.den
        }
        value_holdings(
          rest,
          valuations,
          lovelace,
          invested + value,
          vault_st,
          params,
          reference_inputs,
          now,
          return,
        )
      }
  }
}

/// Returns the lovelace that was deposited minus what was withdrawn, and the shares
/// that were minted minus those that were burned.
fn fill_orders(
  inputs: List<Input>,
  index: Int,
  // Those that weren't used by an order
  outputs: List<Output>,
  deposited: Lovelace,
  minted: Shares,
  vault_in: Int,
  manager_in: Int,
  vault: Credential,
  share: AssetClass,
  nav: Lovelace,
  total_shares: Shares,
  paused: Bool,
  return: fn(Lovelace, Shares) -> Bool,
) -> Bool {
  when inputs is {
    [] -> return(deposited, minted)
    [Input { output: input, .. }, ..rest] -> {
      let credential = input.address.payment_credential
      let is_order = when credential is {
        VerificationKey(_) -> False
        // Anything else that comes from a script must be an order. Otherwise, the
        // payouts could also satisfy another script that pays the same users, such as
        // another vault, and the manager would keep the difference.
        Script(_) ->
          if index == vault_in {
            False
          } else {
            // The manager chooses the datum of what the DEXes return, and could
            // disguise it as a deposit.
            expect (credential != vault)?
            index != manager_in
          }
      }
      if is_order {
        expect [payout, ..outputs] = outputs
        let lovelace, shares <- fill_order(
          input,
          payout,
          share,
          nav,
          total_shares,
          paused,
        )
        fill_orders(
          rest,
          index + 1,
          outputs,
          deposited + lovelace,
          minted + shares,
          vault_in,
          manager_in,
          vault,
          share,
          nav,
          total_shares,
          paused,
          return,
        )
      } else {
        fill_orders(
          rest,
          index + 1,
          outputs,
          deposited,
          minted,
          vault_in,
          manager_in,
          vault,
          share,
          nav,
          total_shares,
          paused,
          return,
        )
      }
    }
  }
}

fn fill_order(
  input: Output,
  payout: Output,
  share: AssetClass,
  nav: Lovelace,
  total_shares: Shares,
  paused: Bool,
  return: fn(Lovelace, Shares) -> Bool,
) -> Bool {
  expect Order { payout: address, action, fee, min_out, .. }: Order = inline_datum(
    input.datum,
  )
  expect (payout.address == address)?
  // What goes back to the user, besides the result
  let rest = assets.lovelace_of(input.value) - fee
  let paid = assets.lovelace_of(payout.value)
  let paid_shares = quantity(payout.value, share)

  when action is {
    Deposit(amount) -> {
      let out = nav.to_shares(amount, nav, total_shares)
      expect (!paused)?
      expect (amount > 0)?
      expect (out >= min_out)?
      expect (paid_shares >= out)?
      expect (paid >= rest - amount)?
      return(amount, out)
    }
    Withdraw(amount) -> {
      let out = nav.to_lovelace(amount, nav, total_shares)
      expect (amount > 0)?
      expect (out >= min_out)?
      expect (paid >= rest + out)?
      expect (paid_shares >= quantity(input.value, share) - amount)?
      return(-out, -amount)
    }
  }
}
