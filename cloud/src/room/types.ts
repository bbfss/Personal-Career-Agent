import type { RoomIdentity } from "./protocol.ts";

export interface Attachment {
  identity: RoomIdentity;
  tokens: number;
  updated: number;
}

export interface RoomSocket {
  send(frame: string | Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface HibernatingSocket extends RoomSocket {
  serializeAttachment(data: Attachment | null): void;
  deserializeAttachment(): Attachment | null;
}

export interface RoomState {
  waitUntil?(promise: Promise<unknown>): void;
  getWebSockets(tag?: string): HibernatingSocket[];
  acceptWebSocket(socket: HibernatingSocket, tags: string[]): void;
  setWebSocketAutoResponse(pair: { request: string; response: string }): void;
}

export interface RoomNamespace {
  idFromName(name: string): unknown;
  get(id: any): { fetch(req: Request): Promise<Response> };
}

export type CountRelay = (account: string, day: string, bytes: number) => void | Promise<void>;
