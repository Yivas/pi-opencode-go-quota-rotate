# pi-opencode-go-quota-rotate

Switch OpenCode Go accounts when one runs out of quota in Pi or Pi-Bolt on Windows x64. [Install the extension](#install), then run `/go-accounts` to add accounts and check remaining quota.

[npm](https://www.npmjs.com/package/pi-opencode-go-quota-rotate) · [Releases](https://github.com/Yivas/pi-opencode-go-quota-rotate/releases) · [Changelog](https://github.com/Yivas/pi-opencode-go-quota-rotate/blob/main/CHANGELOG.md)

## What it does

- Keeps the Go catalog and `models.json` customizations across reloads. If an offline start has no cached catalog and the provider publishes nothing, rotation starts with the built-in models.
- Protects keys with Windows DPAPI, AES-256-GCM and current-user-only permissions. `/go-accounts` shows the active account, remaining quota and reset times, and lets you add, disable or remove accounts.
- Before a request, it reads usage from `https://opencode.ai/zen/go/v1/usage` (at most once per account per minute, 5 s timeout), keeps the current account while usable, and otherwise picks the one with the most room in its tightest window (ties: nearest reset, then stable ID). Quota windows are never added together.
- On HTTP 429 with top-level `GoUsageLimitError` (valid UTF-8 JSON, up to 8192 bytes, read within 1 second), it retries once with another enabled account that has quota without waiting for a usage check. The exhausted account stays out of rotation until its retry delay expires and fresh usage shows available quota. Unclassified 429 responses still require usage confirmation.
- If no eligible alternative exists or the request body cannot be replayed, you get the original response. SDK retries are off, and a request makes at most two sends.
- After a failed step, Pi may display retry messages. The extension blocks those sends until you enter a new message. Compaction and branch summaries have separate budgets.

## Limits you should know

- **Windows x64 only.** On Linux and macOS the extension does not activate and original Go keeps working, with a notice. There is no unattended protected storage there yet, and plaintext is not an option.
- **Test coverage.** Earlier checks used two real accounts. The immediate switch on quota exhaustion was tested with simulated HTTP responses on Anthropic Messages, OpenAI Completions and OpenAI Responses. A successful switch after live exhaustion is still unverified.
- **Rotation does not create quota.** Keys from the same workspace share one allowance. Use only accounts you own or may use, under the provider's terms.
- **It does not enable payments, change billing or switch to Zen.** Your account settings may still allow extra charges; this extension does not reduce them.
- **Protected storage runs in a helper process** with native code (Koffi). It fails closed: if storage is unavailable, managed requests are blocked rather than falling back to anything else. An update whose acknowledgement is lost is reported as indeterminate and never replayed. This is crash isolation, not a sandbox against malicious native code.
- OpenCode Go reports usage for a rolling 5-hour window, a week and a month; there is no daily window. In RPC and print modes the command lists usage as text and cannot add accounts, because there is no hidden input there.
- The auxiliary requests Pi makes without a signal (for example cache warming) are refused on the managed path.

## Install

Use Windows x64 and Node.js 24.9.0 or later. Pi-Bolt needs a separate Node.js installation and Windows installed at `C:\Windows`. If `SystemRoot` is missing or points elsewhere, or the Windows PowerShell executable under `C:\Windows\System32` resolves elsewhere, Pi-Bolt cannot use protected storage and managed requests are blocked.

For Pi-Bolt, the extension checks `NVM_SYMLINK` first. If that variable is unset, it looks in `Program Files\nodejs`. Windows PowerShell checks the installation location and the OpenJS Foundation signature before the helper receives a storage request.

```text
pi install npm:pi-opencode-go-quota-rotate
```

Then run `/go-accounts`, choose **+ Add account**, give the account a name and paste its key. Repeat for each account. Pi's own `/login` is not used for OpenCode Go, because its dialog shows the key as you type it. The package depends on [Koffi](https://koffi.dev/) 3.3.3 (MIT), which Pi's installer fetches with its prebuilt Windows binary.

### Subagents

If background subagents report `No API key found for opencode-go`, check their extension list. If you restrict `subagents.defaultExtensions` or an agent's `extensions`, add the package entry alongside the existing entries and restart Pi:

```json
{
  "subagents": {
    "defaultExtensions": ["<pi agent dir>/npm/node_modules/pi-opencode-go-quota-rotate/dist/index.js"]
  }
}
```

Foreground subagents inherit the provider from the main session and need nothing.

## Development

```text
npm install --no-save --package-lock=false @earendil-works/pi-coding-agent@1.12.0 @earendil-works/pi-ai@1.12.0 @earendil-works/pi-tui@1.4.0
npm run build    # compiles dist/, the code Pi loads
node scripts/test.mjs
```

The test runner uses a temporary home and agent directory. The versions above are the peer dependencies used for the Windows build, not a requirement to install those exact versions in Pi.

## Participation

Issues and pull requests are welcome ([CONTRIBUTING](https://github.com/Yivas/pi-opencode-go-quota-rotate/blob/main/CONTRIBUTING.md), [Code of Conduct](https://github.com/Yivas/pi-opencode-go-quota-rotate/blob/main/CODE_OF_CONDUCT.md)). Report security problems through [SECURITY.md](https://github.com/Yivas/pi-opencode-go-quota-rotate/blob/main/SECURITY.md), not public issues. No response time or release date is guaranteed.

## License

[MIT](https://github.com/Yivas/pi-opencode-go-quota-rotate/blob/main/LICENSE), Copyright (c) 2026 Yivas.
