import crypto from 'node:crypto';
import { Router } from 'express';
import {
  TapoError,
  createTapoService,
  isPrivateLanIpv4,
  validateLightPayload,
} from '../tapo.js';

const MAX_ALL_OFF_TARGETS = 64;
const MAX_CUSTOM_GROUPS = 30;
const GROUP_ID_RE = /^[a-z0-9_-]{3,48}$/i;
const DEFAULT_ROOMS = [
  'Living Room',
  'Dining Room',
  'Garden & Porch',
  "Kids' Rooms",
  'Office',
  'Kitchen',
  'Bedroom',
  'Other',
];

function inferDefaultRoom(alias) {
  const s = String(alias || '');
  if (/living|tv\s*light/i.test(s)) return 'Living Room';
  if (/dining|piano/i.test(s)) return 'Dining Room';
  if (/garden|pond|porch|door\s*light|shed|outside|outdoor|deck/i.test(s)) return 'Garden & Porch';
  if (/kid|child|nursery|playroom/i.test(s)) return "Kids' Rooms";
  if (/office|desk|study/i.test(s)) return 'Office';
  if (/kitchen/i.test(s)) return 'Kitchen';
  if (/bed|master/i.test(s)) return 'Bedroom';
  return 'Other';
}

function sendError(res, err, fallbackMessage = 'Smart home request failed') {
  if (err instanceof TapoError && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  if (err instanceof TapoError && err.statusCode >= 500) {
    return res.status(err.statusCode).json({ error: err.message || fallbackMessage });
  }
  return res.status(502).json({ error: fallbackMessage });
}

function requireValidHostParam(req, res) {
  const host = typeof req.params?.host === 'string' ? req.params.host : '';
  if (!isPrivateLanIpv4(host)) {
    res.status(400).json({ error: 'Invalid host: must be a private LAN IPv4 address' });
    return null;
  }
  return host;
}

function createRoomStore(db) {
  function sanitizeGroups(raw) {
    if (!Array.isArray(raw)) return [];
    const seenIds = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' && GROUP_ID_RE.test(item.id.trim()) ? item.id.trim() : '';
      const name = typeof item.name === 'string' ? item.name.trim().slice(0, 40) : '';
      if (!id || !name || seenIds.has(id)) continue;
      const hosts = Array.isArray(item.hosts)
        ? Array.from(new Set(item.hosts.filter((h) => typeof h === 'string' && isPrivateLanIpv4(h))))
            .slice(0, MAX_ALL_OFF_TARGETS)
        : [];
      seenIds.add(id);
      out.push({ id, name, hosts });
      if (out.length >= MAX_CUSTOM_GROUPS) break;
    }
    return out;
  }

  if (!db) {
    let memMap = {};
    let memRooms = [...DEFAULT_ROOMS];
    let memGroups = [];
    let memAliases = {};
    return {
      getRoomMap: () => ({ ...memMap }),
      saveRoomMap: (next) => {
        memMap = { ...next };
      },
      getRooms: () => [...memRooms],
      saveRooms: (next) => {
        memRooms = [...next];
      },
      getGroups: () => memGroups.map((g) => ({ ...g, hosts: [...g.hosts] })),
      saveGroups: (next) => {
        memGroups = sanitizeGroups(next);
      },
      getAliasMap: () => ({ ...memAliases }),
      saveAliasMap: (next) => {
        memAliases = { ...next };
      },
    };
  }

  const stmtGet = db.prepare('SELECT value FROM settings WHERE key = ?');
  const stmtUpsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );

  function readJson(key, fallback) {
    try {
      const row = stmtGet.get(key);
      if (!row || typeof row.value !== 'string') return fallback;
      const parsed = JSON.parse(row.value);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  return {
    getRoomMap() {
      const obj = readJson('tapoRoomMap', {});
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    },
    saveRoomMap(next) {
      stmtUpsert.run('tapoRoomMap', JSON.stringify(next));
    },
    getRooms() {
      const arr = readJson('tapoRooms', null);
      if (!Array.isArray(arr) || arr.length === 0) return [...DEFAULT_ROOMS];
      const cleaned = arr
        .filter((r) => typeof r === 'string' && r.trim().length > 0)
        .map((r) => r.trim().slice(0, 40));
      if (!cleaned.includes('Other')) cleaned.push('Other');
      return Array.from(new Set(cleaned));
    },
    saveRooms(next) {
      stmtUpsert.run('tapoRooms', JSON.stringify(next));
    },
    getGroups() {
      return sanitizeGroups(readJson('tapoGroups', []));
    },
    saveGroups(next) {
      stmtUpsert.run('tapoGroups', JSON.stringify(sanitizeGroups(next)));
    },
    getAliasMap() {
      const obj = readJson('tapoAliasMap', {});
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    },
    saveAliasMap(next) {
      stmtUpsert.run('tapoAliasMap', JSON.stringify(next));
    },
  };
}

export function createTapoRouter(tapoService, options = {}) {
  const service = tapoService || createTapoService();
  const router = Router();
  const roomStore = createRoomStore(options.db);
  const requireParent =
    typeof options.requireParent === 'function'
      ? options.requireParent
      : (req, res, next) => {
          if (!req.session) return res.status(401).json({ error: 'Authentication required' });
          if (req.session.role !== 'parent') return res.status(403).json({ error: 'Parent role required' });
          return next();
        };

  function enrichDevicesResult(result) {
    if (!result || typeof result !== 'object') return result;
    const roomMap = roomStore.getRoomMap();
    const aliasMap = roomStore.getAliasMap();
    const rooms = roomStore.getRooms();
    const roomSet = new Set(rooms);

    const devices = Array.isArray(result.devices)
      ? result.devices.map((dev) => {
          const customAlias =
            (dev.goveeDeviceId && aliasMap[`govee:${dev.goveeDeviceId}`]) ||
            aliasMap[dev.host] ||
            null;
          const effectiveAlias = customAlias || dev.alias;
          const aliasKey = `alias:${String(effectiveAlias || '').trim().toLowerCase()}`;
          const explicit = roomMap[dev.host] || roomMap[aliasKey];
          const room = explicit || inferDefaultRoom(effectiveAlias);
          if (!roomSet.has(room)) {
            roomSet.add(room);
            rooms.push(room);
          }
          return { ...dev, alias: effectiveAlias, room };
        })
      : [];

    return {
      ...result,
      devices,
      rooms,
      groups: roomStore.getGroups(),
    };
  }

  function enrichSingleDevice(dev) {
    if (!dev || typeof dev !== 'object') return dev;
    const roomMap = roomStore.getRoomMap();
    const aliasMap = roomStore.getAliasMap();
    const customAlias =
      (dev.goveeDeviceId && aliasMap[`govee:${dev.goveeDeviceId}`]) ||
      aliasMap[dev.host] ||
      null;
    const effectiveAlias = customAlias || dev.alias;
    const aliasKey = `alias:${String(effectiveAlias || '').trim().toLowerCase()}`;
    const room = roomMap[dev.host] || roomMap[aliasKey] || inferDefaultRoom(effectiveAlias);
    return { ...dev, alias: effectiveAlias, room };
  }

  router.get('/devices', async (_req, res) => {
    try {
      const result = await service.getDevices();
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to load smart home devices');
    }
  });

  // POST /api/tapo/refresh — fast live status poll across known switches (available to tablets & phones)
  router.post('/refresh', async (_req, res) => {
    try {
      const result = await service.refreshStatuses();
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to refresh smart home status');
    }
  });

  router.post('/discover', requireParent, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      let timeout = 5;
      if (body.timeout !== undefined) {
        if (
          typeof body.timeout !== 'number' ||
          !Number.isInteger(body.timeout) ||
          body.timeout < 1 ||
          body.timeout > 12
        ) {
          return res.status(400).json({ error: 'timeout must be an integer between 1 and 12' });
        }
        timeout = body.timeout;
      }

      const result = await service.discover({ timeout });
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to discover smart home devices');
    }
  });

  // PATCH /api/tapo/rooms — assign a device to a room or add a new room name (parent only)
  router.patch('/rooms', requireParent, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rooms = roomStore.getRooms();

      if (typeof body.addRoom === 'string') {
        const cleanRoom = body.addRoom.trim().slice(0, 40);
        if (!cleanRoom) {
          return res.status(400).json({ error: 'Room name cannot be empty' });
        }
        if (!rooms.some((r) => r.toLowerCase() === cleanRoom.toLowerCase())) {
          const otherIdx = rooms.indexOf('Other');
          if (otherIdx >= 0) rooms.splice(otherIdx, 0, cleanRoom);
          else rooms.push(cleanRoom);
          roomStore.saveRooms(rooms);
        }
      }

      if (typeof body.host === 'string' && body.host.trim()) {
        const host = body.host.trim();
        if (!isPrivateLanIpv4(host)) {
          return res.status(400).json({ error: 'Invalid device host' });
        }
        if (typeof body.rename === 'string') {
          const cleanName = body.rename.trim().slice(0, 60);
          const aliasMap = roomStore.getAliasMap();
          if (cleanName) {
            aliasMap[host] = cleanName;
            if (typeof body.goveeDeviceId === 'string' && body.goveeDeviceId.trim()) {
              aliasMap[`govee:${body.goveeDeviceId.trim()}`] = cleanName;
            }
          } else {
            delete aliasMap[host];
          }
          roomStore.saveAliasMap(aliasMap);
        }
        if (typeof body.room === 'string' && body.room.trim()) {
          const room = body.room.trim().slice(0, 40);
          if (!rooms.some((r) => r.toLowerCase() === room.toLowerCase())) {
            const otherIdx = rooms.indexOf('Other');
            if (otherIdx >= 0) rooms.splice(otherIdx, 0, room);
            else rooms.push(room);
            roomStore.saveRooms(rooms);
          }
          const roomMap = roomStore.getRoomMap();
          roomMap[host] = room;
          if (typeof body.alias === 'string' && body.alias.trim()) {
            roomMap[`alias:${body.alias.trim().toLowerCase()}`] = room;
          }
          roomStore.saveRoomMap(roomMap);
        }
      }

      const result = await service.getDevices();
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to update smart home room');
    }
  });

  // POST /api/tapo/groups — create or update a custom multi-device control group (parent only)
  router.post('/groups', requireParent, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
      if (!name) {
        return res.status(400).json({ error: 'Group name is required' });
      }
      if (!Array.isArray(body.hosts) || body.hosts.length === 0) {
        return res.status(400).json({ error: 'Select at least one device for the group' });
      }
      if (body.hosts.length > MAX_ALL_OFF_TARGETS) {
        return res.status(400).json({ error: `Too many devices (max ${MAX_ALL_OFF_TARGETS})` });
      }
      const cleanHosts = [];
      const seenHosts = new Set();
      for (const h of body.hosts) {
        if (typeof h !== 'string' || !isPrivateLanIpv4(h)) {
          return res.status(400).json({ error: 'Invalid device host in group' });
        }
        if (!seenHosts.has(h)) {
          seenHosts.add(h);
          cleanHosts.push(h);
        }
      }

      const groups = roomStore.getGroups();
      const rawId = typeof body.id === 'string' ? body.id.trim() : '';
      const existingIdx = rawId ? groups.findIndex((g) => g.id === rawId) : -1;

      if (existingIdx >= 0) {
        groups[existingIdx] = { id: groups[existingIdx].id, name, hosts: cleanHosts };
      } else {
        if (groups.length >= MAX_CUSTOM_GROUPS) {
          return res.status(400).json({ error: `Maximum of ${MAX_CUSTOM_GROUPS} groups reached` });
        }
        const newId = `grp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        groups.push({ id: newId, name, hosts: cleanHosts });
      }

      roomStore.saveGroups(groups);
      const result = await service.getDevices();
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to save device group');
    }
  });

  // DELETE /api/tapo/groups/:id — delete a custom device group (parent only)
  router.delete('/groups/:id', requireParent, async (req, res) => {
    try {
      const id = typeof req.params?.id === 'string' ? req.params.id.trim() : '';
      if (!id || !GROUP_ID_RE.test(id)) {
        return res.status(400).json({ error: 'Invalid group id' });
      }
      const groups = roomStore.getGroups();
      const next = groups.filter((g) => g.id !== id);
      if (next.length === groups.length) {
        return res.status(404).json({ error: 'Group not found' });
      }
      roomStore.saveGroups(next);
      const result = await service.getDevices();
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to delete device group');
    }
  });

  // POST /api/tapo/room-power — turn a room's switches all on or all off
  router.post('/room-power', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (!Array.isArray(body.hosts) || body.hosts.length === 0) {
        return res.status(400).json({ error: 'hosts must be a non-empty array of device hosts' });
      }
      if (body.hosts.length > MAX_ALL_OFF_TARGETS) {
        return res.status(400).json({ error: `Too many hosts (max ${MAX_ALL_OFF_TARGETS})` });
      }
      for (const host of body.hosts) {
        if (!isPrivateLanIpv4(host)) {
          return res
            .status(400)
            .json({ error: 'Invalid host in hosts array: must be a private LAN IPv4 address' });
        }
      }
      const on = Boolean(body.on);
      const result = await service.setMany(body.hosts, on);
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to switch room devices');
    }
  });

  router.get('/devices/:host/status', async (req, res) => {
    const host = requireValidHostParam(req, res);
    if (!host) return undefined;
    try {
      const device = await service.getDeviceStatus(host);
      return res.json({ device: enrichSingleDevice(device) });
    } catch (err) {
      return sendError(res, err, 'Unable to read device status');
    }
  });

  router.post('/devices/:host/on', async (req, res) => {
    const host = requireValidHostParam(req, res);
    if (!host) return undefined;
    try {
      const device = await service.turnOn(host);
      return res.json({ device: enrichSingleDevice(device) });
    } catch (err) {
      return sendError(res, err, 'Unable to turn device on');
    }
  });

  router.post('/devices/:host/off', async (req, res) => {
    const host = requireValidHostParam(req, res);
    if (!host) return undefined;
    try {
      const device = await service.turnOff(host);
      return res.json({ device: enrichSingleDevice(device) });
    } catch (err) {
      return sendError(res, err, 'Unable to turn device off');
    }
  });

  router.post('/devices/:host/toggle', async (req, res) => {
    const host = requireValidHostParam(req, res);
    if (!host) return undefined;
    try {
      const device = await service.toggle(host);
      return res.json({ device: enrichSingleDevice(device) });
    } catch (err) {
      return sendError(res, err, 'Unable to toggle device');
    }
  });

  router.post('/devices/:host/light', async (req, res) => {
    const host = requireValidHostParam(req, res);
    if (!host) return undefined;
    try {
      const body = req.body;
      validateLightPayload(body);
      const device = await service.setLight(host, body);
      return res.json({ device: enrichSingleDevice(device) });
    } catch (err) {
      return sendError(res, err, 'Unable to update light settings');
    }
  });

  router.post('/all-off', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      let hosts;
      if (body.hosts !== undefined) {
        if (!Array.isArray(body.hosts)) {
          return res
            .status(400)
            .json({ error: 'hosts must be an array of private LAN IPv4 addresses' });
        }
        if (body.hosts.length > MAX_ALL_OFF_TARGETS) {
          return res.status(400).json({ error: `Too many hosts (max ${MAX_ALL_OFF_TARGETS})` });
        }
        for (const host of body.hosts) {
          if (!isPrivateLanIpv4(host)) {
            return res
              .status(400)
              .json({ error: 'Invalid host in hosts array: must be a private LAN IPv4 address' });
          }
        }
        hosts = body.hosts;
      }

      const result = await service.allOff(hosts);
      return res.json(enrichDevicesResult(result));
    } catch (err) {
      return sendError(res, err, 'Unable to turn off smart home devices');
    }
  });

  return router;
}

export default createTapoRouter;
