from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import time
import urllib.request
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from urllib.parse import parse_qs, quote, urlsplit

import socketio
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

MAX_ROOMS = 300
MAX_PARTICIPANTS = 6
MAX_CONNECTIONS = 2000
GRACE_SECONDS = 30
VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
CODE = re.compile(r"WP-?[A-Z0-9]{4}")
ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
MODES = {"youtube", "local-sync", "local-stream"}
RATES = {0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2}
ORIGINS = [
    origin.strip().rstrip("/")
    for origin in os.getenv(
        "FRONTEND_ORIGINS", "http://localhost:4200,http://127.0.0.1:4200"
    ).split(",")
    if origin.strip()
]
if not ORIGINS or "*" in ORIGINS:
    raise RuntimeError("Set FRONTEND_ORIGINS to explicit frontend origins.")

sio = socketio.AsyncServer(
    async_mode="asgi",
    cors_allowed_origins=ORIGINS,
    cors_credentials=False,
    max_http_buffer_size=80_000,
)


def epoch_ms() -> int:
    return time.time_ns() // 1_000_000


@dataclass
class Playback:
    mode: str = "youtube"
    video_id: str | None = None
    file_name: str | None = None
    file_size: int | None = None
    position: float = 0
    playing: bool = False
    rate: float = 1
    anchor: float = field(default_factory=time.monotonic)
    revision: int = 0
    media_version: int = 0

    def current(self) -> float:
        return self.position + ((time.monotonic() - self.anchor) * self.rate if self.playing else 0)

    def update(self, position: float, playing: bool, rate: float | None = None) -> None:
        self.position = position
        self.playing = playing
        self.anchor = time.monotonic()
        if rate is not None:
            self.rate = rate
        self.revision += 1

    def select(
        self, mode: str, video_id: str | None = None, file_name: str | None = None,
        file_size: int | None = None, playing: bool = False
    ) -> None:
        self.mode, self.video_id = mode, video_id
        self.file_name, self.file_size = file_name, file_size
        self.media_version += 1
        self.update(0, playing, 1)

    def wire(self) -> dict:
        return {
            "mode": self.mode, "videoId": self.video_id,
            "fileName": self.file_name, "fileSize": self.file_size,
            "position": self.current(), "playing": self.playing,
            "rate": self.rate, "serverTime": epoch_ms(),
            "revision": self.revision, "mediaVersion": self.media_version,
        }


@dataclass
class Member:
    name: str
    sid: str | None
    offline_at: float | None = None
    offline_sid: str | None = None


@dataclass
class Room:
    code: str
    host: str
    members: dict[str, Member] = field(default_factory=dict)
    playback: Playback = field(default_factory=Playback)
    playlist: list[dict] = field(default_factory=list)
    browse: dict | None = None
    messages: deque = field(default_factory=lambda: deque(maxlen=100))
    sequence: int = 0
    version: int = 0


rooms: dict[str, Room] = {}
memberships: dict[str, tuple[str, str]] = {}
connections: dict[str, dict[str, deque]] = {}


def fail(message: str, code: str = "invalid") -> dict:
    return {"ok": False, "error": message, "code": code}


def allowed(sid: str, key: str, count: int, seconds: int) -> bool:
    buckets = connections.get(sid)
    if buckets is None:
        return False
    now = time.monotonic()
    times = buckets.setdefault(key, deque())
    while times and times[0] <= now - seconds:
        times.popleft()
    if len(times) >= count:
        return False
    times.append(now)
    return True


def member_room(sid: str) -> tuple[Room | None, str | None]:
    code, token = memberships.get(sid, ("", ""))
    return rooms.get(code), token


def string(value: object, maximum: int) -> str:
    if not isinstance(value, str):
        return ""
    return value[:maximum].strip()


def number(value: object, maximum: float) -> float | None:
    if type(value) not in (int, float) or not 0 <= value <= maximum:
        return None
    return float(value)


def youtube_id(value: object) -> str | None:
    if not isinstance(value, str) or len(value) > 2048:
        return None
    try:
        parsed = urlsplit(value.strip())
        host = parsed.hostname
        if parsed.scheme not in ("http", "https") or parsed.username is not None:
            return None
        parts = parsed.path.strip("/").split("/")
        if host == "youtu.be" and len(parts) == 1:
            candidate = parts[0]
        elif host in {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
                      "youtube-nocookie.com", "www.youtube-nocookie.com"}:
            if parts == ["watch"]:
                candidate = parse_qs(parsed.query).get("v", [""])[0]
            elif len(parts) == 2 and parts[0] in {"embed", "shorts", "live", "v"}:
                candidate = parts[1]
            else:
                return None
        else:
            return None
        return candidate if VIDEO_ID.fullmatch(candidate) else None
    except ValueError:
        return None


def roster(room: Room) -> dict:
    return {
        "version": room.version,
        "hostId": room.members[room.host].sid or room.members[room.host].offline_sid,
        "participants": [
            {"id": member.sid or member.offline_sid, "name": member.name,
             "role": "host" if key == room.host else "guest", "online": member.sid is not None}
            for key, member in room.members.items()
        ],
        "playlist": list(room.playlist),
        "browse": room.browse,
    }


def snapshot(room: Room) -> dict:
    return {"code": room.code, **roster(room), "playback": room.playback.wire(),
            "messages": list(room.messages)}


async def broadcast(room: Room, event: str, payload: dict, skip: str | None = None) -> None:
    recipients = [m.sid for m in room.members.values() if m.sid and m.sid != skip]
    await asyncio.gather(*(sio.emit(event, payload, to=sid) for sid in recipients))


def normalize_code(value: object) -> str:
    code = string(value, 20).upper()
    return f"WP-{code[-4:]}" if CODE.fullmatch(code) else ""


async def join(sid: str, room: Room, token: str) -> dict:
    memberships[sid] = (room.code, token)
    room.version += 1
    joined = snapshot(room)
    await broadcast(room, "room:update", roster(room), skip=sid)
    return {"ok": True, "token": token, "room": joined}


def transfer_host(room: Room) -> None:
    if room.host in room.members or not room.members:
        return
    room.host = next(
        (token for token, member in room.members.items() if member.sid), next(iter(room.members))
    )
    state = room.playback
    if state.mode == "local-stream":
        state.select("local-stream")


async def prune(room: Room) -> None:
    deadline = time.monotonic() - GRACE_SECONDS
    expired = [token for token, member in room.members.items()
               if member.offline_at is not None and member.offline_at <= deadline]
    if not expired:
        return
    for token in expired:
        del room.members[token]
    if not room.members:
        rooms.pop(room.code, None)
        return
    transfer_host(room)
    room.version += 1
    await broadcast(room, "room:snapshot", snapshot(room))


async def cleanup() -> None:
    while True:
        await asyncio.sleep(2)
        for room in list(rooms.values()):
            await prune(room)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(cleanup())
    try:
        yield
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


api = FastAPI(lifespan=lifespan)
api.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["GET"], allow_headers=["Content-Type"])


@api.get("/health")
async def health():
    return {"status": "ok"}


def _search_youtube_sync(query: str) -> list[dict]:
    req = urllib.request.Request(
        f"https://www.youtube.com/results?search_query={quote(query)}",
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "Accept-Language": "en-US,en;q=0.9"},
    )
    with urllib.request.urlopen(req, timeout=8) as resp:
        html = resp.read().decode("utf-8", "ignore")
    match = re.search(r"var ytInitialData = (\{.*?\});</script>", html)
    if not match:
        return []
    data = json.loads(match.group(1))
    sections = (
        data.get("contents", {})
        .get("twoColumnSearchResultsRenderer", {})
        .get("primaryContents", {})
        .get("sectionListRenderer", {})
        .get("contents", [])
    )
    results = []
    for section in sections:
        items = section.get("itemSectionRenderer", {}).get("contents", [])
        for item in items:
            video = item.get("videoRenderer")
            if not video:
                continue
            vid = video.get("videoId")
            if not vid or not VIDEO_ID.fullmatch(vid):
                continue
            title_runs = video.get("title", {}).get("runs", [])
            title = "".join(r.get("text", "") for r in title_runs).strip() or vid
            channel_runs = video.get("ownerText", {}).get("runs", [])
            channel = "".join(r.get("text", "") for r in channel_runs).strip() or "YouTube"
            duration = video.get("lengthText", {}).get("simpleText", "") or "LIVE"
            results.append({
                "videoId": vid,
                "title": title[:140],
                "channel": channel[:80],
                "duration": duration[:24],
                "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            })
            if len(results) >= 12:
                return results
    return results


@api.get("/api/youtube/search")
async def youtube_search(q: str = ""):
    query = q.strip()[:120]
    if not query:
        return {"results": []}
    try:
        results = await asyncio.to_thread(_search_youtube_sync, query)
        return {"results": results}
    except Exception:
        return {"results": []}


app = socketio.ASGIApp(sio, other_asgi_app=api)


@sio.event
async def connect(sid, _environ, _auth=None):
    if len(connections) >= MAX_CONNECTIONS:
        return False
    connections[sid] = {}


async def depart(sid: str, retain: bool) -> None:
    room, token = member_room(sid)
    memberships.pop(sid, None)
    if room is None or token is None:
        return
    member = room.members[token]
    if room.host == token:
        state = room.playback
        state.update(state.current(), False)
    if retain:
        member.sid = None
        member.offline_sid = sid
        member.offline_at = time.monotonic()
    else:
        del room.members[token]
    if not room.members:
        rooms.pop(room.code, None)
        return
    transfer_host(room)
    room.version += 1
    await broadcast(room, "room:snapshot", snapshot(room))


@sio.event
async def disconnect(sid, _reason=None):
    connections.pop(sid, None)
    await depart(sid, retain=True)


@sio.on("room:create")
async def create_room(sid, data=None):
    if sid in memberships or not allowed(sid, "entry", 8, 30):
        return fail("Too many room requests or you are already in a room.")
    name = string(data.get("name"), 32) if isinstance(data, dict) else ""
    if not name:
        return fail("Enter your name.")
    if len(rooms) >= MAX_ROOMS:
        return fail("The server is at room capacity. Try again shortly.")
    while True:
        code = "WP-" + "".join(secrets.choice(ALPHABET) for _ in range(4))
        if code not in rooms:
            break
    token = secrets.token_urlsafe(32)
    room = Room(code, token, {token: Member(name, sid)})
    rooms[code] = room
    return await join(sid, room, token)


@sio.on("room:join")
async def join_room(sid, data=None):
    if sid in memberships or not allowed(sid, "entry", 8, 30):
        return fail("Too many room requests or you are already in a room.")
    if not isinstance(data, dict):
        return fail("Enter a room code and name.")
    room = rooms.get(normalize_code(data.get("code")))
    if room is None:
        return fail("This room is unavailable.", "missing")
    await prune(room)
    if rooms.get(room.code) is not room:
        return fail("This room has expired.", "missing")
    if sid not in connections or sid in memberships:
        return fail("This socket already joined or disconnected.")
    resume = string(data.get("token"), 64)
    if resume:
        member = room.members.get(resume)
        if member is None:
            return fail("Your session has expired. Join the room again.", "expired")
        if member.sid:
            return fail("Waiting for your previous connection to close.", "occupied")
        member.sid, member.offline_at, member.offline_sid = sid, None, None
        return await join(sid, room, resume)
    name = string(data.get("name"), 32)
    if not name:
        return fail("Enter your name.")
    if len(room.members) >= MAX_PARTICIPANTS:
        return fail("This room is full.")
    if not any(member.sid for member in room.members.values()):
        return fail("Everyone is reconnecting. Try again shortly.")
    token = secrets.token_urlsafe(32)
    room.members[token] = Member(name, sid)
    return await join(sid, room, token)


@sio.on("room:leave")
async def leave_room(sid, _data=None):
    await depart(sid, retain=False)
    return {"ok": True}


@sio.on("clock")
async def clock(sid, _data=None):
    if not allowed(sid, "clock", 10, 10):
        return fail("Clock rate exceeded.")
    return {"ok": True, "serverTime": epoch_ms()}


@sio.on("room:resync")
async def resync(sid, _data=None):
    room, _ = member_room(sid)
    if room is None or not allowed(sid, "resync", 8, 10):
        return fail("Room unavailable or resync requested too often.")
    return {"ok": True, "playback": room.playback.wire()}


@sio.on("chat:send")
async def chat(sid, data=None):
    room, token = member_room(sid)
    if room is None or token is None or not allowed(sid, "chat", 8, 5):
        return fail("Chat is unavailable or messages were sent too quickly.")
    message = string(data.get("text"), 500) if isinstance(data, dict) else ""
    if not message:
        return fail("Enter a message.")
    room.sequence += 1
    item = {"id": room.sequence, "name": room.members[token].name,
            "text": message, "time": epoch_ms()}
    room.messages.append(item)
    await broadcast(room, "chat:message", item)
    return {"ok": True}


@sio.on("playlist:add")
async def queue_video(sid, data=None):
    room, token = member_room(sid)
    if room is None or token is None or not allowed(sid, "queue", 8, 10):
        return fail("The queue is unavailable or additions were too frequent.")
    video_id = youtube_id(data.get("url")) if isinstance(data, dict) else None
    if not video_id:
        return fail("Enter a YouTube video URL.")
    if len(room.playlist) >= 50:
        return fail("The YouTube queue is full.")
    title = str(data.get("title") or "").strip()[:140] if isinstance(data, dict) else ""
    channel = str(data.get("channel") or "").strip()[:80] if isinstance(data, dict) else ""
    duration = str(data.get("duration") or "").strip()[:24] if isinstance(data, dict) else ""
    member = room.members.get(token)
    room.playlist.append({
        "id": secrets.token_hex(8),
        "videoId": video_id,
        "title": title or video_id,
        "channel": channel or "YouTube",
        "duration": duration,
        "thumbnail": f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        "suggestedBy": member.name if member else "Guest",
    })
    room.version += 1
    await broadcast(room, "room:update", roster(room))
    return {"ok": True}


@sio.on("browse:update")
async def browse_update(sid, data=None):
    room, token = member_room(sid)
    if room is None or token is None or not isinstance(data, dict) or not allowed(sid, "browse", 20, 10):
        return fail("Browse update unavailable.")
    member = room.members.get(token)
    query = str(data.get("query") or "").strip()[:120]
    selected_id = data.get("selectedId")
    if selected_id is not None and (not isinstance(selected_id, str) or not VIDEO_ID.fullmatch(selected_id)):
        selected_id = None
    raw_results = data.get("results")
    clean_results = []
    if isinstance(raw_results, list):
        for item in raw_results[:12]:
            if not isinstance(item, dict):
                continue
            vid = item.get("videoId")
            if not isinstance(vid, str) or not VIDEO_ID.fullmatch(vid):
                continue
            clean_results.append({
                "videoId": vid,
                "title": str(item.get("title") or vid).strip()[:140],
                "channel": str(item.get("channel") or "YouTube").strip()[:80],
                "duration": str(item.get("duration") or "").strip()[:24],
                "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            })
    room.browse = {
        "by": member.name if member else "Someone",
        "byId": sid,
        "query": query,
        "selectedId": selected_id,
        "results": clean_results,
    } if (query or clean_results) else None
    room.version += 1
    await broadcast(room, "room:update", roster(room))
    return {"ok": True}


@sio.on("media:select")
async def select_media(sid, data=None):
    room, token = member_room(sid)
    if room is None or room.host != token:
        return fail("Only the host can change media.", "forbidden")
    if not isinstance(data, dict) or not allowed(sid, "select", 12, 10):
        return fail("Too many media changes or invalid media.")
    state = room.playback
    mode = data.get("mode")
    if not isinstance(mode, str) or mode not in MODES:
        return fail("Choose a valid playback mode.")
    url = data.get("url")
    video_id = youtube_id(url) if url is not None and mode == "youtube" else None
    if url is not None and not video_id:
        return fail("Enter a YouTube video URL.")
    name = data.get("fileName") if mode != "youtube" else None
    size = data.get("fileSize") if name is not None else None
    if name is not None and (
        not isinstance(name, str) or not 0 < len(name) <= 255
        or not name.lower().endswith((".mp4", ".mkv"))
        or type(size) is not int or not 0 < size <= 2**53 - 1
    ):
        return fail("Choose an MP4 or MKV video file.")
    if mode == state.mode and not (url or name):
        return {"ok": True}
    auto_play = mode == "youtube" and bool(video_id) and data.get("playing") is True
    state.select(mode, video_id=video_id, file_name=name or None, file_size=size, playing=auto_play)
    await broadcast(room, "media:state", {"playback": state.wire(), "reason": "source"})
    return {"ok": True}


@sio.on("playlist:next")
async def next_video(sid, data=None):
    room, token = member_room(sid)
    if room is None or room.host != token:
        return fail("Only the host can advance the queue.", "forbidden")
    if not isinstance(data, dict) or not allowed(sid, "select", 12, 10):
        return fail("Too many playback requests.")
    state = room.playback
    if state.mode != "youtube" or data.get("mediaVersion") != state.media_version:
        return fail("The active media has changed.", "stale")
    if room.playlist:
        entry = room.playlist.pop(0)
        state.select("youtube", video_id=entry["videoId"], playing=True)
        room.version += 1
        await broadcast(room, "room:snapshot", snapshot(room))
    elif data.get("ended") is True:
        position = number(data.get("position"), 864_000)
        state.update(position if position is not None else state.current(), False)
        await broadcast(room, "media:state", {"playback": state.wire(), "reason": "command"})
    return {"ok": True}


@sio.on("media:control")
async def control(sid, data=None):
    room, token = member_room(sid)
    if room is None or room.host != token:
        return fail("Only the host can control playback.", "forbidden")
    if not isinstance(data, dict) or not allowed(sid, "control", 24, 5):
        return fail("Too many playback commands.")
    state = room.playback
    if data.get("mediaVersion") != state.media_version:
        return fail("The active media has changed.", "stale")
    if not (state.video_id or state.file_name):
        return fail("Select media first.")
    action = data.get("action")
    position = number(data.get("position"), 864_000)
    if position is None:
        return fail("Invalid playback position.")
    if action == "heartbeat":
        state.update(position, state.playing)
        reason = "heartbeat"
    elif action == "play" or action == "pause":
        state.update(position, action == "play")
        reason = "command"
    elif action == "seek":
        state.update(position, state.playing)
        reason = "command"
    elif action == "rate":
        rate = number(data.get("rate"), 2)
        if state.mode != "youtube" or rate not in RATES:
            return fail("Unsupported playback rate.")
        state.update(position, state.playing, rate)
        reason = "command"
    else:
        return fail("Unknown playback command.")
    await broadcast(room, "media:state", {"playback": state.wire(), "reason": reason},
                    skip=sid if action == "heartbeat" else None)
    return {"ok": True}


@sio.on("rtc:signal")
async def rtc_signal(sid, data=None):
    room, _ = member_room(sid)
    if room is None or not isinstance(data, dict) or not allowed(sid, "rtc", 360, 10):
        return fail("WebRTC signaling is unavailable or rate-limited.")
    target, channel = data.get("to"), data.get("channel")
    if (channel not in ("voice", "movie") or target == sid or not isinstance(target, str)
            or not any(member.sid == target for member in room.members.values())):
        return fail("Invalid WebRTC recipient.")
    if channel == "movie":
        host_sid = room.members[room.host].sid
        if room.playback.mode != "local-stream" or host_sid not in (sid, target):
            return fail("The movie channel is unavailable.")
        if data.get("version") != room.playback.media_version:
            return fail("The movie has changed.", "stale")
    else:
        host_sid = None
    description, candidate = data.get("description"), data.get("candidate")
    payload = {"from": sid, "channel": channel, "version": room.playback.media_version if host_sid else 0}
    if isinstance(description, dict) and candidate is None:
        kind, sdp = description.get("type"), description.get("sdp")
        initiator = host_sid if host_sid else min(sid, target)
        expected = "offer" if sid == initiator else "answer"
        if kind != expected or not isinstance(sdp, str) or not 0 < len(sdp) <= 48_000:
            return fail("Invalid SDP description.")
        payload["description"] = {"type": kind, "sdp": sdp}
    elif isinstance(candidate, dict) and description is None:
        line, mid = candidate.get("candidate"), candidate.get("sdpMid")
        index, fragment = candidate.get("sdpMLineIndex"), candidate.get("usernameFragment")
        if (not isinstance(line, str) or len(line) > 2048
                or (mid is not None and (not isinstance(mid, str) or len(mid) > 64))
                or (index is not None and (type(index) is not int or not 0 <= index < 32))
                or (fragment is not None and (not isinstance(fragment, str) or len(fragment) > 256))):
            return fail("Invalid ICE candidate.")
        payload["candidate"] = {"candidate": line, "sdpMid": mid, "sdpMLineIndex": index,
                                "usernameFragment": fragment}
    else:
        return fail("Invalid WebRTC signal.")
    await sio.emit("rtc:signal", payload, to=target)
    return {"ok": True}
