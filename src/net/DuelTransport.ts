import { joinRoom, type Room, type Unsubscribe } from 'trystero';
import type {
  DuelEventMessage,
  DuelPingPayload,
  DuelStatePayload,
} from './DuelProtocol';

export interface DuelTransportCallbacks {
  onPeerConnected: (remotePeerId: string) => void;
  onPeerDisconnected: (remotePeerId: string) => void;
  onState: (payload: DuelStatePayload, fromPeerId: string) => void;
  onEvent: (msg: DuelEventMessage, fromPeerId: string) => void;
  onPing: (payload: DuelPingPayload, fromPeerId: string) => void;
  onRoomFull: () => void;
  onError: (message: string) => void;
}

export interface DuelTransport {
  readonly localPeerId: string;
  sendState(payload: DuelStatePayload): void;
  sendEvent(msg: DuelEventMessage): void;
  sendPing(payload: DuelPingPayload): void;
  dispose(): void;
}

const TRYSTERO_APP_ID = 'iron-veil-tactical-fps-v1';

const DEFAULT_RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

function makeLocalId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${rand}-${Date.now().toString(36)}`;
}

class TrysteroDuelTransport implements DuelTransport {
  localPeerId = makeLocalId('p2p');

  private readonly room: Room;
  private readonly stateAction;
  private readonly eventAction;
  private readonly pingAction;
  private readonly unsubs: Unsubscribe[] = [];
  private opponentPeerId: string | null = null;
  private disposed = false;

  constructor(
    roomCode: string,
    private readonly callbacks: DuelTransportCallbacks,
  ) {
    this.room = joinRoom(
      {
        appId: TRYSTERO_APP_ID,
        maxUsers: 2,
        rtcConfig: DEFAULT_RTC_CONFIG,
        relayConfig: {
          warnOnRelayFailure: false,
        },
      },
      `iron-veil-duel:${roomCode}`,
    );

    void this.room
      .getSelf()
      .then((self) => {
        if (!this.disposed && self.peerId) {
          this.localPeerId = self.peerId;
        }
      })
      .catch(() => undefined);

    this.stateAction = this.room.makeAction<DuelStatePayload>('duel-state');
    this.eventAction = this.room.makeAction<DuelEventMessage>('duel-event');
    this.pingAction = this.room.makeAction<DuelPingPayload>('duel-ping');

    this.unsubs.push(
      this.room.onPeerJoin(
        ({ peerId }) => {
          if (this.disposed) return;
          if (this.opponentPeerId === null) {
            this.opponentPeerId = peerId;
            this.callbacks.onPeerConnected(peerId);
          } else if (peerId !== this.opponentPeerId) {
            void this.eventAction.send({ type: 'roomFull' }, { target: peerId }).catch(() => undefined);
          }
        },
        { replay: true },
      ),
    );

    this.unsubs.push(
      this.room.onPeerLeave(({ peerId }) => {
        if (this.disposed) return;
        if (this.opponentPeerId === peerId) {
          this.opponentPeerId = null;
          this.callbacks.onPeerDisconnected(peerId);
        }
      }),
    );

    this.unsubs.push(
      this.room.onError((err) => {
        if (this.disposed) return;
        if (err.code === 'room-full') {
          this.callbacks.onRoomFull();
        } else if (err.code === 'peer-connect-failed') {
          this.callbacks.onError('P2P BLOCKED BY NAT/FIREWALL — DEPLOY WS RELAY');
        } else if (err.code === 'relay-failed') {
          this.callbacks.onError(err.message);
        }
      }),
    );

    this.unsubs.push(
      this.stateAction.onMessage((data, ctx) => {
        if (this.disposed) return;
        if (this.opponentPeerId && ctx.peerId !== this.opponentPeerId) {
          void this.eventAction.send({ type: 'roomFull' }, { target: ctx.peerId }).catch(() => undefined);
          return;
        }
        if (!this.opponentPeerId) {
          this.opponentPeerId = ctx.peerId;
          this.callbacks.onPeerConnected(ctx.peerId);
        }
        this.callbacks.onState(data, ctx.peerId);
      }),
    );

    this.unsubs.push(
      this.eventAction.onMessage((data, ctx) => {
        if (this.disposed) return;
        if (data.type === 'roomFull') {
          this.callbacks.onRoomFull();
          return;
        }
        if (this.opponentPeerId && ctx.peerId !== this.opponentPeerId) {
          void this.eventAction.send({ type: 'roomFull' }, { target: ctx.peerId }).catch(() => undefined);
          return;
        }
        if (!this.opponentPeerId) {
          this.opponentPeerId = ctx.peerId;
          this.callbacks.onPeerConnected(ctx.peerId);
        }
        this.callbacks.onEvent(data, ctx.peerId);
      }),
    );

    this.unsubs.push(
      this.pingAction.onMessage((data, ctx) => {
        if (this.disposed) return;
        if (this.opponentPeerId && ctx.peerId !== this.opponentPeerId) return;
        this.callbacks.onPing(data, ctx.peerId);
      }),
    );
  }

  sendState(payload: DuelStatePayload): void {
    if (this.disposed || !this.opponentPeerId) return;
    void this.stateAction.send(payload, { target: this.opponentPeerId }).catch(() => undefined);
  }

  sendEvent(msg: DuelEventMessage): void {
    if (this.disposed || !this.opponentPeerId) return;
    void this.eventAction.send(msg, { target: this.opponentPeerId }).catch(() => undefined);
  }

  sendPing(payload: DuelPingPayload): void {
    if (this.disposed || !this.opponentPeerId) return;
    void this.pingAction.send(payload, { target: this.opponentPeerId }).catch(() => undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.unsubs.length = 0;
    this.opponentPeerId = null;
    void this.room.leave().catch(() => undefined);
  }
}

type LocalEnvelope =
  | { kind: 'bc-join'; from: string }
  | { kind: 'bc-join-ack'; from: string; to: string }
  | { kind: 'bc-room-full'; from: string; to: string }
  | { kind: 'bc-leave'; from: string }
  | { kind: 'state'; from: string; to: string; payload: DuelStatePayload }
  | { kind: 'event'; from: string; to: string; payload: DuelEventMessage }
  | { kind: 'ping'; from: string; to: string; payload: DuelPingPayload };

class BroadcastChannelDuelTransport implements DuelTransport {
  readonly localPeerId = makeLocalId('bc');
  private readonly channel: BroadcastChannel;
  private opponentPeerId: string | null = null;
  private disposed = false;
  private readonly beforeUnloadHandler: () => void;

  constructor(
    roomCode: string,
    private readonly callbacks: DuelTransportCallbacks,
  ) {
    this.channel = new BroadcastChannel(`iron-veil-local-duel:${roomCode}`);
    this.channel.addEventListener('message', this.onMessage);

    this.beforeUnloadHandler = () => {
      if (!this.disposed) {
        this.post({ kind: 'bc-leave', from: this.localPeerId });
      }
    };
    window.addEventListener('beforeunload', this.beforeUnloadHandler);

    // Announce presence slightly asynchronously so caller has constructed DuelManager listeners
    queueMicrotask(() => {
      if (!this.disposed) {
        this.post({ kind: 'bc-join', from: this.localPeerId });
      }
    });
  }

  sendState(payload: DuelStatePayload): void {
    if (this.disposed || !this.opponentPeerId) return;
    this.post({ kind: 'state', from: this.localPeerId, to: this.opponentPeerId, payload });
  }

  sendEvent(msg: DuelEventMessage): void {
    if (this.disposed || !this.opponentPeerId) return;
    this.post({ kind: 'event', from: this.localPeerId, to: this.opponentPeerId, payload: msg });
  }

  sendPing(payload: DuelPingPayload): void {
    if (this.disposed || !this.opponentPeerId) return;
    this.post({ kind: 'ping', from: this.localPeerId, to: this.opponentPeerId, payload });
  }

  dispose(): void {
    if (this.disposed) return;
    this.post({ kind: 'bc-leave', from: this.localPeerId });
    this.disposed = true;
    this.opponentPeerId = null;
    window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    this.channel.removeEventListener('message', this.onMessage);
    this.channel.close();
  }

  private post(env: LocalEnvelope): void {
    try {
      this.channel.postMessage(env);
    } catch {
      // Ignore closed channel
    }
  }

  private readonly onMessage = (ev: MessageEvent<LocalEnvelope>) => {
    if (this.disposed) return;
    const msg = ev.data;
    if (!msg || msg.from === this.localPeerId) return;

    if (msg.kind === 'bc-join') {
      if (this.opponentPeerId === null || this.opponentPeerId === msg.from) {
        const isNew = this.opponentPeerId === null;
        this.opponentPeerId = msg.from;
        this.post({ kind: 'bc-join-ack', from: this.localPeerId, to: msg.from });
        if (isNew) {
          this.callbacks.onPeerConnected(msg.from);
        }
      } else {
        this.post({ kind: 'bc-room-full', from: this.localPeerId, to: msg.from });
      }
      return;
    }

    if (msg.kind === 'bc-room-full') {
      if (msg.to === this.localPeerId) {
        this.callbacks.onRoomFull();
      }
      return;
    }

    if (msg.kind === 'bc-join-ack') {
      if (msg.to !== this.localPeerId) return;
      if (this.opponentPeerId === null) {
        this.opponentPeerId = msg.from;
        this.callbacks.onPeerConnected(msg.from);
      }
      return;
    }

    if (msg.kind === 'bc-leave') {
      if (this.opponentPeerId === msg.from) {
        this.opponentPeerId = null;
        this.callbacks.onPeerDisconnected(msg.from);
      }
      return;
    }

    if (msg.to !== this.localPeerId) return;
    if (this.opponentPeerId && msg.from !== this.opponentPeerId) return;

    if (msg.kind === 'state') {
      this.callbacks.onState(msg.payload, msg.from);
    } else if (msg.kind === 'event') {
      this.callbacks.onEvent(msg.payload, msg.from);
    } else if (msg.kind === 'ping') {
      this.callbacks.onPing(msg.payload, msg.from);
    }
  };
}

type WsServerMessage =
  | { kind: 'welcome'; peerId: string; opponentPeerId: string | null }
  | { kind: 'peer-joined'; peerId: string }
  | { kind: 'peer-left'; peerId: string }
  | { kind: 'room-full' }
  | { kind: 'state'; from: string; payload: DuelStatePayload }
  | { kind: 'event'; from: string; payload: DuelEventMessage }
  | { kind: 'ping'; from: string; payload: DuelPingPayload };

type WsClientMessage =
  | { kind: 'state'; payload: DuelStatePayload }
  | { kind: 'event'; payload: DuelEventMessage }
  | { kind: 'ping'; payload: DuelPingPayload };

function normalizeWsBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) return `wss://${trimmed.slice('https://'.length)}`;
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice('http://'.length)}`;
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) return trimmed;
  return `wss://${trimmed}`;
}

class WebSocketDuelTransport implements DuelTransport {
  localPeerId = makeLocalId('ws');

  private readonly ws: WebSocket;
  private keepaliveTimer: number | null = null;
  private opponentPeerId: string | null = null;
  private disposed = false;
  private roomFullRejected = false;

  constructor(
    roomCode: string,
    baseUrl: string,
    private readonly callbacks: DuelTransportCallbacks,
  ) {
    const endpoint = `${normalizeWsBaseUrl(baseUrl)}/room/${encodeURIComponent(roomCode)}`;
    this.ws = new WebSocket(endpoint);

    this.ws.onopen = () => {
      if (this.disposed || this.roomFullRejected) return;
      this.keepaliveTimer = window.setInterval(() => {
        if (!this.disposed && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send('ping');
        }
      }, 20_000);
    };

    this.ws.onmessage = (ev: MessageEvent) => {
      if (this.disposed || this.roomFullRejected) return;
      if (typeof ev.data !== 'string' || ev.data === 'pong') return;

      let msg: WsServerMessage;
      try {
        msg = JSON.parse(ev.data) as WsServerMessage;
      } catch {
        return;
      }

      if (msg.kind === 'welcome') {
        this.localPeerId = msg.peerId;
        if (msg.opponentPeerId && this.opponentPeerId === null) {
          this.opponentPeerId = msg.opponentPeerId;
          this.callbacks.onPeerConnected(msg.opponentPeerId);
        }
        return;
      }

      if (msg.kind === 'peer-joined') {
        if (this.opponentPeerId === null) {
          this.opponentPeerId = msg.peerId;
          this.callbacks.onPeerConnected(msg.peerId);
        }
        return;
      }

      if (msg.kind === 'peer-left') {
        if (this.opponentPeerId === msg.peerId) {
          this.opponentPeerId = null;
          this.callbacks.onPeerDisconnected(msg.peerId);
        }
        return;
      }

      if (msg.kind === 'room-full') {
        this.roomFullRejected = true;
        this.clearKeepalive();
        this.callbacks.onRoomFull();
        return;
      }

      if (this.opponentPeerId === null) {
        this.opponentPeerId = msg.from;
        this.callbacks.onPeerConnected(msg.from);
      } else if (msg.from !== this.opponentPeerId) {
        return;
      }

      if (msg.kind === 'state') {
        this.callbacks.onState(msg.payload, msg.from);
      } else if (msg.kind === 'event') {
        this.callbacks.onEvent(msg.payload, msg.from);
      } else if (msg.kind === 'ping') {
        this.callbacks.onPing(msg.payload, msg.from);
      }
    };

    this.ws.onclose = (ev: CloseEvent) => {
      this.clearKeepalive();
      if (this.disposed || this.roomFullRejected) return;
      if (ev.code === 4001) {
        this.roomFullRejected = true;
        this.callbacks.onRoomFull();
        return;
      }
      if (this.opponentPeerId) {
        const prev = this.opponentPeerId;
        this.opponentPeerId = null;
        this.callbacks.onPeerDisconnected(prev);
      } else {
        this.callbacks.onError('RELAY CONNECTION CLOSED');
      }
    };

    this.ws.onerror = () => {
      if (!this.disposed && !this.roomFullRejected && !this.opponentPeerId) {
        this.callbacks.onError('RELAY SERVER UNREACHABLE');
      }
    };
  }

  sendState(payload: DuelStatePayload): void {
    this.send({ kind: 'state', payload });
  }

  sendEvent(msg: DuelEventMessage): void {
    this.send({ kind: 'event', payload: msg });
  }

  sendPing(payload: DuelPingPayload): void {
    this.send({ kind: 'ping', payload });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearKeepalive();
    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        this.ws.close(1000, 'dispose');
      } catch {
        // ignore close errors
      }
    }
  }

  private send(envelope: WsClientMessage): void {
    if (
      this.disposed ||
      this.roomFullRejected ||
      !this.opponentPeerId ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    this.ws.send(JSON.stringify(envelope));
  }

  private clearKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}

export function createDuelTransport(
  roomCode: string,
  callbacks: DuelTransportCallbacks,
): DuelTransport {
  const params = new URLSearchParams(window.location.search);
  if (params.get('transport') === 'local') {
    return new BroadcastChannelDuelTransport(roomCode, callbacks);
  }
  const wsUrl = params.get('ws')?.trim() || (import.meta.env.VITE_DUEL_WS_URL ?? '').trim();
  if (wsUrl && params.get('transport') !== 'p2p') {
    return new WebSocketDuelTransport(roomCode, wsUrl, callbacks);
  }
  return new TrysteroDuelTransport(roomCode, callbacks);
}
