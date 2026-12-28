import http from "http";
import { randomUUID } from "crypto";
import express from "express";
import cors from "cors";
import { Server } from "socket.io";

const PORT = Number(process.env.PORT) || 3001;
const ALLOWED_USERS = new Set(["Sounic", "Swayam"]);
const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const MAX_CHAT_HISTORY = 100;
const MAX_CHAT_LENGTH = 500;

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const roomState = {
  videoId: "dQw4w9WgXcQ",
  status: "PAUSED",
  playbackPosition: 0,
  lastUpdatedAt: Date.now(),
  queue: []
};

const activeUsers = new Map();
const chatHistory = [];

function getCurrentPosition() {
  if (roomState.status === "PLAYING") {
    return roomState.playbackPosition + Math.max(0, (Date.now() - roomState.lastUpdatedAt) / 1000);
  }
  return roomState.playbackPosition;
}

function getPresence() {
  const online = new Set(activeUsers.values());
  return {
    Sounic: online.has("Sounic"),
    Swayam: online.has("Swayam")
  };
}

function getSyncPayload(extra = {}) {
  return {
    videoId: roomState.videoId,
    status: roomState.status,
    playbackPosition: roomState.playbackPosition,
    lastUpdatedAt: roomState.lastUpdatedAt,
    queue: roomState.queue,
    serverTime: Date.now(),
    ...extra
  };
}

function extractVideoId(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (VIDEO_ID_REGEX.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, "");
    if (host === "youtu.be") {
      const id = url.pathname.slice(1).split("/")[0];
      return VIDEO_ID_REGEX.test(id) ? id : null;
    }
    if (host.endsWith("youtube.com")) {
      const v = url.searchParams.get("v");
      if (v && VIDEO_ID_REGEX.test(v)) return v;
      const parts = url.pathname.split("/").filter(Boolean);
      const markerIndex = parts.findIndex((p) => p === "embed" || p === "shorts" || p === "live");
      if (markerIndex !== -1 && parts[markerIndex + 1] && VIDEO_ID_REGEX.test(parts[markerIndex + 1])) {
        return parts[markerIndex + 1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchVideoTitle(videoId) {
  try {
    const endpoint = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return null;
    const data = await response.json();
    return typeof data.title === "string" && data.title.trim() ? data.title.trim() : null;
  } catch {
    return null;
  }
}

function readText(node) {
  if (!node) return "";
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || "").join("");
  return "";
}

function extractJsonAfterMarker(html, marker) {
  const startMarker = html.indexOf(marker);
  if (startMarker === -1) return null;
  const startBrace = html.indexOf("{", startMarker + marker.length);
  if (startBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = startBrace; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(html.slice(startBrace, i + 1));
      }
    }
  }
  return null;
}

function collectVideoRenderers(node, output, seen) {
  if (!node || typeof node !== "object" || output.length >= 8) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectVideoRenderers(item, output, seen);
      if (output.length >= 8) return;
    }
    return;
  }
  if (node.videoRenderer) {
    const vr = node.videoRenderer;
    const videoId = vr.videoId;
    if (VIDEO_ID_REGEX.test(videoId) && !seen.has(videoId)) {
      seen.add(videoId);
      const title = readText(vr.title).trim();
      if (title) {
        const channel = readText(vr.ownerText || vr.longBylineText || vr.shortBylineText).trim();
        const duration = readText(vr.lengthText).trim() || "LIVE";
        const thumbs = vr.thumbnail?.thumbnails;
        const thumbnail =
          (Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1].url : null) ||
          `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
        output.push({ videoId, title, channel, duration, thumbnail });
      }
    }
    return;
  }
  for (const key of Object.keys(node)) {
    collectVideoRenderers(node[key], output, seen);
    if (output.length >= 8) return;
  }
}

async function searchYouTubeWithApiKey(query, apiKey) {
  const url = new URL("https://www.googleapis.com/youtube/v3/search");
  url.searchParams.set("part", "snippet");
  url.searchParams.set("type", "video");
  url.searchParams.set("maxResults", "8");
  url.searchParams.set("q", query);
  url.searchParams.set("key", apiKey);

  const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!response.ok) {
    throw new Error(`YouTube API responded with ${response.status}`);
  }
  const data = await response.json();
  if (!Array.isArray(data.items)) return [];
  return data.items
    .map((item) => {
      const videoId = item.id?.videoId;
      if (!VIDEO_ID_REGEX.test(videoId)) return null;
      return {
        videoId,
        title: item.snippet?.title || `YouTube (${videoId})`,
        channel: item.snippet?.channelTitle || "",
        duration: "",
        thumbnail:
          item.snippet?.thumbnails?.medium?.url ||
          item.snippet?.thumbnails?.default?.url ||
          `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
      };
    })
    .filter(Boolean);
}

async function searchYouTube(query) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (apiKey) {
    return searchYouTubeWithApiKey(query, apiKey);
  }
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&sp=EgIQAQ%3D%3D`;
  const response = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9"
    },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    throw new Error(`YouTube search responded with ${response.status}`);
  }
  const html = await response.text();
  const data =
    extractJsonAfterMarker(html, "var ytInitialData =") ||
    extractJsonAfterMarker(html, 'window["ytInitialData"] =');
  if (!data) {
    throw new Error("Could not parse YouTube search response");
  }
  const results = [];
  collectVideoRenderers(data, results, new Set());
  return results;
}

function sanitizePosition(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

function broadcastState(action, actor) {
  io.emit("sync_state", getSyncPayload({ action, actor }));
}

function getPartnerSocketId(senderSocketId) {
  for (const [id] of activeUsers.entries()) {
    if (id !== senderSocketId) return id;
  }
  return null;
}

function emitToPartner(senderSocketId, event, payload) {
  const partnerId = getPartnerSocketId(senderSocketId);
  if (!partnerId) return false;
  io.to(partnerId).emit(event, payload);
  return true;
}

async function getIceConfig() {
  const iceServers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" }
  ];
  let hasTurn = false;
  let turnStatus = "missing_env";

  const rawMeteredDomain = process.env.METERED_DOMAIN?.trim() || "";
  const meteredDomain = rawMeteredDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const meteredKey = process.env.METERED_API_KEY?.trim();
  if (meteredDomain && meteredKey) {
    try {
      const response = await fetch(
        `https://${meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (response.ok) {
        const list = await response.json();
        if (Array.isArray(list) && list.length > 0) {
          iceServers.push(...list);
          hasTurn = true;
          turnStatus = "metered_ok";
        } else {
          turnStatus = "metered_empty";
        }
      } else {
        turnStatus = `metered_http_${response.status}`;
      }
    } catch {
      hasTurn = false;
      turnStatus = "metered_fetch_error";
    }
  } else if (meteredDomain || meteredKey) {
    turnStatus = meteredDomain ? "missing_metered_api_key" : "missing_metered_domain";
  }

  const turnUrls = process.env.TURN_URL
    ? process.env.TURN_URL.split(",").map((u) => u.trim()).filter(Boolean)
    : [];
  if (turnUrls.length > 0) {
    const entry = { urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls };
    const turnUser = process.env.TURN_USERNAME?.trim();
    const turnCred = process.env.TURN_CREDENTIAL?.trim();
    if (turnUser) entry.username = turnUser;
    if (turnCred) entry.credential = turnCred;
    iceServers.push(entry);
    hasTurn = true;
    turnStatus = "turn_url_ok";
  }

  return { iceServers, hasTurn, turnStatus };
}

function playNextFromQueue(actor) {
  if (roomState.queue.length === 0) {
    roomState.status = "PAUSED";
    roomState.playbackPosition = getCurrentPosition();
    roomState.lastUpdatedAt = Date.now();
    broadcastState("pause", actor);
    return;
  }
  const next = roomState.queue.shift();
  roomState.videoId = next.videoId;
  roomState.playbackPosition = 0;
  roomState.status = "PLAYING";
  roomState.lastUpdatedAt = Date.now();
  broadcastState("change_video", actor);
}

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "syncmusic-server" });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    users: getPresence(),
    videoId: roomState.videoId,
    status: roomState.status
  });
});

app.get("/api/search", async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (!query) {
    res.status(400).json({ error: "Search query is required." });
    return;
  }
  try {
    const results = await searchYouTube(query);
    res.json({ results });
  } catch (err) {
    res.status(502).json({ error: err?.message || "Search failed." });
  }
});

app.get("/api/ice-servers", async (_req, res) => {
  const config = await getIceConfig();
  res.json(config);
});

io.on("connection", (socket) => {
  socket.emit("sync_state", getSyncPayload());
  socket.emit("presence", getPresence());
  socket.emit("chat_history", chatHistory);

  socket.on("time_sync", (clientSentAt, callback) => {
    if (typeof callback === "function") {
      callback({
        clientSentAt,
        serverTime: Date.now()
      });
    }
  });

  socket.on("join", (payload = {}, callback) => {
    const name = typeof payload.name === "string" ? payload.name.trim() : "";
    if (!ALLOWED_USERS.has(name)) {
      const error = { ok: false, message: "Only Sounic or Swayam can join." };
      if (typeof callback === "function") callback(error);
      socket.emit("join_error", error);
      return;
    }

    const existingSocketId = [...activeUsers.entries()].find(
      ([id, userName]) => userName === name && id !== socket.id
    )?.[0];

    if (existingSocketId) {
      const error = { ok: false, message: `${name} is already connected.` };
      if (typeof callback === "function") callback(error);
      socket.emit("join_error", error);
      return;
    }

    activeUsers.set(socket.id, name);
    const result = { ok: true, name };
    if (typeof callback === "function") callback(result);
    socket.emit("joined", result);
    socket.emit("sync_state", getSyncPayload());
    socket.emit("chat_history", chatHistory);
    io.emit("presence", getPresence());
  });

  socket.on("leave", () => {
    const actor = activeUsers.get(socket.id);
    if (activeUsers.delete(socket.id)) {
      socket.broadcast.emit("chat_typing", { user: actor, isTyping: false });
      socket.broadcast.emit("call_end", { from: actor });
      io.emit("presence", getPresence());
    }
  });

  socket.on("play", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const position = sanitizePosition(payload.position);
    roomState.playbackPosition = position !== null ? position : getCurrentPosition();
    roomState.status = "PLAYING";
    roomState.lastUpdatedAt = Date.now();
    broadcastState("play", actor);
  });

  socket.on("pause", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const position = sanitizePosition(payload.position);
    roomState.playbackPosition = position !== null ? position : getCurrentPosition();
    roomState.status = "PAUSED";
    roomState.lastUpdatedAt = Date.now();
    broadcastState("pause", actor);
  });

  socket.on("seek", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const position = sanitizePosition(payload.position);
    if (position === null) return;
    roomState.playbackPosition = position;
    roomState.lastUpdatedAt = Date.now();
    broadcastState("seek", actor);
  });

  socket.on("change_video", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const videoId = extractVideoId(payload.videoId);
    if (!videoId) return;
    roomState.videoId = videoId;
    roomState.playbackPosition = 0;
    roomState.status = "PLAYING";
    roomState.lastUpdatedAt = Date.now();
    broadcastState("change_video", actor);
  });

  socket.on("queue_add", async (payload = {}, callback) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) {
      if (typeof callback === "function") callback({ ok: false, message: "Join first." });
      return;
    }
    const videoId = extractVideoId(payload.videoId);
    if (!videoId) {
      if (typeof callback === "function") callback({ ok: false, message: "Invalid YouTube URL or ID." });
      return;
    }
    const providedTitle = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : null;
    const title = providedTitle || (await fetchVideoTitle(videoId)) || `YouTube (${videoId})`;
    const channel = typeof payload.channel === "string" ? payload.channel.trim() : "";
    const duration = typeof payload.duration === "string" ? payload.duration.trim() : "";
    const item = { id: randomUUID(), videoId, title, channel, duration };
    roomState.queue.push(item);
    io.emit("queue_updated", { queue: roomState.queue, action: "queue_add", actor, title });
    if (typeof callback === "function") callback({ ok: true, item });
  });

  socket.on("queue_remove", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const index = Number.isInteger(payload.index) ? payload.index : -1;
    if (index < 0 || index >= roomState.queue.length) return;
    roomState.queue.splice(index, 1);
    io.emit("queue_updated", { queue: roomState.queue, action: "queue_remove", actor });
  });

  socket.on("queue_reorder", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const fromIndex = Number.isInteger(payload.fromIndex) ? payload.fromIndex : -1;
    const toIndex = Number.isInteger(payload.toIndex) ? payload.toIndex : -1;
    const len = roomState.queue.length;
    if (fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len || fromIndex === toIndex) {
      return;
    }
    const [moved] = roomState.queue.splice(fromIndex, 1);
    roomState.queue.splice(toIndex, 0, moved);
    io.emit("queue_updated", { queue: roomState.queue, action: "queue_reorder", actor });
  });

  socket.on("queue_play_item", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const index = Number.isInteger(payload.index) ? payload.index : -1;
    if (index < 0 || index >= roomState.queue.length) return;
    const [item] = roomState.queue.splice(index, 1);
    roomState.videoId = item.videoId;
    roomState.playbackPosition = 0;
    roomState.status = "PLAYING";
    roomState.lastUpdatedAt = Date.now();
    broadcastState("change_video", actor);
  });

  socket.on("queue_play_next", () => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    playNextFromQueue(actor);
  });

  socket.on("video_ended", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    if (payload.videoId !== roomState.videoId) return;
    if (roomState.queue.length > 0) {
      playNextFromQueue(actor);
    } else {
      roomState.status = "PAUSED";
      roomState.playbackPosition = 0;
      roomState.lastUpdatedAt = Date.now();
      broadcastState("pause", actor);
    }
  });

  socket.on("request_sync", () => {
    socket.emit("sync_state", getSyncPayload());
  });

  socket.on("chat_message", (payload = {}, callback) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) {
      if (typeof callback === "function") callback({ ok: false, message: "Join first." });
      return;
    }
    const rawText = typeof payload.text === "string" ? payload.text.trim() : "";
    if (!rawText) {
      if (typeof callback === "function") callback({ ok: false, message: "Message cannot be empty." });
      return;
    }
    const text = rawText.slice(0, MAX_CHAT_LENGTH);
    const message = {
      id: randomUUID(),
      sender: actor,
      text,
      timestamp: Date.now()
    };
    chatHistory.push(message);
    if (chatHistory.length > MAX_CHAT_HISTORY) {
      chatHistory.shift();
    }
    io.emit("chat_message", message);
    socket.broadcast.emit("chat_typing", { user: actor, isTyping: false });
    if (typeof callback === "function") callback({ ok: true, message });
  });

  socket.on("chat_typing", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    socket.broadcast.emit("chat_typing", {
      user: actor,
      isTyping: Boolean(payload.isTyping)
    });
  });

  socket.on("call_request", (payload = {}, callback) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) {
      if (typeof callback === "function") callback({ ok: false, message: "Join first." });
      return;
    }
    const delivered = emitToPartner(socket.id, "call_request", {
      from: actor,
      video: Boolean(payload.video)
    });
    if (!delivered) {
      const error = { ok: false, message: "Partner is offline." };
      if (typeof callback === "function") callback(error);
      socket.emit("call_unavailable", error);
      return;
    }
    if (typeof callback === "function") callback({ ok: true });
  });

  socket.on("call_accept", () => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    emitToPartner(socket.id, "call_accept", { from: actor });
  });

  socket.on("call_decline", () => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    emitToPartner(socket.id, "call_decline", { from: actor });
  });

  socket.on("call_end", () => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    emitToPartner(socket.id, "call_end", { from: actor });
  });

  socket.on("call_media_state", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    emitToPartner(socket.id, "call_media_state", {
      from: actor,
      micMuted: Boolean(payload.micMuted),
      camOff: Boolean(payload.camOff)
    });
  });

  socket.on("webrtc_offer", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor || !payload.sdp) return;
    emitToPartner(socket.id, "webrtc_offer", {
      from: actor,
      sdp: payload.sdp
    });
  });

  socket.on("webrtc_answer", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor || !payload.sdp) return;
    emitToPartner(socket.id, "webrtc_answer", {
      from: actor,
      sdp: payload.sdp
    });
  });

  socket.on("webrtc_ice", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor || !payload.candidate) return;
    emitToPartner(socket.id, "webrtc_ice", {
      from: actor,
      candidate: payload.candidate
    });
  });

  socket.on("disconnect", () => {
    const actor = activeUsers.get(socket.id);
    if (activeUsers.delete(socket.id)) {
      socket.broadcast.emit("chat_typing", { user: actor, isTyping: false });
      socket.broadcast.emit("call_end", { from: actor });
      io.emit("presence", getPresence());
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`SyncMusic server listening on 0.0.0.0:${PORT}`);
});
