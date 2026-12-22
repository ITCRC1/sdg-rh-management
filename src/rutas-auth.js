"use strict";
// Rutas de sesión y administración de usuarios.

const express = require("express");
const { query } = require("./db");
const A = require("./auth");

const router = express.Router();

const CAMPOS_PUBLICOS = `id, email, nombre, cedula, puesto, propiedad_id, rol,
  activo, debe_cambiar_password, creado_en, ultimo_acceso, desactivado_en, empleado_clave,
  puede_firmar_contratos, solo_ver_horarios`;

function aUsuario(r) {
  return {
    id: r.id,
    email: r.email,
    nombre: r.nombre,
    cedula: r.cedula,
    puesto: r.puesto,
    propiedadId: r.propiedad_id,
    rol: r.rol,
    activo: r.activo,
    debeCambiarPassword: r.debe_cambiar_password,
    creadoEn: r.creado_en,
    ultimoAcceso: r.ultimo_acceso,
    desactivadoEn: r.desactivado_en,
    empleadoClave: r.empleado_clave,
    puedeFirmarContratos: r.puede_firmar_contratos,
    soloVerHorarios: r.solo_ver_horarios,
  };
}

// --------------------------------------------------------------------------
// POST /api/auth/login
// --------------------------------------------------------------------------
router.post("/login", async (req, res, next) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  const ip = A.ipDe(req);
  const ua = req.headers["user-agent"];

  // Mensaje único para credenciales malas: no revela si el correo existe.
  const generico = "Correo o contraseña incorrectos.";

  try {
    if (!email || !password) {
      return res.status(400).json({ error: "Completa correo y contraseña." });
    }

    const { rows } = await query(
      `SELECT id, email, nombre, password_hash, activo, rol, propiedad_id,
              debe_cambiar_password, bloqueado_hasta, puede_firmar_contratos, solo_ver_horarios
         FROM usuarios WHERE lower(email) = $1`,
      [email]
    );
    const u = rows[0];

    if (!u) {
      await A.registrarAcceso({ email, evento: "login", exito: false, detalle: "usuario inexistente", ip, userAgent: ua });
      return res.status(401).json({ error: generico });
    }

    if (!A.verificarPassword(password, u.password_hash)) {
      await A.marcarIntentoFallido(u.id);
      await A.registrarAcceso({ email, usuarioId: u.id, evento: "login", exito: false, detalle: "contraseña incorrecta", ip, userAgent: ua });
      return res.status(401).json({ error: generico });
    }

    // Se valida DESPUÉS de la contraseña: así una cuenta desactivada no se
    // distingue de una inexistente para quien no sabe la contraseña.
    if (!u.activo) {
      await A.registrarAcceso({ email, usuarioId: u.id, evento: "login", exito: false, detalle: "cuenta desactivada", ip, userAgent: ua });
      return res.status(403).json({ error: "Esta cuenta está desactivada. Contacta al administrador." });
    }

    await A.limpiarIntentos(u.id);
    const { token, expira } = await A.crearSesion(u.id, ip, ua);
    A.ponerCookie(res, token, expira);
    await A.registrarAcceso({ email, usuarioId: u.id, evento: "login", exito: true, ip, userAgent: ua });

    res.json({
      usuario: {
        id: u.id, email: u.email, nombre: u.nombre, rol: u.rol,
        propiedadId: u.propiedad_id, debeCambiarPassword: u.debe_cambiar_password,
        puedeFirmarContratos: u.puede_firmar_contratos,
        soloVerHorarios: u.solo_ver_horarios,
      },
    });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// POST /api/auth/autorecuperar-clave — la propia persona se resetea la
// clave SOLA (sin pasar por otro humano), verificando identidad con dos
// datos de su propia ficha que no son públicos: cédula y fecha de
// nacimiento. Pensado para que RRHH/un master no tenga que estar reseteando
// manualmente cada olvido — sobre todo para jefatura/gerente, que entran
// cada tanto (a aprobar algo) y para cuando vuelven ya se olvidaron la clave.
//
// Deliberadamente NO revela, ante un dato que no coincide, cuál de los tres
// (usuario/cédula/fecha) fue el que falló — mismo criterio que /login.
// Aplica a empleado, jefatura, gerente y master (consultor queda afuera a
// propósito: esas cuentas son pocas y de perfil técnico, no les hace falta).
// Para rol=empleado el expediente ya está vinculado (usuarios.empleado_clave,
// ver asegurarCuentaEmpleado); para los otros tres roles no hay ese vínculo
// guardado, así que se resuelve por cédula contra cat_empleado — mismo
// criterio que /mi-informacion (gerente/jefatura: dentro de su propia
// propiedad; master: cualquiera, puede trabajar con todas).
// --------------------------------------------------------------------------
router.post("/autorecuperar-clave", async (req, res, next) => {
  const email = String(req.body?.usuario || "").trim().toLowerCase();
  const cedulaInput = String(req.body?.cedula || "").replace(/\D/g, "");
  const fechaInput = String(req.body?.fechaNacimiento || "").trim(); // "AAAA-MM-DD"
  const ip = A.ipDe(req);
  const ua = req.headers["user-agent"];
  const generico = "No encontramos una cuenta con esos datos. Revisa el usuario, la cédula y la fecha de nacimiento.";

  try {
    if (!email || !cedulaInput || !fechaInput) {
      return res.status(400).json({ error: "Completa usuario, cédula y fecha de nacimiento." });
    }

    const { rows } = await query(
      `SELECT id, email, propiedad_id, empleado_clave, activo, rol, cedula FROM usuarios
        WHERE lower(email) = $1 AND rol IN ('empleado', 'jefatura', 'gerente', 'master')`,
      [email]
    );
    const u = rows[0];
    if (!u || !u.activo) {
      await A.registrarAcceso({ email, evento: "clave_olvidada", exito: false, detalle: "cuenta inexistente o inactiva", ip, userAgent: ua });
      return res.status(401).json({ error: generico });
    }

    let empleadoClave = u.empleado_clave;
    let propiedadFicha = u.propiedad_id;

    if (u.rol !== "empleado") {
      const cedulaCuenta = String(u.cedula || "").replace(/\D/g, "");
      if (!cedulaCuenta || cedulaCuenta !== cedulaInput) {
        await A.marcarIntentoFallido(u.id);
        await A.registrarAcceso({ email, usuarioId: u.id, evento: "clave_olvidada", exito: false, detalle: "cédula no coincide", ip, userAgent: ua });
        return res.status(401).json({ error: generico });
      }
      const params = [cedulaInput];
      let filtroPropiedad = "";
      if (u.rol !== "master") {
        params.push(u.propiedad_id);
        filtroPropiedad = "AND propiedad_id = $2";
      }
      const ficha = await query(
        `SELECT clave, propiedad_id FROM documentos
          WHERE tipo = 'cat_empleado' AND eliminado_en IS NULL
            AND regexp_replace(valor_json->>'IDENTIFICACION_EMP', '\\D', '', 'g') = $1
            ${filtroPropiedad}
          LIMIT 1`,
        params
      );
      if (!ficha.rows[0]) {
        await A.registrarAcceso({ email, usuarioId: u.id, evento: "clave_olvidada", exito: false, detalle: "sin expediente vinculado", ip, userAgent: ua });
        return res.status(401).json({ error: generico });
      }
      empleadoClave = ficha.rows[0].clave;
      propiedadFicha = ficha.rows[0].propiedad_id;
    }

    if (!empleadoClave) {
      await A.registrarAcceso({ email, usuarioId: u.id, evento: "clave_olvidada", exito: false, detalle: "cuenta sin expediente vinculado", ip, userAgent: ua });
      return res.status(401).json({ error: generico });
    }

    const emp = await query(
      "SELECT valor FROM documentos WHERE propiedad_id = $1 AND clave = $2 AND eliminado_en IS NULL",
      [propiedadFicha, empleadoClave]
    );
    let datos = {};
    try {
      datos = JSON.parse(emp.rows[0]?.valor || "{}");
    } catch (e) {
      datos = {};
    }

    const cedulaFicha = String(datos.IDENTIFICACION_EMP || "").replace(/\D/g, "");
    const fechaFicha = A.fechaEmpleadoAIso(datos.FECHA_NACIMIENTO_EMP);

    if (!cedulaFicha || cedulaFicha !== cedulaInput || !fechaFicha || fechaFicha !== fechaInput) {
      await A.marcarIntentoFallido(u.id);
      await A.registrarAcceso({ email, usuarioId: u.id, evento: "clave_olvidada", exito: false, detalle: "cédula o fecha de nacimiento no coinciden", ip, userAgent: ua });
      return res.status(401).json({ error: generico });
    }

    const numeroEmpleado = String(datos.NUMERO_EMPLEADO || "").trim();
    if (!numeroEmpleado) {
      return res.status(400).json({ error: "Tu expediente no tiene número de empleado todavía — pídele a RRHH que te lo complete." });
    }

    const claveTemporal = A.generarClaveTemporalEmpleado(numeroEmpleado);
    await query(
      "UPDATE usuarios SET password_hash = $2, debe_cambiar_password = true WHERE id = $1",
      [u.id, A.hashPassword(claveTemporal)]
    );
    await A.revocarSesionesDe(u.id);
    await A.limpiarIntentos(u.id);
    await A.registrarAcceso({ email, usuarioId: u.id, evento: "clave_olvidada", exito: true, ip, userAgent: ua });

    res.json({ claveTemporal });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// POST /api/auth/logout · GET /api/auth/me
// --------------------------------------------------------------------------
router.post("/logout", async (req, res, next) => {
  try {
    const token = A.leerCookie(req, A.COOKIE);
    const sesion = await A.buscarSesion(token);
    await A.revocarSesion(token);
    A.borrarCookie(res);
    if (sesion) {
      await A.registrarAcceso({
        email: sesion.email, usuarioId: sesion.id, evento: "logout",
        exito: true, ip: A.ipDe(req), userAgent: req.headers["user-agent"],
      });
    }
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

router.get("/me", A.requiereSesion, async (req, res, next) => {
  try {
    const { rows } = await query(
      "SELECT p.id, p.nombre FROM propiedades p WHERE p.id = $1",
      [req.usuario.propiedadId]
    );
    res.json({ usuario: req.usuario, propiedad: rows[0] || null });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// POST /api/auth/impersonar · POST /api/auth/volver-de-impersonar
//
// Un master puede "ver el sistema como" otra cuenta real (jefatura, gerente,
// empleado) para probar qué le llega de verdad — sin pedirle la contraseña a
// nadie ni fingir el rol solo en la pantalla (eso no serviría: los permisos
// los decide el servidor según la sesión, no el cliente). Técnicamente es
// cambiar la cookie principal a una sesión nueva de la cuenta destino,
// guardando el token real de master en una segunda cookie para restaurarlo
// después — la sesión de master sigue viva en todo momento, nunca se cierra.
// --------------------------------------------------------------------------
router.post("/impersonar", A.requiereSesion, async (req, res, next) => {
  try {
    if (req.usuario.rol !== "master") {
      return res.status(403).json({ error: "Esto es exclusivo de cuentas master." });
    }
    if (req.usuario.impersonando) {
      return res.status(400).json({ error: "Volvé a tu cuenta antes de ver otra." });
    }
    const destinoId = req.body?.usuarioId;
    if (!destinoId) return res.status(400).json({ error: "Falta indicar qué cuenta ver." });
    if (String(destinoId) === String(req.usuario.id)) {
      return res.status(400).json({ error: "Ya es tu propia cuenta." });
    }

    const { rows } = await query(
      `SELECT id, email, nombre, rol, activo FROM usuarios WHERE id = $1`,
      [destinoId]
    );
    const destino = rows[0];
    if (!destino) return res.status(404).json({ error: "Esa cuenta ya no existe." });
    if (!destino.activo) return res.status(400).json({ error: "Esa cuenta está desactivada." });

    const ip = A.ipDe(req);
    const ua = req.headers["user-agent"];
    const tokenMaster = req.sesionToken;
    const { token, expira } = await A.crearSesion(destino.id, ip, ua);

    A.ponerVariasCookies(res, [
      A.construirCookie(A.COOKIE, token, expira),
      A.construirCookie(A.COOKIE_VOLVER, tokenMaster, expira),
    ]);

    await A.registrarAcceso({
      email: destino.email, usuarioId: destino.id, evento: "impersonar", exito: true,
      detalle: `visto por ${req.usuario.email}`, ip, userAgent: ua,
    });

    res.json({ usuario: { id: destino.id, email: destino.email, nombre: destino.nombre, rol: destino.rol } });
  } catch (e) {
    next(e);
  }
});

router.post("/volver-de-impersonar", async (req, res, next) => {
  try {
    const tokenVolver = A.leerCookie(req, A.COOKIE_VOLVER);
    if (!tokenVolver) return res.status(400).json({ error: "No hay una sesión a la que volver." });

    const sesionReal = await A.buscarSesion(tokenVolver);
    if (!sesionReal) {
      A.ponerVariasCookies(res, [A.construirCookieBorrada(A.COOKIE), A.construirCookieBorrada(A.COOKIE_VOLVER)]);
      return res.status(401).json({ error: "Tu sesión original ya expiró — volvé a iniciar sesión." });
    }

    // La sesión de impersonación era de un solo uso — se revoca al salir,
    // no debe quedar viva ni reutilizable.
    const tokenImpersonado = A.leerCookie(req, A.COOKIE);
    if (tokenImpersonado) await A.revocarSesion(tokenImpersonado);

    A.ponerVariasCookies(res, [
      A.construirCookie(A.COOKIE, tokenVolver, sesionReal.expira_en),
      A.construirCookieBorrada(A.COOKIE_VOLVER),
    ]);

    res.json({ usuario: { id: sesionReal.id, email: sesionReal.email, nombre: sesionReal.nombre, rol: sesionReal.rol } });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// GET /api/auth/mi-informacion — "¿cuál es MI PROPIO expediente?"
//
// Master, gerente y jefatura también son personas empleadas — esto resuelve
// automáticamente, por cédula, a cuál cat_empleado:<key> corresponde la
// cuenta que llama, para que "Mi información" (ver app.js) pueda mostrárselo
// de solo lectura sin tener que buscarse a sí mismos en Expedientes. No hace
// falta vincular nada a mano: en cuanto la cédula de la cuenta coincida con
// la de un expediente, esto empieza a funcionar solo.
// --------------------------------------------------------------------------
router.get("/mi-informacion", A.requiereSesion, A.exigeCambioPassword, async (req, res, next) => {
  try {
    if (req.usuario.rol === "empleado") {
      // Ya lo tiene resuelto desde el alta automática (rutas-datos.js) —
      // sin necesidad de buscar nada.
      return res.json({ clave: req.usuario.empleadoClave || null, propiedadId: req.usuario.propiedadId });
    }

    const cedula = String(req.usuario.cedula || "").trim();
    if (!cedula) return res.json({ clave: null, propiedadId: null, motivo: "sin_cedula" });

    const cedulaLimpia = cedula.replace(/\D/g, "");
    const params = [cedulaLimpia];
    let filtroPropiedad = "";
    // gerente/jefatura: su propia propiedad fija. master/consultor
    // (normalmente sin propiedad fija): busca en cualquiera, puede trabajar
    // con todas.
    if (req.usuario.rol !== "master" && req.usuario.rol !== "consultor") {
      params.push(req.usuario.propiedadId);
      filtroPropiedad = "AND propiedad_id = $2";
    }

    const { rows } = await query(
      `SELECT clave, propiedad_id FROM documentos
        WHERE tipo = 'cat_empleado' AND eliminado_en IS NULL
          AND regexp_replace(valor_json->>'IDENTIFICACION_EMP', '\\D', '', 'g') = $1
          ${filtroPropiedad}
        LIMIT 1`,
      params
    );
    const fila = rows[0];
    res.json({
      clave: fila ? fila.clave : null,
      propiedadId: fila ? fila.propiedad_id : null,
      motivo: fila ? null : "sin_expediente",
    });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// POST /api/auth/regenerar-clave-empleado — "se me olvidó/perdí la clave
// temporal que le di al empleado".
//
// Solo para cuentas rol=empleado (nunca para master/gerente/jefatura — para
// esas cuentas sigue usándose el "Resetear" normal en el panel de Empleador,
// que sí exige elegir la clave a mano). Recalcula la MISMA fórmula
// determinística del alta automática (usuario + número de empleado) — no
// hace falta leer ni guardar la clave en ningún lado, se recalcula.
// --------------------------------------------------------------------------
router.post("/regenerar-clave-empleado", A.requiereSesion, A.requiereEscritura, async (req, res, next) => {
  try {
    const propiedad = (req.body?.propiedad && (req.usuario.rol === "master" || req.usuario.rol === "consultor"))
      ? String(req.body.propiedad)
      : req.usuario.propiedadId;
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });

    const empleadoClave = String(req.body?.empleadoClave || "");
    if (!empleadoClave.startsWith("cat_empleado:")) {
      return res.status(400).json({ error: "Clave de empleado inválida." });
    }

    const emp = await query(
      "SELECT valor FROM documentos WHERE propiedad_id = $1 AND clave = $2 AND eliminado_en IS NULL",
      [propiedad, empleadoClave]
    );
    if (!emp.rows[0]) return res.status(404).json({ error: "El expediente ya no existe." });
    let datos;
    try {
      datos = JSON.parse(emp.rows[0].valor);
    } catch (e) {
      datos = {};
    }

    // No solo busca la cuenta — la crea o la reconecta si estaba huérfana
    // (misma cédula apuntando a una clave vieja), y si de verdad no se puede
    // dice exactamente qué dato falta o quién más tiene esa cédula, en vez
    // del mensaje genérico de antes.
    const r = await A.asegurarCuentaEmpleado(propiedad, empleadoClave, datos, req.usuario.id);
    if (!r.id) {
      if (r.motivo === "cedula_en_otra_cuenta") {
        return res.status(409).json({
          error: `Esta cédula ya está en uso por otra cuenta (${r.rol}): ${r.email}. Si es la misma persona, corrige la cédula duplicada antes de continuar.`,
        });
      }
      return res.status(400).json({
        error: `Faltan datos en el expediente para crear la cuenta: ${r.faltan.join(", ")}.`,
      });
    }

    const numeroEmpleado = String(datos.NUMERO_EMPLEADO || "").trim();
    const claveTemporal = A.generarClaveTemporalEmpleado(numeroEmpleado);
    const u = await query("SELECT email FROM usuarios WHERE id = $1", [r.id]);
    await query(
      "UPDATE usuarios SET password_hash = $2, debe_cambiar_password = true WHERE id = $1",
      [r.id, A.hashPassword(claveTemporal)]
    );
    await A.revocarSesionesDe(r.id);

    res.json({ usuario: u.rows[0].email, claveTemporal });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// GET /api/auth/empleados-vinculados — qué expedientes YA tienen cuenta de
// acceso, para el reporte "Estado de cuentas de acceso" (ver
// mostrarModalEstadoCuentas en app.js). Solo las claves, nada de correos ni
// otros datos de la cuenta — es lo mínimo que necesita ese reporte.
// --------------------------------------------------------------------------
router.get("/empleados-vinculados", A.requiereSesion, A.requiereEscritura, async (req, res, next) => {
  try {
    const propiedad = (req.query.propiedad && (req.usuario.rol === "master" || req.usuario.rol === "consultor"))
      ? String(req.query.propiedad)
      : req.usuario.propiedadId;
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });

    const { rows } = await query(
      "SELECT empleado_clave FROM usuarios WHERE propiedad_id = $1 AND rol = 'empleado' AND empleado_clave IS NOT NULL",
      [propiedad]
    );
    res.json({ claves: rows.map((r) => r.empleado_clave) });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// POST /api/auth/password — cambiar la propia contraseña
// --------------------------------------------------------------------------
router.post("/password", A.requiereSesion, async (req, res, next) => {
  try {
    const actual = String(req.body?.actual || "");
    const nueva = String(req.body?.nueva || "");

    const problema = A.validarPassword(nueva);
    if (problema) return res.status(400).json({ error: problema });
    if (actual === nueva) {
      return res.status(400).json({ error: "La nueva contraseña debe ser distinta de la actual." });
    }

    const { rows } = await query("SELECT password_hash FROM usuarios WHERE id = $1", [req.usuario.id]);
    if (!rows[0] || !A.verificarPassword(actual, rows[0].password_hash)) {
      return res.status(401).json({ error: "La contraseña actual no es correcta." });
    }

    await query(
      `UPDATE usuarios SET password_hash = $2, debe_cambiar_password = false WHERE id = $1`,
      [req.usuario.id, A.hashPassword(nueva)]
    );

    // Cerrar las demás sesiones: si la contraseña se cambió por sospecha de
    // filtración, dejar sesiones vivas anularía el propósito.
    await A.revocarSesionesDe(req.usuario.id);
    const { token, expira } = await A.crearSesion(req.usuario.id, req.usuario.ip, req.headers["user-agent"]);
    A.ponerCookie(res, token, expira);

    await A.registrarAcceso({
      email: req.usuario.email, usuarioId: req.usuario.id,
      evento: "cambio_password", exito: true, ip: req.usuario.ip,
      userAgent: req.headers["user-agent"],
    });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

// ==========================================================================
// Administración de usuarios (solo master)
// ==========================================================================
router.get("/usuarios", A.requiereSesion, A.requiereAdmin, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT ${CAMPOS_PUBLICOS} FROM usuarios ORDER BY activo DESC, nombre`
    );
    res.json({ usuarios: rows.map(aUsuario) });
  } catch (e) {
    next(e);
  }
});

router.post("/usuarios", A.requiereSesion, A.requiereAdmin, async (req, res, next) => {
  try {
    const b = req.body || {};
    const email = String(b.email || "").trim().toLowerCase();
    const nombre = String(b.nombre || "").trim();
    const rol = String(b.rol || "");
    const propiedadId = b.propiedadId ? String(b.propiedadId) : null;
    const password = String(b.password || "");

    // Las cuentas de empleado usan como "correo" el usuario autogenerado
    // (ej. "MVargas", sin @) — no tiene sentido exigirle forma de correo.
    if (rol !== "empleado" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Correo inválido." });
    }
    if (rol === "empleado" && !email) {
      return res.status(400).json({ error: "El usuario de acceso es obligatorio." });
    }
    if (!nombre) return res.status(400).json({ error: "El nombre es obligatorio." });
    if (!A.rolValido(rol)) {
      return res.status(400).json({ error: "Rol inválido. Debe ser master, gerente, jefatura, empleado o consultor." });
    }
    if (rol !== "master" && rol !== "consultor" && !propiedadId) {
      return res.status(400).json({ error: "Gerentes, jefaturas y empleados deben tener una propiedad asignada." });
    }
    if (rol === "jefatura" && !String(b.puesto || "").trim()) {
      return res.status(400).json({
        error: "Las cuentas de jefatura necesitan el departamento que lideran (el mismo departamento que el puesto de sus subalternos en el catálogo de Puestos), para saber a quién le aprueban horas.",
      });
    }
    if (rol === "empleado" && !String(b.cedula || "").trim()) {
      return res.status(400).json({
        error: "Las cuentas de empleado necesitan la cédula del trabajador, para saber a cuál expediente pertenecen.",
      });
    }
    const problema = A.validarPassword(password);
    if (problema) return res.status(400).json({ error: problema });

    if (propiedadId) {
      const p = await query("SELECT 1 FROM propiedades WHERE id = $1", [propiedadId]);
      if (!p.rows[0]) return res.status(400).json({ error: "La propiedad no existe." });
    }

    // Una misma cédula no debería tener dos cuentas activas a la vez: evita
    // altas duplicadas por error (ej. crear de nuevo a alguien que ya tiene
    // cuenta) que después chocan en horas extra, aprobaciones o expedientes.
    const cedula = String(b.cedula || "").trim();
    if (cedula) {
      const dup = await query(
        "SELECT email, rol, propiedad_id FROM usuarios WHERE cedula = $1 AND activo = true",
        [cedula]
      );
      if (dup.rows[0]) {
        return res.status(409).json({
          error: `Ya existe una cuenta activa con esa cédula (${dup.rows[0].email}, rol ${dup.rows[0].rol}). Edita esa cuenta en vez de crear una nueva.`,
        });
      }
    }

    // Solo tiene sentido en cuentas consultor (ej. el contador jefe) — en
    // cualquier otro rol se ignora el valor recibido y queda en false.
    const puedeFirmarContratos = rol === "consultor" ? !!b.puedeFirmarContratos : false;
    // Recortado: para jefatura este campo se compara con === contra
    // DEPARTAMENTO_MINISTERIO del puesto de cada empleado (ver
    // horaExtraPerteneceAEquipo) — un espacio de más lo dejaría sin poder
    // ver a nadie de su equipo, sin ningún error visible.
    const puestoFinal = b.puesto ? String(b.puesto).trim() : null;

    const { rows } = await query(
      `INSERT INTO usuarios (email, nombre, cedula, puesto, propiedad_id, rol,
                             password_hash, creado_por, debe_cambiar_password, empleado_clave,
                             puede_firmar_contratos)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10)
       RETURNING ${CAMPOS_PUBLICOS}`,
      [email, nombre, b.cedula || null, puestoFinal, propiedadId, rol,
       A.hashPassword(password), req.usuario.id, b.empleadoClave || null, puedeFirmarContratos]
    );

    await A.registrarAcceso({
      email: req.usuario.email, usuarioId: req.usuario.id, evento: "crear_usuario",
      exito: true, detalle: "creó " + email, ip: req.usuario.ip,
    });
    res.status(201).json({ usuario: aUsuario(rows[0]) });
  } catch (e) {
    if (e.code === "23505") {
      return res.status(409).json({ error: "Ya existe un usuario con ese correo." });
    }
    next(e);
  }
});

router.patch("/usuarios/:id", A.requiereSesion, A.requiereAdmin, async (req, res, next) => {
  try {
    const b = req.body || {};
    const id = req.params.id;

    if (id === req.usuario.id && b.activo === false) {
      return res.status(400).json({ error: "No puedes desactivar tu propia cuenta." });
    }
    if (id === req.usuario.id && b.rol && b.rol !== "master") {
      return res.status(400).json({ error: "No puedes quitarte a ti mismo el rol de master." });
    }
    if (b.rol !== undefined && !A.rolValido(String(b.rol))) {
      return res.status(400).json({ error: "Rol inválido. Debe ser master, gerente, jefatura, empleado o consultor." });
    }
    if (b.rol === "jefatura"){
      // El puesto puede venir en este mismo PATCH o ya estar guardado de antes
      // (ej. si ya era jefatura y solo se le cambia otra cosa) — solo falta si
      // ninguno de los dos existe.
      let puestoFinal = b.puesto !== undefined ? String(b.puesto || "").trim() : null;
      if (puestoFinal === null) {
        const actual = await query("SELECT puesto FROM usuarios WHERE id = $1", [id]);
        puestoFinal = (actual.rows[0]?.puesto || "").trim();
      }
      if (!puestoFinal) {
        return res.status(400).json({
          error: "Las cuentas de jefatura necesitan el departamento que lideran (el mismo departamento que el puesto de sus subalternos en el catálogo de Puestos), para saber a quién le aprueban horas.",
        });
      }
    }

    // Misma protección que al crear: si esta edición deja a la cuenta con
    // una cédula puesta (directo, o porque se está reactivando y ya la
    // tenía) y esa cédula ya la tiene otra cuenta activa, no lo permitas.
    if (b.cedula !== undefined || b.activo === true) {
      const cedulaFinal = b.cedula !== undefined
        ? String(b.cedula || "").trim()
        : (await query("SELECT cedula FROM usuarios WHERE id = $1", [id])).rows[0]?.cedula || "";
      if (cedulaFinal) {
        const dup = await query(
          "SELECT email, rol FROM usuarios WHERE cedula = $1 AND activo = true AND id <> $2",
          [cedulaFinal, id]
        );
        if (dup.rows[0]) {
          return res.status(409).json({
            error: `Ya existe una cuenta activa con esa cédula (${dup.rows[0].email}, rol ${dup.rows[0].rol}).`,
          });
        }
      }
    }

    // Renombrar el usuario de acceso (ej. corregir "RNunez" a "RAzofeifa"
    // cuando la cuenta se creó sola con un nombre que después se corrigió en
    // el expediente — ver sincronizarCuentaEmpleado en rutas-datos.js, que
    // genera el usuario UNA sola vez y nunca lo vuelve a tocar). Único en
    // todo el sistema, igual que al crear la cuenta.
    if (b.email !== undefined) {
      const emailNuevo = String(b.email || "").trim();
      if (!emailNuevo) return res.status(400).json({ error: "El usuario no puede quedar vacío." });
      const dupEmail = await query(
        "SELECT 1 FROM usuarios WHERE lower(email) = lower($1) AND id <> $2",
        [emailNuevo, id]
      );
      if (dupEmail.rows[0]) {
        return res.status(409).json({ error: "Ya existe una cuenta con ese usuario." });
      }
    }

    const campos = [];
    const valores = [id];
    const set = (col, val) => {
      valores.push(val);
      campos.push(col + " = $" + valores.length);
    };

    if (b.email !== undefined) set("email", String(b.email).trim());
    if (b.nombre !== undefined) set("nombre", String(b.nombre).trim());
    if (b.cedula !== undefined) set("cedula", b.cedula || null);
    if (b.puesto !== undefined) set("puesto", b.puesto ? String(b.puesto).trim() : null);
    if (b.propiedadId !== undefined) set("propiedad_id", b.propiedadId || null);
    if (b.rol !== undefined) set("rol", String(b.rol));
    if (b.empleadoClave !== undefined) set("empleado_clave", b.empleadoClave || null);
    if (b.puedeFirmarContratos !== undefined) set("puede_firmar_contratos", !!b.puedeFirmarContratos);
    if (b.soloVerHorarios !== undefined) set("solo_ver_horarios", !!b.soloVerHorarios);
    if (b.activo !== undefined) {
      set("activo", !!b.activo);
      set("desactivado_en", b.activo ? null : new Date());
    }
    if (b.password !== undefined) {
      const problema = A.validarPassword(String(b.password));
      if (problema) return res.status(400).json({ error: problema });
      set("password_hash", A.hashPassword(String(b.password)));
      set("debe_cambiar_password", true);
    }

    if (!campos.length) return res.status(400).json({ error: "No hay nada que actualizar." });

    const { rows } = await query(
      `UPDATE usuarios SET ${campos.join(", ")} WHERE id = $1 RETURNING ${CAMPOS_PUBLICOS}`,
      valores
    );
    if (!rows[0]) return res.status(404).json({ error: "Usuario no encontrado." });

    // Desactivar, cambiarle la contraseña, o renombrar su usuario, lo saca
    // de inmediato — así entra de nuevo con el dato correcto en vez de seguir
    // en una sesión vieja sin saber que cambió.
    if (b.activo === false || b.password !== undefined || b.email !== undefined) {
      await A.revocarSesionesDe(id);
    }

    await A.registrarAcceso({
      email: req.usuario.email, usuarioId: req.usuario.id, evento: "editar_usuario",
      exito: true, detalle: "modificó " + rows[0].email, ip: req.usuario.ip,
    });
    res.json({ usuario: aUsuario(rows[0]) });
  } catch (e) {
    if (e.code === "23514") {
      return res.status(400).json({
        error: "Datos inválidos: gerentes, jefaturas y empleados deben tener una propiedad asignada.",
      });
    }
    next(e);
  }
});

// Bitácora de accesos (solo master). Es un registro permanente (nunca se
// borra sola, ver src/auth.js) que sirve de firma digital de ingreso al
// sistema y se puede usar en reportes — por eso se permite consultar bastante
// historial de una vez, aunque sigue limitado para no pedir miles de filas.
const BITACORA_MAX_VISIBLE = 1000;
router.get("/bitacora", A.requiereSesion, A.requiereAdmin, async (req, res, next) => {
  try {
    const limite = Math.min(Number(req.query.limite) || BITACORA_MAX_VISIBLE, BITACORA_MAX_VISIBLE);
    const { rows } = await query(
      `SELECT email, evento, exito, detalle, host(ip) AS ip, creado_en
         FROM bitacora_accesos ORDER BY creado_en DESC LIMIT $1`,
      [limite]
    );
    res.json({ eventos: rows });
  } catch (e) {
    next(e);
  }
});

router.get("/propiedades", async (req, res, next) => {
  try {
    const { rows } = await query(
      "SELECT id, nombre FROM propiedades WHERE activa ORDER BY orden, nombre"
    );
    res.json({ propiedades: rows });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
