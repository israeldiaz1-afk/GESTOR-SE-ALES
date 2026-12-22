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

    node --expose-gc procesar.js <recorrido> [--salida carpeta] [--paso 0.125] [--fina 600] [--votos 3] [--hilos N]

`--fina 600` añade una rejilla de teselas de 600 px (el detector ve casi a resolución nativa:
más señales lejanas, unas 4 veces más lento). `--votos 3` identifica cada señal en 3 fotogramas
y solo da el código si la misma etiqueta sale en al menos 2. El servidor usa los dos por defecto
(se cambian en config.json: "fina", "votos", "paso"). Cada señal se identifica en cuanto sale de
la imagen y se suelta su memoria, así que la RAM no crece con la duración del vídeo (~0,7 GB).

`<recorrido>` es el vídeo descargado de la app (`recorrido_<id>.mp4`, con `recorrido_<id>_gps.json`
al lado) o una carpeta con los trozos `video-0000.mp4…` y `gps.json` tal como los guarda la app.

Deja en `<recorrido>_resultado/` un `resultados.json` (una entrada por señal: código si se
identificó, confianza, segundo del vídeo, caja, posición aproximada del vehículo) y los
recortes en `recortes/`. La posición es la del vehículo en el mejor fotograma, no la de la señal.

## Imagen insuficiente

Al terminar se mide cada recorte: lado de la señal (raíz de ancho × alto, en píxeles del vídeo) y
nitidez. Las que no llegan a 80 px o salen movidas quedan con `imagenInsuficiente: true` (filtro
«Imagen insuficiente» del panel), para volver a grabarlas. No se quita ninguna.

## Filtro de falsas detecciones

Después, un segundo filtro (`filtro.js`, modelos en `modelos/`) mira cada recorte y aparta los que no
parecen una señal: semáforos, ruedas, pilotos, cielo… Quedan en resultados.json con `apartada: true`
y en el grupo «Apartadas» del panel; al marcar una como «Correcta» vuelve a la lista. Las que tienen
etiqueta del modelo no se apartan nunca. En recorridos que no había visto apartó 190 de 290 falsas y
8 de 445 señales (22/12/2026). `--sin-filtro` lo desactiva; si los modelos no cargan, no aparta ninguna.
`node aplicar-filtro.js <datos> <id>…` lo pasa a recorridos ya procesados, sin reprocesar el vídeo.
Pesos preentrenados de timm (Apache 2.0). Se entrena fuera del PC.

## Servidor (subir desde el móvil u otro PC)

    node servidor.js [--datos \\synologyNAS\API\RoadSign] [--puerto 8787]

La primera vez crea `config.json` con un token aleatorio (y se puede fijar ahí `datos` y `puerto`).
Abre `http://localhost:8787/#t=<token>` o, desde fuera, la dirección de Tailscale del PC con
`#t=<token>` al final: el navegador guarda el token y la dirección se puede añadir a favoritos.
Desde esa página se suben el vídeo y su GPS (por trozos de 8 MB; si se corta, sigue donde se
quedó), se procesan en cola de uno en uno y se ven los resultados con sus recortes.

## Ficha de cada señal

Desde «Ver y revisar», cada recorte (o el enlace «ficha») abre la señal en su propia pestaña
(`/senal#r=<recorrido>&s=<señal>`). Muestra el recorte ampliable, el fotograma de origen con la
señal recuadrada (lo saca ffmpeg del vídeo la primera vez que se pide y lo guarda en
`resultados/<id>/fotogramas/`; vale también para recorridos ya procesados), la ortofoto PNOA del
IGN (WMS público, sin clave) con el trayecto, la posición del vehículo y la dirección aproximada en
la que se ve la señal, un enlace a Google Maps y la revisión: es señal / no / repetida / código,
estado Bien / Revisar / Mal y defectos (caída, girada, tapada, dañada, ilegible). Cada cambio se
guarda por separado, así que se pueden tener varias fichas y la lista abiertas a la vez.

La ficha consulta también INCA urbano (WFS público del inventario municipal,
`wms.incaurbano.com/zaragoza677_wms`): busca los soportes a menos de 60 m del vehículo, rodea en
su plano el que mejor encaja con la dirección en la que se ve la señal y muestra su id, tipo de
soporte y las señales que lleva (tipos internos de INCA). Se puede elegir otro soporte o marcar
«No está en INCA»; la elección se guarda en la revisión (`inca`). `"inca": false` en config.json
lo desactiva.

## Vigilante

`node vigilante.js [argumentos de servidor.js]` arranca el servidor y lo vigila: cada minuto
pregunta a `/salud` y, si no contesta tres veces seguidas, lo cierra (con el recorrido que esté
procesando, que vuelve a la cola) y lo arranca de nuevo. También lo rearranca si se cierra solo.
La tarea programada del PC debe lanzar `vigilante.js` en lugar de `servidor.js`.
