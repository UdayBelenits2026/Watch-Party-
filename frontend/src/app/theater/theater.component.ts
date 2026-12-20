import { Component, ElementRef, computed, effect, inject, signal, viewChild, viewChildren } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Mode, YouTubeResult } from '../core/models';
import { SocketService } from '../core/socket.service';
import { WebRtcService } from '../core/webrtc.service';
import { PlayerComponent } from './player.component';

@Component({
  selector: 'wp-theater',
  imports: [FormsModule, DatePipe, PlayerComponent],
  templateUrl: './theater.component.html',
})
export class TheaterComponent {
  readonly socket = inject(SocketService);
  readonly rtc = inject(WebRtcService);
  readonly chatOpen = signal(true);
  readonly error = signal('');
  readonly soundNeedsClick = signal(false);
  readonly busy = signal(false);
  readonly searching = signal(false);
  readonly localResults = signal<YouTubeResult[]>([]);
  readonly selectedVideoId = signal<string | null>(null);
  readonly room = computed(() => this.socket.room()!);
  readonly activeCount = computed(() => this.room().participants.filter(person => person.online).length);
  readonly displayedResults = computed(() => {
    const local = this.localResults();
    if (local.length) return local;
    return this.room().browse?.results ?? [];
  });
  readonly highlightedId = computed(() => this.selectedVideoId() ?? this.room().browse?.selectedId ?? null);
  private readonly chatLog = viewChild<ElementRef<HTMLElement>>('chatLog');
  private readonly audio = viewChildren<ElementRef<HTMLAudioElement>>('voiceAudio');
  url = '';
  draft = '';
  sendingChat = false;

  constructor() {
    effect(() => {
      const messages = this.socket.room()?.messages;
      const log = this.chatLog()?.nativeElement;
      if (log && messages && log.scrollHeight - log.scrollTop - log.clientHeight < 110) {
        queueMicrotask(() => { log.scrollTop = log.scrollHeight; });
      }
    });
    effect(() => {
      this.audio();
      this.rtc.remoteAudio();
      // Wait for Angular to bind srcObject on newly created audio elements.
      queueMicrotask(() => void this.playAudio());
    });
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
    void this.run(queue ? 'playlist:add' : 'media:select', queue ? { url } : { mode: 'youtube', url })
      .then(success => {
        if (success && this.url.trim() === url) this.url = '';
      });
  }

  next(): void {
    void this.run('playlist:next', { mediaVersion: this.room().playback.mediaVersion });
  }

  async sendChat(): Promise<void> {
    const text = this.draft.trim();
    if (!text || this.sendingChat) return;
    this.sendingChat = true;
    this.error.set('');
    try {
      await this.socket.request('chat:send', { text });
      if (this.draft.trim() === text) this.draft = '';
    } catch (error) {
      this.showError(error);
    } finally {
      this.sendingChat = false;
    }
  }

  async playAudio(): Promise<void> {
    const results = await Promise.allSettled(this.audio()
      .filter(reference => reference.nativeElement.srcObject)
      .map(reference => reference.nativeElement.play()));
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

  participantName(id: string): string {
    return this.room().participants.find(person => person.id === id)?.name ?? 'Guest';
  }

  initial(name: string): string {
    return name.trim().charAt(0).toUpperCase() || '?';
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
