//// Shared values and builders.

use bonsai/types.{AssetClass}
use cardano/address.{Address}
use cardano/assets.{Assets, Lovelace, PolicyId}
use cardano/transaction.{InlineDatum, Input, NoDatum, Output, OutputReference}

pub const params_st: AssetClass =
  (#"01010101010101010101010101010101010101010101010101010101", "")

pub const state_st: AssetClass =
  (#"03030303030303030303030303030303030303030303030303030303", "")

pub const unknown: AssetClass =
  (#"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a", "")

pub fn ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn tokens(asset: AssetClass, quantity: Int) -> Assets {
  assets.from_asset(asset.1st, asset.2nd, quantity)
}

/// Lovelace along with other tokens
pub fn value(lovelace: Lovelace, others: List<(AssetClass, Int)>) -> Assets {
  when others is {
    [] -> assets.from_lovelace(lovelace)
    [(asset, quantity), ..rest] ->
      assets.merge(value(lovelace, rest), tokens(asset, quantity))
  }
}

pub fn output(address: Address, value: Assets) -> Output {
  Output { address, value, datum: NoDatum, reference_script: None }
}

pub fn output_with(address: Address, value: Assets, datum: Data) -> Output {
  Output { address, value, datum: InlineDatum(datum), reference_script: None }
}

pub fn input(index: Int, output: Output) -> Input {
  Input { output_reference: ref(index), output }
}

/// Same asset class, but with another name
pub fn misnamed(asset: AssetClass) -> AssetClass {
  (asset.1st, "WRONG")
}

pub fn policy(asset: AssetClass) -> PolicyId {
  asset.1st
}

pub const user: Address =
  address.from_verification_key(
    #"b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3",
  )
