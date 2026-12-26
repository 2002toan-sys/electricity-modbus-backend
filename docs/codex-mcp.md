# Codex Hotel Modbus plugin

The Codex plugin connects to the backend's remote MCP endpoint at `/mcp`. The endpoint is disabled until `MCP_ACCESS_TOKEN` is configured.

## Backend setup

1. Generate an MCP token with at least 32 characters, separate from `API_KEY`:

   ```sh
   openssl rand -hex 32
   ```

2. Set `MCP_ACCESS_TOKEN` in the backend `.env` file (or the deployment secret store), then restart the backend container.
3. Configure the customer's HTTPS reverse proxy to forward `POST /mcp` to the backend on port `3000`. Keep the backend port private where possible. The reverse proxy must preserve the `Authorization` header and allow JSON POST bodies.
4. Confirm that `https://<customer-domain>/mcp` reaches the backend over HTTPS. An unauthenticated request should return `401`; an unset backend token returns `503`.

The MCP token grants access to the plugin's monitoring and relay tools. Store it as a deployment secret, rotate it when needed, and do not put it in source control, logs, or prompts. Backend relay write settings still apply.

## Install in Codex

From the repository root, add the local marketplace and install the plugin:

```sh
codex plugin marketplace add ./plugins
codex plugin add hotel-modbus-control@hotel-modbus-internal
```

When Codex prompts for the server URL, enter `https://<customer-domain>/mcp`. When it prompts for the bearer credential, enter the deployment's `MCP_ACCESS_TOKEN`. Start a new Codex session after installation so the tool list is refreshed.

OpenAI documents customer-specific URL templates for plugin instances, but says this flow is currently supported only for trusted developers. If the target Codex surface does not offer the URL entry during setup, set the `url` in `plugins/hotel-modbus-control/mcp.json` to the customer's endpoint before installing, or add the endpoint as a custom remote MCP server with bearer authentication.

The local marketplace loads the plugin package from this repository. The plugin connection uses the endpoint and credential supplied for that customer instance.

## Tools

| Tool | Operation |
| --- | --- |
| `get_room_status` | Read all rooms or one room, including occupancy and relay states. |
| `get_plc_status` | Read configured PLC connection states. |
| `get_room_history` | Read paginated room history, optionally filtered by room and date range. |
| `control_relay` | Set one room's main or sub relay to `on` or `off`. |

The plugin skill requires the user to approve the exact room, relay, and target state before `control_relay` is called. The server also rejects invalid arguments and disabled relay writes.

## Deployment notes

- The MCP endpoint is served by the existing backend process; no extra container or listening port is required.
- Use HTTPS at the reverse proxy. Do not expose a plain HTTP MCP endpoint to the internet.
- `MCP_ACCESS_TOKEN` is independent of the backend `API_KEY`; the MCP route uses the bearer token and calls backend use cases directly.
- The endpoint is stateless and only accepts MCP JSON-RPC `POST` requests. It supports the tools needed by this plugin and does not expose account, configuration, or database-management operations.
