//// The Minswap DEX V2 datums that the vault reads: pools, and the orders that it
//// sends. They mirror `vendor/minswap-dex-v2/lib/amm_dex_v2/types.ak`.
////
//// Only what the vault uses is here. Anything else, like the other kinds of orders,
//// has a constructor that isn't listed, so **decoding it fails**.

use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName, Lovelace, PolicyId}

pub type Asset {
  policy_id: PolicyId,
  asset_name: AssetName,
}

// ## Pools

pub type PoolDatum {
  pool_batching_stake_credential: Data,
  /// Assets are sorted, so this is Ada in all the pools that the vault uses
  asset_a: Asset,
  asset_b: Asset,
  total_liquidity: Int,
  /// What belongs to the liquidity providers. The pool's value also has the
  /// protocol's fees.
  reserve_a: Int,
  reserve_b: Int,
  base_fee_a_numerator: Int,
  base_fee_b_numerator: Int,
  fee_sharing_numerator_opt: Data,
  allow_dynamic_fee: Data,
}

// ## Orders

pub type OrderDatum {
  canceller: OrderAuthorizationMethod,
  /// Where the order goes if it's killed or expires
  refund_receiver: Address,
  refund_receiver_datum: ExtraOrderDatum,
  /// Where the result goes
  success_receiver: Address,
  success_receiver_datum: ExtraOrderDatum,
  lp_asset: Asset,
  step: OrderStep,
  max_batcher_fee: Lovelace,
  /// Time after which anyone can send the order back, and the most that they can keep
  expiry_setting_opt: Option<(Int, Lovelace)>,
}

/// Without `OAMSpendScript` and `OAMMintScript`
pub type OrderAuthorizationMethod {
  @tag(0)
  OAMSignature(VerificationKeyHash)
  @tag(2)
  OAMWithdrawScript(ScriptHash)
}

/// Without `EODDatumHash` and `EODInlineDatum`
pub type ExtraOrderDatum {
  EODNoDatum
}

/// For all the steps, `a_to_b_direction` tells which asset comes out: `False` is Ada.
pub type OrderStep {
  @tag(0)
  SwapExactIn { a_to_b_direction: Bool, swap_amount_option: AmountOption, minimum_receive: Int, killable: Bool }
  @tag(4)
  Deposit { deposit_amount_option: DepositAmountOption, minimum_lp: Int, killable: Bool }
  @tag(5)
  Withdraw { withdrawal_amount_option: AmountOption, minimum_asset_a: Int, minimum_asset_b: Int, killable: Bool }
  @tag(6)
  ZapOut { a_to_b_direction: Bool, withdrawal_amount_option: AmountOption, minimum_receive: Int, killable: Bool }
}

/// `SAOSpecificAmount` and `WAOSpecificAmount`, without `SAOAll` and `WAOAll`
pub type AmountOption {
  SpecificAmount(Int)
}

/// Without `DAOAll`
pub type DepositAmountOption {
  DAOSpecificAmount { deposit_amount_a: Int, deposit_amount_b: Int }
}
