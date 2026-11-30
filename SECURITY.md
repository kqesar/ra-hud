# Security policy

## Reporting a vulnerability

Please report it privately through GitHub:
**Security → Report a vulnerability** on this repository
([private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)).
Do not open a public issue for it.

This is a personal project maintained on a best-effort basis: expect an answer
within a few days, not hours.

## Scope

`ra-hud` runs on the player's own desktop. What it holds and exposes:

- **The RetroAchievements web API key**, read from `~/.config/ra-hud/env`
  (`chmod 600`, never committed, never logged). It only grants read access to
  public RetroAchievements data, but it is tied to the account.
- **Nothing reachable from the network.** The daemon talks *to* RetroArch's
  UDP command port on 127.0.0.1 and *to* retroachievements.org over HTTPS. Its
  UDP sockets are bound to loopback, so only local processes can answer them,
  and its single-instance lock is an abstract Unix socket.
- **A sandboxed systemd user unit** for the daemon (`ProtectHome=read-only`,
  explicit `ReadWritePaths`), see [docs/deployment.md](docs/deployment.md).

Known and documented trade-off, not a vulnerability of this project:
RetroArch's own command interface (`network_cmd_enable`) is unauthenticated and
binds to every interface — see
[docs/operations.md](docs/operations.md#retroarchs-command-interface-is-unauthenticated-and-world-reachable)
for the firewall rule that closes it.
