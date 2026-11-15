# Token-Free Gateway v0.8.0

[![Version](https://img.shields.io/badge/version-0.8.0-blue?style=flat-square)](https://github.com/Mahmud-Mahi/token-free-gateway/releases/tag/v0.8.0)
[![Providers](https://img.shields.io/badge/providers-13-purple?style=flat-square)](#-provider-lineup)
[![Platforms](https://img.shields.io/badge/platforms-Linux%20%7C%20macOS%20%7C%20Windows-green?style=flat-square)](#-downloads)
[![License](https://img.shields.io/badge/license-MIT-orange?style=flat-square)](https://github.com/Mahmud-Mahi/token-free-gateway/blob/main/LICENSE)

> **One OpenAI-compatible endpoint, 13 web AI providers, zero API keys.**
> This release moves Copilot to `copilot.com`, adds real reasoning-model discovery
> for `chatgpt-think`, hardens DeepSeek sessions, and ships native installers for
> Linux, macOS, and Windows.

## ✨ Highlights

| Flair | What changed |
| ----- | ------------ |
| 🤖 **Copilot redesigned** | The provider now targets the new `copilot.com` app and drives its real model picker |
| 🧠 **Smarter `chatgpt-think`** | Discovers the reasoning models your account can actually use, then falls back safely |
| 🐬 **DeepSeek hardened** | Handles the new nested chat-session response shape and keeps thinking out of `content` |
| 📦 **Native installers** | `.deb`, `.exe`, and `.dmg` packages, plus local cross-build tooling |
| 🛠️ **Warp helper renamed** | `tfg-x-wrap` → `tfg-x-warp` (with a PyInstaller build spec) |
| 📝 **Docs refreshed** | Provider count corrected to 13, installer instructions added, `tfg` alias documented |

## 🤖 Copilot: the new `copilot.com` app

The legacy `copilot.microsoft.com` host now redirects, so the provider, login flow,
and Chrome startup tab were all moved to `copilot.com` (`/home` →
`/chat/conversation/<id>`).

- **Model ids drive the real picker** on every request, then restore your previous
  selection when the request finishes:

  | Model id | Picker option |
  | -------- | ------------- |
  | `copilot-auto` | **Auto** |
  | `copilot-quick` | **Quick response** |
  | `copilot-think-deeper` | **Think deeper** |

- **Sends are serialised** (one composer, one global picker), so concurrent
  requests no longer interleave.
- **Replies are scraped from assistant-only containers**
  (`data-testid="markdown-reply"` / `copilot-message-reply-div`) instead of the
  old `[class*="message"]` selector, which matched your own bubble.
- **Answers are anchored to the current turn** by matching the prompt text in the
  transcript, instead of “the newest reply” (which misfired after the navigation
  to `/chat/conversation/<id>`).
- **Submission is reliable**: explicit Send button first, then Enter, confirmed by
  an emptied composer or the prompt appearing in the transcript.
- **No duplicate provider tabs**: `reuseExistingTab` prefers the canonical host and
  closes legacy duplicates; Copilot reuses the startup tab.
- **Login detection** now recognises a completed sign-in on the OIDC-protected app
  (back on `copilot.com` with the composer rendered).

## 🧠 ChatGPT Think: real reasoning models

`chatgpt-think` no longer hard-codes the backend model to `auto`:

1. The gateway queries `chatgpt.com/backend-api/models` for the slugs your account
   can use (with a fresh session token, falling back to cookie-only auth).
2. It picks the best think-able slug, or the first match from your preference list.
   Override the preference with `TFG_CHATGPT_THINK_MODEL` (for example
   `o3,o1,gpt-5`) or `chatgptThinkModel` in `~/.token-free-gateway/config.json`.
3. If the plan rejects the reasoning slug or returns empty output, the request is
   transparently retried once with `auto` + thinking flags.
4. Discovery results are cached (10 minutes on success, 60 seconds on failure) to
   keep requests fast.

## 🐬 DeepSeek: session compatibility + hidden thinking

- **New session shape**: chat-session creation reads the nested
  `biz_data.chat_session` structure used by the current DeepSeek API, while still
  accepting the older flat shape. A missing session id now fails loudly instead of
  producing a broken request.
- **One merged model**: `deepseek` is the only DeepSeek model id; the legacy
  `deepseek-chat` / `deepseek-reasoner` ids still resolve to the same provider.
- **Thinking stays hidden**: every reasoning span (the `THINK` fragment type,
  `response/thinking_content`, bare `{"v":…}` reasoning deltas, `<thinking>` tags)
  is routed to `reasoning_content` / `reasoning` / `thinking`; `content` only ever
  carries the answer.
- **Reasoning-first streaming**: `reasoning_content` is emitted before the answer,
  matching the DeepSeek-reasoner behaviour clients expect.

## 📦 Native installers + local cross-build

New scripts let you build, verify, smoke-test, package, and checksum every release
artifact locally — no CI required:

```bash
bun run build:all    # linux-x64/arm64, darwin-x64/arm64, win32-x64
bun run build:linux  # .deb packages
bun run build:mac    # .dmg images
bun run build:win    # NSIS .exe installer
```

Every run performs preflight checks, cross-compilation, artifact verification, a
smoke test on the host-matching target, packaging, and SHA256 generation.
`postinstall` now also patches `playwright-core`'s `coreDir` resolution so compiled
binaries are portable across machines.

The npm meta package and native installers expose both `token-free-gateway` and the
short alias `tfg`.

## ⚠️ Breaking Changes

- **Copilot model ids changed** with the site redesign. Use `copilot-auto`,
  `copilot-quick`, `copilot-think-deeper`; the old `copilot-smart`, `copilot-study`,
  and `copilot-search` ids were removed.
- **Warp helper renamed**: the script is now `tfg-x-warp` (previously
  `tfg-x-wrap`). Update any scripts or shell aliases that call the old name.

## 🔧 Other Changes

- README (English + 简体中文) refreshed: **13** providers, native installer
  instructions, `tfg` alias, and the `tfg-x-warp` rename.
- New tests: Copilot tab reuse, assistant-only reply selectors, model-id → picker
  resolution, and ChatGPT think-model selection.
- `TFG_CHATGPT_THINK_MODEL` documented in `.env.example`.
- Build output (`build/`) is now gitignored.

## 🔌 Provider lineup

Claude, ChatGPT, DeepSeek, Dola, Gemini, GLM, GLM Intl, Copilot, Kimi, Perplexity,
Qwen, Qwen CN, and Xiaomi MiMo — **13 providers**, all through one
`/v1/chat/completions` endpoint.

## ⬇️ Downloads

### Native installers (recommended)

| Platform | Architecture | File | Install |
| -------- | ------------ | ---- | ------- |
| Linux | x64 | `token-free-gateway_0.8.0_amd64.deb` | `sudo apt install ./token-free-gateway_0.8.0_amd64.deb` |
| Linux | arm64 | `token-free-gateway_0.8.0_arm64.deb` | `sudo apt install ./token-free-gateway_0.8.0_arm64.deb` |
| macOS | Intel | `token-free-gateway-0.8.0-darwin-x64.dmg` | Open the `.dmg`, copy the binary to `/usr/local/bin` |
| macOS | Apple Silicon | `token-free-gateway-0.8.0-darwin-arm64.dmg` | Open the `.dmg`, copy the binary to `/usr/local/bin` |
| Windows | x64 | `token-free-gateway-0.8.0-windows-x64-setup.exe` | Run the setup wizard |

### Portable archives

| Platform | Architecture | File |
| -------- | ------------ | ---- |
| Linux | x64 | `token-free-gateway-linux-x64-v0.8.0.tar.gz` |
| Linux | arm64 | `token-free-gateway-linux-arm64-v0.8.0.tar.gz` |
| macOS | Intel | `token-free-gateway-darwin-x64-v0.8.0.tar.gz` |
| macOS | Apple Silicon | `token-free-gateway-darwin-arm64-v0.8.0.tar.gz` |
| Windows | x64 | `token-free-gateway-win32-x64-v0.8.0.tar.gz` |

```bash
tar xzf token-free-gateway-<platform>.tar.gz
./token-free-gateway serve
```

> `playwright-core` is bundled inside the binary — Chrome/Chromium is the only
> runtime dependency. Verify every asset with `checksums-sha256.txt`.
