# Security policy

This page covers lathe, the browser in this repository. The name swyr stays in technical places, such as the `swyr://` addresses of built-in pages and the app bundle `swyr.app`.

It is a personal project with one maintainer. Everything below about answers and fixes is best effort.

## What is supported

| Version | Security fixes |
| --- | --- |
| The current code on the `main` branch | Yes, fixes land here first |
| The newest [release](https://github.com/partypancake8/lathe-browser/releases) | Through a newer release, not a patch to the old one |
| Older releases | No |

The newest release is 0.2.2, from November 2026. It is older than the code on `main` and lacks later fixes. To run the current code, [build it yourself](README.md#build-it-yourself).

Do not count on a fix reaching an installed copy by itself. A release build looks for new versions and offers them, but replacing the app in place has not been proven, and it is expected to fail for builds made by the release workflow. You may have to download the new version by hand. See [Updates and releases](README.md#updates-and-releases).

## Reporting a vulnerability

Ordinary bugs and ideas go to [GitHub issues](https://github.com/partypancake8/lathe-browser/issues). Security problems go the private way below.

1. Open the repository's [Security tab](https://github.com/partypancake8/lathe-browser/security). If it offers "Report a vulnerability", use that. The report stays private between you and the maintainer.
2. If it does not, [open an issue](https://github.com/partypancake8/lathe-browser/issues) that says you have a security report and asks for a private channel. Put no details in it: issues are public. GitHub has no direct messages, but the maintainer can turn on private reporting for this repository, which gives you that channel. Wait for it before you share the rest.

A good report holds:

- the version (About lathe in the app's own menu, or About swyr in 0.2.2 and older) or the commit you built from, and how you got the app: a release or your own build;
- the macOS version;
- the steps, or a small page or extension, that show the problem;
- what an attacker gains, and what the person using the browser has to do for it to work;
- any setting or extension it depends on.

Please use your own accounts and data for testing, and give the maintainer time to fix the problem before you publish it. There is no bounty and no promised response time.

## Scope

**In scope**, for example:

- a web page or extension that gets out of its sandbox, runs commands of the browser, or opens `swyr://` pages or local files it should not reach;
- a way around a permission question, the screen sharing picker, or the question before an extension install;
- one site or profile reading another's cookies or data;
- a private window leaving traces on disk that BUGS.md does not list;
- a way to read the stored token or cookies that the encryption should stop;
- a flaw in the release workflow or the updater that lets someone else's code in.

**Out of scope:**

- flaws in Chromium, Electron or another dependency itself. Report those to that project. If this repository is behind on a published fix, or uses the dependency in an unsafe way, that is in scope;
- attacks that need control of your Mac or your user account first;
- what an extension does with access you gave it, or what a style's code does on a site you turned it on for;
- the features listed as [known limits](#known-limits) below;
- older releases, when the problem is gone on `main`.

## How the app is hardened

### Isolation

Page processes run in Chromium's sandbox. Views are created with context isolation on, Node integration off, web security on and `<webview>` off (`src/main/security/Hardening.ts`).

### Built-in pages

`swyr://` pages have a Content-Security-Policy that allows scripts from the app's own files, with no inline script and no eval, and forbids framing. Links, redirects, frames and new windows from the web to `swyr://` pages or local files are blocked, and the `swyr://` protocol answers 403 to requests that web content started (`src/main/security/urlPolicy.ts`, `src/main/protocol/Protocol.ts`).

### Messages to the main process

The channels used by the app's interface, the built-in pages and the scripts the app adds to web pages go through one guard, `src/main/security/IpcGuard.ts`. It checks which kind of page sent the message, and refuses messages from frames inside a page unless the channel allows them. Each built-in page has its own list of commands (`src/main/ipc.ts`). Web pages do not get the command channel.

Extension channels are mostly registered apart from that guard. The channels of the Chrome Web Store library answer only the store's own page (`src/main/extensions/Extensions.ts`). The cookies, page navigation and native messaging APIs work only for an extension that has the permission for them (`src/main/extensions/api/libraryGates.ts`, `src/main/extensions/NativeMessaging.ts`).

### Permissions and links to other apps

Sites are asked about before they use the camera, microphone, location, notifications and similar features. Screen sharing needs a click or key press and then a picker. Links to other apps are limited by type, and some types are refused when they come from a web page. The [README](README.md#security) lists the details.

### Certificates

A page with an invalid certificate shows an error page instead. For some errors you can go on anyway. That choice holds for that host, port, profile and certificate until the app quits, or until you turn the warning back on in Site Settings.

### Downloads

Downloaded files get macOS's quarantine mark, so that Gatekeeper can check them, where the disk can hold that mark. If writing it fails, a question says so before the file opens from the browser. Files whose type is on a fixed list, such as installers, disk images, apps and scripts, get a warning before they open. A type that is not on the list gets none.

### Extensions

A store install asks first and names the extension and the sites it can read. An update that asks for more access is held until you approve it. Extensions are not loaded in private windows.

An extension with the `nativeMessaging` permission can start a desktop program that has a host manifest on your Mac, if that manifest lists the extension. The program runs outside the browser's sandbox.

### Secrets

The GitHub token for Live Folders is encrypted through Electron's `safeStorage`, whose key is in the macOS Keychain. It is kept out of exports, and out of the saved state (`state.json`) with one exception: old versions stored the token there unencrypted, and if the Keychain cannot be used when such a file is read, the token is written back there until it can be moved. Built-in pages can learn whether a token is set, not what it is.

### Private windows

A private window uses a session held in memory. Its history is not recorded, and its notes and canvases are not saved. Its cookies and site data are cleared when the last window of that session closes. Files you download stay on disk. BUGS.md lists known cases where traces can remain.

### The packaged app

What a build gets depends on how it was made:

| | `npm run dist` with the maintainer's certificate | The release workflow, or [building it yourself](README.md#build-it-yourself) |
| --- | --- | --- |
| Electron fuses | Set | Set |
| Entitlements file | Applied | Applied |
| Signature | Apple Development certificate | Ad hoc, no certificate |
| Hardened runtime, with library validation | On | Off |
| Notarized by Apple | No | No |

An ad hoc signature does not show who made the app, and anyone who changes the app can sign it that way again.

**Fuses.** `scripts/after-pack.mjs` sets these before the app is signed:

| Fuse | Setting | Effect |
| --- | --- | --- |
| `RunAsNode` | Off | `ELECTRON_RUN_AS_NODE` does not turn the app into Node |
| `EnableNodeOptionsEnvironmentVariable` | Off | `NODE_OPTIONS` is ignored |
| `EnableNodeCliInspectArguments` | Off | `--inspect` is ignored |
| `EnableCookieEncryption` | On | Cookies on disk are encrypted with a key from the Keychain |
| `EnableEmbeddedAsarIntegrityValidation` | On | The app code in `app.asar` is checked against a hash in `Info.plist` |
| `OnlyLoadAppFromAsar` | On | An `app` folder is not loaded in place of `app.asar` |
| `GrantFileProtocolExtraPrivileges` | Off | `file://` pages get no extra rights |

Two packages with preload scripts are stored outside the archive, in `app.asar.unpacked`, and the integrity check does not cover them:

- `chrome-extension-api.preload.js` from `electron-chrome-extensions`, which is registered for pages and for extension service workers;
- the preload of `@ghostery/adblocker-electron-preload`, which is used only if the app's own ad blocker preload is missing.

Only the app's code signature covers these files. In an ad hoc signed build, that signature does not show who made them.

You can read the fuses from a build with `npx @electron/fuses read --app dist/mac-arm64/swyr.app`.

**Entitlements.** `resources/entitlements.mac.plist` holds five:

- `com.apple.security.cs.allow-jit`
- `com.apple.security.cs.allow-unsigned-executable-memory`
- `com.apple.security.network.client`
- `com.apple.security.device.camera`
- `com.apple.security.device.audio-input`

The file does not ask to turn library validation off.

**Checks.** `tests/packaged.mjs` starts the packaged app and confirms that `--inspect` and `ELECTRON_RUN_AS_NODE` have no effect. The release workflow runs it before it publishes.

### Dependencies

- `package-lock.json` fixes the versions, and CI and the release workflow install with `npm ci`. Electron is pinned to an exact version.
- Dependabot looks for npm and GitHub Actions updates weekly. New major versions of Electron are left to be done by hand.
- CI runs `npm run audit`, which covers the production dependencies and not the build tools.
- `tests/engine-age.mjs`, part of `npm test`, fails when the pinned Electron has been behind a newer release of the same major for more than 14 days. It needs a network connection to compare.

`overrides` in `package.json` sets the version of some packages that other packages bring in:

| Package | Version used | Where it applies |
| --- | --- | --- |
| `lodash-es` | 4.18.1 | Everywhere |
| `katex` | 0.19.1 | Everywhere |
| `dompurify` | 3.5.1 | Everywhere |
| `nanoid` | 3.3.20 | Below `@excalidraw/excalidraw` |
| `nanoid` | 5.1.16 | Below `@excalidraw/mermaid-to-excalidraw`, itself below `@excalidraw/excalidraw` |
| `adm-zip` | 0.6.1 | Everywhere |
| `semver` | 7.8.6 | Below `electron-updater` |
| `cross-spawn` | 7.1.2 | Everywhere |

## Known limits

- There is no warning service for phishing or malware sites.
- Store extensions are downloaded over HTTPS, and the key in the package is checked against the extension's ID. The package's signature is not verified.
- A page that you hand a file or folder, through the file picker or by dropping it, can change files there without a further question.
- The packaged app has a test mode for the release checks. It needs `SWYR_TEST=1` and an empty profile folder set in the environment.
- Extensions cannot be limited to some of the sites they ask for.

[BUGS.md](BUGS.md) holds the full list of known bugs, open and fixed, security ones among them.
