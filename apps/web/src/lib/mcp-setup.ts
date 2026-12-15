// MCP setup text on the Account page (routes/account-mcp.tsx): the address
// AI apps use and the snippets for a key connection.

/**
 * Pragnatics' MCP address: the server's public one (PRAGNATICS_PUBLIC_URL + /mcp,
 * from /api/approvals) when it said it, else this page's /mcp.
 */
export const mcpAddress = (serverUrl?: string, origin = globalThis.location?.origin ?? "") =>
  serverUrl ?? `${origin}/mcp`;

/** The name AI apps list the server under in the setup snippets. */
export const MCP_SERVER_NAME = "pragnatics";

/** The Claude Code command and the mcp.json for a key connection. */
export function keySnippets(url: string, key: string): { command: string; config: string } {
  return {
    command: `claude mcp add --transport http ${MCP_SERVER_NAME} ${url} --header "Authorization: Bearer ${key}"`,
    config: JSON.stringify(
      { mcpServers: { [MCP_SERVER_NAME]: { url, headers: { Authorization: `Bearer ${key}` } } } },
      null,
      2,
    ),
  };
}
