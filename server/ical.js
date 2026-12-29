import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

const MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MAX_EVENTS_PER_FEED = 500;

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIp(address) {
  if (typeof address !== 'string' || address.length === 0) {
    return true;
  }
  const ip = address.toLowerCase();
  const family = net.isIP(ip);
  if (family === 4) {
    return isPrivateIpv4(ip);
  }
  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;
    // IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) {
        return isPrivateIpv4(mapped);
      }
      // Hex form ::ffff:xxxx:xxxx
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (Number.isInteger(hi) && Number.isInteger(lo)) {
          const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isPrivateIpv4(ipv4);
        }
      }
      return true;
    }
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstHextet = Number.parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8
    if (firstHextet === 0x0100) return true; // discard prefix
    return false;
  }
  return true;
}

function stripIpv6Brackets(host) {
  if (typeof host === 'string' && host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

export function validateFeedUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new Error('Calendar feed URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    throw new Error('Calendar feed URL is invalid');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Calendar feed URL is not a valid URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Calendar feed URL must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Calendar feed URL must not include credentials');
  }
  const host = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Local or private calendar hosts are not allowed');
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    throw new Error('Private or loopback IP addresses are not allowed');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Only standard HTTPS port 443 is allowed for calendar feeds');
  }

  return parsed;
}

async function resolvePublicHost(rawHostname) {
  const hostname = stripIpv6Brackets(rawHostname);
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error('Private or loopback IP addresses are not allowed');
    }
    return { address: hostname, family: net.isIP(hostname) };
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('Could not resolve calendar feed host');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Could not resolve calendar feed host');
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error('Calendar feed resolves to a restricted network address');
    }
  }
  return records[0];
}

function httpsGetOnce(urlObj, resolved, remainingMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const unbracketedHost = stripIpv6Brackets(urlObj.hostname);
    const req = https.request(
      {
        host: resolved.address,
        family: resolved.family,
        port: 443,
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'GET',
        servername: net.isIP(unbracketedHost) ? undefined : unbracketedHost,
        headers: {
          Host: urlObj.host,
          'User-Agent': 'FamilyHub/1.0',
          Accept: 'text/calendar, text/plain;q=0.8, */*;q=0.1',
          'Accept-Encoding': 'identity'
        },
        timeout: Math.max(1000, remainingMs)
      },
      (res) => {
        const status = res.statusCode || 0;

        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          finish(null, { redirect: res.headers.location, status });
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          finish(new Error(`Calendar feed returned HTTP ${status}`));
          return;
        }

        const contentLength = Number.parseInt(res.headers['content-length'] || '', 10);
        if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
          res.destroy();
          finish(new Error('Calendar feed exceeds 2MB size limit'));
          return;
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_BYTES) {
            res.destroy();
            finish(new Error('Calendar feed exceeds 2MB size limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(null, { body: Buffer.concat(chunks).toString('utf8'), status });
        });
        res.on('error', (err) => {
          finish(new Error(`Failed reading calendar feed: ${err.message}`));
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Calendar feed request timed out'));
    });
    req.on('error', (err) => {
      finish(new Error(err.message || 'Calendar feed fetch failed'));
    });
    req.end();
  });
}

export async function fetchIcsFeed(rawUrl) {
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  let currentUrl = validateFeedUrl(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('Calendar feed request timed out');
    }

    const resolved = await resolvePublicHost(currentUrl.hostname);
    const result = await httpsGetOnce(currentUrl, resolved, remaining);

    if (result.redirect) {
      if (hop === MAX_REDIRECTS) {
        throw new Error('Too many redirects while fetching calendar feed');
      }
      let nextUrl;
      try {
        nextUrl = new URL(result.redirect, currentUrl);
      } catch {
        throw new Error('Invalid redirect URL in calendar feed');
      }
      currentUrl = validateFeedUrl(nextUrl.toString());
      continue;
    }

    return result.body;
  }

  throw new Error('Calendar feed fetch failed');
}

function unescapeIcsText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function parseIcsDate(rawValue, paramsStr = '') {
  if (typeof rawValue !== 'string') return null;
  const val = rawValue.trim();
  const isDateOnly =
    /VALUE=DATE(?![A-Z-])/i.test(paramsStr) || /^\d{8}$/.test(val);

  if (isDateOnly) {
    const match = val.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!match) return null;
    return {
      iso: `${match[1]}-${match[2]}-${match[3]}`,
      allDay: true,
      timestamp: Date.UTC(
        Number.parseInt(match[1], 10),
        Number.parseInt(match[2], 10) - 1,
        Number.parseInt(match[3], 10)
      )
    };
  }

  const dtMatch = val.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/
  );
  if (!dtMatch) return null;

  const year = Number.parseInt(dtMatch[1], 10);
  const month = Number.parseInt(dtMatch[2], 10);
  const day = Number.parseInt(dtMatch[3], 10);
  const hour = Number.parseInt(dtMatch[4], 10);
  const minute = Number.parseInt(dtMatch[5], 10);
  const second = Number.parseInt(dtMatch[6], 10);
  const isUtc = dtMatch[7] === 'Z';

  if (isUtc) {
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (Number.isNaN(date.getTime())) return null;
    // Format in server local time for consistent display on local family hub.
    const ly = date.getFullYear();
    const lm = String(date.getMonth() + 1).padStart(2, '0');
    const ld = String(date.getDate()).padStart(2, '0');
    const lh = String(date.getHours()).padStart(2, '0');
    const lmin = String(date.getMinutes()).padStart(2, '0');
    const ls = String(date.getSeconds()).padStart(2, '0');
    return {
      iso: `${ly}-${lm}-${ld}T${lh}:${lmin}:${ls}`,
      allDay: false,
      timestamp: date.getTime()
    };
  }

  const date = new Date(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(date.getTime())) return null;
  return {
    iso: `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}T${dtMatch[4]}:${dtMatch[5]}:${dtMatch[6]}`,
    allDay: false,
    timestamp: date.getTime()
  };
}

export function parseIcs(icsText) {
  if (typeof icsText !== 'string' || icsText.length === 0) {
    return [];
  }

  // RFC 5545 unfolding: CRLF or LF followed by single space or tab
  const unfolded = icsText.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
  const lines = unfolded.split(/\r\n|\n|\r/);

  const rawEvents = [];
  let current = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }
    if (line === 'END:VEVENT') {
      if (current) {
        rawEvents.push(current);
        current = null;
      }
      continue;
    }
    if (!current || !line) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;

    const left = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const semiIdx = left.indexOf(';');
    const propName = (semiIdx === -1 ? left : left.slice(0, semiIdx)).toUpperCase();
    const paramsStr = semiIdx === -1 ? '' : left.slice(semiIdx + 1);

    if (propName === 'UID') {
      current.uid = value.trim();
    } else if (propName === 'SUMMARY') {
      current.summary = unescapeIcsText(value);
    } else if (propName === 'LOCATION') {
      current.location = unescapeIcsText(value);
    } else if (propName === 'DESCRIPTION') {
      current.description = unescapeIcsText(value);
    } else if (propName === 'DTSTART') {
      current.dtstart = parseIcsDate(value, paramsStr);
    } else if (propName === 'DTEND') {
      current.dtend = parseIcsDate(value, paramsStr);
    } else if (propName === 'STATUS') {
      current.status = value.trim().toUpperCase();
    }
  }

  const now = Date.now();
  const minTs = now - 30 * 24 * 60 * 60 * 1000; // 30 days ago
  const maxTs = now + 180 * 24 * 60 * 60 * 1000; // 180 days ahead

  const events = [];
  for (let i = 0; i < rawEvents.length; i += 1) {
    const ev = rawEvents[i];
    if (!ev.dtstart || ev.status === 'CANCELLED') continue;
    const endTs = ev.dtend ? ev.dtend.timestamp : ev.dtstart.timestamp;
    if (endTs < minTs || ev.dtstart.timestamp > maxTs) continue;

    const title = (ev.summary || 'Untitled Event').slice(0, 140);
    const location = (ev.location || '').slice(0, 140);
    const notes = (ev.description || '').slice(0, 500);
    const externalUid = (ev.uid || `evt-${i}-${ev.dtstart.iso}`).slice(0, 200);

    // RFC 5545 all-day DTEND is exclusive; normalize to inclusive YYYY-MM-DD (matching Google Calendar sync)
    let normalizedEnd = ev.dtend ? ev.dtend.iso : null;
    if (ev.dtstart.allDay && ev.dtend && ev.dtend.allDay && /^\d{4}-\d{2}-\d{2}$/.test(ev.dtend.iso)) {
      const [ey, em, ed] = ev.dtend.iso.split('-').map(Number);
      const prev = new Date(Date.UTC(ey, em - 1, ed - 1));
      const inclusive = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
      normalizedEnd = inclusive >= ev.dtstart.iso ? inclusive : ev.dtstart.iso;
    }

    events.push({
      externalUid,
      title,
      startTime: ev.dtstart.iso,
      endTime: normalizedEnd,
      allDay: Boolean(ev.dtstart.allDay),
      location,
      notes,
      _sortTs: ev.dtstart.timestamp
    });
  }

  events.sort((a, b) => a._sortTs - b._sortTs);
  return events.slice(0, MAX_EVENTS_PER_FEED).map(({ _sortTs, ...rest }) => rest);
}

export async function fetchAndParseIcs(rawUrl) {
  const text = await fetchIcsFeed(rawUrl);
  return parseIcs(text);
}
