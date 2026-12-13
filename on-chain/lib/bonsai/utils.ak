use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use bonsai/types.{AssetClass}
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, VerificationKey,
}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{Datum, InlineDatum, Input}

/// Quantity of an asset class.
///
/// Unlike `assets.quantity_of`, this **fails** when the policy is present with
/// another asset name, or with more than one. That is how the Plutarch
/// `passetClassDataValueOf` behaves, and it prevents a look-alike token of the
/// same policy from being silently ignored.
pub fn quantity_of(value: Assets, asset: AssetClass) -> Int {
  let (policy_id, expected_name) = asset
  when value |> assets.tokens(policy_id) |> dict.to_pairs is {
    [] -> 0
    tokens -> {
      expect [Pair(asset_name, quantity)] = tokens
      expect asset_name == expected_name
      quantity
    }
  }
}

/// Total quantity of all the tokens of a policy, whatever their names.
pub fn policy_quantity_of(value: Assets, policy_id: PolicyId) -> Int {
  value
    |> assets.tokens(policy_id)
    |> dict.foldl(0, fn(_, quantity, total) { quantity + total })
}

/// Number of distinct policies in a value, including Ada.
pub fn count_policies(value: Assets) -> Int {
  value |> assets.policies |> list.length
}

pub fn inline_datum(datum: Datum) -> Data {
  expect InlineDatum(data) = datum
  data
}

/// The fields of the `Params` datum held by the first input with a `ParamsST`.
///
/// The fields are deliberately left undecoded, so that each validator only
/// depends on those it uses. The params validator doesn't check its output: if
/// every validator required a well-formed `Params`, then a single bad update
/// would make the params UTxO, and everything depending on it, unspendable.
pub fn find_params(inputs: List<Input>, params_st: AssetClass) -> List<Data> {
  expect Some(input) = list.find(
    inputs,
    fn(input) { quantity_of(input.output.value, params_st) > 0 },
  )
  builtin.un_list_data(inline_datum(input.output.datum))
}

/// Address of the treasury, which always has a staking key.
pub fn treasury_address(
  treasury: VerificationKeyHash,
  treasury_staking: VerificationKeyHash,
) -> Address {
  address.from_verification_key(treasury)
    |> address.with_delegation_key(treasury_staking)
}

/// Whether all the hashes of an address have the right size. Decoding an
/// `Address` from `Data` doesn't check this.
pub fn is_valid_address(address: Address) -> Bool {
  and {
    is_valid_credential(address.payment_credential),
    when address.stake_credential is {
      Some(Inline(credential)) -> is_valid_credential(credential)
      Some(Pointer { .. }) -> True
      None -> True
    },
  }
}

fn is_valid_credential(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) -> builtin.length_of_bytearray(hash) == 28
    Script(hash) -> builtin.length_of_bytearray(hash) == 28
  }
}
