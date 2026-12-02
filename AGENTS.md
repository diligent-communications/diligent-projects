# Agents

Build phase: Build (set 2026-11-30, Orca item 298)

Bot PRs: on (set 2026-12-01, Orca item 316)

The app is still being assembled. In this phase a review finding holds a merge when it concerns direction, structure, the main path, saved work, money or security; other findings are recorded as notes. The phase changes only how findings are weighed: failed checks, weakened or removed tests, and the full review of any change that touches real data, sign-in, credentials, money movement or releases still hold a merge in every phase.

- Hardening notes: https://github.com/diligent-communications/diligent-projects/issues/24
- Agent operations (CLI and MCP): [docs/AGENT_OPERATIONS.md](docs/AGENT_OPERATIONS.md)
- CI checks `main` after each merge. Fix a red `main` before merging another pull request.
- Synthetic data only. No real customer, vendor or job records, private paths, credentials or internal IDs in this repository.
