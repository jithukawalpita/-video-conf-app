# Control Room — AI Video Conferencing

Self-hosted, peer-to-peer video calling (raw WebRTC, no third-party video SDK) with an
AI meeting assistant: live captions + an end-of-call summary and action-item list.

## What's actually in here

- **Multi-person video calls** — mesh WebRTC, each browser connects directly to every
  other participant (audio/video never touches your server).
- **Mute / camera on-off**
- **Screen sharing** (swaps your camera track for a screen-share track live)
- **Text chat** (relayed through the signaling server)
- **Local recording** — records *your own* mic+camera to a downloadable `.webm` file
- **Live captions** — via the browser's built-in speech recognition (Chrome/Edge only)
- **AI meeting notes** — sends the caption transcript to Gemini and returns a
  Summary / Key Points / Action Items / Decisions writeup
- A signaling server (Node + WebSocket) that only exchanges connection setup
  info and chat text — it's the "phone switchboard," not part of the call itself

## What's *not* in here (be aware before you promise "all of Zoom")

Zoom's real feature set is the product of a large team and years of infrastructure.
Some things are realistic to add incrementally (see Roadmap below); others need
fundamentally different infrastructure than a peer-to-peer app:

- **No server-side/cloud recording** — mesh WebRTC means there's no central point
  that sees every stream, so there's nothing to record centrally without an SFU.
- **No large meetings** — mesh tops out around 4-6 people before upload bandwidth
  and CPU on each participant's device become the bottleneck. Zoom's 100+ person
  meetings run through media servers (SFUs/MCUs), which is a different architecture.
- **No breakout rooms, waiting rooms, polls, virtual backgrounds** — buildable, but
  each is real feature work, not configuration.
- **No guaranteed connectivity across any network** — STUN (included) works when at
  least one side has an open NAT. Some corporate/mobile networks need a **TURN**
  server to relay traffic. For production reliability, add a TURN server — either
  self-hosted ([coturn](https://github.com/coturn/coturn)) or a managed one
  (Twilio Network Traversal Service, Cloudflare Calls, Xirsys).

## Setup

```bash
npm install
cp .env.example .env
# edit .env and add your GEMINI_API_KEY (for the AI summary feature)
# get one at https://aistudio.google.com/apikey
npm start
```

Open `http://localhost:3000` in two different browser tabs/windows (or two devices)
to test a call with yourself. Use the "Copy invite link" button to bring others in —
it appends `?room=your-room-code` to the URL.

To use over the internet (not just localhost), deploy the Node app somewhere reachable
over HTTPS (Render, Railway, Fly.io, a VPS with Caddy/Nginx for TLS, etc.) — WebRTC's
camera/mic APIs require a secure context in production.

## How it works, briefly

1. Browser A and B both open a WebSocket to `/ws` and send `{type: "join", room}`.
2. The server tells each participant who else is in the room.
3. Existing participants create an `RTCPeerConnection`, generate an SDP **offer**,
   and send it through the WebSocket to the new participant.
4. The new participant answers; both sides exchange ICE candidates the same way.
5. Once connected, audio/video/screen-share tracks flow **directly between browsers**
   — the server is out of the media path entirely.
6. Live captions run locally in each browser via the Web Speech API and are relayed
   to everyone else's caption panel as plain text.
7. "Generate summary" POSTs the accumulated transcript to your server, which calls
   the Gemini API with your key (kept server-side) and returns Markdown notes.

## Roadmap (if you want to push this closer to Zoom)

Roughly in order of effort:

1. **TURN server** — biggest reliability win for real-world use.
2. **Virtual backgrounds / background blur** — doable client-side with a
   segmentation model (e.g. MediaPipe Selfie Segmentation) composited onto a canvas
   before the track is sent.
3. **Waiting room** — a "pending" state in the signaling server before a peer is
   allowed to `join` a room, with a host-side admit/deny action.
4. **Reactions / raise hand** — trivial: another message type over the same
   WebSocket channel.
5. **Move to an SFU** (e.g. [LiveKit](https://livekit.io/), self-hosted or cloud, or
   [mediasoup](https://mediasoup.org/) if you want to run your own) — needed for
   >6 participants, and it also gives you a natural place to do **server-side
   recording** and **live AI transcription across all participants** without relying
   on each browser's own speech recognition.
6. **Persistent chat/meeting history** — add a database; currently chat and
   transcripts live only in browser memory for the session.

## Files

```
server.js          Signaling (WebSocket) + /api/summarize (Gemini proxy)
public/index.html  Join screen + call UI
public/style.css   Styling
public/app.js       WebRTC mesh, controls, captions, chat, AI notes
.env.example        Copy to .env and add your Gemini API key
```
