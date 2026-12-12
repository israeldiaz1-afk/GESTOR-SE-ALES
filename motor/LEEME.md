# Motor de proceso en PC

Procesa en un PC los recorridos grabados con el móvil («Grabar recorrido»). Usa los mismos
scripts de la app (`js/`): detector rápido por teselas, seguimiento, filtro de luces,
identificación con la ventana de 640 y posición aproximada del vehículo por GPS.
No hay código duplicado: si cambia la app, cambia el motor.

## Requisitos (Windows)

- Node 20 o posterior
- ffmpeg y ffprobe en el PATH (`winget install Gyan.FFmpeg`)
- `npm install` dentro de esta carpeta (onnxruntime-node y @napi-rs/canvas, sin compilar)

## Uso

    node procesar.js <recorrido> [--salida carpeta] [--paso 0.125] [--hilos N]

`<recorrido>` es el vídeo descargado de la app (`recorrido_<id>.mp4`, con `recorrido_<id>_gps.json`
al lado) o una carpeta con los trozos `video-0000.mp4…` y `gps.json` tal como los guarda la app.

Deja en `<recorrido>_resultado/` un `resultados.json` (una entrada por señal: código si se
identificó, confianza, segundo del vídeo, caja, posición aproximada del vehículo) y los
recortes en `recortes/`. La posición es la del vehículo en el mejor fotograma, no la de la señal.
