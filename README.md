# Nostria

<img src="public/icons/icon-128x128.png" alt="Nostria Logo" width="128" height="128">

## Your Social Network, built for human connection.

Humans are social beings. We thrive when we connect, share, and build relationships. Social media has the power to bring us closer together - but too often, that natural drive is taken advantage of. Nostria exists to change that dynamic.

Nostria is a platform built on the decentralized Nostr protocol, created to serve people - not exploit them. Our purpose is simple: to be a tool for good. We empower individuals to form new connections and strengthen existing ones, offering features that enrich lives rather than distract from them.

We reject the model where users are treated as the product. Growth will come not from manipulation, but from people genuinely enjoying Nostria because it enhances their lives and relationships.

Joining Nostria is quick, welcoming, and easy - because social media should invite everyone in without barriers. Our design is simple, intuitive, and built to make meaningful interaction effortless.

On Nostria, users own their data, control their profiles, and resist censorship. No one can be silenced here - freedom and transparency are at the core of the experience.

Nostria is **Your Social Network** - a place where lasting engagement comes from meaning, utility, and community.

<img src="public/screenshots/2025-02-13-home-dark.webp" alt="Nostria app">

## Installation

Nostria is accessible as both web app and desktop app.

Web: https://nostria.app

Desktop: https://github.com/nostria-app/nostria/releases

### Updates

When there is a new release available, you'll see the update notification (button) in the app. This only works for certain installation packages.

**Linux**: AppImage will update in-place. `.deb` package installs will show an update notification, but you must download and install the new `.deb` manually.

**Mac**: App should update.

**Windows**: Only the .exe will show updates, the .msi will not show updates.

**Android**: Updates must be manually downloaded and installed if installing the APK directly. If installing through Google Play, updates will come through the Play Store. Zapstore users must also open Zapstore to get the update.

**iOS**: Updates will come through App Store (when available).

### Linux

AppImage with in-app updates:

```bash
wget -O Nostria.AppImage https://github.com/nostria-app/nostria/releases/download/v4.1.97/Nostria_4.1.97_amd64.AppImage
chmod +x Nostria.AppImage
./Nostria.AppImage
```

AppImage is portable. It does not install a desktop icon or app launcher by default, so keep the file somewhere stable such as `~/Applications/` and launch that same file again later. If you want a menu entry/icon, use an AppImage integration tool such as AppImageLauncher or create a desktop launcher manually.

`.deb` package with manual package updates:

```bash
wget https://github.com/nostria-app/nostria/releases/download/v4.1.97/Nostria_4.1.97_amd64.deb
sudo apt install ./Nostria_3.1.4_amd64.deb
```

## Uninstall

```bash
sudo apt remove Nostria
```

## Documentation

Documentation of source code is available here: [Nostria DeepWiki](https://deepwiki.com/nostria-app/nostria)

Additional documents here: [docs](docs/)

## Architecture

The client is built on Angular and Angular Material. It is utilizing Tauri to package the app for desktop users.

Nostria is a client for the Nostr protocol, which is a decentralized social network protocol. It allows users to communicate and share information without relying on a central server. The client is designed to be user-friendly and provide a seamless experience for users.

Nostria implements the usage of the Nostr protocol to ensure maximum decentralization and global scalability, without compromising on user experience. The client is designed to be fast, responsive, and easy to use, with a focus on providing a great user experience.

## NIPs

- [x] [NIP-01: Basic protocol flow description](https://github.com/nostria-app/nips/blob/master/01.md)
- [x] [NIP-02: Contact List and Petnames](https://github.com/nostria-app/nips/blob/master/02.md)
- [x] [NIP-04: Encrypted Direct Message](https://github.com/nostria-app/nips/blob/master/04.md)
- [x] [NIP-05: Mapping Nostr keys to DNS-based internet identifiers](https://github.com/nostria-app/nips/blob/master/05.md)
- [x] [NIP-06: Basic key derivation from mnemonic seed phrase](https://github.com/nostria-app/nips/blob/master/06.md)
- [x] [NIP-07: `window.nostr` capability for web browsers](https://github.com/nostria-app/nips/blob/master/07.md)
- [x] [NIP-08: Handling Mentions](https://github.com/nostria-app/nips/blob/master/08.md)
- [x] [NIP-09: Event Deletion](https://github.com/nostria-app/nips/blob/master/09.md)
- [x] [NIP-10: Text Notes and Threads](https://github.com/nostria-app/nips/blob/master/10.md)
- [x] [NIP-11: Relay Information Document](https://github.com/nostria-app/nips/blob/master/11.md)
- [x] [NIP-13: Proof of Work](https://github.com/nostria-app/nips/blob/master/13.md)
- [ ] [NIP-14: Subject tag in text events](https://github.com/nostria-app/nips/blob/master/14.md)
- [x] [NIP-17: Private Direct Messages](https://github.com/nostria-app/nips/blob/master/17.md)
- [x] [NIP-18: Reposts](https://github.com/nostria-app/nips/blob/master/18.md)
- [x] [NIP-19: bech32-encoded entities](https://github.com/nostria-app/nips/blob/master/19.md)
- [x] [NIP-21: `nostr:` URL scheme](https://github.com/nostria-app/nips/blob/master/21.md)
- [x] [NIP-22: Comment](https://github.com/nostria-app/nips/blob/master/22.md)
- [x] [NIP-23: Long-form Content](https://github.com/nostria-app/nips/blob/master/23.md)
- [x] [NIP-24: Extra metadata fields and tags](https://github.com/nostria-app/nips/blob/master/24.md)
- [x] [NIP-25: Reactions](https://github.com/nostria-app/nips/blob/master/25.md)
- [x] [NIP-27: Text Note References](https://github.com/nostria-app/nips/blob/master/27.md)
- [x] [NIP-28: Public Chat](https://github.com/nostria-app/nips/blob/master/28.md)
- [x] [NIP-30: Custom Emoji](https://github.com/nostria-app/nips/blob/master/30.md)
- [x] [NIP-36: Sensitive Content](https://github.com/nostria-app/nips/blob/master/36.md)
- [x] [NIP-38: User Statuses](https://github.com/nostria-app/nips/blob/master/38.md)
- [x] [NIP-39: External Identities in Profiles](https://github.com/nostria-app/nips/blob/master/39.md)
- [x] [NIP-40: Expiration Timestamp](https://github.com/nostria-app/nips/blob/master/40.md)
- [x] [NIP-42: Authentication of clients to relays](https://github.com/nostria-app/nips/blob/master/42.md)
- [x] [NIP-44: Encrypted Payloads (Versioned)](https://github.com/nostria-app/nips/blob/master/44.md)
- [x] [NIP-46: Nostr Remote Signing](https://github.com/nostria-app/nips/blob/master/46.md)
- [x] [NIP-47: Nostr Wallet Connect](https://github.com/nostria-app/nips/blob/master/47.md)
- [x] [NIP-50: Search Capability](https://github.com/nostria-app/nips/blob/master/50.md)
- [x] [NIP-51: Lists](https://github.com/nostria-app/nips/blob/master/51.md)
- [x] [NIP-52: Calendar Events](https://github.com/nostria-app/nips/blob/master/52.md)
- [x] [NIP-53: Live Activities](https://github.com/nostria-app/nips/blob/master/53.md)
- [x] [NIP-55: Android Signer Application](https://github.com/nostria-app/nips/blob/master/55.md)
- [x] [NIP-56: Reporting](https://github.com/nostria-app/nips/blob/master/56.md)
- [x] [NIP-57: Lightning Zaps](https://github.com/nostria-app/nips/blob/master/57.md)
- [x] [NIP-58: Badges](https://github.com/nostria-app/nips/blob/master/58.md)
- [x] [NIP-59: Gift Wrap](https://github.com/nostria-app/nips/blob/master/59.md)
- [x] [NIP-62: Request to Vanish](https://github.com/nostria-app/nips/blob/master/62.md)
- [x] [NIP-65: Relay List Metadata](https://github.com/nostria-app/nips/blob/master/65.md)
- [x] [NIP-66: Relay Discovery and Liveness Monitoring](https://github.com/nostria-app/nips/blob/master/66.md)
- [x] [NIP-68: Picture-first feeds](https://github.com/nostria-app/nips/blob/master/68.md)
- [x] [NIP-70: Protected Events](https://github.com/nostria-app/nips/blob/master/70.md)
- [x] [NIP-71: Video Events](https://github.com/nostria-app/nips/blob/master/71.md)
- [x] [NIP-75: Zap Goals](https://github.com/nostria-app/nips/blob/master/75.md)
- [x] [NIP-78: Application-specific data](https://github.com/nostria-app/nips/blob/master/78.md)
- [x] [NIP-7D: Threads](https://github.com/nostria-app/nips/blob/master/7D.md)
- [x] [NIP-85: Trusted Assertions](https://github.com/nostria-app/nips/blob/master/85.md)
- [x] [NIP-88: Polls](https://github.com/nostria-app/nips/blob/master/88.md)
- [x] [NIP-98: HTTP Auth](https://github.com/nostria-app/nips/blob/master/98.md)
- [x] [NIP-A0: Voice Messages](https://github.com/nostria-app/nips/blob/master/A0.md)
- [x] [NIP-B7: Blossom](https://github.com/nostria-app/nips/blob/master/B7.md)
- [x] [BUD-01: Server requirements and blob retrieval](https://github.com/hzrd149/blossom/blob/master/buds/01.md)
- [x] [BUD-02: Blob upload and management](https://github.com/hzrd149/blossom/blob/master/buds/02.md)
- [x] [BUD-03: User Server List](https://github.com/hzrd149/blossom/blob/master/buds/03.md)

## Opininated Nostr Client

Nostria has opinions, and decisions is being made regarding parts of the Nostr protocol. There are parts that are not implemented and ignored, simply because we disagree.

Here is a list of opinions and decisions made in Nostria:

- [NIP-65: Relay List Metadata](https://github.com/nostria-app/nips/blob/master/65.md) - We are ignoring the READ/WRITE flags for relays and all relays are both read and writes.

- [NIP-96: HTTP File Storage Integration](https://github.com/nostria-app/nips/blob/master/96.md) - This is a "duplicate" specification to Blossom, that has more features, but is additionally more complex. It allows metadata to be stored with the blob, but Nostria will not support this protocol. File storage server list (kind:10096) is therefore
  ignored.
- NIP-58: Badges: Badges should be self-contained on the user's relays. That means both the badge definition and the badge claim should be on the user's relays. This is to ensure that the user has full set of data for their own needs. Maybe Nostria will perform lookup on issuer relays
  to get updated badge definitions, but this is not a requirement. The user should be able to use the badge without relying on the issuer relay.
  That means that Nostria will publish both the badge definition and the badge claim to the user's relays.
- NIP-B0: Web Bookmarking. We are not implementing this NIP, as this is something better left to the web browser.

## Scaling Nostr

Nostria is designed to help Nostr scale. It is implementing the protocol in a way that focuses on decentralization and scalability.

Read more about the journey to scale Nostr globally:

[Scaling Nostr](https://medium.com/@sondreb/scaling-nostr-e50276774367)  
[Discover Relays](https://medium.com/@sondreb/discovery-relays-e2b0bd00feec)

## Recommended IDE Setup

[VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer) + [Angular Language Service](https://marketplace.visualstudio.com/items?itemName=Angular.ng-template).

## Run from Code

Clone the repository.
Install dependencies:

```bash
npm ci --legacy-peer-deps
```

`--legacy-peer-deps` is currently required because the existing lockfile includes a peer dependency conflict around `@nostrability/schemata` and the repository's TypeScript version.

Start the development server:

```bash
npm start
```

Alternative if you want to run the desktop app:

```bash
npm run tauri:dev
```

## Native Build

Build a local desktop installer from the bundled Angular app:

```bash
npm ci --legacy-peer-deps
npm run tauri:build
```

### Manual Linux build

Install a current stable Rust toolchain first. The checked-in `src-tauri/Cargo.lock` uses lockfile format `4`, so older Cargo releases such as `cargo 1.59.0` will fail to parse it.

Recommended setup with `rustup`:

```bash
curl https://sh.rustup.rs -sSf | sh
rustup update stable
rustup default stable
cargo --version
```

Use a recent stable toolchain here. `cargo 1.59.0` is too old for this project.

On Ubuntu/Debian, install the native dependencies required by Tauri before building:

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential \
  libappindicator3-dev \
  libgtk-3-dev \
  librsvg2-dev \
  libssl-dev \
  libwebkit2gtk-4.1-dev \
  patchelf
```

Then build the Linux bundles:

```bash
npm ci --legacy-peer-deps
npm run tauri:build:linux
```

This produces AppImage and `.deb` installers under `src-tauri/target/release/bundle/`.

Platform-specific installer commands:

```bash
npm run tauri:build:linux
npm run tauri:build:windows
npm run tauri:build:macos
```

Generated installers are written to `src-tauri/target/**/release/bundle/`.

## Mobile Build

```
bubblewrap init --manifest https://nostria.app/manifest.webmanifest --drectory=src-android

bubblewrap build
```

## Zapstore

[Publish to Zapstore](.github/workflows/zapstore.yml) runs when a stable GitHub release
is published. It uses the signed `Nostria_<version>.apk` attached to that tag and the
listing in [zapstore.yaml](zapstore.yaml). Drafts and prereleases are skipped.

To authorize CI for the first time or rotate its [delegate](https://zapstore.dev/help/publish):

1. Create a dedicated Nostr key pair for CI. Run [`zsp`](https://zapstore.dev/developers)
   from the repository root with the owner's signer available locally as `SIGN_WITH`.
2. Select **Set up CI/CD publishing (advanced)**, enter the delegate's `npub` and
   sign the updated claim locally using the GitHub APK's signing keystore and owner key.
3. Run `gh secret set ZAPSTORE_SIGN_WITH --repo nostria-app/nostria` and enter the
   **delegate's** `nsec` at the hidden prompt. Keep the owner's key out of GitHub.

Run `zsp check` to verify the claim and published version. Renew the claim before
it expires. If a release is already listed, re-running the job leaves it unchanged.

## Classifications

- Accounts - List of accounts that the user has access to.
- Account - This is accounts of the user within the app.
- Users - This is Nostr users. "User" and "Users" refer to Nostr users, not the current user of the app.

## Developer Notes

SVG to ICO: https://redketchup.io/icon-converter

Sizes: 16, 32, 48, 180, 192, 512

Extract PNG from ICO: https://cloudconvert.com/ico-to-png

### App Store Connect

iPad 13" screenshots: 2048 × 2732px
Make browser config 1024x1366 with 2x pixel density.

### Chrome MCP

https://vscode.dev/redirect/mcp/install?name=io.github.ChromeDevTools%2Fchrome-devtools-mcp&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22chrome-devtools-mcp%22%5D%2C%22env%22%3A%7B%7D%7D

### Ava Voice MCP

In the .vscode/mcp.json there is a registration for Ava Voice MCP. This is used to run Ava Voice, for example after AI has completed a run.

Run it like this: `Use the Ava voice tool to speak a 10-second summary of what I just asked and what you completed.`

### ADB Logs

```pws
& "C:\Users\user\AppData\Local\Android\Sdk\platform-tools\adb.exe" logcat | Select-String 'AndroidRuntime|RustStdoutStderr|nostria|media-session'
& "C:\Users\user\AppData\Local\Android\Sdk\platform-tools\adb.exe" logcat | Select-String 'app.nostria|MediaSessionPlugin|ExoPlayer|playback_state|RustStdoutStderr'
```

### Run in Emulator in packaged mode

```bash
npm run tauri:android:run:packaged:emulator
```

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
