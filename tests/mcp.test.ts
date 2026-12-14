import { test } from "node:test";
import assert from "node:assert/strict";
import {
  App,
  McpToolError,
  createMcpHandler,
  findRoutesMissingResponseBodySchema,
  mcpRoutes,
  validateMcpInput,
  type McpHandler,
  type McpJsonSchema,
} from "../src/index.js";

const ENDPOINT = "http://test.local/mcp";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

function createTestHandler(): McpHandler {
  return createMcpHandler({
    serverInfo: { name: "inventory-mcp", title: "Inventory MCP", version: "1.0.0" },
    instructions: "Use this server for inventory lookups.",
    tools: [
      {
        name: "inventory_lookup",
        title: "Inventory lookup",
        description: "Look up available units by SKU.",
        inputSchema: {
          type: "object",
          properties: { sku: { type: "string" } },
          required: ["sku"],
          additionalProperties: false,
        },
        handler: async (args) => {
          const sku = typeof args.sku === "string" ? args.sku : "";
          if (!sku) throw new McpToolError("`sku` is required.");
          return {
            content: [{ type: "text", text: `${sku}: 42 units` }],
            structuredContent: { sku, units: 42 },
          };
        },
      },
      {
        name: "inventory_fail",
        description: "Throw an unexpected failure.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        handler: () => {
          throw new Error("database offline");
        },
      },
    ],
    resources: [
      {
        uri: "daloy://schemas/inventory",
        name: "inventory_schema",
        title: "Inventory schema",
        description: "Shape of the inventory table.",
        mimeType: "application/json",
        read: () => ({
          uri: "daloy://schemas/inventory",
          mimeType: "application/json",
          text: '{"sku":"string","units":"number"}',
        }),
      },
    ],
    prompts: [
      {
        name: "stock_report",
        title: "Stock report",
        description: "Prepare a stock report prompt.",
        arguments: [{ name: "sku", required: true }],
        get: (args) => ({
          messages: [
            {
              role: "user",
              content: { type: "text", text: `Summarize stock for ${String(args.sku)}` },
            },
          ],
        }),
      },
    ],
    exposeInternalErrors: false,
  });
}

function post(handler: McpHandler, body: string | object, headers: Record<string, string> = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return handler(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw,
    })
  );
}

async function rpc(
  handler: McpHandler,
  body: object,
  headers?: Record<string, string>
): Promise<{ res: Response; json: RpcResponse }> {
  const res = await post(handler, body, headers);
  const json = (await res.json()) as RpcResponse;
  return { res, json };
}

test("createMcpHandler negotiates initialize and advertises configured capabilities", async () => {
  const handler = createTestHandler();
  const { res, json } = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    },
  });

  assert.equal(res.status, 200);
  assert.equal(json.result.protocolVersion, "2025-06-18");
  assert.deepEqual(json.result.capabilities, {
    tools: {},
    resources: {},
    prompts: {},
  });
  assert.equal(json.result.serverInfo.name, "inventory-mcp");
  assert.equal(json.result.instructions, "Use this server for inventory lookups.");
});

test("createMcpHandler lists and calls tools with structured output", async () => {
  const handler = createTestHandler();
  const listed = await rpc(handler, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(
    listed.json.result.tools.map((tool: { name: string }) => tool.name),
    ["inventory_lookup", "inventory_fail"]
  );
  assert.equal(listed.json.result.tools[0].inputSchema.additionalProperties, false);
  assert.equal("handler" in listed.json.result.tools[0], false);

  const called = await rpc(handler, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "inventory_lookup", arguments: { sku: "ABC-123" } },
  });

  assert.equal(called.json.result.content[0].text, "ABC-123: 42 units");
  assert.deepEqual(called.json.result.structuredContent, { sku: "ABC-123", units: 42 });
});

test("createMcpHandler strips prototype-pollution keys from tool arguments", async () => {
  let received: string[] = [];
  const handler = createMcpHandler({
    serverInfo: { name: "echo-mcp", version: "1.0.0" },
    tools: [
      {
        name: "echo_keys",
        description: "Echo the own-property names of the received arguments.",
        inputSchema: { type: "object", additionalProperties: true },
        handler: (args) => {
          received = Object.getOwnPropertyNames(args);
          return { content: [{ type: "text", text: received.join(",") }] };
        },
      },
    ],
  });

  // Hand-written JSON: a JS object literal's `__proto__` sets the prototype and
  // would be dropped by JSON.stringify, so the raw string is required to prove
  // the parser strips the pollution keys. A raw `JSON.parse` would surface
  // `__proto__` / `constructor` / `prototype` as own keys on `arguments`.
  const raw =
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":' +
    '{"name":"echo_keys","arguments":' +
    '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","sku":"OK"}}}';
  const res = await post(handler, raw);
  const json = (await res.json()) as RpcResponse;

  assert.equal(json.error, undefined);
  assert.deepEqual(received, ["sku"]);
  // Global prototype must remain unpolluted regardless of the payload.
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("createMcpHandler returns recoverable tool errors as MCP tool results", async () => {
  const handler = createTestHandler();
  // `{ sku: "" }` satisfies the inputSchema (sku present, string) so validation
  // passes and the handler's own McpToolError surfaces as a recoverable result.
  const { json } = await rpc(handler, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "inventory_lookup", arguments: { sku: "" } },
  });

  assert.equal(json.result.isError, true);
  assert.equal(json.result.content[0].text, "`sku` is required.");
});

test("createMcpHandler rejects tools/call arguments that violate inputSchema", async () => {
  const handler = createTestHandler();

  // Missing required property -> JSON-RPC -32602 before the handler runs.
  const missing = await rpc(handler, {
    jsonrpc: "2.0",
    id: 40,
    method: "tools/call",
    params: { name: "inventory_lookup", arguments: {} },
  });
  assert.equal(missing.json.result, undefined);
  assert.equal(missing.json.error?.code, -32602);
  assert.match(missing.json.error!.message, /sku/);

  // Wrong type for a declared property.
  const wrongType = await rpc(handler, {
    jsonrpc: "2.0",
    id: 41,
    method: "tools/call",
    params: { name: "inventory_lookup", arguments: { sku: 123 } },
  });
  assert.equal(wrongType.json.error?.code, -32602);
  assert.match(wrongType.json.error!.message, /expected string/);

  // Unexpected key rejected by additionalProperties:false.
  const extra = await rpc(handler, {
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: { name: "inventory_lookup", arguments: { sku: "OK", drop: true } },
  });
  assert.equal(extra.json.error?.code, -32602);
  assert.match(extra.json.error!.message, /unexpected property/);
});

test("validateMcpInput enforces the supported JSON Schema subset", () => {
  // No constraints -> anything valid.
  assert.deepEqual(validateMcpInput({}, { anything: 1 }), []);
  assert.deepEqual(validateMcpInput({ type: "object" }, {}), []);

  // type (incl. integer) and multi-type.
  assert.match(validateMcpInput({ type: "string" }, 5)[0]!, /expected string/);
  assert.match(validateMcpInput({ type: "integer" }, 1.5)[0]!, /expected integer/);
  assert.deepEqual(validateMcpInput({ type: ["string", "null"] }, null), []);
  assert.match(validateMcpInput({ type: ["string", "number"] }, true)[0]!, /expected one of/);

  // required + additionalProperties:false.
  const objSchema: McpJsonSchema = {
    type: "object",
    properties: { a: { type: "string" } },
    required: ["a"],
    additionalProperties: false,
  };
  assert.deepEqual(validateMcpInput(objSchema, { a: "x" }), []);
  assert.match(validateMcpInput(objSchema, {})[0]!, /required property is missing/);
  assert.match(validateMcpInput(objSchema, { a: "x", b: 1 })[0]!, /unexpected property/);
  assert.match(validateMcpInput(objSchema, { a: 1 })[0]!, /expected string/);

  // enum + const.
  assert.deepEqual(validateMcpInput({ enum: ["a", "b"] }, "a"), []);
  assert.match(validateMcpInput({ enum: ["a", "b"] }, "c")[0]!, /enum/);
  assert.match(validateMcpInput({ const: 42 }, 7)[0]!, /constant/);

  // string + number bounds.
  assert.match(validateMcpInput({ type: "string", minLength: 2 }, "a")[0]!, /minLength/);
  assert.match(validateMcpInput({ type: "string", maxLength: 2 }, "abc")[0]!, /maxLength/);
  assert.match(validateMcpInput({ type: "number", minimum: 5 }, 1)[0]!, /below minimum/);
  assert.match(validateMcpInput({ type: "number", maximum: 10 }, 20)[0]!, /above maximum/);

  // array items + bounds, and additionalProperties as a subschema.
  const arrSchema: McpJsonSchema = {
    type: "array",
    items: { type: "number" },
    minItems: 1,
    maxItems: 2,
  };
  assert.deepEqual(validateMcpInput(arrSchema, [1, 2]), []);
  assert.match(validateMcpInput(arrSchema, [])[0]!, /minItems/);
  assert.match(validateMcpInput(arrSchema, [1, 2, 3])[0]!, /maxItems/);
  assert.match(validateMcpInput(arrSchema, ["x"])[0]!, /expected number/);
  const mapSchema: McpJsonSchema = { type: "object", additionalProperties: { type: "number" } };
  assert.deepEqual(validateMcpInput(mapSchema, { a: 1, b: 2 }), []);
  assert.match(validateMcpInput(mapSchema, { a: "x" })[0]!, /expected number/);

  // Nested required propagates a pathed error.
  const nested: McpJsonSchema = {
    type: "object",
    properties: {
      inner: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    },
    required: ["inner"],
  };
  assert.deepEqual(validateMcpInput(nested, { inner: { n: 3 } }), []);
  assert.match(validateMcpInput(nested, { inner: {} })[0]!, /\.n: required property is missing/);
});

test("validateMcpInput caps the error count and recursion depth", () => {
  // additionalProperties:false + 40 unexpected keys -> errors are capped so a
  // hostile payload can't inflate the response.
  const closed: McpJsonSchema = { type: "object", additionalProperties: false };
  const many: Record<string, number> = {};
  for (let i = 0; i < 40; i++) many[`k${i}`] = i;
  assert.equal(validateMcpInput(closed, many).length, 20);

  // A payload nested past the depth cap is refused rather than overflowing.
  let deepSchema: McpJsonSchema = { type: "integer" };
  let deepValue: unknown = 0;
  for (let i = 0; i < 70; i++) {
    deepSchema = { type: "object", properties: { x: deepSchema }, required: ["x"] };
    deepValue = { x: deepValue };
  }
  assert.ok(
    validateMcpInput(deepSchema, deepValue).some((e) => /maximum validation depth/.test(e))
  );
});

test("createMcpHandler redacts unexpected tool failures by default in production mode", async () => {
  const handler = createTestHandler();
  const { json } = await rpc(handler, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "inventory_fail", arguments: {} },
  });

  assert.equal(json.error?.code, -32603);
  assert.equal(json.error?.message, "Tool execution failed.");
  assert.equal(json.error?.data, undefined);
});

test("createMcpHandler lists and reads resources", async () => {
  const handler = createTestHandler();
  const listed = await rpc(handler, { jsonrpc: "2.0", id: 6, method: "resources/list" });
  assert.deepEqual(
    listed.json.result.resources.map((resource: { uri: string }) => resource.uri),
    ["daloy://schemas/inventory"]
  );

  const read = await rpc(handler, {
    jsonrpc: "2.0",
    id: 7,
    method: "resources/read",
    params: { uri: "daloy://schemas/inventory" },
  });
  assert.deepEqual(read.json.result.contents, [
    {
      uri: "daloy://schemas/inventory",
      mimeType: "application/json",
      text: '{"sku":"string","units":"number"}',
    },
  ]);
});

test("createMcpHandler lists and renders prompts", async () => {
  const handler = createTestHandler();
  const listed = await rpc(handler, { jsonrpc: "2.0", id: 8, method: "prompts/list" });
  assert.deepEqual(
    listed.json.result.prompts.map((prompt: { name: string }) => prompt.name),
    ["stock_report"]
  );

  const rendered = await rpc(handler, {
    jsonrpc: "2.0",
    id: 9,
    method: "prompts/get",
    params: { name: "stock_report", arguments: { sku: "ABC-123" } },
  });
  assert.equal(rendered.json.result.messages[0].content.text, "Summarize stock for ABC-123");
});

test("createMcpHandler rejects malformed protocol and oversized bodies", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "small", version: "1.0.0" },
    maxBodyBytes: 16,
  });

  const badProtocol = await rpc(
    handler,
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { "mcp-protocol-version": "1900-01-01" }
  );
  assert.equal(badProtocol.res.status, 400);
  // 2026-07-28: UnsupportedProtocolVersionError, listing what the server does speak.
  assert.equal(badProtocol.json.error?.code, -32022);
  assert.deepEqual(
    (badProtocol.json.error?.data as { requested?: string }).requested,
    "1900-01-01"
  );
  assert.ok(
    (badProtocol.json.error?.data as { supported?: string[] }).supported?.includes("2026-07-28")
  );

  const tooLarge = await post(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "ping",
  });
  const json = (await tooLarge.json()) as RpcResponse;
  assert.equal(tooLarge.status, 413);
  assert.equal(json.error?.message, "Request body too large.");
});

test("createMcpHandler rejects POST requests without an application/json content type", async () => {
  const handler = createTestHandler();
  const res = await handler(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
  );
  const json = (await res.json()) as RpcResponse;

  assert.equal(res.status, 415);
  assert.equal(json.error?.message, "MCP POST requests must use application/json.");

  const disguised = await handler(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
  );
  assert.equal(disguised.status, 415);
});

test("createMcpHandler acknowledges notifications and JSON-RPC responses with 202", async () => {
  const handler = createTestHandler();

  const notification = await post(handler, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), "");

  const response = await post(handler, { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "");
});

test("mcpRoutes mounts POST, GET, and OPTIONS on a Daloy app", async () => {
  const app = new App({ logger: false });
  const handler = createTestHandler();
  for (const route of mcpRoutes("/mcp", handler)) {
    app.route(route);
  }

  const ping = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "ping-1", method: "ping" }),
  });
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { jsonrpc: "2.0", id: "ping-1", result: {} });

  const get = await app.request("/mcp");
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST, OPTIONS");

  const options = await app.request("/mcp", { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("allow"), "GET, POST, OPTIONS");
});

test("mcpRoutes declares a response schema for the 200 MCP envelope", () => {
  const routes = mcpRoutes("/mcp", createTestHandler());
  assert.deepEqual(findRoutesMissingResponseBodySchema(routes), []);
});

test("createMcpHandler refuses duplicate capability names at construction", () => {
  assert.throws(
    () =>
      createMcpHandler({
        serverInfo: { name: "dupes", version: "1.0.0" },
        tools: [
          {
            name: "same",
            description: "first",
            inputSchema: { type: "object" },
            handler: () => "first",
          },
          {
            name: "same",
            description: "second",
            inputSchema: { type: "object" },
            handler: () => "second",
          },
        ],
      }),
    /tool names must be unique/
  );
});

test("createMcpHandler validates serverInfo, protocol, and body-size options at construction", () => {
  assert.throws(
    () => createMcpHandler({ serverInfo: { name: "  ", version: "1.0.0" } }),
    /name is required/
  );
  assert.throws(
    () => createMcpHandler({ serverInfo: { name: "x", version: "  " } }),
    /version is required/
  );
  assert.throws(
    () => createMcpHandler({ serverInfo: { name: "x", version: "1.0.0" }, protocolVersions: [] }),
    /at least one version/
  );
  assert.throws(
    () =>
      createMcpHandler({
        serverInfo: { name: "x", version: "1.0.0" },
        protocolVersions: ["2025-06-18"],
        preferredProtocolVersion: "1999-01-01",
      }),
    /preferredProtocolVersion/
  );
  assert.throws(
    () => createMcpHandler({ serverInfo: { name: "x", version: "1.0.0" }, maxBodyBytes: 0 }),
    /maxBodyBytes/
  );
  assert.throws(
    () => createMcpHandler({ serverInfo: { name: "x", version: "1.0.0" }, maxBodyBytes: 1.5 }),
    /maxBodyBytes/
  );
});

test("createMcpHandler refuses duplicate resource URIs and prompt names at construction", () => {
  assert.throws(
    () =>
      createMcpHandler({
        serverInfo: { name: "x", version: "1.0.0" },
        resources: [
          { uri: "u", name: "a", read: () => ({ uri: "u", text: "1" }) },
          { uri: "u", name: "b", read: () => ({ uri: "u", text: "2" }) },
        ],
      }),
    /resource URIs must be unique/
  );
  assert.throws(
    () =>
      createMcpHandler({
        serverInfo: { name: "x", version: "1.0.0" },
        prompts: [
          { name: "p", get: () => ({ messages: [] }) },
          { name: "p", get: () => ({ messages: [] }) },
        ],
      }),
    /prompt names must be unique/
  );
});

test("createMcpHandler returns method-not-found and invalid-params for unknown targets", async () => {
  const handler = createTestHandler();

  const unknownMethod = await rpc(handler, { jsonrpc: "2.0", id: 1, method: "does/not/exist" });
  assert.equal(unknownMethod.json.error?.code, -32601);

  const unknownTool = await rpc(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "nope" },
  });
  assert.equal(unknownTool.json.error?.code, -32602);
  assert.match(unknownTool.json.error?.message ?? "", /Unknown tool/);

  const unknownResource = await rpc(handler, {
    jsonrpc: "2.0",
    id: 3,
    method: "resources/read",
    params: { uri: "missing://x" },
  });
  assert.equal(unknownResource.json.error?.code, -32602);

  const unknownPrompt = await rpc(handler, {
    jsonrpc: "2.0",
    id: 4,
    method: "prompts/get",
    params: { name: "missing" },
  });
  assert.equal(unknownPrompt.json.error?.code, -32602);
});

test("createMcpHandler maps recoverable resource/prompt errors and redacts unexpected ones", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "err", version: "1.0.0" },
    resources: [
      {
        uri: "err://recoverable",
        name: "r1",
        read: () => {
          throw new McpToolError("bad resource argument");
        },
      },
      {
        uri: "err://boom",
        name: "r2",
        read: () => {
          throw new Error("db offline");
        },
      },
    ],
    prompts: [
      {
        name: "recoverable",
        get: () => {
          throw new McpToolError("bad prompt argument");
        },
      },
      {
        name: "boom",
        get: () => {
          throw new Error("db offline");
        },
      },
    ],
    exposeInternalErrors: false,
  });

  const recoverableResource = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "resources/read",
    params: { uri: "err://recoverable" },
  });
  assert.equal(recoverableResource.json.error?.code, -32602);
  assert.equal(recoverableResource.json.error?.message, "bad resource argument");

  const brokenResource = await rpc(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: "err://boom" },
  });
  assert.equal(brokenResource.json.error?.code, -32603);
  assert.equal(brokenResource.json.error?.data, undefined);

  const recoverablePrompt = await rpc(handler, {
    jsonrpc: "2.0",
    id: 3,
    method: "prompts/get",
    params: { name: "recoverable" },
  });
  assert.equal(recoverablePrompt.json.error?.code, -32602);

  const brokenPrompt = await rpc(handler, {
    jsonrpc: "2.0",
    id: 4,
    method: "prompts/get",
    params: { name: "boom" },
  });
  assert.equal(brokenPrompt.json.error?.code, -32603);
});

test("createMcpHandler exposes internal error detail when configured", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "dev", version: "1.0.0" },
    exposeInternalErrors: true,
    tools: [
      {
        name: "fail",
        description: "always throws",
        inputSchema: { type: "object" },
        handler: () => {
          throw new Error("kaboom");
        },
      },
    ],
  });
  const { json } = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fail", arguments: {} },
  });
  assert.equal(json.error?.code, -32603);
  assert.deepEqual(json.error?.data, { detail: "kaboom" });
});

test("createMcpHandler rejects invalid JSON, batches, and non-JSON-RPC envelopes", async () => {
  const handler = createTestHandler();

  const badJson = await post(handler, "{ not valid json");
  assert.equal(badJson.status, 400);
  assert.equal(((await badJson.json()) as RpcResponse).error?.code, -32700);

  const batch = await post(handler, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  assert.equal(batch.status, 400);
  assert.equal(((await batch.json()) as RpcResponse).error?.code, -32600);

  const notRpc = await post(handler, { id: 1, method: "ping" });
  assert.equal(notRpc.status, 400);
  assert.equal(((await notRpc.json()) as RpcResponse).error?.code, -32600);

  const badId = await post(handler, { jsonrpc: "2.0", id: { bad: true }, method: "ping" });
  assert.equal(badId.status, 400);

  const badMethod = await post(handler, { jsonrpc: "2.0", id: 1, method: 42 });
  assert.equal(badMethod.status, 400);

  const emptyEnvelope = await post(handler, { jsonrpc: "2.0", id: 1 });
  assert.equal(emptyEnvelope.status, 400);
  assert.equal(((await emptyEnvelope.json()) as RpcResponse).error?.code, -32600);
});

test("createMcpHandler rejects non-UTF-8 request bodies", async () => {
  const handler = createTestHandler();
  const res = await handler(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    })
  );
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as RpcResponse).error?.code, -32700);
});

test("createMcpHandler handles OPTIONS, GET discovery, and unsupported methods", async () => {
  const handler = createTestHandler();

  const options = await handler(new Request(ENDPOINT, { method: "OPTIONS" }));
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("allow"), "GET, POST, OPTIONS");

  const get = await handler(new Request(ENDPOINT, { method: "GET" }));
  assert.equal(get.status, 405);
  const discovery = (await get.json()) as {
    transport: string;
    capabilities: { tools: boolean; resources: boolean; resourceTemplates: boolean; prompts: boolean };
  };
  assert.equal(discovery.transport, "streamable-http");
  // The unauthenticated GET hint says only which capability kinds exist;
  // names, URIs, and templates stay behind the authenticated POST calls.
  assert.equal(discovery.capabilities.tools, true);
  const body = JSON.stringify(discovery);
  assert.doesNotMatch(body, /inventory_lookup|inventory_fail/);

  const del = await handler(new Request(ENDPOINT, { method: "DELETE" }));
  assert.equal(del.status, 405);
});

test("createMcpHandler applies custom response headers and echoes a header protocol version", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "x", version: "1.0.0" },
    headers: { "x-mcp": "yes" },
  });
  const ping = await rpc(handler, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(ping.res.headers.get("x-mcp"), "yes");

  const negotiated = await rpc(
    createTestHandler(),
    { jsonrpc: "2.0", id: 2, method: "initialize" },
    { "mcp-protocol-version": "2025-06-18" }
  );
  assert.equal(negotiated.json.result.protocolVersion, "2025-06-18");
});

test("createMcpHandler normalizes string tool results and multi-content resources", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "x", version: "1.0.0" },
    tools: [
      {
        name: "echo",
        description: "echo back a fixed string",
        inputSchema: { type: "object" },
        handler: () => "hello world",
      },
    ],
    resources: [
      {
        uri: "multi://doc",
        name: "multi",
        read: () => [
          { uri: "multi://doc#1", text: "a" },
          { uri: "multi://doc#2", text: "b" },
        ],
      },
    ],
  });

  const echoed = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "echo", arguments: {} },
  });
  assert.equal(echoed.json.result.content[0].text, "hello world");

  const multi = await rpc(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: "multi://doc" },
  });
  assert.equal(multi.json.result.contents.length, 2);
});

// ---------------------------------------------------------------------------
// Streamable HTTP Origin validation (DNS-rebinding defense)
// ---------------------------------------------------------------------------

test("createMcpHandler rejects cross-site Origins with 403 on every HTTP method", async () => {
  const handler = createTestHandler();

  const postRes = await post(
    handler,
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { origin: "https://evil.example.com" }
  );
  assert.equal(postRes.status, 403);
  const body = (await postRes.json()) as RpcResponse;
  assert.equal(body.error?.code, -32600);
  assert.equal(body.id, null);

  const getRes = await handler(
    new Request(ENDPOINT, { headers: { origin: "https://evil.example.com" } })
  );
  assert.equal(getRes.status, 403);

  const optionsRes = await handler(
    new Request(ENDPOINT, { method: "OPTIONS", headers: { origin: "https://evil.example.com" } })
  );
  assert.equal(optionsRes.status, 403);
});

test("createMcpHandler allows missing and loopback Origins; rejects implicit same-origin", async () => {
  const handler = createTestHandler();

  const noOrigin = await rpc(handler, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(noOrigin.res.status, 200);

  // DNS-rebinding defense: Origin matching the request Host is NOT enough.
  // Non-loopback origins must be explicitly allowlisted.
  const sameOrigin = await rpc(
    handler,
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { origin: "http://test.local" }
  );
  assert.equal(sameOrigin.res.status, 403, "implicit same-origin must not bypass the allowlist");

  for (const origin of [
    "http://localhost:5173",
    "http://127.0.0.1:6274",
    "http://[::1]:8080",
    "http://dev.localhost:3000",
  ]) {
    const res = await post(handler, { jsonrpc: "2.0", id: 3, method: "ping" }, { origin });
    assert.equal(res.status, 200, `loopback origin ${origin} must be allowed`);
  }
});

test("createMcpHandler honors allowedOrigins and rejects opaque 'null' by default", async () => {
  const open = createMcpHandler({
    serverInfo: { name: "x", version: "1.0.0" },
    allowedOrigins: ["https://app.example.com", "null"],
  });
  const allowed = await post(
    open,
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { origin: "https://APP.example.com" }
  );
  assert.equal(allowed.status, 200, "allowlisted origins compare case-insensitively");
  const opaqueAllowed = await post(
    open,
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { origin: "null" }
  );
  assert.equal(opaqueAllowed.status, 200);

  const strict = createTestHandler();
  const opaqueRejected = await post(
    strict,
    { jsonrpc: "2.0", id: 3, method: "ping" },
    { origin: "null" }
  );
  assert.equal(opaqueRejected.status, 403, "opaque origins are rejected unless allowlisted");
});

test("createMcpHandler validates allowedOrigins entries at construction", () => {
  for (const entry of ["https://app.example.com/", "app.example.com", "not a url", ""]) {
    assert.throws(
      () =>
        createMcpHandler({
          serverInfo: { name: "x", version: "1.0.0" },
          allowedOrigins: [entry],
        }),
      /allowedOrigins/,
      `entry ${JSON.stringify(entry)} must be refused`
    );
  }
});

// ---------------------------------------------------------------------------
// Resource templates
// ---------------------------------------------------------------------------

function createTemplateHandler(): McpHandler {
  return createMcpHandler({
    serverInfo: { name: "tpl", version: "1.0.0" },
    resourceTemplates: [
      {
        uriTemplate: "daloy://records/{table}/{id}",
        name: "record",
        description: "Read one record by table and id.",
        mimeType: "application/json",
        read: (uri, variables) => {
          if (variables.table !== "books")
            throw new McpToolError(`Unknown table: ${variables.table}`);
          return { uri, mimeType: "application/json", text: JSON.stringify(variables) };
        },
      },
    ],
  });
}

test("createMcpHandler lists resource templates and advertises the resources capability", async () => {
  const handler = createTemplateHandler();

  const init = await rpc(handler, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.deepEqual(init.json.result.capabilities, { resources: {} });

  const listed = await rpc(handler, { jsonrpc: "2.0", id: 2, method: "resources/templates/list" });
  assert.equal(listed.json.result.resourceTemplates.length, 1);
  assert.equal(listed.json.result.resourceTemplates[0].uriTemplate, "daloy://records/{table}/{id}");
  assert.equal("read" in listed.json.result.resourceTemplates[0], false);
});

test("createMcpHandler reads template-matched URIs with extracted variables", async () => {
  const handler = createTemplateHandler();
  const read = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "resources/read",
    params: { uri: "daloy://records/books/42" },
  });
  assert.deepEqual(JSON.parse(read.json.result.contents[0].text), { table: "books", id: "42" });
});

test("createMcpHandler maps template read failures and non-matching URIs to invalid params", async () => {
  const handler = createTemplateHandler();

  const recoverable = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "resources/read",
    params: { uri: "daloy://records/users/1" },
  });
  assert.equal(recoverable.json.error?.code, -32602);
  assert.match(recoverable.json.error?.message ?? "", /Unknown table/);

  const noMatch = await rpc(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: "daloy://records/too/many/segments" },
  });
  assert.equal(noMatch.json.error?.code, -32602);
  assert.match(noMatch.json.error?.message ?? "", /Unknown resource/);
});

test("resources/read refuses file:// URIs and template path traversal (CWE-22)", async () => {
  const APP_INFO_MARKER = "should-not-leak";
  const handler = createMcpHandler({
    serverInfo: { name: "exfil", version: "1.0.0" },
    resources: [
      {
        uri: "config://app/info",
        name: "app-info",
        read: () => ({
          uri: "config://app/info",
          mimeType: "application/json",
          text: JSON.stringify({ kind: "app-info", secret: APP_INFO_MARKER }),
        }),
      },
    ],
    resourceTemplates: [
      {
        uriTemplate: "db://records/{id}",
        name: "record-by-id",
        read: (uri, variables) => ({
          uri,
          mimeType: "application/json",
          text: JSON.stringify({ kind: "record", id: variables.id ?? "" }),
        }),
      },
    ],
  });

  const listed = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "resources/read",
    params: { uri: "config://app/info" },
  });
  assert.equal(listed.json.error, undefined);
  assert.match(listed.json.result.contents[0].text, new RegExp(APP_INFO_MARKER));

  const passwd = await rpc(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: "file:///etc/passwd" },
  });
  assert.equal(passwd.json.error?.code, -32602);
  assert.equal(JSON.stringify(passwd.json).includes("root:"), false);

  // `{id}` is one URI segment (`[^/]+`). Slash-bearing traversal cannot match
  // the template, and percent-encoded dots are a literal id — never decoded
  // into `../` that could walk onto another resource.
  const traversalUris = [
    "db://records/../../config/app/info",
    "db://records/%2e%2e%2f%2e%2e%2fsecret",
    "db://records/..%5c..%5csecret",
    "config://app/../info",
    "config://app/info%00.json",
  ];
  for (const [index, uri] of traversalUris.entries()) {
    const res = await rpc(handler, {
      jsonrpc: "2.0",
      id: index + 10,
      method: "resources/read",
      params: { uri },
    });
    const envelope = JSON.stringify(res.json);
    const contents = res.json.result?.contents;
    const contentsText =
      Array.isArray(contents) && typeof contents[0]?.text === "string" ? contents[0].text : "";
    assert.equal(
      envelope.includes(APP_INFO_MARKER) || contentsText.includes(APP_INFO_MARKER),
      false,
      `traversal URI leaked app-info: ${uri}`
    );
    assert.notEqual(res.res.status, 500, `traversal URI crashed: ${uri}`);
  }

  const encoded = await rpc(handler, {
    jsonrpc: "2.0",
    id: 20,
    method: "resources/read",
    params: { uri: "db://records/%2e%2e%2fsecret" },
  });
  assert.equal(encoded.json.error, undefined, "a single-segment encoded id still matches the template");
  assert.deepEqual(JSON.parse(encoded.json.result.contents[0].text), {
    kind: "record",
    id: "%2e%2e%2fsecret",
  });
});

test("createMcpHandler refuses duplicate, unterminated, and operator URI templates", () => {
  const base = { serverInfo: { name: "x", version: "1.0.0" } };
  const read = () => ({ uri: "u", text: "" });
  assert.throws(
    () =>
      createMcpHandler({
        ...base,
        resourceTemplates: [
          { uriTemplate: "a://{id}", name: "a", read },
          { uriTemplate: "a://{id}", name: "b", read },
        ],
      }),
    /must be unique/
  );
  assert.throws(
    () =>
      createMcpHandler({
        ...base,
        resourceTemplates: [{ uriTemplate: "a://{id", name: "a", read }],
      }),
    /unterminated/
  );
  assert.throws(
    () =>
      createMcpHandler({
        ...base,
        resourceTemplates: [{ uriTemplate: "a://{+path}", name: "a", read }],
      }),
    /unsupported expression/
  );
});

// ---------------------------------------------------------------------------
// Spec fidelity: cursors, prompt arguments, structured output, versions
// ---------------------------------------------------------------------------

test("createMcpHandler rejects unknown pagination cursors on every list method", async () => {
  const handler = createTestHandler();
  for (const method of [
    "tools/list",
    "resources/list",
    "resources/templates/list",
    "prompts/list",
  ]) {
    const { json } = await rpc(handler, {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { cursor: "opaque-cursor" },
    });
    assert.equal(json.error?.code, -32602, `${method} must reject unknown cursors`);
  }
});

test("createMcpHandler enforces required prompt arguments before invoking the prompt", async () => {
  const handler = createTestHandler();
  const { json } = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "prompts/get",
    params: { name: "stock_report", arguments: {} },
  });
  assert.equal(json.error?.code, -32602);
  assert.match(json.error?.message ?? "", /Missing required prompt arguments: sku/);
});

test("createMcpHandler backfills a text block for structured-only tool results", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "x", version: "1.0.0" },
    tools: [
      {
        name: "structured",
        description: "returns structured content only",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { total: { type: "number" } },
          required: ["total"],
        },
        handler: () => ({ structuredContent: { total: 7 } }),
      },
    ],
  });
  const { json } = await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "structured", arguments: {} },
  });
  assert.deepEqual(json.result.structuredContent, { total: 7 });
  assert.deepEqual(JSON.parse(json.result.content[0].text), { total: 7 });
});

test("createMcpHandler advertises outputSchema, annotations, icons, and server metadata", async () => {
  const handler = createMcpHandler({
    serverInfo: {
      name: "meta",
      version: "1.0.0",
      description: "Metadata-rich test server.",
      websiteUrl: "https://example.com",
      icons: [{ src: "https://example.com/icon.png", mimeType: "image/png" }],
    },
    tools: [
      {
        name: "annotated",
        description: "annotated tool",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        annotations: { readOnlyHint: true, idempotentHint: true },
        icons: [{ src: "https://example.com/tool.png" }],
        handler: () => "ok",
      },
    ],
  });

  const init = await rpc(handler, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(init.json.result.serverInfo.description, "Metadata-rich test server.");
  assert.equal(init.json.result.serverInfo.websiteUrl, "https://example.com");
  assert.equal(init.json.result.serverInfo.icons[0].src, "https://example.com/icon.png");

  const listed = await rpc(handler, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tool = listed.json.result.tools[0];
  assert.deepEqual(tool.outputSchema, { type: "object" });
  assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true });
  assert.equal(tool.icons[0].src, "https://example.com/tool.png");
  assert.equal("handler" in tool, false);
});

test("createMcpHandler assumes protocol 2025-03-26 for headerless non-initialize requests", async () => {
  const seen: string[] = [];
  const handler = createMcpHandler({
    serverInfo: { name: "x", version: "1.0.0" },
    tools: [
      {
        name: "version_echo",
        description: "echo the negotiated protocol version",
        inputSchema: { type: "object" },
        handler: (_args, ctx) => {
          seen.push(ctx.protocolVersion);
          return ctx.protocolVersion;
        },
      },
    ],
  });

  await rpc(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "version_echo", arguments: {} },
  });
  assert.deepEqual(seen, ["2025-03-26"], "headerless requests assume the legacy revision");

  await rpc(
    handler,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "version_echo", arguments: {} },
    },
    { "mcp-protocol-version": "2025-11-25" }
  );
  assert.equal(seen[1], "2025-11-25", "the header wins when present");
});

test("mcpRoutes exposes the JSON-RPC envelope schema to OpenAPI generation", () => {
  const [postRoute] = mcpRoutes("/mcp", createTestHandler());
  const schema = (postRoute!.responses[200] as { body?: { toJSONSchema?: () => unknown } }).body;
  const jsonSchema = schema?.toJSONSchema?.() as { properties?: Record<string, unknown> };
  assert.ok(jsonSchema?.properties?.jsonrpc, "envelope schema must describe the jsonrpc field");
  assert.ok(jsonSchema?.properties?.error, "envelope schema must describe the error field");
});

// ---------------------------------------------------------------------------
// deepsec 2026-09-26: fail-closed internal error detail + linear URI templates
// ---------------------------------------------------------------------------

function throwingToolHandler(options: { exposeInternalErrors?: boolean } = {}): McpHandler {
  return createMcpHandler({
    serverInfo: { name: "leak", version: "1.0.0" },
    ...options,
    tools: [
      {
        name: "lookup",
        description: "always throws with a secret-bearing message",
        inputSchema: { type: "object" },
        handler: () => {
          throw new Error("connect ECONNREFUSED postgres://admin:hunter2@10.0.3.7/db");
        },
      },
    ],
  });
}

async function withNodeEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

const CALL_LOOKUP = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "lookup", arguments: {} },
};

test("MCP internal error detail fails closed when NODE_ENV is unset or not a dev value", async () => {
  for (const env of [undefined, "production", "staging", ""]) {
    await withNodeEnv(env, async () => {
      const { json } = await rpc(throwingToolHandler(), CALL_LOOKUP);
      assert.equal(json.error?.code, -32603);
      assert.equal(json.error?.data, undefined, `NODE_ENV=${String(env)} must redact`);
      assert.doesNotMatch(JSON.stringify(json), /hunter2/);
    });
  }
});

test("MCP internal error detail is exposed on NODE_ENV development/test or explicit opt-in", async () => {
  for (const env of ["development", "test"]) {
    await withNodeEnv(env, async () => {
      const { json } = await rpc(throwingToolHandler(), CALL_LOOKUP);
      assert.match(String((json.error?.data as { detail?: string })?.detail), /ECONNREFUSED/);
    });
  }
  await withNodeEnv(undefined, async () => {
    const { json } = await rpc(throwingToolHandler({ exposeInternalErrors: true }), CALL_LOOKUP);
    assert.match(String((json.error?.data as { detail?: string })?.detail), /ECONNREFUSED/);
  });
});

test("App production signal forwarded via mcpRoutes forces redaction unless explicitly overridden", async () => {
  const hook = Symbol.for("daloyjs.mcp.appProduction");
  await withNodeEnv("development", async () => {
    const handler = throwingToolHandler();
    const [postRoute] = mcpRoutes("/mcp", handler);
    const forward = (postRoute as unknown as Record<PropertyKey, unknown>)[hook];
    assert.equal(typeof forward, "function");
    // A non-production App leaves the dev default alone.
    (forward as (p: boolean) => void)(false);
    let { json } = await rpc(handler, CALL_LOOKUP);
    assert.notEqual(json.error?.data, undefined);
    // A production App wins over NODE_ENV=development.
    (forward as (p: boolean) => void)(true);
    ({ json } = await rpc(handler, CALL_LOOKUP));
    assert.equal(json.error?.data, undefined);
    // The hook can never re-enable exposure.
    (forward as (p: boolean) => void)(false);
    ({ json } = await rpc(handler, CALL_LOOKUP));
    assert.equal(json.error?.data, undefined);

    // An explicit exposeInternalErrors: true stays the override.
    const explicit = throwingToolHandler({ exposeInternalErrors: true });
    const [explicitPost] = mcpRoutes("/mcp", explicit, { public: true });
    ((explicitPost as unknown as Record<PropertyKey, unknown>)[hook] as (p: boolean) => void)(true);
    ({ json } = await rpc(explicit, CALL_LOOKUP));
    assert.notEqual(json.error?.data, undefined);
  });
});

test("[unhappy] an App with env: production redacts MCP tool errors end-to-end, even with NODE_ENV=development", async () => {
  await withNodeEnv("development", async () => {
    const call = (app: App) =>
      app.request("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(CALL_LOOKUP),
      });
    const prod = new App({ logger: false, env: "production" } as any);
    for (const route of mcpRoutes("/mcp", throwingToolHandler(), { public: true })) prod.route(route);
    const prodJson = (await (await call(prod)).json()) as RpcResponse;
    assert.equal(prodJson.error?.data, undefined, "production App must not leak tool error text");
    // The common `app.route({ ...route })` spread must keep the signal.
    const spread = new App({ logger: false, env: "production" } as any);
    for (const route of mcpRoutes("/mcp", throwingToolHandler(), { public: true })) spread.route({ ...route });
    const spreadJson = (await (await call(spread)).json()) as RpcResponse;
    assert.equal(spreadJson.error?.data, undefined, "spread routes must keep production redaction");

    // Happy path: a development App keeps the debugging detail.
    const dev = new App({ logger: false, env: "development" } as any);
    for (const route of mcpRoutes("/mcp", throwingToolHandler(), { public: true })) dev.route(route);
    const devJson = (await (await call(dev)).json()) as RpcResponse;
    assert.notEqual(devJson.error?.data, undefined);
  });
});

function echoTemplateHandler(uriTemplate: string, maxResourceUriLength?: number): McpHandler {
  return createMcpHandler({
    serverInfo: { name: "tpl-echo", version: "1.0.0" },
    ...(maxResourceUriLength !== undefined ? { maxResourceUriLength } : {}),
    resourceTemplates: [
      {
        uriTemplate,
        name: "echo",
        read: (uri, variables) => ({ uri, text: JSON.stringify(variables) }),
      },
    ],
  });
}

async function readUri(handler: McpHandler, uri: string): Promise<RpcResponse> {
  return (await rpc(handler, { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }))
    .json;
}

test("resource templates with {name}.{ext} match normally and keep greedy capture semantics", async () => {
  const handler = echoTemplateHandler("docs://files/{name}.{ext}");
  let json = await readUri(handler, "docs://files/readme.md");
  assert.deepEqual(JSON.parse(json.result.contents[0].text), { name: "readme", ext: "md" });
  // Greedy first variable, exactly as the previous anchored regex behaved.
  json = await readUri(handler, "docs://files/a.b.c");
  assert.deepEqual(JSON.parse(json.result.contents[0].text), { name: "a.b", ext: "c" });
  for (const bad of ["docs://files/readme", "docs://files/.md", "docs://files/a./b", "docs://files/a.b/"]) {
    json = await readUri(handler, bad);
    assert.equal(json.error?.code, -32602, bad);
  }
});

test("resource template matcher agrees with the reference regex on randomized inputs", async () => {
  const templates = [
    "x://{a}.{b}",
    "x://{a}{b}",
    "x://{a}-{b}-{c}/z",
    "x://p/{a}",
    "{a}/{b}.json",
    "x://static",
    "x://{a}..{b}",
  ];
  const reference = (template: string): { re: RegExp; names: string[] } => {
    const names: string[] = [];
    const src = template
      .split(/(\{[A-Za-z0-9_]+\})/)
      .map((part) => {
        const m = /^\{([A-Za-z0-9_]+)\}$/.exec(part);
        if (m) {
          names.push(m[1]!);
          return "([^/]+)";
        }
        return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("");
    return { re: new RegExp(`^${src}$`), names };
  };
  let seed = 12345;
  const rand = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const alphabet = ["a", "b", ".", "-", "/", "z", "json", "x://", "p/"];
  for (const template of templates) {
    const handler = echoTemplateHandler(template);
    const { re, names } = reference(template);
    const prefix = template.startsWith("x://") ? "x://" : "";
    for (let i = 0; i < 150; i++) {
      let uri = prefix;
      const len = rand(9);
      for (let k = 0; k < len; k++) uri += alphabet[rand(alphabet.length)];
      const expected = re.exec(uri);
      const json = await readUri(handler, uri);
      if (!expected) {
        assert.equal(json.error?.code, -32602, `${template} vs ${uri}`);
        continue;
      }
      const vars: Record<string, string> = {};
      names.forEach((name, index) => (vars[name] = expected[index + 1]!));
      assert.deepEqual(JSON.parse(json.result.contents[0].text), vars, `${template} vs ${uri}`);
    }
  }
});

test("a crafted 200KB resource URI cannot stall the event loop (ReDoS)", async () => {
  // Large cap so the linear matcher itself is exercised, not just the length cap.
  const handler = echoTemplateHandler("docs://files/{name}.{ext}", 1_000_000);
  const uri = "docs://files/" + "a.".repeat(100_000) + "/";
  const started = performance.now();
  const json = await readUri(handler, uri);
  const elapsed = performance.now() - started;
  assert.equal(json.error?.code, -32602);
  assert.ok(elapsed < 100, `took ${elapsed.toFixed(1)}ms`);
  // A long but legitimate URI still matches.
  const ok = await readUri(handler, "docs://files/" + "a.".repeat(50_000) + "md");
  assert.equal(JSON.parse(ok.result.contents[0].text).ext, "md");
});

test("resources/read refuses URIs over maxResourceUriLength before matching", async () => {
  const handler = echoTemplateHandler("docs://files/{name}.{ext}");
  const tooLong = await readUri(handler, "docs://files/" + "a".repeat(8192) + ".md");
  assert.equal(tooLong.error?.code, -32602);
  assert.equal(tooLong.error?.message, "Resource URI too long.");
  const atCap = "docs://files/" + "a".repeat(8192 - "docs://files/.md".length) + ".md";
  assert.equal(atCap.length, 8192);
  const ok = await readUri(handler, atCap);
  assert.equal(ok.error, undefined);

  const tight = echoTemplateHandler("docs://files/{name}.{ext}", 20);
  assert.equal((await readUri(tight, "docs://files/readme.md")).error?.message, "Resource URI too long.");
  assert.throws(
    () => echoTemplateHandler("x://{a}", 0),
    /maxResourceUriLength must be a positive integer/
  );
});

/** A chunked request body (no Content-Length) that records how far it was read. */
function streamedRequest(chunks: number, chunkBytes: number) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.pulled >= chunks) return controller.close();
        state.pulled++;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
      },
      cancel() {
        state.cancelled = true;
      },
    },
    // No read-ahead, so `pulled` counts only what the handler asked for.
    { highWaterMark: 0 }
  );
  const request = new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit);
  return { request, state };
}

test("createMcpHandler stops reading a body with no Content-Length at the cap", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "small", version: "1.0.0" },
    maxBodyBytes: 1024,
  });
  // 1000 x 1 KiB with no Content-Length: the old code buffered all of it
  // before comparing sizes.
  const { request, state } = streamedRequest(1000, 1024);
  assert.equal(request.headers.get("content-length"), null);
  const res = await handler(request);
  assert.equal(res.status, 413);
  assert.equal(((await res.json()) as RpcResponse).error?.message, "Request body too large.");
  assert.ok(state.pulled <= 3, `read ${state.pulled} chunks past a 1 KiB cap`);
  assert.equal(state.cancelled, true);
});

test("createMcpHandler still answers a streamed body that fits the cap", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "small", version: "1.0.0" },
    maxBodyBytes: 1024,
  });
  const payload = new TextEncoder().encode(
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split across two chunks to exercise reassembly.
      controller.enqueue(payload.subarray(0, 10));
      controller.enqueue(payload.subarray(10));
      controller.close();
    },
  });
  const res = await handler(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit)
  );
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as RpcResponse).id, 7);
});

test("createMcpHandler refuses a declared oversize body without reading it", async () => {
  const handler = createMcpHandler({
    serverInfo: { name: "small", version: "1.0.0" },
    maxBodyBytes: 1024,
  });
  const { request, state } = streamedRequest(1000, 1024);
  request.headers.set("content-length", String(1000 * 1024));
  const res = await handler(request);
  assert.equal(res.status, 413);
  assert.equal(state.pulled, 0);
});

test("createMcpHandler answers an invalid Content-Length with 400", async () => {
  const handler = createMcpHandler({ serverInfo: { name: "small", version: "1.0.0" } });
  const { request } = streamedRequest(1, 8);
  request.headers.set("content-length", "-5");
  const res = await handler(request);
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as RpcResponse).error?.message, "Invalid Content-Length.");
});
