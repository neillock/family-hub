import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const SONOS_PORT = 1400;
const TOPOLOGY_TTL_MS = 30_000;
const FAVORITES_TTL_MS = 120_000;
const SOAP_TIMEOUT_MS = 5_000;
const ART_TIMEOUT_MS = 6_000;
const MAX_ART_BYTES = 5 * 1024 * 1024;
const MAX_ALLOWED_ART_URLS = 500;
const DNS_SD_BIN = fs.existsSync('/usr/bin/dns-sd') ? '/usr/bin/dns-sd' : 'dns-sd';
const AVAHI_BROWSE_BIN = fs.existsSync('/usr/bin/avahi-browse') ? '/usr/bin/avahi-browse' : 'avahi-browse';

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

const RINCON_ID_RE = /^RINCON_[A-F0-9]{10,32}$/i;
const SPOTIFY_URI_RE = /^spotify:(track|album|playlist):([A-Za-z0-9]{1,64})$/;
const SPOTIFY_OPEN_PATH_RE = /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|playlist)\/([A-Za-z0-9]{1,64})\/?$/i;

export class SonosError extends Error {
  constructor(message, statusCode = 500, code = 'SONOS_ERROR') {
    super(message);
    this.name = 'SonosError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isPrivateIPv4(ip) {
  if (typeof ip !== 'string' || net.isIPv4(ip) === false) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isBlockedExternalIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && parts[2] === 0) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local
    }
    if (lower.startsWith('ff')) return true; // multicast
    if (lower.startsWith('::ffff:')) {
      return isBlockedExternalIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

export function isSafeSpeakerArtPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 2048) {
    return false;
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return false;
  }
  if (
    rawPath.includes('..') ||
    rawPath.includes('\\') ||
    rawPath.includes('@') ||
    rawPath.includes('\r') ||
    rawPath.includes('\n') ||
    rawPath.includes('\0')
  ) {
    return false;
  }
  return true;
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function unescapeXml(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractXmlTag(xml, tagName) {
  if (typeof xml !== 'string' || !xml) return '';
  const safeTag = escapeRegExp(tagName);
  const re = new RegExp(`<${safeTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${safeTag}>`, 'i');
  const match = xml.match(re);
  if (!match) return '';
  return unescapeXml(match[1].trim());
}

function parseXmlAttributes(attrString) {
  const attrs = Object.create(null);
  if (!attrString) return attrs;
  const re = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = re.exec(attrString)) !== null) {
    attrs[match[1]] = unescapeXml(match[2]);
  }
  return attrs;
}

function extractSoapFault(xml) {
  const errorCode = extractXmlTag(xml, 'errorCode');
  const faultString = extractXmlTag(xml, 'faultstring');
  return { errorCode, faultString };
}

function soapRequest(ip, path, serviceType, action, args = {}) {
  return new Promise((resolve, reject) => {
    if (!isPrivateIPv4(ip)) {
      reject(new SonosError('Invalid speaker address', 400, 'INVALID_SPEAKER_IP'));
      return;
    }

    const argsXml = Object.entries(args)
      .map(([key, val]) => `<${key}>${escapeXml(val)}</${key}>`)
      .join('');

    const envelope =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
      's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      '<s:Body>' +
      `<u:${action} xmlns:u="${serviceType}">${argsXml}</u:${action}>` +
      '</s:Body>' +
      '</s:Envelope>';

    const bodyBuffer = Buffer.from(envelope, 'utf8');

    const req = http.request(
      {
        hostname: ip,
        port: SONOS_PORT,
        path,
        method: 'POST',
        timeout: SOAP_TIMEOUT_MS,
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'Content-Length': bodyBuffer.length,
          SOAPACTION: `"${serviceType}#${action}"`,
          Connection: 'close',
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 4 * 1024 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(text);
          } else {
            const fault = extractSoapFault(text);
            const err = new SonosError(
              `Sonos SOAP ${action} failed (HTTP ${res.statusCode}${fault.errorCode ? `, UPnP ${fault.errorCode}` : ''})`,
              502,
              fault.errorCode ? `UPNP_${fault.errorCode}` : 'SOAP_FAULT',
            );
            err.upnpErrorCode = fault.errorCode || null;
            reject(err);
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new SonosError(`Sonos SOAP ${action} timed out`, 504, 'SOAP_TIMEOUT'));
    });

    req.on('error', (err) => {
      if (err instanceof SonosError) {
        reject(err);
      } else {
        reject(new SonosError(`Sonos speaker unreachable during ${action}`, 502, 'SPEAKER_UNREACHABLE'));
      }
    });

    req.write(bodyBuffer);
    req.end();
  });
}

function runDnsSd(argv, { timeoutMs = 2000, onLine }) {
  return new Promise((resolve) => {
    let finished = false;
    let buffer = '';
    let child;

    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (child && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      resolve();
    };

    try {
      child = spawn(DNS_SD_BIN, argv, {
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false,
      });
    } catch {
      resolve();
      return;
    }

    const timer = setTimeout(done, timeoutMs);

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (onLine && onLine(line, done) === true) {
          done();
          return;
        }
      }
    });

    child.on('error', done);
    child.on('close', done);
  });
}

function isSafeBonjourToken(str) {
  return typeof str === 'string' && str.length > 0 && str.length <= 255 && !/[\0\r\n]/.test(str);
}

async function resolveBonjourInstanceToIp(instanceName) {
  if (!isSafeBonjourToken(instanceName)) return null;

  let hostname = null;
  let txtIp = null;
  let hostTimer = null;

  await runDnsSd(['-L', instanceName, '_sonos._tcp', 'local.'], {
    timeoutMs: 2000,
    onLine: (line, done) => {
      const locMatch = line.match(/\blocation=http:\/\/(\d{1,3}(?:\.\d{1,3}){3}):1400\//i);
      if (locMatch && isPrivateIPv4(locMatch[1])) {
        txtIp = locMatch[1];
        if (hostTimer) clearTimeout(hostTimer);
        return true;
      }
      const match = line.match(/can be reached at\s+([^\s:]+):(\d+)/i);
      if (match) {
        hostname = match[1];
        if (!hostTimer) {
          hostTimer = setTimeout(() => done(), 150);
        }
      }
      return false;
    },
  });

  if (hostTimer) clearTimeout(hostTimer);
  if (txtIp) return txtIp;
  if (!hostname || !isSafeBonjourToken(hostname)) return null;

  let resolvedIp = null;
  await runDnsSd(['-G', 'v4', hostname], {
    timeoutMs: 1500,
    onLine: (line) => {
      if (!/\bAdd\b/i.test(line)) return false;
      const match = line.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
      if (match && isPrivateIPv4(match[1])) {
        resolvedIp = match[1];
        return true;
      }
      return false;
    },
  });

  if (resolvedIp) return resolvedIp;

  try {
    const cleanHost = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
    const lookup = await dns.promises.lookup(cleanHost, { family: 4 });
    if (lookup?.address && isPrivateIPv4(lookup.address)) {
      return lookup.address;
    }
  } catch {
    // ignore DNS fallback errors
  }

  return null;
}

async function discoverViaBonjour() {
  if (process.platform !== 'darwin') return [];

  const instances = new Set();
  let flushTimer = null;

  await runDnsSd(['-B', '_sonos._tcp', 'local.'], {
    timeoutMs: 2000,
    onLine: (line, done) => {
      const match = line.match(/\bAdd\s+(\d+)\s+\S+\s+\S+\s+_sonos\._tcp\.\s+(.+)$/i);
      if (match) {
        const flags = Number.parseInt(match[1], 10);
        const name = match[2].trim();
        if (isSafeBonjourToken(name)) {
          instances.add(name);
        }
        // Flags bit 1 (value 1) indicates "MoreComing" in dns-sd
        if ((flags & 1) === 0 && instances.size > 0 && !flushTimer) {
          flushTimer = setTimeout(() => done(), 250);
        }
      }
      return false;
    },
  });

  if (flushTimer) clearTimeout(flushTimer);

  if (instances.size === 0) return [];

  // Resolving up to 6 instances is plenty to find a live speaker for GetZoneGroupState
  const sample = Array.from(instances).slice(0, 6);
  const ips = await Promise.all(sample.map((inst) => resolveBonjourInstanceToIp(inst)));
  return Array.from(new Set(ips.filter((ip) => isPrivateIPv4(ip))));
}

function discoverViaAvahi(timeoutMs = 2500) {
  if (process.platform !== 'linux') return Promise.resolve([]);

  return new Promise((resolve) => {
    const ips = new Set();
    let finished = false;
    let buffer = '';
    let child;

    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (child && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      resolve(Array.from(ips));
    };

    try {
      child = spawn(AVAHI_BROWSE_BIN, ['-rtp', '_sonos._tcp'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false,
      });
    } catch {
      resolve([]);
      return;
    }

    const timer = setTimeout(done, timeoutMs);

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        // Parseable avahi-browse format: =;eth0;IPv4;...;_sonos._tcp;local;host.local;192.168.x.x;1443;"..."
        if (!line.startsWith('=')) continue;
        const fields = line.split(';');
        const ip = fields[7]?.trim();
        if (ip && isPrivateIPv4(ip)) {
          ips.add(ip);
        }
        const locMatch = line.match(/location=http:\/\/(\d{1,3}(?:\.\d{1,3}){3}):1400\//i);
        if (locMatch && isPrivateIPv4(locMatch[1])) {
          ips.add(locMatch[1]);
        }
      }
    });

    child.on('error', done);
    child.on('close', done);
  });
}

function getConfiguredSeedIps() {
  const raw = process.env.SONOS_SEED_IPS || '';
  if (!raw.trim()) return [];
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((s) => s.trim())
        .filter((ip) => isPrivateIPv4(ip)),
    ),
  );
}

function discoverViaSsdp(timeoutMs = 1800) {
  return new Promise((resolve) => {
    const ips = new Set();
    let socket;
    let finished = false;

    let retryTimer = null;

    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      if (socket) {
        try {
          socket.close();
        } catch {
          // ignore
        }
      }
      resolve(Array.from(ips));
    };

    const timer = setTimeout(done, timeoutMs);

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      done();
      return;
    }

    socket.on('error', done);

    socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!/sonos|ZonePlayer/i.test(text)) return;
      const locMatch = text.match(/^LOCATION:\s*(http:\/\/[^\r\n]+)/im);
      if (locMatch) {
        try {
          const u = new URL(locMatch[1].trim());
          if (u.protocol === 'http:' && (u.port === '1400' || u.port === '') && isPrivateIPv4(u.hostname)) {
            ips.add(u.hostname);
            return;
          }
        } catch {
          // fall through to rinfo
        }
      }
      if (rinfo?.address && isPrivateIPv4(rinfo.address)) {
        ips.add(rinfo.address);
      }
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        socket.setMulticastTTL(2);
      } catch {
        // ignore socket option failures
      }
      const query = Buffer.from(
        'M-SEARCH * HTTP/1.1\r\n' +
          'HOST: 239.255.255.250:1900\r\n' +
          'MAN: "ssdp:discover"\r\n' +
          'MX: 1\r\n' +
          'ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n' +
          '\r\n',
        'utf8',
      );
      socket.send(query, 0, query.length, 1900, '239.255.255.250', () => {});
      retryTimer = setTimeout(() => {
        if (!finished && socket) {
          try {
            socket.send(query, 0, query.length, 1900, '239.255.255.250', () => {});
          } catch {
            // ignore
          }
        }
      }, 350);
    });
  });
}

export function parseZoneGroupState(soapResponse) {
  const encodedState =
    extractXmlTag(soapResponse, 'CurrentZoneGroupState') ||
    extractXmlTag(soapResponse, 'ZoneGroupState');
  if (!encodedState) {
    throw new SonosError('Empty ZoneGroupState from Sonos', 502, 'EMPTY_TOPOLOGY');
  }

  // Restrict to <ZoneGroups>...</ZoneGroups> when present to skip <VanishedDevices>
  const groupsSectionMatch = encodedState.match(/<ZoneGroups\b[^>]*>([\s\S]*?)<\/ZoneGroups>/i);
  const groupsXml = groupsSectionMatch ? groupsSectionMatch[1] : encodedState;

  const groupRe = /<ZoneGroup\b([^>]*)>([\s\S]*?)<\/ZoneGroup>/gi;
  const memberRe = /<ZoneGroupMember\b([^>]*?)\/?>/gi;

  const rooms = [];
  const seenIds = new Set();

  let groupMatch;
  while ((groupMatch = groupRe.exec(groupsXml)) !== null) {
    const groupAttrs = parseXmlAttributes(groupMatch[1]);
    const groupId = groupAttrs.ID || '';
    const rawCoordId = groupAttrs.Coordinator || '';
    const innerXml = groupMatch[2];

    const rawVisible = [];
    let memberMatch;
    while ((memberMatch = memberRe.exec(innerXml)) !== null) {
      const attrs = parseXmlAttributes(memberMatch[1]);
      if (attrs.Invisible === '1' || attrs.IsZoneBridge === '1') continue;
      if (!attrs.UUID || !RINCON_ID_RE.test(attrs.UUID)) continue;
      if (!attrs.ZoneName || !attrs.Location) continue;

      let ip = null;
      try {
        const locUrl = new URL(attrs.Location);
        if (locUrl.protocol === 'http:' && Number(locUrl.port || SONOS_PORT) === SONOS_PORT && isPrivateIPv4(locUrl.hostname)) {
          ip = locUrl.hostname;
        }
      } catch {
        continue;
      }
      if (!ip) continue;

      rawVisible.push({
        id: attrs.UUID,
        name: attrs.ZoneName.trim(),
        ip,
        hasChannelMap: Boolean(attrs.ChannelMapSet),
      });
    }

    if (rawVisible.length === 0) continue;

    // Deduplicate stereo/surround pairs that share the same room name within a group
    const dedupedByName = new Map();
    for (const member of rawVisible) {
      const key = member.name.toLowerCase();
      const existing = dedupedByName.get(key);
      if (!existing) {
        dedupedByName.set(key, member);
      } else if (member.id === rawCoordId && existing.id !== rawCoordId) {
        dedupedByName.set(key, member);
      } else if (member.hasChannelMap && !existing.hasChannelMap && existing.id !== rawCoordId) {
        dedupedByName.set(key, member);
      }
    }

    const visibleMembers = Array.from(dedupedByName.values());
    const coordinator =
      visibleMembers.find((m) => m.id === rawCoordId) || visibleMembers[0];

    const memberIds = visibleMembers.map((m) => m.id);
    const memberNames = visibleMembers.map((m) => m.name);

    for (const member of visibleMembers) {
      if (seenIds.has(member.id)) continue;
      seenIds.add(member.id);

      rooms.push({
        id: member.id,
        name: member.name,
        ip: member.ip,
        groupId,
        coordinatorId: coordinator.id,
        coordinatorName: coordinator.name,
        coordinatorIp: coordinator.ip,
        isCoordinator: member.id === coordinator.id,
        memberIds,
        memberNames,
      });
    }
  }

  return rooms;
}

function detectSource(trackUri, mediaUri, didlXml) {
  const combined = `${trackUri || ''} ${mediaUri || ''} ${didlXml || ''}`.toLowerCase();
  if (!combined.trim()) return '';
  if (combined.includes('x-sonos-htastream:')) return 'TV';
  if (combined.includes('x-rincon-stream:')) return 'Line-In';
  if (combined.includes('spotify')) return 'Spotify';
  if (combined.includes('apple') || combined.includes('sid=204')) return 'Apple Music';
  if (combined.includes('amazon') || combined.includes('sid=201')) return 'Amazon Music';
  if (combined.includes('bbc') || combined.includes('sid=313')) return 'BBC Sounds';
  if (combined.includes('tidal') || combined.includes('sid=174')) return 'TIDAL';
  if (combined.includes('soundcloud')) return 'SoundCloud';
  if (combined.includes('youtube')) return 'YouTube Music';
  if (combined.includes('airplay') || combined.includes('x-sonos-vli:')) return 'AirPlay';
  if (
    combined.includes('x-sonosapi-stream:') ||
    combined.includes('x-sonosapi-radio:') ||
    combined.includes('x-rincon-mp3radio:') ||
    combined.includes('hls-radio:') ||
    combined.includes('tunein') ||
    combined.includes('audiobroadcast')
  ) {
    return 'Radio';
  }
  return 'Sonos';
}

function parseStreamContent(rawStreamContent) {
  if (!rawStreamContent) return null;
  const trimmed = rawStreamContent.trim();
  if (!trimmed || trimmed.startsWith('ZPSTR_')) return null;

  // Format: TYPE=SNG|TITLE Song|ARTIST Artist|ALBUM Album
  if (trimmed.includes('|') && /(?:^|\|)(?:TITLE|ARTIST|ALBUM)\s/i.test(trimmed)) {
    const out = { title: '', artist: '', album: '' };
    for (const part of trimmed.split('|')) {
      const t = part.trim();
      if (/^TITLE\s+/i.test(t)) out.title = t.replace(/^TITLE\s+/i, '').trim();
      else if (/^ARTIST\s+/i.test(t)) out.artist = t.replace(/^ARTIST\s+/i, '').trim();
      else if (/^ALBUM\s+/i.test(t)) out.album = t.replace(/^ALBUM\s+/i, '').trim();
    }
    if (out.title || out.artist) return out;
  }

  // Format: "Artist - Song Title"
  const dashIdx = trimmed.indexOf(' - ');
  if (dashIdx > 0 && dashIdx < trimmed.length - 3) {
    return {
      artist: trimmed.slice(0, dashIdx).trim(),
      title: trimmed.slice(dashIdx + 3).trim(),
      album: '',
    };
  }

  return { title: trimmed, artist: '', album: '' };
}

function looksLikeRawStreamFilename(title) {
  if (!title) return true;
  if (/^x-[a-z0-9-]+:/i.test(title)) return true;
  if (/^https?:\/\//i.test(title)) return true;
  if (/\.(mp3|aac|m3u8|pls|flac|wav)(\?.*)?$/i.test(title)) return true;
  return false;
}

function parsePlayMode(rawMode) {
  const m = String(rawMode || 'NORMAL').trim().toUpperCase();
  switch (m) {
    case 'REPEAT_ALL':
      return { playMode: 'REPEAT_ALL', shuffle: false, repeat: 'all' };
    case 'REPEAT_ONE':
      return { playMode: 'REPEAT_ONE', shuffle: false, repeat: 'one' };
    case 'SHUFFLE_NOREPEAT':
      return { playMode: 'SHUFFLE_NOREPEAT', shuffle: true, repeat: 'off' };
    case 'SHUFFLE':
      return { playMode: 'SHUFFLE', shuffle: true, repeat: 'all' };
    case 'SHUFFLE_REPEAT_ONE':
      return { playMode: 'SHUFFLE_REPEAT_ONE', shuffle: true, repeat: 'one' };
    default:
      return { playMode: 'NORMAL', shuffle: false, repeat: 'off' };
  }
}

function buildPlayMode(shuffle, repeat) {
  const r = repeat === 'all' || repeat === 'one' ? repeat : 'off';
  if (shuffle) {
    if (r === 'all') return 'SHUFFLE';
    if (r === 'one') return 'SHUFFLE_REPEAT_ONE';
    return 'SHUFFLE_NOREPEAT';
  }
  if (r === 'all') return 'REPEAT_ALL';
  if (r === 'one') return 'REPEAT_ONE';
  return 'NORMAL';
}

function cleanTimeValue(val) {
  if (!val || val === 'NOT_IMPLEMENTED') return '';
  return val;
}

function isContainerFavorite(uri, metadata) {
  if (!uri) return false;
  if (
    uri.startsWith('x-rincon-cpcontainer:') ||
    uri.startsWith('x-rincon-playlist:') ||
    uri.startsWith('file:///jffs/settings/savedqueues')
  ) {
    return true;
  }
  const upnpClass = extractXmlTag(metadata, 'upnp:class').toLowerCase();
  if (
    upnpClass.startsWith('object.container.playlistcontainer') ||
    upnpClass.startsWith('object.container.album') ||
    upnpClass.startsWith('object.container.genre')
  ) {
    return true;
  }
  return false;
}

export function parseSpotifyUri(input) {
  if (typeof input !== 'string') {
    throw new SonosError('Invalid Spotify URI', 400, 'INVALID_SPOTIFY_URI');
  }
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new SonosError('Invalid Spotify URI', 400, 'INVALID_SPOTIFY_URI');
  }

  const uriMatch = trimmed.match(SPOTIFY_URI_RE);
  if (uriMatch) {
    const type = uriMatch[1];
    const id = uriMatch[2];
    return { type, id, uri: `spotify:${type}:${id}` };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new SonosError('Invalid Spotify URI', 400, 'INVALID_SPOTIFY_URI');
  }

  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.hostname.toLowerCase() !== 'open.spotify.com' ||
    parsedUrl.username ||
    parsedUrl.password ||
    (parsedUrl.port && parsedUrl.port !== '443')
  ) {
    throw new SonosError('Invalid Spotify URL', 400, 'INVALID_SPOTIFY_URI');
  }

  const pathMatch = parsedUrl.pathname.match(SPOTIFY_OPEN_PATH_RE);
  if (!pathMatch) {
    throw new SonosError('Unsupported Spotify URL path', 400, 'INVALID_SPOTIFY_URI');
  }

  const type = pathMatch[1].toLowerCase();
  const id = pathMatch[2];
  return { type, id, uri: `spotify:${type}:${id}` };
}

export function extractSpotifySnFromUri(uri) {
  if (typeof uri !== 'string' || !uri) return null;
  if (!/spotify/i.test(uri)) return null;
  const match = uri.match(/[?&]sn=(\d{1,5})(?:&|$)/i);
  return match ? match[1] : null;
}

export function buildSonosSpotifyShareLink(input, meta = {}) {
  const parsed = typeof input === 'string' ? parseSpotifyUri(input) : input;
  if (!parsed || !parsed.type || !parsed.id) {
    throw new SonosError('Invalid Spotify URI', 400, 'INVALID_SPOTIFY_URI');
  }

  const snRaw = meta?.sn !== undefined && meta?.sn !== null ? String(meta.sn) : '7';
  const sn = /^\d{1,5}$/.test(snRaw) ? snRaw : '7';
  const title =
    typeof meta?.title === 'string' && meta.title.trim()
      ? meta.title.trim().slice(0, 200)
      : 'Spotify';
  const artist =
    typeof meta?.artist === 'string' && meta.artist.trim()
      ? meta.artist.trim().slice(0, 200)
      : '';

  const encodedId = encodeURIComponent(parsed.id);
  let sonosUri;
  let itemId;
  let upnpClass;

  if (parsed.type === 'track') {
    sonosUri = `x-sonos-spotify:spotify%3atrack%3a${encodedId}?sid=9&flags=8224&sn=${sn}`;
    itemId = `00032020spotify%3atrack%3a${encodedId}`;
    upnpClass = 'object.item.audioItem.musicTrack';
  } else if (parsed.type === 'album') {
    sonosUri = `x-rincon-cpcontainer:1004206cspotify%3aalbum%3a${encodedId}?sid=9&flags=8300&sn=${sn}`;
    itemId = `1004206cspotify%3aalbum%3a${encodedId}`;
    upnpClass = 'object.container.album.musicAlbum';
  } else if (parsed.type === 'playlist') {
    sonosUri = `x-rincon-cpcontainer:1006206cspotify%3aplaylist%3a${encodedId}?sid=9&flags=8300&sn=${sn}`;
    itemId = `1006206cspotify%3aplaylist%3a${encodedId}`;
    upnpClass = 'object.container.playlistContainer';
  } else {
    throw new SonosError('Unsupported Spotify type', 400, 'INVALID_SPOTIFY_URI');
  }

  const creatorXml = artist ? `<dc:creator>${escapeXml(artist)}</dc:creator>` : '';
  const metadata =
    '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
    'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" ' +
    'xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' +
    `<item id="${itemId}" parentID="-1" restricted="true">` +
    `<dc:title>${escapeXml(title)}</dc:title>` +
    creatorXml +
    `<upnp:class>${upnpClass}</upnp:class>` +
    '<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON2311_X_#Svc2311-0-Token</desc>' +
    '</item>' +
    '</DIDL-Lite>';

  return {
    type: parsed.type,
    id: parsed.id,
    spotifyUri: parsed.uri,
    uri: sonosUri,
    itemId,
    upnpClass,
    sn,
    metadata,
  };
}

export class SonosService {
  constructor(options = {}) {
    this.defaultRoom = options.defaultRoom || process.env.DEFAULT_SONOS_ROOM || 'Living Room';
    this.getDefaultRoom = typeof options.getDefaultRoom === 'function' ? options.getDefaultRoom : null;
    this.getSeedIps = typeof options.getSeedIps === 'function' ? options.getSeedIps : null;
    this._soapRequest = typeof options.soapRequest === 'function' ? options.soapRequest : soapRequest;

    this.rooms = [];
    this.roomsById = new Map();
    this.roomsByIp = new Map();
    this.discoveredAtMs = 0;
    this._discoveryPromise = null;

    this.favorites = [];
    this.favoritesById = new Map();
    this.favoritesFetchedAtMs = 0;
    this._favoritesPromise = null;

    this._detectedSpotifySn = null;
    this.allowedArtUrls = new Set();
  }

  resolveDefaultRoom(overrideDefaultRoom) {
    if (typeof overrideDefaultRoom === 'string' && overrideDefaultRoom.trim()) {
      return overrideDefaultRoom.trim();
    }
    if (this.getDefaultRoom) {
      try {
        const dynamic = this.getDefaultRoom();
        if (typeof dynamic === 'string' && dynamic.trim()) {
          return dynamic.trim();
        }
      } catch {
        // ignore getter failure
      }
    }
    return this.defaultRoom;
  }

  _rememberAllowedArtUrl(canonicalUrl) {
    if (this.allowedArtUrls.has(canonicalUrl)) {
      // refresh recency in Set iteration order
      this.allowedArtUrls.delete(canonicalUrl);
      this.allowedArtUrls.add(canonicalUrl);
      return;
    }
    this.allowedArtUrls.add(canonicalUrl);
    if (this.allowedArtUrls.size > MAX_ALLOWED_ART_URLS) {
      const oldest = this.allowedArtUrls.values().next().value;
      if (oldest) this.allowedArtUrls.delete(oldest);
    }
  }

  _buildArtProxyUrl(rawArtUri, fallbackRoomId) {
    if (typeof rawArtUri !== 'string') return null;
    const trimmed = rawArtUri.trim();
    if (!trimmed) return null;

    // Relative path on the Sonos speaker (e.g. /getaa?s=1&u=...)
    if (trimmed.startsWith('/')) {
      if (!fallbackRoomId || !isSafeSpeakerArtPath(trimmed)) return null;
      return `/api/sonos/art?roomId=${encodeURIComponent(fallbackRoomId)}&path=${encodeURIComponent(trimmed)}`;
    }

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    if (parsed.username || parsed.password) return null;

    // Local Sonos speaker HTTP URL on port 1400, or external radio HTTP artwork upgraded to HTTPS
    if (parsed.protocol === 'http:') {
      const port = parsed.port ? Number(parsed.port) : 80;
      if (port === SONOS_PORT) {
        const matchedRoom = this.roomsByIp.get(parsed.hostname);
        if (!matchedRoom) return null;
        const localPath = `${parsed.pathname}${parsed.search}`;
        if (!isSafeSpeakerArtPath(localPath)) return null;
        return `/api/sonos/art?roomId=${encodeURIComponent(matchedRoom.id)}&path=${encodeURIComponent(localPath)}`;
      }
      if (port === 80 && !(net.isIP(parsed.hostname) && isBlockedExternalIp(parsed.hostname))) {
        parsed.protocol = 'https:';
        const upgraded = parsed.toString();
        this._rememberAllowedArtUrl(upgraded);
        return `/api/sonos/art?url=${encodeURIComponent(upgraded)}`;
      }
      return null;
    }

    // External HTTPS Sonos / radio / streaming CDN artwork
    if (parsed.protocol === 'https:') {
      if (net.isIP(parsed.hostname) && isBlockedExternalIp(parsed.hostname)) {
        return null;
      }
      const canonical = parsed.toString();
      this._rememberAllowedArtUrl(canonical);
      return `/api/sonos/art?url=${encodeURIComponent(canonical)}`;
    }

    return null;
  }

  async _fetchTopologyFromIps(seedIps) {
    for (const ip of seedIps) {
      try {
        const xml = await soapRequest(
          ip,
          '/ZoneGroupTopology/Control',
          'urn:schemas-upnp-org:service:ZoneGroupTopology:1',
          'GetZoneGroupState',
          {},
        );
        const parsedRooms = parseZoneGroupState(xml);
        if (parsedRooms.length > 0) {
          return parsedRooms;
        }
      } catch {
        // try next seed speaker
      }
    }
    return null;
  }

  async discoverSonos(force = false) {
    const now = Date.now();
    if (!force && this.rooms.length > 0 && now - this.discoveredAtMs < TOPOLOGY_TTL_MS) {
      return {
        discoveredAt: new Date(this.discoveredAtMs).toISOString(),
        rooms: this.rooms,
      };
    }

    if (this._discoveryPromise) {
      return this._discoveryPromise;
    }

    this._discoveryPromise = (async () => {
      try {
        let parsedRooms = null;

        // Fast path: refresh topology via known speaker IPs when not forcing full LAN rediscovery
        if (!force && this.rooms.length > 0) {
          const cachedIps = Array.from(new Set(this.rooms.map((r) => r.ip))).slice(0, 3);
          parsedRooms = await this._fetchTopologyFromIps(cachedIps);
        }

        // Full discovery: macOS Bonjour / Linux Avahi + SSDP UDP + optional SONOS_SEED_IPS fallback
        if (!parsedRooms) {
          const mdnsIps =
            process.platform === 'darwin'
              ? await discoverViaBonjour()
              : process.platform === 'linux'
                ? await discoverViaAvahi()
                : [];
          if (mdnsIps.length > 0) {
            parsedRooms = await this._fetchTopologyFromIps(mdnsIps);
          }

          if (!parsedRooms) {
            const ssdpIps = await discoverViaSsdp();
            const remaining = ssdpIps.filter((ip) => !mdnsIps.includes(ip));
            if (remaining.length > 0) {
              parsedRooms = await this._fetchTopologyFromIps(remaining);
            }
          }

          if (!parsedRooms) {
            const dynamicSeeds = this.getSeedIps
              ? this.getSeedIps().filter((ip) => isPrivateIPv4(ip))
              : getConfiguredSeedIps();
            const seedIps = dynamicSeeds.filter((ip) => !mdnsIps.includes(ip));
            if (seedIps.length > 0) {
              parsedRooms = await this._fetchTopologyFromIps(seedIps);
            }
          }

          // Final fallback: try any previously cached speaker IPs if force rediscovery saw nothing
          if (!parsedRooms && this.rooms.length > 0) {
            const cachedIps = Array.from(new Set(this.rooms.map((r) => r.ip))).slice(0, 4);
            parsedRooms = await this._fetchTopologyFromIps(cachedIps);
          }
        }

        if (parsedRooms && parsedRooms.length > 0) {
          this.rooms = parsedRooms;
          this.roomsById = new Map(parsedRooms.map((r) => [r.id, r]));
          this.roomsByIp = new Map(parsedRooms.map((r) => [r.ip, r]));
          this.discoveredAtMs = Date.now();
        } else if (this.rooms.length === 0) {
          this.discoveredAtMs = Date.now();
        }

        return {
          discoveredAt: new Date(this.discoveredAtMs).toISOString(),
          rooms: this.rooms,
        };
      } finally {
        this._discoveryPromise = null;
      }
    })();

    return this._discoveryPromise;
  }

  async _refreshTopologyFast() {
    if (this.rooms.length === 0) {
      return this.discoverSonos(true);
    }
    const cachedIps = Array.from(new Set(this.rooms.map((r) => r.ip))).slice(0, 3);
    const parsedRooms = await this._fetchTopologyFromIps(cachedIps);
    if (parsedRooms && parsedRooms.length > 0) {
      this.rooms = parsedRooms;
      this.roomsById = new Map(parsedRooms.map((r) => [r.id, r]));
      this.roomsByIp = new Map(parsedRooms.map((r) => [r.ip, r]));
      this.discoveredAtMs = Date.now();
    }
  }

  async getFavorites(force = false) {
    const now = Date.now();
    if (!force && this.favoritesFetchedAtMs > 0 && now - this.favoritesFetchedAtMs < FAVORITES_TTL_MS) {
      return this.favorites;
    }

    if (this._favoritesPromise) {
      return this._favoritesPromise;
    }

    this._favoritesPromise = (async () => {
      try {
        if (this.rooms.length === 0) {
          await this.discoverSonos(false);
        }
        if (this.rooms.length === 0) {
          return [];
        }

        let browseXml = null;
        let speakerUsed = null;
        for (const room of this.rooms.slice(0, 3)) {
          try {
            browseXml = await soapRequest(
              room.ip,
              '/MediaServer/ContentDirectory/Control',
              'urn:schemas-upnp-org:service:ContentDirectory:1',
              'Browse',
              {
                ObjectID: 'FV:2',
                BrowseFlag: 'BrowseDirectChildren',
                Filter: '*',
                StartingIndex: 0,
                RequestedCount: 100,
                SortCriteria: '',
              },
            );
            speakerUsed = room;
            break;
          } catch {
            // try next speaker
          }
        }

        if (!browseXml || !speakerUsed) {
          return this.favorites;
        }

        const didl = extractXmlTag(browseXml, 'Result');
        const items = [];
        const itemRe = /<item\b([^>]*)>([\s\S]*?)<\/item>/gi;
        let match;

        while ((match = itemRe.exec(didl)) !== null) {
          const attrs = parseXmlAttributes(match[1]);
          const body = match[2];
          const id = attrs.id || '';
          const title = extractXmlTag(body, 'dc:title');
          const uri = extractXmlTag(body, 'res');
          const metadata = extractXmlTag(body, 'r:resMD');
          const rawArt = extractXmlTag(body, 'upnp:albumArtURI');

          if (!id || !uri) continue;

          const detectedSn = extractSpotifySnFromUri(uri);
          if (detectedSn) {
            this._detectedSpotifySn = detectedSn;
          }

          let artSource = rawArt;
          const tuneInMatch = uri.match(/^x-sonosapi-stream:(s\d+)\b/i);
          if (tuneInMatch && (!artSource || /^http:\/\/d1i6vahw24eb07\.cloudfront\.net\//i.test(artSource))) {
            artSource = `https://cdn-profiles.tunein.com/${tuneInMatch[1].toLowerCase()}/images/logoq.png`;
          }

          items.push({
            id,
            title: title || 'Untitled Favourite',
            uri,
            metadata,
            artProxyUrl: this._buildArtProxyUrl(artSource, speakerUsed.id),
          });
        }

        this.favorites = items;
        this.favoritesById = new Map(items.map((f) => [f.id, f]));
        this.favoritesFetchedAtMs = Date.now();
        return this.favorites;
      } finally {
        this._favoritesPromise = null;
      }
    })();

    return this._favoritesPromise;
  }

  async _queryCoordinatorPlayback(coordinator) {
    const [transportRes, positionRes, mediaRes, settingsRes] = await Promise.allSettled([
      soapRequest(
        coordinator.ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetTransportInfo',
        { InstanceID: 0 },
      ),
      soapRequest(
        coordinator.ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetPositionInfo',
        { InstanceID: 0 },
      ),
      soapRequest(
        coordinator.ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetMediaInfo',
        { InstanceID: 0 },
      ),
      soapRequest(
        coordinator.ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetTransportSettings',
        { InstanceID: 0 },
      ),
    ]);

    const transportState =
      transportRes.status === 'fulfilled'
        ? extractXmlTag(transportRes.value, 'CurrentTransportState') || 'STOPPED'
        : 'STOPPED';

    const playModeInfo =
      settingsRes.status === 'fulfilled'
        ? parsePlayMode(extractXmlTag(settingsRes.value, 'PlayMode'))
        : parsePlayMode('NORMAL');

    const posXml = positionRes.status === 'fulfilled' ? positionRes.value : '';
    const mediaXml = mediaRes.status === 'fulfilled' ? mediaRes.value : '';
    const parsedTrackNum = Number.parseInt(extractXmlTag(posXml, 'Track'), 10);
    const queueTrackNumber = Number.isInteger(parsedTrackNum) && parsedTrackNum > 0 ? parsedTrackNum : null;

    const cleanVal = (v) => (v && v !== 'NOT_IMPLEMENTED' ? v : '');

    const trackUri = cleanVal(extractXmlTag(posXml, 'TrackURI'));
    const durationRaw = cleanTimeValue(extractXmlTag(posXml, 'TrackDuration'));
    const positionRaw = cleanTimeValue(extractXmlTag(posXml, 'RelTime'));
    const trackMetaDidl = cleanVal(extractXmlTag(posXml, 'TrackMetaData'));

    const mediaUri = cleanVal(extractXmlTag(mediaXml, 'CurrentURI'));
    const mediaMetaDidl = cleanVal(extractXmlTag(mediaXml, 'CurrentURIMetaData'));

    const detectedSn = extractSpotifySnFromUri(trackUri) || extractSpotifySnFromUri(mediaUri);
    if (detectedSn) {
      this._detectedSpotifySn = detectedSn;
    }

    const didlTitle = extractXmlTag(trackMetaDidl, 'dc:title');
    const didlArtist = extractXmlTag(trackMetaDidl, 'dc:creator');
    const didlAlbum = extractXmlTag(trackMetaDidl, 'upnp:album');
    const didlArt = extractXmlTag(trackMetaDidl, 'upnp:albumArtURI');
    const rawStreamContent = extractXmlTag(trackMetaDidl, 'r:streamContent');

    const mediaTitle = extractXmlTag(mediaMetaDidl, 'dc:title');
    const mediaArt = extractXmlTag(mediaMetaDidl, 'upnp:albumArtURI');

    const source = detectSource(trackUri, mediaUri, `${trackMetaDidl} ${mediaMetaDidl}`);
    const parsedStream = parseStreamContent(rawStreamContent);

    let title = didlTitle;
    let artist = didlArtist;
    let album = didlAlbum;

    if (source === 'TV') {
      title = !looksLikeRawStreamFilename(didlTitle) ? didlTitle : 'TV Audio';
      artist = artist || '';
      album = album || '';
    } else if (parsedStream) {
      if (looksLikeRawStreamFilename(title) || !artist) {
        title = parsedStream.title || title;
        artist = parsedStream.artist || artist || mediaTitle;
        album = parsedStream.album || album || (artist !== mediaTitle ? mediaTitle : '');
      }
    } else if (looksLikeRawStreamFilename(title)) {
      title = mediaTitle || (source === 'Line-In' ? 'Line-In' : '');
    }

    if (!album && mediaTitle && mediaTitle !== title && mediaTitle !== artist) {
      album = mediaTitle;
    }

    let chosenArt = didlArt || mediaArt;
    const streamTuneIn = (mediaUri || trackUri).match(/^x-sonosapi-stream:(s\d+)\b/i);
    if (
      streamTuneIn &&
      (!chosenArt || /^http:\/\/d1i6vahw24eb07\.cloudfront\.net\//i.test(chosenArt))
    ) {
      chosenArt = `https://cdn-profiles.tunein.com/${streamTuneIn[1].toLowerCase()}/images/logoq.png`;
    }
    const artProxyUrl = this._buildArtProxyUrl(chosenArt, coordinator.id);

    const hasRealDuration = Boolean(durationRaw && durationRaw !== '0:00:00');
    const duration = hasRealDuration ? durationRaw : '';
    const position = hasRealDuration ? positionRaw : '';
    const usingQueue = mediaUri.startsWith('x-rincon-queue:');
    const combinedRadioUri = `${mediaUri || ''} ${trackUri || ''}`.toLowerCase();
    const isRadio =
      !usingQueue &&
      (source === 'Radio' ||
        source === 'BBC Sounds' ||
        combinedRadioUri.includes('x-sonosapi-stream:') ||
        combinedRadioUri.includes('x-sonosapi-radio:') ||
        combinedRadioUri.includes('x-rincon-mp3radio:') ||
        combinedRadioUri.includes('hls-radio:'));
    const stationName = isRadio
      ? (mediaTitle && !looksLikeRawStreamFilename(mediaTitle)
          ? mediaTitle
          : !looksLikeRawStreamFilename(title)
            ? title
            : album || 'Radio')
      : '';
    const isLiveStream =
      !usingQueue &&
      (source === 'Radio' ||
        source === 'BBC Sounds' ||
        source === 'TV' ||
        source === 'Line-In' ||
        isRadio ||
        (!hasRealDuration && Boolean(mediaUri)));

    let spotifyUri = null;
    for (const rawCandidate of [trackUri, mediaUri]) {
      if (!rawCandidate) continue;
      let decoded = rawCandidate;
      try {
        decoded = decodeURIComponent(rawCandidate);
      } catch {
        decoded = rawCandidate;
      }
      const spMatch = decoded.match(/spotify:(track|album|playlist):([A-Za-z0-9]{1,64})/);
      if (spMatch) {
        spotifyUri = `spotify:${spMatch[1]}:${spMatch[2]}`;
        break;
      }
    }

    return {
      transportState,
      playMode: playModeInfo.playMode,
      shuffle: playModeInfo.shuffle,
      repeat: playModeInfo.repeat,
      queueTrackNumber: usingQueue ? queueTrackNumber : null,
      usingQueue,
      isLiveStream,
      track: {
        title: title || '',
        artist: artist || '',
        album: album || '',
        artProxyUrl,
        duration,
        position,
        source,
        spotifyUri,
        isRadio,
        stationName,
        streamUri: isRadio ? mediaUri || trackUri || '' : '',
      },
    };
  }

  async _queryRoomRendering(room) {
    const [volRes, muteRes] = await Promise.allSettled([
      soapRequest(
        room.ip,
        '/MediaRenderer/RenderingControl/Control',
        'urn:schemas-upnp-org:service:RenderingControl:1',
        'GetVolume',
        { InstanceID: 0, Channel: 'Master' },
      ),
      soapRequest(
        room.ip,
        '/MediaRenderer/RenderingControl/Control',
        'urn:schemas-upnp-org:service:RenderingControl:1',
        'GetMute',
        { InstanceID: 0, Channel: 'Master' },
      ),
    ]);

    const parsedVol =
      volRes.status === 'fulfilled'
        ? Number.parseInt(extractXmlTag(volRes.value, 'CurrentVolume'), 10)
        : 0;
    const volume = Number.isFinite(parsedVol) ? Math.max(0, Math.min(100, parsedVol)) : 0;

    const muted =
      muteRes.status === 'fulfilled'
        ? extractXmlTag(muteRes.value, 'CurrentMute') === '1'
        : false;

    return { volume, muted };
  }

  async getSonosState(defaultRoomOverride) {
    const defaultRoom = this.resolveDefaultRoom(defaultRoomOverride);
    await this.discoverSonos(false);

    if (this.rooms.length === 0) {
      return {
        discoveredAt: this.discoveredAtMs ? new Date(this.discoveredAtMs).toISOString() : new Date().toISOString(),
        defaultRoom,
        rooms: [],
        favorites: [],
      };
    }

    // Query each unique group coordinator ONCE
    const coordinators = new Map();
    for (const room of this.rooms) {
      if (!coordinators.has(room.coordinatorId)) {
        coordinators.set(room.coordinatorId, {
          id: room.coordinatorId,
          ip: room.coordinatorIp,
        });
      }
    }

    const coordEntries = Array.from(coordinators.values());

    const [playbackResults, renderingResults, favorites] = await Promise.all([
      Promise.all(
        coordEntries.map(async (coord) => [coord.id, await this._queryCoordinatorPlayback(coord)]),
      ),
      Promise.all(this.rooms.map(async (room) => [room.id, await this._queryRoomRendering(room)])),
      this.getFavorites(false),
    ]);

    const playbackByCoord = new Map(playbackResults);
    const renderingByRoom = new Map(renderingResults);

    const enrichedRooms = this.rooms.map((room) => {
      const playback = playbackByCoord.get(room.coordinatorId) || {
        transportState: 'STOPPED',
        track: {
          title: '',
          artist: '',
          album: '',
          artProxyUrl: null,
          duration: '',
          position: '',
          source: '',
        },
      };
      const rendering = renderingByRoom.get(room.id) || { volume: 0, muted: false };

      return {
        id: room.id,
        name: room.name,
        ip: room.ip,
        coordinatorId: room.coordinatorId,
        coordinatorName: room.coordinatorName,
        memberNames: room.memberNames,
        isCoordinator: room.isCoordinator,
        transportState: playback.transportState,
        playMode: playback.playMode || 'NORMAL',
        shuffle: Boolean(playback.shuffle),
        repeat: playback.repeat || 'off',
        queueTrackNumber: playback.queueTrackNumber ?? null,
        usingQueue: Boolean(playback.usingQueue),
        isLiveStream: Boolean(playback.isLiveStream),
        volume: rendering.volume,
        muted: rendering.muted,
        track: playback.track,
      };
    });

    // Sort with defaultRoom first, then alphabetically by room name
    const defaultRoomLower = defaultRoom.toLowerCase();
    enrichedRooms.sort((a, b) => {
      const aDef = a.name.toLowerCase() === defaultRoomLower ? 0 : 1;
      const bDef = b.name.toLowerCase() === defaultRoomLower ? 0 : 1;
      if (aDef !== bDef) return aDef - bDef;
      return a.name.localeCompare(b.name);
    });

    return {
      discoveredAt: new Date(this.discoveredAtMs).toISOString(),
      defaultRoom,
      rooms: enrichedRooms,
      favorites,
    };
  }

  async refresh(defaultRoomOverride) {
    this.favoritesFetchedAtMs = 0;
    await this.discoverSonos(true);
    return this.getSonosState(defaultRoomOverride);
  }

  async _requireRoom(roomId) {
    if (typeof roomId !== 'string' || !RINCON_ID_RE.test(roomId)) {
      throw new SonosError('Invalid room ID', 400, 'INVALID_ROOM_ID');
    }
    if (this.roomsById.size === 0) {
      await this.discoverSonos(false);
    }
    const room = this.roomsById.get(roomId);
    if (!room) {
      throw new SonosError('Room not found', 404, 'ROOM_NOT_FOUND');
    }
    return room;
  }

  async controlTransport(roomId, action) {
    const validActions = new Set(['play', 'pause', 'toggle', 'next', 'previous']);
    if (!validActions.has(action)) {
      throw new SonosError('Invalid transport action', 400, 'INVALID_ACTION');
    }
    const room = await this._requireRoom(roomId);
    const ip = room.coordinatorIp;

    let resolvedAction = action;
    if (action === 'toggle') {
      const infoXml = await soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetTransportInfo',
        { InstanceID: 0 },
      );
      const current = extractXmlTag(infoXml, 'CurrentTransportState');
      resolvedAction = current === 'PLAYING' || current === 'TRANSITIONING' ? 'pause' : 'play';
    }

    if (resolvedAction === 'play') {
      try {
        await soapRequest(
          ip,
          '/MediaRenderer/AVTransport/Control',
          'urn:schemas-upnp-org:service:AVTransport:1',
          'Play',
          { InstanceID: 0, Speed: 1 },
        );
      } catch (playErr) {
        // If Sonos was idle/stopped long enough that the transport URI went stale (e.g. UPnP 701/714),
        // re-attach the coordinator's local queue and retry Play once.
        const coordId = room.coordinatorId || room.id;
        if (coordId) {
          try {
            await soapRequest(
              ip,
              '/MediaRenderer/AVTransport/Control',
              'urn:schemas-upnp-org:service:AVTransport:1',
              'SetAVTransportURI',
              {
                InstanceID: 0,
                CurrentURI: `x-rincon-queue:${coordId}#0`,
                CurrentURIMetaData: '',
              },
            );
            await soapRequest(
              ip,
              '/MediaRenderer/AVTransport/Control',
              'urn:schemas-upnp-org:service:AVTransport:1',
              'Play',
              { InstanceID: 0, Speed: 1 },
            );
          } catch {
            throw playErr;
          }
        } else {
          throw playErr;
        }
      }
    } else if (resolvedAction === 'pause') {
      await soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'Pause',
        { InstanceID: 0 },
      );
    } else if (resolvedAction === 'next') {
      await soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'Next',
        { InstanceID: 0 },
      );
    } else if (resolvedAction === 'previous') {
      await soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'Previous',
        { InstanceID: 0 },
      );
    }

    return { roomId: room.id, action: resolvedAction };
  }

  async seek(roomId, positionSeconds) {
    if (
      typeof positionSeconds !== 'number' ||
      !Number.isFinite(positionSeconds) ||
      positionSeconds < 0 ||
      positionSeconds > 86400
    ) {
      throw new SonosError('positionSeconds must be between 0 and 86400', 400, 'INVALID_SEEK');
    }
    const room = await this._requireRoom(roomId);
    const totalSec = Math.max(0, Math.floor(positionSeconds));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const target = `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    await soapRequest(
      room.coordinatorIp,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Seek',
      { InstanceID: 0, Unit: 'REL_TIME', Target: target },
    );

    return {
      roomId: room.id,
      roomName: room.name,
      positionSeconds: totalSec,
      target,
    };
  }

  async setPlayMode(roomId, { shuffle, repeat } = {}) {
    const room = await this._requireRoom(roomId);
    const ip = room.coordinatorIp;

    let current = parsePlayMode('NORMAL');
    try {
      const settingsXml = await soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetTransportSettings',
        { InstanceID: 0 },
      );
      current = parsePlayMode(extractXmlTag(settingsXml, 'PlayMode'));
    } catch {
      // Fall back to defaults if GetTransportSettings is unavailable
    }

    const nextShuffle = typeof shuffle === 'boolean' ? shuffle : current.shuffle;
    const nextRepeat =
      repeat === 'off' || repeat === 'all' || repeat === 'one' ? repeat : current.repeat;
    const newPlayMode = buildPlayMode(nextShuffle, nextRepeat);

    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'SetPlayMode',
      { InstanceID: 0, NewPlayMode: newPlayMode },
    );

    return {
      roomId: room.id,
      roomName: room.name,
      playMode: newPlayMode,
      shuffle: nextShuffle,
      repeat: nextRepeat,
    };
  }

  async getQueue(roomId, { start, count = 60 } = {}) {
    const room = await this._requireRoom(roomId);
    const ip = room.coordinatorIp;
    const explicitStart = start !== undefined && start !== null && Number.isFinite(Number(start));
    const clampedCount = Math.max(1, Math.min(100, Math.floor(Number(count) || 60)));

    const [posRes, mediaRes] = await Promise.allSettled([
      soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetPositionInfo',
        { InstanceID: 0 },
      ),
      soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'GetMediaInfo',
        { InstanceID: 0 },
      ),
    ]);

    const mediaXml = mediaRes.status === 'fulfilled' ? mediaRes.value : '';
    const currentMediaUri = extractXmlTag(mediaXml, 'CurrentURI');
    const usingQueue = currentMediaUri.startsWith('x-rincon-queue:');

    if (!usingQueue && currentMediaUri) {
      const lowerUri = currentMediaUri.toLowerCase();
      let sourceMode = 'external';
      let message = 'Up Next is managed by the active external source.';
      if (lowerUri.startsWith('x-sonos-vli:') && lowerUri.includes('spotify')) {
        sourceMode = 'spotify-connect';
        message =
          'Playing via Spotify Connect (started from your phone). Your phone’s Spotify playlist is what plays next — Sonos does not share Spotify Connect’s cloud queue locally, so check Up Next in the Spotify app (or pick any album from the Jukebox shelf).';
      } else if (
        lowerUri.startsWith('x-sonosapi-stream:') ||
        lowerUri.startsWith('x-sonosapi-radio:') ||
        lowerUri.startsWith('x-rincon-mp3radio:')
      ) {
        sourceMode = 'radio';
        message = 'Live radio stream — no track queue available.';
      } else if (lowerUri.startsWith('x-sonos-htastream:')) {
        sourceMode = 'tv';
        message = 'TV audio input is active on this speaker.';
      }
      return {
        roomId: room.id,
        roomName: room.name,
        usingQueue: false,
        sourceMode,
        message,
        currentTrackNumber: null,
        total: 0,
        items: [],
      };
    }

    const posXml = posRes.status === 'fulfilled' ? posRes.value : '';
    const parsedCurrent = Number.parseInt(extractXmlTag(posXml, 'Track'), 10);
    const currentTrackNumber =
      usingQueue && Number.isInteger(parsedCurrent) && parsedCurrent > 0 ? parsedCurrent : null;

    // When start isn't specified, begin right at the currently playing track so "Up Next" shows what plays next
    const clampedStart = explicitStart
      ? Math.max(0, Math.floor(Number(start)))
      : currentTrackNumber && currentTrackNumber > 1
        ? currentTrackNumber - 1
        : 0;

    let browseXml;
    try {
      browseXml = await soapRequest(
        ip,
        '/MediaServer/ContentDirectory/Control',
        'urn:schemas-upnp-org:service:ContentDirectory:1',
        'Browse',
        {
          ObjectID: 'Q:0',
          BrowseFlag: 'BrowseDirectChildren',
          Filter: '*',
          StartingIndex: clampedStart,
          RequestedCount: clampedCount,
          SortCriteria: '',
        },
      );
    } catch (err) {
      throw err || new SonosError('Unable to load Sonos queue', 502, 'QUEUE_FETCH_FAILED');
    }

    const totalMatches = Number.parseInt(extractXmlTag(browseXml, 'TotalMatches'), 10);
    const didl = extractXmlTag(browseXml, 'Result');

    const items = [];
    const itemRe = /<item\b([^>]*)>([\s\S]*?)<\/item>/gi;
    let match;
    let offset = 0;

    while ((match = itemRe.exec(didl)) !== null) {
      const attrs = parseXmlAttributes(match[1]);
      const body = match[2];
      const trackNumber = clampedStart + offset + 1;
      offset += 1;

      const title = extractXmlTag(body, 'dc:title') || `Track ${trackNumber}`;
      const artist = extractXmlTag(body, 'dc:creator') || '';
      const album = extractXmlTag(body, 'upnp:album') || '';
      const rawArt = extractXmlTag(body, 'upnp:albumArtURI');

      items.push({
        id: attrs.id || `Q:0/${trackNumber}`,
        trackNumber,
        title,
        artist,
        album,
        artProxyUrl: this._buildArtProxyUrl(rawArt, room.coordinatorId),
        isCurrent: usingQueue && currentTrackNumber === trackNumber,
      });
    }

    return {
      roomId: room.id,
      roomName: room.name,
      usingQueue,
      currentTrackNumber,
      total: Number.isFinite(totalMatches) ? totalMatches : items.length,
      items,
    };
  }

  async playQueueTrack(roomId, trackNumber) {
    if (!Number.isInteger(trackNumber) || trackNumber < 1 || trackNumber > 10000) {
      throw new SonosError('trackNumber must be an integer >= 1', 400, 'INVALID_TRACK_NUMBER');
    }
    const room = await this._requireRoom(roomId);
    const ip = room.coordinatorIp;

    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'SetAVTransportURI',
      {
        InstanceID: 0,
        CurrentURI: `x-rincon-queue:${room.coordinatorId}#0`,
        CurrentURIMetaData: '',
      },
    );

    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Seek',
      { InstanceID: 0, Unit: 'TRACK_NR', Target: String(trackNumber) },
    );

    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Play',
      { InstanceID: 0, Speed: 1 },
    );

    return {
      roomId: room.id,
      roomName: room.name,
      trackNumber,
    };
  }

  async setVolume(roomId, { volume, delta } = {}) {
    const room = await this._requireRoom(roomId);
    let targetVolume;

    if (volume !== undefined) {
      if (typeof volume !== 'number' || !Number.isInteger(volume) || volume < 0 || volume > 100) {
        throw new SonosError('Volume must be an integer between 0 and 100', 400, 'INVALID_VOLUME');
      }
      targetVolume = Math.max(0, Math.min(100, volume));
    } else if (delta !== undefined) {
      if (typeof delta !== 'number' || !Number.isInteger(delta) || delta < -20 || delta > 20) {
        throw new SonosError('Delta must be an integer between -20 and 20', 400, 'INVALID_DELTA');
      }
      const volXml = await soapRequest(
        room.ip,
        '/MediaRenderer/RenderingControl/Control',
        'urn:schemas-upnp-org:service:RenderingControl:1',
        'GetVolume',
        { InstanceID: 0, Channel: 'Master' },
      );
      const current = Number.parseInt(extractXmlTag(volXml, 'CurrentVolume'), 10);
      const base = Number.isFinite(current) ? current : 0;
      targetVolume = Math.max(0, Math.min(100, base + delta));
    } else {
      throw new SonosError('Either volume or delta is required', 400, 'MISSING_VOLUME');
    }

    await soapRequest(
      room.ip,
      '/MediaRenderer/RenderingControl/Control',
      'urn:schemas-upnp-org:service:RenderingControl:1',
      'SetVolume',
      { InstanceID: 0, Channel: 'Master', DesiredVolume: targetVolume },
    );

    return { roomId: room.id, volume: targetVolume };
  }

  async setMute(roomId, muted) {
    if (typeof muted !== 'boolean') {
      throw new SonosError('muted must be a boolean', 400, 'INVALID_MUTE');
    }
    const room = await this._requireRoom(roomId);

    await soapRequest(
      room.ip,
      '/MediaRenderer/RenderingControl/Control',
      'urn:schemas-upnp-org:service:RenderingControl:1',
      'SetMute',
      { InstanceID: 0, Channel: 'Master', DesiredMute: muted ? 1 : 0 },
    );

    return { roomId: room.id, muted };
  }

  async _playViaQueue(room, favorite) {
    const ip = room.coordinatorIp;
    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'RemoveAllTracksFromQueue',
      { InstanceID: 0 },
    );
    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'AddURIToQueue',
      {
        InstanceID: 0,
        EnqueuedURI: favorite.uri,
        EnqueuedURIMetaData: favorite.metadata || '',
        DesiredFirstTrackNumberEnqueued: 0,
        EnqueueAsNext: 0,
      },
    );
    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'SetAVTransportURI',
      {
        InstanceID: 0,
        CurrentURI: `x-rincon-queue:${room.coordinatorId}#0`,
        CurrentURIMetaData: '',
      },
    );
    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Play',
      { InstanceID: 0, Speed: 1 },
    );
  }

  async playFavorite(roomId, favoriteId) {
    if (typeof favoriteId !== 'string' || favoriteId.length === 0 || favoriteId.length > 128) {
      throw new SonosError('Invalid favoriteId', 400, 'INVALID_FAVORITE_ID');
    }
    const room = await this._requireRoom(roomId);

    if (this.favoritesById.size === 0) {
      await this.getFavorites(false);
    }
    // Strictly match against cached favorites allow-list
    const favorite = this.favoritesById.get(favoriteId);
    if (!favorite) {
      throw new SonosError('Favorite not found', 404, 'FAVORITE_NOT_FOUND');
    }

    const ip = room.coordinatorIp;
    if (isContainerFavorite(favorite.uri, favorite.metadata)) {
      await this._playViaQueue(room, favorite);
    } else {
      try {
        await soapRequest(
          ip,
          '/MediaRenderer/AVTransport/Control',
          'urn:schemas-upnp-org:service:AVTransport:1',
          'SetAVTransportURI',
          {
            InstanceID: 0,
            CurrentURI: favorite.uri,
            CurrentURIMetaData: favorite.metadata || '',
          },
        );
        await soapRequest(
          ip,
          '/MediaRenderer/AVTransport/Control',
          'urn:schemas-upnp-org:service:AVTransport:1',
          'Play',
          { InstanceID: 0, Speed: 1 },
        );
      } catch (err) {
        if (err?.upnpErrorCode === '714' || err?.upnpErrorCode === '800' || err?.upnpErrorCode === '402') {
          await this._playViaQueue(room, favorite);
        } else {
          throw err;
        }
      }
    }

    return { roomId: room.id, favoriteId: favorite.id, title: favorite.title };
  }

  async playRadioStream(roomId, { title = 'Live Radio', streamUrl = '', tuneinId = '', artUrl = '' } = {}) {
    const room = await this._requireRoom(roomId);
    const cleanTitle = String(title || 'Live Radio').trim().slice(0, 120) || 'Live Radio';
    const cleanArt =
      typeof artUrl === 'string' && /^https?:\/\//i.test(artUrl.trim()) ? artUrl.trim().slice(0, 500) : '';

    let sonosUri = '';
    let itemId = 'R:0/0/0';
    let descToken = 'SA_RINCON65031_';

    const cleanTuneIn = String(tuneinId || '').trim();
    if (/^s\d{1,12}$/i.test(cleanTuneIn)) {
      let sid = '333';
      let sn = '7';
      for (const fav of this.favorites || []) {
        const m = String(fav.uri || '').match(/^x-sonosapi-stream:s\d+\?sid=(\d+)&flags=\d+&sn=(\d+)/i);
        if (m) {
          sid = m[1];
          sn = m[2];
          break;
        }
      }
      sonosUri = `x-sonosapi-stream:${cleanTuneIn.toLowerCase()}?sid=${sid}&flags=32&sn=${sn}`;
      itemId = `F00092020${cleanTuneIn.toLowerCase()}`;
      descToken = sid === '333' ? 'SA_RINCON85255_' : 'SA_RINCON65031_';
    } else if (typeof streamUrl === 'string' && streamUrl.trim()) {
      let parsed;
      try {
        parsed = new URL(streamUrl.trim());
      } catch {
        throw new SonosError('Invalid radio stream URL', 400, 'INVALID_STREAM_URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new SonosError('Radio stream URL must use http or https', 400, 'INVALID_STREAM_URL');
      }
      const host = parsed.hostname.toLowerCase();
      if (
        !host ||
        host === 'localhost' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        host === '::1' ||
        host.startsWith('fe80:') ||
        host.startsWith('fc') ||
        host.startsWith('fd')
      ) {
        throw new SonosError('Private/local stream URLs are not allowed', 400, 'INVALID_STREAM_URL');
      }
      const lowerPath = parsed.pathname.toLowerCase();
      if (lowerPath.endsWith('.m3u8')) {
        sonosUri = `hls-radio://${parsed.host}${parsed.pathname}${parsed.search}`;
      } else {
        sonosUri = `x-rincon-mp3radio://${parsed.host}${parsed.pathname}${parsed.search}`;
      }
    } else {
      throw new SonosError('Either tuneinId or streamUrl is required', 400, 'MISSING_STREAM');
    }

    const artXml = cleanArt ? `<upnp:albumArtURI>${escapeXml(cleanArt)}</upnp:albumArtURI>` : '';
    const didl =
      '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
      'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
      'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" ' +
      'xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' +
      `<item id="${escapeXml(itemId)}" parentID="R:0/0" restricted="true">` +
      `<dc:title>${escapeXml(cleanTitle)}</dc:title>` +
      '<upnp:class>object.item.audioItem.audioBroadcast</upnp:class>' +
      artXml +
      `<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">${descToken}</desc>` +
      '</item></DIDL-Lite>';

    const ip = room.coordinatorIp;
    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'SetAVTransportURI',
      {
        InstanceID: 0,
        CurrentURI: sonosUri,
        CurrentURIMetaData: didl,
      },
    );
    await soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Play',
      { InstanceID: 0, Speed: 1 },
    );

    return { roomId: room.id, title: cleanTitle, uri: sonosUri };
  }

  async deleteFavorite(favoriteId) {
    if (typeof favoriteId !== 'string' || favoriteId.length === 0 || favoriteId.length > 128) {
      throw new SonosError('Invalid favoriteId', 400, 'INVALID_FAVORITE_ID');
    }
    if (!favoriteId.startsWith('FV:2/')) {
      throw new SonosError('Only Sonos Favourites (FV:2) can be removed', 400, 'INVALID_FAVORITE_ID');
    }
    if (this.rooms.length === 0) {
      await this.discover();
    }
    if (this.rooms.length === 0) {
      throw new SonosError('No Sonos speakers found', 503, 'NO_SPEAKERS');
    }
    if (this.favoritesById.size === 0) {
      await this.getFavorites(false);
    }

    const favorite = this.favoritesById.get(favoriteId);
    if (!favorite) {
      throw new SonosError('Favourite not found', 404, 'FAVORITE_NOT_FOUND');
    }

    let lastErr = null;
    let deleted = false;
    for (const room of this.rooms.slice(0, 3)) {
      try {
        await soapRequest(
          room.ip,
          '/MediaServer/ContentDirectory/Control',
          'urn:schemas-upnp-org:service:ContentDirectory:1',
          'DestroyObject',
          { ObjectID: favorite.id },
        );
        deleted = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!deleted) {
      throw lastErr || new SonosError('Unable to remove Sonos favourite', 502, 'DELETE_FAVORITE_FAILED');
    }

    this.favoritesFetchedAtMs = 0;
    const favorites = await this.getFavorites(true);
    return {
      deletedId: favorite.id,
      title: favorite.title,
      favorites,
    };
  }

  _detectSpotifySn() {
    if (this._detectedSpotifySn) {
      return this._detectedSpotifySn;
    }
    for (const fav of this.favorites) {
      const sn = extractSpotifySnFromUri(fav.uri);
      if (sn) {
        this._detectedSpotifySn = sn;
        return sn;
      }
    }
    return '7';
  }

  async playSpotifyUri(roomId, uri, meta = {}) {
    const parsed = parseSpotifyUri(uri);
    const room = await this._requireRoom(roomId);
    const ip = room.coordinatorIp;

    const preferredSn =
      meta?.sn !== undefined && meta?.sn !== null ? String(meta.sn) : this._detectSpotifySn();
    const candidates = [preferredSn];
    if (preferredSn !== '0') {
      candidates.push('0');
    }

    // Clear any leftover tracks from previous sessions so unrequested old queue songs never start playing
    try {
      await this._soapRequest(
        ip,
        '/MediaRenderer/AVTransport/Control',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'RemoveAllTracksFromQueue',
        { InstanceID: 0 },
      );
    } catch {
      // Best effort — continue if queue was already empty
    }

    let addRes = null;
    let lastErr = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const shareLink = buildSonosSpotifyShareLink(parsed, {
        title: meta?.title,
        artist: meta?.artist,
        sn: candidates[i],
      });
      try {
        addRes = await this._soapRequest(
          ip,
          '/MediaRenderer/AVTransport/Control',
          'urn:schemas-upnp-org:service:AVTransport:1',
          'AddURIToQueue',
          {
            InstanceID: 0,
            EnqueuedURI: shareLink.uri,
            EnqueuedURIMetaData: shareLink.metadata,
            DesiredFirstTrackNumberEnqueued: 0,
            EnqueueAsNext: 0,
          },
        );
        this._detectedSpotifySn = shareLink.sn;
        break;
      } catch (err) {
        lastErr = err;
        // Only retry with fallback sn if speaker returned a UPnP SOAP fault
        if (!err?.upnpErrorCode) {
          throw err;
        }
      }
    }

    if (!addRes) {
      throw lastErr || new SonosError('Unable to enqueue Spotify item on Sonos', 502, 'SPOTIFY_ENQUEUE_FAILED');
    }

    const parsedTrackNum = Number.parseInt(extractXmlTag(addRes, 'FirstTrackNumberEnqueued'), 10);
    const trackNum = Number.isInteger(parsedTrackNum) && parsedTrackNum > 0 ? parsedTrackNum : 1;

    await this._soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'SetAVTransportURI',
      {
        InstanceID: 0,
        CurrentURI: `x-rincon-queue:${room.coordinatorId}#0`,
        CurrentURIMetaData: '',
      },
    );

    await this._soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Seek',
      {
        InstanceID: 0,
        Unit: 'TRACK_NR',
        Target: String(trackNum),
      },
    );

    await this._soapRequest(
      ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'Play',
      { InstanceID: 0, Speed: 1 },
    );

    return {
      roomId: room.id,
      room: room.name,
      uri: parsed.uri,
      type: parsed.type,
      trackNumber: trackNum,
    };
  }

  async setGroup(roomId, { action, targetRoomId } = {}) {
    if (action !== 'join' && action !== 'leave') {
      throw new SonosError('Group action must be join or leave', 400, 'INVALID_GROUP_ACTION');
    }
    const room = await this._requireRoom(roomId);

    if (action === 'join') {
      const targetRoom = await this._requireRoom(targetRoomId);
      if (room.coordinatorId !== targetRoom.coordinatorId) {
        await soapRequest(
          room.ip,
          '/MediaRenderer/AVTransport/Control',
          'urn:schemas-upnp-org:service:AVTransport:1',
          'SetAVTransportURI',
          {
            InstanceID: 0,
            CurrentURI: `x-rincon:${targetRoom.coordinatorId}`,
            CurrentURIMetaData: '',
          },
        );
        await this._refreshTopologyFast();
      }
      return { roomId: room.id, action: 'join', coordinatorId: targetRoom.coordinatorId };
    }

    await soapRequest(
      room.ip,
      '/MediaRenderer/AVTransport/Control',
      'urn:schemas-upnp-org:service:AVTransport:1',
      'BecomeCoordinatorOfStandaloneGroup',
      { InstanceID: 0 },
    );
    await this._refreshTopologyFast();
    return { roomId: room.id, action: 'leave', coordinatorId: room.id };
  }

  async fetchArt({ roomId, path, url }) {
    // Mode 1: Local Sonos speaker artwork (roomId + path)
    if (roomId !== undefined || path !== undefined) {
      if (typeof roomId !== 'string' || !RINCON_ID_RE.test(roomId)) {
        throw new SonosError('Invalid roomId', 400, 'INVALID_ART_REQUEST');
      }
      if (!isSafeSpeakerArtPath(path)) {
        throw new SonosError('Invalid artwork path', 400, 'INVALID_ART_PATH');
      }
      if (this.roomsById.size === 0) {
        await this.discoverSonos(false);
      }
      const room = this.roomsById.get(roomId);
      if (!room || !isPrivateIPv4(room.ip)) {
        throw new SonosError('Speaker not found', 404, 'ROOM_NOT_FOUND');
      }

      let parsed;
      try {
        parsed = new URL(path, `http://${room.ip}:${SONOS_PORT}`);
      } catch {
        throw new SonosError('Invalid artwork path', 400, 'INVALID_ART_PATH');
      }
      if (
        parsed.protocol !== 'http:' ||
        parsed.hostname !== room.ip ||
        parsed.port !== String(SONOS_PORT) ||
        parsed.username ||
        parsed.password
      ) {
        throw new SonosError('Invalid artwork target', 400, 'INVALID_ART_TARGET');
      }

      return this._downloadImage({
        protocol: 'http:',
        hostname: room.ip,
        port: SONOS_PORT,
        path: `${parsed.pathname}${parsed.search}`,
        allowPrivateIp: true,
      });
    }

    // Mode 2: Cached HTTPS Sonos/radio CDN artwork (strict in-memory allow-list)
    if (typeof url === 'string' && url.length > 0 && url.length <= 2048) {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw new SonosError('Invalid artwork URL', 400, 'INVALID_ART_URL');
      }
      const canonical = parsed.toString();
      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        !this.allowedArtUrls.has(canonical)
      ) {
        throw new SonosError('Artwork URL not allowed', 403, 'ART_URL_NOT_ALLOWED');
      }

      try {
        return await this._downloadImage({
          protocol: 'https:',
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 443,
          path: `${parsed.pathname}${parsed.search}`,
          allowPrivateIp: false,
        });
      } catch (err) {
        if (
          parsed.hostname.toLowerCase() === 'cdn-profiles.tunein.com' &&
          parsed.pathname.endsWith('/logoq.png')
        ) {
          return this._downloadImage({
            protocol: 'https:',
            hostname: parsed.hostname,
            port: 443,
            path: parsed.pathname.replace(/\/logoq\.png$/, '/logoq.jpg'),
            allowPrivateIp: false,
          });
        }
        throw err;
      }
    }

    throw new SonosError('Missing artwork parameters', 400, 'MISSING_ART_PARAMS');
  }

  _downloadImage({ protocol, hostname, port, path, allowPrivateIp }) {
    return new Promise((resolve, reject) => {
      const client = protocol === 'https:' ? https : http;

      const options = {
        hostname,
        port,
        path,
        method: 'GET',
        timeout: ART_TIMEOUT_MS,
        headers: {
          Accept: 'image/*',
          'User-Agent': 'FamilyHub/1.0',
          Connection: 'close',
        },
      };

      if (!allowPrivateIp) {
        // SSRF guard: verify all resolved DNS IPs are public before opening TCP connection
        options.lookup = (host, lookupOpts, cb) => {
          dns.lookup(host, { ...lookupOpts, all: true }, (err, records) => {
            if (err) return cb(err);
            if (!Array.isArray(records) || records.length === 0) {
              return cb(new SonosError('Artwork host resolution failed', 502, 'ART_DNS_FAILED'));
            }
            for (const rec of records) {
              if (isBlockedExternalIp(rec.address)) {
                return cb(new SonosError('Blocked artwork destination', 403, 'BLOCKED_ART_HOST'));
              }
            }
            if (lookupOpts && lookupOpts.all) {
              return cb(null, records);
            }
            return cb(null, records[0].address, records[0].family);
          });
        };
      }

      const req = client.request(options, (res) => {
        // Do not follow redirects (prevents redirect-based SSRF)
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new SonosError('Artwork unavailable', 404, 'ART_UNAVAILABLE'));
          return;
        }

        const rawContentType = String(res.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const contentType = ALLOWED_IMAGE_MIME_TYPES.has(rawContentType) ? rawContentType : null;
        if (!contentType) {
          res.resume();
          reject(new SonosError('Unsupported artwork type', 415, 'INVALID_ART_MIME'));
          return;
        }

        const chunks = [];
        let total = 0;
        let aborted = false;

        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_ART_BYTES) {
            aborted = true;
            req.destroy();
            reject(new SonosError('Artwork too large', 413, 'ART_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (aborted) return;
          resolve({
            buffer: Buffer.concat(chunks),
            contentType,
          });
        });
      });

      req.on('timeout', () => {
        req.destroy(new SonosError('Artwork fetch timed out', 504, 'ART_TIMEOUT'));
      });

      req.on('error', (err) => {
        if (err instanceof SonosError) {
          reject(err);
        } else {
          reject(new SonosError('Artwork unavailable', 502, 'ART_FETCH_ERROR'));
        }
      });

      req.end();
    });
  }
}

export function createSonosService(options = {}) {
  return new SonosService(options);
}

export const sonosService = createSonosService();

export function discoverSonos(force = false) {
  return sonosService.discoverSonos(force);
}

export function getSonosState(defaultRoom) {
  return sonosService.getSonosState(defaultRoom);
}

export default sonosService;
