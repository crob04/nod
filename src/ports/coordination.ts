export interface CoordinationBridge {
  read(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown>;
}

export interface AssignmentBridge extends CoordinationBridge {
  deliver(body: object, key: string, signal: AbortSignal): Promise<unknown>;
}
