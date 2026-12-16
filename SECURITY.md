# Security Policy

## Built-In Browser Safety Architecture

OpenWebSkydive implements defense-in-depth safeguards for autonomous and co-speech browser control:

1. **Forbidden Target & Private Browsing Shield**: Automatically blocks attachment and clears in-flight actions on password managers (`1Password`, `Bitwarden`, `LastPass`), `chrome://settings/passwords`, crypto wallets, and incognito/private windows across 60+ locales.
2. **Stage-1 URL & Exfiltration Audit**: Blocks `javascript:`, `file:`, executable downloads, and credential-exfiltration query parameters before navigation.
3. **Stage-2 DOM Hardware Gate & Confirmation Ring**: Shields `<input type="password">` fields from synthetic clicks/typing and intercepts destructive/payment controls (`.btn-danger`, delete/transfer buttons), requiring explicit human confirmation (`Tab` to approve / `Esc` or spoken `"不对"` / `"cancel"` to abort in `0ms`).
4. **Physical User Priority (`InputGuard` NACK)**: Any physical mouse/keyboard conflict or double-`Escape` immediately releases held inputs and cancels active model generation.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately via [GitHub Security Advisories](https://github.com/zkcpku/OpenWebSkydive/security/advisories/new). Include steps to reproduce, affected package (`protocol`, `omni-gateway`, or `chrome-extension`), and potential impact.
