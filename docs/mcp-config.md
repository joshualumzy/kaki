# Local MCP configuration (`mcp.json`)

Kaki can connect to MCP servers listed in an `mcp.json` file at the repository root, or at the
path named by `KAKI_MCP_CONFIG`. Workspace members connect further remote HTTP MCP servers
through the workspace settings; this file is for the machine owner, and its stdio entries (which
run commands on the server) are never configurable through the API.

```json
{
  "mcpServers": {
    "notes": {
      "command": "node",
      "args": ["notes-mcp.js"]
    },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer lin_123" },
      "workspaces": ["ws_ab12cd34"]
    }
  }
}
```

Each entry is either a stdio server (`command`, optional `args`, `env`, `cwd`) or a remote HTTP
server (`url`, optional `headers`). An entry can be turned off with `"disabled": true`.

## The `workspaces` list

Every entry may carry an optional `"workspaces"` list of workspace ids. It decides which
workspaces the server is available in:

- **Sample workspace:** the built-in sample workspace (`sample-nanyang-kopi`) never receives any
  `mcp.json` server, with or without the list. Practice-meeting visitors can never reach your
  private connections.
- **With a list:** the entry is available only in the listed workspace ids.
- **Without a list, local-owner mode** (`KAKI_AUTH` unset or `local`, one person on this
  machine): the entry is available in all of the owner's workspaces.
- **Without a list, multi-user mode** (`KAKI_AUTH=1`, password or Google sign-in): the entry is
  available in **no** workspace. Kaki names each unbound entry once at startup with a console
  warning; add a `workspaces` list to bind it.

Workspace ids appear in the workspace settings URL and in the workspace API's `id` field.
