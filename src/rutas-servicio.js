// --------------------------------------------------------------------------
// /api/servicio — lecturas de SOLO CONSULTA para otras apps del grupo.
//
// Owner, 2026-12-11: «con headcount por departamento puedes usar el app de SDG
// para ver cuánta gente tiene y el app de FinPlan para ver qué tienen en
// presupuesto». FinPlan le pregunta a SDG cuánta gente activa hay por
// departamento y la compara contra las posiciones del Budget.
//
// ⚠️ No usa la sesión de un usuario: entra con la llave SERVICIO_API_KEY
// (variable de entorno del servicio, nunca en el repo). Sin la variable, la
// ruta responde 503: no hay llave por defecto que alguien pueda adivinar.
//
// ⚠️ Devuelve lo mínimo: nombre, departamento, puesto y fecha de ingreso.
// Nada de cédula, salario, cuentas ni datos personales.
// --------------------------------------------------------------------------
const express = require("express");
const crypto = require("crypto");
const { query } = require("./db");

const router = express.Router();
const EMPLEADO_PREFIX = "cat_empleado:";
const PUESTO_PREFIX = "cat_puesto:";

// `valor` se guarda como TEXTO JSON (igual que lo lee rutas-datos.js con JSON.parse).
// Leerlo como objeto daba 151 personas sin departamento ni puesto: ninguna se ubicaba.
function leerValor(v) {
  if (v && typeof v === "object") return v;
  try { return JSON.parse(v || "{}") || {}; } catch { return {}; }
}

function llaveValida(dada) {
  const esperada = process.env.SERVICIO_API_KEY || "";
  if (!esperada || !dada) return false;
  const a = Buffer.from(String(dada)), b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function fechaISO(str) {
  const s = String(str || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (!m) return null;
  let dia = Number(m[1]), mes = Number(m[2]);
  if (mes > 12 && dia <= 12) [dia, mes] = [mes, dia];
  if (mes < 1 || mes > 12) return null;
  return `${m[3]}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`;
}

router.use((req, res, next) => {
  if (!process.env.SERVICIO_API_KEY) return res.status(503).json({ error: "Servicio no configurado." });
  if (!llaveValida(req.get("x-api-key"))) return res.status(401).json({ error: "Llave inválida." });
  next();
});

// GET /api/servicio/personal-activo?propiedad=corcovado
router.get("/personal-activo", async (req, res, next) => {
  try {
    const propiedad = String(req.query.propiedad || "corcovado");
    const { rows } = await query(
      `SELECT clave, valor FROM documentos
        WHERE propiedad_id = $1 AND eliminado_en IS NULL
          AND (clave LIKE 'cat\\_empleado:%' ESCAPE '\\' OR clave LIKE 'cat\\_puesto:%' ESCAPE '\\')`,
      [propiedad]
    );
    const puestos = {};
    rows.filter((r) => r.clave.startsWith(PUESTO_PREFIX))
      .forEach((r) => { puestos[r.clave.slice(PUESTO_PREFIX.length)] = leerValor(r.valor); });
    const personas = rows
      .filter((r) => r.clave.startsWith(EMPLEADO_PREFIX))
      .map((r) => leerValor(r.valor))
      .filter((e) => !e.ARCHIVADO)
      .map((e) => {
        const p = (e.PUESTO_KEY && puestos[e.PUESTO_KEY]) || {};
        return {
          nombre: String(e.NOMBRE || e.NOMBRE_EMP || "").trim(),
          apellidos: String(e.APELLIDOS || e.APELLIDOS_EMP || "").trim(),
          departamento: String(e.DEPARTAMENTO_EMP || p.DEPARTAMENTO_MINISTERIO || "").trim(),
          puesto: String(p.PUESTO || "").trim(),
          fecha_ingreso: fechaISO(e.FECHA_INGRESO_EMP),
        };
      });
    res.json({ propiedad, generado: new Date().toISOString(), personas });
  } catch (e) {
    next(e);
  }
});

// GET /api/servicio/horarios?propiedad=corcovado&desde=2026-12-07&hasta=2026-12-13
//
// Owner, 2026-12-12: «poner un tab por departamento del labour schedule… a la par de
// headcount; los horarios del personal están en el app de SDG». Devuelve, para el
// rango, los turnos asignados (módulo Horarios: horario_asignado:<empleado>:<fecha>)
// con el turno y el lugar ya resueltos. Misma regla de lo mínimo que personal-activo:
// nombre, departamento y puesto; nada de cédula, salario ni contacto. Rango máximo
// de 62 días.
const HORARIO_PREFIX = "cat_horario:";
const LUGAR_PREFIX = "cat_lugar_trabajo:";
const ASIGNADO_PREFIX = "horario_asignado:";

function tramosDe(h) {
  if (!h) return [];
  if (h.TIPO === "quebrado")
    return [[h.HORA_INICIO_1, h.HORA_FIN_1], [h.HORA_INICIO_2, h.HORA_FIN_2]].filter((t) => t[0] && t[1]);
  return h.HORA_INICIO && h.HORA_FIN ? [[h.HORA_INICIO, h.HORA_FIN]] : [];
}

router.get("/horarios", async (req, res, next) => {
  try {
    const propiedad = String(req.query.propiedad || "corcovado");
    const desde = fechaISO(req.query.desde), hasta = fechaISO(req.query.hasta);
    if (!desde || !hasta || desde > hasta) return res.status(422).json({ error: "Rango de fechas inválido." });
    if ((new Date(hasta) - new Date(desde)) / 86400000 > 62) return res.status(422).json({ error: "Máximo 62 días." });
    const { rows } = await query(
      `SELECT clave, valor FROM documentos
        WHERE propiedad_id = $1 AND eliminado_en IS NULL
          AND (clave LIKE 'cat\\_empleado:%' ESCAPE '\\' OR clave LIKE 'cat\\_puesto:%' ESCAPE '\\'
               OR clave LIKE 'cat\\_horario:%' ESCAPE '\\' OR clave LIKE 'cat\\_lugar\\_trabajo:%' ESCAPE '\\'
               OR (clave LIKE 'horario\\_asignado:%' ESCAPE '\\'
                   AND split_part(clave, ':', 3) BETWEEN $2 AND $3))`,
      [propiedad, desde, hasta]
    );
    const por = { [EMPLEADO_PREFIX]: {}, [PUESTO_PREFIX]: {}, [HORARIO_PREFIX]: {}, [LUGAR_PREFIX]: {} };
    const asignados = [];
    for (const r of rows) {
      if (r.clave.startsWith(ASIGNADO_PREFIX)) { asignados.push(r); continue; }
      for (const pre of Object.keys(por))
        if (r.clave.startsWith(pre)) por[pre][r.clave] = leerValor(r.valor);
    }
    const personas = [], indice = {};
    const persona = (claveEmp) => {
      if (claveEmp in indice) return indice[claveEmp];
      const e = por[EMPLEADO_PREFIX][claveEmp];
      if (!e) return null;
      const p = (e.PUESTO_KEY && por[PUESTO_PREFIX][PUESTO_PREFIX + e.PUESTO_KEY]) ||
                (e.PUESTO_KEY && por[PUESTO_PREFIX][e.PUESTO_KEY]) || {};
      indice[claveEmp] = personas.length;
      personas.push({
        nombre: String(e.NOMBRE || e.NOMBRE_EMP || "").trim(),
        apellidos: String(e.APELLIDOS || e.APELLIDOS_EMP || "").trim(),
        departamento: String(e.DEPARTAMENTO_EMP || p.DEPARTAMENTO_MINISTERIO || "").trim(),
        puesto: String(p.PUESTO || "").trim(),
        fecha_ingreso: fechaISO(e.FECHA_INGRESO_EMP),
        archivado: !!e.ARCHIVADO,
      });
      return indice[claveEmp];
    };
    const asignaciones = [];
    for (const r of asignados) {
      // horario_asignado:<empleadoKey>:<fechaISO> — el empleadoKey puede llevar «:».
      const resto = r.clave.slice(ASIGNADO_PREFIX.length);
      const fecha = resto.slice(resto.lastIndexOf(":") + 1);
      const emp = resto.slice(0, resto.lastIndexOf(":"));
      const i = persona(emp.startsWith(EMPLEADO_PREFIX) ? emp : EMPLEADO_PREFIX + emp);
      if (i === null) continue;
      const v = leerValor(r.valor);
      const h = por[HORARIO_PREFIX][v.HORARIO_KEY] || por[HORARIO_PREFIX][HORARIO_PREFIX + v.HORARIO_KEY];
      const l = por[LUGAR_PREFIX][v.LUGAR_KEY] || por[LUGAR_PREFIX][LUGAR_PREFIX + v.LUGAR_KEY] || {};
      asignaciones.push({
        persona: i, fecha,
        turno: h ? String(h.NOMBRE || "").trim() : "",
        tipo: h ? String(h.TIPO || "") : "",
        tramos: tramosDe(h),
        lugar: String(l.NOMBRE || "").trim(),
      });
    }
    res.json({ propiedad, desde, hasta, generado: new Date().toISOString(), personas, asignaciones });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
