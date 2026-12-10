'use strict';
/* ═══════════════════════════════════════════════════════════
   CLASSMAPPER.JS — Traduce clases del modelo → catálogo oficial
   Mapeo 1:1 de las 55 etiquetas del modelo "Traffic Signs
   Detection Europe" a Catalog.MODEL_LABEL_TO_SIGN (catalog.js).
   signType es la clave única de catálogo (ej. "R-301_50" o
   "MODEL:forb_ahead"); la etiqueta original se conserva en modelLabel.
   ═══════════════════════════════════════════════════════════ */
const ClassMapper = (() => {

  const CATEGORY_COLOR = {
    velocidad:'red', prohibicion:'red', prioridad:'red',
    peligro:'yellow', obligacion:'blue', informacion:'blue',
    horizontal:'white', desconocido:'gray',
  };

  function map(detection) {
    const modelLabel = detection.label || '';
    const entry = Catalog.get(modelLabel);

    let signType, category, codigo = null, valor = null, etiqueta, revisar = false;
    if (entry) {
      signType = Catalog.keyFor(modelLabel);
      category = entry.categoria;
      codigo = entry.codigo; valor = entry.valor;
      etiqueta = entry.etiqueta; revisar = !!entry.revisar;
    } else {
      // Etiqueta que no está en el catálogo: sin código; categoría por prefijo
      category = _categoryFromPrefix(modelLabel);
      signType = modelLabel ? `MODEL:${modelLabel}` : 'UNKNOWN';
      etiqueta = modelLabel || 'Señal no identificada';
      revisar = true;
    }

    const color = CATEGORY_COLOR[category] || 'gray';
    return {
      ...detection,
      signType, category, color, dominantColor: color,
      codigo, valor, etiqueta, modelLabel, revisar,
    };
  }

  function _categoryFromPrefix(label) {
    const l = label.toLowerCase();
    if (l.startsWith('forb') && l.includes('speed')) return 'velocidad';
    if (l.startsWith('forb')) return 'prohibicion';
    if (l.startsWith('warn')) return 'peligro';
    if (l.startsWith('mand')) return 'obligacion';
    if (l.startsWith('info')) return 'informacion';
    if (l.startsWith('prio')) return 'prioridad';
    return 'desconocido';
  }

  return { map };
})();
