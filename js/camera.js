'use strict';
const Camera = (() => {
  let _stream = null;
  let _facingMode = 'environment';
  let _videoEl = null;

  // opts.uhd: pedir 4K (3840×2160) a 30 fps para grabar recorridos; si la cámara o el navegador
  // no lo dan, se queda con la mayor resolución que ofrezcan (lo dice track.getSettings())
  let _uhd = false;
  async function start(videoEl, opts = {}) {
    _videoEl = videoEl;
    _uhd = !!opts.uhd;
    await _startStream();
  }

  async function _startStream() {
    // BUG6 FIX: detener tracks del stream anterior sin borrar _videoEl
    if (_stream) {
      _stream.getTracks().forEach(t => t.stop());
      _stream = null;
    }

    const constraints = {
      video: {
        facingMode: { ideal: _facingMode },
        width:  { ideal: _uhd ? 3840 : 1920 },
        height: { ideal: _uhd ? 2160 : 1080 },
        ...(_uhd ? { frameRate: { ideal: 30 } } : {}),
      },
      audio: false,
    };

    try {
      _stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (_videoEl) {
        _videoEl.srcObject = _stream;
        // En iOS es necesario el atributo playsinline y llamar play()
        _videoEl.setAttribute('playsinline', '');
        _videoEl.setAttribute('muted', '');
        await _videoEl.play().catch(e => {
          // Autoplay puede fallar en algunos navegadores; ok si el vídeo arranca solo
          Logger.warn('Camera play():', e.message);
        });
      }
    } catch(e) {
      Logger.error('Camera getUserMedia:', e);
      // Mensaje específico según el error
      if (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError') {
        throw new Error('Permiso de cámara denegado. Ve a Ajustes del navegador y permite el acceso.');
      } else if (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError') {
        throw new Error('No se encontró cámara en este dispositivo.');
      } else if (e.name === 'NotReadableError') {
        throw new Error('La cámara está siendo usada por otra app. Ciérrala e inténtalo de nuevo.');
      } else {
        throw new Error(`Error de cámara: ${e.message}`);
      }
    }
  }

  // BUG6 FIX: flip no pierde _videoEl
  async function flip() {
    _facingMode = _facingMode === 'environment' ? 'user' : 'environment';
    await _startStream();
  }

  function stop() {
    if (_stream) {
      _stream.getTracks().forEach(t => t.stop());
      _stream = null;
    }
    // BUG6 FIX: NO borrar _videoEl — solo desconectar el stream
    if (_videoEl) {
      _videoEl.srcObject = null;
      _videoEl.load(); // resetear el elemento video
    }
  }

  function isActive() { return !!_stream; }
  function getFacingMode() { return _facingMode; }

  return { start, stop, flip, isActive, getFacingMode };
})();
