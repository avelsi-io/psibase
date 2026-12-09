use psibase::plugin_error;

plugin_error! {
    pub ErrorType<'a>
    NotLoggedIn(msg: &'a str) => "Requires a logged-in user: {msg}",
    TransactionError(msg: String) => "Transaction error: {msg}",
    BadResponse(msg: &'a str) => "Bad response: {msg}",
}
