# Security Policy

BLADE is an experimental proof of concept in beta. Nobody has audited it or the Blood cryptography it uses. Run only code you trust, and do not expose it directly to the public internet.

## Reporting a vulnerability

If you find a security issue, please report it privately using GitHub's private vulnerability reporting on this repository:

<https://github.com/ryuzcorp/blade/security/advisories/new>

If private reporting is unavailable, open an issue at <https://github.com/ryuzcorp/blade/issues> without exploit details and ask for a private contact channel.

Please include:

- The affected commit, release tag, or binary (`blade --version`).
- A description of the issue and its impact.
- Steps to reproduce, if possible.

## Scope and known limitations

- Process isolation relies on Linux user namespaces (`bwrap`), `prlimit`, and seccomp filters configured by `pkg/keeper` and `pkg/handover`.
- `pkg/blade` spawns external tools (`blood`, `wasm-ld`, `esbuild` / bundler) when building Workers from source, and `pkg/keeper` spawns the sandboxed runtime subprocesses.
- Cryptography in Blood dependencies (`crypto`, `tls`, `pkg/oidc`, `pkg/bucket/sign.blood`) has not been independently audited.
- Supported versions: only the latest beta release on `main` receives fixes.
