<div align="center">

# Modus

<p align="center"><img src="assets/modus-banner.png" alt="Modus banner" /></p>

**A Chrome MV3 extension that makes ChatGPT faster, cleaner, and easier to manage.**

![Version](https://img.shields.io/badge/Version-3.8.7-0a7ea4?style=flat-square)
![Chrome](https://img.shields.io/badge/Chrome-MV3-3c873a?style=flat-square&logo=googlechrome&logoColor=white)
![Platform](https://img.shields.io/badge/Platform-Web-FF6D00?style=flat-square&logo=googlechrome&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

</div>

---

## Features

| # | Feature | Detail |
|---|---|---|
| 01 | Typing Lag Fix | Reduces long-chat rendering lag with `content-visibility` virtualization |
| 02 | Compact Sidebar | Replaces dense history links with a compact icon layout |
| 03 | Bulk Actions | Select and manage multiple chats from one place |
| 04 | Model Badge | Shows the active model with fallback handling (Radix popover compatible) |
| 05 | Context Bar | Displays token usage and warning states |
| 06 | Date Groups | Groups chat history by time period |
| 07 | Chat Vault | Keeps hidden chats behind a PIN-protected vault |
| 08 | Header Capture | Captures auth headers for API-aware workflows |
| 09 | Smart Selectors | Centralized selector fallbacks resilient across UI changes |
| 10 | Local Encryption | AES-GCM-256 encryption of extension transcript copies for locked chats |
| 11 | Export | Export conversations as Markdown, Plain Text, JSON, PDF, or Context Package |
| 12 | Chat Log | Incremental DOM-based message logging with deduplication |
| 13 | Context Package | Portable conversation context for transferring to other AIs |
| 14 | Zero Analytics | No tracking, no telemetry, no external services |
| 15 | Privacy First | Stores only what the extension needs locally |

---

## Getting Started

```bash
git clone https://github.com/aryan-astra/Modus.git
cd modus
```

1. Open `chrome://extensions` in Chrome or Edge.
2. Turn on Developer mode.
3. Click Load unpacked and choose this folder.
4. Open ChatGPT and use the extension toolbar popup to configure features.

---

## Releases

When `manifest.json`/`package.json` version is bumped and pushed to `main`, GitHub Actions creates tag `v<version>`, publishes a GitHub Release, and attaches the extension ZIP asset automatically.

Unzip the attached archive and load the extracted folder as an unpacked extension.

---

## Architecture

```
manifest.json             Extension metadata (MV3, ES module content script)
src/
  content.js              Main orchestrator — boot, features, SPA navigation
  compat/selectors.js     Centralized DOM selector compatibility layer
  crypto.js               AES-GCM-256 encryption via Web Crypto API
  chatlog.js              Incremental DOM-based message logging
  export.js               Export in MD/TXT/JSON/PDF/Context formats
background.js             Service worker — header capture, tab sync, defaults
popup.*                   Settings UI
styles.css                Injected CSS (checkboxes, action bar)
assets/                   Extension icons (programmatic PNG generation)
tests/                    Unit tests (Node.js native test runner)
tools/                    Playwright integration tests + icon generator
```

---

## Testing

```bash
npm test              # Unit tests (selectors, crypto, export)
npm run test:full     # Playwright integration tests (requires browser)
npm run playwright:launch         # Launch browser for manual testing
npm run playwright:diagnose       # Deep DOM diagnostics
```

See [TESTING.md](TESTING.md) for the full testing guide.

---

## Export Formats

| Format | Extension | Use Case |
|--------|-----------|----------|
| Markdown | `.md` | Rich formatting, code blocks, headers |
| Plain Text | `.txt` | Clean transcript, universally readable |
| JSON | `.json` | Structured data for developers and APIs |
| PDF | via print | Whitepaper layout |
| Context Package | `.txt` | Portable context for other AIs/agents |

---

## Encryption

Locked chats use AES-GCM-256 encryption (via Web Crypto API) with PBKDF2 key derivation (100,000 iterations). Each message is encrypted with a random salt and IV, ensuring identical messages produce different ciphertexts. PINs are stored as SHA-256 hashes.

---

## License

MIT License. See [LICENSE](LICENSE).
