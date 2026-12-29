'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// === KONFIGURACJA ===
const PORT = Number(process.env.PORT || 3000);
const DEFAULT_SERVER = String(process.env.SIMRAIL_SERVER || 'pl3').toLowerCase();
const POLL_INTERVAL_MS = Math.max(2000, Number(process.env.POLL_MS || 2500));
const STATIONS_REFRESH_MS = 15000;
const SERVERS_REFRESH_MS = 60000;
const TIME_REFRESH_MS = 30000;
const EDR_REFRESH_MS = 180000; // co 3 minuty w tle (plik ~22 MB)
const TIMETABLE_CACHE_MS = 90000;
const GRAPH_SAVE_INTERVAL_MS = 30000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const GRAPH_FILE = path.join(__dirname, 'signal-graph.json');
const STEAM_CACHE_FILE = path.join(__dirname, 'steam-profiles.json');
const STEAM_TTL_OK_MS = 24 * 3600 * 1000;
const STEAM_TTL_ERR_MS = 60 * 60 * 1000;
const STEAM_MAX_CONCURRENT = 3;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

// === CACHE PROFILI STEAM (AWATAR + NICK, BEZ KLUCZA API) ===
const steamProfiles = new Map(); // steamId -> { name, avatar, fetchedAt, ok }
const steamQueue = [];
const steamQueuedSet = new Set();
let steamInFlight = 0;
let steamCacheDirty = false;

function loadSteamCache() {
  try {
    if (!fs.existsSync(STEAM_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STEAM_CACHE_FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (raw && typeof raw === 'object') {
      for (const [id, entry] of Object.entries(raw)) {
        if (entry && entry.fetchedAt) steamProfiles.set(id, entry);
      }
      console.log(`[Steam] Wczytano ${steamProfiles.size} profili z pamięci podręcznej.`);
    }
  } catch (err) {
    console.warn(`[Steam] Nie udało się wczytać cache: ${err.message}`);
  }
}

function saveSteamCache() {
  if (!steamCacheDirty) return;
  try {
    const obj = {};
    for (const [id, entry] of steamProfiles) obj[id] = entry;
    const tmp = `${STEAM_CACHE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, STEAM_CACHE_FILE);
    steamCacheDirty = false;
  } catch (err) {
    console.warn(`[Steam] Błąd zapisu cache: ${err.message}`);
  }
}

function fetchText(url, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'SimRail-LiveMap/1.0',
          'Accept': 'application/xml, text/xml, */*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
  });
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`, 'i');
  const m = xml.match(re);
  if (!m) return null;
  const val = (m[1] !== undefined ? m[1] : m[2] || '').trim();
  return val || null;
}

function pumpSteamQueue() {
  while (steamInFlight < STEAM_MAX_CONCURRENT && steamQueue.length > 0) {
    const id = steamQueue.shift();
    steamQueuedSet.delete(id);
    steamInFlight += 1;
    fetchText(`https://steamcommunity.com/profiles/${encodeURIComponent(id)}/?xml=1`, 7000)
      .then((xml) => {
        const name = extractXmlTag(xml, 'steamID');
        const avatar = extractXmlTag(xml, 'avatarMedium') || extractXmlTag(xml, 'avatarIcon');
        if (name || avatar) {
          steamProfiles.set(id, { name: name || null, avatar: avatar || null, fetchedAt: Date.now(), ok: true });
        } else {
          steamProfiles.set(id, { name: null, avatar: null, fetchedAt: Date.now(), ok: false });
        }
        steamCacheDirty = true;
      })
      .catch(() => {
        steamProfiles.set(id, { name: null, avatar: null, fetchedAt: Date.now(), ok: false });
        steamCacheDirty = true;
      })
      .finally(() => {
        steamInFlight -= 1;
        pumpSteamQueue();
      });
  }
}

function getSteamProfile(steamId) {
  if (!steamId || !/^\d{15,20}$/.test(String(steamId))) return { name: null, avatar: null };
  const id = String(steamId);
  const cached = steamProfiles.get(id);
  const now = Date.now();
  const ttl = cached?.ok ? STEAM_TTL_OK_MS : STEAM_TTL_ERR_MS;
  if (!cached || now - cached.fetchedAt > ttl) {
    if (!steamQueuedSet.has(id)) {
      steamQueuedSet.add(id);
      steamQueue.push(id);
      pumpSteamQueue();
    }
  }
  return cached ? { name: cached.name, avatar: cached.avatar } : { name: null, avatar: null };
}

// === NARZĘDZIA SIECIOWE ===
function fetchJSON(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'SimRail-PL3-LiveMap/1.0',
          'Accept': 'application/json',
          'Accept-Encoding': 'gzip, deflate',
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} dla ${url}`));
        }
        const encoding = (res.headers['content-encoding'] || '').toLowerCase();
        let stream = res;
        if (encoding === 'gzip') {
          stream = res.pipe(zlib.createGunzip());
        } else if (encoding === 'deflate') {
          stream = res.pipe(zlib.createInflate());
        }
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Błąd JSON z ${url}: ${err.message}`));
          }
        });
        stream.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Timeout (${timeoutMs}ms) dla ${url}`)));
    req.on('error', reject);
  });
}

// === GEOGRAFIA I POMOCNICZE ===
function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return Infinity;
  }
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeBearing(lat1, lon1, lat2, lon2) {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function parseSimRailDateToUtcMs(str) {
  if (!str || typeof str !== 'string') return null;
  // Format "YYYY-MM-DD HH:MM:SS" lub ISO bez strefy — traktujemy jako czas lokalny serwera
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
}

function formatHHMM(utcShiftedMs) {
  if (!Number.isFinite(utcShiftedMs)) return null;
  const d = new Date(utcShiftedMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatHHMMSS(utcShiftedMs) {
  if (!Number.isFinite(utcShiftedMs)) return null;
  const d = new Date(utcShiftedMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function parseSignalRaw(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const atIdx = trimmed.indexOf('@');
  const code = (atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed).trim();
  if (!code) return null;
  const coordsPart = atIdx >= 0 ? trimmed.slice(atIdx + 1) : '';
  const isSbl = /^L\d+_\d+[A-Za-z]{0,3}$/i.test(code) || /^\d+_\d+[A-Za-z]{0,3}$/.test(code);
  const parts = code.split('_');
  let line = null;
  let prefix = null;
  let shortName = code;

  if (/^L\d+$/i.test(parts[0]) && parts.length === 2) {
    line = parts[0].toUpperCase();
    shortName = parts[1];
  } else if (/^\d+$/.test(parts[0]) && parts.length >= 3) {
    line = parts[0];
    prefix = parts[1];
    shortName = parts.slice(2).join(' ');
  } else if (parts.length >= 2) {
    prefix = parts[0];
    shortName = parts.slice(1).join(' ');
  }

  return {
    id: code,
    raw: trimmed,
    coordsPart,
    display: code.replace(/_/g, ' '),
    shortName,
    prefix,
    line,
    isSbl,
  };
}

function getTrainCategory(trainName, trainNo) {
  const n = String(trainName || '').toUpperCase();
  const num = String(trainNo || '');
  if (n.includes('EIP') || n.includes('EIJ')) return { code: 'EIP', label: 'Express InterCity Premium', color: '#f97316', group: 'passenger' };
  if (n.includes('EIC') || n.includes('EC') || n.includes('ECE') || n.includes('EI')) return { code: 'EC/IC', label: 'Express / EuroCity', color: '#ef4444', group: 'passenger' };
  if (n.includes('IC')) return { code: 'IC', label: 'InterCity', color: '#f43f5e', group: 'passenger' };
  if (n.includes('TLK')) return { code: 'TLK', label: 'Twoje Linie Kolejowe', color: '#ec4899', group: 'passenger' };
  if (n.includes('IR')) return { code: 'IR', label: 'InterRegio', color: '#38bdf8', group: 'passenger' };
  if (n.includes('RE') || n.includes('ROJ') || n.includes('OS') || n.includes('MOJ') || n.includes('MPE') || n.includes('R')) {
    if (n.includes('T') && (n.includes('TOW') || n.includes('FREIGHT'))) {
      return { code: 'T', label: 'Towarowy', color: '#a855f7', group: 'cargo' };
    }
    if (/^(TME|TCE|TLE|TPE|THE|TZE|LTE|LPE|PWE|PWJ)/.test(n)) {
      return { code: 'T', label: 'Towarowy / Służbowy', color: '#a855f7', group: 'cargo' };
    }
    return { code: n.split(/\s|-/)[0] || 'OS', label: 'Pasażerski regionalny', color: '#22c55e', group: 'passenger' };
  }
  if (/^(T|L|P|Z|M)/.test(n) || num.length >= 6) {
    return { code: 'T', label: 'Towarowy / Luzem', color: '#a855f7', group: 'cargo' };
  }
  return { code: n.slice(0, 4) || 'POC', label: trainName || 'Pociąg', color: '#38bdf8', group: 'passenger' };
}

function cleanVehicleName(vehicles) {
  if (!Array.isArray(vehicles) || vehicles.length === 0) return 'Nieznany tabor';
  const first = String(vehicles[0] || '')
    .split('/')
    .pop()
    .replace(/\s*Variant\s*/i, '')
    .trim();
  if (vehicles.length > 1) return `${first} (+${vehicles.length - 1})`;
  return first || 'Nieznany tabor';
}

function normalizeSpeedLimit(spd) {
  if (spd === null || spd === undefined || !Number.isFinite(Number(spd))) return null;
  const n = Number(spd);
  if (n >= 30000) return 'Vmax'; // 32767 = brak ograniczenia sygnałowego (prędkość szlakowa)
  if (n < 0) return null;
  return Math.round(n);
}

// === GRAF SEMAFORÓW (UCZĄCY SIĘ NA ŻYWO) ===
const signalGraph = {
  nodes: {}, // id -> { id, display, isSbl, line, prefix, shortName, lastSpeed, lastSeenAt, lastLat, lastLon, hits, edges: { nextId: { count, distSum, lastAt } } }
};

function loadSignalGraph() {
  try {
    if (!fs.existsSync(GRAPH_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (raw && raw.nodes && typeof raw.nodes === 'object') {
      signalGraph.nodes = raw.nodes;
      console.log(`[Graf] Wczytano ${Object.keys(signalGraph.nodes).length} poznanych semaforów z ${GRAPH_FILE}`);
    }
  } catch (err) {
    console.warn(`[Graf] Nie udało się wczytać pliku grafu: ${err.message}`);
  }
}

let graphDirty = false;
function saveSignalGraph() {
  if (!graphDirty) return;
  try {
    const tmp = `${GRAPH_FILE}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ updatedAt: new Date().toISOString(), nodes: signalGraph.nodes }),
      'utf8'
    );
    fs.renameSync(tmp, GRAPH_FILE);
    graphDirty = false;
  } catch (err) {
    console.warn(`[Graf] Błąd zapisu grafu: ${err.message}`);
  }
}

function ensureGraphNode(sigInfo) {
  let node = signalGraph.nodes[sigInfo.id];
  if (!node) {
    node = {
      id: sigInfo.id,
      display: sigInfo.display,
      shortName: sigInfo.shortName,
      prefix: sigInfo.prefix,
      line: sigInfo.line,
      isSbl: sigInfo.isSbl,
      lastSpeed: null,
      lastSeenAt: 0,
      lastLat: null,
      lastLon: null,
      hits: 0,
      edges: {},
    };
    signalGraph.nodes[sigInfo.id] = node;
    graphDirty = true;
  }
  return node;
}

function recordSignalObservation(sigInfo, speedNorm, lat, lon, nowMs) {
  const node = ensureGraphNode(sigInfo);
  if (speedNorm !== null) {
    node.lastSpeed = speedNorm;
  }
  node.lastSeenAt = nowMs;
  node.hits = (node.hits || 0) + 1;
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    node.lastLat = lat;
    node.lastLon = lon;
  }
  graphDirty = true;
}

function recordSignalEdge(fromId, toId, estDistMeters, nowMs, ctx = null) {
  if (!fromId || !toId || fromId === toId) return;
  const fromNode = signalGraph.nodes[fromId];
  if (!fromNode) return;
  if (!fromNode.edges) fromNode.edges = {};

  // Odrzuć oczywiste anomalie odwrotnego przejścia (np. teleport / błąd API gdy odwrotna krawędź ma ≥ 15× przejazdów)
  const revEdge = signalGraph.nodes[toId]?.edges?.[fromId];
  const curEdge = fromNode.edges[toId];
  if (revEdge && revEdge.count >= 15 && (!curEdge || curEdge.count < 2) && (!Number.isFinite(estDistMeters) || estDistMeters > 2500)) {
    return;
  }

  const edge = curEdge || { count: 0, distSum: 0, distCount: 0, lastAt: 0 };
  edge.count += 1;
  edge.lastAt = nowMs;
  if (Number.isFinite(estDistMeters) && estDistMeters >= 50 && estDistMeters <= 12000) {
    edge.distSum += estDistMeters;
    edge.distCount += 1;
  }

  // Zapamiętaj kontekst trasy (następny przystanek, linia, kategoria), żeby na rozjazdach wybierać WŁAŚCIWY semafor!
  if (ctx) {
    if (ctx.nextStopNorm) {
      if (!edge.nextStops) edge.nextStops = {};
      edge.nextStops[ctx.nextStopNorm] = (edge.nextStops[ctx.nextStopNorm] || 0) + 1;
    }
    if (ctx.line !== null && ctx.line !== undefined) {
      const lk = String(ctx.line);
      if (!edge.lines) edge.lines = {};
      edge.lines[lk] = (edge.lines[lk] || 0) + 1;
    }
    if (ctx.group) {
      if (!edge.groups) edge.groups = {};
      edge.groups[ctx.group] = (edge.groups[ctx.group] || 0) + 1;
    }
  }

  fromNode.edges[toId] = edge;
  graphDirty = true;
}

// === STAN PER SERWER ===
const serverStates = new Map();
let cachedServersList = [];
let serversLastFetch = 0;

function getOrCreateState(serverCode) {
  const code = String(serverCode || DEFAULT_SERVER).toLowerCase().replace(/[^a-z0-9]/g, '') || 'pl3';
  let st = serverStates.get(code);
  if (!st) {
    st = {
      code,
      lastPollAt: 0,
      lastSuccessAt: 0,
      lastError: null,
      polling: false,
      trainsRaw: [],
      trainsProcessed: [],
      stations: [],
      stationCoordsByNorm: new Map(),
      stationsLastFetch: 0,
      timeOffsetMs: 0, // serverUtcMs - Date.now()
      timeZoneHours: 1,
      timeLastFetch: 0,
      edrMap: new Map(), // trainNoLocal -> lean summary
      edrLastFetch: 0,
      edrFetching: false,
      edrCount: 0,
      timetableCache: new Map(), // trainNo -> { fetchedAt, data }
      trainMemory: new Map(), // runId||trainNo -> { lat, lon, bearing, signalId, distToSig, sigSpeed, seenAt, stoppedRedSince, maxWaitRedSec }
      liveSignalStates: new Map(), // signalId -> { speed, rawSpeed, seenAt, reportedBy: [] }
      alerts: [],
      suggestions: [],
      sseClients: new Set(),
      intervalHandle: null,
    };
    serverStates.set(code, st);
  }
  return st;
}

function getServerLocalClockMs(st) {
  // Zwraca "przesunięty" timestamp w ms tak, aby Date.getUTC* dawał lokalny czas serwera
  const serverUtcMs = Date.now() + st.timeOffsetMs;
  return serverUtcMs + st.timeZoneHours * 3600000;
}

async function refreshServersIfNeeded() {
  const now = Date.now();
  if (cachedServersList.length > 0 && now - serversLastFetch < SERVERS_REFRESH_MS) {
    return cachedServersList;
  }
  try {
    const json = await fetchJSON('https://panel.simrail.eu:8084/servers-open', 10000);
    if (Array.isArray(json.data)) {
      cachedServersList = json.data
        .filter((s) => s.IsActive)
        .map((s) => ({
          code: String(s.ServerCode || '').toLowerCase(),
          name: s.ServerName,
          region: s.ServerRegion,
        }))
        .sort((a, b) => a.code.localeCompare(b.code));
      serversLastFetch = now;
    }
  } catch (err) {
    console.warn(`[Servers] Błąd pobierania listy serwerów: ${err.message}`);
  }
  return cachedServersList;
}

async function refreshServerTime(st) {
  const now = Date.now();
  if (now - st.timeLastFetch < TIME_REFRESH_MS && st.timeLastFetch > 0) return;
  try {
    const [tVal, tzVal] = await Promise.all([
      fetchJSON(`https://api1.aws.simrail.eu:8082/api/getTime?serverCode=${st.code}`, 8000),
      fetchJSON(`https://api1.aws.simrail.eu:8082/api/getTimeZone?serverCode=${st.code}`, 8000),
    ]);
    const tMs = Number(tVal);
    if (Number.isFinite(tMs) && tMs > 1e12) {
      // Sprawdź czy API zwraca UTC czy już lokalny (porównanie z Date.now())
      const diffHours = (tMs - Date.now()) / 3600000;
      st.timeOffsetMs = tMs - Date.now();
      const tzH = Number(tzVal);
      if (Number.isFinite(tzH) && Math.abs(tzH) <= 14) {
        st.timeZoneHours = tzH;
      }
      // Uwaga: jeśli serwer już zwrócił czas przesunięty o strefę, nie dublujemy offsetu
      if (Math.abs(diffHours - st.timeZoneHours) < 0.25 && Math.abs(diffHours) > 0.5) {
        st.timeOffsetMs = tMs - Date.now() - st.timeZoneHours * 3600000;
      }
    }
    st.timeLastFetch = now;
  } catch (err) {
    // fallback na systemowy czas PL (CET/CEST przybliżony przez Intl)
    st.timeLastFetch = now;
  }
}

async function refreshStations(st) {
  const now = Date.now();
  if (st.stations.length > 0 && now - st.stationsLastFetch < STATIONS_REFRESH_MS) return;
  try {
    const json = await fetchJSON(`https://panel.simrail.eu:8084/stations-open?serverCode=${st.code}`, 12000);
    if (Array.isArray(json.data)) {
      const coords = new Map();
      const list = json.data.map((s) => {
        const disp = Array.isArray(s.DispatchedBy)
          ? s.DispatchedBy.find((d) => String(d.ServerCode || '').toLowerCase() === st.code)
          : null;
        const lat = Number(s.Latititude ?? s.Latitude);
        const lon = Number(s.Longitude ?? s.Longitute);
        const prof = getSteamProfile(disp?.SteamId || null);
        const item = {
          id: s.id,
          name: s.Name,
          prefix: s.Prefix,
          difficulty: Number(s.DifficultyLevel || 0),
          lat,
          lon,
          imageUrl: s.MainImageURL || null,
          images: [s.MainImageURL, s.AdditionalImage1URL, s.AdditionalImage2URL].filter(Boolean),
          dispatched: Boolean(disp),
          canHoldSiding: canStationHoldSiding(s.Name),
          dispatcherSteamId: disp?.SteamId || null,
          dispatcherXboxId: disp?.XboxId || null,
          dispatcherName: prof.name,
          dispatcherAvatar: prof.avatar,
        };
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          coords.set(normalizeName(s.Name), { lat, lon, prefix: s.Prefix, name: s.Name });
        }
        return item;
      });
      st.stations = list;
      st.stationCoordsByNorm = coords;
      st.stationsLastFetch = now;
    }
  } catch (err) {
    console.warn(`[Stations:${st.code}] Błąd pobierania: ${err.message}`);
  }
}

async function refreshEDRInBackground(st) {
  const now = Date.now();
  if (st.edrFetching) return;
  if (st.edrLastFetch > 0 && now - st.edrLastFetch < EDR_REFRESH_MS) return;
  st.edrFetching = true;
  try {
    console.log(`[EDR:${st.code}] Pobieranie rozkładów EDR w tle...`);
    const data = await fetchJSON(
      `https://api1.aws.simrail.eu:8082/api/getEDRTimetables?serverCode=${st.code}`,
      45000
    );
    if (Array.isArray(data)) {
      const nextMap = new Map();
      for (const item of data) {
        if (!item || !item.trainNoLocal) continue;
        const stops = Array.isArray(item.timetable)
          ? item.timetable.map((p) => ({
              idx: Number(p.indexOfPoint ?? 0),
              name: p.nameForPerson || '',
              pointId: p.pointId || null,
              arrMs: parseSimRailDateToUtcMs(p.arrivalTime),
              depMs: parseSimRailDateToUtcMs(p.departureTime),
              actualArrMs: parseSimRailDateToUtcMs(p.actualArrivalTime),
              actualDepMs: parseSimRailDateToUtcMs(p.actualDepartureTime),
              plannedStopMin: Number(p.plannedStop || 0),
              stopType: Number(p.stopTypeNumber || 0), // 1 = handlowy, 2 = techniczny, 0 = przelot
              platform: p.platform || null,
              track: p.track ?? null,
              line: p.line ?? null,
              mileage: p.mileage ?? null,
              maxSpeed: Number(p.maxSpeed || 0) || null,
              isStopped: Boolean(p.isStoped),
              isConfirmed: Boolean(p.isConfirmed),
              leftTrack: Boolean(p.leftTrack),
            }))
          : [];
        nextMap.set(String(item.trainNoLocal), {
          trainNoLocal: String(item.trainNoLocal),
          trainName: item.trainName || '',
          startStation: item.startStation || '',
          endStation: item.endStation || '',
          carrierName: item.carrierName || '',
          usageNotes: item.usageNotes || null,
          ownNotes: item.ownNotes || null,
          isQualityTracked: Boolean(item.isQualityTracked),
          isOverGauge: Boolean(item.isOverGauge),
          isOverWeight: Boolean(item.isOverWeight),
          isOtherExceptional: Boolean(item.isOtherExceptional),
          isHighRiskCargo: Boolean(item.isHighRiskCargo),
          isDangerousCargo: Boolean(item.isDangerousCargo),
          stops,
        });
      }
      st.edrMap = nextMap;
      st.edrCount = nextMap.size;
      st.edrLastFetch = Date.now();
      console.log(`[EDR:${st.code}] Załadowano ${nextMap.size} pociągów do pamięci.`);
    }
  } catch (err) {
    console.warn(`[EDR:${st.code}] Błąd pobierania EDR: ${err.message}`);
    // Spróbuj ponownie po 30 sekundach
    st.edrLastFetch = Date.now() - EDR_REFRESH_MS + 30000;
  } finally {
    st.edrFetching = false;
  }
}

function parseSblNumber(sigId) {
  if (!sigId) return null;
  const m = String(sigId).match(/^(L\d+)_(\d+)([A-Za-z]?)$/i);
  if (!m) return null;
  return { line: m[1].toUpperCase(), num: Number(m[2]), suffix: m[3] || '' };
}

function angleDiffDeg(a, b) {
  let d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Awaryjna predykcja kolejnego semafora SBL na tej samej linii i parzystości
 * z obowiązkową kontrolą kierunku GPS (kąt ≤ 65° przed pociągiem), żeby nigdy nie wskazać złego semafora.
 */
function inferNextSblSignal(currentId, prevId, visited, trainLat, trainLon, trainBearing) {
  const cur = parseSblNumber(currentId);
  if (!cur) return null;
  const curParity = cur.num % 2;
  let dir = null;
  const prevParsed = parseSblNumber(prevId);
  if (prevParsed && prevParsed.line === cur.line && prevParsed.num !== cur.num) {
    dir = cur.num > prevParsed.num ? 1 : -1;
  }
  if (dir === null) return null;

  let bestNode = null;
  let bestGap = Infinity;
  for (const node of Object.values(signalGraph.nodes)) {
    if (!node || visited.has(node.id)) continue;
    const np = parseSblNumber(node.id);
    if (!np || np.line !== cur.line || np.num % 2 !== curParity) continue;
    const gap = dir > 0 ? np.num - cur.num : cur.num - np.num;
    if (gap <= 0 || gap > 30) continue;

    // Weryfikacja geograficzna: kandydat MUSI leżeć przed pociągiem!
    if (
      Number.isFinite(trainLat) &&
      Number.isFinite(trainLon) &&
      Number.isFinite(node.lastLat) &&
      Number.isFinite(node.lastLon)
    ) {
      const distM = haversineMeters(trainLat, trainLon, node.lastLat, node.lastLon);
      if (distM > 6000 || distM < 80) continue;
      if (Number.isFinite(trainBearing) && trainBearing !== 0) {
        const brg = computeBearing(trainLat, trainLon, node.lastLat, node.lastLon);
        if (angleDiffDeg(trainBearing, brg) > 65) continue;
      }
    }

    if (gap < bestGap) {
      bestGap = gap;
      bestNode = node;
    }
  }
  return bestNode ? { node: bestNode, estDist: Math.round(bestGap * 100) } : null;
}

const FOUR_ASPECT_SBL_LINES = new Set(['L1', 'L2', 'L4', 'L7', 'L8']);

function resolveNextSignals(sig0, dist0, spd0, liveSignalStates, nowMs, prevSignalId, routeCtx) {
  const result = [];

  if (!sig0) {
    return [
      { slot: 1, id: null, display: 'Brak danych', source: 'none', speedLimit: null, distanceMeters: null, cumulativeMeters: null, isSbl: false, nextSpeedHint: null, ageSec: null, ambiguous: false },
      { slot: 2, id: null, display: 'Brak w API', source: 'none', speedLimit: null, distanceMeters: null, cumulativeMeters: null, isSbl: false, nextSpeedHint: null, ageSec: null, ambiguous: false },
      { slot: 3, id: null, display: 'Brak w API', source: 'none', speedLimit: null, distanceMeters: null, cumulativeMeters: null, isSbl: false, nextSpeedHint: null, ageSec: null, ambiguous: false },
    ];
  }

  const selfTrainNo = routeCtx?.trainNo || null;

  // Semafor #1 — 100% LIVE z API SimRail
  result.push({
    slot: 1,
    id: sig0.id,
    display: sig0.display,
    shortName: sig0.shortName,
    prefix: sig0.prefix,
    line: sig0.line,
    isSbl: sig0.isSbl,
    source: 'live',
    speedLimit: spd0,
    distanceMeters: Number.isFinite(dist0) ? Math.round(dist0) : null,
    cumulativeMeters: Number.isFinite(dist0) ? Math.round(dist0) : null,
    ageSec: 0,
    branchCount: 0,
    ambiguous: false,
    occupiedBy: null,
  });

  // Budujemy łańcuch 5 semaforów (#2, #3 oraz pomocnicze #4 i #5 do propagacji 4-stawnej SBL: S1 -> S5 -> S3[mig.] -> S2!)
  let currentId = sig0.id;
  let prevId = prevSignalId && prevSignalId !== sig0.id ? prevSignalId : null;
  let cumDist = Number.isFinite(dist0) ? dist0 : 0;
  const visited = new Set([sig0.id]);
  if (prevId) visited.add(prevId);

  for (let slot = 2; slot <= 5; slot++) {
    const node = currentId ? signalGraph.nodes[currentId] : null;
    let nextNode = null;
    let edgeAvgDist = null;
    let edgeHits = 0;
    let branchCount = 0;
    let alternatives = [];
    let isPredictedSbl = false;
    let ambiguous = false;
    let matchedRoute = false;

    const rawCandidates = node && node.edges
      ? Object.entries(node.edges)
          .filter(([targetId, edge]) => {
            if (visited.has(targetId)) return false;
            const rev = signalGraph.nodes[targetId]?.edges?.[currentId];
            if (rev && rev.count >= 10 && edge.count <= 2 && rev.count >= edge.count * 10) return false;
            return true;
          })
          .map(([targetId, edge]) => {
            const targetNode = signalGraph.nodes[targetId];
            const stopHits = routeCtx?.nextStopNorm ? edge.nextStops?.[routeCtx.nextStopNorm] || 0 : 0;
            const lineHits = routeCtx?.line !== null && routeCtx?.line !== undefined ? edge.lines?.[String(routeCtx.line)] || 0 : 0;
            const groupHits = routeCtx?.group ? edge.groups?.[routeCtx.group] || 0 : 0;
            const score = stopHits * 10000 + lineHits * 1000 + (groupHits > 0 ? 100 : 0) + edge.count;
            return { targetId, edge, targetNode, stopHits, lineHits, groupHits, score };
          })
          .sort((a, b) => b.score - a.score)
      : [];

    if (rawCandidates.length > 0) {
      const best = rawCandidates[0];
      nextNode = best.targetNode || { id: best.targetId, display: best.targetId.replace(/_/g, ' '), shortName: best.targetId, isSbl: false };
      edgeAvgDist = best.edge.distCount > 0 ? Math.round(best.edge.distSum / best.edge.distCount) : null;
      edgeHits = best.edge.count;
      branchCount = rawCandidates.length;
      matchedRoute = best.stopHits > 0 || best.lineHits > 0;
      const totalHits = rawCandidates.reduce((s, c) => s + c.edge.count, 0);
      ambiguous = branchCount >= 2 && !matchedRoute && best.edge.count / Math.max(1, totalHits) < 0.85;
      alternatives = rawCandidates.slice(1, 3).map((c) => c.targetId.replace(/_/g, ' '));
    } else if (currentId) {
      const sblGuess = inferNextSblSignal(
        currentId,
        prevId,
        visited,
        routeCtx?.lat,
        routeCtx?.lon,
        routeCtx?.bearing
      );
      if (sblGuess) {
        nextNode = sblGuess.node;
        edgeAvgDist = sblGuess.estDist;
        isPredictedSbl = true;
      }
    }

    if (!nextNode) {
      if (slot <= 3) {
        const isBorder = Boolean(node && (node.hits || 0) >= 250 && Object.keys(node.edges || {}).length === 0);
        result.push({
          slot,
          id: null,
          display: isBorder ? 'Granica mapy / koniec' : 'Brak dalszych danych',
          source: isBorder ? 'border' : 'unknown',
          speedLimit: null,
          distanceMeters: null,
          cumulativeMeters: null,
          isSbl: false,
          nextSpeedHint: null,
          ageSec: null,
          branchCount: 0,
          ambiguous: false,
          occupiedBy: null,
        });
      }
      currentId = null;
      continue;
    }

    if (edgeAvgDist !== null && cumDist !== null) {
      cumDist += edgeAvgDist;
    } else {
      cumDist = null;
    }

    const parsedNext = parseSignalRaw(nextNode.id);
    const isSblNode = Boolean(nextNode.isSbl || parsedNext?.isSbl);

    visited.add(nextNode.id);
    result.push({
      slot,
      id: nextNode.id,
      display: nextNode.display || nextNode.id.replace(/_/g, ' '),
      shortName: nextNode.shortName || nextNode.id,
      prefix: nextNode.prefix || null,
      line: nextNode.line || null,
      isSbl: isSblNode,
      isPredictedSbl,
      source: isPredictedSbl ? 'predicted' : 'learned',
      speedLimit: null,
      lastKnownSpeed: nextNode.lastSpeed ?? null,
      distanceMeters: edgeAvgDist,
      cumulativeMeters: cumDist !== null ? Math.round(cumDist) : null,
      ageSec: nextNode.lastSeenAt ? Math.round((nowMs - nextNode.lastSeenAt) / 1000) : null,
      edgeHits,
      branchCount,
      ambiguous,
      matchedRoute,
      alternatives,
      occupiedBy: null,
    });
    prevId = currentId;
    currentId = nextNode.id;
  }

  // === INTELIGENTNY SILNIK PKP Ie-1 (ZAJĘTOŚĆ ODSTĘPÓW BLOKOWYCH SBL!) ===
  // Sprawdza czy inny pociąg aktualnie zajmuje odstęp przed s_{k+1} (tzn. jego SignalInFront === s_{k+1}).
  function getOccupant(sigId) {
    if (!sigId) return null;
    const stInfo = liveSignalStates.get(sigId);
    if (!stInfo || nowMs - stInfo.seenAt > 15000) return null;
    if (selfTrainNo && stInfo.trainNo === selfTrainNo) return null;
    return stInfo;
  }

  // Przejście 1: wyznacz prędkość/stan dla #2, #3 (i pomocniczego #4)
  for (let i = 1; i < result.length; i++) {
    const sig = result[i];
    if (!sig.id) continue;
    const nextSig = result[i + 1];
    const occNext = nextSig && nextSig.id ? getOccupant(nextSig.id) : null;
    const liveSelf = getOccupant(sig.id);

    // A) Odstęp BEZPOŚREDNIO ZA semaforem sig jest zajęty przez pociąg X -> sig MUSI wskazywać S1 (STÓJ)!
    //    (Na SBL zawsze 100% pewne; na STAC tylko gdy przebieg nie jest niejednoznacznym rozjazdem.)
    if (occNext && (sig.isSbl || !sig.ambiguous)) {
      sig.speedLimit = 0;
      sig.source = 'sbl-occ';
      sig.occupiedBy = occNext.trainNo || null;
      sig.ageSec = Math.round((nowMs - occNext.seenAt) / 1000);
      continue;
    }

    // B) Inny pociąg jedzie/stoi PRZED samym semaforem sig i melduje jego prawdziwe wskazanie LIVE z API!
    if (liveSelf) {
      sig.speedLimit = liveSelf.speed;
      sig.source = 'live-other';
      sig.ageSec = Math.round((nowMs - liveSelf.seenAt) / 1000);
      continue;
    }

    // C) Semafor SBL (Samoczynna Blokada Liniowa):
    //    Jeśli odstęp przed nim jest wolny (nikt nie zajmuje [sig -> nextSig]), SBL automatycznie pokazuje Vmax
    //    (S2 zielone, albo S5 pomarańczowe w Przejściu 2, jeśli nextSig to S1!).
    if (sig.isSbl && !sig.ambiguous) {
      sig.speedLimit = 'Vmax';
      sig.source = sig.isPredictedSbl ? 'predicted' : 'sbl-auto';
      continue;
    }

    // D) Semafor stacyjny (STAC) bez zajęcia kolejnego odstępu i bez live pociągu przed sobą:
    //    uczciwie zostawiamy speedLimit = null (sterowany przez dyżurnego — nie zgadujemy!).
  }

  // Przejście 2 (od końca do początku: #5 → #4 → #3 → #2 → #1):
  // Propagacja 4-stawnej SBL PKP Ie-1: S1 (czerwone) → S5 (pomarańczowe) → S3 (zielone migające!) → S2 (zielone ciągłe)!
  for (let i = result.length - 1; i >= 0; i--) {
    const cur = result[i];
    const next = i < result.length - 1 ? result[i + 1] : null;
    cur.nextAspectHint = null;
    cur.nextSpeedHint = null;

    if (
      next &&
      next.id &&
      next.speedLimit !== null &&
      (next.isSbl || !next.ambiguous) &&
      (next.source === 'sbl-occ' || next.source === 'live-other' || next.source === 'sbl-auto' || next.source === 'predicted')
    ) {
      cur.nextSpeedHint = next.speedLimit;
      const lineKey = String(cur.line || next.line || '').toUpperCase();
      const shortBlock = Number.isFinite(next.distanceMeters) && next.distanceMeters > 0 && next.distanceMeters <= 1450;
      const useFourAspect = (cur.isSbl || next.isSbl) && (FOUR_ASPECT_SBL_LINES.has(lineKey) || shortBlock);

      if (next.aspectCode === 'S5' && useFourAspect) {
        cur.nextAspectHint = 'S5';
      } else if (next.speedLimit === 0) {
        cur.nextAspectHint = 'S1';
      }
    }

    // Ustal kod obrazu dla propagacji do poprzedniego semafora
    if (cur.speedLimit === 0) {
      cur.aspectCode = 'S1';
    } else if (cur.speedLimit === 'Vmax') {
      if (cur.nextSpeedHint === 0) cur.aspectCode = 'S5';
      else if (cur.nextSpeedHint === 40 || cur.nextSpeedHint === 60) cur.aspectCode = 'S4';
      else if (cur.nextSpeedHint === 100 || cur.nextAspectHint === 'S5') cur.aspectCode = 'S3';
      else cur.aspectCode = 'S2';
    } else if (cur.speedLimit === 100) {
      cur.aspectCode = cur.nextSpeedHint === 0 ? 'S9' : cur.nextSpeedHint === 40 || cur.nextSpeedHint === 60 ? 'S8' : cur.nextSpeedHint === 100 ? 'S7' : 'S6';
    } else if (cur.speedLimit === 60 || cur.speedLimit === 40) {
      cur.aspectCode = cur.nextSpeedHint === 0 ? 'S13' : cur.nextSpeedHint === 40 || cur.nextSpeedHint === 60 ? 'S12' : cur.nextSpeedHint === 100 ? 'S11' : 'S10';
    } else {
      cur.aspectCode = null;
    }
  }

  // Zwracamy dokładnie 3 następne semafory (#1, #2, #3)
  return result.slice(0, 3);
}

function estimateTrainProgress(trainObj, edrEntry, st, serverLocalMs) {
  const idx = Number(trainObj.TrainData?.VDDelayedTimetableIndex ?? -1);
  if (!edrEntry || !edrEntry.stops || edrEntry.stops.length === 0) {
    return {
      hasEdr: false,
      delayMin: null,
      delaySource: 'none',
      nextStop: null,
      prevStop: null,
      etaMs: null,
      etaText: null,
      lineMaxSpeed: null,
      distToNextStationM: null,
      cargoFlags: [],
      carrierName: null,
    };
  }

  const stops = edrEntry.stops;
  const clampedIdx = Math.max(0, Math.min(stops.length - 1, Number.isFinite(idx) ? idx : 0));
  const nextStop = stops[clampedIdx];
  const prevStop = clampedIdx > 0 ? stops[clampedIdx - 1] : null;

  // Wyliczenie dystansu do następnej stacji jeśli znamy jej współrzędne
  const lat = Number(trainObj.TrainData?.Latititute ?? trainObj.TrainData?.Latitude);
  const lon = Number(trainObj.TrainData?.Longitute ?? trainObj.TrainData?.Longitude);
  const velKmh = Number(trainObj.TrainData?.Velocity || 0);
  const nextCoords = nextStop ? st.stationCoordsByNorm.get(normalizeName(nextStop.name)) : null;
  const distToNextStationM = nextCoords
    ? Math.round(haversineMeters(lat, lon, nextCoords.lat, nextCoords.lon))
    : null;

  // Wyliczenie opóźnienia (najpierw z rzeczywistego czasu EDR, potem z porównania rozkładu vs czas serwera)
  let delayMin = null;
  let delaySource = 'none';

  // Jeśli mamy realny czas z ostatniego miniętego punktu (w ciągu ostatnich 15 min)
  let lastActual = null;
  for (let i = clampedIdx; i >= Math.max(0, clampedIdx - 3); i--) {
    const p = stops[i];
    if (p.actualDepMs && p.depMs) {
      lastActual = { actual: p.actualDepMs, planned: p.depMs };
      break;
    }
    if (p.actualArrMs && p.arrMs) {
      lastActual = { actual: p.actualArrMs, planned: p.arrMs };
      break;
    }
  }

  const scheduledArr = nextStop?.arrMs ?? null;
  const scheduledDep = nextStop?.depMs ?? scheduledArr;

  // ETA do następnego punktu
  let etaMs = null;
  let etaSource = 'schedule';
  if (distToNextStationM !== null && velKmh > 8) {
    // Przelot po łuku ~1.12x odległości w linii prostej
    const effectiveSpeedMs = (Math.max(velKmh, 25) * 1000) / 3600;
    const travelSec = (distToNextStationM * 1.12) / effectiveSpeedMs;
    etaMs = serverLocalMs + travelSec * 1000;
    etaSource = 'live-speed';
  } else if (scheduledArr !== null) {
    const baseDelayMs = lastActual ? lastActual.actual - lastActual.planned : 0;
    etaMs = Math.max(serverLocalMs + 20000, scheduledArr + baseDelayMs);
    etaSource = 'estimated';
  }

  if (lastActual) {
    delayMin = Math.round((lastActual.actual - lastActual.planned) / 60000);
    delaySource = 'edr-actual';
  }
  if (scheduledArr !== null) {
    // Jeśli pociąg jest już po czasie planowego przyjazdu/odjazdu do bieżącego punktu, aktualizuj opóźnienie na żywo!
    const liveDelayMin = Math.round((serverLocalMs - scheduledArr) / 60000);
    if (delayMin === null || liveDelayMin > delayMin) {
      if (liveDelayMin > 0 || delayMin === null) {
        delayMin = Math.max(delayMin ?? -999, liveDelayMin);
        if (etaMs !== null && velKmh > 8 && distToNextStationM !== null && distToNextStationM < 25000) {
          delayMin = Math.round((etaMs - scheduledArr) / 60000);
          delaySource = 'live-eta';
        } else {
          delaySource = 'live-clock';
        }
      }
    } else if (etaMs !== null && velKmh > 8 && distToNextStationM !== null && distToNextStationM < 18000) {
      delayMin = Math.round((etaMs - scheduledArr) / 60000);
      delaySource = 'live-eta';
    }
  }

  // Ogranicz sensowne wartości (np. na wypadek pociągu z dnia poprzedniego/następnego)
  if (delayMin !== null && Math.abs(delayMin) > 240) {
    delayMin = null;
    delaySource = 'none';
  }

  const cargoFlags = [];
  if (edrEntry.isDangerousCargo) cargoFlags.push({ code: 'DN', label: 'Towar niebezpieczny', level: 'danger' });
  if (edrEntry.isHighRiskCargo) cargoFlags.push({ code: 'HR', label: 'Wysokie ryzyko', level: 'danger' });
  if (edrEntry.isOverGauge) cargoFlags.push({ code: 'PN', label: 'Przekroczona skrajnia', level: 'warn' });
  if (edrEntry.isOverWeight) cargoFlags.push({ code: 'PM', label: 'Przekroczona masa', level: 'warn' });
  if (edrEntry.isOtherExceptional) cargoFlags.push({ code: 'NZ', label: 'Przesyłka nadzwyczajna', level: 'warn' });

  // Następny postój handlowy (jeśli bieżący to przelot)
  let nextCommercialStop = null;
  for (let i = clampedIdx; i < stops.length; i++) {
    if (stops[i].stopType === 1) {
      nextCommercialStop = {
        name: stops[i].name,
        arr: formatHHMM(stops[i].arrMs),
        dep: formatHHMM(stops[i].depMs),
        platform: stops[i].platform,
        track: stops[i].track,
        eta: delayMin !== null && stops[i].arrMs ? formatHHMM(stops[i].arrMs + delayMin * 60000) : null,
      };
      break;
    }
  }

  // Lista najbliższych 5 punktów przed pociągiem dla szybkiego podglądu
  const upcomingPoints = stops.slice(clampedIdx, clampedIdx + 5).map((p) => ({
    idx: p.idx,
    name: p.name,
    arr: formatHHMM(p.arrMs),
    dep: formatHHMM(p.depMs),
    stopType: p.stopType,
    platform: p.platform,
    track: p.track,
    maxSpeed: p.maxSpeed,
    line: p.line,
    eta: delayMin !== null && p.arrMs ? formatHHMM(p.arrMs + delayMin * 60000) : null,
  }));

  return {
    hasEdr: true,
    delayMin,
    delaySource,
    lineMaxSpeed: nextStop?.maxSpeed || null,
    carrierName: edrEntry.carrierName || null,
    usageNotes: edrEntry.usageNotes || null,
    cargoFlags,
    timetableIndex: clampedIdx,
    totalStops: stops.length,
    distToNextStationM,
    etaMs,
    etaText: formatHHMM(etaMs),
    etaSource,
    prevStop: prevStop
      ? {
          name: prevStop.name,
          arr: formatHHMM(prevStop.arrMs),
          dep: formatHHMM(prevStop.depMs),
          actualDep: formatHHMM(prevStop.actualDepMs),
        }
      : null,
    nextStop: nextStop
      ? {
          name: nextStop.name,
          arr: formatHHMM(scheduledArr),
          dep: formatHHMM(scheduledDep),
          stopType: nextStop.stopType,
          platform: nextStop.platform,
          track: nextStop.track,
          line: nextStop.line,
          mileage: nextStop.mileage,
          maxSpeed: nextStop.maxSpeed,
          leftTrack: nextStop.leftTrack,
          eta: formatHHMM(etaMs),
          etaSource,
          distM: distToNextStationM,
        }
      : null,
    nextCommercialStop,
    upcomingPoints,
  };
}

// Posterunki BEZ toru głównego dodatkowego do odstawienia / wyprzedzania pociągu
// (posterunki odgałęźne podg oraz punkty bez torów postojowych dla wyprzedzania — w tym Lublin Region DLC!)
const NO_OVERTAKE_POSTS = new Set([
  'dorota',
  'juliusz',
  'knapowka',
  'sprowa',
  'pilichowice',
  'starzyny',
  'stara wies',
  'krakow przedmiescie',
  'raciborowice',
  'retkinia',
  'gajewniki',
  'zakowice poludniowe',
  'glinnik',
  'warszawa wlochy',
  // Lublin Region DLC (Linia nr 7):
  'adampol', // podg Adampol — brak toru do wyprzedzania
]);

// Małe posterunki / mijanki, gdzie nie powinno się odstawiać długich składów towarowych (> 450 m)
const SHORT_SIDING_POSTS = new Set([
  'niedzwiedz',
  'slomniki',
  'zastow',
  'lowicz przedmiescie',
  'sosnowiec poludniowy',
  'plycwia',
  'belchow',
  'jackowice',
  'rokiciny',
  'witonia',
  // Lublin Region DLC (Linia nr 7):
  'minkowice',
  'zawadowka',
]);

function canStationHoldSiding(name) {
  return !NO_OVERTAKE_POSTS.has(normalizeName(name));
}

function getTrainPriority(categoryCode, delayMin) {
  let base = 50;
  if (categoryCode === 'EIP') base = 100;
  else if (categoryCode === 'EC/IC') base = 90;
  else if (categoryCode === 'IC') base = 80;
  else if (categoryCode === 'TLK') base = 70;
  else if (categoryCode === 'IR') base = 60;
  else if (categoryCode === 'T') base = 25;
  else base = 55; // ROJ, MOJ, RPJ, OS itp.
  if (typeof delayMin === 'number' && delayMin >= 10 && base >= 55) base += 5;
  return base;
}

function formatDatePL(utcShiftedMs) {
  if (!Number.isFinite(utcShiftedMs)) return '';
  const d = new Date(utcShiftedMs);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}.${mm}.${yyyy}`;
}

/**
 * Wyznacza sugestie wyprzedzania zgodne z realiami PKP PLK:
 * 1) Używa wyłącznie stacji posiadających tory do zatrzymania/wyprzedzania (wyklucza podg z NO_OVERTAKE_POSTS).
 * 2) Sprawdza oba kierunki (rosnące indeksy w obu rozkładach) i wyklucza parę towarowy-towarowy.
 * 3) NIE opóźnia niepotrzebnie wolniejszego pociągu dla szybszego pociągu jadącego PRZED CZASEM:
 *    efektywny przyjazd szybszego = max(ETA_live, planowy_przyjazd).
 * 4) Sugeruje wyprzedzanie DOPIERO gdy wolniejszy pociąg faktycznie NIE ZDĄŻY do następnej wspólnej
 *    stacji z bezpiecznym odstępem 2 min przed efektywnym (planowym lub opóźnionym) przyjazdem szybszego.
 */
function computeOvertakingSuggestions(processed, st, serverLocalMs) {
  const HEADWAY_MS = 2 * 60000; // 2 min bezpiecznego następstwa na szlaku
  const trainByNo = new Map();
  const edrUpcomingByTrain = new Map();

  for (const t of processed) {
    trainByNo.set(t.trainNo, t);
    const edr = st.edrMap.get(t.trainNo);
    if (!edr || !edr.stops || edr.stops.length === 0) continue;
    const startIdx = Math.max(0, Number(t.timetableIndex ?? 0));
    const slice = edr.stops.slice(startIdx, startIdx + 22).map((s) => ({
      name: s.name,
      norm: normalizeName(s.name),
      arrMs: s.arrMs,
      depMs: s.depMs,
      plannedStopMs: Math.max(0, Number(s.plannedStopMin || 0)) * 60000,
      stopType: s.stopType,
      idx: s.idx,
      maxSpeed: s.maxSpeed,
    }));
    edrUpcomingByTrain.set(t.trainNo, slice);
  }

  const holdsBySlow = new Map();
  const overtakesByFast = new Map();
  const candidates = processed.filter((t) => edrUpcomingByTrain.has(t.trainNo));

  function estimateArrivalMs(train, stop, stopCoords, cruiseKmh, delayMs) {
    const distM = haversineMeters(train.lat, train.lon, stopCoords.lat, stopCoords.lon);
    const effVelMs = ((train.velocity > 30 ? train.velocity : cruiseKmh * 0.88) * 1000) / 3600;
    const etaGps = serverLocalMs + ((distM * 1.12) / effVelMs) * 1000;
    // Jeśli mamy rozkład + aktualne opóźnienie, łączymy GPS (70%) i czas plan+opóźnienie (30%),
    // ale nigdy w przeszłość względem teraz.
    const etaTt = stop.arrMs ? stop.arrMs + delayMs : etaGps;
    const eta = Math.max(serverLocalMs + 30000, etaGps * 0.7 + etaTt * 0.3);
    return { distM, etaMs: eta };
  }

  for (let i = 0; i < candidates.length; i++) {
    const fast = candidates[i];
    const fastPrio = getTrainPriority(fast.category, fast.delayMin);
    const fastStops = edrUpcomingByTrain.get(fast.trainNo);
    if (!fastStops || fastStops.length < 2) continue;

    const fastCruise = Math.max(
      fast.velocity > 35 ? fast.velocity : 0,
      fast.category === 'EIP' ? 160 : fast.category === 'EC/IC' || fast.category === 'IC' ? 130 : fast.category === 'TLK' ? 115 : fast.category === 'T' ? 80 : 100
    );
    const fastDelayMs = (typeof fast.delayMin === 'number' ? fast.delayMin : 0) * 60000;
    const fastMap = new Map();
    for (const s of fastStops) {
      if (!fastMap.has(s.norm)) fastMap.set(s.norm, s);
    }

    for (let j = 0; j < candidates.length; j++) {
      if (i === j) continue;
      const slow = candidates[j];
      const slowPrio = getTrainPriority(slow.category, slow.delayMin);
      const slowCruise = Math.max(
        slow.velocity > 25 ? slow.velocity : 0,
        slow.category === 'T' ? 75 : slow.category === 'EIP' ? 160 : slow.category === 'IC' ? 125 : slow.category === 'TLK' ? 110 : 95
      );

      // Nie odstawiamy towarowego dla innego towarowego
      if (fast.category === 'T' && slow.category === 'T') continue;

      const prioAdvantage = fastPrio - slowPrio;
      const speedDiff = fastCruise - slowCruise;
      if (prioAdvantage < 15 && speedDiff < 25) continue;
      if (prioAdvantage < 0) continue;

      const slowStops = edrUpcomingByTrain.get(slow.trainNo);
      if (!slowStops || slowStops.length < 2) continue;

      // Wspólne stacje + weryfikacja TEGO SAMEGO kierunku jazdy
      const matched = [];
      for (const ss of slowStops) {
        const fs = fastMap.get(ss.norm);
        if (fs) matched.push({ ss, fs });
      }
      if (matched.length < 2) continue;

      let sameDirPairs = 0;
      let oppDirPairs = 0;
      for (let k = 1; k < matched.length; k++) {
        if (matched[k].fs.idx > matched[k - 1].fs.idx) sameDirPairs += 1;
        else if (matched[k].fs.idx < matched[k - 1].fs.idx) oppDirPairs += 1;
      }
      if (sameDirPairs < 1 || oppDirPairs > 0) continue;

      const slowDelayMs = (typeof slow.delayMin === 'number' ? slow.delayMin : 0) * 60000;
      const slowDelayMin = typeof slow.delayMin === 'number' ? slow.delayMin : 0;

      // Szukamy pierwszej stacji Z TOREM DO WYPRZEDZANIA, przed którą fast jest za slow,
      // i gdzie slow faktycznie NIE ZDĄŻY do kolejnej wspólnej stacji przed EFEKTYWNYM czasem fast!
      let passStation = null;

      for (let mIdx = 0; mIdx < matched.length; mIdx++) {
        const { ss, fs } = matched[mIdx];
        const stMeta = st.stationCoordsByNorm.get(ss.norm);
        if (!stMeta) continue;

        // 1) Posterunek MUSI posiadać tor do zatrzymania / wyprzedzania pociągu!
        if (!canStationHoldSiding(ss.name)) continue;
        // Długich składów towarowych nie pchamy na krótkie mijanki
        if (slow.category === 'T' && SHORT_SIDING_POSTS.has(ss.norm)) continue;

        const slowCand = estimateArrivalMs(slow, ss, stMeta, slowCruise, slowDelayMs);
        const fastCand = estimateArrivalMs(fast, ss, stMeta, fastCruise, fastDelayMs);

        // fast musi być za slow i w zasięgu decyzyjnym
        if (fastCand.distM <= slowCand.distM + 500) continue;
        if (slowCand.distM > 28000 || fastCand.distM > 62000) continue;

        // Czas przyjazdu szybszego pociągu względem jego PLANU:
        // Jeśli szybszy jedzie PRZED CZASEM (np. -10'), liczymy go jako jadącego WG PLANU!
        const fastDelayAtCandMin = fs.arrMs ? Math.round((fastCand.etaMs - fs.arrMs) / 60000) : Math.round(fastDelayMs / 60000);
        const fastIsEarlyAtCand = fastDelayAtCandMin <= -2;
        const fastEffCandMs = fs.arrMs ? Math.max(fastCand.etaMs, fs.arrMs) : fastCand.etaMs;

        // Horyzont planowania: efektywnie 2–38 min od teraz
        const fastEffInMin = (fastEffCandMs - serverLocalMs) / 60000;
        if (fastEffInMin < 2 || fastEffInMin > 38) continue;

        // 2) Sprawdź, czy wolniejszy ZDĄŻY przejechać do następnej wspólnej stacji (wyjścia ze wspólnego szlaku)!
        const nextPair = mIdx + 1 < matched.length ? matched[mIdx + 1] : null;
        let slowMissesNext = false;
        let conflictPointName = ss.name;
        let slowCheckEtaMs = slowCand.etaMs;
        let fastCheckEffMs = fastEffCandMs;
        let fastCheckPlanMs = fs.arrMs;
        let fastIsEarly = fastIsEarlyAtCand;
        let fastEarlyMin = fastIsEarlyAtCand ? Math.abs(fastDelayAtCandMin) : 0;

        if (nextPair) {
          const nextCoords = st.stationCoordsByNorm.get(nextPair.ss.norm);
          const slowSegMs =
            nextPair.ss.arrMs && (ss.depMs || ss.arrMs) && nextPair.ss.arrMs > (ss.depMs || ss.arrMs)
              ? nextPair.ss.arrMs - (ss.depMs || ss.arrMs)
              : nextCoords
                ? ((haversineMeters(stMeta.lat, stMeta.lon, nextCoords.lat, nextCoords.lon) * 1.12) /
                    ((slowCruise * 1000) / 3600)) *
                  1000
                : 5 * 60000;

          const fastSegMs =
            nextPair.fs.arrMs && (fs.depMs || fs.arrMs) && nextPair.fs.arrMs > (fs.depMs || fs.arrMs)
              ? nextPair.fs.arrMs - (fs.depMs || fs.arrMs)
              : nextCoords
                ? ((haversineMeters(stMeta.lat, stMeta.lon, nextCoords.lat, nextCoords.lon) * 1.12) /
                    ((fastCruise * 1000) / 3600)) *
                  1000
                : 3.5 * 60000;

          const slowDepCandMs = Math.max(slowCand.etaMs + ss.plannedStopMs, ss.depMs || 0);
          const slowEtaNextMs = slowDepCandMs + slowSegMs;
          const fastEtaNextMs = fastCand.etaMs + fastSegMs;
          const fastNextDelayMin = nextPair.fs.arrMs
            ? Math.round((fastEtaNextMs - nextPair.fs.arrMs) / 60000)
            : fastDelayAtCandMin;

          // KLUCZOWE: szybszy pociąg jadący PRZED CZASEM nie wymusza postoju wolniejszego!
          const fastEffNextMs = nextPair.fs.arrMs ? Math.max(fastEtaNextMs, nextPair.fs.arrMs) : fastEtaNextMs;

          // Jeśli wg planu szybszy miał być min. 2 min PO wolniejszym, a wolniejszy jedzie zgodnie z planem (≤ +1'), NIE ZATRZYMUJEMY!
          if (
            nextPair.fs.arrMs &&
            nextPair.ss.arrMs &&
            nextPair.fs.arrMs >= nextPair.ss.arrMs + HEADWAY_MS &&
            slowDelayMin <= 1
          ) {
            continue;
          }

          // Jeśli wolniejszy ZDĄŻY do następnej wspólnej stacji z zapasem 2 min przed efektywnym przyjazdem szybszego -> NIE ZATRZYMUJEMY!
          if (slowEtaNextMs + HEADWAY_MS <= fastEffNextMs) {
            continue;
          }

          slowMissesNext = true;
          conflictPointName = nextPair.ss.name;
          slowCheckEtaMs = slowEtaNextMs;
          fastCheckEffMs = fastEffNextMs;
          fastCheckPlanMs = nextPair.fs.arrMs;
          fastIsEarly = fastNextDelayMin <= -2;
          fastEarlyMin = fastIsEarly ? Math.abs(fastNextDelayMin) : 0;
        } else {
          // Brak kolejnej wspólnej stacji — porównaj bezpośrednio na tej stacji
          if (fs.arrMs && ss.arrMs && fs.arrMs >= ss.arrMs + HEADWAY_MS && slowDelayMin <= 1) continue;
          if (slowCand.etaMs + HEADWAY_MS <= fastEffCandMs) continue;
          slowMissesNext = true;
        }

        if (!slowMissesNext) continue;

        const fullSt = st.stations.find((x) => normalizeName(x.name) === ss.norm);
        const deficitMin = Math.max(1, Math.round((slowCheckEtaMs + HEADWAY_MS - fastCheckEffMs) / 60000));

        passStation = {
          name: ss.name,
          norm: ss.norm,
          id: fullSt?.id || null,
          prefix: fullSt?.prefix || stMeta.prefix,
          dispatched: Boolean(fullSt?.dispatched),
          lat: stMeta.lat,
          lon: stMeta.lon,
          slowEtaMs: slowCand.etaMs,
          fastEffCandMs,
          fastLiveCandMs: fastCand.etaMs,
          fastPlanCandMs: fs.arrMs,
          fastIsEarly,
          fastEarlyMin,
          fastDelayAtCandMin,
          conflictPointName,
          slowCheckEtaText: formatHHMM(slowCheckEtaMs),
          fastCheckEffText: formatHHMM(fastCheckEffMs),
          fastCheckPlanText: formatHHMM(fastCheckPlanMs),
          deficitMin,
          distBetweenM: Math.round(fastCand.distM - slowCand.distM),
        };
        break;
      }

      if (!passStation) continue;

      const urgent = passStation.deficitMin >= 3 || passStation.distBetweenM < 5500;

      let group = holdsBySlow.get(slow.trainNo);
      if (!group) {
        group = {
          slowNo: slow.trainNo,
          slowCat: slow.category,
          slowColor: slow.categoryColor,
          slowDelayMin,
          slowVel: Math.round(slow.velocity),
          stationName: passStation.name,
          stationId: passStation.id,
          stationPrefix: passStation.prefix,
          stationDispatched: passStation.dispatched,
          lat: passStation.lat,
          lon: passStation.lon,
          slowEtaMs: passStation.slowEtaMs,
          conflictPointName: passStation.conflictPointName,
          slowCheckEtaText: passStation.slowCheckEtaText,
          passers: new Map(),
          minDistBetweenM: passStation.distBetweenM,
          maxDeficitMin: passStation.deficitMin,
          urgent: false,
        };
        holdsBySlow.set(slow.trainNo, group);
      } else if (
        passStation.slowEtaMs < group.slowEtaMs &&
        canStationHoldSiding(passStation.name)
      ) {
        group.stationName = passStation.name;
        group.stationId = passStation.id;
        group.stationPrefix = passStation.prefix;
        group.stationDispatched = passStation.dispatched;
        group.lat = passStation.lat;
        group.lon = passStation.lon;
        group.slowEtaMs = passStation.slowEtaMs;
        group.conflictPointName = passStation.conflictPointName;
        group.slowCheckEtaText = passStation.slowCheckEtaText;
      }

      if (passStation.distBetweenM < group.minDistBetweenM) group.minDistBetweenM = passStation.distBetweenM;
      if (passStation.deficitMin > group.maxDeficitMin) group.maxDeficitMin = passStation.deficitMin;
      if (urgent) group.urgent = true;

      group.passers.set(fast.trainNo, {
        trainNo: fast.trainNo,
        category: fast.category,
        color: fast.categoryColor,
        etaMs: passStation.fastEffCandMs,
        etaText: formatHHMM(passStation.fastEffCandMs),
        liveEtaText: formatHHMM(passStation.fastLiveCandMs),
        planText: formatHHMM(passStation.fastPlanCandMs),
        delayMin: passStation.fastDelayAtCandMin,
        isEarly: passStation.fastIsEarly,
        earlyMin: passStation.fastEarlyMin,
        fastCheckEffText: passStation.fastCheckEffText,
        deficitMin: passStation.deficitMin,
        vel: Math.round(fast.velocity),
        distBetweenM: passStation.distBetweenM,
      });

      if (!overtakesByFast.has(fast.trainNo)) overtakesByFast.set(fast.trainNo, []);
      overtakesByFast.get(fast.trainNo).push({
        slowNo: slow.trainNo,
        slowCat: slow.category,
        stationName: passStation.name,
        etaText: formatHHMM(passStation.fastEffCandMs),
        distBetweenM: passStation.distBetweenM,
        isEarly: passStation.fastIsEarly,
      });
    }
  }

  // Złóż czytelne sugestie z uzasadnieniem (wg planu vs realne opóźnienie!)
  const suggestions = [];
  for (const g of holdsBySlow.values()) {
    const passers = [...g.passers.values()]
      .sort((a, b) => a.etaMs - b.etaMs)
      .slice(0, 4);
    if (passers.length === 0) continue;

    // Filtruj tylko szybsze mieszczące się w sensownym oknie max 12 min po pierwszym wyprzedzającym
    const firstEtaMs = passers[0].etaMs;
    const groupedPassers = passers.filter((p) => p.etaMs - firstEtaMs <= 12 * 60000);
    const lastEtaMs = groupedPassers[groupedPassers.length - 1].etaMs;
    const holdUntilMs = lastEtaMs + HEADWAY_MS;
    const holdUntilText = formatHHMM(holdUntilMs);

    const passerNames = groupedPassers
      .map((p) => {
        const earlyNote = p.isEarly ? `, plan • teraz -${p.earlyMin}'` : p.delayMin >= 2 ? `, +${p.delayMin}'` : '';
        return `${p.category} ${p.trainNo} (${p.etaText}${earlyNote})`;
      })
      .join(', ');
    const verb = groupedPassers.length === 1 ? 'wyprzedził go' : 'wyprzedziły go';
    const message = `Daj ${g.slowCat} ${g.slowNo} na tor boczny (stacja: ${g.stationName}) do godz. ${holdUntilText}, aby ${verb}: ${passerNames}.`;

    const p0 = groupedPassers[0];
    const slowDelayTag = g.slowDelayMin > 0 ? `+${g.slowDelayMin}'` : g.slowDelayMin < 0 ? `${g.slowDelayMin}'` : 'planowo';
    const reason =
      g.conflictPointName && g.conflictPointName !== g.stationName
        ? `Nie zdąży do ${g.conflictPointName} (${slowDelayTag}, ETA ${g.slowCheckEtaText}) przed ${p0.category} ${p0.trainNo} (efekt. ${p0.fastCheckEffText}${p0.isEarly ? ` • wg planu, jedzie -${p0.earlyMin}'` : ''}).`
        : `Zbliża się konflikt czasowy z ${p0.category} ${p0.trainNo} (${p0.isEarly ? `liczono wg planu` : `+${Math.max(0, p0.delayMin)}'`}).`;

    const suggObj = {
      id: `hold-${g.slowNo}-${g.stationPrefix}`,
      type: 'hold-overtake',
      priority: g.urgent ? 'high' : 'normal',
      slowNo: g.slowNo,
      slowCat: g.slowCat,
      slowColor: g.slowColor,
      stationName: g.stationName,
      stationId: g.stationId,
      stationPrefix: g.stationPrefix,
      stationDispatched: g.stationDispatched,
      lat: g.lat,
      lon: g.lon,
      slowEtaText: formatHHMM(g.slowEtaMs),
      holdUntilText,
      holdUntilMs,
      minDistBetweenM: g.minDistBetweenM,
      maxDeficitMin: g.maxDeficitMin,
      passers: groupedPassers,
      message,
      reason,
    };
    suggestions.push(suggObj);

    const slowTrain = trainByNo.get(g.slowNo);
    if (slowTrain) slowTrain.suggestions.push(suggObj);
  }

  for (const [fastNo, list] of overtakesByFast) {
    const fastTrain = trainByNo.get(fastNo);
    if (!fastTrain) continue;
    const top = list.sort((a, b) => a.distBetweenM - b.distBetweenM)[0];
    if (!top) continue;
    fastTrain.suggestions.push({
      id: `pass-${fastNo}-${top.slowNo}`,
      type: 'fast-overtakes',
      priority: top.distBetweenM < 5000 ? 'high' : 'info',
      slowNo: top.slowNo,
      slowCat: top.slowCat,
      stationName: top.stationName,
      message: `Przed nim wolniejszy ${top.slowCat} ${top.slowNo} (${(top.distBetweenM / 1000).toFixed(1)} km przed), który nie zdąży przed jego planowym/efektywnym torem — sugerowane wyprzedzenie (stacja: ${top.stationName}, ~${top.etaText}).`,
    });
  }

  suggestions.sort((a, b) => {
    const pr = { high: 0, normal: 1, info: 2 };
    if ((pr[a.priority] ?? 9) !== (pr[b.priority] ?? 9)) return (pr[a.priority] ?? 9) - (pr[b.priority] ?? 9);
    if (a.stationDispatched !== b.stationDispatched) return Number(b.stationDispatched) - Number(a.stationDispatched);
    return (b.maxDeficitMin ?? 0) - (a.maxDeficitMin ?? 0);
  });

  return suggestions.slice(0, 35);
}

function buildPayload(st) {
  const serverLocalMs = getServerLocalClockMs(st);
  const trains = st.trainsProcessed;
  const userTrains = trains.filter((t) => t.isPlayer).length;
  const atRed = trains.filter((t) => t.signalSpeed === 0).length;
  const restricted = trains.filter((t) => typeof t.signalSpeed === 'number' && t.signalSpeed > 0 && t.signalSpeed <= 130).length;
  const delayed5 = trains.filter((t) => typeof t.delayMin === 'number' && t.delayMin >= 5).length;
  const dispatchedStations = st.stations.filter((s) => s.dispatched).length;
  const stationsEnriched = st.stations.map((s) => {
    if (!s.dispatcherSteamId) return s;
    const prof = steamProfiles.get(s.dispatcherSteamId);
    if (!prof) return s;
    return { ...s, dispatcherName: prof.name, dispatcherAvatar: prof.avatar };
  });

  return {
    server: st.code,
    serverClock: formatHHMMSS(serverLocalMs),
    serverDate: formatDatePL(serverLocalMs),
    serverLocalMs,
    serverTimeZoneHours: st.timeZoneHours,
    pollIntervalMs: POLL_INTERVAL_MS,
    updatedAt: st.lastSuccessAt,
    error: st.lastError,
    edrLoaded: st.edrCount > 0,
    edrCount: st.edrCount,
    edrUpdating: st.edrFetching,
    stats: {
      totalTrains: trains.length,
      playerTrains: userTrains,
      botTrains: trains.length - userTrains,
      atRed,
      restricted,
      delayed5,
      dispatchedStations,
      totalStations: st.stations.length,
      learnedSignals: Object.keys(signalGraph.nodes).length,
      suggestionsCount: st.suggestions.length,
    },
    trains,
    stations: stationsEnriched,
    alerts: st.alerts,
    suggestions: st.suggestions,
  };
}

function broadcastSSE(st, payloadStr) {
  for (const res of st.sseClients) {
    try {
      res.write(`data: ${payloadStr}\n\n`);
    } catch {
      st.sseClients.delete(res);
    }
  }
}

async function pollServer(st) {
  if (st.polling) return;
  st.polling = true;
  const now = Date.now();
  st.lastPollAt = now;

  try {
    refreshServersIfNeeded();
    refreshServerTime(st);
    refreshStations(st);
    refreshEDRInBackground(st);

    const json = await fetchJSON(
      `https://panel.simrail.eu:8084/trains-open?serverCode=${st.code}`,
      10000
    );

    if (!Array.isArray(json.data)) {
      throw new Error('Nieprawidłowy format odpowiedzi z SimRail API');
    }

    const serverLocalMs = getServerLocalClockMs(st);
    const liveStates = new Map();
    const signalOccupants = new Map(); // signalId -> trainNo[]

    // Krok 1: Zaktualizuj mapę żywych semaforów i naucz graf przejść A -> B
    for (const raw of json.data) {
      const td = raw.TrainData || {};
      const lat = Number(td.Latititute ?? td.Latitude);
      const lon = Number(td.Longitute ?? td.Longitude);
      const dist = Number(td.DistanceToSignalInFront);
      const spdRaw = td.SignalInFrontSpeed;
      const sig = parseSignalRaw(td.SignalInFront);
      const spdNorm = sig ? normalizeSpeedLimit(spdRaw) : null;
      const memKey = raw.RunId || String(raw.TrainNoLocal);
      const prev = st.trainMemory.get(memKey);

      if (sig) {
        recordSignalObservation(sig, spdNorm, lat, lon, now);

        const existing = liveStates.get(sig.id);
        if (!existing || (Number.isFinite(dist) && dist < existing.minDist)) {
          liveStates.set(sig.id, {
            speed: spdNorm,
            rawSpeed: spdRaw,
            seenAt: now,
            minDist: Number.isFinite(dist) ? dist : Infinity,
            trainNo: String(raw.TrainNoLocal || ''),
          });
        }
        if (!signalOccupants.has(sig.id)) signalOccupants.set(sig.id, []);
        signalOccupants.get(sig.id).push({
          trainNo: String(raw.TrainNoLocal),
          dist: Number.isFinite(dist) ? Math.round(dist) : null,
          vel: Math.round(Number(td.Velocity || 0)),
        });

        // Uczenie krawędzi A -> B (wraz z kontekstem trasy do wyboru właściwego rozjazdu!)
        if (prev && prev.signalId && prev.signalId !== sig.id) {
          const movedM = haversineMeters(prev.lat, prev.lon, lat, lon);
          const timeDeltaSec = (now - prev.seenAt) / 1000;
          if (timeDeltaSec > 0 && timeDeltaSec < 25 && movedM < 1800) {
            const estEdgeDist =
              Number.isFinite(dist) && Number.isFinite(prev.distToSig)
                ? dist - prev.distToSig + movedM
                : dist;
            const edrForCtx = st.edrMap.get(String(raw.TrainNoLocal));
            const idxForCtx = Number(td.VDDelayedTimetableIndex ?? -1);
            const stopForCtx =
              edrForCtx?.stops && Number.isFinite(idxForCtx) && idxForCtx >= 0
                ? edrForCtx.stops[Math.min(edrForCtx.stops.length - 1, idxForCtx)]
                : null;
            const catForCtx = getTrainCategory(raw.TrainName, raw.TrainNoLocal);
            recordSignalEdge(prev.signalId, sig.id, estEdgeDist, now, {
              nextStopNorm: stopForCtx ? normalizeName(stopForCtx.name) : null,
              line: stopForCtx?.line ?? null,
              group: catForCtx.group,
            });
          }
        }
      }
    }

    st.liveSignalStates = liveStates;

    // Krok 2: Przetwórz każdy pociąg i wygeneruj alerty dyżurnego
    const processed = [];
    const alerts = [];

    for (const raw of json.data) {
      const td = raw.TrainData || {};
      const lat = Number(td.Latititute ?? td.Latitude);
      const lon = Number(td.Longitute ?? td.Longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      const vel = Math.max(0, Number(td.Velocity || 0));
      const sig = parseSignalRaw(td.SignalInFront);
      const dist = Number(td.DistanceToSignalInFront);
      const spdNorm = sig ? normalizeSpeedLimit(td.SignalInFrontSpeed) : null;
      const trainNo = String(raw.TrainNoLocal || '');
      const memKey = raw.RunId || trainNo;
      const prev = st.trainMemory.get(memKey);

      // Kurs (bearing) wygładzony z ruchu GPS
      let bearing = prev?.bearing ?? 0;
      if (prev) {
        const moved = haversineMeters(prev.lat, prev.lon, lat, lon);
        if (moved >= 12 && moved < 2500) {
          bearing = computeBearing(prev.lat, prev.lon, lat, lon);
        }
      }

      // Czas oczekiwania na S1 (czerwonym)
      let stoppedRedSince = prev?.stoppedRedSince ?? null;
      if (spdNorm === 0 && vel < 3 && sig) {
        if (!stoppedRedSince) stoppedRedSince = now;
      } else {
        stoppedRedSince = null;
      }
      const waitRedSec = stoppedRedSince ? Math.round((now - stoppedRedSince) / 1000) : 0;

      // Zapamiętaj do następnego ticka (wraz z poprzednim semaforem, by nie cofać się w grafie!)
      const lastPrevSignalId =
        sig && prev?.signalId && prev.signalId !== sig.id
          ? prev.signalId
          : prev?.prevSignalId || null;

      st.trainMemory.set(memKey, {
        lat,
        lon,
        bearing,
        signalId: sig?.id || prev?.signalId || null,
        prevSignalId: lastPrevSignalId,
        distToSig: Number.isFinite(dist) ? dist : null,
        sigSpeed: spdNorm,
        seenAt: now,
        stoppedRedSince,
      });

      const category = getTrainCategory(raw.TrainName, trainNo);
      const isPlayer =
        raw.Type === 'user' || Boolean(td.ControlledBySteamID) || Boolean(td.ControlledByXboxID);
      const driverProf = getSteamProfile(td.ControlledBySteamID || null);
      const edrEntry = st.edrMap.get(trainNo) || null;
      const progress = estimateTrainProgress(raw, edrEntry, st, serverLocalMs);

      // Najbliższa stacja
      let nearestStation = null;
      let nearestDist = Infinity;
      let nearbyDispatched = null;
      for (const s of st.stations) {
        const d = haversineMeters(lat, lon, s.lat, s.lon);
        if (d < nearestDist) {
          nearestDist = d;
          nearestStation = s;
        }
        if (s.dispatched && d < 5000 && (!nearbyDispatched || d < nearbyDispatched.distM)) {
          nearbyDispatched = { name: s.name, prefix: s.prefix, distM: Math.round(d) };
        }
      }

      // Następne 3 semafory (z dopasowaniem trasy po następnym przystanku, linii i kategorii!)
      const nextSignals = resolveNextSignals(
        sig,
        Number.isFinite(dist) ? dist : null,
        spdNorm,
        liveStates,
        now,
        lastPrevSignalId,
        {
          trainNo,
          nextStopNorm: progress.nextStop?.name ? normalizeName(progress.nextStop.name) : null,
          line: progress.nextStop?.line ?? null,
          group: category.group,
          lat,
          lon,
          bearing,
        }
      );

      // Przewidywany czas do semafora #1 w sekundach
      const timeToSigSec =
        Number.isFinite(dist) && dist > 0 && vel > 2
          ? Math.round(dist / ((vel * 1000) / 3600))
          : null;

      // Pozycja pociągu na liście oczekujących przed tym samym semaforem
      const occ = sig ? signalOccupants.get(sig.id) || [] : [];
      const sameSigCount = occ.length;

      // Alerty dla dyżurnego
      if (sig && waitRedSec >= 120) {
        alerts.push({
          id: `red-${trainNo}`,
          level: waitRedSec >= 300 ? 'critical' : 'warn',
          type: 'red-wait',
          trainNo,
          title: `Oczekuje przed S1 (${Math.floor(waitRedSec / 60)} min)`,
          detail: `${sig.display} • ${progress.nextStop?.name || nearestStation?.name || ''}`,
          lat,
          lon,
        });
      }
      if (sig && spdNorm === 0 && vel >= 80 && Number.isFinite(dist) && dist < 850) {
        alerts.push({
          id: `fast-red-${trainNo}`,
          level: 'critical',
          type: 'fast-approach-red',
          trainNo,
          title: `Szybkie zbliżanie do S1! (${Math.round(vel)} km/h)`,
          detail: `${sig.display} za ${Math.round(dist)} m`,
          lat,
          lon,
        });
      }
      if (typeof progress.delayMin === 'number' && progress.delayMin >= 10) {
        alerts.push({
          id: `delay-${trainNo}`,
          level: progress.delayMin >= 20 ? 'critical' : 'warn',
          type: 'delay',
          trainNo,
          title: `Opóźnienie +${progress.delayMin} min`,
          detail: `${raw.StartStation} → ${raw.EndStation}`,
          lat,
          lon,
        });
      }
      if (sameSigCount >= 2 && sig) {
        alerts.push({
          id: `occ-${sig.id}-${trainNo}`,
          level: 'warn',
          type: 'same-signal',
          trainNo,
          title: `${sameSigCount} poc. przed semaforem ${sig.display}`,
          detail: occ.map((o) => `${o.trainNo} (${o.dist ?? '?'}m)`).join(', '),
          lat,
          lon,
        });
      }
      if (progress.cargoFlags.some((f) => f.level === 'danger')) {
        alerts.push({
          id: `cargo-${trainNo}`,
          level: 'info',
          type: 'cargo',
          trainNo,
          title: `Przesyłka specjalna (${progress.cargoFlags.map((f) => f.code).join(', ')})`,
          detail: `${progress.cargoFlags.map((f) => f.label).join(', ')}`,
          lat,
          lon,
        });
      }

      processed.push({
        id: raw.id || memKey,
        runId: raw.RunId || null,
        trainNo,
        trainName: raw.TrainName || '',
        category: category.code,
        categoryLabel: category.label,
        categoryColor: category.color,
        categoryGroup: category.group,
        startStation: raw.StartStation || '',
        endStation: raw.EndStation || '',
        vehicles: raw.Vehicles || [],
        vehicleShort: cleanVehicleName(raw.Vehicles),
        isPlayer,
        steamId: td.ControlledBySteamID || null,
        xboxId: td.ControlledByXboxID || null,
        driverName: driverProf.name,
        driverAvatar: driverProf.avatar,
        inBorderArea: Boolean(td.InBorderStationArea),
        lat,
        lon,
        bearing: Math.round(bearing),
        velocity: Math.round(vel * 10) / 10,
        signalId: sig?.id || null,
        signalDisplay: sig?.display || null,
        signalDistance: Number.isFinite(dist) ? Math.round(dist) : null,
        signalSpeed: spdNorm,
        signalSpeedRaw: td.SignalInFrontSpeed ?? null,
        timeToSigSec,
        waitRedSec,
        sameSigCount,
        nextSignals,
        delayMin: progress.delayMin,
        delaySource: progress.delaySource,
        timetableIndex: progress.timetableIndex ?? null,
        etaText: progress.etaText,
        etaSource: progress.etaSource,
        lineMaxSpeed: progress.lineMaxSpeed,
        carrierName: progress.carrierName,
        usageNotes: progress.usageNotes,
        cargoFlags: progress.cargoFlags,
        nextStop: progress.nextStop,
        prevStop: progress.prevStop,
        nextCommercialStop: progress.nextCommercialStop,
        upcomingPoints: progress.upcomingPoints,
        hasEdr: progress.hasEdr,
        suggestions: [],
        nearestStation: nearestStation
          ? { name: nearestStation.name, prefix: nearestStation.prefix, distM: Math.round(nearestDist), dispatched: nearestStation.dispatched }
          : null,
        nearbyDispatched,
      });
    }

    // Usuń przestarzałe wpisy z trainMemory (pociągi które zniknęły > 5 min temu)
    for (const [k, v] of st.trainMemory) {
      if (now - v.seenAt > 300000) st.trainMemory.delete(k);
    }

    // Sortuj alerty wg priorytetu
    const sevRank = { critical: 0, warn: 1, info: 2 };
    alerts.sort((a, b) => (sevRank[a.level] ?? 9) - (sevRank[b.level] ?? 9));

    // Wygeneruj sugestie wyprzedzania / odstawiania na bok dla dyżurnych
    const suggestions = computeOvertakingSuggestions(processed, st, serverLocalMs);

    st.trainsRaw = json.data;
    st.trainsProcessed = processed;
    st.alerts = alerts.slice(0, 60);
    st.suggestions = suggestions;
    st.lastSuccessAt = now;
    st.lastError = null;

    if (st.sseClients.size > 0) {
      const payloadStr = JSON.stringify(buildPayload(st));
      broadcastSSE(st, payloadStr);
    }
  } catch (err) {
    st.lastError = err.message;
    console.warn(`[Poll:${st.code}] ${err.message}`);
  } finally {
    st.polling = false;
  }
}

function ensurePolling(serverCode) {
  const st = getOrCreateState(serverCode);
  if (!st.intervalHandle) {
    pollServer(st);
    st.intervalHandle = setInterval(() => {
      // Jeśli nikt nie słucha i dawno nie było zapytań, nie obciążamy API (wyjątek: domyślny PL3)
      const idle =
        st.code !== DEFAULT_SERVER &&
        st.sseClients.size === 0 &&
        Date.now() - st.lastPollAt > 120000;
      if (idle) {
        clearInterval(st.intervalHandle);
        st.intervalHandle = null;
        return;
      }
      pollServer(st);
    }, POLL_INTERVAL_MS);
  }
  return st;
}

// === SERWER HTTP ===
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleApiTimetable(urlObj, res) {
  const server = (urlObj.searchParams.get('server') || DEFAULT_SERVER).toLowerCase().replace(/[^a-z0-9]/g, '');
  const train = (urlObj.searchParams.get('train') || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!train) return sendJSON(res, 400, { error: 'Brak parametru train' });

  const st = ensurePolling(server);
  const cached = st.timetableCache.get(train);
  if (cached && Date.now() - cached.fetchedAt < TIMETABLE_CACHE_MS) {
    return sendJSON(res, 200, cached.data);
  }

  try {
    const rawResp = await fetchJSON(
      `https://api1.aws.simrail.eu:8082/api/getAllTimetables?serverCode=${server}&train=${encodeURIComponent(train)}`,
      12000
    );
    const raw = Array.isArray(rawResp) ? rawResp[0] || {} : rawResp || {};
    const edrEntry = st.edrMap.get(train);
    const serverLocalMs = getServerLocalClockMs(st);

    const mergedPoints = Array.isArray(raw.timetable)
      ? raw.timetable.map((p, idx) => {
          const ep = edrEntry?.stops?.find((s) => s.idx === idx || s.pointId === p.pointId);
          const arrMs = parseSimRailDateToUtcMs(p.arrivalTime);
          const depMs = parseSimRailDateToUtcMs(p.departureTime);
          return {
            idx,
            name: p.nameForPerson || p.nameOfPoint || '',
            supervisedBy: String(p.supervisedBy || '').trim() || null,
            radioChannels: String(p.radioChanels || '').trim() || null,
            arr: formatHHMM(arrMs),
            dep: formatHHMM(depMs),
            arrMs,
            depMs,
            actualArr: ep?.actualArrMs ? formatHHMM(ep.actualArrMs) : null,
            actualDep: ep?.actualDepMs ? formatHHMM(ep.actualDepMs) : null,
            stopType: p.stopType || 'NoStopOver',
            stopTypeNumber: ep?.stopType ?? (p.stopType === 'CommercialStop' ? 1 : p.stopType === 'TechnicalStop' ? 2 : 0),
            platform: p.platform || ep?.platform || null,
            track: p.track ?? ep?.track ?? null,
            line: p.line ?? ep?.line ?? null,
            mileage: p.mileage ?? ep?.mileage ?? null,
            maxSpeed: Number(p.maxSpeed || ep?.maxSpeed || 0) || null,
            stationCategory: p.stationCategory || null,
          };
        })
      : [];

    const routePath = [];
    for (const p of mergedPoints) {
      const coords = st.stationCoordsByNorm.get(normalizeName(p.name));
      if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lon)) {
        routePath.push([coords.lat, coords.lon]);
      }
    }

    const data = {
      trainNoLocal: raw.trainNoLocal || train,
      trainName: raw.trainName || edrEntry?.trainName || '',
      startStation: raw.startStation || '',
      startsAt: raw.startsAt || '',
      endStation: raw.endStation || '',
      endsAt: raw.endsAt || '',
      locoType: raw.locoType || '',
      trainLength: raw.trainLength ?? null,
      trainWeight: raw.trainWeight ?? null,
      continuesAs: raw.continuesAs || '',
      carrierName: edrEntry?.carrierName || null,
      usageNotes: edrEntry?.usageNotes || null,
      serverClock: formatHHMMSS(serverLocalMs),
      routePath,
      points: mergedPoints,
    };
    st.timetableCache.set(train, { fetchedAt: Date.now(), data });
    return sendJSON(res, 200, data);
  } catch (err) {
    return sendJSON(res, 502, { error: err.message });
  }
}

function handleStatic(reqPath, res) {
  let safePath = reqPath === '/' ? '/index.html' : reqPath;
  safePath = path.normalize(safePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Nie znaleziono pliku');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  if (pathname === '/api/servers') {
    return refreshServersIfNeeded()
      .then((list) => sendJSON(res, 200, { defaultServer: DEFAULT_SERVER, servers: list }))
      .catch((err) => sendJSON(res, 500, { error: err.message }));
  }

  if (pathname === '/api/live') {
    const serverCode = (urlObj.searchParams.get('server') || DEFAULT_SERVER).toLowerCase();
    const st = ensurePolling(serverCode);
    return sendJSON(res, 200, buildPayload(st));
  }

  if (pathname === '/api/stream') {
    const serverCode = (urlObj.searchParams.get('server') || DEFAULT_SERVER).toLowerCase();
    const st = ensurePolling(serverCode);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': ok\n\n');
    st.sseClients.add(res);
    if (st.trainsProcessed.length > 0 || st.stations.length > 0) {
      res.write(`data: ${JSON.stringify(buildPayload(st))}\n\n`);
    }
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        st.sseClients.delete(res);
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      st.sseClients.delete(res);
    });
    return;
  }

  if (pathname === '/api/timetable') {
    return handleApiTimetable(urlObj, res);
  }

  if (pathname === '/api/signal-graph') {
    const sigId = urlObj.searchParams.get('id');
    if (sigId) {
      const node = signalGraph.nodes[sigId];
      return sendJSON(res, 200, node || { error: 'Nieznany semafor' });
    }
    return sendJSON(res, 200, {
      count: Object.keys(signalGraph.nodes).length,
      nodes: signalGraph.nodes,
    });
  }

  return handleStatic(pathname, res);
});

loadSignalGraph();
loadSteamCache();
ensurePolling(DEFAULT_SERVER);
setInterval(saveSignalGraph, GRAPH_SAVE_INTERVAL_MS);
setInterval(saveSteamCache, 60000);

process.on('SIGINT', () => {
  saveSignalGraph();
  saveSteamCache();
  process.exit(0);
});
process.on('SIGTERM', () => {
  saveSignalGraph();
  saveSteamCache();
  process.exit(0);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('=====================================================');
  console.log(`  SimRail PL3 Live Map uruchomiona!`);
  console.log(`  Port: ${PORT}`);
  console.log(`  Domyślny serwer: ${DEFAULT_SERVER.toUpperCase()} | Odświeżanie: ${POLL_INTERVAL_MS / 1000} s`);
  console.log('=====================================================');
});
