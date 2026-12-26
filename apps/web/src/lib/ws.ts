import { WS_EVENTS_URL } from "@/lib/api";
import type { ServerEventEnvelope } from "@/types/contracts";

export type WsConnectionStatus =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "auth_failed";

export interface YoinkWsOptions {
  getToken: () => string | null;
  onStatusChange: (status: WsConnectionStatus) => void;
  onEvent: (event: ServerEventEnvelope) => void;
}

const PING_INTERVAL_MS = 25_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export class YoinkWsClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private attempt = 0;
  private disposed = false;
  private authenticated = false;
  private options: YoinkWsOptions;

  constructor(options: YoinkWsOptions) {
    this.options = options;
  }

  public start(): void {
    this.disposed = false;
    this.connect();
  }

  public stop(): void {
    this.disposed = true;
    this.clearTimers();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(1000, "client_shutdown");
      }
    }
    this.authenticated = false;
    this.options.onStatusChange("disconnected");
  }

  public reconnectNow(): void {
    if (this.disposed) return;
    this.attempt = 0;
    this.clearTimers();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close(1000, "client_reconnect");
    }
    this.connect();
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private connect(): void {
    if (this.disposed) return;
    const token = this.options.getToken();
    if (!token) {
      this.options.onStatusChange("disconnected");
      return;
    }

    this.clearTimers();
    this.authenticated = false;
    this.options.onStatusChange("connecting");

    let socket: WebSocket;
    try {
      // Never put auth token in the WebSocket query string — authenticate via first message.
      socket = new WebSocket(WS_EVENTS_URL);
    } catch {
      this.options.onStatusChange("disconnected");
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      if (this.disposed || this.ws !== socket) return;
      const latestToken = this.options.getToken();
      if (!latestToken) {
        socket.close(4001, "missing_token");
        return;
      }
      this.options.onStatusChange("authenticating");
      socket.send(JSON.stringify({ type: "auth", token: latestToken }));
    };

    socket.onmessage = (messageEvent) => {
      if (this.disposed || this.ws !== socket) return;
      if (typeof messageEvent.data !== "string") return;

      let envelope: ServerEventEnvelope;
      try {
        envelope = JSON.parse(messageEvent.data) as ServerEventEnvelope;
      } catch {
        return;
      }

      if (!envelope || typeof envelope.type !== "string") return;

      if (envelope.type === "auth_ok") {
        this.authenticated = true;
        this.attempt = 0;
        this.options.onStatusChange("connected");
        this.startPingLoop();
      }

      this.options.onEvent(envelope);
    };

    socket.onerror = () => {
      // Close event handles reconnect scheduling.
    };

    socket.onclose = (closeEvent) => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.clearTimers();

      if (this.disposed) return;

      // Backend auth rejection codes typically 4001/4003/4401/4403 or close before auth_ok with policy code 1008
      if (
        closeEvent.code === 1008 ||
        closeEvent.code === 4001 ||
        closeEvent.code === 4003 ||
        closeEvent.code === 4401 ||
        closeEvent.code === 4403
      ) {
        this.options.onStatusChange("auth_failed");
        return;
      }

      this.authenticated = false;
      this.options.onStatusChange("disconnected");
      this.scheduleReconnect();
    };
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
    }
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.authenticated) {
        this.ws.send(JSON.stringify({ type: "ping" }));
      }
    }, PING_INTERVAL_MS);
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this.attempt));
    const jitter = Math.floor(Math.random() * 400);
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.connect();
    }, exp + jitter);
  }
}
