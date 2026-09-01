import { MAX_MESSAGE_BYTES } from "./protocol.js";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;

export function closeCategory(code) {
  if (code === 1000) return "normal";
  if ([1001, 1012, 1013].includes(code)) return "restart";
  if ([1002, 1003, 1007, 1008, 1009].includes(code)) return "protocol";
  if ([1005, 1006, 1011].includes(code)) return "network";
  return "unknown";
}

export class ReconnectingWS {
  constructor(urlProvider, handlers = {}) {
    this.urlProvider = urlProvider;
    this.handlers = handlers;
    this.ws = null;
    this.currentUrl = null;
    this.connecting = false;
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.reconnectTimer = null;
    this.reconnectCount = 0;
    this.connectedAt = null;
    this.lastMessageAt = null;
    this.lastDisconnect = null;
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async ensure() {
    if (this.connected || this.connecting) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.connecting = true;
    try {
      const url = await this.urlProvider();
      if (!url) {
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }

      const socket = new WebSocket(url);
      this.ws = socket;
      this.currentUrl = url;

      socket.addEventListener("open", () => {
        if (this.ws !== socket) return;
        this.connecting = false;
        this.backoffMs = INITIAL_BACKOFF_MS;
        this.connectedAt = new Date().toISOString();
        this.handlers.onOpen?.({ connectedAt: this.connectedAt, reconnectCount: this.reconnectCount });
      });

      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string" || event.data.length > MAX_MESSAGE_BYTES) return;
        this.lastMessageAt = new Date().toISOString();
        try {
          this.handlers.onMessage?.(JSON.parse(event.data));
        } catch {
          this.handlers.onProtocolError?.("invalid JSON message");
        }
      });

      socket.addEventListener("close", (event) => {
        if (this.ws === socket) {
          this.ws = null;
          this.currentUrl = null;
        }
        this.connecting = false;
        this.reconnectCount += 1;
        this.lastDisconnect = {
          at: new Date().toISOString(),
          code: Number.isInteger(event.code) ? event.code : null,
          category: closeCategory(event.code),
          reconnectCount: this.reconnectCount,
        };
        this.handlers.onClose?.(this.lastDisconnect);
        this.scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        try {
          socket.close();
        } catch {
          // The close handler owns reconnect scheduling.
        }
      });
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensure();
    }, delay);
  }

  reconnectNow() {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    try {
      this.ws?.close();
    } catch {
      // A fresh discovery attempt below is enough.
    }
    this.ws = null;
    this.currentUrl = null;
    this.connecting = false;
    void this.ensure();
  }

  async refreshTarget() {
    if (this.connecting) return;
    const discoveredUrl = await this.urlProvider();
    if (!discoveredUrl) {
      if (!this.connected) this.scheduleReconnect();
      return;
    }
    if (this.connected && this.currentUrl === discoveredUrl) return;
    this.reconnectNow();
  }

  send(message) {
    if (!this.connected) return false;
    const serialized = JSON.stringify(message);
    if (serialized.length > MAX_MESSAGE_BYTES) return false;
    this.ws.send(serialized);
    return true;
  }

  diagnostics() {
    return {
      connected: this.connected,
      currentUrl: this.currentUrl,
      connectedAt: this.connectedAt,
      lastMessageAt: this.lastMessageAt,
      reconnectCount: this.reconnectCount,
      lastDisconnect: this.lastDisconnect,
    };
  }
}
