//// On-chain data types. See `doc/vault.md`.
////
//// The Plutarch records derive their encoding via `ProductIsData`, i.e. a plain
//// list of fields instead of a constructor. `@list` gives the same encoding, so
//// the datums are byte-for-byte compatible.

use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName, Lovelace, PolicyId}

/// Also encoded as a list, `[policy_id, asset_name]`, like the Plutarch scripts'
/// parameters.
///
/// This must not become a `@list` record: Aiken v1.1.24 doesn't unwrap those when
/// they're validator parameters, so every applied script would always fail (and
/// `aiken check` wouldn't notice).
pub type AssetClass =
  (PolicyId, AssetName)

/// The vault's configuration, held by the UTxO with the `ParamsST`.
///
/// Validators don't decode a whole `Params`: see `utils.find_params`.
@list
pub type Params {
  general_at: PolicyId,
  vault_symbols: List<PolicyId>,
  perf_fee_rate_num: Int,
  perf_fee_rate_den: Int,
  management_fee: Lovelace,
  treasury: VerificationKeyHash,
  treasury_staking: VerificationKeyHash,
  min_ada: Lovelace,
  min_order_fee: Lovelace,
  // Do not change these values
  vault: ScriptHash,
  v_token: PolicyId,
}

@list
pub type State {
  v_tokens: Int,
}

@list
pub type Vault {
  enabled: Bool,
}

pub type Action {
  /// Amount of underlying tokens to deposit
  Deposit(Int)
  /// Amount of vTokens to redeem
  Withdraw(Int)
}

@list
pub type Order {
  src: Address,
  action: Action,
  order_fee: Lovelace,
}
