// BLANK GAME2 PvP relay server (Node + ws)
// Relay only: room create/join, party/settings/action forwarding, disconnect notice.
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const rooms = new Map(); // code -> { host, guest, settings, hostParty, seed }

function makeCode() {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  do {
    code = "";
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("BLANK GAME2 PvP relay OK\n");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.pvpCode = null;
  ws.pvpRole = null;

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "create") {
      const code = makeCode();
      rooms.set(code, {
        host: ws,
        guest: null,
        settings: msg.settings || { level: 120, lb: 0, equip: false },
        hostParty: msg.party || [],
        seed: Math.floor(Math.random() * 2000000000),
      });
      ws.pvpCode = code;
      ws.pvpRole = "host";
      send(ws, { type: "created", code, settings: rooms.get(code).settings });
      return;
    }

    if (msg.type === "join") {
      const code = String(msg.code || "").toUpperCase();
      const room = rooms.get(code);
      if (!room) { send(ws, { type: "error", message: "部屋が見つかりません" }); return; }
      if (room.guest) { send(ws, { type: "error", message: "部屋は満員です" }); return; }
      room.guest = ws;
      ws.pvpCode = code;
      ws.pvpRole = "guest";
      send(ws, {
        type: "joined",
        code,
        settings: room.settings,
        opponent_party: room.hostParty,
        battle_seed: room.seed,
      });
      send(room.host, {
        type: "guest_joined",
        opponent_party: msg.party || [],
        battle_seed: room.seed,
      });
      return;
    }

    if (msg.type === "action") {
      const room = rooms.get(ws.pvpCode);
      if (!room) return;
      const other = (ws.pvpRole === "host") ? room.guest : room.host;
      send(other, msg);
      return;
    }

    if (msg.type === "leave") {
      ws.close();
    }
  });

  ws.on("close", () => {
    const room = rooms.get(ws.pvpCode);
    if (!room) return;
    const other = (ws.pvpRole === "host") ? room.guest : room.host;
    send(other, { type: "opponent_left" });
    rooms.delete(ws.pvpCode);
  });
});

server.listen(PORT, () => {
  console.log("PvP relay listening on " + PORT);
});
