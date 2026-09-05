/**
 * JSON-RPC 2.0 envelope. Transport only — knows nothing about MCP or MeshKore.
 *
 * Note the deliberate oddity in `rpcError`: it replies HTTP **200** with a
 * JSON-RPC error object inside. That is the JSON-RPC contract — the HTTP layer
 * succeeded in delivering a response, and the error lives in the payload.
 * Clients that treat a non-200 as a transport failure would otherwise drop a
 * perfectly good protocol-level error on the floor.
 */

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;

export function rpcOk(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, result });
}

export function rpcError(id: unknown, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status: 200 },
  );
}

export type ParsedEnvelope =
  | { ok: true; request: JsonRpcRequest }
  | { ok: false; response: Response };

export async function parseEnvelope(request: Request): Promise<ParsedEnvelope> {
  let body: JsonRpcRequest;
  try {
    body = (await request.json()) as JsonRpcRequest;
  } catch {
    return { ok: false, response: rpcError(null, PARSE_ERROR, "Parse error") };
  }
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return {
      ok: false,
      response: rpcError(body?.id ?? null, INVALID_REQUEST, "Invalid Request"),
    };
  }
  return { ok: true, request: body };
}
