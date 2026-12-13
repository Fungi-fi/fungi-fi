use cardano/transaction.{OutputReference, Transaction}

validator txValidator() {
  spend(_d: Option<Data>, _r: Data, _oref: OutputReference, _tx: Transaction) {
    True
  }
}
