export type Mode = 'youtube' | 'local-sync' | 'local-stream';
export type Control = 'play' | 'pause' | 'seek' | 'rate' | 'heartbeat';
export type SyncReason = 'source' | 'command' | 'heartbeat' | 'snapshot' | 'resync';

export interface Playback {
  mode: Mode;
  videoId: string | null;
  fileName: string | null;
  fileSize: number | null;
  position: number;
  playing: boolean;
  rate: number;
  serverTime: number;
  revision: number;
  mediaVersion: number;
}

export interface Participant {
  id: string;
  name: string;
  role: 'host' | 'guest';
  online: boolean;
}

export interface ChatMessage {
  id: number;
  name: string;
  text: string;
  time: number;
}

export interface YouTubeResult {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  thumbnail: string;
}

export interface QueueItem {
  id: string;
  videoId: string;
  title?: string;
  channel?: string;
  duration?: string;
  thumbnail?: string;
  suggestedBy?: string;
}

export interface BrowseState {
  by: string;
  byId: string;
  query: string;
  selectedId: string | null;
  results: YouTubeResult[];
}

export interface Roster {
  version: number;
  hostId: string;
  participants: Participant[];
  playlist: QueueItem[];
  browse?: BrowseState | null;
}

export interface Room extends Roster {
  code: string;
  playback: Playback;
  messages: ChatMessage[];
}

export type Channel = 'voice' | 'movie';

export interface SignalBody {
  channel: Channel;
  version: number;
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

export interface IncomingSignal extends SignalBody {
  from: string;
}
