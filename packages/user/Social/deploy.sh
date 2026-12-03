#!/usr/bin/env bash
# Build Social and deploy it. Defaults to the local chain.
#
#   ./packages/user/Social/deploy.sh
#   TOKEN_ID=1 ./packages/user/Social/deploy.sh
#   API=https://pinkduck.lol KEY_FILE=social.pem ./packages/user/Social/deploy.sh
#
# Signing: a local API gets unsigned transactions. Any other API needs
# KEY_FILE=/path/to/key.pem, the private key of the account `social`.
#
# First deploy: if `social` does not exist yet, the package is installed with
# `psibase install`. After that, a deploy replaces the code and UI in place,
# keeping all threads, posts and bids.
#
# Token: fees and bids fail until social has a token. TOKEN_ID=<id> sets it
# when it is not set yet. It can only be set once, so a set token is left alone.
set -euo pipefail

API="${API:-http://psibase.localhost:8080}"
API="${API%/}"
scheme="${API%%://*}"
hostport="${API#*://}"
service_url() { echo "${scheme}://$1.${hostport}"; }
SENDER=social
QUERY="${SENDER}+1"

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)
PACKAGES="$REPO_ROOT/packages"
USER_WS="$PACKAGES/user"
SCHEMA="$USER_WS/target/wasm32-wasip1/release"
PSI="$SCHEMA/packages/Social.psi"
WORKDIR=$(mktemp -d)
EXTRACT="$WORKDIR/psi"
trap 'rm -rf "$WORKDIR"' EXIT

umask 077

SIGN_ARGS=()
if [[ -n "${KEY_FILE:-}" ]]; then
    [[ -f "$KEY_FILE" ]] || {
        echo "error: KEY_FILE $KEY_FILE not found" >&2
        exit 1
    }
    SIGN_ARGS=(-s "$KEY_FILE")
elif [[ "$hostport" != localhost* && "$hostport" != *.localhost* ]]; then
    echo "error: set KEY_FILE to the private key (PEM) of ${SENDER} on ${API}" >&2
    exit 1
fi

if [[ -n "${TOKEN_ID:-}" && ! "$TOKEN_ID" =~ ^[0-9]+$ ]]; then
    echo "error: TOKEN_ID must be a number" >&2
    exit 1
fi

need() {
    command -v "$1" >/dev/null || {
        echo "error: missing $1" >&2
        exit 1
    }
}
need cargo-psibase
need psibase
need unzip
need curl
need yarn

# An unbooted node answers every request with a redirect to x-admin, which
# makes later steps fail with a confusing 401.
if curl -sS --max-time 20 "${API}/common/tapos/head" | grep -q 'not connected to any psibase network'; then
    echo "error: ${API} has no chain. Boot it from x-admin first." >&2
    exit 1
fi

account_exists() {
    local name=$1
    local json
    json=$(curl -sS --max-time 20 \
        "$(service_url accounts)/graphql" \
        -H 'content-type: application/json' \
        -d "{\"query\":\"{ getAccount(accountName: \\\"${name}\\\") { accountNum } }\"}")
    [[ "$json" == *'"accountNum"'* ]]
}

push_json() {
    local file=$1
    psibase push -a "$API" "${SIGN_ARGS[@]}" "$file"
}

# Whether social has a token. Public query, no sign-in.
token_set() {
    local json
    json=$(curl -sS --max-time 20 \
        "$(service_url "$SENDER")/graphql" \
        -H 'content-type: application/json' \
        -d '{"query":"{ config { tokenId } }"}')
    [[ "$json" == *'"tokenId":'[0-9]* ]]
}

set_token() {
    echo "==> token"
    if [[ -z "${TOKEN_ID:-}" ]]; then
        if token_set; then
            echo "    already set"
        else
            echo "    not set: fees and bids fail until it is (TOKEN_ID=<id> sets it)"
        fi
        return
    fi
    if token_set; then
        echo "    already set; it can only be set once"
        return
    fi
    local actions="$EXTRACT/set-token.json"
    cat > "$actions" <<EOF
[
  {
    "sender": "${SENDER}",
    "service": "${SENDER}",
    "method": "set_token",
    "data": { "token_id": ${TOKEN_ID} }
  }
]
EOF
    push_json "$actions"
    echo "    set to ${TOKEN_ID}"
}

if [[ "${SKIP_BUILD:-0}" != 1 ]]; then
    echo "==> UI"
    (cd "$PACKAGES" && yarn install && yarn workspace @psibase/social-ui build)

    echo "==> package"
    (cd "$SCRIPT_DIR" && cargo psibase package --manifest-path "$SCRIPT_DIR/Cargo.toml")
fi

[[ -f "$PSI" ]] || {
    echo "error: missing $PSI (run without SKIP_BUILD=1)" >&2
    exit 1
}

mkdir -p "$EXTRACT"
unzip -o "$PSI" -d "$EXTRACT" >/dev/null

if ! account_exists "$SENDER"; then
    echo "==> install (first deploy)"
    psibase install -a "$API" "${SIGN_ARGS[@]}" -y "$PSI"
    set_token
    echo "done: $(service_url "$SENDER")/"
    exit 0
fi

echo "==> create ${QUERY} (if needed)"
if account_exists "$QUERY"; then
    echo "    already exists"
else
    psibase create -a "$API" "${SIGN_ARGS[@]}" -S "$SENDER" -o "$SENDER" "$QUERY"
fi

echo "==> deploy ${SENDER}"
psibase deploy -a "$API" "${SIGN_ARGS[@]}" "$SENDER" \
    "$EXTRACT/service/${SENDER}.wasm" "$SCHEMA/social.schema.json"

echo "==> deploy ${QUERY}"
psibase deploy -a "$API" "${SIGN_ARGS[@]}" "$QUERY" \
    "$EXTRACT/service/${SENDER}/1.wasm" "$SCHEMA/r-social.schema.json"

echo "==> registerServer + dyn-ld + enableSpa + init"
# The dyn-ld imports are what `psibase install` links: this package's exports
# and those of the packages in its `dependencies`.
DEPS='[
        {"name": "social", "service": "social"},
        {"name": "r-social", "service": "social+1"},
        {"name": "accounts", "service": "accounts"},
        {"name": "diff-adjust", "service": "diff-adj"},
        {"name": "r-diff-adjust", "service": "diff-adj+1"},
        {"name": "favor", "service": "favor"},
        {"name": "r-favor", "service": "favor+1"},
        {"name": "host", "service": "host"},
        {"name": "http", "service": "http"},
        {"name": "nft", "service": "nft"},
        {"name": "r-nft", "service": "nft+1"},
        {"name": "permissions", "service": "perms"},
        {"name": "sites", "service": "sites"},
        {"name": "tokens", "service": "tokens"},
        {"name": "r-tokens", "service": "tokens+1"},
        {"name": "transact", "service": "transact"}
      ]'
ACTIONS="$EXTRACT/actions.json"
cat > "$ACTIONS" <<EOF
[
  {
    "sender": "${SENDER}",
    "service": "http",
    "method": "registerServer",
    "data": { "server": "${QUERY}" }
  },
  {
    "sender": "${SENDER}",
    "service": "dyn-ld",
    "method": "link",
    "data": { "group": "Social", "deps": ${DEPS} }
  },
  {
    "sender": "${QUERY}",
    "service": "dyn-ld",
    "method": "link",
    "data": { "group": "Social", "deps": ${DEPS} }
  },
  {
    "sender": "${SENDER}",
    "service": "sites",
    "method": "enableSpa",
    "data": { "enable": true }
  },
  {
    "sender": "${SENDER}",
    "service": "${SENDER}",
    "method": "init",
    "data": {}
  }
]
EOF
push_json "$ACTIONS"

set_token

echo "==> upload UI"
psibase upload -a "$API" "${SIGN_ARGS[@]}" -S "$SENDER" -r "$EXTRACT/data/${SENDER}"

echo "done: $(service_url "$SENDER")/"
