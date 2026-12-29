/* === SimRail PL3 Live Map — Spokojny, czysty interfejs dyżurnego === */
(function () {
  'use strict';

  const state = {
    server: localStorage.getItem('sr_server') || 'pl3',
    data: null,
    trainsByNo: new Map(),
    stationsById: new Map(),
    selectedTrainNo: null,
    selectedStationId: null,
    followTrain: false,
    listOpen: false,
    listTab: 'trains',
    suggOpen: false,
    suggTab: 'overtake',
    onlyMyPost: false,
    filter: 'all',
    sort: 'delay',
    search: '',
    myStationId: localStorage.getItem('sr_my_station') || '',
    soundEnabled: false,
    alertedInZone: new Set(),
    showTrains: true,
    showStations: true,
    showLabels: true,
    railStyle: 'thin',
    eventSource: null,
    fallbackTimer: null,
    lastDataAt: 0,
    cardKey: null,
    svgCache: {},
    routeLine: null,
    approachCircle: null,
    timetableMetaCache: new Map(), // trainNo -> { locoType, trainLength, trainWeight, routePath, points }
    pendingAutoFit: false,
  };

  function fitCurrentServerStations() {
    const pts = (state.data?.stations || [])
      .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon))
      .map((s) => [s.lat, s.lon]);
    if (pts.length >= 2) {
      map.fitBounds(pts, { padding: [70, 70], maxZoom: 10 });
    } else if (pts.length === 1) {
      map.setView(pts[0], 10);
    } else {
      map.setView([51.05, 19.75], 8);
    }
  }

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDist(m) {
    if (m === null || m === undefined || !Number.isFinite(m)) return '—';
    if (m >= 1000) return `${(m / 1000).toFixed(m >= 10000 ? 1 : 2)}\u00a0km`;
    return `${Math.round(m)}\u00a0m`;
  }

  function formatSec(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '—';
    if (sec >= 60) return `${Math.floor(sec / 60)}m\u00a0${String(sec % 60).padStart(2, '0')}s`;
    return `${sec}\u00a0s`;
  }

  function formatDelay(d) {
    if (d === null || d === undefined || !Number.isFinite(d)) return { text: 'b/d', cls: 'is-none' };
    if (d >= 10) return { text: `+${d}'`, cls: 'is-bad' };
    if (d >= 3) return { text: `+${d}'`, cls: 'is-warn' };
    if (d <= -2) return { text: `${d}'`, cls: 'is-ok' };
    return { text: d > 0 ? `+${d}'` : 'Planowo', cls: 'is-ok' };
  }

  function sourceLabel(src, ageSec, ambiguous, occupiedBy) {
    switch (src) {
      case 'live': return { text: 'LIVE', cls: 'src-live', desc: 'Bezpośrednio z API SimRail (aktualny odczyt).' };
      case 'live-other': return { text: ambiguous ? 'LIVE?' : 'LIVE*', cls: ambiguous ? 'src-recent' : 'src-live-other', desc: ambiguous ? `Na rozjeździe tory się rozchodzą — inny skład widzi ten semafor na żywo (${ageSec ?? 0} s temu).` : `Odczyt na żywo od innego składu (${ageSec ?? 0} s temu).` };
      case 'sbl-occ': return { text: 'ZAJ.', cls: 'src-sbl-occ', desc: `Odstęp za semaforem zajęty${occupiedBy ? ` przez pociąg ${occupiedBy}` : ''} — zgodnie z SBL wskazuje S1 (Stój)!` };
      case 'sbl-auto': return { text: 'SBL', cls: 'src-sbl-auto', desc: 'Odstęp SBL wolny — automatyczny sygnał zezwalający (S2 zielone lub S5 pomarańczowe przed zajętym odstępem).' };
      case 'predicted': return { text: 'PROG', cls: 'src-predicted', desc: 'Kolejny semafor wyznaczony z numeracji SBL tej linii i kierunku jazdy.' };
      case 'learned': return { text: ambiguous ? 'ROZJ.' : 'GRAF', cls: ambiguous ? 'src-recent' : 'src-learned', desc: ambiguous ? 'Rozjazd bez pewnego dopasowania trasy — najczęstszy wariant z grafu.' : 'Semafor stacyjny sterowany przez dyżurnego — brak pociągu zgłaszającego aktualne światło.' };
      case 'border': return { text: 'KON.', cls: 'src-unknown', desc: 'Ostatni semafor przed granicą mapy SimRail lub zjazdem bez dalszego sygnału.' };
      default: return { text: 'BRAK', cls: 'src-unknown', desc: 'Brak dalszych danych z API lub niepoznany odcinek.' };
    }
  }

  const TRAIN_BOT_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="3" width="14" height="14" rx="3"/><path d="M5 11h14M8 21l2-4M16 21l-2-4"/></svg>`;
  const STATION_BOT_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V7l7-4 7 4v14M9 21v-5h6v5"/></svg>`;
  const PLAYER_USER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#7dd3fc" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.8-3.8 14.2-3.8 16 0"/></svg>`;

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toR = (d) => (d * Math.PI) / 180;
    const dLat = toR(lat2 - lat1);
    const dLon = toR(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toR(lat1)) * Math.cos(toR(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function chime() {
    if (!state.soundEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const now = ctx.currentTime;
      [659.25, 880].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.16);
        gain.gain.setValueAtTime(0.001, now + i * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.12, now + i * 0.16 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.16 + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.16);
        osc.stop(now + i * 0.16 + 0.4);
      });
    } catch {}
  }

  // === Mapa Leaflet ===
  const map = L.map('map', {
    center: [51.05, 19.75],
    zoom: 8,
    zoomControl: false,
    preferCanvas: true,
  });

  const baseLayers = {
    osmDark: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap &copy; OpenRailwayMap',
      maxZoom: 19,
      className: 'osm-calm-dark',
    }),
    esriDark: L.layerGroup([
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
        attribution: '&copy; Esri &copy; OpenRailwayMap',
        maxZoom: 16,
      }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 16,
        opacity: 0.72,
      }),
    ]),
    osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap &copy; OpenRailwayMap',
      maxZoom: 19,
    }),
  };
  let activeBase = baseLayers.osmDark.addTo(map);

  // Cienkie białe/szare linie kolejowe (domyślnie — bez gęstego kolorowego chaosu!)
  const railThinLayer = L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', {
    subdomains: 'abc',
    maxZoom: 19,
    className: 'orm-thin-mono',
  }).addTo(map);

  const railColorLayer = L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', {
    subdomains: 'abc',
    maxZoom: 19,
    opacity: 0.85,
  });

  const speedLayer = L.tileLayer('https://{s}.tiles.openrailwaymap.org/maxspeed/{z}/{x}/{y}.png', {
    subdomains: 'abc',
    maxZoom: 19,
    opacity: 0.85,
  });

  const signalOsmLayer = L.tileLayer('https://{s}.tiles.openrailwaymap.org/signals/{z}/{x}/{y}.png', {
    subdomains: 'abc',
    maxZoom: 19,
    opacity: 0.9,
  });

  const routeLayerGroup = L.layerGroup().addTo(map);
  const stationLayerGroup = L.layerGroup().addTo(map);
  const trainLayerGroup = L.layerGroup().addTo(map);

  const trainMarkers = new Map();
  const stationMarkers = new Map();

  function buildTrainIcon(t) {
    const isSel = t.trainNo === state.selectedTrainNo;
    const isRed = t.signalSpeed === 0;
    const sigRing = isRed
      ? 'sig-ring-red'
      : t.signalSpeed === 40 || t.signalSpeed === 60
        ? 'sig-ring-amber'
        : t.signalSpeed === 100
          ? 'sig-ring-100'
          : '';
    const zoom = map.getZoom();

    if (!state.showLabels || (zoom < 7 && !isSel)) {
      return L.divIcon({
        className: '',
        html: `<div class="tr-wrap-dot ${isRed ? 'is-at-red' : ''} ${isSel ? 'is-selected' : ''}" style="background:${t.categoryColor};"></div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });
    }

    let avatarInner = TRAIN_BOT_SVG;
    let circleCls = 'is-bot';
    if (t.isPlayer) {
      if (t.driverAvatar) {
        circleCls = 'is-steam';
        avatarInner = `<img src="${esc(t.driverAvatar)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'" /><span style="display:none;place-items:center;">${PLAYER_USER_SVG}</span>`;
      } else if (t.xboxId && !t.steamId) {
        circleCls = 'is-xbox';
        avatarInner = `<span class="avatar-fallback-txt" style="color:#86efac;">XB</span>`;
      } else {
        circleCls = 'is-steam';
        avatarInner = PLAYER_USER_SVG;
      }
    }

    const html = `
      <div class="tr-wrap ${t.isPlayer ? 'is-player' : ''} ${sigRing} ${isSel ? 'is-selected' : ''}">
        <div class="tr-tag" style="background:${t.categoryColor};">${esc(t.trainNo)}</div>
        <div class="tr-avatar-circle ${circleCls}">${avatarInner}</div>
      </div>
    `;
    return L.divIcon({ className: '', html, iconSize: [0, 0], iconAnchor: [0, 0] });
  }

  function updateMapTrains(trains) {
    if (!state.showTrains) {
      trainLayerGroup.clearLayers();
      trainMarkers.clear();
      return;
    }

    const now = performance.now();
    const seen = new Set();
    const q = state.search.trim().toLowerCase();
    const zoom = map.getZoom();

    for (const t of trains) {
      seen.add(t.trainNo);
      const visible = matchesFilter(t, q);
      let entry = trainMarkers.get(t.trainNo);

      if (!visible) {
        if (entry) {
          trainLayerGroup.removeLayer(entry.marker);
          trainMarkers.delete(t.trainNo);
        }
        continue;
      }

      const sigCls = t.signalSpeed === 0 ? 'r' : t.signalSpeed === 40 || t.signalSpeed === 60 ? 'a' : t.signalSpeed === 100 ? 'g' : 'n';
      const key = `${t.trainNo === state.selectedTrainNo}|${sigCls}|${t.isPlayer}|${t.driverAvatar || ''}|${state.showLabels}|${zoom < 7}`;
      const d = formatDelay(t.delayMin);
      const who = t.isPlayer ? (t.driverName ? ` • ${t.driverName}` : ' • Gracz') : '';
      const tipText = `${t.category} ${t.trainNo}${who} • ${Math.round(t.velocity)} km/h • ${d.text}${t.signalDisplay ? ` • ${t.signalDisplay}` : ''}`;

      if (!entry) {
        const marker = L.marker([t.lat, t.lon], {
          icon: buildTrainIcon(t),
          zIndexOffset: t.trainNo === state.selectedTrainNo ? 900 : t.isPlayer ? 350 : 120,
        });
        marker.bindTooltip(tipText, { direction: 'top', offset: [0, -14], className: 'clean-tip' });
        marker.on('click', () => selectTrain(t.trainNo));
        marker.addTo(trainLayerGroup);
        trainMarkers.set(t.trainNo, {
          marker,
          fromLat: t.lat,
          fromLon: t.lon,
          toLat: t.lat,
          toLon: t.lon,
          startAt: now,
          durMs: 2400,
          key,
          tipText,
        });
      } else {
        const cur = entry.marker.getLatLng();
        entry.fromLat = cur.lat;
        entry.fromLon = cur.lng;
        entry.toLat = t.lat;
        entry.toLon = t.lon;
        entry.startAt = now;
        entry.durMs = 2400;
        if (entry.key !== key) {
          entry.marker.setIcon(buildTrainIcon(t));
          entry.marker.setZIndexOffset(t.trainNo === state.selectedTrainNo ? 900 : t.isPlayer ? 350 : 120);
          entry.key = key;
        }
        if (entry.tipText !== tipText) {
          entry.marker.setTooltipContent(tipText);
          entry.tipText = tipText;
        }
      }
    }

    for (const [no, entry] of trainMarkers) {
      if (!seen.has(no)) {
        trainLayerGroup.removeLayer(entry.marker);
        trainMarkers.delete(no);
      }
    }

    if (state.followTrain && state.selectedTrainNo) {
      const t = state.trainsByNo.get(state.selectedTrainNo);
      if (t) map.panTo([t.lat, t.lon], { animate: true, duration: 0.6 });
    }
  }

  function animateLoop(now) {
    for (const e of trainMarkers.values()) {
      const p = Math.min(1, (now - e.startAt) / e.durMs);
      if (p < 1) {
        e.marker.setLatLng([e.fromLat + (e.toLat - e.fromLat) * p, e.fromLon + (e.toLon - e.fromLon) * p]);
      }
    }
    requestAnimationFrame(animateLoop);
  }
  requestAnimationFrame(animateLoop);

  function updateMapStations(stations) {
    if (!state.showStations) {
      stationLayerGroup.clearLayers();
      stationMarkers.clear();
      return;
    }

    const zoom = map.getZoom();
    const seen = new Set();

    for (const s of stations) {
      if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
      seen.add(s.id);
      const isMy = s.id === state.myStationId;
      const showPill = zoom >= 10 || isMy || (zoom >= 8 && s.dispatched);
      const showSquareAvatar = s.dispatched && (zoom >= 8 || isMy);
      const key = `${s.dispatched}|${isMy}|${showPill}|${showSquareAvatar}|${s.dispatcherAvatar || ''}`;

      let html = '';
      if (showSquareAvatar) {
        const avInner = s.dispatcherAvatar
          ? `<img src="${esc(s.dispatcherAvatar)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'" /><span style="display:none;place-items:center;">${PLAYER_USER_SVG}</span>`
          : s.dispatcherXboxId && !s.dispatcherSteamId
            ? `<span class="avatar-fallback-txt" style="color:#86efac;">XB</span>`
            : PLAYER_USER_SVG;
        html = `
          <div class="st-badge is-dispatched ${isMy ? 'is-my-post' : ''}" title="${esc(s.name)}${s.dispatcherName ? ` — Dyżurny: ${esc(s.dispatcherName)}` : ''}">
            <div class="st-avatar-sq">${avInner}</div>
            <div class="st-pill is-dispatched ${isMy ? 'is-my-post' : ''}">${esc(s.name)}</div>
          </div>
        `;
      } else if (showPill) {
        html = `<div class="st-pill is-inline ${s.dispatched ? 'is-dispatched' : ''} ${isMy ? 'is-my-post' : ''}" title="${esc(s.name)}"><span class="st-sq"></span>${esc(s.name)}</div>`;
      } else {
        html = `<div class="st-dot-only ${s.dispatched ? 'is-dispatched' : ''} ${isMy ? 'is-my-post' : ''}" title="${esc(s.name)}"></div>`;
      }

      let entry = stationMarkers.get(s.id);
      if (!entry) {
        const marker = L.marker([s.lat, s.lon], {
          icon: L.divIcon({ className: '', html, iconSize: [0, 0], iconAnchor: [0, 0] }),
          zIndexOffset: isMy ? 700 : s.dispatched ? 80 : 20,
        });
        marker.on('click', () => selectStation(s.id));
        marker.addTo(stationLayerGroup);
        stationMarkers.set(s.id, { marker, key });
      } else if (entry.key !== key) {
        entry.marker.setIcon(L.divIcon({ className: '', html, iconSize: [0, 0], iconAnchor: [0, 0] }));
        entry.key = key;
      }
    }

    for (const [id, entry] of stationMarkers) {
      if (!seen.has(id)) {
        stationLayerGroup.removeLayer(entry.marker);
        stationMarkers.delete(id);
      }
    }
    updateApproachCircle();
  }

  function updateApproachCircle() {
    if (state.approachCircle) {
      map.removeLayer(state.approachCircle);
      state.approachCircle = null;
    }
    const post = state.stationsById.get(state.myStationId);
    if (post && Number.isFinite(post.lat) && Number.isFinite(post.lon)) {
      state.approachCircle = L.circle([post.lat, post.lon], {
        radius: 5000,
        color: '#38bdf8',
        weight: 1.5,
        dashArray: '5 6',
        fillColor: '#0ea5e9',
        fillOpacity: 0.06,
        interactive: false,
      }).addTo(map);
    }
  }

  function drawRoutePath(pathCoords) {
    routeLayerGroup.clearLayers();
    state.routeLine = null;
    if (!Array.isArray(pathCoords) || pathCoords.length < 2) return;
    state.routeLine = L.polyline(pathCoords, {
      color: '#a855f7',
      weight: 3.2,
      opacity: 0.78,
      interactive: false,
    }).addTo(routeLayerGroup);
  }

  map.on('zoomend', () => {
    if (state.data?.stations) updateMapStations(state.data.stations);
    if (state.data?.trains) updateMapTrains(state.data.trains);
  });

  // === Filtrowanie ===
  function matchesFilter(t, q) {
    if (state.filter === 'player' && !t.isPlayer) return false;
    if (state.filter === 'red' && t.signalSpeed !== 0) return false;
    if (state.filter === 'restricted' && !(typeof t.signalSpeed === 'number' && t.signalSpeed > 0 && t.signalSpeed <= 100)) return false;
    if (state.filter === 'delayed' && !(typeof t.delayMin === 'number' && t.delayMin >= 5)) return false;
    if (state.filter === 'cargo' && t.categoryGroup !== 'cargo') return false;
    if (q) {
      const hay = `${t.trainNo} ${t.trainName} ${t.startStation} ${t.endStation} ${t.signalDisplay || ''} ${t.nextStop?.name || ''} ${t.vehicleShort}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  // === Wybór pociągu / stacji ===
  async function ensureTimetableMeta(trainNo) {
    if (state.timetableMetaCache.has(trainNo)) {
      return state.timetableMetaCache.get(trainNo);
    }
    try {
      const res = await fetch(`/api/timetable?server=${encodeURIComponent(state.server)}&train=${encodeURIComponent(trainNo)}`);
      if (!res.ok) return null;
      const data = await res.json();
      state.timetableMetaCache.set(trainNo, data);
      return data;
    } catch {
      return null;
    }
  }

  function selectTrain(trainNo, panTo = true) {
    state.selectedTrainNo = trainNo;
    state.selectedStationId = null;
    state.suggOpen = false;
    $('suggDrawer').classList.add('is-closed');
    $('btnToggleSuggestions').classList.remove('is-active');
    state.cardKey = null;
    state.svgCache = {};

    const t = state.trainsByNo.get(trainNo);
    if (t && panTo) map.panTo([t.lat, t.lon], { animate: true, duration: 0.45 });

    updateDetailCard();
    if (state.data?.trains) updateMapTrains(state.data.trains);
    if (state.listOpen) renderListDrawer();

    // Pobierz trasę fioletowej linii + długość / masę / lokomotywę
    const cached = state.timetableMetaCache.get(trainNo);
    if (cached?.routePath) drawRoutePath(cached.routePath);
    else drawRoutePath([]);

    ensureTimetableMeta(trainNo).then((meta) => {
      if (!meta || state.selectedTrainNo !== trainNo) return;
      if (meta.routePath) drawRoutePath(meta.routePath);
      updateDetailCardMeta(meta);
    });
  }

  function selectStation(stationId) {
    state.selectedStationId = stationId;
    state.selectedTrainNo = null;
    state.followTrain = false;
    state.suggOpen = false;
    $('suggDrawer').classList.add('is-closed');
    $('btnToggleSuggestions').classList.remove('is-active');
    state.cardKey = null;
    drawRoutePath([]);

    const s = state.stationsById.get(stationId);
    if (s) map.panTo([s.lat, s.lon], { animate: true, duration: 0.45 });
    updateDetailCard();
    if (state.data?.trains) updateMapTrains(state.data.trains);
  }

  function closeDetailCard() {
    state.selectedTrainNo = null;
    state.selectedStationId = null;
    state.followTrain = false;
    state.cardKey = null;
    drawRoutePath([]);
    $('detailCard').classList.add('is-hidden');
    if (state.data?.trains) updateMapTrains(state.data.trains);
  }

  function updateDetailCardMeta(meta) {
    const lm = $('dcLenMass');
    const lc = $('dcLoco');
    if (lm && (meta.trainLength || meta.trainWeight)) {
      lm.textContent = `${meta.trainLength ?? '—'} m  •  ${meta.trainWeight ?? '—'} t`;
    }
    if (lc && meta.locoType) {
      lc.textContent = meta.locoType;
    }
  }

  function updateDetailCard() {
    const card = $('detailCard');
    if (state.selectedTrainNo) {
      const t = state.trainsByNo.get(state.selectedTrainNo);
      if (!t) {
        card.classList.remove('is-hidden');
        card.innerHTML = `<div class="card-banner"><div class="card-train-no">Brak składu ${esc(state.selectedTrainNo)}</div><button class="card-close" id="dcClose">✕</button></div><div class="empty-state">Pociąg zakończył bieg.</div>`;
        $('dcClose')?.addEventListener('click', closeDetailCard);
        return;
      }
      renderTrainCard(card, t);
    } else if (state.selectedStationId) {
      const s = state.stationsById.get(state.selectedStationId);
      if (s) renderStationCard(card, s);
    } else {
      card.classList.add('is-hidden');
    }
  }

  function renderTrainCard(card, t) {
    card.classList.remove('is-hidden');
    const key = `t:${t.trainNo}`;
    const meta = state.timetableMetaCache.get(t.trainNo);

    if (state.cardKey !== key) {
      state.cardKey = key;
      state.svgCache = {};
      card.innerHTML = `
        <div class="card-banner">
          <div class="card-title-row">
            <span class="cat-pill" style="background:${esc(t.categoryColor)}">${esc(t.category)}</span>
            <span class="card-train-no">${esc(t.trainNo)}</span>
            <span class="role-tag ${t.isPlayer ? 'is-player' : 'is-bot'}">${t.isPlayer ? 'GRACZ' : 'AI'}</span>
            <span class="delay-pill" id="dcDelay">—</span>
          </div>
          <div class="card-subtitle">${esc(t.startStation)} → ${esc(t.endStation)}</div>
          <button class="card-close" id="dcClose" title="Zamknij">✕</button>
        </div>

        <div class="card-scroll">
          <div class="info-lines">
            <div class="info-line"><span>Lokomotywa / Tabor</span><b id="dcLoco">${esc(meta?.locoType || t.vehicleShort)}</b></div>
            <div class="info-line"><span>Prędkość / Vmax</span><b id="dcVel">—</b></div>
            <div class="info-line"><span>Długość / Masa</span><b id="dcLenMass">${meta?.trainLength ? `${meta.trainLength} m • ${meta.trainWeight ?? '—'} t` : 'Ładowanie…'}</b></div>
            <div class="info-line"><span>Nast. stacja / ETA</span><b id="dcEta">—</b></div>
            <div class="info-line"><span>Do semafora</span><b id="dcSigDist">—</b></div>
            <div class="info-line"><span>Następny sygnał</span><b id="dcSigAspect">—</b></div>
            <div class="info-line"><span>Maszynista</span><b id="dcDriver">—</b></div>
          </div>

          <!-- Sugestie wyprzedzania dla dyżurnego -->
          <div id="dcSuggestionsBox"></div>

          <!-- Następne 3 semafory z realistycznymi grafikami -->
          <div>
            <div class="sem-section-title">
              <span>Następne 3 semafory</span>
              <span>Kliknij → duże zdjęcie</span>
            </div>
            <div class="signals-grid">
              ${[1, 2, 3]
                .map(
                  (slot) => `
                <div class="signal-card ${slot === 1 ? 'is-primary' : ''}" id="sc-${slot}">
                  <div class="signal-card-head">
                    <span>#${slot}</span>
                    <span class="source-tag src-unknown" id="scSrc-${slot}">—</span>
                  </div>
                  <div class="signal-svg-frame" id="scSvg-${slot}"></div>
                  <div class="signal-name" id="scName-${slot}">—</div>
                  <span class="signal-code-badge sig-unknown" id="scCode-${slot}">—</span>
                  <div class="signal-dist" id="scDist-${slot}">—</div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>

          <div class="card-actions">
            <button class="btn is-primary" id="dcBtnTimetable">Rozkład jazdy</button>
            <button class="btn ${state.followTrain ? 'is-primary' : ''}" id="dcBtnFollow">${state.followTrain ? '◉ Śledzę' : '◎ Śledź'}</button>
            <button class="btn is-span2" id="dcBtnFitRoute">Pokaż całą trasę na mapie</button>
          </div>
        </div>
      `;

      $('dcClose').addEventListener('click', closeDetailCard);
      $('dcBtnTimetable').addEventListener('click', () => openTimetableModal(t.trainNo));
      $('dcBtnFollow').addEventListener('click', () => {
        state.followTrain = !state.followTrain;
        $('dcBtnFollow').textContent = state.followTrain ? '◉ Śledzę' : '◎ Śledź';
        $('dcBtnFollow').classList.toggle('is-primary', state.followTrain);
      });
      $('dcBtnFitRoute').addEventListener('click', () => {
        if (state.routeLine) map.fitBounds(state.routeLine.getBounds(), { padding: [50, 50] });
        else toast('Trasa jeszcze się ładuje…');
      });
      for (let slot = 1; slot <= 3; slot++) {
        $(`sc-${slot}`).addEventListener('click', () => openSignalZoomModal(slot - 1));
      }
    }

    // Aktualizacje na żywo co 2,5 s bez przerywania migania SVG
    const d = formatDelay(t.delayMin);
    const delayEl = $('dcDelay');
    delayEl.className = `delay-pill ${d.cls}`;
    delayEl.textContent = d.text;

    $('dcVel').textContent = `${Math.round(t.velocity)} km/h${t.lineMaxSpeed ? ` / ${t.lineMaxSpeed}` : ''}`;
    $('dcEta').textContent = t.nextStop ? `${t.nextStop.name.slice(0, 18)} · ${t.etaText || '—'}` : t.nearestStation?.name || '—';
    $('dcSigDist').textContent = t.signalDisplay
      ? `${t.signalDisplay}: ${formatDist(t.signalDistance)}${t.waitRedSec >= 5 ? ` (S1 ${formatSec(t.waitRedSec)})` : t.timeToSigSec ? ` (~${formatSec(t.timeToSigSec)})` : ''}`
      : 'Brak danych';

    const asp0 = PKPSignals.resolveAspect(t.nextSignals?.[0]?.speedLimit ?? null, t.nextSignals?.[0]?.nextSpeedHint ?? null, t.nextSignals?.[0]?.isSbl, t.nextSignals?.[0]?.nextAspectHint ?? null);
    $('dcSigAspect').textContent = `${asp0.code} (${asp0.speedText})`;

    // Maszynista ze zdjęciem i nickiem Steam
    const drvEl = $('dcDriver');
    if (drvEl) {
      if (t.isPlayer) {
        const av = t.driverAvatar
          ? `<img src="${esc(t.driverAvatar)}" alt="" referrerpolicy="no-referrer" />`
          : `<span class="inline-av-fallback">${PLAYER_USER_SVG}</span>`;
        const lbl = esc(t.driverName || (t.steamId ? 'Steam' : 'Xbox'));
        drvEl.innerHTML = t.steamId
          ? `<a href="https://steamcommunity.com/profiles/${esc(t.steamId)}" target="_blank" rel="noopener" class="driver-inline is-round" style="color:#7dd3fc;text-decoration:none;">${av}<span>${lbl}</span></a>`
          : `<span class="driver-inline is-round">${av}<span>${lbl}</span></span>`;
      } else {
        drvEl.textContent = 'Bot AI';
      }
    }

    // Sugestie wyprzedzania w karcie pociągu
    const sBox = $('dcSuggestionsBox');
    if (t.suggestions && t.suggestions.length > 0) {
      sBox.innerHTML = t.suggestions
        .slice(0, 2)
        .map((s) => {
          const isHold = s.type === 'hold-overtake';
          const btns = isHold
            ? (s.passers || []).map((p) => `<button class="btn is-sm" data-jump="${esc(p.trainNo)}">Pokaż ${esc(p.trainNo)}</button>`).join('') +
              (s.stationId ? `<button class="btn is-sm" data-jump-st="${esc(s.stationId)}">${esc(s.stationName)}</button>` : '')
            : `<button class="btn is-sm" data-jump="${esc(s.slowNo)}">Pokaż ${esc(s.slowNo)}</button>`;
          return `
            <div class="sugg-callout ${isHold ? '' : 'is-info'}">
              <strong>${isHold ? '💡 Sugestia dla dyżurnego (wyprzedzanie)' : 'ℹ Ruch przed pociągiem'}</strong>
              ${esc(s.message)}
              ${s.reason ? `<div style="font-size:10.5px;color:#fcd34d;margin-top:4px;opacity:0.92;">${esc(s.reason)}</div>` : ''}
              <div class="sugg-links">${btns}</div>
            </div>
          `;
        })
        .join('');
      sBox.querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => selectTrain(b.dataset.jump)));
      sBox.querySelectorAll('[data-jump-st]').forEach((b) => b.addEventListener('click', () => selectStation(b.dataset.jumpSt)));
    } else {
      sBox.innerHTML = '';
    }

    // 3 semafory
    const sigs = t.nextSignals || [];
    for (let i = 0; i < 3; i++) {
      const slot = i + 1;
      const sig = sigs[i] || { display: 'Brak danych', source: 'none', speedLimit: null, distanceMeters: null, cumulativeMeters: null, isSbl: false, nextSpeedHint: null, ageSec: null };
      const asp = PKPSignals.resolveAspect(sig.speedLimit, sig.nextSpeedHint, sig.isSbl, sig.nextAspectHint);
      const src = sourceLabel(sig.source, sig.ageSec, sig.ambiguous, sig.occupiedBy);
      $(`sc-${slot}`).classList.toggle('is-stop', asp.isStop);
      const srcEl = $(`scSrc-${slot}`);
      srcEl.className = `source-tag ${src.cls}`;
      srcEl.textContent = src.text;
      srcEl.title = sig.alternatives?.length ? `${src.desc} Inne gałęzie: ${sig.alternatives.join(', ')}` : src.desc;

      const svgKey = `${sig.id}|${sig.display}|${asp.code}|${asp.speedPlate}|${sig.isSbl}`;
      if (state.svgCache[slot] !== svgKey) {
        $(`scSvg-${slot}`).innerHTML = PKPSignals.renderSemaphoreSVG(asp, { label: sig.shortName || sig.display, isSbl: sig.isSbl });
        state.svgCache[slot] = svgKey;
      }

      $(`scName-${slot}`).textContent = sig.display || 'Brak danych';
      const codeEl = $(`scCode-${slot}`);
      codeEl.className = `signal-code-badge ${asp.badgeClass}${asp.isBlinking ? ' is-blinking' : ''}`;
      codeEl.textContent = `${asp.code} • ${asp.speedText}`;
      const lastSpdText =
        sig.lastKnownSpeed === 0
          ? 'ost.: S1'
          : sig.lastKnownSpeed === 'Vmax'
            ? 'ost.: Vmax'
            : Number.isFinite(sig.lastKnownSpeed)
              ? `ost.: ${sig.lastKnownSpeed} km/h`
              : 'uczenie…';
      $(`scDist-${slot}`).textContent =
        slot === 1
          ? formatDist(sig.distanceMeters)
          : sig.source === 'border'
            ? 'granica mapy'
            : sig.source === 'sbl-occ' && sig.occupiedBy
              ? `~${formatDist(sig.cumulativeMeters)} (poc. ${sig.occupiedBy})`
              : sig.cumulativeMeters !== null
                ? sig.source === 'learned' && sig.lastKnownSpeed !== null && sig.lastKnownSpeed !== undefined
                  ? `~${formatDist(sig.cumulativeMeters)} (${lastSpdText})`
                  : `~${formatDist(sig.cumulativeMeters)}`
                : sig.id
                  ? lastSpdText
                  : 'brak w API';
    }
  }

  function renderStationCard(card, s) {
    card.classList.remove('is-hidden');
    const approaching = (state.data?.trains || [])
      .map((t) => ({ t, dist: haversineMeters(t.lat, t.lon, s.lat, s.lon) }))
      .filter((x) => x.dist <= 18000 || x.t.nextStop?.name === s.name)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 10);

    const dispHtml = s.dispatched
      ? (() => {
          const av = s.dispatcherAvatar
            ? `<img src="${esc(s.dispatcherAvatar)}" alt="" referrerpolicy="no-referrer" />`
            : `<span class="inline-av-fallback">${PLAYER_USER_SVG}</span>`;
          const nm = esc(s.dispatcherName || (s.dispatcherSteamId ? 'Gracz Steam' : 'Gracz Xbox'));
          return s.dispatcherSteamId
            ? `<a href="https://steamcommunity.com/profiles/${esc(s.dispatcherSteamId)}" target="_blank" rel="noopener" class="driver-inline is-square" style="color:#86efac;text-decoration:none;vertical-align:middle;">${av}<span>${nm}</span></a>`
            : `<span class="driver-inline is-square" style="color:#86efac;vertical-align:middle;">${av}<span>${nm}</span></span>`;
        })()
      : 'Bot AI (wolna nastawnia)';
    card.innerHTML = `
      ${s.imageUrl ? `<img class="card-banner-img" src="${esc(s.imageUrl)}" alt="${esc(s.name)}" loading="lazy" />` : ''}
      <div class="card-banner">
        <div class="card-title-row">
          <span class="cat-pill" style="background:${s.dispatched ? '#16a34a' : '#4b5563'}">${esc(s.prefix)}</span>
          <span class="card-train-no" style="font-size:16px;">${esc(s.name)}</span>
        </div>
        <div class="card-subtitle" style="margin-top:5px;">${dispHtml}</div>
        <div class="card-subtitle">${s.canHoldSiding === false ? '<span style="color:#fca5a5;">Bez toru do wyprzedzania (podg)</span>' : 'Ma tor do wyprzedzania'} • Trudność: ${'★'.repeat(Math.max(1, s.difficulty + 1))}</div>
        <button class="card-close" id="dcClose">✕</button>
      </div>
      <div class="card-scroll">
        <button class="btn is-primary" id="dcMonitorBtn">${state.myStationId === s.id ? '✓ To moja nastawnia' : 'Ustaw jako moją nastawnię (5 km)'}</button>
        <div class="sem-section-title" style="margin-top:4px;"><span>Nadjeżdżające (&lt; 18 km)</span><span>${approaching.length}</span></div>
        ${
          approaching.length > 0
            ? approaching
                .map(({ t, dist }) => {
                  const d = formatDelay(t.delayMin);
                  return `<div class="list-item" data-jump="${esc(t.trainNo)}">
                    <div class="list-top">
                      <span class="cat-pill" style="background:${esc(t.categoryColor)}">${esc(t.category)}</span>
                      <b style="font-family:var(--mono);">${esc(t.trainNo)}</b>
                      <span style="margin-left:auto;font-family:var(--mono);font-size:11px;">${formatDist(dist)}</span>
                      <span class="delay-pill ${d.cls}">${esc(d.text)}</span>
                    </div>
                    <div class="list-sub">${esc(t.startStation)} → ${esc(t.endStation)}</div>
                  </div>`;
                })
                .join('')
            : `<div class="empty-state">Brak pociągów w pobliżu.</div>`
        }
      </div>
    `;
    $('dcClose').addEventListener('click', closeDetailCard);
    $('dcMonitorBtn').addEventListener('click', () => {
      setMyStation(s.id);
      renderStationCard(card, s);
    });
    card.querySelectorAll('[data-jump]').forEach((el) => el.addEventListener('click', () => selectTrain(el.dataset.jump)));
  }

  // === Panele wysuwane: Lista & Sugestie ===
  function renderListDrawer() {
    if (!state.listOpen) return;
    const body = $('listDrawerBody');
    $('listFiltersWrap').style.display = state.listTab === 'trains' ? '' : 'none';

    if (state.listTab === 'trains') {
      const q = state.search.trim().toLowerCase();
      const list = (state.data?.trains || []).filter((t) => matchesFilter(t, q));
      list.sort((a, b) => {
        if (state.sort === 'delay') return (b.delayMin ?? -999) - (a.delayMin ?? -999);
        if (state.sort === 'waitRed') return (b.waitRedSec || 0) - (a.waitRedSec || 0);
        if (state.sort === 'speed') return b.velocity - a.velocity;
        return String(a.trainNo).localeCompare(String(b.trainNo), 'pl', { numeric: true });
      });
      $('listCountText').textContent = `${list.length} składów`;
      body.innerHTML = list.length
        ? list
            .map((t) => {
              const d = formatDelay(t.delayMin);
              return `<div class="list-item ${t.trainNo === state.selectedTrainNo ? 'is-selected' : ''}" data-train="${esc(t.trainNo)}">
                <div class="list-top">
                  <span class="cat-pill" style="background:${esc(t.categoryColor)}">${esc(t.category)}</span>
                  <b style="font-family:var(--mono);">${esc(t.trainNo)}</b>
                  <span class="role-tag ${t.isPlayer ? 'is-player' : 'is-bot'}">${t.isPlayer ? 'G' : 'AI'}</span>
                  <span style="margin-left:auto;font-family:var(--mono);font-size:11px;">${Math.round(t.velocity)} km/h</span>
                  <span class="delay-pill ${d.cls}">${esc(d.text)}</span>
                </div>
                <div class="list-sub">${esc(t.startStation)} → ${esc(t.endStation)}</div>
              </div>`;
            })
            .join('')
        : `<div class="empty-state">Brak składów dla wybranego filtra.</div>`;
    } else {
      const alerts = state.data?.alerts || [];
      body.innerHTML = alerts.length
        ? alerts
            .map(
              (a) => `<div class="list-item ${a.level === 'critical' ? 'is-crit' : 'is-high'}" data-train="${esc(a.trainNo)}">
                <div class="list-top"><b>${esc(a.title)}</b><span style="margin-left:auto;font-family:var(--mono);color:#7dd3fc;">#${esc(a.trainNo)}</span></div>
                <div class="list-sub">${esc(a.detail)}</div>
              </div>`
            )
            .join('')
        : `<div class="empty-state">Brak aktywnych alertów.</div>`;
    }
  }

  function setMyStation(id) {
    state.myStationId = id;
    localStorage.setItem('sr_my_station', id);
    state.alertedInZone.clear();
    $('dispatcherStationSelect').value = id;
    updateApproachCircle();
    if (state.data?.stations) updateMapStations(state.data.stations);
    const s = state.stationsById.get(id);
    if (s) {
      map.setView([s.lat, s.lon], Math.max(map.getZoom(), 11));
      toast(`Moja nastawnia: ${s.name} (strefa 5 km)`);
    }
    if (state.suggOpen) renderSuggDrawer();
  }

  function renderSuggDrawer() {
    if (!state.suggOpen || !state.data) return;
    const body = $('suggDrawerBody');
    const post = state.stationsById.get(state.myStationId);
    $('onlyMyPostWrap').style.display = state.suggTab === 'overtake' && post ? 'flex' : 'none';

    if (state.suggTab === 'overtake') {
      let list = state.data.suggestions || [];
      if (state.onlyMyPost && post) {
        list = list.filter((s) => s.stationId === post.id || haversineMeters(s.lat, s.lon, post.lat, post.lon) <= 30000);
      }
      if (list.length === 0) {
        body.innerHTML = `<div class="empty-state">${
          state.data.edrLoaded
            ? 'Aktualnie brak pilnych sugestii wyprzedzania' + (state.onlyMyPost && post ? ` w pobliżu ${esc(post.name)}.` : ' na serwerze.')
            : 'Ładowanie rozkładów EDR w tle (~15 s), aby obliczyć wyprzedzania…'
        }</div>`;
        return;
      }
      body.innerHTML = list
        .map(
          (s) => `<div class="list-item ${s.priority === 'high' ? 'is-high' : ''}" data-train="${esc(s.slowNo)}">
            <div class="list-top">
              <span class="cat-pill" style="background:${esc(s.slowColor)}">${esc(s.slowCat)} ${esc(s.slowNo)}</span>
              <span style="font-size:10px;color:#fbbf24;font-weight:700;">${s.priority === 'high' ? 'PILNE' : 'SUGESTIA'}</span>
              <span style="margin-left:auto;font-family:var(--mono);font-size:10.5px;color:#93c5fd;">do ${esc(s.holdUntilText)}</span>
            </div>
            <div class="list-msg">${esc(s.message)}</div>
            ${s.reason ? `<div class="list-sub" style="white-space:normal;color:#fcd34d;margin-top:3px;font-size:10.5px;">${esc(s.reason)}</div>` : ''}
            <div class="sugg-links">
              <button class="btn is-sm" data-sugg-st="${esc(s.stationId || '')}">📍 ${esc(s.stationName)}</button>
              ${(s.passers || []).map((p) => `<button class="btn is-sm" data-sugg-tr="${esc(p.trainNo)}">${esc(p.category)} ${esc(p.trainNo)}</button>`).join('')}
            </div>
          </div>`
        )
        .join('');
    } else {
      if (!post) {
        body.innerHTML = `<div class="empty-state">Wybierz swoją nastawnię powyżej, aby zobaczyć przyjazdy, opóźnienia i ETA.</div>`;
        return;
      }
      const rows = (state.data.trains || [])
        .map((t) => ({ t, dist: haversineMeters(t.lat, t.lon, post.lat, post.lon), up: (t.upcomingPoints || []).find((p) => p.name === post.name) }))
        .filter((r) => r.up || r.dist <= 22000)
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 25);

      body.innerHTML = rows.length
        ? rows
            .map(({ t, dist, up }) => {
              const d = formatDelay(t.delayMin);
              const asp = PKPSignals.resolveAspect(t.nextSignals?.[0]?.speedLimit ?? null, t.nextSignals?.[0]?.nextSpeedHint ?? null, t.nextSignals?.[0]?.isSbl);
              return `<div class="list-item ${dist <= 5000 ? 'is-high' : ''}" data-train="${esc(t.trainNo)}">
                <div class="list-top">
                  <span class="cat-pill" style="background:${esc(t.categoryColor)}">${esc(t.category)}</span>
                  <b style="font-family:var(--mono);">${esc(t.trainNo)}</b>
                  <span class="delay-pill ${d.cls}">${esc(d.text)}</span>
                  <span style="margin-left:auto;font-family:var(--mono);font-size:11px;color:#7dd3fc;">ETA ${esc(up?.eta || t.etaText || '—')}</span>
                </div>
                <div class="list-sub">${formatDist(dist)} • ${Math.round(t.velocity)} km/h • ${esc(asp.code)} ${esc(asp.speedText)}${up?.platform ? ` • Per.${esc(up.platform)}/T${esc(up.track ?? '?')}` : ''}</div>
              </div>`;
            })
            .join('')
        : `<div class="empty-state">Brak pociągów kierujących się do ${esc(post.name)}.</div>`;
    }
  }

  // === Modale ===
  function openSignalZoomModal(slotIdx) {
    const t = state.trainsByNo.get(state.selectedTrainNo);
    if (!t || !t.nextSignals?.[slotIdx]) return;
    const sig = t.nextSignals[slotIdx];
    const asp = PKPSignals.resolveAspect(sig.speedLimit, sig.nextSpeedHint, sig.isSbl, sig.nextAspectHint);
    const src = sourceLabel(sig.source, sig.ageSec, sig.ambiguous, sig.occupiedBy);
    $('signalModalTitle').textContent = `Semafor #${sig.slot}: ${sig.display} (${asp.code})`;
    $('signalModalBody').innerHTML = `
      <div class="signal-zoom-layout">
        <div style="display:flex;justify-content:center;background:#070d18;padding:12px;border-radius:10px;border:1px solid var(--border);">
          ${PKPSignals.renderSemaphoreSVG(asp, { label: sig.shortName || sig.display, isSbl: sig.isSbl, large: true })}
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="signal-code-badge ${asp.badgeClass}" style="font-size:13px;padding:3px 9px;">${esc(asp.code)} — ${esc(asp.speedText)}</span>
            <span class="source-tag ${src.cls}" style="font-size:10px;padding:3px 7px;">${esc(src.text)}</span>
          </div>
          <h3 style="font-size:16px;">${esc(asp.title)}</h3>
          <p style="color:#d1d5db;line-height:1.5;font-size:12.5px;">${esc(asp.description)}</p>
          <div class="kv-grid">
            <div class="kv-item"><div class="kv-k">ID w API</div><div class="kv-v" style="font-family:var(--mono);">${esc(sig.id || 'Brak')}</div></div>
            <div class="kv-item"><div class="kv-k">Typ masztu</div><div class="kv-v">${sig.isSbl ? 'SBL (biały)' : 'Stacyjny (biało-czerwony)'}</div></div>
            <div class="kv-item"><div class="kv-k">Odległość</div><div class="kv-v">${formatDist(sig.cumulativeMeters ?? sig.distanceMeters)}</div></div>
            <div class="kv-item"><div class="kv-k">Źródło</div><div class="kv-v">${esc(src.desc)}</div></div>
          </div>
        </div>
      </div>
    `;
    $('signalModal').classList.remove('is-hidden');
  }

  async function openTimetableModal(trainNo) {
    $('timetableModalTitle').textContent = `Rozkład jazdy — ${trainNo}`;
    $('timetableModalBody').innerHTML = `<div class="empty-state">Ładowanie rozkładu…</div>`;
    $('timetableModal').classList.remove('is-hidden');
    const tt = await ensureTimetableMeta(trainNo);
    if (!tt || !tt.points?.length) {
      $('timetableModalBody').innerHTML = `<div class="empty-state">Brak rozkładu jazdy dla tego składu.</div>`;
      return;
    }
    const liveT = state.trainsByNo.get(trainNo);
    const curIdx = liveT?.nextStop?.name ? tt.points.findIndex((p) => p.name === liveT.nextStop.name) : -1;
    $('timetableModalTitle').textContent = `${tt.trainNoLocal} (${tt.trainName}) — ${tt.startStation} → ${tt.endStation}`;
    $('timetableModalBody').innerHTML = `
      <div class="kv-grid" style="grid-template-columns:repeat(4,1fr);margin-bottom:12px;">
        <div class="kv-item"><div class="kv-k">Lokomotywa</div><div class="kv-v">${esc(tt.locoType || '—')}</div></div>
        <div class="kv-item"><div class="kv-k">Długość / Masa</div><div class="kv-v">${tt.trainLength ?? '—'} m / ${tt.trainWeight ?? '—'} t</div></div>
        <div class="kv-item"><div class="kv-k">Czas biegu</div><div class="kv-v">${esc(tt.startsAt)} – ${esc(tt.endsAt)}</div></div>
        <div class="kv-item"><div class="kv-k">Przewoźnik</div><div class="kv-v">${esc(tt.carrierName || '—')}</div></div>
      </div>
      <table class="edr-table">
        <thead><tr><th>#</th><th>Posterunek</th><th>Vmax</th><th>Przyj.</th><th>Odj.</th><th>Rzecz.</th><th>Peron / Tor</th><th>Kanał</th><th>Typ</th></tr></thead>
        <tbody>
          ${tt.points
            .map((p, i) => `<tr style="${i === curIdx ? 'background:rgba(56,189,248,0.16);font-weight:700;' : curIdx >= 0 && i < curIdx ? 'opacity:0.5;' : ''}">
              <td style="font-family:var(--mono);">${i}</td>
              <td>${i === curIdx ? '▸ ' : ''}${esc(p.name)}</td>
              <td style="font-family:var(--mono);">${p.maxSpeed ?? '—'}</td>
              <td style="font-family:var(--mono);">${esc(p.arr || '—')}</td>
              <td style="font-family:var(--mono);">${esc(p.dep || '—')}</td>
              <td style="font-family:var(--mono);color:#86efac;">${esc(p.actualArr || p.actualDep || '—')}</td>
              <td style="font-family:var(--mono);">${p.platform ? `${esc(p.platform)} / ${esc(p.track ?? '')}` : esc(p.track ?? '—')}</td>
              <td style="font-family:var(--mono);color:#fcd34d;">${esc(p.radioChannels || '—')}</td>
              <td>${p.stopTypeNumber === 1 ? 'Handl.' : p.stopTypeNumber === 2 ? 'Tech.' : 'Przelot'}</td>
            </tr>`)
            .join('')}
        </tbody>
      </table>
    `;
  }

  function openLegendModal() {
    $('legendModalBody').innerHTML = `
      <div class="legend-grid">
        ${PKPSignals.REFERENCE_ASPECTS.map(
          (a) => `<div class="legend-card">
            <div class="legend-card-img">${PKPSignals.renderSemaphoreSVG(a, { label: a.key, isSbl: false })}</div>
            <h4><span>${esc(a.code)}</span><span class="signal-code-badge ${a.badgeClass}">${esc(a.speedText)}</span></h4>
            <p>${esc(a.description)}</p>
          </div>`
        ).join('')}
      </div>
    `;
    $('legendModal').classList.remove('is-hidden');
  }

  // === SSE ===
  function handlePayload(payload) {
    state.data = payload;
    state.lastDataAt = Date.now();
    state.trainsByNo = new Map(payload.trains.map((t) => [t.trainNo, t]));
    state.stationsById = new Map(payload.stations.map((s) => [s.id, s]));

    $('liveDot').classList.toggle('is-error', Boolean(payload.error));
    $('serverClock').textContent = payload.serverClock || '--:--:--';
    $('serverDate').textContent = payload.serverDate || '--.--.----';
    $('statTrains').textContent = `${payload.stats.playerTrains}/${payload.stats.totalTrains}`;
    $('statStations').textContent = `${payload.stats.dispatchedStations}/${payload.stats.totalStations}`;
    $('alertBadge').textContent = String(payload.alerts?.length || 0);
    $('graphStatsFoot').textContent = `Graf semaforów: ${payload.stats.learnedSignals} • EDR: ${payload.edrLoaded ? 'OK' : 'ładowanie…'}`;

    const sCount = payload.suggestions?.length || 0;
    const badge = $('suggBadge');
    badge.textContent = String(sCount);
    badge.classList.toggle('is-zero', sCount === 0);

    // Wypełnij listę nastawni raz
    const sel = $('dispatcherStationSelect');
    if (sel.options.length !== payload.stations.length + 1 && payload.stations.length > 0) {
      const sorted = [...payload.stations].sort((a, b) => a.name.localeCompare(b.name, 'pl'));
      sel.innerHTML = `<option value="">— wybierz nastawnię —</option>` + sorted.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} [${esc(s.prefix)}]${s.dispatched ? ' ●' : ''}</option>`).join('');
      if (state.myStationId) sel.value = state.myStationId;
    }

    // Dźwięk wjazdu w strefę 5 km od mojej nastawni
    const post = state.stationsById.get(state.myStationId);
    if (post && state.soundEnabled) {
      for (const t of payload.trains) {
        const dist = haversineMeters(t.lat, t.lon, post.lat, post.lon);
        if (dist <= 5000 && !state.alertedInZone.has(t.trainNo)) {
          state.alertedInZone.add(t.trainNo);
          chime();
          toast(`Pociąg ${t.trainNo} w strefie 5 km od ${post.name}`);
        } else if (dist > 7000) {
          state.alertedInZone.delete(t.trainNo);
        }
      }
    }

    updateMapTrains(payload.trains);
    updateMapStations(payload.stations);
    if (state.pendingAutoFit && payload.stations.length > 0) {
      state.pendingAutoFit = false;
      fitCurrentServerStations();
    }
    if (state.selectedTrainNo || state.selectedStationId) updateDetailCard();
    if (state.listOpen) renderListDrawer();
    if (state.suggOpen) renderSuggDrawer();
  }

  function connectStream() {
    if (state.eventSource) state.eventSource.close();
    if (state.fallbackTimer) clearInterval(state.fallbackTimer);
    trainLayerGroup.clearLayers();
    trainMarkers.clear();
    stationLayerGroup.clearLayers();
    stationMarkers.clear();
    drawRoutePath([]);
    state.timetableMetaCache.clear();

    const es = new EventSource(`/api/stream?server=${encodeURIComponent(state.server)}`);
    state.eventSource = es;
    es.onmessage = (evt) => {
      try {
        handlePayload(JSON.parse(evt.data));
      } catch {}
    };
    es.onerror = () => {
      $('liveDot').classList.add('is-error');
      if (!state.fallbackTimer) {
        state.fallbackTimer = setInterval(async () => {
          if (Date.now() - state.lastDataAt < 5000) return;
          try {
            const res = await fetch(`/api/live?server=${encodeURIComponent(state.server)}`);
            if (res.ok) handlePayload(await res.json());
          } catch {}
        }, 3000);
      }
    };
  }

  async function loadServers() {
    try {
      const json = await (await fetch('/api/servers')).json();
      if (json.servers?.length) {
        $('serverSelect').innerHTML = json.servers.map((s) => `<option value="${esc(s.code)}" title="${esc(s.name)}">${esc(s.code.toUpperCase())}</option>`).join('');
        $('serverSelect').value = state.server;
      }
    } catch {}
  }

  // === Obsługa przycisków ===
  $('btnZoomIn').addEventListener('click', () => map.zoomIn());
  $('btnZoomOut').addEventListener('click', () => map.zoomOut());
  $('btnResetView').addEventListener('click', fitCurrentServerStations);

  $('btnToggleList').addEventListener('click', () => {
    state.listOpen = !state.listOpen;
    $('listDrawer').classList.toggle('is-closed', !state.listOpen);
    $('btnToggleList').classList.toggle('is-active', state.listOpen);
    if (state.listOpen) renderListDrawer();
  });
  $('btnCloseList').addEventListener('click', () => {
    state.listOpen = false;
    $('listDrawer').classList.add('is-closed');
    $('btnToggleList').classList.remove('is-active');
  });

  $('btnToggleSuggestions').addEventListener('click', () => {
    state.suggOpen = !state.suggOpen;
    if (state.suggOpen) closeDetailCard();
    $('suggDrawer').classList.toggle('is-closed', !state.suggOpen);
    $('btnToggleSuggestions').classList.toggle('is-active', state.suggOpen);
    if (state.suggOpen) renderSuggDrawer();
  });
  $('btnCloseSugg').addEventListener('click', () => {
    state.suggOpen = false;
    $('suggDrawer').classList.add('is-closed');
    $('btnToggleSuggestions').classList.remove('is-active');
  });

  $('btnSearchToggle').addEventListener('click', () => {
    const box = $('searchBox');
    const open = box.classList.toggle('is-open');
    if (open) $('searchInput').focus();
  });
  $('searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    if (state.data?.trains) updateMapTrains(state.data.trains);
    if (state.listOpen) renderListDrawer();
  });

  $('btnSettings').addEventListener('click', () => $('settingsPopover').classList.toggle('is-hidden'));
  $('btnLegend').addEventListener('click', openLegendModal);

  $('serverSelect').addEventListener('change', (e) => {
    state.server = e.target.value;
    localStorage.setItem('sr_server', state.server);
    document.title = `SimRail ${state.server.toUpperCase()} Live Map`;
    state.pendingAutoFit = true;
    closeDetailCard();
    connectStream();
    toast(`Serwer: ${state.server.toUpperCase()}`);
  });

  $('baseMapSelect').addEventListener('change', (e) => {
    map.removeLayer(activeBase);
    activeBase = baseLayers[e.target.value] || baseLayers.osmDark;
    activeBase.addTo(map);
  });

  $('railStyleSelect').addEventListener('change', (e) => {
    const v = e.target.value;
    map.removeLayer(railThinLayer);
    map.removeLayer(railColorLayer);
    if (v === 'thin') railThinLayer.addTo(map);
    else if (v === 'color') railColorLayer.addTo(map);
  });

  $('lyrSpeed').addEventListener('change', (e) => (e.target.checked ? speedLayer.addTo(map) : map.removeLayer(speedLayer)));
  $('lyrSignals').addEventListener('change', (e) => (e.target.checked ? signalOsmLayer.addTo(map) : map.removeLayer(signalOsmLayer)));
  $('lyrLabels').addEventListener('change', (e) => {
    state.showLabels = e.target.checked;
    if (state.data?.trains) updateMapTrains(state.data.trains);
  });
  $('lyrTrains').addEventListener('change', (e) => {
    state.showTrains = e.target.checked;
    if (state.data?.trains) updateMapTrains(state.data.trains);
  });
  $('lyrStations').addEventListener('change', (e) => {
    state.showStations = e.target.checked;
    if (state.data?.stations) updateMapStations(state.data.stations);
  });
  $('chkSound').addEventListener('change', (e) => {
    state.soundEnabled = e.target.checked;
    if (state.soundEnabled) chime();
  });

  // Zakładki listy
  document.querySelectorAll('[data-list-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      document.querySelectorAll('[data-list-tab]').forEach((x) => x.classList.remove('is-active'));
      b.classList.add('is-active');
      state.listTab = b.dataset.listTab;
      renderListDrawer();
    })
  );
  document.querySelectorAll('#listFiltersWrap .chip').forEach((c) =>
    c.addEventListener('click', () => {
      document.querySelectorAll('#listFiltersWrap .chip').forEach((x) => x.classList.remove('is-active'));
      c.classList.add('is-active');
      state.filter = c.dataset.filter;
      if (state.data?.trains) updateMapTrains(state.data.trains);
      renderListDrawer();
    })
  );
  $('sortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderListDrawer();
  });
  $('listDrawerBody').addEventListener('click', (e) => {
    const tr = e.target.closest('[data-train]');
    if (tr) selectTrain(tr.dataset.train);
  });

  // Zakładki sugestii / dyżurnego
  document.querySelectorAll('[data-sugg-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      document.querySelectorAll('[data-sugg-tab]').forEach((x) => x.classList.remove('is-active'));
      b.classList.add('is-active');
      state.suggTab = b.dataset.suggTab;
      renderSuggDrawer();
    })
  );
  $('dispatcherStationSelect').addEventListener('change', (e) => {
    if (e.target.value) setMyStation(e.target.value);
  });
  $('chkOnlyMyPost').addEventListener('change', (e) => {
    state.onlyMyPost = e.target.checked;
    renderSuggDrawer();
  });
  $('suggDrawerBody').addEventListener('click', (e) => {
    const stBtn = e.target.closest('[data-sugg-st]');
    if (stBtn && stBtn.dataset.suggSt) {
      e.stopPropagation();
      selectStation(stBtn.dataset.suggSt);
      return;
    }
    const trBtn = e.target.closest('[data-sugg-tr]');
    if (trBtn) {
      e.stopPropagation();
      selectTrain(trBtn.dataset.suggTr);
      return;
    }
    const card = e.target.closest('[data-train]');
    if (card) selectTrain(card.dataset.train);
  });

  // Modale
  document.querySelectorAll('[data-close-modal]').forEach((btn) =>
    btn.addEventListener('click', () => $(btn.dataset.closeModal).classList.add('is-hidden'))
  );
  document.querySelectorAll('.modal-backdrop').forEach((bg) =>
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('is-hidden');
    })
  );

  // Skróty klawiszowe
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('is-hidden'));
      $('settingsPopover').classList.add('is-hidden');
    } else if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      $('searchBox').classList.add('is-open');
      $('searchInput').focus();
    }
  });

  // Start
  document.title = `SimRail ${state.server.toUpperCase()} Live Map`;
  loadServers();
  connectStream();
})();
