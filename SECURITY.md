# Security Policy

## Supported Versions
| Version | Supported |
|---|---|
| `0.1.x` | Yes |

## Reporting a Vulnerability
Please report suspected vulnerabilities privately to the maintainers (via GitHub Security Advisories or private email configured by the repository owner) rather than filing a public issue.

Include:
- Affected component (`backend`, `engine`, `native_host`, `extension`, `web`, or `scripts`)
- Steps to reproduce
- Impact assessment

## Core Security Guarantees & Limitations
- yoink binds strictly to loopback (`127.0.0.1`) and authenticates local API/WS traffic with a CSPRNG token (`0o600`).
- SSRF defenses block private/loopback/link-local targets by default (configurable only for explicit local/LAN testing).
- yoink does not guarantee protection against malware already running as the same OS user.
- This project has **not** undergone an external security audit or certification.
