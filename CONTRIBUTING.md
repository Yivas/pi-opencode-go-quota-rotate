# Contributing

Issues and pull requests are accepted. The 0.2.x line targets Windows x64 with Node.js 24.9.0 or later. Follow the [development setup](README.md#development), then run `npm run build` and `npm test`. Windows native checks use synthetic data. Do not use personal credentials or configuration for tests. Discuss changes to behavior or scope in an issue before opening a code pull request.

For storage changes, check `/go-accounts` offline with a separate empty profile for each host. Pi 1.12.0 and Pi-Bolt 1.7.2 both reported `No Go accounts are stored.` For quota changes, use simulated HTTP responses and check which account signed each request.

Search existing issues first. Use the issue forms for a documentation problem or a proposal. Include the affected commit/file, Pi and operating-system context when relevant, a sanitized reproduction, and expected versus observed behavior. Use “not applicable” for runtime fields when reporting a documentation problem.

Never include API keys, account identifiers, prompts, transcripts, private configuration or raw provider logs. Report vulnerabilities through [SECURITY.md](SECURITY.md).

For a pull request, describe the change, why it is needed and the checks performed. Check relative links and factual claims; do not invent installation commands or compatibility. Runtime changes must include focused tests. Keep changes focused and explain any compatibility or privacy risks. Follow the [Code of Conduct](CODE_OF_CONDUCT.md).

No review or release deadline is guaranteed.
