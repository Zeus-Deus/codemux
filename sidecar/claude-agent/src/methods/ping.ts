// JSON-RPC liveness probe. Echoes the request with the current server time.

export type PingParams = Record<string, unknown>;

export interface PingResult {
  pong: true;
  echo: PingParams;
  server_time: string;
}

export async function ping(params: PingParams): Promise<PingResult> {
  return {
    pong: true,
    echo: params,
    server_time: new Date().toISOString(),
  };
}
