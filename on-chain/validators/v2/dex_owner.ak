use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{find_thread, holds, time_range} as v1_common
use bonsai/v1/datums.{PoolConfig} as v1_datums
use bonsai/v1/dex
use bonsai/v2/common.{is_registration}
use bonsai/v2/datums.{ParamsDatum, VaultDatum}
use cardano/address.{Credential}
use cardano/assets.{Lovelace}
use cardano/certificate.{Certificate}
use cardano/transaction.{Input, NoDatum, Output, OutputReference, Transaction}

/// Owns the DEX orders, so that cancelling them can only return the funds to their
/// destination: `rebalance` only sends orders whose destination is the vault.
///
/// The manager can always cancel, and anyone can when the manager is gone.
///
/// DEXes have different ways of requiring a script's approval. It can either be spent
/// from, or withdrawn from.
validator dex_owner(params_st: AssetClass, vault_st: AssetClass) {
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    let own = transaction.resolve_input(tx.inputs, own_ref)
    refunds_all(params_st, vault_st, own.address.payment_credential, tx)
  }

  withdraw(_redeemer: Data, own: Credential, tx: Transaction) {
    refunds_all(params_st, vault_st, own, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    is_registration(certificate)
  }

  else(_) {
    fail
  }
}

fn refunds_all(
  params_st: AssetClass,
  vault_st: AssetClass,
  own: Credential,
  tx: Transaction,
) -> Bool {
  expect params: ParamsDatum<List<PoolConfig>> = inline_datum(
    find_thread(tx.reference_inputs, params_st).output.datum,
  )
  and {
    // The vault's output would count as a refund
    (!holds(tx.inputs, vault_st))?,
    or {
      holds(tx.inputs, params.manager_at),
      {
        let (now, _) = time_range(tx.validity_range, params.max_range_width)
        let vault = find_thread(tx.reference_inputs, vault_st).output
        expect VaultDatum { last_activity, .. }: VaultDatum = inline_datum(
          vault.datum,
        )
        (now > last_activity + params.escape_timeout)?
      },
    },
    {
      let count, _ <- refund_all(
        tx.inputs,
        tx.outputs,
        0,
        params.pools,
        own,
        params.max_dex_fee,
      )
      // Being run without recognizing any order means that something is wrong, like a
      // pool that isn't in the params anymore.
      (count > 0)?
    },
  }
}

/// Each refund is only counted once: `outputs` are those that remain.
///
/// A refund must be something that `rebalance` can take in, or the order would stay
/// pending. Anyone can cancel when the manager is gone, so this can't be left to them:
///
/// - with the hash of a datum that nobody knows, it could never be spent
/// - a token that isn't in the params would be refused
fn refund_all(
  inputs: List<Input>,
  outputs: List<Output>,
  count: Int,
  pools: List<PoolConfig>,
  own: Credential,
  max_dex_fee: Lovelace,
  return: fn(Int, List<Output>) -> Bool,
) -> Bool {
  when inputs is {
    [] -> return(count, outputs)
    [Input { output: input, .. }, ..rest] ->
      when find_pool(pools, input.address.payment_credential) is {
        None ->
          refund_all(rest, outputs, count, pools, own, max_dex_fee, return)
        Some(pool) -> {
          let order = dex.read_order(pool.dex, input)
          if order.owner == own {
            refund_all(
              rest,
              remove_refund(
                outputs,
                fn(output) {
                  and {
                    output.address == order.destination,
                    output.datum == NoDatum,
                    assets.without_lovelace(output.value) == assets.without_lovelace(
                      input.value,
                    ),
                    assets.lovelace_of(output.value) + max_dex_fee >= assets.lovelace_of(
                      input.value,
                    ),
                  }
                },
              ),
              count + 1,
              pools,
              own,
              max_dex_fee,
              return,
            )
          } else {
            refund_all(rest, outputs, count, pools, own, max_dex_fee, return)
          }
        }
      }
  }
}

fn remove_refund(
  outputs: List<Output>,
  is_refund: fn(Output) -> Bool,
) -> List<Output> {
  expect [output, ..rest] = outputs
  if is_refund(output) {
    rest
  } else {
    [output, ..remove_refund(rest, is_refund)]
  }
}

fn find_pool(pools: List<PoolConfig>, orders: Credential) -> Option<PoolConfig> {
  when pools is {
    [] -> None
    [pool, ..rest] ->
      if pool.order_address.payment_credential == orders {
        Some(pool)
      } else {
        find_pool(rest, orders)
      }
  }
}
