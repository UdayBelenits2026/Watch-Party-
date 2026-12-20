import { AfterViewInit, Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { Control, Playback, SyncReason } from '../core/models';
import { SocketService } from '../core/socket.service';
import { WebRtcService } from '../core/webrtc.service';
import { loadYouTube } from '../core/youtube';

type CaptureVideo = HTMLVideoElement & {
  captureStream?: () => MediaStream;
  mozCaptureStream?: () => MediaStream;
};

@Component({
  selector: 'wp-player',
  templateUrl: './player.component.html',
})
export class PlayerComponent implements AfterViewInit {
  readonly socket = inject(SocketService);
  readonly rtc = inject(WebRtcService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly stage = viewChild.required<ElementRef<HTMLElement>>('stage');
  private readonly video = viewChild.required<ElementRef<HTMLVideoElement>>('video');
  private readonly incoming = viewChild.required<ElementRef<HTMLVideoElement>>('incoming');
  private readonly youtube = viewChild.required<ElementRef<HTMLDivElement>>('youtube');
  private readonly mounted = signal(false);
  private readonly chosenFile = signal<{ file: File; url: string } | null>(null);
  readonly position = signal(0);
  readonly duration = signal(0);
  readonly rates = signal<number[]>([1]);
  readonly ready = signal(false);
  readonly blocked = signal(true);
  readonly report = signal('');
  readonly videoTitle = signal('');
  readonly pseudoFullscreen = signal(false);
  readonly nativeFullscreen = signal(false);
  readonly isFullscreen = computed(() => this.nativeFullscreen() || this.pseudoFullscreen());
  readonly playback = computed(() => this.socket.room()?.playback);
  readonly rendersStream = computed(() => this.playback()?.mode === 'local-stream' && !this.socket.isHost());
  readonly hasSource = computed(() => !!(this.playback()?.videoId || this.playback()?.fileName));
  readonly file = computed(() => this.chosenFile()?.file);
  private unlocked = false;
  private player?: YT.Player;
  private youtubeReady = false;
  private playerLoading = false;
  private sourceVersion = -1;
  private sourceId: string | null = null;
  private cuePosition = 0;
  private localUrl: string | null = null;
  private captureVersion = -1;
  private endedVersion = -1;
  private isRemoteAction = false;
  private applyingUntil = 0;
  private alive = true;
  readonly controlsPending = signal(0);
  private selectingFile = false;
  private lastAutoCorrection = 0;

  constructor() {
    effect(() => {
      const event = this.socket.sync();
      const host = this.socket.isHost();
      const ownId = this.socket.socketId();
      const file = this.chosenFile();
      if (!this.mounted()) return;
      untracked(() => {
        if (!ownId || !event) {
          this.video().nativeElement.pause();
          if (this.youtubeReady) this.player?.pauseVideo();
          return;
        }
        this.render(event.playback, event.reason, host, file);
      });
    });

    effect(() => {
      const stream = this.rtc.remoteMovie();
      const incoming = this.rendersStream();
      if (!this.mounted()) return;
      const element = this.incoming().nativeElement;
      if (element.srcObject !== stream) element.srcObject = stream;
      if (stream && incoming && this.unlocked) this.playNative(element);
    });

    const display = setInterval(() => this.refreshDisplay(), 250);
    const heartbeat = setInterval(() => this.heartbeat(), 5_000);
    this.destroyRef.onDestroy(() => {
      this.alive = false;
      clearInterval(display);
      clearInterval(heartbeat);
      if (this.mounted()) {
        const video = this.video().nativeElement;
        video.pause();
        video.removeAttribute('src');
        this.incoming().nativeElement.srcObject = null;
      }
      this.player?.destroy();
      if (this.chosenFile()) URL.revokeObjectURL(this.chosenFile()!.url);
      this.rtc.setMovie(null);
    });
  }

  ngAfterViewInit(): void {
    this.mounted.set(true);
  }

  unlock(): void {
    if (!this.socket.socketId()) return;
    this.unlocked = true;
    this.blocked.set(false);
    const state = this.playback();
    if (this.rendersStream()) {
      if (this.incoming().nativeElement.srcObject) this.playNative(this.incoming().nativeElement);
    } else if (state && this.ready()) {
      this.apply(state, 'resync');
    }
  }

  async choose(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const state = this.playback();
    if (!file || !state || this.selectingFile) return;
    if (!/\.(mp4|mkv)$/i.test(file.name) || !file.size || file.name.length > 255) {
      this.report.set('Choose a non-empty MP4 or MKV file with a shorter filename.');
      return;
    }
    if (!this.socket.isHost() && (state.mode !== 'local-sync' ||
        (state.fileName && (state.fileName !== file.name || state.fileSize !== file.size)))) {
      this.report.set('Choose the same filename and file size as the host.');
      return;
    }
    if (state.mode === 'local-stream' && !this.captureMethod()) {
      this.report.set('This browser cannot capture a local video. Try sync-only mode or a browser with captureStream().');
      return;
    }
    this.report.set('');
    const previous = this.chosenFile();
    const selected = { file, url: URL.createObjectURL(file) };
    if (this.socket.isHost()) {
      this.selectingFile = true;
      try {
        await this.socket.request('media:select', {
          mode: state.mode, fileName: file.name, fileSize: file.size,
        });
      } catch (error) {
        URL.revokeObjectURL(selected.url);
        if (this.alive) this.error(error);
        return;
      } finally {
        this.selectingFile = false;
      }
    }
    if (!this.alive) {
      URL.revokeObjectURL(selected.url);
      return;
    }
    this.chosenFile.set(selected);
    if (previous) URL.revokeObjectURL(previous.url);
  }

  nativeReady(): void {
    const element = this.video().nativeElement as CaptureVideo;
    const state = this.playback();
    if (!state || state.mode === 'youtube' || this.rendersStream() || element.currentSrc !== this.localUrl) return;
    this.ready.set(true);
    if (Number.isFinite(element.duration)) this.duration.set(element.duration);
    if (state.mode === 'local-stream' && this.socket.isHost() && this.captureVersion !== state.mediaVersion) {
      const capture = this.captureMethod();
      try {
        if (!capture) throw new Error('This browser cannot capture a local video.');
        this.rtc.setMovie(capture.call(element), state.mediaVersion);
        this.captureVersion = state.mediaVersion;
      } catch {
        this.report.set('Video capture failed. Try sync-only mode or a different browser.');
      }
    }
    this.apply(state, 'resync');
  }

  nativeError(): void {
    if (this.video().nativeElement.error && this.localUrl) {
      this.ready.set(false);
      this.report.set('The browser could not decode this file. Try an MP4 encoded with H.264 video and AAC audio.');
    }
  }

  playPause(): void {
    const state = this.playback();
    if (!state || !this.ready() || !this.socket.isHost() || this.controlsPending()) return;
    this.unlocked = true;
    this.blocked.set(false);
    const position = this.currentTime();
    const playing = !state.playing;
    // Apply the host's click immediately so the browser sees a user gesture.
    const start = playing && this.duration() > 0 && position >= this.duration() - 0.05 ? 0 : position;
    if (playing) this.endedVersion = -1;
    this.applyingUntil = performance.now() + 1_200;
    this.apply({ ...state, playing, position: start, serverTime: Date.now() }, 'command', start);
    void this.sendControl(playing ? 'play' : 'pause', start, undefined, state);
  }

  seek(event: Event): void {
    const target = event.target as HTMLInputElement;
    const state = this.playback();
    if (state) void this.sendControl('seek', target.valueAsNumber, undefined, state);
  }

  changeRate(event: Event): void {
    const target = event.target as HTMLSelectElement;
    const state = this.playback();
    if (state) void this.sendControl('rate', this.currentTime(), Number(target.value), state);
  }

  ended(eventVersion = this.sourceVersion): void {
    const state = this.playback();
    if (!state || !state.playing || !this.socket.isHost() || eventVersion !== state.mediaVersion ||
        this.endedVersion === eventVersion || this.isRemoteAction) return;
    this.endedVersion = eventVersion;
    const position = this.duration() || this.currentTime();
    if (state.mode === 'youtube') {
      void this.socket.request('playlist:next', { mediaVersion: eventVersion, ended: true, position })
        .catch(error => { this.endedVersion = -1; this.error(error); });
    } else {
      void this.sendControl('pause', position, undefined, state);
    }
  }

  @HostListener('document:fullscreenchange')
  @HostListener('document:webkitfullscreenchange')
  onFullscreenChange(): void {
    const active = !!(document.fullscreenElement || (document as unknown as { webkitFullscreenElement?: Element }).webkitFullscreenElement);
    this.nativeFullscreen.set(active);
    if (!active) {
      try { (screen.orientation as unknown as { unlock?: () => void })?.unlock?.(); } catch {}
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.pseudoFullscreen()) this.pseudoFullscreen.set(false);
  }

  async fullscreen(): Promise<void> {
    const doc = document as unknown as {
      fullscreenElement?: Element;
      webkitFullscreenElement?: Element;
      exitFullscreen?: () => Promise<void>;
      webkitExitFullscreen?: () => Promise<void>;
    };
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      try {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
      } catch {}
      this.nativeFullscreen.set(false);
      return;
    }
    if (this.pseudoFullscreen()) {
      this.pseudoFullscreen.set(false);
      return;
    }
    const stage = this.stage().nativeElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    try {
      if (stage.requestFullscreen) {
        await stage.requestFullscreen();
        try { await (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.('landscape'); } catch {}
        return;
      }
      if (stage.webkitRequestFullscreen) {
        await stage.webkitRequestFullscreen();
        return;
      }
    } catch {
      // Fall through to CSS fullscreen for iOS Safari / restricted mobile webviews.
    }
    this.pseudoFullscreen.set(true);
  }

  async resync(): Promise<void> {
    try {
      await this.socket.resync();
      if (this.rendersStream() && this.unlocked && this.incoming().nativeElement.srcObject) {
        this.playNative(this.incoming().nativeElement);
      }
    } catch (error) {
      this.error(error);
    }
  }

  format(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = String(Math.floor((total % 3600) / 60)).padStart(hours ? 2 : 1, '0');
    return `${hours ? hours + ':' : ''}${minutes}:${String(total % 60).padStart(2, '0')}`;
  }

  private render(state: Playback, reason: SyncReason, host: boolean,
                 chosen: { file: File; url: string } | null): void {
    if (state.mediaVersion !== this.sourceVersion) {
      this.sourceVersion = state.mediaVersion;
      this.endedVersion = -1;
      this.captureVersion = -1;
      this.rtc.setMovie(null);
      this.report.set('');
      this.videoTitle.set('');
      this.ready.set(false);
      this.duration.set(0);
      this.position.set(0);
      this.rates.set([1]);
      this.sourceId = null;
      this.cuePosition = 0;
      this.lastAutoCorrection = 0;
    }

    const local = state.mode !== 'youtube' && (host || state.mode === 'local-sync');
    const url = local && chosen && state.fileName && chosen.file.name === state.fileName &&
      chosen.file.size === state.fileSize ? chosen.url : null;
    if (url !== this.localUrl) {
      this.captureVersion = -1;
      this.rtc.setMovie(null);
      const element = this.video().nativeElement;
      element.pause();
      this.ready.set(false);
      this.localUrl = url;
      if (url) element.src = url;
      else element.removeAttribute('src');
      element.load();
    } else if (url && this.video().nativeElement.readyState >= HTMLMediaElement.HAVE_METADATA && !this.ready()) {
      this.nativeReady();
    }
    if (state.mode !== 'youtube' || !state.videoId) {
      if (this.youtubeReady) this.player?.pauseVideo();
    } else {
      if (!this.player && !this.playerLoading) void this.createYouTube();
      if (this.youtubeReady && this.sourceId !== state.videoId) {
        this.sourceId = state.videoId;
        this.applyingUntil = performance.now() + 1_200;
        const startSeconds = this.socket.targetPosition(state);
        if (state.playing && this.unlocked && !this.blocked()) {
          this.player?.loadVideoById({ videoId: state.videoId, startSeconds });
        } else {
          this.cuePosition = startSeconds;
          this.player?.cueVideoById({ videoId: state.videoId, startSeconds });
        }
      }
    }
    if (this.ready() && !this.rendersStream()) this.apply(state, reason);
  }

  private async createYouTube(): Promise<void> {
    this.playerLoading = true;
    try {
      await loadYouTube();
      if (!this.alive) return;
      const mount = document.createElement('div');
      this.youtube().nativeElement.replaceChildren(mount);
      this.player = new YT.Player(mount, {
        playerVars: { playsinline: 1, controls: 0, disablekb: 1, origin: location.origin, rel: 0 },
        events: {
          onReady: () => {
            this.youtubeReady = true;
            const iframe = this.player?.getIframe();
            if (iframe) iframe.title = 'YouTube video';
            const state = this.playback();
            if (state) this.render(state, 'source', this.socket.isHost(), this.chosenFile());
          },
          onStateChange: event => this.youtubeState(event),
          onAutoplayBlocked: () => {
            if (this.playback()?.mode === 'youtube') {
              this.blocked.set(true);
              this.unlocked = false;
            }
          },
          onError: event => {
            if (this.playback()?.mode === 'youtube') {
              this.ready.set(false);
              this.report.set(`YouTube could not play this video (code ${event.data}). Try another embeddable video.`);
            }
          },
        },
      });
    } catch (error) {
      if (this.alive) this.error(error);
    } finally {
      this.playerLoading = false;
    }
  }

  private youtubeState(event: YT.OnStateChangeEvent): void {
    const state = this.playback();
    if (state?.mode !== 'youtube' || !state.videoId || this.sourceId !== state.videoId ||
        this.player?.getVideoUrl()?.match(/[?&]v=([^&]+)/)?.[1] !== state.videoId) return;
    const status = event.data;
    if (status === YT.PlayerState.ENDED) {
      this.ended(state.mediaVersion);
      return;
    }
    if (status === YT.PlayerState.CUED || status === YT.PlayerState.PLAYING || status === YT.PlayerState.PAUSED) {
      const wasReady = this.ready();
      this.ready.set(true);
      const ytTitle = (this.player as unknown as { getVideoData?: () => { title?: string } })?.getVideoData?.()?.title;
      if (ytTitle) this.videoTitle.set(ytTitle);
      const duration = this.player?.getDuration();
      if (duration && Number.isFinite(duration)) this.duration.set(duration);
      this.rates.set(this.player?.getAvailablePlaybackRates().filter(rate =>
        [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].includes(rate)) || [1]);
      if (!wasReady && !this.isRemoteAction) {
        this.apply(state, 'resync');
      } else if (wasReady && !this.isRemoteAction && !this.controlsPending() &&
          performance.now() >= this.applyingUntil && this.socket.isHost() &&
          (status === YT.PlayerState.PLAYING || status === YT.PlayerState.PAUSED)) {
        const playing = status === YT.PlayerState.PLAYING;
        if (playing) {
          this.unlocked = true;
          this.blocked.set(false);
          this.endedVersion = -1;
        }
        if (state.playing !== playing) {
          this.applyingUntil = performance.now() + 1_000;
          void this.sendControl(playing ? 'play' : 'pause', this.currentTime(), undefined, state);
        }
      }
    }
  }

  private apply(state: Playback, reason: SyncReason, exactPosition?: number): void {
    const target = exactPosition ?? this.socket.targetPosition(state);
    const drift = Math.abs(this.currentTime() - target);
    const seeking = reason === 'heartbeat' ? drift > 1.5 : drift > 0.22;
    const shouldPlay = state.playing && this.unlocked && !this.blocked();
    this.isRemoteAction = true;
    try {
      if (state.mode === 'youtube' && this.player && this.youtubeReady) {
        const current = this.player.getPlayerState();
        if (seeking) {
          if (current === YT.PlayerState.CUED && !shouldPlay && !state.playing && state.videoId) {
            this.cuePosition = target;
            this.player.cueVideoById({ videoId: state.videoId, startSeconds: target });
          } else if (current !== YT.PlayerState.CUED || shouldPlay) {
            this.player.seekTo(target, true);
          }
        }
        if (this.rates().includes(state.rate) && this.player.getPlaybackRate() !== state.rate) {
          this.player.setPlaybackRate(state.rate);
        }
        if (shouldPlay && current !== YT.PlayerState.PLAYING && current !== YT.PlayerState.BUFFERING) {
          this.player.playVideo();
        } else if (!shouldPlay && (current === YT.PlayerState.PLAYING || current === YT.PlayerState.BUFFERING ||
            (seeking && current !== YT.PlayerState.CUED))) {
          this.player.pauseVideo();
        }
      } else if (state.mode !== 'youtube' && this.localUrl) {
        const element = this.video().nativeElement;
        if (seeking) element.currentTime = Math.min(target, Number.isFinite(element.duration) ? element.duration : target);
        if (shouldPlay && element.paused) this.playNative(element);
        else if (!shouldPlay && !element.paused) element.pause();
      }
      if (seeking) this.applyingUntil = performance.now() + 500;
    } finally {
      this.isRemoteAction = false;
    }
  }

  private playNative(element: HTMLMediaElement): void {
    const source = element.currentSrc;
    const stream = element.srcObject;
    void element.play().catch(error => {
      if (!this.alive || element.currentSrc !== source || element.srcObject !== stream) return;
      if (error?.name === 'NotAllowedError') {
        this.unlocked = false;
        this.blocked.set(true);
      } else if (error?.name !== 'AbortError') {
        this.report.set('The browser could not start media playback.');
      }
    });
  }

  private captureMethod(): CaptureVideo['captureStream'] {
    const video = this.video().nativeElement as CaptureVideo;
    return video.captureStream ?? video.mozCaptureStream;
  }

  private currentTime(): number {
    const state = this.playback();
    if (state?.mode === 'youtube' && this.youtubeReady && this.player?.getPlayerState() === YT.PlayerState.CUED) {
      return this.cuePosition;
    }
    const value = state?.mode === 'youtube' ? this.player?.getCurrentTime?.() : this.video().nativeElement.currentTime;
    return value !== undefined && Number.isFinite(value) ? value : 0;
  }

  private refreshDisplay(): void {
    if (!this.ready() || !this.mounted()) return;
    const state = this.playback();
    if (!state) return;
    this.position.set(this.currentTime());
    const duration = state.mode === 'youtube' ? this.player?.getDuration?.() : this.video().nativeElement.duration;
    this.duration.set(duration !== undefined && Number.isFinite(duration) ? duration : 0);
    // Iframe interactions can change the local play state. Only app controls change room state for guests.
    if (state.mode === 'youtube' && this.youtubeReady && this.player && this.socket.socketId() &&
        !this.controlsPending() && !this.isRemoteAction && performance.now() >= this.applyingUntil &&
        performance.now() - this.lastAutoCorrection > 1_500 && !this.blocked()) {
      const playerState = this.player.getPlayerState();
      if ((state.playing && playerState === YT.PlayerState.PAUSED) ||
          (!state.playing && playerState === YT.PlayerState.PLAYING)) {
        this.lastAutoCorrection = performance.now();
        this.apply(state, 'heartbeat');
      }
    }
  }

  private heartbeat(): void {
    const state = this.playback();
    if (!state || !this.socket.isHost() || !this.ready() || this.blocked() ||
        this.isRemoteAction || performance.now() < this.applyingUntil || this.controlsPending() || this.selectingFile) return;
    if (state.mode === 'youtube' && this.player?.getPlayerState() === YT.PlayerState.BUFFERING) return;
    void this.sendControl('heartbeat', this.currentTime(), undefined, state);
  }

  private async sendControl(action: Control, position: number, rate: number | undefined, state: Playback): Promise<void> {
    if (!this.socket.isHost()) return;
    this.controlsPending.update(count => count + 1);
    try {
      await this.socket.request('media:control', { action, position, rate, mediaVersion: state.mediaVersion });
    } catch (error) {
      if (action !== 'heartbeat' && this.alive) {
        this.error(error);
        void this.socket.resync().catch(() => {});
      }
    } finally {
      this.controlsPending.update(count => count - 1);
    }
  }

  private error(error: unknown): void {
    this.report.set(error instanceof Error ? error.message : 'The player could not complete that action.');
  }
}
