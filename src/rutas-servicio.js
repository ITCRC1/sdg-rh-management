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

module.exports = router;
