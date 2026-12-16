'use strict';
const APP_CONFIG = {
  version: '2.13.7',region:'ES',dbName:'roadsign_db',dbVersion:3,
  detection:{cocoConfidence:0.45,maxDetectionsPerFrame:8,videoFPS:6,nmsThreshold:0.4,minSignPixels:40},
  cocoSignClasses:['stop sign','traffic light','parking meter'],
  camera:{facingMode:'environment',idealWidth:1280,idealHeight:720},
  gps:{timeout:10000,maximumAge:5000,enableHighAccuracy:true},
  evaluation:{paramWeights:{visibilidad:0.15,retroreflectancia:0.15,legibilidad:0.13,
    estado_fisico:0.12,color_contraste:0.12,posicionamiento:0.10,
    cumplimiento_norma:0.10,limpieza:0.08,soporte:0.05}},
  learning:{minSamplesForAdjust:5,maxStoredEvents:2000},
  export:{csvSeparator:';'},
};

// Catálogo de la UI: se genera a partir de catalog.js (clave signType → datos),
// más las marcas viales (H_*) y la señal no identificada.
const SIGN_CATALOG = {
  ...Catalog.buildSignCatalog(),
  H_PASO:   {label:'Paso de peatones (marca)',   category:'horizontal',  icon:'〰️', color:'#06b6d4'},
  H_CENTRO: {label:'Línea eje calzada',          category:'horizontal',  icon:'〰️', color:'#06b6d4'},
  H_STOP:   {label:'Línea de detención',         category:'horizontal',  icon:'〰️', color:'#06b6d4'},
  UNKNOWN:  {label:'Señal no identificada',      category:'desconocido', icon:'❓', color:'#8899bb'},
};

const COCO_TO_SIGN = {'stop sign':'R-2','traffic light':'P-3','parking meter':'S-17'};
