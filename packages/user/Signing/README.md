# Generic signing service

`signhash` is a Psibase service for owner-authorized cryptographic operations.
It has no dependency on the Bitcoin bridge. A provider runs a separate signer
(not in this tree) built on `signing-core`; it needs no Bitcoin library and does
not contact Bitcoin nodes or explorers.

## Contract interface

1. An application calls `newKey(provider)`. The service records the calling
   account as the immutable owner and allocates a key ID.
2. After the request is irreversible, the selected provider publishes an
   extended public key with `publishKey`. Publication requires that provider's
   Psibase authority. A published key cannot be replaced.
3. Only the owner can call `requestHash(key, path, hash)`. The digest is exactly
   32 bytes. `path` optionally identifies public, non-hardened descendants.
4. The provider waits for the request to become irreversible, derives the
   requested private key, signs exactly that digest, and calls `publishSig`.
5. The service verifies the ECDSA signature against the derived public key and
   requested digest before storing it. Any participant can relay a valid result.

Version 1 supports **secp256k1 ECDSA prehash signing**, canonical low-S signatures
encoded as 64-byte `r || s`. The application supplies protocol-specific hash
construction and signature encoding. For example, BTC Bridge computes BIP143
sighashes and converts responses to DER with a SIGHASH_ALL suffix. Attestation
applications must put their own chain, domain, nonce and message commitments
inside the digest where their protocol requires them. The generic service must
not change the digest because that would invalidate external protocol signatures.

Each key ID selects a hardened branch of the provider's independent master
seed. Public derivation below an application key cannot cross into another
application's hardened branch. No private key is published on chain.

## Security boundary

The application contract is the spending/attestation authority. The daemon does
not second-guess its transaction policy. A bug or malicious upgrade in that
contract can authorize an unwanted digest; a valid finalized request will be
signed. Requests whose signatures may have escaped cannot safely be revoked.

Each production provider must validate Psibase consensus/finality using its own
trusted node, pin the signing deployment identity, and protect its own secret.
A remote endpoint's JSON claim about finality is not a cryptographic finality
proof. The daemon rejects stale chain timestamps, mismatched deployment/key
identities, and mutation of previously observed finalized requests. Its journal
is flushed before signature publication, and an OS lock prevents concurrent use
of the same journal. Provider queues use separate pending indexes and bounded
read pages. Provider resource pricing/admission and hardware key backends remain
production integration work; do not expose an unfunded daemon to arbitrary
request volume.

A provider reads its queue from `/snapshot?provider=<account>` on `signhash`:
the service configuration, the keys it must publish, and its pending hash
requests with the block and commit numbers and chain time.

## Custody key backup and restore

A provider's custody key is its BIP32 master extended private key. Key ID `K`
is the hardened branch `m/K'`, and its published root is the extended public key
of `m/K'`. The key has two encodings that are the same key: `tprv` (test
networks) and `xprv` (mainnet); the prefix only tells wallets which network it
is for.

x-signhash shows a new provider's custody key once, in the creation dialog of
its administration page: save it (the masked field is offered to password
managers, and it can be copied or downloaded as a file), then enter it again to
confirm. The provider cannot be enabled until the backup is confirmed, and no
API returns the key afterwards. Providers created before backups existed keep
working, but their key cannot be exported.

**Restore from backup** (on the same node after deleting the provider, or on
another node): give the account, the `xprv` or `tprv`, and the signing
deployment ID. The deployment is pinned for good. The restored provider can be
enabled only after the signing loop has checked that the key derives every root
the provider already published on chain (`signhash` query
`/keys?provider=<account>`); a mismatch is refused. The restored provider has a
new x-keys key: set the provider account's key to it (the page can do this
itself while the account uses auth-any or while this node's x-keys holds the
account's current key).

A deployment pin cannot change. A provider for a new deployment needs a new
custody key.

### Recovery without the bridge

Any two of the three custody keys, with the third provider's published root,
can spend the bridge's custody outputs with a standard descriptor wallet, without
Psibase. BTC Bridge's policy lists the three roots (`xpubs`, re-encoded for the
network: `tpub` on signet and regtest) in signer order, and each signer's key ID
is shown in the administration page's custody step (`/custody` on the bridge's
query service). Custody scripts are P2WSH 2-of-3 `OP_CHECKMULTISIG` over keys
sorted as BIP 67 does:

- deposit address `i`: `wsh(sortedmulti(2, R1/0/i, R2/0/i, R3/0/i))`
- change of batch `b`: `wsh(sortedmulti(2, R1/1/b, R2/1/b, R3/1/b))`

where `Rn` is signer `n`'s root, i.e. `m/Kn'` of its custody key. In a
descriptor wallet, replace two of the roots with the custody keys and their
hardened branch. For example, with signers 1 and 2 restored:

```
wsh(sortedmulti(2,TPRV1/K1h/0/*,TPRV2/K2h/0/*,TPUB3/0/*))
wsh(sortedmulti(2,TPRV1/K1h/1/*,TPRV2/K2h/1/*,TPUB3/1/*))
```

Import both with a range that covers the bridge's address count and batch IDs
(Bitcoin Core: `importdescriptors` with checksums from `getdescriptorinfo`, and
a `timestamp` before the bridge's first deposit); the wallet can then sign any
custody output alone. Use `tprv`/`tpub` encodings on test networks and
`xprv`/`xpub` on mainnet, as Bitcoin Core requires. This is an escape hatch:
spending outside the bridge leaves its on-chain accounting behind.
