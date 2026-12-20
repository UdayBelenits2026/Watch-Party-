import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { Channel, IncomingSignal, SignalBody } from './models';
import { SocketService } from './socket.service';

type Kind = 'audio' | 'video';

interface Peer {
  id: string;
  channel: Channel;
  version: number;
  pc: RTCPeerConnection;
  initiator: boolean;
  senders: Map<Kind, RTCRtpSender>;
  inbound: MediaStream;
  candidates: RTCIceCandidateInit[];
  work: Promise<void>;
  retries: number;
  connectionTimer: number;
  timedOut: boolean;
}

const ICE_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp',
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
  iceCandidatePoolSize: 4,
};

@Injectable({ providedIn: 'root' })
export class WebRtcService {
  private readonly socket = inject(SocketService);
  private readonly peers = new Map<string, Peer>();
  private readonly earlySignals: IncomingSignal[] = [];
  private readonly audioState = signal<{ id: string; stream: MediaStream }[]>([]);
  readonly remoteAudio = this.audioState.asReadonly();
  private readonly micActiveState = signal<Set<string>>(new Set());
  readonly remoteMicActive = this.micActiveState.asReadonly();
  private readonly videoState = signal<{ id: string; stream: MediaStream }[]>([]);
  readonly remoteVideo = this.videoState.asReadonly();
  readonly remoteVideoMap = computed(() => new Map(this.remoteVideo().map(item => [item.id, item.stream])));
  private readonly localVideoState = signal<MediaStream | null>(null);
  readonly localVideo = this.localVideoState.asReadonly();
  private readonly movieState = signal<MediaStream | null>(null);
  readonly remoteMovie = this.movieState.asReadonly();
  private readonly peerStates = signal<RTCPeerConnectionState[]>([]);
  readonly connectionFailed = computed(() => this.peerStates().includes('failed'));
  readonly unsupported = signal(typeof RTCPeerConnection === 'undefined').asReadonly();
  readonly muted = signal(true);
  readonly micBusy = signal(false);
  readonly camOff = signal(true);
  readonly camBusy = signal(false);
  readonly notice = signal('');
  private mic: MediaStream | null = null;
  private micGeneration = 0;
  private cam: MediaStream | null = null;
  private camGeneration = 0;
  private movie: { stream: MediaStream; version: number; refresh: () => void } | null = null;
  private roomCode: string | null = null;
  private currentId: string | null = null;

  constructor() {
    this.socket.rtcSignals.subscribe(message => {
      if (this.peers.has(this.key(message.channel, message.from, message.version))) {
        this.accept(message);
      } else if (this.socket.socketId()) {
        if (this.earlySignals.length < 256) this.earlySignals.push(message);
      }
    });
    effect(() => {
      const room = this.socket.room();
      const ownId = this.socket.socketId();
      if (room?.code !== this.roomCode) {
        this.releaseMic();
        this.releaseCam();
        this.roomCode = room?.code ?? null;
      }
      if (this.currentId !== ownId) {
        this.closeAll();
        this.currentId = ownId;
      }
      if (!room || !ownId || !room.participants.some(person => person.id === ownId && person.online) ||
          this.unsupported()) {
        this.closeAll();
        return;
      }

      const expected = new Map<string, { id: string; channel: Channel; version: number; initiator: boolean }>();
      for (const person of room.participants) {
        if (!person.online || person.id === ownId) continue;
        expected.set(this.key('voice', person.id, 0), {
          id: person.id, channel: 'voice', version: 0, initiator: ownId < person.id,
        });
        if (room.playback.mode === 'local-stream' && room.playback.fileName &&
            (ownId === room.hostId || person.id === room.hostId)) {
          const version = room.playback.mediaVersion;
          expected.set(this.key('movie', person.id, version), {
            id: person.id, channel: 'movie', version, initiator: ownId === room.hostId,
          });
        }
      }
      for (const [key, peer] of this.peers) {
        if (!expected.has(key)) this.close(key, peer);
      }
      for (const [key, spec] of expected) {
        if (!this.peers.has(key)) this.create(key, spec);
      }
      for (const message of this.earlySignals.splice(0)) this.accept(message);
    });
  }

  async toggleMic(): Promise<void> {
    if (this.micBusy()) return;
    this.notice.set('');
    const existing = this.mic?.getAudioTracks()[0];
    if (existing?.readyState === 'live') {
      existing.enabled = this.muted();
      this.muted.set(!existing.enabled);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.notice.set('Microphone access requires HTTPS or localhost.');
      return;
    }
    if (this.unsupported()) {
      this.notice.set('This browser does not support WebRTC.');
      return;
    }
    const generation = ++this.micGeneration;
    this.micBusy.set(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      if (generation !== this.micGeneration || !this.socket.room()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      this.mic?.getTracks().forEach(track => track.stop());
      this.mic = stream;
      this.muted.set(false);
      stream.getAudioTracks()[0].addEventListener('ended', () => {
        if (this.mic === stream) this.releaseMic();
      }, { once: true });
      this.refreshSenders('voice');
    } catch (error) {
      if (generation === this.micGeneration) {
        this.notice.set(error instanceof DOMException && error.name === 'NotAllowedError'
          ? 'Allow microphone access in your browser to speak.' : 'The microphone could not be opened.');
      }
    } finally {
      if (generation === this.micGeneration) this.micBusy.set(false);
    }
  }

  releaseMic(): void {
    this.micGeneration++;
    this.mic?.getTracks().forEach(track => track.stop());
    this.mic = null;
    this.muted.set(true);
    this.micBusy.set(false);
    this.refreshSenders('voice');
  }

  async toggleCam(): Promise<void> {
    if (this.camBusy()) return;
    this.notice.set('');
    const existing = this.cam?.getVideoTracks()[0];
    if (existing?.readyState === 'live') {
      existing.enabled = this.camOff();
      this.camOff.set(!existing.enabled);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.notice.set('Camera access requires HTTPS or localhost.');
      return;
    }
    if (this.unsupported()) {
      this.notice.set('This browser does not support WebRTC.');
      return;
    }
    const generation = ++this.camGeneration;
    this.camBusy.set(true);
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 360 } },
          audio: false,
        });
      } catch (firstError) {
        const name = firstError instanceof DOMException ? firstError.name : '';
        if (name === 'NotAllowedError' || name === 'NotFoundError' || name === 'NotReadableError') {
          throw firstError;
        }
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      if (generation !== this.camGeneration || !this.socket.room()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      this.cam?.getTracks().forEach(track => track.stop());
      this.cam = stream;
      this.localVideoState.set(stream);
      this.camOff.set(false);
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (this.cam === stream) this.releaseCam();
      }, { once: true });
      this.refreshSenders('voice');
    } catch (error) {
      if (generation === this.camGeneration) {
        const name = error instanceof DOMException ? error.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          this.notice.set('Allow camera access in your browser to share video.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          this.notice.set('No camera was found on this device.');
        } else if (name === 'NotReadableError' || name === 'TrackStartError') {
          this.notice.set('Your camera is in use by another app or browser tab. Close it and try again.');
        } else {
          this.notice.set(`The camera could not be opened${name ? ` (${name})` : ''}.`);
        }
      }
    } finally {
      if (generation === this.camGeneration) this.camBusy.set(false);
    }
  }

  releaseCam(): void {
    this.camGeneration++;
    this.cam?.getTracks().forEach(track => track.stop());
    this.cam = null;
    this.localVideoState.set(null);
    this.camOff.set(true);
    this.camBusy.set(false);
    this.refreshSenders('voice');
  }

  setMovie(stream: MediaStream | null, version = 0): void {
    if (this.movie) {
      this.movie.stream.removeEventListener('addtrack', this.movie.refresh);
      this.movie.stream.removeEventListener('removetrack', this.movie.refresh);
      this.movie.stream.getTracks().forEach(track => track.stop());
    }
    if (stream) {
      const refresh = () => this.refreshSenders('movie');
      stream.addEventListener('addtrack', refresh);
      stream.addEventListener('removetrack', refresh);
      this.movie = { stream, version, refresh };
    } else {
      this.movie = null;
    }
    this.refreshSenders('movie');
  }

  private refreshSenders(channel: Channel): void {
    for (const peer of this.peers.values()) {
      if (peer.channel === channel) this.enqueue(peer, () => this.attach(peer));
    }
  }

  private key(channel: Channel, id: string, version: number): string {
    return `${channel}:${id}:${version}`;
  }

  private create(key: string, spec: Pick<Peer, 'id' | 'channel' | 'version' | 'initiator'>): void {
    const pc = new RTCPeerConnection(ICE_CONFIG);
    const peer: Peer = {
      ...spec, pc, senders: new Map(), inbound: new MediaStream(),
      candidates: [], work: Promise.resolve(), retries: 0, connectionTimer: 0, timedOut: false,
    };
    this.peers.set(key, peer);
    peer.connectionTimer = window.setTimeout(() => {
      if (pc.connectionState !== 'connected') {
        peer.timedOut = true;
        this.publish();
      }
    }, 30_000);
    pc.onicecandidate = event => {
      if (event.candidate) this.send(peer, { candidate: event.candidate.toJSON() });
    };
    pc.ontrack = event => {
      peer.inbound.addTrack(event.track);
      event.track.onmute = () => this.publish();
      event.track.onunmute = () => this.publish();
      event.track.onended = () => this.publish();
      this.publish();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        window.clearTimeout(peer.connectionTimer);
        peer.timedOut = false;
      }
      this.publish();
      if (pc.connectionState === 'failed' && peer.initiator && peer.retries++ < 2) pc.restartIce();
    };
    if (spec.initiator) {
      pc.onnegotiationneeded = () => this.enqueue(peer, async () => {
        if (pc.signalingState !== 'stable') return;
        await this.attach(peer);
        await pc.setLocalDescription(await pc.createOffer());
        if (pc.localDescription) this.send(peer, { description: pc.localDescription.toJSON() });
      });
      const kinds: Kind[] = spec.channel === 'voice' ? ['audio', 'video'] : ['video', 'audio'];
      for (const kind of kinds) {
        const transceiver = pc.addTransceiver(kind, {
          direction: spec.channel === 'voice' ? 'sendrecv' : 'sendonly',
        });
        peer.senders.set(kind, transceiver.sender);
      }
    }
    this.publish();
  }

  private accept(message: IncomingSignal): void {
    const peer = this.peers.get(this.key(message.channel, message.from, message.version));
    if (!peer) return;
    this.enqueue(peer, async () => {
      const pc = peer.pc;
      if (message.description) {
        if (message.description.type !== (peer.initiator ? 'answer' : 'offer')) return;
        await pc.setRemoteDescription(message.description);
        for (const candidate of peer.candidates.splice(0)) {
          await this.addCandidate(pc, candidate);
        }
        if (!peer.initiator) {
          if (peer.channel === 'voice') {
            for (const kind of ['audio', 'video'] as const) {
              const transceiver = pc.getTransceivers().find(t => t.receiver.track.kind === kind);
              if (transceiver) {
                transceiver.direction = 'sendrecv';
                peer.senders.set(kind, transceiver.sender);
              }
            }
            if (!peer.senders.size) return;
            await this.attach(peer);
          }
          await pc.setLocalDescription(await pc.createAnswer());
          if (pc.localDescription) this.send(peer, { description: pc.localDescription.toJSON() });
        }
      } else if (message.candidate) {
        if (pc.remoteDescription) await this.addCandidate(pc, message.candidate);
        else if (peer.candidates.length < 100) peer.candidates.push(message.candidate);
      }
    });
  }

  private async addCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // In-flight ICE candidates from an earlier ICE generation can be rejected.
    }
  }

  private async attach(peer: Peer): Promise<void> {
    if (peer.channel === 'voice') {
      for (const [kind, sender] of peer.senders) {
        const stream = kind === 'audio' ? this.mic : this.cam;
        const track = stream?.getTracks().find(item => item.kind === kind && item.readyState === 'live') ?? null;
        if (sender.track !== track) await sender.replaceTrack(track);
      }
      return;
    }
    const stream = this.movie?.version === peer.version ? this.movie.stream : null;
    for (const [kind, sender] of peer.senders) {
      const track = stream?.getTracks().find(item => item.kind === kind && item.readyState === 'live') ?? null;
      if (sender.track !== track) await sender.replaceTrack(track);
    }
  }

  private send(peer: Peer, payload: Pick<SignalBody, 'description' | 'candidate'>): void {
    if (peer.pc.signalingState !== 'closed') {
      this.socket.sendSignal(peer.id, { channel: peer.channel, version: peer.version, ...payload });
    }
  }

  private enqueue(peer: Peer, run: () => Promise<void>): void {
    peer.work = peer.work.then(async () => {
      if (peer.pc.signalingState !== 'closed') await run();
    }).catch(() => {
      if (peer.pc.signalingState !== 'closed') this.notice.set('A media connection could not be negotiated.');
    });
  }

  private publish(): void {
    const all = [...this.peers.values()];
    this.audioState.set(all
      .filter(peer => peer.channel === 'voice' && peer.inbound.getAudioTracks().length)
      .map(peer => ({ id: peer.id, stream: new MediaStream(peer.inbound.getAudioTracks()) })));
    this.micActiveState.set(new Set(
      all.filter(peer => peer.channel === 'voice' &&
        peer.inbound.getAudioTracks().some(track => track.readyState === 'live' && !track.muted))
        .map(peer => peer.id)
    ));
    this.videoState.set(all.filter(peer => peer.channel === 'voice' &&
      peer.inbound.getVideoTracks().some(track => track.readyState === 'live' && !track.muted))
      .map(peer => ({ id: peer.id, stream: peer.inbound })));
    this.movieState.set(all.find(peer => peer.channel === 'movie' && peer.inbound.getVideoTracks().length)?.inbound ?? null);
    this.peerStates.set(all.map(peer => peer.timedOut ? 'failed' : peer.pc.connectionState));
  }

  private close(key: string, peer: Peer): void {
    peer.pc.onicecandidate = peer.pc.ontrack = peer.pc.onconnectionstatechange =
      peer.pc.onnegotiationneeded = null;
    window.clearTimeout(peer.connectionTimer);
    peer.pc.close();
    this.peers.delete(key);
    this.publish();
  }

  private closeAll(): void {
    for (const [key, peer] of this.peers) this.close(key, peer);
    // Keep signals arriving during the initial join until the room snapshot is applied.
    if (!this.socket.socketId()) this.earlySignals.length = 0;
  }
}
