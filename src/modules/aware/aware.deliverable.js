/**
 * Entregable por llamada — 14 campos unificados que pidió Claro para el inbound
 * de SOFIA. Una fila por llamada del bot, con el tramo del asesor humano
 * emparejado por el mismo heurístico (teléfono + fecha + hora) que ya usan los
 * tableros. Todo sale en vivo de Aware; el DID viene de Retell (MySQL local).
 *
 * Campos: 1 call_id · 2 fecha · 3 hora · 4 asesor · 5 duración IA (s) ·
 * 6 duración asesor (s) · 7 duración total (s) · 8 DID · 9 segmento ·
 * 10 estado (Transferido/Abandonado en cola/Transferencia fallida/En curso/
 * Gestión IA) · 11 venta (Sí/No) ·
 * 12 tipificación (árbol de Claro) · 13 transcripción SOFIA↔cliente ·
 * 14 URL grabación (IA + asesor).
 *
 * Añadido 2026-09-17 (no estaba en los 14 originales): motivo_rechazo — el
 * detalle detrás de la tipificación UN (Útil Negativo), que es ~87% de las
 * gestiones del asesor. Viene de registro_llamada.json_data.motivo_rechazo_texto
 * en Aware, solo existe cuando nomenclatura_id = 'UN'. Reportado por el usuario
 * (pantallazo de la vista "Gestión" de Aware, columna MOTIVO RECHAZO).
 */
import {
  awareQuery,
  PROY,
  BOT_PROY_IDS,
  AUDIO_BASE_URL,
  DID_BY_QUEUE,
  DID_BY_QUEUE_CDR,
  DID_PRIMARY_BY_PROY,
  DID_LABELS,
  SEGMENT_BY_PROY,
  CLARO_IVR_NUMBER,
  DID_BY_CDR_CALL_ID,
  CDR_DIDS_BY_PROY,
} from './aware.db.js';
import { cached } from './aware.cache.js';
import { db } from '../../db/knex.js'; // MySQL — sólo para el DID (retell_calls)
import { resolveFilters, num } from './aware.service.js';
import { mapTip, normTipIA, TIP_IA_VALUES } from './aware.tipmap.js';
import {
  fetchVoicebotRows,
  fetchRegistroRowsDeliverable,
  fetchCdrRows,
  fetchTipoContacto,
  buildDeliverableMatchIndex,
  buildCdrMatchIndex,
  buildDeliverableRows,
  deliverableRowMatches,
  fetchTranscriptMeta,
  humanQueuesFor,
  fetchQueueAnsweredRows,
  fetchQueueEnteredRows,
  buildQueueAnsweredIndex,
  fetchInProgressContext,
  findQueueAnswered,
  isInProgress,
  deliverableEstado,
} from './aware.hybrid.js';

/* LATERAL: continuación humana de la transferencia + su tipificación. Extiende el
   HUMAN_MATCH de aware.service.js con nombre de asesor, duraciones y audiofile.
   Descarta con time_tmo > 0, NO time_speaking > 0: esa columna de Aware viene
   en 0 en ~20% de las gestiones reales de asesor (ver HUMAN_MATCH en
   aware.service.js para el detalle del caso reportado 2026-09-15).

   `audiofile` también viene NULL en ~20% de las gestiones reales aunque la
   grabación sí existe en el servidor de Aware — el nombre de archivo sigue
   siempre el patrón `YYYY/MM/DD/Q-{telefono}-{uniqueid}` (verificado 100% en
   200 filas con el campo lleno), así que se reconstruye como respaldo cuando
   la columna viene vacía. Reportado 2026-09-15 junto con el bug de arriba. */
const delivLateral = () => `
  LEFT JOIN LATERAL (
    SELECT r.registro_llamada_id AS rid,
           r.proyecto_id AS h_proy,
           NULLIF(TRIM(r.json_data->>'agente'), '') AS asesor,
           r.time_tmo, r.time_speaking,
           COALESCE(
             r.audiofile,
             to_char(r.registro_llamada_fecha, 'YYYY/MM/DD') || '/Q-' || r.registro_llamada_fono || '-' || r.uniqueid
           ) AS rl_audiofile,
           r.nomenclatura_id AS nom,
           r.uniqueid AS rl_uniqueid,
           NULLIF(TRIM(r.json_data->>'motivo_rechazo_texto'), '') AS motivo_rechazo,
           -- Detalle de la venta (solo existe cuando nomenclatura_id = 'UP').
           -- datos_contacto es un mapa dinámico (el tipo_dato_id de cada campo
           -- varía entre registros), así que se busca por label_name, no por índice.
           (SELECT dc.value->>'valor' FROM jsonb_each(r.json_data->'datos_contacto') dc
            WHERE dc.value->>'label_name' = 'ACCESOS (TRIPLE, DOBLE, SENCILLO CON @)' LIMIT 1) AS dc_accesos,
           (SELECT dc.value->>'valor' FROM jsonb_each(r.json_data->'datos_contacto') dc
            WHERE dc.value->>'label_name' = 'TV Y/O VOZ' LIMIT 1) AS dc_tv_voz,
           (SELECT dc.value->>'valor' FROM jsonb_each(r.json_data->'datos_contacto') dc
            WHERE dc.value->>'label_name' = 'ADICIONALES' LIMIT 1) AS dc_adicionales,
           -- Mismo detalle pero para TyT (Terminales y Tecnología): sus 3
           -- casillas de venta son otras, confirmado en Aware 2026-09-22.
           (SELECT dc.value->>'valor' FROM jsonb_each(r.json_data->'datos_contacto') dc
            WHERE dc.value->>'label_name' = 'TERMINALES' LIMIT 1) AS dc_terminales,
           (SELECT dc.value->>'valor' FROM jsonb_each(r.json_data->'datos_contacto') dc
            WHERE dc.value->>'label_name' = 'TECNOLOGIA' LIMIT 1) AS dc_tecnologia,
           (SELECT dc.value->>'valor' FROM jsonb_each(r.json_data->'datos_contacto') dc
            WHERE dc.value->>'label_name' = 'CLARO UP' LIMIT 1) AS dc_claro_up
    FROM registro_llamada r
    WHERE v.hangup_reason = 'call_transfer'
      AND r.proyecto_id = ANY(CASE WHEN v.proyecto_id = 12 THEN ARRAY[7,9] ELSE ARRAY[10,11] END)
      AND r.registro_llamada_fono  = v.telefono
      AND r.registro_llamada_fecha = v.fecha
      AND r.registro_llamada_hora  > v.hora
      AND r.time_tmo > 0
    ORDER BY r.registro_llamada_hora
    LIMIT 1
  ) h ON true
  LEFT JOIN tipo_contacto tc ON tc.nomenclatura_id = h.nom
  -- DID real por llamada (Hogar y TyT, ~100% de cobertura, se transfiera o
  -- no — ver DID_LINES/DID_BY_CDR_CALL_ID en aware.db.js).
  LEFT JOIN LATERAL (
    SELECT cc.call_id AS did_raw
    FROM cdr_custom cc
    WHERE cc.telefono = v.telefono
      AND cc.fecha = v.fecha
      AND cc.call_id = ANY(CASE WHEN v.proyecto_id = 12
                                THEN ARRAY[${CDR_DIDS_BY_PROY[12].map((d) => `'${d}'`).join(',')}]
                                ELSE ARRAY[${CDR_DIDS_BY_PROY[13].map((d) => `'${d}'`).join(',')}] END)
    ORDER BY ABS(EXTRACT(EPOCH FROM (cc.hora - v.hora)))
    LIMIT 1
  ) cdr ON true`;

const ESTADOS = ['transferido', 'abandonado_cola', 'transferencia_fallida', 'en_curso', 'ia'];
const ESTADO_LABEL = {
  transferido: 'Transferido',
  abandonado_cola: 'Abandonado en cola',
  transferencia_fallida: 'Transferencia fallida',
  en_curso: 'En curso',
  ia: 'Gestión IA',
};
const VENTAS = ['si', 'no'];

/**
 * Listado del entregable — versión híbrida (2026-10-20): hoy sale de Aware en
 * vivo, antes de hoy del espejo MySQL (misma lógica que el resto del módulo,
 * ver aware.hybrid.js). Se trae el rango completo, se arma cada fila en JS
 * (buildDeliverableRows, reemplaza delivLateral), se filtra/ordena/pagina en
 * JS (deliverableRowMatches reemplaza extraConds) y, solo para las filas de
 * la página pedida, se completan turnos/transcripción pidiéndolos a Aware
 * (fetchTranscriptMeta — el espejo no guarda transcript_object).
 */
export async function runQuery(r, { estado, venta, tip, tipIa, phone, limit, offset, withTranscript }) {
  const queues = humanQueuesFor(r.proyectoIds);
  const [vRows, registroRows, cdrRows, tipoRows, queueRows, inProgressCtx, enteredRows] = await Promise.all([
    fetchVoicebotRows(r.proyectoIds, r.from, r.to),
    fetchRegistroRowsDeliverable(queues, r.from, r.to),
    fetchCdrRows(r.from, r.to),
    fetchTipoContacto(),
    fetchQueueAnsweredRows(r.from, r.to),
    fetchInProgressContext(r.from, r.to),
    fetchQueueEnteredRows(r.from, r.to),
  ]);
  const registroIdx = buildDeliverableMatchIndex(registroRows);
  const cdrIdx = buildCdrMatchIndex(cdrRows);
  const tipoMap = new Map(tipoRows.map((t) => [t.nomenclatura_id, t]));
  const queueIdx = buildQueueAnsweredIndex(queueRows);
  const enteredIdx = buildQueueAnsweredIndex(enteredRows);
  const allRows = buildDeliverableRows(vRows, registroIdx, cdrIdx, tipoMap, queueIdx, inProgressCtx, enteredIdx);

  const filtered = allRows.filter((x) => deliverableRowMatches(x, { estado, venta, tip, tipIa, phone }));
  filtered.sort((a, b) => {
    if (a.fecha !== b.fecha) return a.fecha < b.fecha ? 1 : -1;
    if (a.hora !== b.hora) return a.hora < b.hora ? 1 : -1;
    return 0;
  });
  const total = filtered.length;
  const rows = filtered.slice(offset, offset + limit);

  const meta = await fetchTranscriptMeta(rows.map((x) => x.call_id), { withText: withTranscript });
  for (const x of rows) {
    const m = meta.get(x.call_id);
    x.ia_turnos = m ? m.turnos : 0;
    if (withTranscript) x.transcript_object = m ? m.transcript_object : null;
  }
  return { rows, total };
}

/** DID de cada llamada desde retell_calls (MySQL local). */
export async function retellDids(callIds) {
  const map = new Map();
  if (!callIds.length) return map;
  try {
    const rows = await db('retell_calls')
      .whereIn('call_id', callIds)
      .select('call_id', 'to_number', 'from_number');
    for (const x of rows) map.set(x.call_id, x);
  } catch {
    // si la tabla de Retell aún no existe, el DID cae al canónico por proyecto
  }
  return map;
}

/** Limpia el texto libre de motivo_rechazo (mayúsculas/minúsculas mezcladas, tabs, espacios dobles). */
function normMotivo(raw) {
  if (!raw) return null;
  return String(raw).replace(/\s+/g, ' ').trim().toUpperCase();
}

function estadoOf(x) {
  return ESTADO_LABEL[deliverableEstado(x)];
}

/**
 * "Gestión IA" — disposición real de SOFIA (cómo terminó su parte). Cobertura
 * 100 %; sirve de respaldo cuando CODIGO_TIPIFICACIONIA viene vacío.
 */
function gestionIA(hangup, ok) {
  switch (hangup) {
    case 'call_transfer':
      return 'TRANSFERIDA A ASESOR';
    case 'user_hangup':
      return 'CLIENTE COLGÓ';
    case 'inactivity':
      return 'CERRADA POR INACTIVIDAD';
    case 'agent_hangup':
      return ok === 'true' ? 'RESUELTA POR LA IA' : 'FINALIZADA POR LA IA';
    default:
      return 'SIN DATO';
  }
}

export function mapRow(x, retellMap) {
  const estado = estadoOf(x);
  const transferido = estado === 'Transferido';
  const durIa = x.dur_ia == null ? null : num(x.dur_ia);
  const durAsesor = transferido && x.time_tmo != null ? num(x.time_tmo) : null;
  const durTotal = (durIa || 0) + (durAsesor || 0);

  const ret = retellMap.get(x.call_id);
  // DID real (número marcado): en Hogar, exacto vía cdr_custom para casi
  // toda llamada (se transfiera o no, ver aware.db.js); si no matcheó ahí,
  // exacto por la cola humana si hubo transferencia; si tampoco, el DID
  // principal de la campaña (no se puede saber por cuál línea entró).
  const cdrHit = x.did_raw ? DID_BY_CDR_CALL_ID[x.did_raw] : null;
  const didHit =
    cdrHit || (x.h_proy != null ? DID_BY_QUEUE[x.h_proy] : null) || (x.q_did_raw ? DID_BY_QUEUE_CDR[x.q_did_raw] : null);
  const didInfo = didHit || DID_PRIMARY_BY_PROY[x.proyecto_id] || null;
  const segmento = SEGMENT_BY_PROY[x.proyecto_id]?.segmento || null;

  const tip = transferido ? mapTip(x.nom) : null;

  return {
    call_id: x.call_id,
    proyecto_id: x.proyecto_id,
    proyecto_name: PROY.bot[x.proyecto_id] || String(x.proyecto_id),
    fecha: x.fecha,
    hora: x.hora ? String(x.hora).slice(0, 8) : null,
    telefono: x.telefono || null,
    // "El que llega de Claro (IVR)": el 99% es 3143000756; si la llamada está en
    // retell_calls se usa el from_number real (captura el ~1% de excepciones).
    numero_ivr: (ret && ret.from_number) || CLARO_IVR_NUMBER,
    asesor_nombre: transferido ? x.asesor || null : null,
    duracion_ia_seg: durIa,
    duracion_asesor_seg: durAsesor,
    duracion_total_seg: durTotal,
    // "DID asociado al origen del tráfico" (a pedido de Claro): el número +
    // su nombre de negocio cuando existe (hoy solo Hogar tiene nombre; TyT
    // sale sin paréntesis hasta que definan el suyo).
    did: didInfo?.did ? (DID_LABELS[didInfo.did] ? `${didInfo.did} (${DID_LABELS[didInfo.did]})` : didInfo.did) : null,
    did_cola: didInfo?.cola ?? null,
    did_exacto: !!didHit,
    segmento,
    estado,
    venta: x.nom === 'UP' ? 'Sí' : 'No',
    tipo_servicio: x.tipo_servicio || null,
    // campo 12 en continuidad: SOFIA (gestión + tipificación IA) → asesor
    gestion_ia: gestionIA(x.hangup_reason, x.ia_ok),
    tipificacion_ia: (() => {
      const raw = x.tip_ia_raw && String(x.tip_ia_raw).trim() ? String(x.tip_ia_raw).trim() : null;
      return normTipIA(raw) || (raw ? 'SIN ESTANDARIZAR' : null);
    })(),
    tipificacion_ia_raw: x.tip_ia_raw && String(x.tip_ia_raw).trim() ? String(x.tip_ia_raw).trim() : null,
    tipificacion_asesor_codigo: tip?.codigo ?? null,
    tipificacion_asesor_nombre: tip?.nombre ?? (x.tc_nombre || null),
    tipificacion_asesor_grupo: tip?.grupo ?? (x.tc_efectivo || null),
    // Solo existe cuando la tipificación del asesor es UN ("No venta") — el
    // motivo puntual del rechazo (soporte técnico, sin cobertura, facturación,
    // etc.). Texto libre de Aware, normalizado a mayúsculas.
    motivo_rechazo: transferido ? normMotivo(x.motivo_rechazo) : null,
    // Detalle de la venta — solo existe cuando la tipificación es UP ("Venta
    // exitosa"). Son casillas de Aware (siempre "1" cuando están marcadas,
    // vacío cuando no aplica) — se exponen como "Sí"/null, igual que `venta`.
    accesos: transferido && x.dc_accesos ? 'Sí' : null,
    tv_voz: transferido && x.dc_tv_voz ? 'Sí' : null,
    adicionales: transferido && x.dc_adicionales ? 'Sí' : null,
    // Igual pero para TyT (Terminales y Tecnología) — vacío en Hogar, esas
    // casillas no existen ahí.
    terminales: transferido && x.dc_terminales ? 'Sí' : null,
    tecnologia: transferido && x.dc_tecnologia ? 'Sí' : null,
    claro_up: transferido && x.dc_claro_up ? 'Sí' : null,
    transcripcion_ia_turnos: num(x.ia_turnos),
    grabacion_ia_url: x.ia_audiofile ? `${AUDIO_BASE_URL}/${x.ia_audiofile}` : null,
    grabacion_asesor_url:
      transferido && x.rl_audiofile ? `${AUDIO_BASE_URL}/${x.rl_audiofile}.WAV` : null,
    asesor_uniqueid: transferido ? x.rl_uniqueid || null : null,
  };
}

export function normFilters(f = {}) {
  const tipIaIn = f.tipificacionIa ? String(f.tipificacionIa) : null;
  return {
    estado: ESTADOS.includes(f.estado) ? f.estado : null,
    venta: VENTAS.includes(f.venta) ? f.venta : null,
    tip: f.tipificacion ? String(f.tipificacion).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6) : null,
    tipIa:
      tipIaIn === '__none__'
        ? '__none__'
        : TIP_IA_VALUES.includes(tipIaIn) ? tipIaIn : null,
    // "ID único" en el front es en realidad el teléfono (columnas invertidas
    // a pedido de Claro) — se busca por coincidencia parcial de dígitos.
    phone: f.phone ? String(f.phone).replace(/\D/g, '').slice(0, 15) : null,
  };
}

/* ───────────────────────── listado paginado ───────────────────────── */

export function buildDeliverable(f = {}) {
  const r = resolveFilters(f);
  const page = Math.max(1, Number(f.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(f.pageSize) || 100));
  const nf = normFilters(f);
  const ck = `deliverable:${r.proyectoIds.join(',')}:${r.from}:${r.to}:${nf.estado || ''}:${nf.venta || ''}:${nf.tip || ''}:${nf.tipIa || ''}:${nf.phone || ''}:${page}:${pageSize}`;

  return cached(ck, 120000, async () => {
    const { rows, total } = await runQuery(r, {
      ...nf,
      limit: pageSize,
      offset: (page - 1) * pageSize,
      withTranscript: false,
    });
    const retellMap = await retellDids(rows.map((x) => x.call_id));
    return {
      range: { from: r.from, to: r.to },
      page,
      page_size: pageSize,
      total,
      total_pages: Math.ceil(total / pageSize) || 1,
      approximate: true, // el emparejamiento bot→asesor es heurístico
      rows: rows.map((x) => mapRow(x, retellMap)),
    };
  });
}

/* ───────────────────────── detalle de una llamada ───────────────────────── */

export async function getDeliverableCall(callId) {
  const rows = await awareQuery(
    `SELECT v.call_id, v.proyecto_id, v.fecha::text AS fecha, v.hora::text AS hora,
            v.hangup_reason, v.duracion AS dur_ia, v.audiofile AS ia_audiofile,
            v.call_analysis->>'call_successful' AS ia_ok,
            v.call_analysis->'custom_analysis_data'->>'TIPO_SERVICIO' AS tipo_servicio,
            v.call_analysis->'custom_analysis_data'->>'CODIGO_TIPIFICACIONIA' AS tip_ia_raw,
            COALESCE(jsonb_array_length(v.transcript_object), 0)::int AS ia_turnos,
            v.transcript_object, v.call_analysis, v.telefono,
            h.rid, h.h_proy, h.asesor, h.time_tmo, h.time_speaking, h.rl_audiofile, h.nom, h.rl_uniqueid, h.motivo_rechazo, h.dc_accesos, h.dc_tv_voz, h.dc_adicionales, h.dc_terminales, h.dc_tecnologia, h.dc_claro_up, cdr.did_raw,
            tc.nomenclatura_nombre AS tc_nombre, tc.contacto_efectivo AS tc_efectivo
     FROM v_voicebot_result v
     ${delivLateral()}
     WHERE v.call_id = $1 AND v.proyecto_id = ANY($2::int[])
     LIMIT 1`,
    [callId, BOT_PROY_IDS]
  );
  const x = rows[0];
  if (!x) return null;
  // Mismo criterio de estado que el listado (atendida sin tipificar / en curso).
  if (x.hangup_reason === 'call_transfer') {
    const [queueRows, inProgressCtx, enteredRows] = await Promise.all([
      fetchQueueAnsweredRows(x.fecha, x.fecha),
      fetchInProgressContext(x.fecha, x.fecha),
      fetchQueueEnteredRows(x.fecha, x.fecha),
    ]);
    const typified = x.rid != null && x.nom !== 'ABN';
    const qCand = typified ? null : findQueueAnswered(x, buildQueueAnsweredIndex(queueRows));
    x.q_attended = !!qCand;
    x.q_did_raw = qCand ? qCand.did_raw : null;
    x.in_progress = !typified && !qCand && isInProgress(x, inProgressCtx);
    x.q_entered = !typified && !qCand && !!findQueueAnswered(x, buildQueueAnsweredIndex(enteredRows));
  }
  const retellMap = await retellDids([callId]);
  return {
    ...mapRow(x, retellMap),
    telefono: x.telefono || null,
    transcripcion_ia: Array.isArray(x.transcript_object) ? x.transcript_object : [],
    analysis: x.call_analysis || null,
  };
}

/** URL cruda (en el servidor de Aware) de la grabación de un tramo de la llamada. */
export async function audioSource(callId, leg) {
  const row = await getDeliverableCall(callId);
  if (!row) return null;
  return leg === 'asesor' ? row.grabacion_asesor_url : row.grabacion_ia_url;
}

/* ───────────────────────── exportación (CSV / JSON) ───────────────────────── */

// Sin tope de filas (a pedido del usuario 2026-09-28: Hogar y TyT ya superan
// las 20.000 llamadas/mes cada uno, así que un tope fijo dejaba datos afuera
// del "consolidado" que ve Claro). Se pagina en chunks de 1000 y se transmite
// directo a la respuesta (sin acumular en memoria), así que el único costo
// de quitar el tope es cuánto tarda la descarga en rangos muy grandes.
const CHUNK = 1000;

const CSV_COLS = [
  // Por pedido explícito: en el CSV "id_llamada" lleva el teléfono del cliente
  // y "telefono_cliente" lleva el call_id (invertido respecto al nombre de la
  // columna — ver commit "consolidado: invertir ID único / Teléfono").
  ['id_llamada', (x) => x.telefono],
  ['fecha', (x) => x.fecha],
  ['hora', (x) => x.hora],
  ['telefono_cliente', (x) => x.call_id],
  ['numero_ivr_claro', (x) => x.numero_ivr],
  ['did', (x) => x.did],
  ['did_cola', (x) => x.did_cola],
  ['did_exacto', (x) => (x.did_exacto ? 'si' : 'no')],
  ['segmento', (x) => x.segmento],
  ['asesor', (x) => x.asesor_nombre],
  ['duracion_ia_seg', (x) => x.duracion_ia_seg],
  ['duracion_asesor_seg', (x) => x.duracion_asesor_seg],
  ['duracion_total_seg', (x) => x.duracion_total_seg],
  ['estado', (x) => x.estado],
  ['venta', (x) => x.venta],
  ['gestion_ia', (x) => x.gestion_ia],
  ['tipificacion_ia', (x) => x.tipificacion_ia],
  ['tipificacion_ia_raw', (x) => x.tipificacion_ia_raw],
  ['tipificacion_asesor_codigo', (x) => x.tipificacion_asesor_codigo],
  ['tipificacion_asesor_nombre', (x) => x.tipificacion_asesor_nombre],
  ['tipificacion_asesor_grupo', (x) => x.tipificacion_asesor_grupo],
  ['motivo_rechazo', (x) => x.motivo_rechazo],
  ['accesos', (x) => x.accesos],
  ['tv_voz', (x) => x.tv_voz],
  ['adicionales', (x) => x.adicionales],
  ['terminales', (x) => x.terminales],
  ['tecnologia', (x) => x.tecnologia],
  ['claro_up', (x) => x.claro_up],
  ['tipo_servicio', (x) => x.tipo_servicio],
  ['transcripcion_ia', (x) => x.transcripcion_ia_texto],
  ['grabacion_ia_url', (x) => x.grabacion_ia_url],
  ['grabacion_asesor_url', (x) => x.grabacion_asesor_url],
];

function flattenTranscript(t) {
  if (!Array.isArray(t)) return '';
  return t
    .map((s) => `${s.role === 'agent' ? 'SOFIA' : 'Cliente'}: ${String(s.content || '').replace(/\s+/g, ' ').trim()}`)
    .join('\n');
}

function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Escribe el entregable completo (todas las filas del rango) directo en la respuesta. */
export async function streamDeliverable(f, format, res) {
  const r = resolveFilters(f);
  const nf = normFilters(f);
  const isCsv = format === 'csv';

  res.setHeader('Content-Type', isCsv ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="consolidado_llamadas_${r.from}_${r.to}.${isCsv ? 'csv' : 'json'}"`);

  if (isCsv) {
    res.write('﻿'); // BOM UTF-8 para que Excel abra bien los acentos
    res.write(CSV_COLS.map((c) => c[0]).join(';') + '\r\n');
  } else {
    res.write('[');
  }

  let offset = 0;
  let first = true;
  for (;;) {
    const { rows } = await runQuery(r, {
      ...nf,
      limit: CHUNK,
      offset,
      withTranscript: true,
    });
    if (!rows.length) break;
    const retellMap = await retellDids(rows.map((x) => x.call_id));
    for (const x of rows) {
      const row = mapRow(x, retellMap);
      if (isCsv) {
        row.transcripcion_ia_texto = flattenTranscript(x.transcript_object);
        res.write(CSV_COLS.map((c) => csvCell(c[1](row))).join(';') + '\r\n');
      } else {
        // mismo pedido: invertir call_id <-> telefono en el JSON exportado.
        const swap = row.telefono;
        row.telefono = row.call_id;
        row.call_id = swap;
        row.transcripcion_ia = Array.isArray(x.transcript_object) ? x.transcript_object : [];
        res.write((first ? '' : ',') + JSON.stringify(row));
        first = false;
      }
    }
    offset += rows.length;
    if (rows.length < CHUNK) break;
  }

  if (!isCsv) res.write(']');
  res.end();
}
