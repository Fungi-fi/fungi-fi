use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}

// Validator to mint test tokens for devnet Dex's
// int param is to make unique policyIds according to arbitrary value such as
// index of list or iterations. This makes it easy to mint different tokens
validator tokens(int: Int) {
  mint(_r: Data, _p: PolicyId, _tx: Transaction) {
    True
  }
}
