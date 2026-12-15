import { describe, expect, it } from "vitest";
import { keySnippets, MCP_SERVER_NAME, mcpAddress } from "./mcp-setup.ts";

describe("MCP setup", () => {
  it("uses the server's public address when it gives one, not the page's", () => {
    expect(mcpAddress("https://pragnatics.example.com/mcp", "http://127.0.0.1:5173")).toBe(
      "https://pragnatics.example.com/mcp",
    );
    expect(mcpAddress(undefined, "http://127.0.0.1:5173")).toBe("http://127.0.0.1:5173/mcp");
  });

  it("names the server pragnatics in both snippets", () => {
    expect(MCP_SERVER_NAME).toBe("pragnatics");
    const { command, config } = keySnippets("https://pragnatics.example.com/mcp", "prg_abc");
    expect(command).toBe(
      'claude mcp add --transport http pragnatics https://pragnatics.example.com/mcp --header "Authorization: Bearer prg_abc"',
    );
    expect(JSON.parse(config)).toEqual({
      mcpServers: {
        pragnatics: {
          url: "https://pragnatics.example.com/mcp",
          headers: { Authorization: "Bearer prg_abc" },
        },
      },
    });
  });
});
