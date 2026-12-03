#[derive(Debug, psibase_plugin::ErrorEnum, thiserror::Error)]
#[repr(u32)]
pub enum ErrorType {
    #[error("the social token has not been set")]
    TokenNotSet,
    #[error("thread name must be 1-18 characters of a-z, 0-9 and -")]
    BadThreadName,
    #[error("title must be 1-80 bytes")]
    BadTitle,
    #[error("query response parsing error: {0}")]
    QueryResponseParseError(String),
    #[error("sign in first")]
    NotLoggedIn,
    #[error("not a valid account name")]
    BadAccount,
}
