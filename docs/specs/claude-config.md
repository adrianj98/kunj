# Your Claude Code configuration in branch containers

The claude on the laptop reads `~/.claude/CLAUDE.md`, `settings.json`, agents, commands, plugins and
the MCP servers in `~/.claude.json`. A branch container had only the token and what `container.files`
listed. remote-parity.md G5.

## Status

| Part | State |
| --- | --- |
| CLAUDE.md, agents, commands, safe settings, enabled plugins, host-independent MCP servers copied on create and every start (`container.claudeConfig`, default true) | Built, unit tested, the user's real config loaded by Claude Code 2.1.335 in the sandbox image |
| OAuth logins of HTTP MCP servers (`container.claudeMcpLogins`) | Not built: they are credentials; proposal kept below |

## What is copied

`copyClaudeConfig()` (src/lib/container/claudeconfig.ts), as the container user, into its `~/.claude`,
after the env file on create (and on the first seed of a resumed container) and from `refreshFiles` on
every later start; not on `ct open`, never for a snapshot (`namesFor`). A failure is a warning.

- `CLAUDE.md`, `agents/`, `commands/` (files only, no symlinks, no `.git`).
- `settings.json` with only `SAFE_SETTINGS` keys (model, permissions without `additionalDirectories`,
  enabledPlugins, theme, outputStyle and a few display keys). Never `hooks`, `env`, `statusLine`,
  `apiKeyHelper` or anything else: they run host commands, name host paths or hold tokens.
- Each enabled plugin: its installed folder (`installPath`), its marketplace's
  `.claude-plugin/marketplace.json` and, when the manifest's `source` is a `./` folder inside the
  marketplace, that folder. Claude Code refuses a plugin whose marketplace it does not know, and loads
  in-marketplace plugins from the marketplace directory, so both are needed; the rest of a marketplace
  clone (most of its size) is not. `installed_plugins.json` and `known_marketplaces.json` are rewritten
  for the copied plugins with container paths. `enabledPlugins` lists only those. A plugin installed or
  listed outside `~/.claude` is left out with a note.
- MCP servers from `~/.claude.json`'s top-level `mcpServers`, merged by name into the container's
  `~/.claude.json` (other keys and servers, the bridge's `chrome` included, stay): only those with no
  `env`, no `headers`, no host path (`/Users/`, `~/`, `/opt/homebrew/` …), no userinfo or query in the
  URL and no argument naming a key, token, secret or password (`carriesCredential()`). Left-out ones are named in
  a warning, never their values.
- Skills are not part of it: `container.files` (`~/.claude/skills:~/.claude/skills`) already copies them.

Plugin folders are sent only when they changed: `~/.claude/plugins/.kunj-copied` in the container holds
`<path>\t<stamp>`, the stamp a hash of the folder's files (paths, modes, content), so an edited plugin
is sent again whatever its version. Plugin folders and marketplace manifests must resolve (symlinks
followed) inside `~/.claude/plugins`; one that leads out is left out with a note, because marketplace
content is third-party. A first
copy of a 21 MB config took 0.8 s locally, a later start 0.1 s.

Files are added and replaced, like `container.files`: an edit in the container to a copied file is lost
on the next start, and a file deleted on the laptop stays in the container.

## Not done: MCP logins

OAuth tokens for HTTP MCP servers (alertd-core's `.mcp.json`) are user credentials. Proposal: copied only
by name with `container.claudeMcpLogins`, as a secret delivery.
