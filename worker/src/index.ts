import { DurableObject } from 'cloudflare:workers';

export interface Env {
  DUEL_ROOM: DurableObjectNamespace<DuelRoom>;
}

interface SocketAttachment {
  peerId: string;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
};

function normalizeRoomCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 10);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/' || url.pathname === '/health') {
      return Response.json(
        { ok: true, service: 'iron-veil-duel-relay' },
        { status: 200, headers: CORS_HEADERS },
      );
    }

    const match = url.pathname.match(/^\/room\/([^/]+)\/?$/);
    if (match) {
      const code = normalizeRoomCode(decodeURIComponent(match[1]));
      if (code.length < 4) {
        return new Response('Invalid room code', { status: 400, headers: CORS_HEADERS });
      }
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426, headers: CORS_HEADERS });
      }
      const id = env.DUEL_ROOM.idFromName(code);
      return env.DUEL_ROOM.get(id).fetch(request);
    }

    return new Response('Not found', { status: 404, headers: CORS_HEADERS });
  },
};

export class DuelRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(_request: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const existing = this.ctx.getWebSockets();

    if (existing.length >= 2) {
      server.accept();
      try {
        server.send(JSON.stringify({ kind: 'room-full' }));
      } catch {
        // ignore send errors on rejected socket
      }
      try {
        server.close(4001, 'room_full');
      } catch {
        // ignore close errors
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    const peerId = `ws-${crypto.randomUUID().slice(0, 8)}`;
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ peerId } satisfies SocketAttachment);

    let opponentPeerId: string | null = null;
    if (existing.length === 1) {
      const other = existing[0];
      try {
        other.send(JSON.stringify({ kind: 'peer-joined', peerId }));
        const otherAttachment = other.deserializeAttachment() as SocketAttachment | null;
        opponentPeerId = otherAttachment?.peerId ?? null;
      } catch {
        try {
          other.close(1011, 'stale_peer');
        } catch {
          // ignore
        }
        opponentPeerId = null;
      }
    }

    try {
      server.send(JSON.stringify({ kind: 'welcome', peerId, opponentPeerId }));
    } catch {
      // ignore if immediately closed
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message === 'ping' || message.length > 16384) {
      return;
    }

    let parsed: { kind?: unknown; payload?: unknown };
    try {
      parsed = JSON.parse(message) as { kind?: unknown; payload?: unknown };
    } catch {
      return;
    }

    if (
      (parsed.kind !== 'state' && parsed.kind !== 'event' && parsed.kind !== 'ping') ||
      parsed.payload === undefined
    ) {
      return;
    }

    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    const from = attachment?.peerId ?? 'ws-peer';
    const relayMsg = JSON.stringify({
      kind: parsed.kind,
      from,
      payload: parsed.payload,
    });

    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws) {
        try {
          other.send(relayMsg);
        } catch {
          // ignore broken sockets
        }
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.notifyLeave(ws);
    try {
      ws.close(code || 1000, reason || '');
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.notifyLeave(ws);
    try {
      ws.close(1011, 'ws_error');
    } catch {
      // already closed
    }
  }

  private notifyLeave(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    const peerId = attachment?.peerId;
    if (!peerId) return;
    const leaveMsg = JSON.stringify({ kind: 'peer-left', peerId });
    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws) {
        try {
          other.send(leaveMsg);
        } catch {
          // ignore
        }
      }
    }
  }
}
