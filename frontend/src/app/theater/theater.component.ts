import { Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, signal, viewChild, viewChildren } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatMessage, Mode, YouTubeResult } from '../core/models';
import { SocketService } from '../core/socket.service';
import { WebRtcService } from '../core/webrtc.service';
import { PlayerComponent } from './player.component';

interface LiveBubble extends ChatMessage {
  fading: boolean;
}

@Component({
  selector: 'wp-theater',
  imports: [FormsModule, PlayerComponent],
  templateUrl: './theater.component.html',
})
export class TheaterComponent {
  readonly socket = inject(SocketService);
  readonly rtc = inject(WebRtcService);
  private readonly destroyRef = inject(DestroyRef);

  readonly composerOpen = signal(false);
  readonly addVideoOpen = signal(false);
  readonly peopleOpen = signal(false);
  readonly error = signal('');
  readonly soundNeedsClick = signal(false);
  readonly busy = signal(false);
  readonly searching = signal(false);
  readonly localResults = signal<YouTubeResult[]>([]);
  readonly selectedVideoId = signal<string | null>(null);
  readonly liveMessages = signal<LiveBubble[]>([]);

  readonly room = computed(() => this.socket.room()!);
  readonly activeCount = computed(() => this.room().participants.filter(person => person.online).length);
  readonly localParticipant = computed(() =>
    this.room().participants.find(person => person.id === this.socket.socketId()) ?? null);
  readonly remoteParticipants = computed(() =>
    this.room().participants.filter(person => person.id !== this.socket.socketId() && person.online));
  readonly displayedResults = computed(() => {
    const local = this.localResults();
    if (local.length) return local;
    return this.room().browse?.results ?? [];
  });
  readonly highlightedId = computed(() => this.selectedVideoId() ?? this.room().browse?.selectedId ?? null);

  private readonly playerRef = viewChild(PlayerComponent);
  private readonly chatInput = viewChild<ElementRef<HTMLInputElement>>('chatInput');
  private readonly composerWrap = viewChild<ElementRef<HTMLElement>>('composerWrap');
  private readonly peopleWrap = viewChild<ElementRef<HTMLElement>>('peopleWrap');
  private readonly audio = viewChildren<ElementRef<HTMLAudioElement>>('voiceAudio');

  readonly nowPlayingTitle = computed(() => {
    const playback = this.room().playback;
    if (playback.mode !== 'youtube') return playback.fileName || 'No video selected';
    if (!playback.videoId) return 'No video selected';
    const playerTitle = this.playerRef()?.videoTitle();
    if (playerTitle) return playerTitle;
    const fromBrowse = this.room().browse?.results.find(r => r.videoId === playback.videoId)?.title;
    if (fromBrowse) return fromBrowse;
    const fromQueue = this.room().playlist.find(q => q.videoId === playback.videoId)?.title;
    return fromQueue || playback.videoId;
  });

  url = '';
  readonly draft = signal('');
  sendingChat = false;
  private readonly seenMessageIds = new Set<number>();
  private readonly timers = new Set<number>();
  private initializedRoomCode: string | null = null;

  constructor() {
    effect(() => {
      const room = this.socket.room();
      if (!room) return;
      if (room.code !== this.initializedRoomCode) {
        this.initializedRoomCode = room.code;
        this.seenMessageIds.clear();
        for (const msg of room.messages) this.seenMessageIds.add(msg.id);
        this.liveMessages.set([]);
      }
    });

    effect(() => {
      this.audio();
      this.rtc.remoteAudio();
      this.rtc.remoteMicActive();
      queueMicrotask(() => void this.playAudio());
    });

    effect(() => {
      const input = this.chatInput()?.nativeElement;
      if (this.composerOpen() && input) {
        queueMicrotask(() => input.focus());
      }
    });

    const sub = this.socket.incomingChat.subscribe(msg => this.pushLiveMessage(msg));
    this.destroyRef.onDestroy(() => {
      sub.unsubscribe();
      for (const timer of this.timers) window.clearTimeout(timer);
      this.timers.clear();
    });
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.composerOpen.set(false);
    this.peopleOpen.set(false);
    this.addVideoOpen.set(false);
  }

  @HostListener('document:pointerdown', ['$event'])
  onDocumentPointerDown(event: PointerEvent): void {
    const target = event.target as Node | null;
    if (!target) return;
    if (this.composerOpen() && !this.composerWrap()?.nativeElement.contains(target)) {
      this.composerOpen.set(false);
    }
    if (this.peopleOpen() && !this.peopleWrap()?.nativeElement.contains(target)) {
      this.peopleOpen.set(false);
    }
  }

  toggleComposer(): void {
    const next = !this.composerOpen();
    this.composerOpen.set(next);
    if (next) {
      this.peopleOpen.set(false);
    }
  }

  toggleAddVideo(): void {
    this.addVideoOpen.update(v => !v);
    this.composerOpen.set(false);
    this.peopleOpen.set(false);
  }

  togglePeople(): void {
    this.peopleOpen.update(v => !v);
    this.composerOpen.set(false);
  }

  async copy(): Promise<void> {
    try {
      const share = new URL(location.href);
      share.searchParams.set('room', this.room().code);
      await navigator.clipboard.writeText(share.toString());
      this.error.set('Invite link copied.');
    } catch {
      this.error.set(`Share this room code with your guests: ${this.room().code}`);
    }
  }

  async exit(): Promise<void> {
    this.rtc.releaseMic();
    this.rtc.releaseCam();
    await this.socket.leave();
  }

  mode(event: Event): void {
    const mode = (event.target as HTMLSelectElement).value as Mode;
    void this.run('media:select', { mode });
  }

  private isYouTubeUrl(value: string): boolean {
    return /(?:youtube\.com\/|youtu\.be\/)/i.test(value);
  }

  async searchOrLoad(): Promise<void> {
    const q = this.url.trim();
    if (!q || this.searching()) return;
    if (this.isYouTubeUrl(q)) {
      this.loadOrQueue(!this.socket.isHost());
      return;
    }
    this.searching.set(true);
    this.error.set('');
    try {
      const results = await this.socket.searchYouTube(q);
      this.localResults.set(results);
      this.selectedVideoId.set(results[0]?.videoId ?? null);
      if (!results.length) {
        this.error.set('No YouTube videos found for that search.');
      }
      if (this.socket.socketId()) {
        void this.socket.request('browse:update', {
          query: q,
          selectedId: results[0]?.videoId ?? null,
          results,
        }).catch(() => {});
      }
    } catch {
      this.error.set('Could not search YouTube right now.');
    } finally {
      this.searching.set(false);
    }
  }

  selectResult(item: YouTubeResult): void {
    this.selectedVideoId.set(item.videoId);
    const browse = this.room().browse;
    const results = this.localResults().length ? this.localResults() : (browse?.results ?? []);
    if (this.socket.socketId() && results.length) {
      void this.socket.request('browse:update', {
        query: this.url.trim() || browse?.query || '',
        selectedId: item.videoId,
        results,
      }).catch(() => {});
    }
  }

  playVideo(videoId: string): void {
    if (!this.socket.isHost()) return;
    void this.run('media:select', {
      mode: 'youtube',
      url: `https://www.youtube.com/watch?v=${videoId}`,
      playing: true,
    }).then(ok => {
      if (ok) this.addVideoOpen.set(false);
    });
  }

  suggestVideo(item: YouTubeResult): void {
    void this.run('playlist:add', {
      url: `https://www.youtube.com/watch?v=${item.videoId}`,
      title: item.title,
      channel: item.channel,
      duration: item.duration,
    });
  }

  loadOrQueue(queue: boolean): void {
    const url = this.url.trim();
    if (!url) return;
    void this.run(queue ? 'playlist:add' : 'media:select', queue ? { url } : { mode: 'youtube', url, playing: true })
      .then(success => {
        if (success && this.url.trim() === url) {
          this.url = '';
          if (!queue) this.addVideoOpen.set(false);
        }
      });
  }

  next(): void {
    void this.run('playlist:next', { mediaVersion: this.room().playback.mediaVersion });
  }

  async sendChat(): Promise<void> {
    const text = this.draft().trim();
    if (!text || this.sendingChat) return;
    this.sendingChat = true;
    this.error.set('');
    try {
      await this.socket.request('chat:send', { text });
      if (this.draft().trim() === text) {
        this.draft.set('');
        const input = this.chatInput()?.nativeElement;
        if (input) input.value = '';
      }
    } catch (error) {
      this.showError(error);
    } finally {
      this.sendingChat = false;
      queueMicrotask(() => this.chatInput()?.nativeElement.focus());
    }
  }

  async playAudio(): Promise<void> {
    const elements = this.audio()
      .map(reference => reference.nativeElement)
      .filter(el => el.srcObject);
    const results = await Promise.allSettled(elements.map(el => {
      el.muted = false;
      el.volume = 1;
      return el.play();
    }));
    this.soundNeedsClick.set(results.some(result => result.status === 'rejected'));
  }

  toggleMic(): void {
    void this.playAudio();
    void this.rtc.toggleMic();
  }

  toggleCam(): void {
    void this.playAudio();
    void this.rtc.toggleCam();
  }

  initial(name: string): string {
    return name.trim().charAt(0).toUpperCase() || '?';
  }

  private pushLiveMessage(msg: ChatMessage): void {
    if (this.seenMessageIds.has(msg.id)) return;
    this.seenMessageIds.add(msg.id);
    this.liveMessages.update(list => [...list.slice(-2), { ...msg, fading: false }]);

    const fadeTimer = window.setTimeout(() => {
      this.timers.delete(fadeTimer);
      this.liveMessages.update(list => list.map(item => item.id === msg.id ? { ...item, fading: true } : item));
    }, 4_500);
    const removeTimer = window.setTimeout(() => {
      this.timers.delete(removeTimer);
      this.liveMessages.update(list => list.filter(item => item.id !== msg.id));
    }, 5_200);
    this.timers.add(fadeTimer);
    this.timers.add(removeTimer);
  }

  private async run(event: string, data: unknown): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.socket.request(event, data);
      return true;
    } catch (error) {
      this.showError(error);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  private showError(error: unknown): void {
    this.error.set(error instanceof Error ? error.message : 'This action could not be completed.');
  }
}
