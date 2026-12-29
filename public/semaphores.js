/* === Silnik i realistyczny renderer semaforów PKP Ie-1 (SVG) === */
(function () {
  let uidSeq = 0;

  function nextUid(prefix) {
    uidSeq += 1;
    return `${prefix}-${uidSeq}`;
  }

  /**
   * Wyznacza obraz sygnałowy PKP Ie-1 na podstawie limitu prędkości z API SimRail
   * oraz opcjonalnej wskazówki o następnym semaforze.
   */
  function resolveAspect(speedLimit, nextSpeedHint, isSbl, nextAspectHint) {
    // Brak aktualnego odczytu live
    if (speedLimit === null || speedLimit === undefined) {
      return {
        code: '—',
        speedText: 'Brak live',
        badgeClass: 'sig-unknown',
        title: 'Brak aktualnego odczytu światła',
        description: 'Semafor jest znany z przebiegu szlaku, ale żaden pociąg nie melduje teraz jego aktualnego wskazania w API SimRail.',
        lamps: { green: 'off', amberTop: 'off', red: 'off', amberBottom: 'off', white: 'off' },
        strip: 'none',
        speedPlate: null,
        isStop: false,
      };
    }

    // S1 — Stój
    if (speedLimit === 0) {
      return {
        code: 'S1',
        speedText: 'STÓJ',
        badgeClass: 'sig-red',
        title: 'Stój',
        description: 'Bezwzględny zakaz przejazdu obok semafora. Pociąg musi zatrzymać się przed semaforem.',
        lamps: { green: 'off', amberTop: 'off', red: 'on', amberBottom: 'off', white: 'off' },
        strip: 'none',
        speedPlate: null,
        isStop: true,
      };
    }

    // S2–S5 — Vmax (32767 z API SimRail)
    if (speedLimit === 'Vmax') {
      if (nextSpeedHint === 0) {
        return {
          code: 'S5',
          speedText: 'Vmax → S1',
          badgeClass: 'sig-amber',
          title: 'Jazda z Vmax, następny S1 (Stój)',
          description: 'Przy tym semaforze największa dozwolona prędkość; na następnym sygnał „Stój” — należy rozpocząć hamowanie.',
          lamps: { green: 'off', amberTop: 'on', red: 'off', amberBottom: 'off', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 40 || nextSpeedHint === 60) {
        return {
          code: 'S4',
          speedText: `Vmax → ${nextSpeedHint} (mig.)`,
          badgeClass: 'sig-amber',
          title: `Jazda z Vmax — pomarańczowe migające (następny ≤ ${nextSpeedHint} km/h)`,
          description: 'Przy tym semaforze największa dozwolona prędkość; na następnym ograniczenie do 40 lub 60 km/h (światło pomarańczowe migające).',
          lamps: { green: 'off', amberTop: 'blink', red: 'off', amberBottom: 'off', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
          isBlinking: true,
        };
      }
      if (nextSpeedHint === 100 || nextAspectHint === 'S5') {
        const isFourAspectSbl = nextAspectHint === 'S5' && nextSpeedHint !== 100;
        return {
          code: 'S3',
          speedText: isFourAspectSbl ? 'Vmax → S5 (mig.)' : 'Vmax → 100 (mig.)',
          badgeClass: 'sig-green',
          title: isFourAspectSbl
            ? 'Jazda z Vmax — zielone migające (4-stawna SBL)'
            : 'Jazda z Vmax — zielone migające (następny ≤ 100 km/h)',
          description: isFourAspectSbl
            ? 'SBL czterostawna: dwa odstępy do sygnału „Stój” — następny semafor wskazuje S5 (pomarańczowe ciągłe). Światło zielone migające.'
            : 'Przy tym semaforze największa dozwolona prędkość; na następnym ograniczenie do 100 km/h. Światło zielone migające.',
          lamps: { green: 'blink', amberTop: 'off', red: 'off', amberBottom: 'off', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
          isBlinking: true,
        };
      }
      // Jeśli następny semafor (#2) ma nieznany stan (np. stacyjny STAC bez live odczytu),
      // API SimRail zwraca 32767 (Vmax) dla WSZYSTKICH: S2, S3, S4 oraz S5! Nie udajemy pewnego S2!
      if (nextSpeedHint === null || nextSpeedHint === undefined) {
        return {
          code: 'S2–S5',
          speedText: 'Vmax (niepewne)',
          badgeClass: 'sig-custom',
          title: 'Vmax — możliwe S2, S3, S4 lub S5',
          description: 'API SimRail zwraca wyłącznie kod 32767 (Vmax) dla S2, S3, S4 i S5. Bez stanu kolejnego semafora (np. STAC sterowanego przez dyżurnego) nie da się ustalić z API, czy świeci zielone, czy pomarańczowe.',
          lamps: { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'off', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
          isAmbiguousVmax: true,
        };
      }
      return {
        code: 'S2',
        speedText: 'Vmax',
        badgeClass: 'sig-green',
        title: 'Jazda z największą dozwoloną prędkością',
        description: 'Droga wolna — co najmniej 3 wolne odstępy blokowe bez ograniczenia sygnałowego.',
        lamps: { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'off', white: 'off' },
        strip: 'none',
        speedPlate: null,
        isStop: false,
      };
    }

    const num = Number(speedLimit);
    // S6–S9 — 100 km/h (pas zielony)
    if (num === 100) {
      if (nextSpeedHint === 0) {
        return {
          code: 'S9',
          speedText: '100 → S1',
          badgeClass: 'sig-amber',
          title: '≤ 100 km/h, następny S1 (Stój)',
          description: 'Jazda z prędkością nieprzekraczającą 100 km/h (pas zielony); na następnym semaforze sygnał „Stój”.',
          lamps: { green: 'off', amberTop: 'on', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'green',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 40 || nextSpeedHint === 60) {
        return {
          code: 'S8',
          speedText: `100 → ${nextSpeedHint}`,
          badgeClass: 'sig-amber',
          title: `≤ 100 km/h, następny ≤ ${nextSpeedHint} km/h`,
          description: 'Jazda z prędkością ≤ 100 km/h (pas zielony); na następnym semaforze ograniczenie do 40 lub 60 km/h.',
          lamps: { green: 'off', amberTop: 'blink', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'green',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 100) {
        return {
          code: 'S7',
          speedText: '100 → 100',
          badgeClass: 'sig-100',
          title: '≤ 100 km/h, następny ≤ 100 km/h',
          description: 'Jazda z prędkością ≤ 100 km/h przy tym oraz przy następnym semaforze (pas zielony).',
          lamps: { green: 'blink', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'green',
          speedPlate: null,
          isStop: false,
        };
      }
      return {
        code: 'S6',
        speedText: '100 km/h',
        badgeClass: 'sig-100',
        title: '≤ 100 km/h, potem Vmax',
        description: 'Jazda z prędkością nieprzekraczającą 100 km/h (poziomy pas zielony), a następnie z największą dozwoloną.',
        lamps: { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' },
        strip: 'green',
        speedPlate: null,
        isStop: false,
      };
    }

    // S10a–S13a — 60 km/h (pas pomarańczowy)
    if (num === 60) {
      if (nextSpeedHint === 0) {
        return {
          code: 'S13a',
          speedText: '60 → S1',
          badgeClass: 'sig-60',
          title: '≤ 60 km/h, następny S1 (Stój)',
          description: 'Jazda z prędkością nieprzekraczającą 60 km/h (pas pomarańczowy); następny semafor wskazuje „Stój”.',
          lamps: { green: 'off', amberTop: 'on', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'orange',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 40 || nextSpeedHint === 60) {
        return {
          code: 'S12a',
          speedText: `60 → ${nextSpeedHint}`,
          badgeClass: 'sig-60',
          title: `≤ 60 km/h, następny ≤ ${nextSpeedHint} km/h`,
          description: 'Jazda ≤ 60 km/h (pas pomarańczowy); na następnym semaforze również ograniczenie do 40 lub 60 km/h.',
          lamps: { green: 'off', amberTop: 'blink', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'orange',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 100) {
        return {
          code: 'S11a',
          speedText: '60 → 100',
          badgeClass: 'sig-60',
          title: '≤ 60 km/h, następny ≤ 100 km/h',
          description: 'Jazda ≤ 60 km/h (pas pomarańczowy); na następnym semaforze ograniczenie do 100 km/h.',
          lamps: { green: 'blink', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'orange',
          speedPlate: null,
          isStop: false,
        };
      }
      return {
        code: 'S10a',
        speedText: '60 km/h',
        badgeClass: 'sig-60',
        title: '≤ 60 km/h, potem Vmax',
        description: 'Jazda z prędkością nieprzekraczającą 60 km/h (poziomy pas pomarańczowy), a potem z największą dozwoloną.',
        lamps: { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' },
        strip: 'orange',
        speedPlate: null,
        isStop: false,
      };
    }

    // S10–S13 — 40 km/h (brak pasa)
    if (num === 40) {
      if (nextSpeedHint === 0) {
        return {
          code: 'S13',
          speedText: '40 → S1',
          badgeClass: 'sig-40',
          title: '≤ 40 km/h, następny S1 (Stój)',
          description: 'Jazda z prędkością nieprzekraczającą 40 km/h (bez pasa świetlnego); następny semafor wskazuje „Stój”.',
          lamps: { green: 'off', amberTop: 'on', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 40 || nextSpeedHint === 60) {
        return {
          code: 'S12',
          speedText: `40 → ${nextSpeedHint}`,
          badgeClass: 'sig-40',
          title: `≤ 40 km/h, następny ≤ ${nextSpeedHint} km/h`,
          description: 'Jazda ≤ 40 km/h (bez pasa); na następnym semaforze również ograniczenie do 40 lub 60 km/h.',
          lamps: { green: 'off', amberTop: 'blink', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
        };
      }
      if (nextSpeedHint === 100) {
        return {
          code: 'S11',
          speedText: '40 → 100',
          badgeClass: 'sig-40',
          title: '≤ 40 km/h, następny ≤ 100 km/h',
          description: 'Jazda ≤ 40 km/h (bez pasa); na następnym semaforze ograniczenie do 100 km/h.',
          lamps: { green: 'blink', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' },
          strip: 'none',
          speedPlate: null,
          isStop: false,
        };
      }
      return {
        code: 'S10',
        speedText: '40 km/h',
        badgeClass: 'sig-40',
        title: '≤ 40 km/h, potem Vmax',
        description: 'Jazda z prędkością nieprzekraczającą 40 km/h (brak pasa świetlnego), a potem z największą dozwoloną.',
        lamps: { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' },
        strip: 'none',
        speedPlate: null,
        isStop: false,
      };
    }

    // Inne prędkości z API (np. 130, 120, 80, 90, 110, 50, 20 km/h)
    let baseLamps = { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'off', white: 'off' };
    let strip = 'none';
    let code = 'S2*';
    let badgeClass = 'sig-custom';

    if (nextSpeedHint === 0) {
      baseLamps = { green: 'off', amberTop: 'on', red: 'off', amberBottom: num <= 100 ? 'on' : 'off', white: 'off' };
      code = num <= 40 ? 'S13*' : num <= 60 ? 'S13a*' : num <= 100 ? 'S9*' : 'S5*';
      if (num <= 40) badgeClass = 'sig-40';
      else if (num <= 60) { strip = 'orange'; badgeClass = 'sig-60'; }
      else if (num <= 100) { strip = 'green'; badgeClass = 'sig-100'; }
    } else if (num <= 40) {
      baseLamps = { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' };
      code = 'S10*';
      badgeClass = 'sig-40';
    } else if (num <= 60) {
      baseLamps = { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' };
      strip = 'orange';
      code = 'S10a*';
      badgeClass = 'sig-60';
    } else if (num <= 100) {
      baseLamps = { green: 'on', amberTop: 'off', red: 'off', amberBottom: 'on', white: 'off' };
      strip = 'green';
      code = 'S6*';
      badgeClass = 'sig-100';
    }

    return {
      code,
      speedText: `${num} km/h`,
      badgeClass,
      title: `Ograniczenie do ${num} km/h`,
      description:
        num > 100
          ? `API SimRail zgłasza limit ${num} km/h (w PKP Ie-1 prędkość np. ${num} km/h wynika ze wskaźników W21/W27a lub rozkładu jazdy, bez osobnego pasa świetlnego).`
          : `Ograniczenie prędkości przy semaforze do ${num} km/h (zgłoszone przez API SimRail).`,
      lamps: baseLamps,
      strip,
      speedPlate: String(num),
      isStop: false,
    };
  }

  const REFERENCE_ASPECTS = [
    { ...resolveAspect(0, null, false), key: 'S1', category: 'Zatrzymanie' },
    { ...resolveAspect('Vmax', 'Vmax', false), key: 'S2', category: 'Bez ograniczeń' },
    { ...resolveAspect('Vmax', 100, false), key: 'S3', category: 'Bez ograniczeń' },
    { ...resolveAspect('Vmax', 40, false), key: 'S4', category: 'Bez ograniczeń' },
    { ...resolveAspect('Vmax', 0, false), key: 'S5', category: 'Bez ograniczeń' },
    { ...resolveAspect(100, null, false), key: 'S6', category: '100 km/h (pas zielony)' },
    { ...resolveAspect(100, 100, false), key: 'S7', category: '100 km/h (pas zielony)' },
    { ...resolveAspect(100, 40, false), key: 'S8', category: '100 km/h (pas zielony)' },
    { ...resolveAspect(100, 0, false), key: 'S9', category: '100 km/h (pas zielony)' },
    { ...resolveAspect(60, null, false), key: 'S10a', category: '60 km/h (pas pomarańczowy)' },
    { ...resolveAspect(60, 100, false), key: 'S11a', category: '60 km/h (pas pomarańczowy)' },
    { ...resolveAspect(60, 40, false), key: 'S12a', category: '60 km/h (pas pomarańczowy)' },
    { ...resolveAspect(60, 0, false), key: 'S13a', category: '60 km/h (pas pomarańczowy)' },
    { ...resolveAspect(40, null, false), key: 'S10', category: '40 km/h (bez pasa)' },
    { ...resolveAspect(40, 100, false), key: 'S11', category: '40 km/h (bez pasa)' },
    { ...resolveAspect(40, 40, false), key: 'S12', category: '40 km/h (bez pasa)' },
    { ...resolveAspect(40, 0, false), key: 'S13', category: '40 km/h (bez pasa)' },
    { ...resolveAspect(130, null, false), key: '130', category: 'Prędkość ze wskaźnika' },
    {
      key: 'Sz',
      code: 'Sz',
      speedText: '≤ 40 km/h',
      badgeClass: 'sig-red',
      category: 'Sygnał zastępczy',
      title: 'Sygnał zastępczy (Sz)',
      description: 'Zezwolenie na przejazd obok sygnału S1 lub wątpliwego z prędkością ≤ 40 km/h i gotowością do zatrzymania (białe światło migające).',
      lamps: { green: 'off', amberTop: 'off', red: 'on', amberBottom: 'off', white: 'blink' },
      strip: 'none',
      speedPlate: null,
      isStop: false,
    },
    {
      key: 'Ms2',
      code: 'Ms2',
      speedText: 'Manewry',
      badgeClass: 'sig-unknown',
      category: 'Manewry',
      title: 'Jazda manewrowa dozwolona',
      description: 'Jedno białe światło ciągłe — zezwolenie na jazdę manewrową (nie dotyczy przebiegów pociągowych).',
      lamps: { green: 'off', amberTop: 'off', red: 'off', amberBottom: 'off', white: 'on' },
      strip: 'none',
      speedPlate: null,
      isStop: false,
    },
  ];

  const LAMP_COLORS = {
    green: { core: '#e9fff3', mid: '#22f57c', outer: '#059669', off: '#0f2318', glow: 'rgba(34,245,124,0.85)' },
    amber: { core: '#fff8db', mid: '#ffb01f', outer: '#b45309', off: '#261a0a', glow: 'rgba(255,176,31,0.9)' },
    red: { core: '#ffe5e5', mid: '#ff3636', outer: '#991b1b', off: '#280e0e', glow: 'rgba(255,54,54,0.9)' },
    white: { core: '#ffffff', mid: '#f1f5f9', outer: '#94a3b8', off: '#1c2026', glow: 'rgba(241,245,249,0.9)' },
  };

  function renderLamp(cx, cy, r, colorKey, state, uid) {
    const c = LAMP_COLORS[colorKey];
    const active = state === 'on' || state === 'blink';
    const blinkClass = state === 'blink' ? `sig-blink-${colorKey}` : '';
    const gradId = `${uid}-lg-${colorKey}-${Math.round(cy)}`;

    return `
      <g class="sig-lamp-unit">
        <circle cx="${cx}" cy="${cy}" r="${r + 3.2}" fill="#05070b" stroke="#2f3744" stroke-width="1"/>
        <path d="M ${cx - r - 2} ${cy - 1} A ${r + 2.2} ${r + 2.2} 0 0 1 ${cx + r + 2} ${cy - 1} L ${cx + r + 1.5} ${cy - r - 3.5} A ${r + 2} ${r * 0.65} 0 0 0 ${cx - r - 1.5} ${cy - r - 3.5} Z" fill="#171c24" stroke="#080a0e" stroke-width="0.6"/>
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="${c.off}"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 0.72}" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="0.6"/>
        <circle cx="${cx - r * 0.28}" cy="${cy - r * 0.28}" r="${r * 0.22}" fill="rgba(255,255,255,0.09)"/>
        ${
          active
            ? `<defs>
                 <radialGradient id="${gradId}" cx="42%" cy="38%" r="60%">
                   <stop offset="0%" stop-color="${c.core}"/>
                   <stop offset="48%" stop-color="${c.mid}"/>
                   <stop offset="100%" stop-color="${c.outer}"/>
                 </radialGradient>
               </defs>
               <g class="${blinkClass}">
                 <circle cx="${cx}" cy="${cy}" r="${r * 2.55}" fill="${c.glow}" opacity="0.22" filter="url(#${uid}-halo)"/>
                 <circle cx="${cx}" cy="${cy}" r="${r * 1.48}" fill="${c.mid}" opacity="0.45" filter="url(#${uid}-halo-sm)"/>
                 <circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#${gradId})"/>
                 <circle cx="${cx}" cy="${cy}" r="${r * 0.56}" fill="${c.core}" opacity="0.88"/>
                 <ellipse cx="${cx - r * 0.28}" cy="${cy - r * 0.28}" rx="${r * 0.28}" ry="${r * 0.18}" fill="#ffffff" opacity="0.9" transform="rotate(-30 ${cx - r * 0.28} ${cy - r * 0.28})"/>
               </g>`
            : ''
        }
      </g>
    `;
  }

  function escapeSvg(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Generuje realistyczną ilustrację SVG semafora PKP Ie-1:
   * - SBL: autentyczny 3-komorowy semafor (Z, P, C) na BIAŁYM maszcie, bez komór dolnych i bez pasów!
   * - STAC: autentyczny 5-komorowy semafor (Z, P1, C, P2, B) na BIAŁO-CZERWONYM maszcie z pasami świetlnymi!
   */
  function renderSemaphoreSVG(aspect, opts = {}) {
    const uid = nextUid('sem');
    const isSbl = Boolean(opts.isSbl);
    const label = String(opts.label || '').trim();
    const displayLabel = label.length > 10 ? label.slice(0, 10) : label;
    const strip = aspect.strip || 'none';
    const lamps = aspect.lamps || {};

    // Geometria głowicy i masztu zależna od typu (SBL 3-komorowy vs STAC 5-komorowy)
    const mastTop = isSbl ? 120 : 138;
    const plateY = isSbl ? 140 : 171;

    const mastMarkup = isSbl
      ? `<rect x="65" y="${mastTop}" width="10" height="${213 - mastTop}" fill="#e2e8f0"/>
         <rect x="65" y="${mastTop}" width="3.5" height="${213 - mastTop}" fill="#f8fafc" opacity="0.75"/>
         <rect x="72" y="${mastTop}" width="3" height="${213 - mastTop}" fill="#64748b" opacity="0.55"/>`
      : `<rect x="65" y="${mastTop}" width="10" height="15" fill="#d92626"/>
         <rect x="65" y="${mastTop + 15}" width="10" height="15" fill="#edf2f7"/>
         <rect x="65" y="${mastTop + 30}" width="10" height="15" fill="#d92626"/>
         <rect x="65" y="${mastTop + 45}" width="10" height="15" fill="#edf2f7"/>
         <rect x="65" y="${mastTop + 60}" width="10" height="15" fill="#d92626"/>
         <rect x="65" y="${mastTop}" width="3.2" height="${213 - mastTop}" fill="#ffffff" opacity="0.28"/>
         <rect x="72" y="${mastTop}" width="3" height="${213 - mastTop}" fill="#000000" opacity="0.25"/>`;

    const headAndLamps = isSbl
      ? `
        <!-- 3-komorowa głowica SBL PKP Ie-1 (Z, P, C) — biały maszt, bez pasa świetlnego -->
        <rect x="47" y="34" width="46" height="84" rx="19" fill="#0a0e14" stroke="#e2e8f0" stroke-width="2.6"/>
        <rect x="51" y="38" width="38" height="76" rx="15" fill="url(#${uid}-head)" stroke="#334155" stroke-width="0.8"/>
        <circle cx="54" cy="49" r="0.9" fill="#64748b"/>
        <circle cx="86" cy="49" r="0.9" fill="#64748b"/>
        <circle cx="54" cy="103" r="0.9" fill="#64748b"/>
        <circle cx="86" cy="103" r="0.9" fill="#64748b"/>
        ${renderLamp(70, 54, 7.6, 'green', lamps.green || 'off', uid)}
        ${renderLamp(70, 76, 7.6, 'amber', lamps.amberTop || 'off', uid)}
        ${renderLamp(70, 98, 7.6, 'red', lamps.red || 'off', uid)}
      `
      : `
        <!-- 5-komorowa głowica stacyjna PKP Ie-1 (Z, P1, C, P2, B) -->
        <rect x="46" y="13" width="48" height="118" rx="18" fill="#0a0e14" stroke="#e2e8f0" stroke-width="2.6"/>
        <rect x="50" y="17" width="40" height="110" rx="14" fill="url(#${uid}-head)" stroke="#334155" stroke-width="0.8"/>
        <circle cx="53" cy="28" r="0.9" fill="#64748b"/>
        <circle cx="87" cy="28" r="0.9" fill="#64748b"/>
        <circle cx="53" cy="116" r="0.9" fill="#64748b"/>
        <circle cx="87" cy="116" r="0.9" fill="#64748b"/>
        ${renderLamp(70, 31, 6.9, 'green', lamps.green || 'off', uid)}
        ${renderLamp(70, 51, 6.9, 'amber', lamps.amberTop || 'off', uid)}
        ${renderLamp(70, 71, 6.9, 'red', lamps.red || 'off', uid)}
        ${renderLamp(70, 91, 6.9, 'amber', lamps.amberBottom || 'off', uid)}
        ${renderLamp(70, 111, 6.2, 'white', lamps.white || 'off', uid)}
      `;

    const greenStripActive = strip === 'green';
    const orangeStripActive = strip === 'orange';

    const stripBoxes = isSbl
      ? ''
      : `
        <g>
          <!-- Pas zielony (100 km/h) -->
          <rect x="49" y="136" width="42" height="13" rx="2.5" fill="#0b0f16" stroke="#3c4657" stroke-width="1"/>
          <rect x="54" y="140.2" width="32" height="4.6" rx="1.8" fill="#102519"/>
          ${
            greenStripActive
              ? `<rect x="52" y="138" width="36" height="9" rx="3" fill="#22f57c" opacity="0.4" filter="url(#${uid}-halo-sm)"/>
                 <rect x="54" y="140.2" width="32" height="4.6" rx="1.8" fill="#22f57c"/>
                 <rect x="56" y="141.3" width="28" height="2.2" rx="1" fill="#e9fff3"/>`
              : ''
          }
          <!-- Pas pomarańczowy (60 km/h) -->
          <rect x="49" y="152" width="42" height="13" rx="2.5" fill="#0b0f16" stroke="#3c4657" stroke-width="1"/>
          <rect x="54" y="156.2" width="32" height="4.6" rx="1.8" fill="#261a0a"/>
          ${
            orangeStripActive
              ? `<rect x="52" y="154" width="36" height="9" rx="3" fill="#ffb01f" opacity="0.42" filter="url(#${uid}-halo-sm)"/>
                 <rect x="54" y="156.2" width="32" height="4.6" rx="1.8" fill="#ffb01f"/>
                 <rect x="56" y="157.3" width="28" height="2.2" rx="1" fill="#fff8db"/>`
              : ''
          }
        </g>
      `;

    return `
      <svg class="pkp-semaphore-svg ${opts.large ? 'is-large' : ''}" viewBox="0 0 140 222" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Semafor ${aspect.code} ${displayLabel}">
        <defs>
          <linearGradient id="${uid}-sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#070d18"/>
            <stop offset="56%" stop-color="#111d30"/>
            <stop offset="86%" stop-color="#1d2c42"/>
            <stop offset="100%" stop-color="#151b24"/>
          </linearGradient>
          <linearGradient id="${uid}-head" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="#222933"/>
            <stop offset="40%" stop-color="#11161e"/>
            <stop offset="100%" stop-color="#070a0f"/>
          </linearGradient>
          <filter id="${uid}-halo" x="-120%" y="-120%" width="340%" height="340%">
            <feGaussianBlur stdDeviation="5.5"/>
          </filter>
          <filter id="${uid}-halo-sm" x="-80%" y="-80%" width="260%" height="260%">
            <feGaussianBlur stdDeviation="2.4"/>
          </filter>
        </defs>

        <!-- Tło imitujące nocne/zmierzchowe zdjęcie przy torze -->
        <rect x="0" y="0" width="140" height="222" rx="8" fill="url(#${uid}-sky)"/>
        <line x1="0" y1="194" x2="140" y2="194" stroke="#0c121a" stroke-width="2"/>
        <line x1="0" y1="68" x2="140" y2="54" stroke="#2c3e56" stroke-width="0.6" opacity="0.45"/>
        <line x1="0" y1="80" x2="140" y2="71" stroke="#2c3e56" stroke-width="0.5" opacity="0.35"/>
        <rect x="0" y="196" width="140" height="26" fill="#0d1117"/>
        <line x1="0" y1="201" x2="140" y2="201" stroke="#273244" stroke-width="1.4"/>
        <line x1="0" y1="210" x2="140" y2="210" stroke="#1e2736" stroke-width="0.9"/>
        <circle cx="20" cy="24" r="0.9" fill="#cbd5e1" opacity="0.35"/>
        <circle cx="116" cy="36" r="0.8" fill="#cbd5e1" opacity="0.28"/>
        <circle cx="104" cy="18" r="0.7" fill="#cbd5e1" opacity="0.22"/>
        <circle cx="31" cy="52" r="0.6" fill="#cbd5e1" opacity="0.25"/>

        <!-- Tylny wspornik i maszt -->
        <rect x="64" y="${isSbl ? 36 : 12}" width="12" height="${213 - (isSbl ? 36 : 12)}" fill="#18202c"/>
        ${mastMarkup}
        <rect x="56" y="213" width="28" height="9" rx="2" fill="#2c3440" stroke="#10151d" stroke-width="0.8"/>

        ${headAndLamps}
        ${stripBoxes}

        <!-- Wskaźnik prędkości (np. 130 km/h / W21) jeśli API zwraca nietypową prędkość -->
        ${
          aspect.speedPlate
            ? `
          <g>
            <rect x="97" y="42" width="34" height="26" rx="3.5" fill="#0c1118" stroke="#f59e0b" stroke-width="1.6"/>
            <text x="114" y="59" text-anchor="middle" fill="#fde047" font-family="JetBrains Mono, monospace" font-size="11.5" font-weight="800">${aspect.speedPlate}</text>
            <text x="114" y="65.5" text-anchor="middle" fill="#cbd5e1" font-family="Inter, sans-serif" font-size="5">km/h</text>
          </g>
        `
            : ''
        }

        <!-- Tabliczka z nazwą semafora -->
        ${
          displayLabel
            ? `
          <g>
            <rect x="40" y="${plateY}" width="60" height="16" rx="2.5" fill="#f1f5f9" stroke="#1e293b" stroke-width="1.4"/>
            <text x="70" y="${plateY + 11.4}" text-anchor="middle" fill="#0f172a" font-family="JetBrains Mono, monospace" font-size="${displayLabel.length > 7 ? '8.1' : '9.5'}" font-weight="800">${escapeSvg(displayLabel)}</text>
          </g>
        `
            : ''
        }

        <!-- Oznaczenie S2–S5 (niepewny kolor przy 32767 z API) -->
        ${
          aspect.isAmbiguousVmax
            ? `<rect x="94" y="6" width="40" height="13" rx="3" fill="rgba(245,158,11,0.22)" stroke="rgba(245,158,11,0.65)" stroke-width="0.7"/>
               <text x="114" y="15.2" text-anchor="middle" fill="#fde047" font-family="JetBrains Mono, monospace" font-size="6.4" font-weight="700">S2–S5</text>`
            : ''
        }

        <!-- Typ masztu -->
        <rect x="6" y="6" width="${isSbl ? 28 : 34}" height="13" rx="3" fill="rgba(15,23,42,0.75)" stroke="rgba(148,163,184,0.35)" stroke-width="0.6"/>
        <text x="${isSbl ? 20 : 23}" y="15.2" text-anchor="middle" fill="#cbd5e1" font-family="JetBrains Mono, monospace" font-size="6.8" font-weight="700">${isSbl ? 'SBL' : 'STAC'}</text>
      </svg>
    `;
  }

  window.PKPSignals = {
    resolveAspect,
    renderSemaphoreSVG,
    REFERENCE_ASPECTS,
  };
})();
