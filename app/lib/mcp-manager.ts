import { MCPClient } from "mcp-client";

type MCPServerConfig = {
	name: string;
	url: string;
};

export class MCPManager {
	private clients: Map<string, MCPClient> = new Map();
	private mcpTools: Map<string, any> = new Map();
	private initialized = false;

	async initialize() {
		if (this.initialized) return;
		this.initialized = true;

		if (process.env.MCP_ENABLED !== "true") {
			console.log("MCP disabled. Skipping initialization.");
			return;
		}

		let servers: MCPServerConfig[] = [];
		try {
			servers = JSON.parse(process.env.MCP_SERVERS || "[]");
		} catch (err) {
			console.error("Invalid MCP_SERVERS JSON env value", err);
		}

		// Default to DeepWiki MCP over Streaming HTTP if none configured
		if (!servers.length) {
			servers = [{ name: "deepwiki", url: "https://mcp.deepwiki.com/mcp" }];
			console.log("ℹ️ No MCP servers configured. Defaulting to DeepWiki (streaming HTTP).");
		}

		for (const server of servers) {
			await this.connectToServer(server);
		}
	}

	private async connectToServer(server: MCPServerConfig) {
		try {
			console.log(`🔌 Connecting to MCP server: ${server.name} @ ${server.url}`);
			const client = new MCPClient({ name: "Swift-Voice-Assistant", version: "1.0.0" });
			await client.connect({ type: "httpStream", url: server.url });
			this.clients.set(server.name, client);
			await this.discoverTools(client, server.name);
			console.log(`✅ Connected to ${server.name}`);
		} catch (error) {
			console.error(`❌ Failed to connect to MCP server ${server.name}:`, error);
		}
	}

	private async discoverTools(client: MCPClient, serverName: string) {
		try {
			const tools = await client.getAllTools();
			for (const tool of tools) {
				const toolId = `${serverName}::${tool.name}`;
				this.mcpTools.set(toolId, { ...tool, serverName, client });
			}
			console.log(`🧰 ${serverName}: registered ${tools.length} tools`);
		} catch (error) {
			console.error(`❌ Failed to fetch tools from ${serverName}:`, error);
		}
	}

	getAllMCPTools() {
		return Array.from(this.mcpTools.values());
	}

	async callMCPTool(toolId: string, args: unknown) {
		const tool = this.mcpTools.get(toolId);
		if (!tool) throw new Error(`MCP tool ${toolId} not found`);
		return tool.client.callTool({ name: tool.name, arguments: args });
	}
}

export const mcpManager = new MCPManager();


