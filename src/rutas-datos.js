"use strict";
// API de datos: el KV que reemplaza localStorage, el histórico y los
// documentos congelados.
//
// Regla transversal: la propiedad SIEMPRE sale de la sesión del usuario,
// nunca de un parámetro que mande el navegador. Así el aislamiento entre
// Corcovado / Oxygen / Ojochal / Amarena lo hace el servidor, no el cliente.
// Un master puede mirar otra propiedad pasando ?propiedad=, y solo un master.

const express = require("express");
const crypto = require("crypto");
const { query, conActor } = require("./db");
const A = require("./auth");

const router = express.Router();

const MAX_VALOR_BYTES = 4 * 1024 * 1024; // por documento
const MAX_ARCHIVO_BYTES = 15 * 1024 * 1024; // por documento emitido
const MAX_ARCHIVO_FIRMADO_BYTES = 25 * 1024 * 1024; // PDF de contrato firmado subido al confirmar PATCH .../firmar

router.use(A.requiereSesion, A.exigeCambioPassword);

// Resuelve sobre qué propiedad trabaja esta petición.
function puedeVerCualquierPropiedad(rol) {
  return rol === "master" || rol === "consultor";
}
function propiedadDe(req) {
  const pedida = req.query.propiedad || req.body?.propiedad;
  if (pedida && puedeVerCualquierPropiedad(req.usuario.rol)) return String(pedida);
  return req.usuario.propiedadId;
}

function actorDe(req) {
  return { id: req.usuario.id, email: req.usuario.email, ip: req.usuario.ip };
}

function claveValida(clave) {
  return typeof clave === "string" && clave.length > 0 && clave.length <= 400;
}

// --------------------------------------------------------------------------
// Alcance de "jefatura": horas_extra:/solicitud_ausencia:/cat_horario:/
// cat_lugar_trabajo:/horario_asignado: son lo que ese rol puede escribir, y
// solo lo de su propio equipo/departamento. incapacidad: es SOLO LECTURA y
// SOLO LO PROPIO (ni siquiera el equipo — ver incapacidadEsPropia), igual
// que ve cualquier empleado en su "Mi información". Espeja los prefijos que
// usa el cliente (app.js: CATALOGS.empleados.prefix, CATALOGS.puestos.prefix,
// HORAS_EXTRA_PREFIX, INCAPACIDAD_PREFIX, HORARIO_PREFIX, LUGAR_TRABAJO_PREFIX,
// HORARIO_ASIGNADO_PREFIX) — si esos cambian ahí, deben cambiar aquí también.
// --------------------------------------------------------------------------
const HORAS_EXTRA_PREFIX = "horas_extra:";
const SOLICITUD_AUSENCIA_PREFIX = "solicitud_ausencia:";
// correccion_horas_extra:<empleadoKey>:<fecha>:<timestamp> y
// correccion_solicitud:<empleadoKey>:<timestamp> (ver solicitarCorreccionHorasExtra/
// solicitarCorreccionSolicitud en app.js): jefatura las CREA (ESTADO
// "pendiente") para pedir que gerencia/master corrija un día de horas extra o
// una solicitud de días libres/vacaciones ya otorgada; gerencia/master
// deciden (aprobar/rechazar) sobre esa misma clave. Mismo alcance por equipo
// que horas_extra:/solicitud_ausencia: — el empleadoKey sale del mismo
// segundo segmento de la clave (ver horaExtraPerteneceAEquipo/
// solicitudPerteneceAEquipo, reutilizadas tal cual).
const CORRECCION_HORAS_EXTRA_PREFIX = "correccion_horas_extra:";
const CORRECCION_SOLICITUD_PREFIX = "correccion_solicitud:";
const INCAPACIDAD_PREFIX = "incapacidad:";
const EMPLEADO_PREFIX = "cat_empleado:";
const PUESTO_PREFIX = "cat_puesto:";
// Marca "ya vi esta alerta" de la campana de consultor (empleado
// archivado/nuevo ingreso — ver calcularAlertasRRHHConsultor en app.js). Es
// la ÚNICA escritura de propósito general que tiene el rol consultor: sigue
// siendo de solo lectura en todo lo demás (ver puedeEscribirClave), igual que
// firmar/rechazar contratos es su única otra excepción, aparte y angosta.
const ALERTA_VISTA_PREFIX = "rrhh_alerta_vista:";
// Módulo "Horarios" (ver renderHorariosPanel en app.js): cat_horario: es el
// catálogo de turnos fijos (plantillas con nombre/hora inicio/hora fin),
// cat_lugar_trabajo: el catálogo de lugares de trabajo (ej. Hotel/Playa/
// Hacienda, para departamentos como Seguridad que cubren más de un puesto
// físico) — ambos etiquetados con el departamento al que pertenecen.
// horario_asignado:<empleadoKey>:<fechaISO> guarda, para ese día puntual,
// QUÉ lugar y QUÉ turno le tocan a ese empleado (los dos son obligatorios
// juntos — ver puedeEscribirClave abajo no los valida por separado, eso lo
// exige el cliente antes de guardar). jefatura puede crear/editar los tres,
// pero SOLO dentro de su propio departamento — igual alcance que ya tiene
// para horas_extra:/solicitud_ausencia: (ver puedeEscribirClave y
// filtrarFilasPorEquipo).
const HORARIO_PREFIX = "cat_horario:";
const LUGAR_TRABAJO_PREFIX = "cat_lugar_trabajo:";
const HORARIO_ASIGNADO_PREFIX = "horario_asignado:";

// Módulo "Bitácoras" (ver renderBitacorasPanel en app.js) — mismo patrón por
// departamento que Horarios: cat_bote:/cat_ruta_bote:/cat_maquina: son
// catálogos etiquetados con DEPARTAMENTO_MINISTERIO, bitacora_bote:
// <fechaISO>:<boteKey> (y bitacora_rebote:, bitacora_maquinaria:) son los
// reportes diarios de ese bote/máquina. Jefatura solo puede leer/escribir lo
// de su propio departamento en los reportes diarios (ver
// bitacoraBotePerteneceAEquipo y afines más abajo) — nunca el de otro. Los
// tres catálogos (cat_bote:/cat_ruta_bote:/cat_maquina:) son la excepción: a
// diferencia de Horarios, jefatura solo los puede LEER — crearlos/editarlos/
// borrarlos queda exclusivo de master/gerente (pedido explícito del
// usuario). A diferencia de Horarios, el módulo entero solo tiene sentido
// operativo en Corcovado: ese filtro lo hace el cliente (currentPropiedadId
// en app.js), no el servidor — igual que cualquier otro dato, cada propiedad
// ya tiene sus propias filas en `documentos`.
const BOTE_PREFIX = "cat_bote:";
const RUTA_BOTE_PREFIX = "cat_ruta_bote:";
const BITACORA_BOTE_PREFIX = "bitacora_bote:";
// Mismo esquema que bitacora_bote:, pero para "Rebotes" (viajes extra,
// aparte de la operación normal del día) — se guarda aparte para no pisar el
// reporte de operación diaria, aunque comparten el mismo catálogo de botes/
// rutas y el mismo alcance por departamento.
const BITACORA_REBOTE_PREFIX = "bitacora_rebote:";
// Tercer reporte de Bitácoras: consumo de combustible/aceite por máquina o
// equipo (motosierra, plantas eléctricas, vehículos internos, etc.) — más
// simple que los de botes: una cantidad por producto, sin entrada/
// devolución/ruta. cat_maquina: es el catálogo (editable, igual que
// cat_bote:); bitacora_maquinaria:<fechaISO>:<maquinaKey> es el consumo de
// ese día.
const MAQUINA_PREFIX = "cat_maquina:";
const BITACORA_MAQUINARIA_PREFIX = "bitacora_maquinaria:";
// Capitanes agregados a mano (ver renderSeccionCapitanesExtra en app.js) —
// mismo esquema que cat_bote:/cat_ruta_bote:/cat_maquina:: catálogo con su
// propio DEPARTAMENTO_MINISTERIO, de solo lectura para jefatura.
const CAPITAN_EXTRA_PREFIX = "cat_capitan_extra:";
// Cuarto reporte de Bitácoras: ingreso de combustible/aceite al inventario
// de la propiedad, por producto (pichinga + cantidad). A diferencia de los
// tres de arriba, no es "de" un bote/máquina de catálogo — es un registro
// por departamento por día, así que el departamento va pegado en la propia
// clave (bitacora_ingreso_combustible:<fechaISO>:<departamento>) en vez de
// resolverse contra un catálogo.
const BITACORA_INGRESO_COMBUSTIBLE_PREFIX = "bitacora_ingreso_combustible:";
// Máquinas/equipos "Otros" en Consumo de Maquinaria: no están en el
// catálogo cat_maquina:, se describen a mano para ese día nada más — mismo
// esquema de clave por departamento que BITACORA_INGRESO_COMBUSTIBLE_PREFIX
// (bitacora_maquinaria_otros:<fechaISO>:<departamento>), con un array de
// máquinas descritas ese día en vez de un solo objeto de productos.
const BITACORA_MAQUINARIA_OTROS_PREFIX = "bitacora_maquinaria_otros:";
// Observación general de cada reporte de botes (una sola por día/
// departamento, no una por bote — ver renderGrillaBitacoraBotes en
// app.js). Mismo esquema de clave por departamento que
// BITACORA_INGRESO_COMBUSTIBLE_PREFIX.
const BITACORA_OBS_DIARIA_PREFIX = "bitacora_obs_diaria:";
const BITACORA_OBS_REBOTE_PREFIX = "bitacora_obs_rebote:";

async function valorDeClave(propiedad, clave) {
  const { rows } = await query(
    `SELECT valor FROM documentos WHERE propiedad_id = $1 AND clave = $2 AND eliminado_en IS NULL`,
    [propiedad, clave]
  );
  if (!rows[0]) return null;
  try {
    return JSON.parse(rows[0].valor);
  } catch (e) {
    return null;
  }
}

// Igual que valorDeClave, pero memoiza dentro de un `cache` (Map) que vive
// solo mientras dura UNA pasada de filtrarFilasPorEquipo — sin esto, listar
// horario_asignado: (un registro por empleado POR DÍA, sin límite de fecha)
// repetía la misma consulta de cat_empleado:/cat_puesto: cientos de veces
// para los mismos pocos empleados del equipo, una por cada día de historial.
// Se cachea la PROMESA (no el valor ya resuelto) porque filtrarFilasPorEquipo
// ahora corre todas las filas en paralelo: así, si dos filas piden la misma
// clave al mismo tiempo, comparten una sola consulta en vez de disparar dos.
// Sin `cache` (llamadas sueltas, ej. el gate de GET /:clave) se comporta
// exactamente igual que antes.
async function valorDeClaveCacheado(propiedad, clave, cache) {
  if (!cache) return valorDeClave(propiedad, clave);
  if (!cache.has(clave)) cache.set(clave, valorDeClave(propiedad, clave));
  return cache.get(clave);
}

// ¿Este empleado pertenece al departamento que lidera esta jefatura? El
// departamento sale de DEPARTAMENTO_MINISTERIO en el puesto del empleado
// (ej. "COCINA" agrupa Cocinero A, Cocinero B, Panadero y Steward — así lo
// clasifica el catálogo del Ministerio de Trabajo). Compartido por todos los
// prefijos "de un empleado" que jefatura puede llegar a tocar o consultar
// por equipo (horas_extra:, solicitud_ausencia:, horario_asignado:) —
// incapacidad: es la excepción: desde que se le quitó la vista de equipo,
// llama a esta misma función pero SIN departamentoLider (ver
// incapacidadEsPropia), dejando activo solo el chequeo de cédula propia de
// abajo.
// `cedulaPropia`, si viene, es SOLO para lectura ("Mi información" — ver
// app.js): una jefatura siempre puede ver sus propias filas aunque su propio
// puesto no caiga en el departamento que lidera. Quien llama a escribir o
// aprobar (puedeEscribirClave) nunca manda este parámetro, así que esto
// nunca abre una autoaprobación — solo lectura de lo propio.
async function empleadoPerteneceAEquipo(propiedad, empleadoKey, departamentoLider, cedulaPropia, cache) {
  if (!empleadoKey) return false;
  const empleado = await valorDeClaveCacheado(propiedad, EMPLEADO_PREFIX + empleadoKey, cache);
  if (!empleado) return false;

  if (
    cedulaPropia &&
    empleado.IDENTIFICACION_EMP &&
    empleado.IDENTIFICACION_EMP.replace(/\D/g, "") === String(cedulaPropia).replace(/\D/g, "")
  ) {
    return true;
  }

  if (!departamentoLider || !empleado.PUESTO_KEY) return false;
  const puesto = await valorDeClaveCacheado(propiedad, PUESTO_PREFIX + empleado.PUESTO_KEY, cache);
  if (!puesto) return false;

  return puesto.DEPARTAMENTO_MINISTERIO === departamentoLider;
}

// ¿El empleado dueño de esta clave de horas_extra pertenece al departamento
// que lidera esta jefatura (o es la jefatura misma, en lectura)? Un registro
// "sinmatch-" (todavía sin empleado identificado) nunca pertenece a nadie —
// esa asignación es trabajo de master/gerente. `cache`, si viene (ver
// filtrarFilasPorEquipo), evita repetir la misma consulta de empleado/puesto
// para cada fila de un mismo empleado.
async function horaExtraPerteneceAEquipo(propiedad, claveHorasExtra, departamentoLider, cedulaPropia, cache) {
  const empleadoKey = claveHorasExtra.split(":")[1] || "";
  if (!empleadoKey || empleadoKey.startsWith("sinmatch-")) return false;
  return empleadoPerteneceAEquipo(propiedad, empleadoKey, departamentoLider, cedulaPropia, cache);
}

// Igual que arriba, para solicitud_ausencia:<empleadoKey>:<id> — la clave
// del empleado sale del mismo segundo segmento.
async function solicitudPerteneceAEquipo(propiedad, claveSolicitud, departamentoLider, cedulaPropia, cache) {
  const empleadoKey = claveSolicitud.split(":")[1] || "";
  return empleadoPerteneceAEquipo(propiedad, empleadoKey, departamentoLider, cedulaPropia, cache);
}

// Igual que arriba, para cat_empleado:<empleadoKey> directamente — a
// diferencia de horas_extra:/solicitud_ausencia:/incapacidad:, acá la clave
// completa YA ES el empleadoKey (con el prefijo pegado), sin segmentos extra.
// Sin esto, una jefatura veía el nombre de TODA la planilla de la propiedad
// en cualquier pantalla que liste empleados (ej. el calendario de Días
// Libres) — el resto de sus lecturas ya estaban filtradas por equipo, pero
// cat_empleado: se leía completo, sin filtrar.
async function empleadoClavePerteneceAEquipo(propiedad, claveEmpleado, departamentoLider, cedulaPropia, cache) {
  const empleadoKey = claveEmpleado.slice(EMPLEADO_PREFIX.length);
  return empleadoPerteneceAEquipo(propiedad, empleadoKey, departamentoLider, cedulaPropia, cache);
}

// A diferencia de horas_extra:/solicitud_ausencia:/horario_asignado: de
// arriba, jefatura ya NO ve el historial de incapacidades de su EQUIPO (se
// quitó por pedido explícito — "no es necesario que la tengan"): solo sigue
// viendo las PROPIAS, igual que cualquier empleado en su "Mi información".
// Por eso acá nunca se compara departamento — se llama a
// empleadoPerteneceAEquipo sin departamentoLider (null), que deja activo
// solo el chequeo de cédula propia.
async function incapacidadEsPropia(propiedad, claveIncapacidad, cedulaPropia, cache) {
  const empleadoKey = claveIncapacidad.split(":")[1] || "";
  return empleadoPerteneceAEquipo(propiedad, empleadoKey, null, cedulaPropia, cache);
}

// Igual que arriba, para horario_asignado:<empleadoKey>:<fechaISO>. Este es
// el prefijo que más se beneficia del cache: no tiene límite de fecha (ver
// listarHorariosAsignados en app.js), así que acumula un registro por
// empleado POR DÍA desde que existe el módulo — para un equipo de 20
// personas con meses de historial, sin cache esto era cientos de consultas
// repetidas a cat_empleado:/cat_puesto: para las mismas 20 personas.
async function horarioAsignadoPerteneceAEquipo(propiedad, claveAsignado, departamentoLider, cedulaPropia, cache) {
  const empleadoKey = claveAsignado.split(":")[1] || "";
  return empleadoPerteneceAEquipo(propiedad, empleadoKey, departamentoLider, cedulaPropia, cache);
}

// A diferencia de los de arriba, cat_horario: no es un dato "de" un empleado
// — es una plantilla de turno (nombre + hora inicio/fin) que jefatura crea
// para SU departamento. Acá se compara el departamento que trae el propio
// registro del turno contra el de la jefatura, no el de ningún empleado.
async function horarioPerteneceAEquipo(propiedad, claveHorario, departamentoLider, cache) {
  if (!departamentoLider) return false;
  const horario = await valorDeClaveCacheado(propiedad, claveHorario, cache);
  return !!horario && horario.DEPARTAMENTO_MINISTERIO === departamentoLider;
}

// Igual que horarioPerteneceAEquipo, para cat_lugar_trabajo: (ej. Hotel/
// Playa/Hacienda en Seguridad) — tampoco es un dato "de" un empleado, es otra
// plantilla por departamento.
async function lugarTrabajoPerteneceAEquipo(propiedad, claveLugar, departamentoLider, cache) {
  if (!departamentoLider) return false;
  const lugar = await valorDeClaveCacheado(propiedad, claveLugar, cache);
  return !!lugar && lugar.DEPARTAMENTO_MINISTERIO === departamentoLider;
}

// Permiso de BORRADO (ver DELETE /:clave(*) más abajo) — por defecto solo
// master/gerente, igual que antes. Única excepción: jefatura puede borrar
// cat_horario:/cat_lugar_trabajo: de su propio departamento, el mismo
// alcance angosto que ya tiene para crearlos/editarlos (ver
// puedeEscribirClave) — pedido explícito del usuario (antes jefatura podía
// crear turnos pero nunca eliminar uno mal creado). Todo lo demás le sigue
// vetado sin excepción, igual que requiereEscritura hacía antes de este
// chequeo por clave.
async function puedeBorrarClave(usuario, propiedad, clave) {
  // Misma excepción personal que puedeEscribirClave (ver ahí): de solo
  // lectura en Horarios sin excepción, aunque su rol normalmente sí pueda
  // borrar cualquier otra cosa.
  if (usuario.soloVerHorarios && (clave.startsWith(HORARIO_PREFIX) || clave.startsWith(LUGAR_TRABAJO_PREFIX) || clave.startsWith(HORARIO_ASIGNADO_PREFIX))) {
    return false;
  }
  if (A.PUEDEN_ESCRIBIR.has(usuario.rol)) return true;
  if (usuario.rol === "jefatura" && clave.startsWith(HORARIO_PREFIX)) {
    return horarioPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  if (usuario.rol === "jefatura" && clave.startsWith(LUGAR_TRABAJO_PREFIX)) {
    return lugarTrabajoPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  return false;
}

// Bitácoras (ver renderBitacorasPanel en app.js) — mismo criterio que
// horarioPerteneceAEquipo/lugarTrabajoPerteneceAEquipo: cat_bote:/
// cat_ruta_bote:/cat_maquina: son catálogos con su propio
// DEPARTAMENTO_MINISTERIO, no datos "de" un empleado puntual.
async function botePerteneceAEquipo(propiedad, claveBote, departamentoLider, cache) {
  if (!departamentoLider) return false;
  const bote = await valorDeClaveCacheado(propiedad, claveBote, cache);
  return !!bote && bote.DEPARTAMENTO_MINISTERIO === departamentoLider;
}
async function rutaBotePerteneceAEquipo(propiedad, claveRuta, departamentoLider, cache) {
  if (!departamentoLider) return false;
  const ruta = await valorDeClaveCacheado(propiedad, claveRuta, cache);
  return !!ruta && ruta.DEPARTAMENTO_MINISTERIO === departamentoLider;
}
async function maquinaPerteneceAEquipo(propiedad, claveMaquina, departamentoLider, cache) {
  if (!departamentoLider) return false;
  const maquina = await valorDeClaveCacheado(propiedad, claveMaquina, cache);
  return !!maquina && maquina.DEPARTAMENTO_MINISTERIO === departamentoLider;
}
async function capitanExtraPerteneceAEquipo(propiedad, claveCapitan, departamentoLider, cache) {
  if (!departamentoLider) return false;
  const capitan = await valorDeClaveCacheado(propiedad, claveCapitan, cache);
  return !!capitan && capitan.DEPARTAMENTO_MINISTERIO === departamentoLider;
}

// bitacora_bote:/bitacora_rebote:/bitacora_maquinaria: tampoco son "de" un
// empleado y no traen su propio DEPARTAMENTO_MINISTERIO: el departamento
// sale del bote/máquina al que apunta la clave. Se reconstruye con
// slice(2).join(":") en vez de tomar solo el tercer segmento porque la clave
// del catálogo (cat_bote:xxxx) ya trae un ":" propio — un split(":")[2] a
// secas cortaría ese boteKey a la mitad.
async function bitacoraBotePerteneceAEquipo(propiedad, claveBitacora, departamentoLider, cache) {
  const boteKey = claveBitacora.split(":").slice(2).join(":");
  if (!boteKey) return false;
  return botePerteneceAEquipo(propiedad, boteKey, departamentoLider, cache);
}
async function bitacoraMaquinariaPerteneceAEquipo(propiedad, claveBitacora, departamentoLider, cache) {
  const maquinaKey = claveBitacora.split(":").slice(2).join(":");
  if (!maquinaKey) return false;
  return maquinaPerteneceAEquipo(propiedad, maquinaKey, departamentoLider, cache);
}

// bitacora_ingreso_combustible:<fechaISO>:<departamento> y
// bitacora_maquinaria_otros:<fechaISO>:<departamento> no apuntan a ningún
// catálogo: el departamento YA es el último segmento de la clave, así que
// alcanza con compararlo directo, sin ir a la base de datos. Genérica para
// cualquier prefijo con esta misma forma (no depende de cuál sea).
function registroPorDeptoPerteneceAEquipo(propiedad, clave, departamentoLider) {
  if (!departamentoLider) return false;
  const depto = clave.split(":").slice(2).join(":");
  return depto === departamentoLider;
}

// ¿Puede este usuario escribir en esta clave? master/gerente: todo, como
// siempre. jefatura: solo horas_extra: de su propio departamento (guardado
// en usuarios.puesto — pese al nombre de la columna, para una cuenta de
// jefatura ese campo guarda el departamento que lidera, no un puesto
// puntual). Cualquier otro caso (incluido empleado) queda fuera.
//
// La aprobación FINAL de horas_extra: (ESTADO "aprobada", la que hace que un
// día cuente para el reporte de planilla) ya NO está restringida a un rol
// aparte dentro de master/gerente — los dos pueden dar los dos pasos
// (primera instancia y final) por igual. jefatura sigue completamente fuera
// de ese paso final, aunque el registro sea de su propio equipo: su acceso
// de escritura a horas_extra: (más abajo) es para aprobar en primera
// instancia, rechazar, editar horas o reclasificar tipo de día — nunca para
// dar la palabra final sobre lo que se paga, ni para tocar un día que ya la
// tenga (ver el chequeo de actual.ESTADO === "aprobada" más abajo, antes de
// cualquier otra cosa).
// Conductor Externo (puesto exacto en cat_empleado:) no tiene acceso a la
// marcadora física — su propia cuenta "empleado" puede crear/corregir un día
// de horas_extra: con sus propios datos, pero solo mientras ese día siga
// "pendiente" en los dos sentidos: el payload que manda debe pedir ESTADO
// "pendiente" (nunca puede aprobarse ni rechazarse a sí mismo), y si el día
// ya tenía un registro, ese registro también debe seguir "pendiente" (no
// puede pisar una decisión ya tomada por jefatura/gerencia/master). El
// cálculo de horas lo hace su propio navegador con la misma lógica que usa
// el resto de la app (ver relojEnviarAHorasExtras/guardarFilasHorasExtra en
// app.js) — acá solo se valida a quién pertenece la clave y en qué estado
// queda, igual que con cualquier otra escritura.
async function conductorExternoPuedeAutoreportar(propiedad, clave, usuario, valorNuevo) {
  if (!usuario.empleadoClave || !usuario.empleadoClave.startsWith(EMPLEADO_PREFIX)) return false;
  const empKey = usuario.empleadoClave.slice(EMPLEADO_PREFIX.length);
  if (!empKey || !clave.startsWith(HORAS_EXTRA_PREFIX + empKey + ":")) return false;

  let nuevo = null;
  try {
    nuevo = JSON.parse(valorNuevo);
  } catch (e) {
    return false;
  }
  if (!nuevo || nuevo.ESTADO !== "pendiente") return false;

  const actual = await valorDeClave(propiedad, clave);
  if (actual && actual.ESTADO !== "pendiente") return false;

  const empleado = await valorDeClave(propiedad, usuario.empleadoClave);
  return !!empleado && (empleado.DEPARTAMENTO_EMP || "").trim().toLowerCase() === "conductor externo";
}

async function puedeEscribirClave(usuario, propiedad, clave, valorNuevo) {
  // usuarios.solo_ver_horarios: excepción PERSONAL (no de rol) para una
  // cuenta master/gerente puntual que debe quedar de solo lectura
  // únicamente en Horarios — el resto de sus permisos de rol siguen
  // intactos. Va primero, antes del atajo de PUEDEN_ESCRIBIR más abajo,
  // porque si no, master/gerente pasarían de largo sin que esto aplicara.
  if (usuario.soloVerHorarios && (clave.startsWith(HORARIO_PREFIX) || clave.startsWith(LUGAR_TRABAJO_PREFIX) || clave.startsWith(HORARIO_ASIGNADO_PREFIX))) {
    return false;
  }
  // Una vez que un día de horas_extra: llega a "aprobada" (palabra final,
  // ya cuenta para planilla), jefatura queda AFUERA de esa clave sin
  // excepción — no importa qué traiga valorNuevo (otro ESTADO, un
  // "downgrade" a "pendiente"/"rechazada", o solo editar HORAS_EXTRA
  // manteniendo el ESTADO igual). Chequear el estado ACTUAL (nunca el que
  // proponga el payload) es lo único que cierra los dos huecos: editar un
  // día ya finalizado, o revertir la aprobación final de gerencia/master.
  if (clave.startsWith(HORAS_EXTRA_PREFIX) && usuario.rol === "jefatura") {
    const actual = await valorDeClave(propiedad, clave);
    if (actual && actual.ESTADO === "aprobada") return false;
  }
  // Consultor (Consultants: RRHH/planillas/contador jefe) es de solo
  // lectura en TODO — ni PUEDEN_ESCRIBIR lo incluye, ni hay ninguna otra
  // excepción para él aquí abajo (a diferencia de jefatura). Ve cualquier
  // propiedad (ver propiedadDe) pero nunca crea ni edita nada por esta vía.
  // Tiene otras dos escrituras angostas y aparte de este chequeo genérico:
  // firmar/rechazar un contrato (usuarios.puede_firmar_contratos, ver
  // emitidos.patch más abajo) y la de acá debajo, marcar como vista su propia
  // alerta de "empleado archivado/nuevo ingreso".
  if (usuario.rol === "consultor" && clave.startsWith(ALERTA_VISTA_PREFIX)) return true;
  if (A.PUEDEN_ESCRIBIR.has(usuario.rol)) return true;
  if (usuario.rol === "jefatura" && clave.startsWith(HORAS_EXTRA_PREFIX)) {
    return horaExtraPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  // Conductor Externo: no tiene acceso a la marcadora física, así que su
  // propia cuenta "empleado" puede auto-reportar horas_extra: para SÍ MISMO
  // (ver conductorExternoPuedeAutoreportar) — nunca las de otro, nunca
  // aprobarse, nunca tocar un día que gerencia/master ya decidió.
  if (usuario.rol === "empleado" && clave.startsWith(HORAS_EXTRA_PREFIX)) {
    return conductorExternoPuedeAutoreportar(propiedad, clave, usuario, valorNuevo);
  }
  // Días libres/vacaciones: jefatura SOLO puede crear/editar solicitudes de
  // su propio equipo mientras sigan "pendiente" — aprobar o rechazar es
  // exclusivo de gerencia/master (ver especificación del módulo, sección 4:
  // "Quién solicita: el líder o la jefatura... Quién aprueba: Gerencia y
  // Máster"). Una vez que el estado deja de ser "pendiente", jefatura pierde
  // el permiso de escritura sobre esa clave — no puede autoaprobarse.
  if (usuario.rol === "jefatura" && clave.startsWith(SOLICITUD_AUSENCIA_PREFIX) && typeof valorNuevo === "string") {
    let nuevo = null;
    try {
      nuevo = JSON.parse(valorNuevo);
    } catch (e) {
      return false;
    }
    if (!nuevo || nuevo.ESTADO !== "pendiente") return false;
    return solicitudPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  // Corrección de un día de horas_extra: ya decidido, o de una solicitud de
  // días libres/vacaciones ya otorgada (ver arriba) — jefatura solo puede
  // CREARLA (ESTADO "pendiente") para su propio equipo; aprobarla o
  // rechazarla queda exclusivo de gerencia/master (ya resuelto más arriba por
  // A.PUEDEN_ESCRIBIR). Reutiliza horaExtraPerteneceAEquipo/
  // solicitudPerteneceAEquipo tal cual: el empleadoKey sale del mismo segundo
  // segmento de la clave sin importar el prefijo.
  if (usuario.rol === "jefatura" && (clave.startsWith(CORRECCION_HORAS_EXTRA_PREFIX) || clave.startsWith(CORRECCION_SOLICITUD_PREFIX)) && typeof valorNuevo === "string") {
    let nuevo = null;
    try {
      nuevo = JSON.parse(valorNuevo);
    } catch (e) {
      return false;
    }
    if (!nuevo || nuevo.ESTADO !== "pendiente") return false;
    const actual = await valorDeClave(propiedad, clave);
    if (actual) return false;
    return clave.startsWith(CORRECCION_HORAS_EXTRA_PREFIX)
      ? horaExtraPerteneceAEquipo(propiedad, clave, usuario.puesto)
      : solicitudPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  // incapacidad: queda fuera a propósito, sin excepción: jefatura puede
  // CONSULTAR el historial de su equipo (ver PREFIJOS_LECTURA_JEFATURA) pero
  // nunca registrar ni editar una incapacidad — no es una decisión de la
  // empresa, así que ni siquiera master/gerente la "aprueban", y jefatura
  // queda completamente afuera de escribirla.
  // Horarios: jefatura puede crear/editar turnos fijos (cat_horario:) y
  // asignarlos día a día (horario_asignado:) — pero únicamente dentro de su
  // propio departamento. Para cat_horario: el departamento sale del payload
  // que está guardando (todavía no existe un registro previo si es un turno
  // nuevo); para horario_asignado: sale de a qué equipo pertenece el
  // empleado de esa clave, igual que el resto de prefijos de arriba.
  if (usuario.rol === "jefatura" && clave.startsWith(HORARIO_PREFIX) && typeof valorNuevo === "string") {
    let nuevo = null;
    try {
      nuevo = JSON.parse(valorNuevo);
    } catch (e) {
      return false;
    }
    return !!nuevo && nuevo.DEPARTAMENTO_MINISTERIO === usuario.puesto;
  }
  // Lugares de trabajo: mismo criterio que cat_horario: justo arriba — el
  // departamento sale del payload, porque también es una plantilla nueva sin
  // registro previo que consultar.
  if (usuario.rol === "jefatura" && clave.startsWith(LUGAR_TRABAJO_PREFIX) && typeof valorNuevo === "string") {
    let nuevo = null;
    try {
      nuevo = JSON.parse(valorNuevo);
    } catch (e) {
      return false;
    }
    return !!nuevo && nuevo.DEPARTAMENTO_MINISTERIO === usuario.puesto;
  }
  if (usuario.rol === "jefatura" && clave.startsWith(HORARIO_ASIGNADO_PREFIX)) {
    return horarioAsignadoPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  // Bitácoras: a diferencia de cat_horario:/cat_lugar_trabajo:, los
  // catálogos de botes/rutas/máquinas quedan EXCLUSIVOS de master/gerente
  // (pedido explícito del usuario) — jefatura ya no puede crear ni editar
  // ninguno de los tres, solo master/gerente (ver A.PUEDEN_ESCRIBIR arriba,
  // que ya los deja pasar antes de llegar acá). Jefatura sigue pudiendo
  // LEER estos catálogos (para armar su reporte diario — ver
  // PREFIJOS_LECTURA_JEFATURA), solo no administrarlos.
  // Los reportes diarios (bitacora_bote:/bitacora_rebote:/
  // bitacora_maquinaria:) no traen su propio departamento: se resuelve a
  // partir del bote/máquina al que apunta la clave.
  if (usuario.rol === "jefatura" && (clave.startsWith(BITACORA_BOTE_PREFIX) || clave.startsWith(BITACORA_REBOTE_PREFIX))) {
    return bitacoraBotePerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  if (usuario.rol === "jefatura" && clave.startsWith(BITACORA_MAQUINARIA_PREFIX)) {
    return bitacoraMaquinariaPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  if (usuario.rol === "jefatura" && clave.startsWith(BITACORA_INGRESO_COMBUSTIBLE_PREFIX)) {
    return registroPorDeptoPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  if (usuario.rol === "jefatura" && clave.startsWith(BITACORA_MAQUINARIA_OTROS_PREFIX)) {
    return registroPorDeptoPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  if (usuario.rol === "jefatura" && (clave.startsWith(BITACORA_OBS_DIARIA_PREFIX) || clave.startsWith(BITACORA_OBS_REBOTE_PREFIX))) {
    return registroPorDeptoPerteneceAEquipo(propiedad, clave, usuario.puesto);
  }
  return false;
}

// Filtra filas (con o sin `valor`) de horas_extra:, solicitud_ausencia: o
// incapacidad: dejando solo las del equipo de esa jefatura, MÁS las propias
// (ver "Mi información" en app.js — cedula de `usuario` habilita esa
// excepción de solo lectura). En paralelo (Promise.all) con un `cache`
// compartido por toda la pasada — antes era secuencial (un await por fila),
// que para horario_asignado: (un registro por empleado POR DÍA, sin límite
// de fecha — ver listarHorariosAsignados en app.js) significaba cientos de
// consultas a la base de datos UNA POR UNA: con equipos de 15-20 personas y
// meses de historial, esto hacía que Horarios tardara muchísimo en cargar
// para jefatura (nunca para master/gerente, que no pasan por este filtro).
// El cache evita además repetir la misma consulta de empleado/puesto para
// cada día de la misma persona.
async function filtrarFilasPorEquipo(filas, propiedad, usuario) {
  const cache = new Map();
  const pertenencias = await Promise.all(filas.map((fila) => {
    if (fila.clave.startsWith(SOLICITUD_AUSENCIA_PREFIX)) return solicitudPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, usuario.cedula, cache);
    if (fila.clave.startsWith(INCAPACIDAD_PREFIX)) return incapacidadEsPropia(propiedad, fila.clave, usuario.cedula, cache);
    if (fila.clave.startsWith(EMPLEADO_PREFIX)) return empleadoClavePerteneceAEquipo(propiedad, fila.clave, usuario.puesto, usuario.cedula, cache);
    if (fila.clave.startsWith(HORARIO_ASIGNADO_PREFIX)) return horarioAsignadoPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, usuario.cedula, cache);
    if (fila.clave.startsWith(HORARIO_PREFIX)) return horarioPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(LUGAR_TRABAJO_PREFIX)) return lugarTrabajoPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(BOTE_PREFIX)) return botePerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(RUTA_BOTE_PREFIX)) return rutaBotePerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(MAQUINA_PREFIX)) return maquinaPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(CAPITAN_EXTRA_PREFIX)) return capitanExtraPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(BITACORA_BOTE_PREFIX) || fila.clave.startsWith(BITACORA_REBOTE_PREFIX)) return bitacoraBotePerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(BITACORA_MAQUINARIA_PREFIX)) return bitacoraMaquinariaPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, cache);
    if (fila.clave.startsWith(BITACORA_INGRESO_COMBUSTIBLE_PREFIX)) return registroPorDeptoPerteneceAEquipo(propiedad, fila.clave, usuario.puesto);
    if (fila.clave.startsWith(BITACORA_MAQUINARIA_OTROS_PREFIX)) return registroPorDeptoPerteneceAEquipo(propiedad, fila.clave, usuario.puesto);
    if (fila.clave.startsWith(BITACORA_OBS_DIARIA_PREFIX) || fila.clave.startsWith(BITACORA_OBS_REBOTE_PREFIX)) return registroPorDeptoPerteneceAEquipo(propiedad, fila.clave, usuario.puesto);
    return horaExtraPerteneceAEquipo(propiedad, fila.clave, usuario.puesto, usuario.cedula, cache);
  }));
  return filas.filter((_, i) => pertenencias[i]);
}

// Una jefatura no ve "la página de Recursos Humanos" — solo horas extra, el
// módulo de días libres/vacaciones y horarios, de su equipo. incapacidad:
// queda SOLO para lo propio (nunca el historial del equipo — se le quitó esa
// pestaña por pedido explícito), igual que ve cualquier empleado en su "Mi
// información" (ver incapacidadEsPropia). Por eso su lectura queda limitada
// a estos prefijos: horas_extra:, solicitud_ausencia: (filtrado por equipo —
// ver filtrarFilasPorEquipo), incapacidad: (filtrado a lo propio),
// cat_horario:/cat_lugar_trabajo:/horario_asignado: (filtrado por equipo),
// cat_bote:/cat_ruta_bote:/cat_maquina:/bitacora_bote:/bitacora_rebote:/
// bitacora_maquinaria: (Bitácoras, filtrado por equipo igual que Horarios),
// y cat_empleado:/cat_puesto: (para poder resolver nombre, puesto y
// departamento de su propio equipo — nada de contratos, documentos, otros
// catálogos, etc.).
const PREFIJOS_LECTURA_JEFATURA = [HORAS_EXTRA_PREFIX, SOLICITUD_AUSENCIA_PREFIX, CORRECCION_HORAS_EXTRA_PREFIX, CORRECCION_SOLICITUD_PREFIX, INCAPACIDAD_PREFIX, EMPLEADO_PREFIX, PUESTO_PREFIX, HORARIO_PREFIX, LUGAR_TRABAJO_PREFIX, HORARIO_ASIGNADO_PREFIX, BOTE_PREFIX, RUTA_BOTE_PREFIX, MAQUINA_PREFIX, CAPITAN_EXTRA_PREFIX, BITACORA_BOTE_PREFIX, BITACORA_REBOTE_PREFIX, BITACORA_MAQUINARIA_PREFIX, BITACORA_INGRESO_COMBUSTIBLE_PREFIX, BITACORA_MAQUINARIA_OTROS_PREFIX, BITACORA_OBS_DIARIA_PREFIX, BITACORA_OBS_REBOTE_PREFIX];

// Un "empleado" (portal de autoservicio) no tiene "página de RH" tampoco —
// solo su propio expediente (cat_empleado:<su clave>, exacta, nunca la lista
// completa), el catálogo de puestos (para mostrar su puesto/departamento) y
// sus propias filas de horas_extra:/solicitud_ausencia:/incapacidad: — nunca
// las de un compañero. Ese último filtro lo hace filtrarFilasPropias/el gate
// por fila de abajo, comparando contra usuario.empleadoClave (no hay
// "departamento" que resolver: el alcance ya se fijó al crear la cuenta).
// cat_horario:/cat_lugar_trabajo: se suman para que el empleado pueda ver SU
// propio horario asignado (horario_asignado:<su clave>:<fecha>, filtrado
// abajo en esClavePropiaDeEmpleado) con nombres en vez de claves sueltas —
// son catálogos de referencia, no privados de nadie, igual que cat_puesto:.
const PREFIJOS_LECTURA_EMPLEADO = [HORAS_EXTRA_PREFIX, SOLICITUD_AUSENCIA_PREFIX, INCAPACIDAD_PREFIX, EMPLEADO_PREFIX, PUESTO_PREFIX, HORARIO_PREFIX, LUGAR_TRABAJO_PREFIX, HORARIO_ASIGNADO_PREFIX];

// ¿Puede leer esta clave (o este prefijo de listado)? true para master y
// gerente. jefatura y empleado solo pueden si el prefijo pedido arranca con
// uno de los permitidos arriba — así ninguno de los dos puede pedir
// prefijo="" (listaría todo) ni un prefijo más corto que además matchee
// catálogos ajenos.
function puedeLeerClaveOPrefijo(usuario, claveOPrefijo) {
  if (usuario.rol === "jefatura") {
    return PREFIJOS_LECTURA_JEFATURA.some((permitido) => claveOPrefijo.startsWith(permitido));
  }
  if (usuario.rol === "empleado") {
    return PREFIJOS_LECTURA_EMPLEADO.some((permitido) => claveOPrefijo.startsWith(permitido));
  }
  return true;
}

// ¿Esta clave es del propio empleado dueño de esta cuenta (o un dato general
// de puesto, que no es privado de nadie)? Se usa tanto para filtrar listados
// como para el gate de GET /:clave — a diferencia de jefatura, no hace falta
// resolver nada en la base de datos: el alcance quedó fijo en
// usuario.empleadoClave desde que se creó la cuenta.
function esClavePropiaDeEmpleado(clave, empleadoClave) {
  if (clave.startsWith(PUESTO_PREFIX) || clave.startsWith(HORARIO_PREFIX) || clave.startsWith(LUGAR_TRABAJO_PREFIX)) return true;
  if (!empleadoClave) return false;
  if (clave === empleadoClave) return true;
  const empKey = empleadoClave.slice(EMPLEADO_PREFIX.length);
  if (!empKey) return false;
  return (
    clave.startsWith(HORAS_EXTRA_PREFIX + empKey + ":") ||
    clave.startsWith(SOLICITUD_AUSENCIA_PREFIX + empKey + ":") ||
    clave.startsWith(INCAPACIDAD_PREFIX + empKey + ":") ||
    clave.startsWith(HORARIO_ASIGNADO_PREFIX + empKey + ":")
  );
}

function filtrarFilasPropias(filas, empleadoClave) {
  return filas.filter((f) => esClavePropiaDeEmpleado(f.clave, empleadoClave));
}

// --------------------------------------------------------------------------
// Alta automática (y reactivación) de la cuenta "empleado" al guardar un
// cat_empleado:*.
//
// ALTA: se dispara cuando el expediente ya trae nombre, apellidos, cédula y
// número de empleado completos (ese último campo suele llegar vacío al crear
// el expediente y completarse después, al importar planilla/colillas — por
// eso esto se revisa en CADA guardado, no solo al crear el registro). Si ya
// existe una cuenta para esa cédula en esa propiedad (de cualquier rol) no se
// toca nada — nunca se re-provisiona ni se pisa una cuenta existente.
//
// REACTIVACIÓN: si el expediente pasa de ARCHIVADO=true a ARCHIVADO=false
// (RRHH deshizo el archivado — reactivarEmpleado en app.js) y su cuenta de
// empleado quedó desactivada (por el cierre automático a los 90 días de
// archivado, ver A.archivarUsuariosDeEmpleadosVencidos, o a mano), se
// reactiva sola: la decisión de traer de vuelta al empleado ya la tomó RRHH
// al desarchivarlo, así que su acceso vuelve con él.
//
// Un fallo aquí nunca debe tumbar el guardado del empleado: se registra en
// log y RRHH puede resolverlo a mano después (crear/reactivar la cuenta
// desde el panel de Empleador).
// --------------------------------------------------------------------------
async function sincronizarCuentaEmpleado(propiedad, clave, valorNuevoJson, valorAnteriorJson, actorId) {
  if (!clave.startsWith(EMPLEADO_PREFIX)) return;
  let emp;
  try {
    emp = JSON.parse(valorNuevoJson);
  } catch (e) {
    return;
  }

  try {
    // Reactivación: el expediente estaba archivado y deja de estarlo.
    let anterior = null;
    if (valorAnteriorJson) {
      try { anterior = JSON.parse(valorAnteriorJson); } catch (e) { anterior = null; }
    }
    if (anterior && anterior.ARCHIVADO === true && emp.ARCHIVADO !== true) {
      await query(
        `UPDATE usuarios SET activo = true, desactivado_en = NULL
          WHERE propiedad_id = $1 AND empleado_clave = $2 AND rol = 'empleado' AND activo = false`,
        [propiedad, clave]
      );
    }

    // Alta automática / reconexión — ver A.asegurarCuentaEmpleado, compartida
    // con el botón "Ver/generar credenciales" (rutas-auth.js) para que el
    // mismo chequeo diagnostique y repare, no solo el guardado silencioso.
    await A.asegurarCuentaEmpleado(propiedad, clave, emp, actorId);
  } catch (e) {
    console.error("No se pudo sincronizar la cuenta de empleado automáticamente:", e.message);
  }
}

// --------------------------------------------------------------------------
// GET /api/datos — lista claves por prefijo (equivale a storage.list)
// --------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });

    const prefijo = String(req.query.prefijo || "");
    const conValores = req.query.valores === "1";

    // Jefatura no ve "la página de RH" — solo horas extra y lo mínimo para
    // resolverla (empleados/puestos). Cualquier otro prefijo, lista vacía.
    if (!puedeLeerClaveOPrefijo(req.usuario, prefijo)) {
      return res.json(conValores ? { propiedad, prefijo, items: [] } : { propiedad, prefijo, claves: [] });
    }

    // El prefijo se pasa como parámetro y se escapa: nunca se concatena SQL.
    const like = prefijo.replace(/([\\%_])/g, "\\$1") + "%";

    // Una jefatura solo ve horas_extra:/solicitud_ausencia:/incapacidad: y
    // cat_empleado: de su propio equipo — nunca las de otros departamentos,
    // aunque esté pidiendo el mismo prefijo que vería un master/gerente.
    // cat_empleado: se suma acá (antes solo se filtraba lo demás) para que el
    // nombre de gente de otros departamentos no aparezca ni siquiera en
    // pantallas que solo listan empleados, como el calendario de Días Libres.
    const filtrarPorEquipo = req.usuario.rol === "jefatura" &&
      (prefijo.startsWith(HORAS_EXTRA_PREFIX) || prefijo.startsWith(SOLICITUD_AUSENCIA_PREFIX) || prefijo.startsWith(CORRECCION_HORAS_EXTRA_PREFIX) || prefijo.startsWith(CORRECCION_SOLICITUD_PREFIX) || prefijo.startsWith(INCAPACIDAD_PREFIX) || prefijo.startsWith(EMPLEADO_PREFIX) || prefijo.startsWith(HORARIO_PREFIX) || prefijo.startsWith(LUGAR_TRABAJO_PREFIX) || prefijo.startsWith(HORARIO_ASIGNADO_PREFIX) || prefijo.startsWith(BOTE_PREFIX) || prefijo.startsWith(RUTA_BOTE_PREFIX) || prefijo.startsWith(MAQUINA_PREFIX) || prefijo.startsWith(CAPITAN_EXTRA_PREFIX) || prefijo.startsWith(BITACORA_BOTE_PREFIX) || prefijo.startsWith(BITACORA_REBOTE_PREFIX) || prefijo.startsWith(BITACORA_MAQUINARIA_PREFIX) || prefijo.startsWith(BITACORA_INGRESO_COMBUSTIBLE_PREFIX) || prefijo.startsWith(BITACORA_MAQUINARIA_OTROS_PREFIX) || prefijo.startsWith(BITACORA_OBS_DIARIA_PREFIX) || prefijo.startsWith(BITACORA_OBS_REBOTE_PREFIX));
    // Un empleado solo ve sus propias filas — nunca las de un compañero,
    // aunque pida el mismo prefijo que vería un master/gerente.
    const filtrarPropias = req.usuario.rol === "empleado" &&
      (prefijo.startsWith(HORAS_EXTRA_PREFIX) || prefijo.startsWith(SOLICITUD_AUSENCIA_PREFIX) || prefijo.startsWith(INCAPACIDAD_PREFIX) || prefijo.startsWith(EMPLEADO_PREFIX) || prefijo.startsWith(HORARIO_ASIGNADO_PREFIX));

    if (conValores) {
      const { rows } = await query(
        `SELECT clave, valor, version, actualizado_en
           FROM documentos
          WHERE propiedad_id = $1 AND eliminado_en IS NULL AND clave LIKE $2 ESCAPE '\\'
          ORDER BY clave`,
        [propiedad, like]
      );
      const items = filtrarPorEquipo
        ? await filtrarFilasPorEquipo(rows, propiedad, req.usuario)
        : filtrarPropias
        ? filtrarFilasPropias(rows, req.usuario.empleadoClave)
        : rows;
      return res.json({ propiedad, prefijo, items });
    }

    const { rows } = await query(
      `SELECT clave FROM documentos
        WHERE propiedad_id = $1 AND eliminado_en IS NULL AND clave LIKE $2 ESCAPE '\\'
        ORDER BY clave`,
      [propiedad, like]
    );
    const filas = filtrarPorEquipo
      ? await filtrarFilasPorEquipo(rows, propiedad, req.usuario)
      : filtrarPropias
      ? filtrarFilasPropias(rows, req.usuario.empleadoClave)
      : rows;
    res.json({ propiedad, prefijo, claves: filas.map((r) => r.clave) });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// GET /api/datos/:clave — equivale a storage.get
// --------------------------------------------------------------------------
router.get("/:clave(*)", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    const clave = req.params.clave;
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });
    if (!claveValida(clave)) return res.status(400).json({ error: "Clave inválida." });
    if (!puedeLeerClaveOPrefijo(req.usuario, clave)) {
      return res.status(403).json({ error: "Tu cuenta no tiene acceso a esto.", codigo: "sin_permiso" });
    }

    const { rows } = await query(
      `SELECT clave, valor, version, actualizado_en
         FROM documentos
        WHERE propiedad_id = $1 AND clave = $2 AND eliminado_en IS NULL`,
      [propiedad, clave]
    );
    if (!rows[0]) return res.status(404).json({ error: "No encontrado", clave });

    if (req.usuario.rol === "jefatura" && clave.startsWith(HORAS_EXTRA_PREFIX)) {
      const enSuEquipo = await horaExtraPerteneceAEquipo(propiedad, clave, req.usuario.puesto, req.usuario.cedula);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese registro no es de tu equipo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(SOLICITUD_AUSENCIA_PREFIX)) {
      const enSuEquipo = await solicitudPerteneceAEquipo(propiedad, clave, req.usuario.puesto, req.usuario.cedula);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese registro no es de tu equipo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(CORRECCION_HORAS_EXTRA_PREFIX)) {
      const enSuEquipo = await horaExtraPerteneceAEquipo(propiedad, clave, req.usuario.puesto, req.usuario.cedula);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese registro no es de tu equipo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(CORRECCION_SOLICITUD_PREFIX)) {
      const enSuEquipo = await solicitudPerteneceAEquipo(propiedad, clave, req.usuario.puesto, req.usuario.cedula);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese registro no es de tu equipo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(INCAPACIDAD_PREFIX)) {
      const esPropia = await incapacidadEsPropia(propiedad, clave, req.usuario.cedula);
      if (!esPropia) return res.status(403).json({ error: "Ese registro no es tuyo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(EMPLEADO_PREFIX)) {
      const enSuEquipo = await empleadoClavePerteneceAEquipo(propiedad, clave, req.usuario.puesto, req.usuario.cedula);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese empleado no es de tu equipo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(HORARIO_ASIGNADO_PREFIX)) {
      const enSuEquipo = await horarioAsignadoPerteneceAEquipo(propiedad, clave, req.usuario.puesto, req.usuario.cedula);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese registro no es de tu equipo.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(HORARIO_PREFIX)) {
      const enSuEquipo = await horarioPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese turno no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(LUGAR_TRABAJO_PREFIX)) {
      const enSuEquipo = await lugarTrabajoPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese lugar de trabajo no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(BOTE_PREFIX)) {
      const enSuEquipo = await botePerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese bote no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(RUTA_BOTE_PREFIX)) {
      const enSuEquipo = await rutaBotePerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Esa ruta no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(MAQUINA_PREFIX)) {
      const enSuEquipo = await maquinaPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Esa máquina no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && (clave.startsWith(BITACORA_BOTE_PREFIX) || clave.startsWith(BITACORA_REBOTE_PREFIX))) {
      const enSuEquipo = await bitacoraBotePerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese reporte no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(BITACORA_MAQUINARIA_PREFIX)) {
      const enSuEquipo = await bitacoraMaquinariaPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese reporte no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(BITACORA_INGRESO_COMBUSTIBLE_PREFIX)) {
      const enSuEquipo = registroPorDeptoPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese reporte no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && clave.startsWith(BITACORA_MAQUINARIA_OTROS_PREFIX)) {
      const enSuEquipo = registroPorDeptoPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese reporte no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "jefatura" && (clave.startsWith(BITACORA_OBS_DIARIA_PREFIX) || clave.startsWith(BITACORA_OBS_REBOTE_PREFIX))) {
      const enSuEquipo = registroPorDeptoPerteneceAEquipo(propiedad, clave, req.usuario.puesto);
      if (!enSuEquipo) return res.status(403).json({ error: "Ese reporte no es de tu departamento.", codigo: "sin_permiso" });
    }
    if (req.usuario.rol === "empleado" && !esClavePropiaDeEmpleado(clave, req.usuario.empleadoClave)) {
      return res.status(403).json({ error: "Ese registro no es tuyo.", codigo: "sin_permiso" });
    }
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// PUT /api/datos/:clave — equivale a storage.set
//
// Detecta escritura concurrente: si el cliente manda `version` y ya no es la
// vigente, se rechaza con 409 en vez de pisar el trabajo de otra persona.
//
// No usa A.requiereEscritura porque jefatura SÍ puede escribir, pero solo en
// horas_extra: de su propio equipo — un permiso que depende de la clave, así
// que se resuelve aquí en vez de en un middleware genérico por rol.
// --------------------------------------------------------------------------
router.put("/:clave(*)", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    const clave = req.params.clave;
    const valor = req.body?.valor;
    const versionEsperada = req.body?.version;

    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });
    if (!claveValida(clave)) return res.status(400).json({ error: "Clave inválida." });
    if (!(await puedeEscribirClave(req.usuario, propiedad, clave, valor))) {
      return res.status(403).json({
        error: "Tu cuenta no tiene permiso para modificar esto.",
        codigo: "sin_permiso",
      });
    }
    if (typeof valor !== "string") {
      return res.status(400).json({ error: "El campo 'valor' debe ser texto." });
    }
    if (Buffer.byteLength(valor, "utf8") > MAX_VALOR_BYTES) {
      return res.status(413).json({
        error: "El documento supera el límite de " + MAX_VALOR_BYTES / 1024 / 1024 + " MB.",
      });
    }

    const resultado = await conActor(actorDe(req), async (c) => {
      if (versionEsperada !== undefined && versionEsperada !== null) {
        const actual = await c.query(
          "SELECT version FROM documentos WHERE propiedad_id = $1 AND clave = $2 FOR UPDATE",
          [propiedad, clave]
        );
        if (actual.rows[0] && actual.rows[0].version !== Number(versionEsperada)) {
          return { conflicto: true, versionActual: actual.rows[0].version };
        }
      }

      // Se guarda el valor ANTERIOR solo para cat_empleado:* — es lo único
      // que necesita sincronizarCuentaEmpleado (detectar que ARCHIVADO pasó
      // de true a false, para reactivar la cuenta) y así se evita el costo
      // en cualquier otro tipo de escritura.
      let valorAnterior = null;
      if (clave.startsWith(EMPLEADO_PREFIX)) {
        const previo = await c.query(
          "SELECT valor FROM documentos WHERE propiedad_id = $1 AND clave = $2",
          [propiedad, clave]
        );
        valorAnterior = previo.rows[0] ? previo.rows[0].valor : null;
      }

      const { rows } = await c.query(
        `INSERT INTO documentos (propiedad_id, clave, valor, creado_por, actualizado_por)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (propiedad_id, clave) DO UPDATE
           SET valor = EXCLUDED.valor,
               version = documentos.version + 1,
               actualizado_en = now(),
               actualizado_por = EXCLUDED.actualizado_por,
               eliminado_en = NULL,
               eliminado_por = NULL
         RETURNING clave, version, actualizado_en`,
        [propiedad, clave, valor, req.usuario.id]
      );
      return { fila: rows[0], valorAnterior };
    });

    if (resultado.conflicto) {
      return res.status(409).json({
        error: "Otra persona modificó este registro mientras lo editabas.",
        codigo: "conflicto_version",
        versionActual: resultado.versionActual,
      });
    }
    await sincronizarCuentaEmpleado(propiedad, clave, valor, resultado.valorAnterior, req.usuario.id);
    res.json(resultado.fila);
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// POST /api/datos/_backfill-cuentas-empleado — crea de una vez las cuentas
// de todos los empleados activos que YA tenían nombre/apellidos/cédula/
// número de empleado completos desde ANTES de que existiera el alta
// automática (sincronizarCuentaEmpleado solo se dispara al GUARDAR el
// expediente — un empleado que nunca se volvió a guardar después de este
// cambio, nunca la disparó). Sin esto, RRHH tendría que abrir y volver a
// guardar cada expediente uno por uno para que le aparezca la cuenta.
// --------------------------------------------------------------------------
router.post("/_backfill-cuentas-empleado", A.requiereEscritura, async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });

    const { rows } = await query(
      `SELECT clave, valor FROM documentos
        WHERE propiedad_id = $1 AND tipo = 'cat_empleado' AND eliminado_en IS NULL
          AND valor_json->>'ARCHIVADO' IS DISTINCT FROM 'true'`,
      [propiedad]
    );

    const vinculadasAntes = new Set(
      (await query(
        "SELECT empleado_clave FROM usuarios WHERE propiedad_id = $1 AND empleado_clave IS NOT NULL",
        [propiedad]
      )).rows.map((r) => r.empleado_clave)
    );

    for (const fila of rows) {
      if (vinculadasAntes.has(fila.clave)) continue;
      await sincronizarCuentaEmpleado(propiedad, fila.clave, fila.valor, null, req.usuario.id);
    }

    const vinculadasDespues = (await query(
      "SELECT empleado_clave FROM usuarios WHERE propiedad_id = $1 AND empleado_clave IS NOT NULL",
      [propiedad]
    )).rows.map((r) => r.empleado_clave);
    const creadas = vinculadasDespues.filter((c) => !vinculadasAntes.has(c)).length;

    res.json({ revisadas: rows.length, creadas });
  } catch (e) {
    next(e);
  }
});

// --------------------------------------------------------------------------
// DELETE /api/datos/:clave — borrado LÓGICO
//
// Nunca se borra la fila: se marca eliminado_en. El histórico conserva todas
// las versiones y el registro se puede restaurar. Para contratos de personal
// eso no es opcional.
//
// No usa A.requiereEscritura a secas porque jefatura SÍ puede borrar, pero
// solo cat_horario:/cat_lugar_trabajo: de su propio departamento — un
// permiso que depende de la clave, igual que puedeEscribirClave arriba (ver
// puedeBorrarClave).
// --------------------------------------------------------------------------
router.delete("/:clave(*)", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    const clave = req.params.clave;
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });
    if (!claveValida(clave)) return res.status(400).json({ error: "Clave inválida." });
    if (!(await puedeBorrarClave(req.usuario, propiedad, clave))) {
      return res.status(403).json({
        error: "Tu cuenta no tiene permiso para eliminar esto.",
        codigo: "sin_permiso",
      });
    }

    const resultado = await conActor(actorDe(req), async (c) => {
      const { rows } = await c.query(
        `UPDATE documentos
            SET eliminado_en = now(), eliminado_por = $3, version = version + 1
          WHERE propiedad_id = $1 AND clave = $2 AND eliminado_en IS NULL
          RETURNING clave, version`,
        [propiedad, clave, req.usuario.id]
      );
      return rows[0];
    });

    if (!resultado) return res.status(404).json({ error: "No encontrado", clave });
    res.json({ clave, eliminado: true, version: resultado.version });
  } catch (e) {
    next(e);
  }
});

// Jefatura no tiene "página de RH": nada de histórico (bitácora interna).
// Documentos congelados (contratos, colillas, cartas...) es distinto: ahí sí
// puede leer, pero SOLO los suyos propios — ver el router `emitidos` más
// abajo, que ya no usa esta función y en su lugar fuerza su propia cédula.
function bloquearJefatura(req, res, next) {
  if (req.usuario.rol === "jefatura") {
    return res.status(403).json({ error: "Tu cuenta no tiene acceso a esto.", codigo: "sin_permiso" });
  }
  next();
}

// Un empleado sí debe poder leer /api/documentos (sus propios contratos,
// colillas, amonestaciones — ver emitidos.get más abajo, que además fuerza
// la cédula propia), pero no /api/historial: es la bitácora interna de RRHH,
// con notas que no son de autoservicio.
function bloquearEmpleado(req, res, next) {
  if (req.usuario.rol === "empleado") {
    return res.status(403).json({ error: "Tu cuenta no tiene acceso a esto.", codigo: "sin_permiso" });
  }
  next();
}

// ==========================================================================
// Histórico
//
// Va en un router aparte, montado en /api/historial, porque la ruta comodín
// /:clave(*) de arriba se tragaría cualquier subruta que colgara de /api/datos.
// ==========================================================================
const historial = express.Router();
historial.use(A.requiereSesion, A.exigeCambioPassword, bloquearJefatura, bloquearEmpleado);

const ACCIONES_HISTORIAL_VALIDAS = new Set(["crear", "actualizar", "eliminar", "restaurar"]);

historial.get("/", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    const clave = req.query.clave;
    const limite = Math.min(Number(req.query.limite) || 100, 500);
    // Filtrar por acción (ej. "eliminar") ANTES de aplicar el límite — si no,
    // "últimas 500 acciones" cuenta cualquier cambio (aprobar horas, editar
    // una ficha...) y una eliminación de hace meses, con suficiente actividad
    // normal de por medio, puede quedar fuera de esas 500 aunque sea la única
    // que de verdad importa para encontrarla (ver "🗑️ Ver documentos
    // eliminados" en Archivo, vscode_project/app.js).
    const accion = ACCIONES_HISTORIAL_VALIDAS.has(req.query.accion) ? req.query.accion : null;
    // Igual que "accion": sin esto, "últimas 500 acciones de la propiedad"
    // las llena el sincronizador automático del reloj marcador (escribe
    // horas_extra: cada pocos minutos, para cualquier empleado) y un cambio
    // de ficha (cat_empleado:) de hace apenas unas horas puede quedar
    // completamente fuera de esas 500 — ver "🔎 Buscar en todo el historial"
    // en vscode_project/app.js, que depende de este filtro para ser útil.
    const prefijo = typeof req.query.prefijo === "string" && req.query.prefijo ? req.query.prefijo : null;
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });

    // actor_email queda grabado tal cual inició sesión quien hizo el cambio
    // (ver set_config('app.actor_email', ...) en db.js) — el LEFT JOIN suma
    // el nombre para mostrar en vez del correo; si esa cuenta ya no existe
    // (usuario eliminado) actor_nombre sale null y el front cae de vuelta al
    // correo.
    if (clave) {
      const { rows } = await query(
        `SELECT h.version, h.valor, h.accion, h.actor_email, u.nombre AS actor_nombre, host(h.actor_ip) AS ip, h.creado_en
           FROM documentos_historial h
           LEFT JOIN usuarios u ON lower(u.email) = lower(h.actor_email)
          WHERE h.propiedad_id = $1 AND h.clave = $2
          ORDER BY h.version DESC, h.id DESC
          LIMIT $3`,
        [propiedad, clave, limite]
      );
      return res.json({ clave, versiones: rows });
    }

    // Sin clave: actividad reciente de toda la propiedad (o acotada por
    // acción y/o prefijo de clave puntual, ver accion/prefijo arriba).
    const condiciones = ["h.propiedad_id = $1"];
    const params = [propiedad];
    if (accion) { params.push(accion); condiciones.push(`h.accion = $${params.length}`); }
    if (prefijo) { params.push(prefijo + "%"); condiciones.push(`h.clave LIKE $${params.length}`); }
    params.push(limite);
    const { rows } = await query(
      `SELECT h.clave, h.version, h.accion, h.actor_email, u.nombre AS actor_nombre, h.creado_en
         FROM documentos_historial h
         LEFT JOIN usuarios u ON lower(u.email) = lower(h.actor_email)
        WHERE ${condiciones.join(" AND ")}
        ORDER BY h.id DESC
        LIMIT $${params.length}`,
      params
    );
    res.json({ actividad: rows });
  } catch (e) {
    next(e);
  }
});

// ==========================================================================
// Documentos emitidos (contratos congelados)
// ==========================================================================
const emitidos = express.Router();
// A diferencia de /api/historial, aquí NO se bloquea a jefatura por
// completo: puede leer (nunca escribir — eso sigue exigiendo
// A.requiereEscritura) SOLO sus propios documentos, para "Mi información"
// (ver GET / y GET /:id/archivo más abajo, que fuerzan su propia cédula
// igual que ya hacían para el rol empleado).
emitidos.use(A.requiereSesion, A.exigeCambioPassword);

// POST /api/documentos — congela un archivo tal como se generó
emitidos.post("/", A.requiereEscritura, async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });

    const b = req.body || {};
    const base64 = String(b.contenidoBase64 || "");
    if (!base64) return res.status(400).json({ error: "Falta el contenido del archivo." });

    const contenido = Buffer.from(base64, "base64");
    if (!contenido.length) return res.status(400).json({ error: "El archivo llegó vacío." });
    if (contenido.length > MAX_ARCHIVO_BYTES) {
      return res.status(413).json({
        error: "El archivo supera el límite de " + MAX_ARCHIVO_BYTES / 1024 / 1024 + " MB.",
      });
    }

    const sha256 = crypto.createHash("sha256").update(contenido).digest("hex");

    const { rows } = await query(
      `INSERT INTO documentos_emitidos
         (propiedad_id, clave_origen, tipo, titulo, empleado_cedula, empleado_nombre,
          nombre_archivo, mime, tamano_bytes, sha256, contenido, emitido_por, emitido_por_email)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id, sha256, emitido_en, tamano_bytes`,
      [
        propiedad,
        b.claveOrigen || null,
        String(b.tipo || "documento"),
        String(b.titulo || b.nombreArchivo || "Documento"),
        b.empleadoCedula || null,
        b.empleadoNombre || null,
        String(b.nombreArchivo || "documento.pdf"),
        String(b.mime || "application/pdf"),
        contenido.length,
        sha256,
        contenido,
        req.usuario.id,
        req.usuario.email,
      ]
    );
    res.status(201).json(rows[0]);
  } catch (e) {
    next(e);
  }
});

// GET /api/documentos — lista (sin traer los binarios)
emitidos.get("/", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    if (!propiedad) return res.status(400).json({ error: "Sin propiedad asignada." });
    const limite = Math.min(Number(req.query.limite) || 200, 1000);

    const filtros = ["propiedad_id = $1"];
    const params = [propiedad];
    // Un empleado (y una jefatura, que aquí NUNCA ve documentos ajenos) solo
    // ve SUS PROPIOS documentos: la cédula la pone el servidor desde la
    // sesión, ignorando lo que mande el cliente. master/gerente sí pueden
    // pedir la de otra persona (RRHH consultando el expediente de alguien).
    if (req.usuario.rol === "empleado" || req.usuario.rol === "jefatura") {
      params.push(String(req.usuario.cedula || ""));
      filtros.push("empleado_cedula = $" + params.length);
    } else if (req.query.cedula) {
      params.push(String(req.query.cedula));
      filtros.push("empleado_cedula = $" + params.length);
    }
    if (req.query.tipo) {
      params.push(String(req.query.tipo));
      filtros.push("tipo = $" + params.length);
    }
    // estadoFirma es solo para tipo=contrato (ver PATCH .../enviar-firma,
    // /firmar, /rechazar-firma más abajo) — filtra la bandeja del contador
    // jefe sin tener que traer todos los documentos y filtrar en el cliente.
    if (req.query.estadoFirma === "pendiente") {
      filtros.push("enviado_firma_en IS NOT NULL AND firmado_en IS NULL AND rechazado_firma_en IS NULL");
    } else if (req.query.estadoFirma === "firmado") {
      filtros.push("firmado_en IS NOT NULL");
    } else if (req.query.estadoFirma === "rechazado") {
      filtros.push("rechazado_firma_en IS NOT NULL");
    }
    params.push(limite);

    const { rows } = await query(
      `SELECT id, clave_origen, tipo, titulo, empleado_cedula, empleado_nombre,
              nombre_archivo, mime, tamano_bytes, sha256,
              emitido_por_email, emitido_en, anulado_en, anulado_motivo,
              enviado_firma_en, enviado_firma_por_email,
              firmado_en, firmado_por_email,
              rechazado_firma_en, rechazado_firma_por_email, rechazado_firma_motivo
         FROM documentos_emitidos
        WHERE ${filtros.join(" AND ")}
        ORDER BY emitido_en DESC
        LIMIT $${params.length}`,
      params
    );
    res.json({ documentos: rows });
  } catch (e) {
    next(e);
  }
});

// GET /api/documentos/:id/archivo — descarga el binario congelado
emitidos.get("/:id/archivo", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    const { rows } = await query(
      `SELECT nombre_archivo, mime, contenido, sha256, propiedad_id, empleado_cedula
         FROM documentos_emitidos WHERE id = $1`,
      [req.params.id]
    );
    const d = rows[0];
    if (!d) return res.status(404).json({ error: "Documento no encontrado." });
    if (d.propiedad_id !== propiedad && !puedeVerCualquierPropiedad(req.usuario.rol)) {
      return res.status(403).json({ error: "Ese documento pertenece a otra propiedad." });
    }
    if ((req.usuario.rol === "empleado" || req.usuario.rol === "jefatura") && d.empleado_cedula !== req.usuario.cedula) {
      return res.status(403).json({ error: "Ese documento no es tuyo." });
    }

    res.setHeader("Content-Type", d.mime);
    res.setHeader("Content-Length", d.contenido.length);
    res.setHeader("X-Documento-SHA256", d.sha256);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="' + d.nombre_archivo.replace(/[^\w.\- ]/g, "_") + '"'
    );
    res.end(d.contenido);
  } catch (e) {
    if (e.code === "22P02") return res.status(400).json({ error: "Identificador inválido." });
    next(e);
  }
});

// GET /api/documentos/:id/archivo-firmado — descarga el PDF REALMENTE
// FIRMADO (distinto del original que genera el sistema, ver PATCH .../firmar).
// Mismo control de acceso que /:id/archivo.
emitidos.get("/:id/archivo-firmado", async (req, res, next) => {
  try {
    const propiedad = propiedadDe(req);
    const { rows } = await query(
      `SELECT nombre_archivo_firmado, mime_firmado, contenido_firmado, propiedad_id, empleado_cedula
         FROM documentos_emitidos WHERE id = $1`,
      [req.params.id]
    );
    const d = rows[0];
    if (!d || !d.contenido_firmado) return res.status(404).json({ error: "Todavía no hay un PDF firmado para este documento." });
    if (d.propiedad_id !== propiedad && !puedeVerCualquierPropiedad(req.usuario.rol)) {
      return res.status(403).json({ error: "Ese documento pertenece a otra propiedad." });
    }
    if ((req.usuario.rol === "empleado" || req.usuario.rol === "jefatura") && d.empleado_cedula !== req.usuario.cedula) {
      return res.status(403).json({ error: "Ese documento no es tuyo." });
    }

    res.setHeader("Content-Type", d.mime_firmado || "application/pdf");
    res.setHeader("Content-Length", d.contenido_firmado.length);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="' + (d.nombre_archivo_firmado || "contrato_firmado.pdf").replace(/[^\w.\- ]/g, "_") + '"'
    );
    res.end(d.contenido_firmado);
  } catch (e) {
    if (e.code === "22P02") return res.status(400).json({ error: "Identificador inválido." });
    next(e);
  }
});

// PATCH /api/documentos/:id/anular — no borra, marca como anulado
emitidos.patch("/:id/anular", A.requiereEscritura, async (req, res, next) => {
  try {
    const motivo = String(req.body?.motivo || "").trim();
    if (!motivo) return res.status(400).json({ error: "Indica el motivo de la anulación." });

    const { rows } = await query(
      `UPDATE documentos_emitidos
          SET anulado_en = now(), anulado_por = $2, anulado_motivo = $3
        WHERE id = $1 AND anulado_en IS NULL
        RETURNING id, anulado_en`,
      [req.params.id, req.usuario.id, motivo]
    );
    if (!rows[0]) return res.status(404).json({ error: "Documento no encontrado o ya anulado." });
    res.json(rows[0]);
  } catch (e) {
    if (e.code === "22P02") return res.status(400).json({ error: "Identificador inválido." });
    next(e);
  }
});

// ---- Bandeja de firma de contratos (ver migrations/009_firma_contratos.sql) ----
//
// A diferencia de /anular arriba, estas tres rutas sí verifican la
// propiedad del documento a mano (fetch-then-check, igual que ya hace GET
// /:id/archivo): el firmante (consultor, ve las 5 propiedades) necesita
// poder tocar contratos de cualquiera, pero un gerente solo debe poder
// mandar a firma los de la suya.
async function documentoDeContratoConAcceso(req, res) {
  const { rows } = await query(
    `SELECT id, propiedad_id, tipo FROM documentos_emitidos WHERE id = $1`,
    [req.params.id]
  );
  const d = rows[0];
  if (!d) {
    res.status(404).json({ error: "Documento no encontrado." });
    return null;
  }
  const propiedad = propiedadDe(req);
  if (d.propiedad_id !== propiedad && !puedeVerCualquierPropiedad(req.usuario.rol)) {
    res.status(403).json({ error: "Ese documento pertenece a otra propiedad." });
    return null;
  }
  if (d.tipo !== "contrato") {
    res.status(400).json({ error: "Esta acción solo aplica a contratos." });
    return null;
  }
  return d;
}

// PATCH /api/documentos/:id/enviar-firma — RRHH/gerencia manda un contrato
// ya generado a la bandeja del contador jefe. También sirve para reenviarlo
// después de un rechazo: limpia el rechazo anterior en vez de acumularlo.
emitidos.patch("/:id/enviar-firma", A.requiereEscritura, async (req, res, next) => {
  try {
    const d = await documentoDeContratoConAcceso(req, res);
    if (!d) return;

    const { rows } = await query(
      `UPDATE documentos_emitidos
          SET enviado_firma_en = now(), enviado_firma_por = $2, enviado_firma_por_email = $3,
              rechazado_firma_en = NULL, rechazado_firma_por = NULL,
              rechazado_firma_por_email = NULL, rechazado_firma_motivo = NULL
        WHERE id = $1 AND anulado_en IS NULL AND firmado_en IS NULL
        RETURNING id, enviado_firma_en`,
      [req.params.id, req.usuario.id, req.usuario.email]
    );
    if (!rows[0]) return res.status(409).json({ error: "Este contrato ya está firmado o fue anulado." });
    res.json(rows[0]);
  } catch (e) {
    if (e.code === "22P02") return res.status(400).json({ error: "Identificador inválido." });
    next(e);
  }
});

// PATCH /api/documentos/:id/firmar — solo la cuenta con
// usuarios.puede_firmar_contratos. Exige que ya se haya enviado a firma
// antes (no se firma cualquier documento suelto sin pasar por ahí).
// Pedido explícito del usuario (integridad legal): ya no basta con
// confirmar sin más — hay que subir de regreso el PDF realmente firmado,
// que queda guardado en la misma fila (ver migrations/010_firma_contrato_pdf.sql)
// y se descarga aparte en GET /:id/archivo-firmado.
emitidos.patch("/:id/firmar", A.requiereFirmaContratos, async (req, res, next) => {
  try {
    const d = await documentoDeContratoConAcceso(req, res);
    if (!d) return;

    const b = req.body || {};
    const base64 = String(b.archivoBase64 || "");
    if (!base64) return res.status(400).json({ error: "Hay que subir el PDF firmado para confirmar la firma." });
    const contenido = Buffer.from(base64, "base64");
    if (!contenido.length) return res.status(400).json({ error: "El archivo llegó vacío." });
    if (contenido.length > MAX_ARCHIVO_FIRMADO_BYTES) {
      return res.status(413).json({
        error: "El PDF firmado supera el límite de " + (MAX_ARCHIVO_FIRMADO_BYTES / 1024 / 1024) + " MB.",
      });
    }

    const { rows } = await query(
      `UPDATE documentos_emitidos
          SET firmado_en = now(), firmado_por = $2, firmado_por_email = $3,
              contenido_firmado = $4, mime_firmado = $5, nombre_archivo_firmado = $6, tamano_bytes_firmado = $7
        WHERE id = $1 AND enviado_firma_en IS NOT NULL AND firmado_en IS NULL
              AND rechazado_firma_en IS NULL AND anulado_en IS NULL
        RETURNING id, firmado_en`,
      [
        req.params.id, req.usuario.id, req.usuario.email,
        contenido, String(b.mime || "application/pdf"), String(b.nombreArchivo || "contrato_firmado.pdf"), contenido.length,
      ]
    );
    if (!rows[0]) return res.status(409).json({ error: "Este contrato no está pendiente de firma." });
    res.json(rows[0]);
  } catch (e) {
    if (e.code === "22P02") return res.status(400).json({ error: "Identificador inválido." });
    next(e);
  }
});

// PATCH /api/documentos/:id/rechazar-firma — igual que firmar, pero deja
// constancia del motivo para que RRHH sepa qué corregir antes de reenviarlo.
emitidos.patch("/:id/rechazar-firma", A.requiereFirmaContratos, async (req, res, next) => {
  try {
    const motivo = String(req.body?.motivo || "").trim();
    if (!motivo) return res.status(400).json({ error: "Indica el motivo del rechazo." });

    const d = await documentoDeContratoConAcceso(req, res);
    if (!d) return;

    const { rows } = await query(
      `UPDATE documentos_emitidos
          SET rechazado_firma_en = now(), rechazado_firma_por = $2,
              rechazado_firma_por_email = $3, rechazado_firma_motivo = $4
        WHERE id = $1 AND enviado_firma_en IS NOT NULL AND firmado_en IS NULL
              AND rechazado_firma_en IS NULL AND anulado_en IS NULL
        RETURNING id, rechazado_firma_en`,
      [req.params.id, req.usuario.id, req.usuario.email, motivo]
    );
    if (!rows[0]) return res.status(409).json({ error: "Este contrato no está pendiente de firma." });
    res.json(rows[0]);
  } catch (e) {
    if (e.code === "22P02") return res.status(400).json({ error: "Identificador inválido." });
    next(e);
  }
});

module.exports = { datos: router, historial, emitidos, propiedadDe };
