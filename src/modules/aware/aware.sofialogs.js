/**
 * Logs auditables de SOFIA — pedido del usuario 2026-12-04 para el requisito
 * de Claro: consentimiento tácito del tratamiento de datos + log de cada
 * interacción. Se arman desde v_voicebot_result de Aware (Retell dejó de
 * sincronizar el 2026-10-05, Aware sí está al día) y se guardan en
 * sofia_consent_log / sofia_interaction_log. Corre con el sync del espejo.
 *
 * Aware no trae tiempos por turno (transcript_object = [{role, content}]),
 * así que la hora del aviso es la hora de inicio de la llamada: el aviso es
 * siempre la primera intervención de SOFIA.
 *
 * Acción del cliente frente al aviso:
 *   - colgo_durante_aviso: cortó el cliente (user_hangup) sin haber hablado;
 *   - sin_respuesta: no habló y la llamada terminó por otra causa;
 *   - permanecio: respondió después del aviso (aceptación tácita).
 *
 * Verificado 2026-12-04: hoy la primera intervención es un saludo ("Soy
 * Sofía…") y no menciona el tratamiento de datos; `aviso_menciona_datos` lo
 * deja explícito por llamada en vez de suponerlo.
 */
import { db } from '../../db/knex.js';
import { awareQuery } from './aware.db.js';

const CHUNK = 500;
const BACKFILL_FROM = '2026-11-01';
const AGENTE = { 12: 'sofia_hogar_agent', 13: 'sofia_tyt_agent' };
const RX_DATOS = /tratamiento de (tus |sus )?datos|datos personales|habeas data|grabad[ao]|grabaci[oó]n/i;
const RESULTADO = {
  call_transfer: 'transferida a asesor',
  user_hangup: 'el cliente colgó',
  agent_hangup: 'SOFIA finalizó',
  inactivity: 'inactividad del cliente',
};
const REGLA = {
  colgo_durante_aviso: 'El cliente colgó (user_hangup) sin intervenir después del aviso',
  sin_respuesta: 'El cliente no intervino; la llamada terminó por otra causa',
  permanecio: 'El cliente intervino después del aviso y continuó la llamada',
};

const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const todayCo = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

/** 'YYYY-MM-DD' + 'HH:MM:SS.ffffff' (+ segundos) → 'YYYY-MM-DD HH:MM:SS.mmm' (hora Colombia). */
function localTs(fecha, hora, plusSec = 0) {
  const d = new Date(`${fecha}T${String(hora).slice(0, 12)}Z`);
  d.setTime(d.getTime() + plusSec * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 23);
}

/** Recorta al tamaño de la columna (TELEFONO de Retell a veces trae texto libre). */
const cut = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

export function buildSofiaLogs(r) {
  const turns = (parse(r.transcript_object) || []).filter((t) => t && t.content);
  const ca = parse(r.call_analysis) || {};
  const cad = ca.custom_analysis_data || {};
  const nombreIa = 'SOFIA';
  const inicio = localTs(r.fecha, r.hora);
  const fin = r.duracion != null ? localTs(r.fecha, r.hora, Number(r.duracion)) : null;
  const firstAgent = turns.find((t) => t.role === 'agent');
  const firstUserIdx = turns.findIndex((t) => t.role === 'user');
  const turnosIa = turns.filter((t) => t.role === 'agent').length;
  const turnosCliente = turns.filter((t) => t.role === 'user').length;

  const accion =
    firstUserIdx >= 0 ? 'permanecio' : r.hangup_reason === 'user_hangup' ? 'colgo_durante_aviso' : 'sin_respuesta';
  const tipificacion = cut(cad.CODIGO_TIPIFICACIONIA, 64);

  const eventos = [{ evento: 'inicio_llamada', detalle: `Entra la llamada a ${AGENTE[r.proyecto_id]}` }];
  if (firstAgent) eventos.push({ evento: 'aviso_saludo', detalle: firstAgent.content.trim() });
  if (accion === 'permanecio') {
    eventos.push({ evento: 'respuesta_cliente', detalle: turns[firstUserIdx].content.trim() });
    eventos.push({ evento: 'conversacion', detalle: `${turnosIa} intervenciones de SOFIA, ${turnosCliente} del cliente` });
  } else {
    eventos.push({ evento: accion, detalle: REGLA[accion] });
  }
  if (tipificacion) eventos.push({ evento: 'tipificacion', detalle: tipificacion });
  if (r.hangup_reason === 'call_transfer') eventos.push({ evento: 'transferencia', detalle: 'Transferida a cola de asesores' });
  eventos.push({ evento: 'fin_llamada', detalle: `${RESULTADO[r.hangup_reason] || r.hangup_reason || 'sin dato'} (${r.duracion ?? '?'} s)` });

  return {
    consent: {
      call_id: r.call_id,
      evento: 'aviso_tratamiento_datos',
      nombre_ia: nombreIa,
      proyecto_id: r.proyecto_id,
      telefono_origen: cut(r.telefono, 32),
      fecha_hora_aviso: inicio,
      texto_aviso: firstAgent?.content.trim() || null,
      aviso_menciona_datos: RX_DATOS.test(firstAgent?.content || ''),
      accion_cliente: accion,
      regla_accion: REGLA[accion],
      fin_llamada: fin,
      hangup_reason: cut(r.hangup_reason, 64),
    },
    interaction: {
      call_id: r.call_id,
      nombre_ia: nombreIa,
      agente: AGENTE[r.proyecto_id],
      proyecto_id: r.proyecto_id,
      inicio,
      fin,
      duracion_s: r.duracion != null ? Number(r.duracion) : null,
      eventos: JSON.stringify(eventos.map((e, i) => ({ orden: i + 1, ...e }))),
      resultado: cut(r.hangup_reason, 64),
      tipificacion,
      nombre_capturado: cut(cad.NOMBRE || cad.NOMBRE_CLIENTE, 255),
      telefono_capturado: cut(cad.TELEFONO, 32),
      telefono_origen: cut(r.telefono, 32),
      turnos_ia: turnosIa,
      turnos_cliente: turnosCliente,
    },
  };
}

async function upsert(table, rows) {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]).filter((c) => c !== 'call_id');
  await db(table).insert(rows).onConflict('call_id').merge(cols);
}

/** Re-arma desde el último día registrado (incluido) hasta hoy. */
export async function syncSofiaLogs() {
  const [last] = await db('sofia_interaction_log').max({ m: 'inicio' });
  let day = last?.m ? String(last.m).slice(0, 10) : BACKFILL_FROM;
  const today = todayCo();
  let processed = 0;
  for (; day <= today; day = addDays(day, 1)) {
    const rows = await awareQuery(
      `SELECT call_id, proyecto_id, fecha::text AS fecha, hora::text AS hora,
              hangup_reason, duracion, call_analysis, telefono, transcript_object
       FROM v_voicebot_result
       WHERE proyecto_id IN (12, 13) AND fecha = $1::date AND call_id IS NOT NULL
         AND hangup_reason IS NOT NULL`, // solo llamadas terminadas
      [day]
    );
    const built = rows.filter((r) => r.hora).map(buildSofiaLogs);
    for (let i = 0; i < built.length; i += CHUNK) {
      const slice = built.slice(i, i + CHUNK);
      await upsert('sofia_consent_log', slice.map((b) => b.consent));
      await upsert('sofia_interaction_log', slice.map((b) => b.interaction));
    }
    processed += built.length;
  }
  return { processed };
}
