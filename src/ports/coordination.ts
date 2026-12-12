export interface CoordinationBridge {
  read(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown>;
}
