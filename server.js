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
  mode: "youtube",
  videoId: "dQw4w9WgXcQ",
  embedUrl: null,
  embedTitle: "",
  status: "PAUSED",
  playbackPosition: 0,
  lastUpdatedAt: Date.now(),
  queue: [],
  movieUrl: "",
  isPlaying: false,
  currentTime: 0,
  updatedAt: Date.now()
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

function getMovieCurrentTime() {
  if (roomState.isPlaying) {
    return roomState.currentTime + Math.max(0, (Date.now() - roomState.updatedAt) / 1000);
  }
  return roomState.currentTime;
}

function getMoviePayload(extra = {}) {
  return {
    mode: roomState.mode,
    movieUrl: roomState.movieUrl,
    isPlaying: roomState.isPlaying,
    currentTime: roomState.currentTime,
    updatedAt: roomState.updatedAt,
    serverTime: Date.now(),
    ...extra
  };
}

function sanitizeHttpUrl(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function getSyncPayload(extra = {}) {
  return {
    mode: roomState.mode,
    videoId: roomState.videoId,
    embedUrl: roomState.embedUrl,
    embedTitle: roomState.embedTitle,
    status: roomState.status,
    playbackPosition: roomState.playbackPosition,
    lastUpdatedAt: roomState.lastUpdatedAt,
    queue: roomState.queue,
    movieUrl: roomState.movieUrl,
    isPlaying: roomState.isPlaying,
    currentTime: roomState.currentTime,
    updatedAt: roomState.updatedAt,
    serverTime: Date.now(),
    ...extra
  };
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function parseEmbedInput(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  let candidateUrl = trimmed;
  let title = "";

  if (/<iframe\b/i.test(trimmed)) {
    const srcMatch = trimmed.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!srcMatch) return null;
    candidateUrl = decodeHtmlEntities((srcMatch[1] || srcMatch[2] || srcMatch[3] || "").trim());
    const titleMatch = trimmed.match(/\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    if (titleMatch) {
      title = decodeHtmlEntities((titleMatch[1] || titleMatch[2] || "").trim());
    }
  }

  const ytId = extractVideoId(candidateUrl);
  if (ytId) {
    return { mode: "youtube", videoId: ytId, title };
  }

  let parsed;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    let vimeoId = "";
    let privacyHash = parsed.searchParams.get("h") || "";

    if (host === "player.vimeo.com" && parts[0] === "video" && /^\d+$/.test(parts[1] || "")) {
      vimeoId = parts[1];
    } else if (/^\d+$/.test(parts[0] || "")) {
      vimeoId = parts[0];
      if (!privacyHash && parts[1] && /^[a-zA-Z0-9]+$/.test(parts[1])) {
        privacyHash = parts[1];
      }
    }

    if (vimeoId) {
      const playerUrl = new URL(`https://player.vimeo.com/video/${vimeoId}`);
      if (privacyHash) playerUrl.searchParams.set("h", privacyHash);
      playerUrl.searchParams.set("title", "0");
      playerUrl.searchParams.set("byline", "0");
      playerUrl.searchParams.set("portrait", "0");
      playerUrl.searchParams.set("autopause", "0");
      return { mode: "vimeo", embedUrl: playerUrl.toString(), vimeoId, title };
    }
  }

  return { mode: "embed", embedUrl: parsed.toString(), title };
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

function getIceConfig() {
  const stunOnly = [{ urls: "stun:stun.relay.metered.ca:80" }];
  const username = process.env.TURN_USERNAME?.trim();
  const credential = process.env.TURN_CREDENTIAL?.trim();

  if (!username || !credential) {
    console.warn("TURN_USERNAME or TURN_CREDENTIAL missing; falling back to STUN only.");
    return { iceServers: stunOnly, hasTurn: false };
  }

  return {
    iceServers: [
      { urls: "stun:stun.relay.metered.ca:80" },
      { urls: "turn:global.relay.metered.ca:80", username, credential },
      { urls: "turn:global.relay.metered.ca:80?transport=tcp", username, credential },
      { urls: "turn:global.relay.metered.ca:443", username, credential },
      { urls: "turns:global.relay.metered.ca:443?transport=tcp", username, credential }
    ],
    hasTurn: true
  };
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
  roomState.mode = "youtube";
  roomState.videoId = next.videoId;
  roomState.embedUrl = null;
  roomState.embedTitle = "";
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

app.get("/api/ice-servers", (_req, res) => {
  res.json(getIceConfig());
});

io.on("connection", (socket) => {
  socket.emit("sync_state", getSyncPayload());
  socket.emit("movie:state", getMoviePayload());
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
    socket.emit("movie:state", getMoviePayload());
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
    roomState.mode = "youtube";
    roomState.videoId = videoId;
    roomState.embedUrl = null;
    roomState.embedTitle = "";
    roomState.playbackPosition = 0;
    roomState.status = "PLAYING";
    roomState.lastUpdatedAt = Date.now();
    broadcastState("change_video", actor);
  });

  socket.on("change_embed", (payload = {}, callback) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) {
      if (typeof callback === "function") callback({ ok: false, message: "Join first." });
      return;
    }
    const parsed = parseEmbedInput(payload.input || payload.url);
    if (!parsed) {
      if (typeof callback === "function") {
        callback({ ok: false, message: "Paste a valid HTTPS URL, Vimeo link, or iframe embed code." });
      }
      return;
    }

    if (parsed.mode === "youtube") {
      roomState.mode = "youtube";
      roomState.videoId = parsed.videoId;
      roomState.embedUrl = null;
      roomState.embedTitle = "";
      roomState.playbackPosition = 0;
      roomState.status = "PLAYING";
      roomState.lastUpdatedAt = Date.now();
      broadcastState("change_video", actor);
      if (typeof callback === "function") callback({ ok: true, mode: "youtube" });
      return;
    }

    const customTitle = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "";
    roomState.mode = parsed.mode;
    roomState.embedUrl = parsed.embedUrl;
    roomState.embedTitle = customTitle || parsed.title || "";
    roomState.playbackPosition = 0;
    roomState.status = parsed.mode === "vimeo" ? "PLAYING" : "PAUSED";
    roomState.lastUpdatedAt = Date.now();
    broadcastState("change_embed", actor);
    if (typeof callback === "function") {
      callback({ ok: true, mode: parsed.mode, embedUrl: parsed.embedUrl });
    }
  });

  socket.on("sync_countdown", () => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    io.emit("sync_countdown", {
      startAt: Date.now() + 3200,
      actor
    });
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
    roomState.mode = "youtube";
    roomState.videoId = item.videoId;
    roomState.embedUrl = null;
    roomState.embedTitle = "";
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
    if (roomState.mode === "youtube" && payload.videoId !== roomState.videoId) return;
    if (roomState.mode === "vimeo" && payload.embedUrl !== roomState.embedUrl) return;
    if (roomState.mode === "embed") return;
    if (roomState.mode === "youtube" && roomState.queue.length > 0) {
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
    socket.emit("movie:state", getMoviePayload());
  });

  socket.on("movie:setMode", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const nextMode = payload.mode === "movie" ? "movie" : "youtube";
    if (nextMode === "movie") {
      roomState.playbackPosition = getCurrentPosition();
      roomState.status = "PAUSED";
      roomState.lastUpdatedAt = Date.now();
    } else {
      roomState.currentTime = getMovieCurrentTime();
      roomState.isPlaying = false;
      roomState.updatedAt = Date.now();
    }
    roomState.mode = nextMode;
    broadcastState("mode_change", actor);
    io.emit("movie:state", getMoviePayload({ action: "mode", actor }));
  });

  socket.on("movie:setUrl", (payload = {}, callback) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) {
      if (typeof callback === "function") callback({ ok: false, message: "Join first." });
      return;
    }
    const cleanUrl = sanitizeHttpUrl(payload.movieUrl || payload.url);
    if (!cleanUrl) {
      if (typeof callback === "function") {
        callback({ ok: false, message: "Enter a valid HTTP/HTTPS stream URL." });
      }
      return;
    }
    roomState.playbackPosition = getCurrentPosition();
    roomState.status = "PAUSED";
    roomState.lastUpdatedAt = Date.now();
    roomState.mode = "movie";
    roomState.movieUrl = cleanUrl;
    roomState.isPlaying = false;
    roomState.currentTime = 0;
    roomState.updatedAt = Date.now();
    broadcastState("movie_url", actor);
    io.emit("movie:state", getMoviePayload({ action: "setUrl", actor }));
    if (typeof callback === "function") callback({ ok: true, movieUrl: cleanUrl });
  });

  socket.on("movie:play", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const position = sanitizePosition(payload.currentTime);
    roomState.mode = "movie";
    roomState.currentTime = position !== null ? position : getMovieCurrentTime();
    roomState.isPlaying = true;
    roomState.updatedAt = Date.now();
    socket.broadcast.emit("movie:state", getMoviePayload({ action: "play", actor }));
  });

  socket.on("movie:pause", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const position = sanitizePosition(payload.currentTime);
    roomState.currentTime = position !== null ? position : getMovieCurrentTime();
    roomState.isPlaying = false;
    roomState.updatedAt = Date.now();
    socket.broadcast.emit("movie:state", getMoviePayload({ action: "pause", actor }));
  });

  socket.on("movie:seek", (payload = {}) => {
    const actor = activeUsers.get(socket.id) || null;
    if (!actor) return;
    const position = sanitizePosition(payload.currentTime);
    if (position === null) return;
    roomState.currentTime = position;
    roomState.updatedAt = Date.now();
    socket.broadcast.emit("movie:state", getMoviePayload({ action: "seek", actor }));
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
