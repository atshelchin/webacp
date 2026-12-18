# Run your own relay

The relay only routes: it pairs keys, checks signatures and forwards frames between pages and devices. Running your
own means nobody else sees even the metadata (which keys talk to which device, and when), and you do not depend on
`relay.webacp.dev` staying up.

It is a Cloudflare Worker with SQLite-backed Durable Objects (`crates/webacp-relay`, Rust compiled to WebAssembly).

## Deploy

Needs Rust with the `wasm32-unknown-unknown` target, Node 22, `worker-build` 0.9 and a Cloudflare account.

```sh
rustup target add wasm32-unknown-unknown
cargo install worker-build --version 0.9.0
cd crates/webacp-relay
npm install
```

Edit `wrangler.toml` before deploying:

- `[[routes]]`: replace `relay.webacp.dev` with a domain on your Cloudflare account, or delete the block to use the
  `webacp-relay.<you>.workers.dev` address.
- `GITHUB_REPO`: where the installers it serves download webacp from. Keep `atshelchin/webacp` unless you publish
  your own builds.
- `SUB3_PRODUCT`: the membership product (`docs/DESIGN.md` §14). With it set, every computer gets a 7-day free week
  (paired or signed in with a wallet), then needs an owner who is a member. Clear or remove it when self-hosting
  without a sub3 membership product: then nothing is gated, pairing or wallet sign-in.
- `SUB3_ITEM` (optional, default `pro`): the product's membership tier, which the "become a member" link opens sub3's
  checkout on.

```sh
npx wrangler login
npx wrangler deploy
```

## Use it

Pair a computer with an app through your relay:

```sh
webacp pair <code> --relay wss://relay.example.com                          # webacp already installed
curl -fsSL "https://relay.example.com/install.sh?pair=<code>" | sh          # install and pair (your relay serves the installer)
irm "https://relay.example.com/install.ps1?pair=<code>" | iex               # Windows
```

A computer uses one relay at a time: pairing through another relay moves it there, and apps paired through the old
one pair again.

In your web app, point every request at your relay (`https://relay.example.com/v1/pair`,
`wss://relay.example.com/v1/connect`, …: `docs/PROTOCOL.en.md` §2). To use the webacp.dev demo with your relay, run
`webacp link` on the computer and scan its QR code in the demo: the code names the relay.

## Locally

```sh
cd crates/webacp-relay && npm run dev        # ws://127.0.0.1:8787
cargo run -p webacp-cli -- pair <code> --relay ws://127.0.0.1:8787
```

`WEBACP_HOME=<dir>` gives the device a separate identity, so a test device does not disturb the one you use.
