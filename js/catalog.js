'use strict';
/* ═══════════════════════════════════════════════════════════
   CATALOG.JS — Catálogo oficial de señales (Reglamento General
   de Circulación, RD 518/2026 / catálogo consolidado del BOE).
   Mapea 1:1 cada etiqueta del modelo (models/labels.json) a una
   señal oficial: {codigo, valor, etiqueta, categoria, revisar}.

   - codigo: código oficial (R-301, P-18...) o null si no hay directo.
   - valor: valor numérico de la señal (velocidad, tonelaje) o null.
   - revisar: true si el código debe verificarse contra el catálogo
     consolidado del BOE de 17/06/2025.
   - variante: (solo R-400, R-401, R-403) sentido concreto; forma
     parte de la clave para no mezclar variantes del mismo código.
   ═══════════════════════════════════════════════════════════ */

const MODEL_LABEL_TO_SIGN = (() => {
  const vel = n => ({ codigo:'R-301', valor:n, etiqueta:`Velocidad máxima ${n} km/h`, categoria:'velocidad', revisar:false });
  const e = (codigo, etiqueta, categoria, revisar = false, extra = {}) =>
    ({ codigo, valor:null, etiqueta, categoria, revisar, ...extra });
  return {
    // ── Prohibición ──
    'forb_ahead':    e(null,    'Prohibido seguir recto (sin código directo)', 'prohibicion', true),
    'forb_left':     e('R-303', 'Giro a la izquierda prohibido', 'prohibicion'),
    'forb_right':    e('R-302', 'Giro a la derecha prohibido',   'prohibicion'),
    'forb_overtake': e('R-305', 'Adelantamiento prohibido',      'prohibicion'),
    'forb_speed_over_5':   vel(5),
    'forb_speed_over_10':  vel(10),
    'forb_speed_over_20':  vel(20),
    'forb_speed_over_30':  vel(30),
    'forb_speed_over_40':  vel(40),
    'forb_speed_over_50':  vel(50),
    'forb_speed_over_60':  vel(60),
    'forb_speed_over_70':  vel(70),
    'forb_speed_over_80':  vel(80),
    'forb_speed_over_90':  vel(90),
    'forb_speed_over_100': vel(100),
    'forb_speed_over_130': vel(130),
    'forb_stopping': e('R-307', 'Parada y estacionamiento prohibido', 'prohibicion'),
    'forb_trucks':   e('R-106', 'Entrada prohibida a vehículos de mercancías', 'prohibicion'),
    'forb_u_turn':   e('R-304', 'Media vuelta prohibida', 'prohibicion'),
    'forb_weight_over_3.5t': { codigo:'R-107', valor:3.5, etiqueta:'Entrada prohibida a mercancías de más de 3,5 t', categoria:'prohibicion', revisar:false },
    'forb_weight_over_7.5t': { codigo:'R-107', valor:7.5, etiqueta:'Entrada prohibida a mercancías de más de 7,5 t', categoria:'prohibicion', revisar:false },

    // ── Información ──
    'info_bus_station':     e('S-19', 'Parada de autobuses',                  'informacion'),
    'info_crosswalk':       e('S-13', 'Situación de un paso para peatones',   'informacion'),
    'info_highway':         e('S-1',  'Autopista',                            'informacion'),
    'info_one_way_traffic': e('S-11', 'Calzada de sentido único',             'informacion'),
    'info_parking':         e('S-17', 'Estacionamiento',                      'informacion'),
    'info_taxi_parking':    e('S-18', 'Lugar reservado para taxis',           'informacion'),

    // ── Obligación ──
    'mand_bike_lane':  e('R-407', 'Vía reservada para ciclos', 'obligacion'),
    'mand_left':       e('R-400', 'Sentido obligatorio (izquierda)', 'obligacion', true, { variante:'izquierda' }),
    'mand_right':      e('R-400', 'Sentido obligatorio (derecha)',   'obligacion', true, { variante:'derecha' }),
    'mand_straight':   e('R-400', 'Sentido obligatorio (recto)',     'obligacion', true, { variante:'recto' }),
    'mand_left_right':     e('R-403', 'Únicas direcciones permitidas (izquierda y derecha)', 'obligacion', true, { variante:'izquierda-derecha' }),
    'mand_straigh_left':   e('R-403', 'Únicas direcciones permitidas (recto e izquierda)',   'obligacion', true, { variante:'recto-izquierda' }),
    'mand_straight_right': e('R-403', 'Únicas direcciones permitidas (recto y derecha)',     'obligacion', true, { variante:'recto-derecha' }),
    'mand_pass_left':       e('R-401', 'Paso obligatorio por la izquierda', 'obligacion', true, { variante:'izquierda' }),
    'mand_pass_right':      e('R-401', 'Paso obligatorio por la derecha',   'obligacion', true, { variante:'derecha' }),
    'mand_pass_left_right': e('R-401', 'Paso obligatorio por ambos lados',  'obligacion', true, { variante:'ambos' }),
    'mand_roundabout': e('R-402', 'Intersección de sentido giratorio obligatorio', 'obligacion'),

    // ── Prioridad ──
    'prio_give_way':      e('R-1', 'Ceda el paso',                'prioridad'),
    'prio_stop':          e('R-2', 'Detención obligatoria (STOP)', 'prioridad', true),
    'prio_priority_road': e('R-3', 'Calzada con prioridad',        'prioridad'),

    // ── Peligro ──
    'warn_children':          e('P-21', 'Niños',     'peligro', true),
    'warn_construction':      e('P-18', 'Obras',     'peligro'),
    'warn_crosswalk':         e('P-20', 'Peatones',  'peligro', true),
    'warn_cyclists':          e('P-22', 'Ciclistas', 'peligro', true),
    'warn_domestic_animals':  e('P-23', 'Paso de animales domésticos', 'peligro'),
    'warn_other_dangers':     e('P-50', 'Otros peligros',              'peligro'),
    'warn_poor_road_surface': e('P-15', 'Perfil irregular',            'peligro'),
    'warn_roundabout':        e('P-4',  'Intersección con circulación giratoria', 'peligro'),
    'warn_slippery_road':     e('P-19', 'Pavimento deslizante',        'peligro'),
    'warn_speed_bumper':      e('P-15a','Resalto',                     'peligro'),
    'warn_traffic_light':     e('P-3',  'Semáforos',                   'peligro'),
    'warn_tram':              e('P-7',  'Cruce de tranvía',            'peligro'),
    'warn_two_way_traffic':   e('P-25', 'Circulación en los dos sentidos', 'peligro'),
    'warn_wild_animals':      e('P-24', 'Paso de animales en libertad', 'peligro'),
  };
})();

const Catalog = (() => {
  // Aspecto visual por categoría (icono y color para la UI)
  const CATEGORY_STYLE = {
    prioridad:   { icon:'🔺', color:'#ef4444' },
    prohibicion: { icon:'🚫', color:'#ef4444' },
    velocidad:   { icon:'🔴', color:'#ef4444' },
    peligro:     { icon:'⚠️', color:'#f59e0b' },
    obligacion:  { icon:'🟢', color:'#22c55e' },
    informacion: { icon:'🔵', color:'#3b82f6' },
    desconocido: { icon:'❓', color:'#8899bb' },
  };

  // Clave única de catálogo (signType) para una etiqueta del modelo:
  // código + valor/variante ("R-301_50", "R-400_izquierda") o "MODEL:<etiqueta>"
  function keyFor(modelLabel) {
    const m = MODEL_LABEL_TO_SIGN[modelLabel];
    if (!m) return null;
    if (m.codigo === null) return `MODEL:${modelLabel}`;
    if (m.valor !== null && m.valor !== undefined) return `${m.codigo}_${m.valor}`;
    if (m.variante) return `${m.codigo}_${m.variante}`;
    return m.codigo;
  }

  function get(modelLabel) { return MODEL_LABEL_TO_SIGN[modelLabel] || null; }

  // Genera SIGN_CATALOG: clave signType → {label, category, icon, color, codigo, valor}
  function buildSignCatalog() {
    const out = {};
    for (const lbl of Object.keys(MODEL_LABEL_TO_SIGN)) {
      const m = MODEL_LABEL_TO_SIGN[lbl];
      const st = CATEGORY_STYLE[m.categoria] || CATEGORY_STYLE.desconocido;
      out[keyFor(lbl)] = {
        label: m.etiqueta, category: m.categoria, icon: st.icon, color: st.color,
        codigo: m.codigo, valor: m.valor,
      };
    }
    return out;
  }

  return { MODEL_LABEL_TO_SIGN, CATEGORY_STYLE, keyFor, get, buildSignCatalog };
})();
