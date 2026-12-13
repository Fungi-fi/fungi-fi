use aiken/collection/list
use bonsai/types.{AssetClass}
use bonsai/utils.{inline_datum}
use bonsai/v1/common.{covers,
  mints, quantity, time_range, to_value} as v1_common
use bonsai/v1/datums.{POSIXTime, PoolConfig, Rational, Value} as v1_datums
use bonsai/v1/dex.{
  DexOrderView, DexStep, PoolView, StepRemove, StepSwap, StepZapIn, StepZapOut,
}
use bonsai/v1/nav
use bonsai/v2/common.{
  Params, holder_at, holds_at, is_registration, params_at, price_pool,
}
use bonsai/v2/datums.{
  DexOrderOut, Indices, PendingOrder, RebalanceRedeemer, Valuation, VaultDatum,
}
use bonsai/v2/fees
use bonsai/v2/valuation.{value_holdings}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets, Lovelace}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}

/// Takes in what the DEXes returned, pays the performance fee, and sends new orders.
///
/// All the orders in flight have to be completed at once. When the manager is gone,
/// anyone can do that, but not send any order.
validator rebalance(params_st: AssetClass, vault_st: AssetClass) {
  withdraw(redeemer: RebalanceRedeemer, _own: Credential, tx: Transaction) {
    let Transaction { inputs, reference_inputs, outputs, .. } = tx
    let  
        RebalanceRedeemer {
          indices,
          manager_in,
          treasury_out,
          returns,
          orders,
          valuations,
        }
      = redeemer
    let Indices { params_ref, vault_in, vault_out } = indices

    let params = params_at(reference_inputs, params_ref, params_st)
    let vault = holder_at(inputs, vault_in, vault_st)
    expect old: VaultDatum = inline_datum(vault.datum)
    let (now, _) = time_range(tx.validity_range, params.max_range_width)
    let last_activity = when manager_in is {
      Some(index) -> {
        expect holds_at(inputs, index, params.manager_at)?
        now
      }
      None -> {
        expect (now > old.last_activity + params.escape_timeout)?
        expect (orders == [])?
        old.last_activity
      }
    }

    let value, sent <- take_in(
      inputs,
      0,
      returns,
      vault.value,
      0,
      old.pending,
      vault_in,
      manager_in,
      vault.address.payment_credential,
      params,
    )
    let fee, invested, cost <- realise(
      valuations,
      value,
      assets.lovelace_of(value) - assets.lovelace_of(vault.value) - sent,
      old,
      vault_st,
      params,
      reference_inputs,
      now,
    )

    let value, pending, has_zap_in <- send_orders(
      orders,
      outputs,
      -1,
      assets.add(value, "", "", -fee),
      [],
      False,
      vault.address,
      old.nav,
      params,
      reference_inputs,
      tx.extra_signatories,
      now,
    )
    expect Script(vault_hash) = vault.address.payment_credential
    let output = list.expect_at(outputs, vault_out)
    and {
      mints(tx.mint, vault_hash, 0)?,
      (fee == 0 || {
        let treasury = list.expect_at(outputs, treasury_out)
        and {
          // Not one of the DEX orders
          treasury_out >= list.length(orders),
          treasury.address == params.treasury,
          assets.lovelace_of(treasury.value) >= fee,
        }
      })?,
      // Enough must be left for withdrawals
      (!has_zap_in || assets.lovelace_of(value) * params.min_buffer.den >= params.min_buffer.num * old.nav)?,
      (output.address == vault.address)?,
      (output.value == value)?,
      (output.datum == InlineDatum(
        VaultDatum { ..old, invested, cost, pending, last_activity },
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

// ## Performance fee

/// Returns the fee, what is invested, and its cost. `value` is the vault's with
/// everything that came back, and `received` the lovelace in it minus what was sent.
fn realise(
  valuations: Option<List<Valuation>>,
  value: Assets,
  received: Lovelace,
  old: VaultDatum,
  vault_st: AssetClass,
  params: Params,
  reference_inputs: List<Input>,
  now: POSIXTime,
  return: fn(Lovelace, Lovelace, Lovelace) -> Bool,
) -> Bool {
  when valuations is {
    None ->
      return(
        0,
        if received < old.invested {
          old.invested - received
        } else {
          0
        },
        old.cost - received,
      )
    Some(valuations) -> {
      let _, invested <- value_holdings(
        assets.flatten(value),
        valuations,
        0,
        0,
        vault_st,
        params,
        reference_inputs,
        now,
      )
      let (fee, cost) = fees.realise(
        invested,
        old.cost,
        received,
        params.perf_fee,
      )
      return(fee, invested, cost)
    }
  }
}

// ## Returns

/// Returns the value of the vault with everything that came back, and the lovelace
/// that had been sent.
fn take_in(
  inputs: List<Input>,
  index: Int,
  returns: List<Int>,
  value: Assets,
  sent: Lovelace,
  pending: List<PendingOrder>,
  vault_in: Int,
  manager_in: Option<Int>,
  vault: Credential,
  params: Params,
  return: fn(Assets, Lovelace) -> Bool,
) -> Bool {
  when inputs is {
    [] -> {
      expect (returns == [])?
      // One batch at a time
      expect (pending == [])?
      return(value, sent)
    }
    [Input { output: input, .. }, ..rest] -> {
      let credential = input.address.payment_credential
      let is_return = when credential is {
        VerificationKey(_) -> False
        Script(_) -> and {
            index != vault_in,
            or {
              credential == vault,
              // The treasury's output could also satisfy another vault
              {
                expect (manager_in == Some(index))?
                False
              },
            },
          }
      }
      if is_return {
        expect [position, ..returns] = returns
        // Settling would fail with anything else
        expect has_only_listed(input.value, params.pools)?
        let value = assets.merge(value, input.value)
        if position < 0 {
          // Something that the vault didn't expect, like a donation
          take_in(
            rest,
            index + 1,
            returns,
            value,
            sent,
            pending,
            vault_in,
            manager_in,
            vault,
            params,
            return,
          )
        } else {
          let order, pending <- remove_at(pending, position)
          expect completes(input.value, order, params.max_dex_fee)?
          take_in(
            rest,
            index + 1,
            returns,
            value,
            sent + sent_lovelace(order),
            pending,
            vault_in,
            manager_in,
            vault,
            params,
            return,
          )
        }
      } else {
        take_in(
          rest,
          index + 1,
          returns,
          value,
          sent,
          pending,
          vault_in,
          manager_in,
          vault,
          params,
          return,
        )
      }
    }
  }
}

/// Whether the order was either filled, or cancelled.
fn completes(value: Assets, order: PendingOrder, max_dex_fee: Lovelace) -> Bool {
  or {
    covers(value, assets.from_asset_list(order.min_return), 0),
    covers(value, assets.from_asset_list(order.sent), max_dex_fee),
  }
}

/// Every output holds lovelace, which comes first.
fn sent_lovelace(order: PendingOrder) -> Lovelace {
  expect [Pair("", [Pair("", lovelace)]), ..]: Value = order.sent
  lovelace
}

fn remove_at(
  pending: List<PendingOrder>,
  position: Int,
  return: fn(PendingOrder, List<PendingOrder>) -> Bool,
) -> Bool {
  expect [order, ..rest] = pending
  if position == 0 {
    return(order, rest)
  } else {
    let removed, rest <- remove_at(rest, position - 1)
    return(removed, [order, ..rest])
  }
}

fn has_only_listed(value: Assets, pools: List<Data>) -> Bool {
  assets.reduce(
    value,
    True,
    fn(policy_id, asset_name, _, is_listed) { is_listed && or {
        policy_id == assets.ada_policy_id,
        is_listed_in(pools, (policy_id, asset_name)),
      } },
  )
}

fn is_listed_in(pools: List<Data>, asset: AssetClass) -> Bool {
  when pools is {
    [] -> False
    [pool, ..rest] -> {
      expect PoolConfig { lp_asset, asset_b, .. }: PoolConfig = pool
      asset == lp_asset || asset == asset_b || is_listed_in(rest, asset)
    }
  }
}

// ## Orders

/// Returns what remains in the vault, the pending orders (latest first), and whether
/// any liquidity was added.
fn send_orders(
  orders: List<DexOrderOut>,
  // Those that aren't one of the previous orders
  outputs: List<Output>,
  previous_pool: Int,
  value: Assets,
  pending: List<PendingOrder>,
  has_zap_in: Bool,
  vault: Address,
  nav: Lovelace,
  params: Params,
  reference_inputs: List<Input>,
  signatories: List<ByteArray>,
  now: POSIXTime,
  return: fn(Assets, List<PendingOrder>, Bool) -> Bool,
) -> Bool {
  when orders is {
    [] -> return(value, pending, has_zap_in)
    [DexOrderOut { pool_idx, pool_ref, oracle_ref, position }, ..rest] -> {
      // One for each pool, so that all that is added to it counts for its max weight
      expect (pool_idx > previous_pool)?
      let pool, view, price <- price_pool(
        params,
        reference_inputs,
        pool_idx,
        pool_ref,
        oracle_ref,
        now,
      )

      expect [output, ..outputs] = outputs
      let DexOrderView { owner, destination, lp_asset, step, batcher_fee } = dex.read_order(
        pool.dex,
        output,
      )
      // The order for another pool could have the same address
      expect (lp_asset == pool.lp_asset)?
      expect (output.address == pool.order_address)?
      expect (destination == vault)?
      expect
        when params.dex_owner is {
          Some(credential) -> owner == credential
          None ->
            when owner is {
              VerificationKey(hash) -> list.has(signatories, hash)
              Script(_) -> False
            }
        }

      let traded, min_return, is_zap_in <- check_step(
        step,
        pool,
        view,
        price,
        position,
        value,
        nav,
        params.max_slippage,
      )

      // The output holds what is traded, and an overhead in lovelace
      let overhead = assets.lovelace_of(output.value) - assets.lovelace_of(
        traded,
      )
      expect
        (assets.without_lovelace(output.value) == assets.without_lovelace(
          traded,
        ))?
      expect (batcher_fee >= 0 && batcher_fee <= overhead)?
      expect (overhead <= params.max_dex_fee)?

      send_orders(
        rest,
        outputs,
        pool_idx,
        assets.merge(value, assets.negate(output.value)),
        [
          PendingOrder {
            sent: to_value(output.value),
            min_return: to_value(min_return),
          },
          ..pending
        ],
        has_zap_in || is_zap_in,
        vault,
        nav,
        params,
        reference_inputs,
        signatories,
        now,
        return,
      )
    }
  }
}

/// Returns what is traded, the minimum return, and whether this adds liquidity.
fn check_step(
  step: DexStep,
  pool: PoolConfig,
  view: PoolView,
  price: Rational,
  position: Lovelace,
  value: Assets,
  nav: Lovelace,
  max_slippage: Rational,
  return: fn(Assets, Assets, Bool) -> Bool,
) -> Bool {
  let PoolConfig { lp_asset, asset_b, .. } = pool
  let PoolView { reserve_a, reserve_b, lp_supply } = view
  when step is {
    StepZapIn { amount, min_lp } -> {
      expect (amount > 0)?
      expect pool.active?
      expect nav.is_min_lp(min_lp, amount, view, price, max_slippage)?
      let held = quantity(value, lp_asset)
      expect nav.is_fair_value(position, held, view, price)?
      expect nav.is_within(position + amount, pool.max_weight, nav)?
      return(
        assets.from_lovelace(amount),
        assets.from_asset(lp_asset.1st, lp_asset.2nd, min_lp),
        True,
      )
    }
    StepRemove { amount, min_a, min_b } -> {
      expect (amount > 0)?
      expect
        nav.is_min_removed(min_a, amount, reserve_a, lp_supply, max_slippage)?
      expect
        nav.is_min_removed(min_b, amount, reserve_b, lp_supply, max_slippage)?
      return(
        assets.from_asset(lp_asset.1st, lp_asset.2nd, amount),
        assets.from_lovelace(min_a)
          |> assets.add(asset_b.1st, asset_b.2nd, min_b),
        False,
      )
    }
    StepSwap { amount, min_out_ada } -> {
      expect (amount > 0)?
      expect nav.is_min_swapped(min_out_ada, amount, price, max_slippage)?
      return(
        assets.from_asset(asset_b.1st, asset_b.2nd, amount),
        assets.from_lovelace(min_out_ada),
        False,
      )
    }
    StepZapOut { amount, min_out_ada } -> {
      expect (amount > 0)?
      expect
        nav.is_min_zapped_out(min_out_ada, amount, view, price, max_slippage)?
      return(
        assets.from_asset(lp_asset.1st, lp_asset.2nd, amount),
        assets.from_lovelace(min_out_ada),
        False,
      )
    }
  }
}
