//! Generic BIP32 secp256k1 key isolation and ECDSA signing of an exact 32-byte digest.
//! No transactions, Bitcoin networks, addresses, fees, proofs or application policy.
//!
//! A provider's custody secret is its BIP32 master extended private key. The
//! `xprv` and `tprv` encodings of a master key are the same key: the prefix only
//! tells wallets which network it is meant for.
use bip32::{ChildNumber, Prefix, XPrv, XPub};
use k256::ecdsa::{
    signature::hazmat::{PrehashSigner, PrehashVerifier},
    Signature,
};
pub type Result<T> = std::result::Result<T, String>;
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn path(path: &[u32]) -> Result<Vec<ChildNumber>> {
    if path.len() > 8 {
        return Err("Derivation path limit".into());
    }
    path.iter()
        .map(|i| ChildNumber::new(*i, false).map_err(error))
        .collect()
}
/// A master key generated from 32 bytes of entropy, `xprv` encoded
pub fn new_master(entropy: &[u8; 32]) -> Result<String> {
    Ok(XPrv::new(entropy).map_err(error)?.to_string(Prefix::XPRV).to_string())
}
/// The master key of a 32-byte hex seed, `xprv` encoded. Keys derive as they did
/// when providers stored the seed.
pub fn master_from_seed(seed: &str) -> Result<String> {
    let seed: [u8; 32] = hex::decode(seed)
        .map_err(error)?
        .try_into()
        .map_err(|_| "Expected a 32-byte seed")?;
    new_master(&seed)
}
fn parse_master(master: &str) -> Result<XPrv> {
    let key: XPrv = master
        .trim()
        .parse()
        .map_err(|_| "Not a BIP32 extended private key (xprv or tprv)")?;
    if key.attrs().depth != 0 {
        return Err("Expected a master extended private key (depth 0)".into());
    }
    Ok(key)
}
/// Checks a master key and returns it `xprv` encoded
pub fn normalize_master(master: &str) -> Result<String> {
    encode_master(master, false)
}
/// The master key encoded for test networks (`tprv`) or mainnet (`xprv`)
pub fn encode_master(master: &str, test: bool) -> Result<String> {
    let prefix = if test { Prefix::TPRV } else { Prefix::XPRV };
    Ok(parse_master(master)?.to_string(prefix).to_string())
}
fn private(master: &str, key_id: u32, children: &[u32]) -> Result<XPrv> {
    let mut key = parse_master(master)?;
    // Every owner receives its own hardened branch; child-private leaks cannot cross owner branches.
    key = key
        .derive_child(ChildNumber::new(key_id, true).map_err(error)?)
        .map_err(error)?;
    for child in path(children)? {
        key = key.derive_child(child).map_err(error)?;
    }
    Ok(key)
}
/// The public root of key `key_id`: the `xpub` of `m/key_id'`
pub fn public_key(master: &str, key_id: u32) -> Result<String> {
    Ok(private(master, key_id, &[])?
        .public_key()
        .to_string(Prefix::XPUB))
}
pub fn child_public(root: &str, children: &[u32]) -> Result<String> {
    let mut key: XPub = root.parse().map_err(error)?;
    for child in path(children)? {
        key = key.derive_child(child).map_err(error)?;
    }
    Ok(hex::encode(key.to_bytes()))
}
pub fn valid_hash(hash: &str) -> Result<[u8; 32]> {
    hex::decode(hash)
        .map_err(error)?
        .try_into()
        .map_err(|_| "Expected a 32-byte digest".into())
}
pub fn sign(master: &str, key_id: u32, children: &[u32], hash: &str) -> Result<String> {
    let key = private(master, key_id, children)?;
    let signature: Signature = key
        .private_key()
        .sign_prehash(&valid_hash(hash)?)
        .map_err(error)?;
    Ok(hex::encode(
        signature.normalize_s().unwrap_or(signature).to_bytes(),
    ))
}
pub fn verify(public: &str, hash: &str, signature: &str) -> Result<()> {
    let key = k256::ecdsa::VerifyingKey::from_sec1_bytes(&hex::decode(public).map_err(error)?)
        .map_err(error)?;
    let sig = Signature::from_slice(&hex::decode(signature).map_err(error)?).map_err(error)?;
    if sig.normalize_s().is_some() {
        return Err("High-S signature rejected".into());
    }
    key.verify_prehash(&valid_hash(hash)?, &sig).map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn generic_prehash_signature_and_owner_branch_isolation() {
        let master = master_from_seed(&"07".repeat(32)).unwrap();
        let root = public_key(&master, 1).unwrap();
        let hash = "ab".repeat(32);
        let public = child_public(&root, &[0, 9]).unwrap();
        let sig = sign(&master, 1, &[0, 9], &hash).unwrap();
        verify(&public, &hash, &sig).unwrap();
        assert!(verify(&public, &"ac".repeat(32), &sig).is_err());
        let other = child_public(&public_key(&master, 2).unwrap(), &[0, 9]).unwrap();
        assert!(verify(&other, &hash, &sig).is_err());
        assert!(child_public(&root, &[1 << 31]).is_err());
        assert!(valid_hash("ab").is_err());
    }

    #[test]
    fn xprv_and_tprv_are_the_same_master() {
        let xprv = new_master(&[5; 32]).unwrap();
        assert!(xprv.starts_with("xprv"));
        let tprv = encode_master(&xprv, true).unwrap();
        assert!(tprv.starts_with("tprv"));
        assert_eq!(normalize_master(&tprv).unwrap(), xprv);
        assert_eq!(public_key(&tprv, 7).unwrap(), public_key(&xprv, 7).unwrap());
        assert_eq!(
            sign(&tprv, 7, &[1, 2], &"cd".repeat(32)).unwrap(),
            sign(&xprv, 7, &[1, 2], &"cd".repeat(32)).unwrap()
        );
    }

    #[test]
    fn refuses_keys_that_are_not_masters() {
        let master = parse_master(&new_master(&[5; 32]).unwrap()).unwrap();
        let child = master
            .derive_child(ChildNumber::new(1, true).unwrap())
            .unwrap()
            .to_string(Prefix::XPRV)
            .to_string();
        assert!(normalize_master(&child).unwrap_err().contains("depth 0"));
        assert!(normalize_master("xpub661MyMwAqRbcF").is_err());
        assert!(normalize_master(&"07".repeat(32)).is_err());
        assert!(master_from_seed("07").is_err());
    }
}
