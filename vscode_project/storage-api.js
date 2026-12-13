"use strict";
// ===========================================================================
// Capa de almacenamiento contra la API. Reemplaza localStorage.
//
// Expone exactamente la misma forma que usaba la app —
// window.storage.get / set / delete / list — así que los ~200 puntos de
// llamada en app.js siguen funcionando sin tocarlos.
//
// Debe cargarse ANTES de app.js.
// ===========================================================================
(function () {
  const API = "/api";

  // Caché en memoria. Evita ir a la red por cada get() dentro de un mismo
  // render (la app hace muchísimas lecturas repetidas al pintar tablas).
  // No persiste entre recargas a propósito: el servidor es la fuente de verdad.
  const cache = new Map();
  const versiones = new Map();

  let sesion = null;

  // La propiedad activa de un usuario master vive en localStorage (la
  // fija app.js vía setPropiedadActual, clave "gcw:propiedad-actual") — el
  // servidor solo la respeta si el rol es master (rutas-datos.js: propiedadDe),
  // así que mandarla de más para los demás roles es inofensivo. Sin esto
  // ningún master podía guardar nada: el servidor siempre respondía "Sin
  // propiedad asignada" porque el parámetro nunca viajaba.
  function propiedadActivaParaApi() {
    try {
      return localStorage.getItem("gcw:propiedad-actual") || "";
    } catch (e) {
      return "";
    }
  }

  // `sondeo: true` para las llamadas que solo PREGUNTAN si hay sesión. Sin esa
  // distinción, comprobar la sesión al cargar la página se interpretaría como
  // que la sesión se cayó, y en una página sin pantalla de login propia eso
  // provocaba un bucle infinito de recargas.
  async function pedir(ruta, opciones, sondeo) {
    // Si la ruta YA trae su propia "propiedad=" (ver get/list con
    // propiedadOverride, para "Mi información" de un master cuya ficha vive
    // en otra propiedad distinta a la que tiene activa) no se le pega la
    // activa encima — el servidor recibiría dos valores para el mismo
    // parámetro.
    const yaTienePropiedad = /[?&]propiedad=/.test(ruta);
    const propAct = propiedadActivaParaApi();
    const rutaConPropiedad = propAct && !yaTienePropiedad
      ? ruta + (ruta.includes("?") ? "&" : "?") + "propiedad=" + encodeURIComponent(propAct)
      : ruta;
    const res = await fetch(API + rutaConPropiedad, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...opciones,
    });

    if (res.status === 401) {
      if (!sondeo) manejarSesionCaida();
      const err = new Error("Sesión expirada");
      err.status = 401;
      throw err;
    }

    let cuerpo = null;
    const tipo = res.headers.get("content-type") || "";
    if (tipo.includes("application/json")) {
      cuerpo = await res.json().catch(() => null);
    }

    if (!res.ok) {
      const err = new Error((cuerpo && cuerpo.error) || "Error " + res.status);
      err.status = res.status;
      err.codigo = cuerpo && cuerpo.codigo;
      err.cuerpo = cuerpo;
      throw err;
    }
    return cuerpo;
  }

  let sesionCaidaAvisada = false;
  function manejarSesionCaida() {
    if (sesionCaidaAvisada) return;
    sesionCaidaAvisada = true;
    sesion = null;
    cache.clear();
    versiones.clear();
    if (typeof window.mostrarPantallaLogin === "function") {
      window.mostrarPantallaLogin("Tu sesión expiró. Vuelve a iniciar sesión.");
      return;
    }
    // Sin pantalla de login propia, se avisa sin recargar: una recarga
    // automática aquí puede convertirse en un bucle si la sesión sigue caída.
    console.warn("Sesión expirada y la página no tiene pantalla de login.");
    alert("Tu sesión expiró. Recarga la página para volver a iniciar sesión.");
  }

  // -------------------------------------------------------------------------
  // La API que consume app.js
  // -------------------------------------------------------------------------
  window.storage = {
    // Marca que app.js consulta para NO volver a scopear las claves por
    // propiedad: con la API eso lo hace el servidor desde la sesión, y
    // hacerlo dos veces produciría claves como prop_x::prop_x::contrato:1
    __esApi: true,

    async set(clave, valor) {
      const cuerpo = { valor: String(valor) };
      // Control de concurrencia: si otra persona modificó el registro desde
      // que lo leímos, el servidor responde 409 en vez de pisar su trabajo.
      if (versiones.has(clave)) cuerpo.version = versiones.get(clave);

      try {
        const r = await pedir("/datos/" + encodeURIComponent(clave), {
          method: "PUT",
          body: JSON.stringify(cuerpo),
        });
        cache.set(clave, String(valor));
        versiones.set(clave, r.version);
        return { key: clave, value: valor };
      } catch (e) {
        if (e.codigo === "conflicto_version") {
          // Reintento único tras releer: el caso normal es que la otra persona
          // editó un registro distinto del que el usuario tiene en pantalla.
          versiones.delete(clave);
          const r = await pedir("/datos/" + encodeURIComponent(clave), {
            method: "PUT",
            body: JSON.stringify({ valor: String(valor) }),
          });
          cache.set(clave, String(valor));
          versiones.set(clave, r.version);
          avisar("Otra persona había modificado este registro; se guardó tu versión.", false);
          return { key: clave, value: valor };
        }
        if (e.codigo === "solo_lectura") {
          avisar("Tu cuenta es de solo lectura: este cambio no se guardó.", false);
        } else {
          avisar("No se pudo guardar: " + e.message, false);
        }
        throw e;
      }
    },

    // `propiedadOverride`: SOLO para "Mi información" de un master cuya
    // propia ficha vive en una propiedad distinta a la que tiene activa
    // ahora mismo (ver construirHtmlMiInformacion en app.js). Con override,
    // nunca se lee ni se escribe la caché en memoria — esa caché no
    // distingue propiedad, y mezclar "mi ficha de otra propiedad" con los
    // datos de la propiedad activa sería un bug silencioso.
    async get(clave, _sinUsar, propiedadOverride) {
      if (!propiedadOverride && cache.has(clave)) return { key: clave, value: cache.get(clave) };
      try {
        const ruta = "/datos/" + encodeURIComponent(clave) +
          (propiedadOverride ? "?propiedad=" + encodeURIComponent(propiedadOverride) : "");
        const r = await pedir(ruta);
        if (!propiedadOverride) {
          cache.set(clave, r.valor);
          versiones.set(clave, r.version);
        }
        return { key: clave, value: r.valor };
      } catch (e) {
        // app.js espera una excepción cuando la clave no existe.
        if (e.status === 404) throw new Error("Key not found: " + clave);
        throw e;
      }
    },

    async delete(clave) {
      await pedir("/datos/" + encodeURIComponent(clave), { method: "DELETE" });
      cache.delete(clave);
      versiones.delete(clave);
      return { key: clave, deleted: true };
    },

    async list(prefijo, propiedadOverride) {
      const ruta = "/datos?prefijo=" + encodeURIComponent(prefijo || "") + "&valores=1" +
        (propiedadOverride ? "&propiedad=" + encodeURIComponent(propiedadOverride) : "");
      const r = await pedir(ruta);
      const claves = [];
      for (const item of r.items) {
        claves.push(item.clave);
        if (!propiedadOverride) {
          // Precargar los valores ahorra N peticiones: la app siempre hace
          // list() y acto seguido un get() por cada clave devuelta.
          cache.set(item.clave, item.valor);
          versiones.set(item.clave, item.version);
        }
      }
      return { keys: claves, prefix: prefijo };
    },

    // Fuerza relectura desde el servidor en la próxima consulta.
    invalidar(clave) {
      if (clave) {
        cache.delete(clave);
        versiones.delete(clave);
      } else {
        cache.clear();
        versiones.clear();
      }
    },
  };

  function avisar(texto, ok) {
    if (typeof window.statusMsg === "function") window.statusMsg(texto, ok);
    else console[ok ? "log" : "warn"](texto);
  }

  // -------------------------------------------------------------------------
  // Sesión, histórico y documentos congelados
  // -------------------------------------------------------------------------
  window.sdgApi = {
    async login(email, password) {
      const r = await fetch(API + "/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const cuerpo = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(cuerpo.error || "No se pudo iniciar sesión.");
      sesion = cuerpo.usuario;
      sesionCaidaAvisada = false;
      return sesion;
    },

    // Autorecuperación de clave para rol=empleado — sin sesión, verifica
    // identidad con cédula + fecha de nacimiento (ver /auth/autorecuperar-clave).
    async autorecuperarClave({ usuario, cedula, fechaNacimiento }) {
      const r = await fetch(API + "/auth/autorecuperar-clave", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usuario, cedula, fechaNacimiento }),
      });
      const cuerpo = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(cuerpo.error || "No se pudo recuperar la contraseña.");
      return cuerpo;
    },

    async logout() {
      try {
        await fetch(API + "/auth/logout", { method: "POST", credentials: "same-origin" });
      } catch (e) {
        /* si la red falla igual limpiamos del lado del navegador */
      }
      sesion = null;
      cache.clear();
      versiones.clear();
      location.reload();
    },

    // Master "ve el sistema como" otra cuenta real (ver /auth/impersonar en
    // rutas-auth.js) — manda siempre a index.html (la app de RRHH), nunca
    // recarga la página actual sin más: esto se puede disparar desde
    // empleador.html (el panel de usuarios, que es solo para master), y la
    // cuenta destino casi nunca tiene permiso de ver esa página.
    async impersonar(usuarioId) {
      const r = await pedir("/auth/impersonar", {
        method: "POST",
        body: JSON.stringify({ usuarioId }),
      });
      cache.clear();
      versiones.clear();
      location.href = "index.html";
      return r;
    },

    // Restaura la sesión real de master — mismo motivo de mandar a
    // index.html siempre, sin importar desde qué página se llame.
    async volverDeImpersonar() {
      const r = await pedir("/auth/volver-de-impersonar", { method: "POST" });
      cache.clear();
      versiones.clear();
      location.href = "index.html";
      return r;
    },

    async me() {
      try {
        const r = await pedir("/auth/me", undefined, true); // sondeo
        sesion = r.usuario;
        return r;
      } catch (e) {
        sesion = null;
        return null;
      }
    },

    sesionActual() {
      return sesion;
    },

    // "Mi información" (ver app.js): resuelve por cédula a cuál expediente
    // corresponde la cuenta que llama — master/gerente/jefatura también son
    // empleados, aunque el rol de su cuenta sea otro.
    async miInformacion() {
      return pedir("/auth/mi-informacion");
    },

    // jefatura y empleado son de solo lectura (jefatura con una excepción
    // puntual en horas extra, que el servidor resuelve aparte). Esto solo
    // sirve para ajustar la interfaz: el permiso real lo aplica el servidor
    // en cada petición.
    puedeEditar() {
      return sesion ? sesion.rol === "master" || sesion.rol === "gerente" : false;
    },

    esMaster() {
      return sesion ? sesion.rol === "master" : false;
    },

    // Solo tiene sentido en cuentas rol=consultor — el resto siempre da false.
    puedeFirmarContratos() {
      return sesion ? !!sesion.puedeFirmarContratos : false;
    },

    rol() {
      return sesion ? sesion.rol : null;
    },

    // true mientras un master está viendo el sistema como esta cuenta (ver
    // impersonar/volverDeImpersonar arriba) — para el aviso fijo en pantalla.
    estaImpersonando() {
      return !!(sesion && sesion.impersonando);
    },

    // Crea de una vez las cuentas de los empleados que ya tenían sus datos
    // completos desde antes de que existiera el alta automática (ver
    // "Estado de cuentas de acceso" en app.js).
    async backfillCuentasEmpleado() {
      return pedir("/datos/_backfill-cuentas-empleado", { method: "POST" });
    },

    async cambiarPassword(actual, nueva) {
      return pedir("/auth/password", {
        method: "POST",
        body: JSON.stringify({ actual, nueva }),
      });
    },

    async propiedades() {
      const r = await pedir("/auth/propiedades");
      return r.propiedades;
    },

    // Histórico de un documento, o actividad reciente si no se pasa clave.
    // `accion` (solo sin clave): filtra a un tipo de acción ("eliminar", etc.)
    // ANTES del límite — así `limite` cuenta solo esa acción, no cualquier
    // cambio (ver el mismo filtro aplicado en rutas-datos.js).
    async historial(clave, limite, accion, prefijo) {
      const p = new URLSearchParams();
      if (clave) p.set("clave", clave);
      if (limite) p.set("limite", String(limite));
      if (accion) p.set("accion", accion);
      if (prefijo) p.set("prefijo", prefijo);
      return pedir("/historial?" + p.toString());
    },

    // Congela un archivo generado. `blob` es lo que la app ya produce al
    // exportar; queda guardado con su hash SHA-256 y no se regenera nunca más.
    async congelarDocumento(blob, meta) {
      const base64 = await blobABase64(blob);
      return pedir("/documentos", {
        method: "POST",
        body: JSON.stringify({
          contenidoBase64: base64,
          mime: blob.type || "application/pdf",
          ...meta,
        }),
      });
    },

    async documentos(filtros) {
      const p = new URLSearchParams(filtros || {});
      const r = await pedir("/documentos?" + p.toString());
      return r.documentos;
    },

    urlDescarga(id) {
      return API + "/documentos/" + encodeURIComponent(id) + "/archivo";
    },

    urlDescargaFirmado(id) {
      return API + "/documentos/" + encodeURIComponent(id) + "/archivo-firmado";
    },

    async anularDocumento(id, motivo) {
      return pedir("/documentos/" + encodeURIComponent(id) + "/anular", {
        method: "PATCH",
        body: JSON.stringify({ motivo }),
      });
    },

    // Bandeja de firma de contratos — ver migrations/009_firma_contratos.sql.
    async enviarContratoAFirma(id) {
      return pedir("/documentos/" + encodeURIComponent(id) + "/enviar-firma", { method: "PATCH" });
    },
    // Pedido explícito del usuario (integridad legal): ya no basta con
    // confirmar sin archivo — hay que subir de regreso el PDF realmente
    // firmado (ver migrations/010_firma_contrato_pdf.sql).
    async firmarContrato(id, blob, nombreArchivo) {
      const base64 = await blobABase64(blob);
      return pedir("/documentos/" + encodeURIComponent(id) + "/firmar", {
        method: "PATCH",
        body: JSON.stringify({
          archivoBase64: base64,
          mime: blob.type || "application/pdf",
          nombreArchivo: nombreArchivo || "contrato_firmado.pdf",
        }),
      });
    },
    async rechazarContrato(id, motivo) {
      return pedir("/documentos/" + encodeURIComponent(id) + "/rechazar-firma", {
        method: "PATCH",
        body: JSON.stringify({ motivo }),
      });
    },

    // Reloj marcador (SmartPSS de Corcovado) — lectura directa de su base.
    // Las correcciones NO pasan por aquí: se guardan con window.storage
    // (reloj_anulacion:/reloj_manual:) como cualquier otro dato.
    reloj: {
      estado: () => pedir("/reloj/estado"),
      marcas: (desde, hasta) =>
        pedir("/reloj/marcas?desde=" + encodeURIComponent(desde) + "&hasta=" + encodeURIComponent(hasta))
          .then((r) => r.marcas),
      personas: () => pedir("/reloj/personas").then((r) => r.personas),
      // Portal del Colaborador: a diferencia de marcas() (bloqueada para el
      // rol empleado, ver rutas-reloj.js), esta trae solo las marcas propias
      // de quien tiene la sesión abierta.
      misMarcas: (desde, hasta) =>
        pedir("/reloj/mis-marcas?desde=" + encodeURIComponent(desde) + "&hasta=" + encodeURIComponent(hasta))
          .then((r) => r.marcas),
    },

    // Administración (solo master)
    usuarios: {
      listar: () => pedir("/auth/usuarios").then((r) => r.usuarios),
      crear: (datos) =>
        pedir("/auth/usuarios", { method: "POST", body: JSON.stringify(datos) }),
      actualizar: (id, cambios) =>
        pedir("/auth/usuarios/" + encodeURIComponent(id), {
          method: "PATCH",
          body: JSON.stringify(cambios),
        }),
      bitacora: (limite) =>
        pedir("/auth/bitacora?limite=" + (limite || 100)).then((r) => r.eventos),
      // Master y gerente (no jefatura): regenera la clave temporal de una
      // cuenta de empleado con la misma fórmula del alta automática.
      regenerarClaveEmpleado: (empleadoClave, propiedad) =>
        pedir("/auth/regenerar-clave-empleado", {
          method: "POST",
          body: JSON.stringify({ empleadoClave, propiedad }),
        }),
      // Qué expedientes ya tienen cuenta de acceso (para el reporte "Estado
      // de cuentas de acceso" en la pestaña Empleados).
      empleadosVinculados: () => pedir("/auth/empleados-vinculados").then((r) => r.claves),
    },
  };

  function blobABase64(blob) {
    return new Promise((resolve, reject) => {
      const lector = new FileReader();
      lector.onload = () => resolve(String(lector.result).split(",")[1] || "");
      lector.onerror = () => reject(new Error("No se pudo leer el archivo."));
      lector.readAsDataURL(blob);
    });
  }
})();
