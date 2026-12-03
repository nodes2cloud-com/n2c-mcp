# Changelog

All notable user-visible changes to `n2c-mcp`. Versions match npm and the MCP Registry entry
`com.nodes2cloud/mcp`.

## 1.3.1 (unreleased)

### Fixed

- `install` with no token and no terminal (an agent or CI job running it) now fails with exit
  code 1 and says how to proceed: set `N2C_API_KEY`, pass `--key`, or use a client that signs in
  through the browser. It used to print the token prompt and read an empty stdin. Nothing is
  written in that case.
- `install` rejects anything that isn't a real Personal Access Token (`n2c_pat_` followed by 32
  hexadecimal characters), from `--key`, `--token`, `N2C_API_KEY` or the prompt. Placeholders
  copied from the docs, such as `n2c_pat_...` or `n2c_pat_YOUR_TOKEN`, used to be written into the
  client config as the token, followed by "Installed". The error never repeats the value.

### Changed

- The offline tool list used in no-key preview mode (when the live server card can't be fetched)
  now matches the current server: 29 tools, adding `get_deployment_metrics`, with updated tool
  descriptions.

## 1.3.0 (2026-12-03)

### Added

- `install --client <id>` installs into any client in the shared MCP client registry (Cursor,
  VS Code, Kiro, Zed, Codex, Gemini CLI, Roo Code, OpenCode and more). `--list` shows the ids and
  which clients get a config file written versus printed setup steps. The numbered choices 1-11
  from earlier versions still work.
- Browser sign-in (OAuth) by default for clients that support it, so no token is needed.
- `--scope user|project` picks which config file to write.
- Correct config keys for VS Code, Zed and OpenCode, which earlier versions got wrong.

### Security

- The installer refuses to write a token into a project config file that git doesn't ignore
  (for example `.cursor/mcp.json` in a repository) unless you pass `--allow-project-token`. It
  also refuses when git can't confirm the file is ignored, and when a symlink points the project
  config outside the project.
- Token config files are written to a new 0600 file and renamed into place, so the token is never
  readable by other users, even briefly.
- The token prompt no longer echoes what you type, and passing `--key` / `--token` prints a note
  that the token stays in your shell history.
- `N2C_MCP_ENDPOINT` and `--endpoint` must be https (plain http only for localhost). The proxy
  exits rather than send the token in clear text, notes a non-Nodes2Cloud host, and never follows
  a redirect with the token.
- `N2C_SESSION_TOKEN` is no longer read, since the API refuses browser sessions on `/mcp`. A
  notice points to `N2C_API_KEY`.
- The release workflow verifies the `mcp-publisher` binary against a pinned sha256 and runs it in
  a separate job without the npm OIDC permission.

## 1.2.0 (2026-10-24)

Earlier releases are listed on [npm](https://www.npmjs.com/package/n2c-mcp?activeTab=versions).
