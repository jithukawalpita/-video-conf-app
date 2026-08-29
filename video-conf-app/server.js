// server.js
// Signaling server for WebRTC (mesh topology) + AI meeting-assistant endpoint.
//
// Responsibilities:
//   1. Serve the static frontend (public/).
//   2. Relay WebRTC signaling messages (join / offer / answer / ice-candidate / chat / leave)
//      between browsers over WebSocket. The server never touches audio/video —
//      that travels peer-to-peer once connections are established.
//   3. Proxy meeting transcripts to the Anthropic API to generate a summary,
//      so the API key never has to live in browser code.

require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// rooms: Map<roomId, Map<clientId, ws>>
const rooms = new Map();

function getRoom(roomId) {
  if (!rooms.has(roomId)) rooms.set(roomId, new Map());
  return rooms.get(roomId);
}

function broadcastPresence(roomId) {
  const room = getRoom(roomId);
  const ids = [...room.keys()];
  for (const [id, ws] of room) {
    send(ws, { type: 'peers', peers: ids.filter((x) => x !== id) });
  }
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

wss.on('connection', (ws) => {
  let currentRoom = null;
  let clientId = null;
  let displayName = 'Guest';

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'join': {
        currentRoom = msg.room;
        clientId = crypto.randomUUID();
        displayName = (msg.name || 'Guest').slice(0, 40);
        const room = getRoom(currentRoom);
        room.set(clientId, ws);
        ws.__meta = { clientId, displayName, room: currentRoom };

        send(ws, { type: 'joined', clientId, peers: [...room.keys()].filter((id) => id !== clientId) });

        // tell existing peers about the new one (they'll initiate the offer)
        for (const [id, peerWs] of room) {
          if (id !== clientId) send(peerWs, { type: 'peer-joined', clientId, name: displayName });
        }
        break;
      }

      case 'signal': {
        // relay offer/answer/ice-candidate to a specific peer in the same room
        const room = getRoom(currentRoom);
        const target = room.get(msg.to);
        if (target) {
          send(target, { type: 'signal', from: clientId, name: displayName, data: msg.data });
        }
        break;
      }

      case 'chat': {
        const room = getRoom(currentRoom);
        for (const [id, peerWs] of room) {
          send(peerWs, { type: 'chat', from: clientId, name: displayName, text: msg.text, ts: Date.now() });
        }
        break;
      }

      case 'transcript-line': {
        // relayed so every participant's assistant panel can (optionally) see
        // captions from other participants too
        const room = getRoom(currentRoom);
        for (const [id, peerWs] of room) {
          if (id !== clientId) {
            send(peerWs, { type: 'transcript-line', from: clientId, name: displayName, text: msg.text, ts: Date.now() });
          }
        }
        break;
      }

      case 'reaction': {
        const room = getRoom(currentRoom);
        for (const [id, peerWs] of room) {
          if (id !== clientId) send(peerWs, { type: 'reaction', from: clientId, emoji: msg.emoji });
        }
        break;
      }

      case 'hand': {
        const room = getRoom(currentRoom);
        for (const [id, peerWs] of room) {
          if (id !== clientId) send(peerWs, { type: 'hand', from: clientId, on: !!msg.on });
        }
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (!currentRoom || !clientId) return;
    const room = getRoom(currentRoom);
    room.delete(clientId);
    for (const [, peerWs] of room) {
      send(peerWs, { type: 'peer-left', clientId });
    }
    if (room.size === 0) rooms.delete(currentRoom);
  });
});

// ---- AI meeting assistant: summarize a transcript into notes + action items ----
// Uses Google's Gemini API. Get a key at https://aistudio.google.com/apikey
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

app.post('/api/summarize', async (req, res) => {
  const { transcript } = req.body || {};
  if (!transcript || typeof transcript !== 'string' || !transcript.trim()) {
    return res.status(400).json({ error: 'transcript (string) is required' });
  }
  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ error: 'Server is missing GEMINI_API_KEY. See .env.example.' });
  }

  const systemInstruction =
    'You are a meeting assistant. Given a raw, possibly messy live-caption transcript ' +
    '(speaker labels may be imperfect), produce concise Markdown notes with these sections: ' +
    '"## Summary" (3-6 sentences), "## Key Points" (bullets), "## Action Items" (bullets, ' +
    '"- [ ] task — owner if known"), and "## Decisions" (bullets, omit section if none). ' +
    'Do not invent details that are not supported by the transcript.';

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: `Transcript:\n\n${transcript}` }] }],
        generationConfig: { maxOutputTokens: 1200 },
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      return res.status(502).json({ error: `Gemini API error: ${errText}` });
    }

    const data = await response.json();
    const text = (data.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join('\n');

    if (!text) {
      return res.status(502).json({ error: 'Gemini returned no text (it may have blocked the response).' });
    }

    res.json({ notes: text });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Video conferencing server running at http://localhost:${PORT}`);
});
