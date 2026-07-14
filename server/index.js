import { WebSocketServer } from "ws";

const PORT = 3001;
const TICK_RATE = 1000 / 20;
const MAP = { width: 50, height: 40, tileSize: 32 };

const PLAYER_COLORS = ["#FF6B6B","#4ECDC4","#45B7D1","#96CEB4","#FFEAA7","#DDA0DD","#98D8C8","#F7DC6F","#BB8FCE","#85C1E9"];

// Expanded map: 0=grass, 1=wall, 2=path, 3=water, 4=trees, 5=bridge
const TILE_MAP = (() => {
  const w = MAP.width, h = MAP.height;
  const map = new Array(w * h).fill(0);
  // Border walls
  for (let x = 0; x < w; x++) { map[x] = 1; map[(h-1)*w + x] = 1; }
  for (let y = 0; y < h; y++) { map[y*w] = 1; map[y*w + w-1] = 1; }
  // Buildings
  function rect(tx, ty, tw, th, tile) {
    for (let y = ty; y < ty+th; y++)
      for (let x = tx; x < tx+tw; x++)
        if (x >= 0 && x < w && y >= 0 && y < h) map[y*w + x] = tile;
  }
  rect(5, 5, 6, 5, 1); // Castle
  rect(6, 6, 4, 3, 2); // Castle floor
  rect(20, 4, 4, 3, 1); // House 1
  rect(21, 5, 2, 1, 0); // House 1 door
  rect(35, 3, 4, 3, 1); // House 2
  rect(36, 4, 2, 1, 0); // House 2 door
  rect(10, 25, 5, 4, 1); // Tavern
  rect(11, 26, 3, 2, 2); // Tavern floor
  rect(35, 28, 5, 4, 1); // Shop
  rect(36, 29, 3, 2, 2); // Shop floor
  // Water pond
  rect(7, 18, 5, 4, 3);
  rect(8, 19, 3, 2, 0); // Inside pond
  // Forest
  rect(28, 15, 8, 8, 4);
  rect(30, 17, 4, 4, 0);
  rect(2, 18, 3, 5, 4);
  rect(40, 30, 7, 6, 4);
  // Paths
  for (let x = 8; x < 16; x++) map[12*w + x] = 2;
  for (let y = 12; y < 20; y++) map[y*w + 15] = 2;
  for (let x = 15; x < 22; x++) map[10*w + x] = 2;
  for (let y = 10; y < 15; y++) map[y*w + 22] = 2;
  for (let x = 22; x < 35; x++) map[15*w + x] = 2;
  for (let x = 1; x < 6; x++) map[25*w + x] = 2;
  for (let y = 25; y < 30; y++) map[y*w + 5] = 2;
  // Bridge over water
  map[20*w + 8] = 5; map[20*w + 9] = 5; map[20*w + 10] = 5; map[20*w + 11] = 5;
  map[21*w + 8] = 5; map[21*w + 9] = 5; map[21*w + 10] = 5; map[21*w + 11] = 5;
  // Spawn area
  rect(24, 22, 4, 3, 2);
  return map;
})();

function isWalkable(x, y) {
  const tx = Math.floor(x), ty = Math.floor(y);
  if (tx < 0 || tx >= MAP.width || ty < 0 || ty >= MAP.height) return false;
  const t = TILE_MAP[ty * MAP.width + tx];
  return t === 0 || t === 2 || t === 5;
}

const SPAWN_TILES = [];
for (let y = 0; y < MAP.height; y++)
  for (let x = 0; x < MAP.width; x++)
    if (TILE_MAP[y * MAP.width + x] === 2) SPAWN_TILES.push({ x, y });

function randomSpawn() {
  return SPAWN_TILES[Math.floor(Math.random() * SPAWN_TILES.length)] || { x: 25, y: 20 };
}

// --- Server State ---
let nextId = 1;
const players = new Map();
const droppedItems = [];
let nextDropId = 1;
let nextMonsterId = 1;

const MONSTER_TYPES = {
  slime: { hp: 20, color: "#2ecc71", exp: 10, speed: 0.005, drops: [{ item: "potion", chance: 0.4 }] },
  red_slime: { hp: 15, color: "#e74c3c", exp: 15, speed: 0.015, drops: [{ item: "potion", chance: 0.5 }, { item: "coin", chance: 0.3 }] },
  big_slime: { hp: 50, color: "#8e44ad", exp: 30, speed: 0.003, drops: [{ item: "potion", chance: 0.8 }, { item: "coin", chance: 0.6 }] },
};

const ITEMS = {
  potion: { name: "Health Potion", heal: 25, emoji: "🧪" },
  coin: { name: "Gold Coin", emoji: "🪙" },
};

const monsters = [];

function spawnMonsters() {
  const spots = [
    { x: 28, y: 18, type: "slime" }, { x: 30, y: 20, type: "slime" }, { x: 32, y: 16, type: "red_slime" },
    { x: 10, y: 20, type: "slime" }, { x: 12, y: 22, type: "slime" },
    { x: 42, y: 32, type: "big_slime" }, { x: 44, y: 34, type: "red_slime" }, { x: 40, y: 36, type: "slime" },
    { x: 3, y: 30, type: "slime" }, { x: 38, y: 8, type: "red_slime" },
  ];
  spots.forEach(s => {
    monsters.push({
      id: nextMonsterId++, x: s.x, y: s.y, type: s.type,
      ...MONSTER_TYPES[s.type],
      maxHp: MONSTER_TYPES[s.type].hp,
      respawnAt: 0,
    });
  });
}

function distance(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}

function broadcast(ws, msg) {
  const data = JSON.stringify(msg);
  ws.clients.forEach(c => { if (c.readyState === 1) c.send(data); });
}

// --- WebSocket Server ---
const wss = new WebSocketServer({ port: PORT });
console.log(`🌍 Pixel Realm v2 running on ws://localhost:${PORT}`);
spawnMonsters();

wss.on("connection", (ws) => {
  const id = nextId++;
  const spawn = randomSpawn();
  const player = {
    id, name: `Adventurer${id}`, x: spawn.x, y: spawn.y,
    color: PLAYER_COLORS[(id - 1) % PLAYER_COLORS.length],
    hp: 100, maxHp: 100, level: 1, xp: 0, nextLevelXp: 30, attack: 5,
    direction: "down", inventory: [],
    gold: 0,
  };
  players.set(id, player);
  ws.playerId = id;

  // Send init
  ws.send(JSON.stringify({
    type: "init", id, map: TILE_MAP, mapWidth: MAP.width, mapHeight: MAP.height,
    monsters: monsters.filter(m => m.hp > 0).map(m => ({ id: m.id, x: m.x, y: m.y, hp: m.hp, maxHp: m.maxHp, type: m.type })),
    drops: droppedItems.map(d => ({ id: d.id, x: d.x, y: d.y, item: d.item })),
  }));

  broadcast(wss, { type: "player_join", player });

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw);
      switch (msg.type) {
        case "move": {
          const dx = Math.round(msg.x), dy = Math.round(msg.y);
          if (isWalkable(dx, dy)) {
            player.x = dx; player.y = dy;
            player.direction = msg.direction || "down";
            broadcast(wss, { type: "player_move", id, x: dx, y: dy, direction: player.direction });
          }
          break;
        }
        case "chat": {
          broadcast(wss, { type: "chat", id, name: player.name, text: msg.text });
          break;
        }
        case "name": {
          player.name = msg.name.substring(0, 16);
          broadcast(wss, { type: "player_update", id, name: player.name });
          break;
        }
        case "attack": {
          let hitMonster = null;
          for (const m of monsters) {
            if (m.hp > 0 && distance(player, m) < 2.5) {
              m.hp -= player.attack;
              hitMonster = m;
              broadcast(wss, { type: "monster_hit", id: m.id, hp: m.hp, maxHp: m.maxHp, attackerId: id, x: m.x, y: m.y });
              if (m.hp <= 0) {
                m.respawnAt = Date.now() + 10000;
                player.xp += m.exp;
                player.gold += Math.floor(m.exp / 2);
                // Drop items
                const mtype = MONSTER_TYPES[m.type];
                if (mtype.drops) {
                  for (const drop of mtype.drops) {
                    if (Math.random() < drop.chance) {
                      droppedItems.push({
                        id: nextDropId++, x: m.x + (Math.random() - 0.5) * 2, y: m.y + (Math.random() - 0.5) * 2,
                        item: drop.item, expiresAt: Date.now() + 30000,
                      });
                    }
                  }
                }
                broadcast(wss, { type: "monster_die", id: m.id, xp: m.exp, drops: droppedItems.filter(d => d.expiresAt > Date.now()).map(d => ({ id: d.id, x: d.x, y: d.y, item: d.item })) });
                // Check level up
                while (player.xp >= player.nextLevelXp) {
                  player.xp -= player.nextLevelXp;
                  player.level++;
                  player.maxHp += 15;
                  player.hp = player.maxHp;
                  player.attack += 3;
                  player.nextLevelXp = Math.floor(player.nextLevelXp * 1.4);
                  broadcast(wss, { type: "level_up", id, level: player.level });
                }
                broadcast(wss, { type: "player_update", id, xp: player.xp, nextLevelXp: player.nextLevelXp, level: player.level, attack: player.attack, gold: player.gold });
              }
              break;
            }
          }
          if (!hitMonster) {
            // Missed — still broadcast attack animation
            broadcast(wss, { type: "player_attack", id, x: player.x, y: player.y, direction: player.direction });
          }
          break;
        }
        case "pickup": {
          const item = droppedItems.find(d => d.id === msg.dropId && distance(player, d) < 2);
          if (item) {
            if (item.item === "coin") {
              player.gold += 5;
              broadcast(wss, { type: "player_update", id, gold: player.gold });
            } else {
              player.inventory.push(item.item);
              broadcast(wss, { type: "inventory_update", id, inventory: player.inventory });
            }
            broadcast(wss, { type: "item_picked", dropId: item.id, playerId: id });
            droppedItems.splice(droppedItems.indexOf(item), 1);
          }
          break;
        }
        case "use_item": {
          const idx = player.inventory.indexOf(msg.item);
          if (idx !== -1 && ITEMS[msg.item] && ITEMS[msg.item].heal) {
            player.inventory.splice(idx, 1);
            player.hp = Math.min(player.maxHp, player.hp + ITEMS[msg.item].heal);
            broadcast(wss, { type: "player_update", id, hp: player.hp, maxHp: player.maxHp });
            broadcast(wss, { type: "inventory_update", id, inventory: player.inventory });
            broadcast(wss, { type: "player_heal", id, amount: ITEMS[msg.item].heal });
          }
          break;
        }
        case "drop_item": {
          const didx = player.inventory.indexOf(msg.item);
          if (didx !== -1) {
            player.inventory.splice(didx, 1);
            droppedItems.push({
              id: nextDropId++, x: player.x + (Math.random() - 0.5) * 2, y: player.y + (Math.random() - 0.5) * 2,
              item: msg.item, expiresAt: Date.now() + 30000,
            });
            broadcast(wss, { type: "inventory_update", id, inventory: player.inventory });
            broadcast(wss, { type: "item_spawn", id: nextDropId - 1, x: droppedItems[droppedItems.length - 1].x, y: droppedItems[droppedItems.length - 1].y, item: msg.item });
          }
          break;
        }
      }
    } catch (e) { console.error("msg error:", e); }
  });

  ws.on("close", () => {
    players.delete(id);
    broadcast(wss, { type: "player_leave", id });
  });
});

// Monster AI tick
setInterval(() => {
  const now = Date.now();
  // Respawn monsters
  monsters.forEach(m => {
    if (m.hp <= 0 && now > m.respawnAt) {
      m.hp = m.maxHp;
      broadcast(wss, { type: "monster_spawn", id: m.id, x: m.x, y: m.y, hp: m.hp, maxHp: m.maxHp, type: m.type });
    }
    if (m.hp > 0) {
      // Move toward nearest player if type has speed
      const mtype = MONSTER_TYPES[m.type];
      if (mtype && mtype.speed > 0.003) {
        let nearest = null, nearDist = Infinity;
        players.forEach(p => {
          const d = distance(m, p);
          if (d < nearDist) { nearDist = d; nearest = p; }
        });
        if (nearest && nearDist < 8 && nearDist > 1.5) {
          const dx = Math.sign(nearest.x - m.x), dy = Math.sign(nearest.y - m.y);
          if (dx !== 0 && isWalkable(m.x + dx, m.y)) m.x += dx * 0.3;
          if (dy !== 0 && isWalkable(m.x, m.y + dy)) m.y += dy * 0.3;
          broadcast(wss, { type: "monster_move", id: m.id, x: m.x, y: m.y });
        } else if (nearDist <= 1.5) {
          // Attack player
          nearest.hp -= 3;
          broadcast(wss, { type: "player_hit", id: nearest.id, hp: nearest.hp, maxHp: nearest.maxHp, attackerName: m.type });
          if (nearest.hp <= 0) {
            nearest.hp = nearest.maxHp;
            // Respawn to spawn point
            const sp = randomSpawn();
            nearest.x = sp.x; nearest.y = sp.y;
            broadcast(wss, { type: "player_respawn", id: nearest.id, x: sp.x, y: sp.y });
          }
        }
      } else if (Math.random() < 0.05) {
        // Random wandering for slow monsters
        const dirs = [[0,1],[0,-1],[1,0],[-1,0]];
        const d = dirs[Math.floor(Math.random() * 4)];
        const nx = m.x + d[0], ny = m.y + d[1];
        if (isWalkable(nx, ny)) { m.x = nx; m.y = ny; broadcast(wss, { type: "monster_move", id: m.id, x: nx, y: ny }); }
      }
    }
  });
  // Expire dropped items
  for (let i = droppedItems.length - 1; i >= 0; i--) {
    if (now > droppedItems[i].expiresAt) {
      broadcast(wss, { type: "item_expire", dropId: droppedItems[i].id });
      droppedItems.splice(i, 1);
    }
  }
}, 500);
