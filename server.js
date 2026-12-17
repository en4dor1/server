// BLANK GAME2 PvP relay server (Node + ws)
// Relay only: room create/join, lobby, party/settings/action forwarding,
// disconnect notice. The server never interprets party/settings/profile.
//
// Protocol 13 (1v1 / 2v2):
//   Slots: 0=A1 (host), 1=A2, 2=B1, 3=B2. 1v1 uses slots 0 and 1.
//   A character's canonical index is slot * 4 + party position (0-15).
//   create       { type:"create", mode:"1v1"|"2v2", settings, party, profile, protocol:13 }
//   join         { type:"join", code, party, profile, protocol:13 }
//                  -> the server assigns the lowest empty slot.
//   lobby        { type:"lobby", code, mode, settings, protocol, your_slot,
//                  slots:[{ filled, profile, party }] }   (2 or 4 entries)
//                  Broadcast to everyone on create/join/slot_request.
//                  your_slot is per-recipient so each client knows its slot.
//   slot_request { type:"slot_request", slot }  move to an empty slot
//                  (host stays in slot 0); result is a lobby broadcast.
//   start        { type:"start" }  host only, room must be full.
//                  -> everyone gets { type:"start", code, mode, settings,
//                     seed, battle_seed, protocol, your_slot,
//                     slots:[{ party, profile }] } (your_slot per recipient)
//   action       { type:"action", ... } forwarded to everyone except the
//                  sender, with from_slot added. Surrender rides this path:
//                  { type:"action", surrender:true, battle_seed } needs no
//                  extra server handling (protocol 13).
//   opponent_left { type:"opponent_left", slot } to everyone remaining when
//                  someone disconnects; the room is deleted.
//
// Legacy 1v1 compatibility:
//   Old clients send create/join with no mode and no protocol field
//   (version lives in settings.ver / party[0].pvp_ver) and expect the
//   battle to start immediately on join. Two legacy clients therefore keep
//   the old exchange exactly:
//     host  <- { type:"created", code, settings }
//     guest <- { type:"joined", code, settings, opponent_party, battle_seed }
//     host  <- { type:"guest_joined", opponent_party, battle_seed }
//   Mixing a legacy client with a protocol-13 client is rejected with an
//   error instead of half-starting a battle (all players must be on the
//   same protocol version).
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const PROTOCOL = 13;
const rooms = new Map(); // code -> room

// room = {
//   code, mode: "1v1"|"2v2", legacy: bool, settings, seed, started,
//   slots: [ { ws, party, profile } | null, ... ]  // length 2 or 4
// }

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

function sendError(ws, message) {
  send(ws, { type: "error", message });
}

// Effective protocol version of a create/join message. New clients send
// `protocol`; legacy clients only carry it in settings.ver / party pvp_ver.
function msgProtocol(msg) {
  if (typeof msg.protocol === "number") return msg.protocol;
  if (msg.settings && typeof msg.settings.ver === "number") return msg.settings.ver;
  if (Array.isArray(msg.party) && msg.party.length > 0
      && msg.party[0] && typeof msg.party[0].pvp_ver === "number") {
    return msg.party[0].pvp_ver;
  }
  return null;
}

// Profile is opaque to the server. Legacy clients embed name/icon in the
// party entries, so synthesize the same shape for them.
function msgProfile(msg) {
  if (msg.profile && typeof msg.profile === "object") return msg.profile;
  const first = (Array.isArray(msg.party) && msg.party.length > 0) ? msg.party[0] : null;
  if (first && (typeof first.pvp_name === "string" || typeof first.pvp_icon === "string")) {
    return { name: first.pvp_name || "", icon: first.pvp_icon || "" };
  }
  return { name: "", icon: "" };
}

function slotCount(mode) {
  return mode === "2v2" ? 4 : 2;
}

function publicSlots(room) {
  return room.slots.map((s) => (s
    ? { filled: true, profile: s.profile, party: s.party }
    : { filled: false, profile: null, party: null }));
}

function broadcastLobby(room) {
  const slots = publicSlots(room);
  room.slots.forEach((s, i) => {
    if (!s) return;
    send(s.ws, {
      type: "lobby",
      code: room.code,
      mode: room.mode,
      settings: room.settings,
      protocol: PROTOCOL,
      your_slot: i,
      slots,
    });
  });
}

function roomIsFull(room) {
  return room.slots.every((s) => s !== null);
}

// Remove ws from its room (if any), notify the rest and delete the room.
// Used for both disconnects and abandoning a room via a new create/join.
function leaveRoom(ws) {
  const code = ws.pvpCode;
  const slot = ws.pvpSlot;
  ws.pvpCode = null;
  ws.pvpSlot = null;
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;
  // Only the current occupant of the slot may tear the room down.
  if (slot === null || !room.slots[slot] || room.slots[slot].ws !== ws) return;
  rooms.delete(code);
  room.slots.forEach((s, i) => {
    if (s && i !== slot) {
      s.ws.pvpCode = null;
      s.ws.pvpSlot = null;
      send(s.ws, { type: "opponent_left", slot });
    }
  });
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("BLANK GAME2 PvP relay OK (protocol " + PROTOCOL + ")\n");
});

const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });

wss.on("connection", (ws) => {
  ws.pvpCode = null;
  ws.pvpSlot = null;
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "create") {
      const mode = (msg.mode === "2v2") ? "2v2" : "1v1";
      // Legacy clients send neither mode nor protocol.
      const legacy = msg.mode === undefined && msg.protocol === undefined;
      const protocol = msgProtocol(msg);
      if (!legacy && protocol !== null && protocol !== PROTOCOL) {
        sendError(ws, "相手とバージョンが違います。両方とも最新版に差し替えてください");
        return;
      }
      leaveRoom(ws);
      const code = makeCode();
      const room = {
        code,
        mode,
        legacy,
        settings: msg.settings || { level: 120, lb: 0, equip: false },
        seed: Math.floor(Math.random() * 2000000000),
        started: false,
        slots: new Array(slotCount(mode)).fill(null),
      };
      room.slots[0] = {
        ws,
        party: Array.isArray(msg.party) ? msg.party : [],
        profile: msgProfile(msg),
      };
      rooms.set(code, room);
      ws.pvpCode = code;
      ws.pvpSlot = 0;
      send(ws, {
        type: "created",
        code,
        mode,
        settings: room.settings,
        protocol: PROTOCOL,
        your_slot: 0,
      });
      if (!legacy) broadcastLobby(room);
      return;
    }

    if (msg.type === "join") {
      const code = String(msg.code || "").toUpperCase();
      const room = rooms.get(code);
      if (!room) { sendError(ws, "部屋が見つかりません"); return; }
      if (room.started) { sendError(ws, "対戦はすでに始まっています"); return; }
      const protocol = msgProtocol(msg);
      const legacyJoiner = msg.protocol === undefined && msg.profile === undefined;
      if (room.legacy !== legacyJoiner
          || (!room.legacy && protocol !== null && protocol !== PROTOCOL)) {
        sendError(ws, "相手とバージョンが違います。両方とも最新版に差し替えてください");
        return;
      }
      const slot = room.slots.findIndex((s) => s === null);
      if (slot < 0) { sendError(ws, "部屋は満員です"); return; }
      leaveRoom(ws);
      // leaveRoom may have deleted this very room if ws was already in it.
      if (!rooms.has(code) || room.slots[slot] !== null) {
        sendError(ws, "部屋が見つかりません");
        return;
      }
      room.slots[slot] = {
        ws,
        party: Array.isArray(msg.party) ? msg.party : [],
        profile: msgProfile(msg),
      };
      ws.pvpCode = code;
      ws.pvpSlot = slot;

      if (room.legacy) {
        // Old 1v1: battle starts immediately on join.
        room.started = true;
        send(ws, {
          type: "joined",
          code,
          mode: room.mode,
          settings: room.settings,
          opponent_party: room.slots[0].party,
          battle_seed: room.seed,
          seed: room.seed,
          your_slot: slot,
        });
        send(room.slots[0].ws, {
          type: "guest_joined",
          code,
          mode: room.mode,
          opponent_party: room.slots[slot].party,
          battle_seed: room.seed,
          seed: room.seed,
          your_slot: 0,
          from_slot: slot,
        });
        return;
      }
      broadcastLobby(room);
      return;
    }

    if (msg.type === "slot_request") {
      const room = rooms.get(ws.pvpCode);
      if (!room || ws.pvpSlot === null) return;
      const target = msg.slot;
      const ok = !room.started
        && ws.pvpSlot !== 0 // host is fixed in slot 0 (A1)
        && Number.isInteger(target)
        && target >= 0 && target < room.slots.length
        && target !== ws.pvpSlot
        && room.slots[target] === null;
      if (!ok) {
        sendError(ws, room.started
          ? "対戦開始後は移動できません"
          : "その枠には移動できません");
        if (!room.legacy) broadcastLobby(room); // resync everyone
        return;
      }
      room.slots[target] = room.slots[ws.pvpSlot];
      room.slots[ws.pvpSlot] = null;
      ws.pvpSlot = target;
      broadcastLobby(room);
      return;
    }

    if (msg.type === "start") {
      const room = rooms.get(ws.pvpCode);
      if (!room || ws.pvpSlot === null) return;
      if (room.legacy) return; // legacy battles already started on join
      if (ws.pvpSlot !== 0) {
        sendError(ws, "開始できるのはホストだけです");
        return;
      }
      if (room.started) return;
      if (!roomIsFull(room)) {
        sendError(ws, room.mode === "2v2"
          ? "4人揃ってから開始してください"
          : "相手が入室してから開始してください");
        broadcastLobby(room);
        return;
      }
      room.started = true;
      const slots = room.slots.map((s) => ({ party: s.party, profile: s.profile }));
      room.slots.forEach((s, i) => {
        send(s.ws, {
          type: "start",
          code: room.code,
          mode: room.mode,
          settings: room.settings,
          seed: room.seed,
          battle_seed: room.seed,
          protocol: PROTOCOL,
          slots,
          your_slot: i,
        });
      });
      return;
    }

    if (msg.type === "action") {
      const room = rooms.get(ws.pvpCode);
      if (!room || ws.pvpSlot === null) return;
      const forwarded = Object.assign({}, msg, { from_slot: ws.pvpSlot });
      room.slots.forEach((s, i) => {
        if (s && i !== ws.pvpSlot) send(s.ws, forwarded);
      });
      return;
    }

    if (msg.type === "leave") {
      ws.close();
    }
  });

  ws.on("close", () => leaveRoom(ws));
  ws.on("error", () => { /* close follows and cleans up */ });
});

// Drop half-open connections so opponent_left actually fires.
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) { ws.terminate(); return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* already closing */ }
  });
}, 30000);
wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log("PvP relay listening on " + PORT + " (protocol " + PROTOCOL + ")");
});
