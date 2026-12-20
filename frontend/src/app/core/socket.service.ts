import { Injectable, computed, signal } from '@angular/core';
import { Subject } from 'rxjs';
import { io } from 'socket.io-client';
import { BACKEND_URL } from './backend.generated';
import { ChatMessage, IncomingSignal, Playback, Room, Roster, SignalBody, SyncReason, YouTubeResult } from './models';

type Ack<T> = ({ ok: true } & T) | { ok: false; error: string; code: string };
type Update =
  | { kind: 'room'; value: Room }
  | { kind: 'roster'; value: Roster }
  | { kind: 'chat'; value: ChatMessage }
  | { kind: 'media'; value: { playback: Playback; reason: SyncReason } };

export class SocketError extends Error {
  constructor(message: string, readonly code = 'network') {
    super(message);
  }
}

@Injectable({ providedIn: 'root' })
export class SocketService {
  private readonly socket = io(BACKEND_URL, {
    transports: ['websocket', 'polling'],
    tryAllTransports: true,
    autoConnect: false,
    timeout: 18_000,
  });
  private readonly roomState = signal<Room | null>(null);
  readonly room = this.roomState.asReadonly();
  private readonly linkState = signal<'connecting' | 'connected' | 'reconnecting'>('connecting');
  readonly connection = this.linkState.asReadonly();
  private readonly identity = signal<string | null>(null);
  readonly socketId = this.identity.asReadonly();
  readonly isHost = computed(() => !!this.socketId() && this.room()?.hostId === this.socketId());
  private readonly latestSync = signal<{ playback: Playback; reason: SyncReason } | null>(null);
  readonly sync = this.latestSync.asReadonly();
  private readonly rtcEvents = new Subject<IncomingSignal>();
  readonly rtcSignals = this.rtcEvents.asObservable();
  private readonly chatEvents = new Subject<ChatMessage>();
  readonly incomingChat = this.chatEvents.asObservable();
  readonly notice = signal('');
  private credentials?: { code: string; token: string };
  private buffer?: Update[];
  private offset?: number;
  private clockQuality = Infinity;

  constructor() {
    this.socket.on('connect', () => {
      const sid = this.socket.id!;
      this.offset = undefined;
      this.clockQuality = Infinity;
      this.identity.set(sid);
      this.linkState.set(this.credentials ? 'reconnecting' : 'connected');
      void this.calibrate(sid);
      if (this.credentials) void this.restore(sid);
    });
    this.socket.on('disconnect', () => {
      this.identity.set(null);
      this.linkState.set('reconnecting');
    });
    this.socket.on('connect_error', () => this.linkState.set('reconnecting'));
    this.socket.on('room:snapshot', (room: Room) => this.receive({ kind: 'room', value: room }));
    this.socket.on('room:update', (roster: Roster) => this.receive({ kind: 'roster', value: roster }));
    this.socket.on('chat:message', (chat: ChatMessage) => this.receive({ kind: 'chat', value: chat }));
    this.socket.on('media:state', (media: { playback: Playback; reason: SyncReason }) => {
      this.receive({ kind: 'media', value: media });
    });
    this.socket.on('rtc:signal', (message: IncomingSignal) => this.rtcEvents.next(message));
    this.socket.connect();
    setInterval(() => {
      const sid = this.socket.id;
      if (sid && this.room()) void this.calibrate(sid);
    }, 30_000);
  }

  async request<T extends object = object>(event: string, data: unknown = {}): Promise<T> {
    if (!this.socket.connected) throw new SocketError('The server is reconnecting. Try again shortly.');
    let result: Ack<T>;
    try {
      result = await this.socket.timeout(6_000).emitWithAck(event, data);
    } catch {
      throw new SocketError('The server did not respond. Try again shortly.', 'timeout');
    }
    if (!result?.ok) throw new SocketError(result?.error || 'The server could not complete that request.', result?.code);
    return result;
  }

  async enter(name: string, code?: string): Promise<void> {
    this.notice.set('');
    await this.openRoom(code ? 'room:join' : 'room:create', { name, code });
  }

  async leave(): Promise<void> {
    this.credentials = undefined;
    this.buffer = undefined;
    this.roomState.set(null);
    this.latestSync.set(null);
    // A fresh transport also invalidates in-flight signaling for the previous room.
    if (this.socket.connected) {
      try {
        await this.request('room:leave');
      } catch {
        this.socket.disconnect().connect();
      }
    }
  }

  async resync(): Promise<void> {
    const { playback } = await this.request<{ playback: Playback }>('room:resync');
    this.applyMedia(playback, 'resync', true);
  }

  targetPosition(playback: Playback): number {
    const age = this.offset === undefined ? 0 :
      Math.max(0, (Date.now() + this.offset - playback.serverTime) / 1000);
    return playback.position + (playback.playing ? age * playback.rate : 0);
  }

  sendSignal(to: string, body: SignalBody): void {
    if (this.socket.connected) this.socket.emit('rtc:signal', { to, ...body });
  }

  async searchYouTube(query: string): Promise<YouTubeResult[]> {
    const res = await fetch(`${BACKEND_URL}/api/youtube/search?q=${encodeURIComponent(query)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { results?: YouTubeResult[] };
    return data.results ?? [];
  }

  private async calibrate(sid: string): Promise<void> {
    const sent = Date.now();
    try {
      const { serverTime } = await this.request<{ serverTime: number }>('clock');
      const received = Date.now();
      if (this.socket.id !== sid) return;
      const rtt = received - sent;
      if (rtt >= 0 && rtt <= Math.max(150, this.clockQuality * 1.5)) {
        this.clockQuality = Math.min(this.clockQuality, rtt);
        this.offset = serverTime - (sent + received) / 2;
      }
    } catch {
      // Positions remain usable without clock calibration.
    }
  }

  private async openRoom(event: string, data: unknown): Promise<void> {
    const pending: Update[] = [];
    this.buffer = pending;
    try {
      const { room, token } = await this.request<{ room: Room; token: string }>(event, data);
      if (this.buffer !== pending) return;
      this.credentials = { code: room.code, token };
      this.roomState.set(room);
      this.latestSync.set({ playback: room.playback, reason: 'snapshot' });
      this.buffer = undefined;
      for (const update of pending) this.receive(update);
    } finally {
      if (this.buffer === pending) this.buffer = undefined;
    }
  }

  private async restore(sid: string): Promise<void> {
    const credentials = this.credentials;
    for (let attempt = 0; attempt < 6 && this.socket.id === sid && this.credentials === credentials; attempt++) {
      try {
        await this.openRoom('room:join', credentials);
        if (this.socket.id === sid) this.linkState.set('connected');
        return;
      } catch (error) {
        if (this.socket.id !== sid || this.credentials !== credentials) return;
        if (error instanceof SocketError && ['missing', 'expired'].includes(error.code)) break;
        await new Promise<void>(resolve => setTimeout(resolve, 1_500));
      }
    }
    if (this.socket.id === sid && this.credentials === credentials) {
      this.notice.set('The room session could not be restored. Enter the room code to join again.');
      await this.leave();
      if (this.socket.id === sid) this.linkState.set('connected');
    }
  }

  private receive(update: Update): void {
    if (this.buffer) {
      if (this.buffer.length < 512) this.buffer.push(update);
      return;
    }
    if (!this.room()) return;
    switch (update.kind) {
      case 'room':
        if (update.value.code !== this.room()?.code) return;
        this.applyRoster(update.value);
        this.applyChat(update.value.messages);
        this.applyMedia(update.value.playback, 'snapshot');
        break;
      case 'roster':
        this.applyRoster(update.value);
        break;
      case 'chat':
        this.applyChat([update.value]);
        this.chatEvents.next(update.value);
        break;
      case 'media':
        this.applyMedia(update.value.playback, update.value.reason);
    }
  }

  private applyRoster({ version, hostId, participants, playlist, browse }: Roster): void {
    this.roomState.update(room =>
      room && version > room.version ? { ...room, version, hostId, participants, playlist, browse } : room);
  }

  private applyMedia(playback: Playback, reason: SyncReason, acceptEqual = false): void {
    const room = this.room();
    if (!room || playback.revision < room.playback.revision ||
        (!acceptEqual && playback.revision === room.playback.revision)) return;
    this.roomState.set({ ...room, playback });
    this.latestSync.set({ playback, reason });
  }

  private applyChat(messages: ChatMessage[]): void {
    this.roomState.update(room => {
      if (!room) return room;
      const byId = new Map(room.messages.map(message => [message.id, message]));
      for (const message of messages) byId.set(message.id, message);
      return { ...room, messages: [...byId.values()].sort((a, b) => a.id - b.id).slice(-100) };
    });
  }
}
