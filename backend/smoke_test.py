"""Run against a local Watch Party server with requirements-dev.txt installed."""

import asyncio
import os
import re
from contextlib import AsyncExitStack

import aiohttp
import socketio

SERVER = os.getenv("WP_TEST_URL", "http://localhost:8000")


async def event(client: socketio.AsyncClient, name: str, queue: asyncio.Queue) -> None:
    client.on(name, queue.put_nowait)


async def call(client: socketio.AsyncClient, event_name: str, **data) -> dict:
    return await client.call(event_name, data, timeout=3)


async def receive(queue: asyncio.Queue, match=lambda _: True):
    async with asyncio.timeout(3):
        while True:
            payload = await queue.get()
            if match(payload):
                return payload


async def main() -> None:
    async with aiohttp.ClientSession() as session:
        async with session.get(f"{SERVER}/health", headers={"Origin": "http://localhost:4200"}) as response:
            assert response.status == 200
            assert await response.json() == {"status": "ok"}
            assert response.headers["Access-Control-Allow-Origin"] == "http://localhost:4200"
        async with session.get(f"{SERVER}/socket.io/?EIO=4&transport=polling",
                               headers={"Origin": "https://unlisted.example"}) as response:
            assert response.status == 400

    async with AsyncExitStack() as stack:
        async def client(transport="websocket"):
            peer = socketio.AsyncClient(reconnection=False)
            await peer.connect(SERVER, transports=[transport])
            stack.push_async_callback(peer.disconnect)
            return peer

        host, guest, outsider = await client(), await client(), await client()
        chats, snapshots, rtc, media = (asyncio.Queue() for _ in range(4))
        await event(host, "chat:message", chats)
        await event(guest, "room:snapshot", snapshots)
        await event(guest, "rtc:signal", rtc)
        await event(guest, "media:state", media)
        created = await call(host, "room:create", name="Host")
        assert created["ok"]
        code, token = created["room"]["code"], created["token"]
        assert re.fullmatch(r"WP-[A-Z2-9]{4}", code)
        joined = await call(guest, "room:join", name="Guest", code=code.lower().replace("-", ""))
        assert joined["ok"] and len(joined["room"]["participants"]) == 2
        guest_id = guest.get_sid()
        assert (await call(guest, "media:select", mode="local-sync"))["code"] == "forbidden"
        assert (await call(guest, "media:control", action="play", position=0))["code"] == "forbidden"

        assert (await call(guest, "chat:send", text="<b>hello</b>"))["ok"]
        assert (await receive(chats))["text"] == "<b>hello</b>"
        assert (await call(guest, "playlist:add", url="https://youtube.com.example/watch?v=M7lc1UVf-VE"))["ok"] is False
        assert (await call(guest, "playlist:add", url="https://youtu.be/M7lc1UVf-VE"))["ok"]
        assert (await call(host, "media:select", mode="youtube",
                           url="https://www.youtube.com/shorts/jfKfPfyJRdk"))["ok"]
        selected = (await receive(media))["playback"]
        version = selected["mediaVersion"]
        assert selected["videoId"] == "jfKfPfyJRdk"
        assert (await call(host, "media:control", action="rate", position=5, rate=1.25, mediaVersion=version))["ok"]
        assert (await call(host, "media:control", action="play", position=5, mediaVersion=version))["ok"]
        assert (await call(host, "media:control", action="heartbeat", position=8, mediaVersion=version))["ok"]
        tick = await receive(media, lambda item: item["reason"] == "heartbeat")
        assert tick["playback"]["position"] >= 8 and tick["playback"]["rate"] == 1.25
        assert (await call(host, "playlist:next", mediaVersion=version, ended=True))["ok"]
        next_room = await receive(snapshots)
        assert next_room["playback"]["videoId"] == "M7lc1UVf-VE" and next_room["playback"]["playing"]
        assert (await call(host, "media:control", action="seek", position=12, mediaVersion=version))["code"] == "stale"
        assert (await call(guest, "room:resync"))["playback"]["mediaVersion"] > version

        assert (await call(outsider, "room:create", name="Other room"))["ok"]
        assert (await call(outsider, "rtc:signal", to=guest_id, channel="voice",
                           candidate={"candidate": "candidate:test"}))["ok"] is False
        assert (await call(host, "media:select", mode="local-stream", fileName="movie.mp4", fileSize=12345))["ok"]
        stream = await receive(media, lambda item: item["playback"]["mode"] == "local-stream")
        stream_version = stream["playback"]["mediaVersion"]
        assert (await call(host, "rtc:signal", to=guest_id, channel="movie", version=stream_version,
                           description={"type": "offer", "sdp": "v=0\r\n"}))["ok"]
        offer = await receive(rtc)
        assert offer["from"] == host.get_sid() and offer["description"]["type"] == "offer"
        assert (await call(host, "rtc:signal", to=guest_id, channel="movie", version=version,
                           candidate={"candidate": "candidate:test"}))["code"] == "stale"
        await host.disconnect()
        disconnected = await receive(snapshots, lambda room: any(not p["online"] for p in room["participants"]))
        assert not disconnected["playback"]["playing"]
        replacement = await client()
        restored = await call(replacement, "room:join", code=code, token=token)
        assert restored["ok"] and restored["room"]["hostId"] == replacement.get_sid()
        assert (await call(replacement, "room:leave"))["ok"]
        promoted = await receive(snapshots, lambda room: room["hostId"] == guest_id)
        assert promoted["playback"]["fileName"] is None
        assert (await call(guest, "room:leave"))["ok"]
        assert (await call(replacement, "room:join", code=code, name="Late"))["code"] == "missing"
        assert (await call(outsider, "room:leave"))["ok"]

    print("PASS: health, CORS, roles, permissions, chat, queue, playback, RTC isolation, reconnect and host transfer")


if __name__ == "__main__":
    asyncio.run(main())
