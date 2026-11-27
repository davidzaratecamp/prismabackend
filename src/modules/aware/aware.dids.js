/**
 * Detección automática de los DID (líneas de Claro) de Hogar/TyT — pedido del
 * usuario 2026-11-27: Claro va a cambiar los números de tráfico y puede que no
 * avise. En vez de depender de una lista fija en el código, Prisma aprende de
 * los datos de la central qué números le entregan llamadas a SOFIA.
 *
 * Qué NO cambia cuando Claro cambia un número (verificado contra cdr_custom,
 * 60 días): toda llamada de SOFIA deja una fila con contexto 'to-agenteia'
 * (SOFIA la resolvió) o 'from-agenteia' (la transfirió), con el DID en
 * `call_id`; y las transferencias entran a las colas 3007/3009 (Hogar) o
 * 3010/3011 (TyT). Los códigos de destino (`dst`) SÍ cambiaron con el tiempo
 * (3007/3013 → 563007/563010), por eso no se usan.
 *
 * Por cada DID visto en los últimos 14 días:
 *   - campaña = la de las llamadas de SOFIA del mismo teléfono y día
 *     (mayoría ≥ 80 %, mínimo 3 cruces: los teléfonos son consecutivos
 *     sintéticos y ~1 % cruza con la otra campaña por coincidencia);
 *   - línea = la cola humana donde caen sus transferencias (mayoría);
 *   - vigente por línea = el DID con más llamadas → el cambio de número se
 *     refleja solo cuando el tráfico se mueve al nuevo.
 * Cada DID nuevo queda en audit_log y se recuperan sus filas de cdr_custom en
 * el espejo (estaban por debajo del marcador del sync).
 */
import { db } from '../../db/knex.js';
import { logAudit } from '../../utils/audit.js';
import { awareQuery, applyDidRegistry, seedDidRegistry, QUEUE_BY_CENTRAL_COLA, DID_LINES } from './aware.db.js';

const WINDOW_DAYS = 14;
const MIN_MATCHES = 3;
const MIN_SHARE = 0.8;
const EVERY_MS = 60 * 60 * 1000;
const CAMPANA = { 12: 'Claro Hogar', 13: 'Claro TyT' };
const COLA_BY_QUEUE = Object.fromEntries(DID_LINES.map((l) => [l.queue, l.cola]));

let lastRunAt = 0;

/** Número de 10 dígitos a partir del código de la central ('01157…' / '57…'). */
const didOf = (code) => String(code).replace(/\D/g, '').slice(-10);

function sinceYmd() {
  const d = new Date(Date.now() - 5 * 3600 * 1000); // hora Colombia
  d.setUTCDate(d.getUTCDate() - WINDOW_DAYS);
  return d.toISOString().slice(0, 10);
}

/** Carga el registro guardado y lo aplica. Si la tabla no existe todavía
 *  (migración pendiente) queda la semilla de aware.db.js. */
export async function loadDidRegistry() {
  try {
    applyDidRegistry(await db('aware_did_registry').select('*'));
  } catch (err) {
    console.warn('[aware.dids] sin registro guardado, se usa la semilla:', err.message);
  }
}

/** Consulta Aware y arma el registro detectado ({cdr_code, did, proyecto_id, queue, calls_14d, first_seen, last_seen}). */
export async function detectDids() {
  const since = sinceYmd();
  const byCampaign = await awareQuery(
    `SELECT c.call_id, v.proyecto_id, count(*)::int AS n,
            min(c.fecha)::text AS first_seen, max(c.fecha)::text AS last_seen
     FROM cdr_custom c
     JOIN v_voicebot_result v
       ON v.fecha = c.fecha AND v.telefono = c.telefono AND v.proyecto_id IN (12, 13)
     WHERE c.fecha >= $1 AND c.context IN ('to-agenteia', 'from-agenteia')
       AND c.call_id IS NOT NULL AND c.call_id <> ''
     GROUP BY 1, 2`,
    [since]
  );
  const codes = new Map();
  for (const r of byCampaign) {
    const e = codes.get(r.call_id) || { total: 0, rows: [] };
    e.total += r.n;
    e.rows.push(r);
    codes.set(r.call_id, e);
  }
  const out = [];
  for (const [code, e] of codes) {
    const top = e.rows.sort((a, b) => b.n - a.n)[0];
    if (top.n < MIN_MATCHES || top.n / e.total < MIN_SHARE) continue;
    out.push({
      cdr_code: code,
      did: didOf(code),
      proyecto_id: top.proyecto_id,
      queue: null,
      calls_14d: top.n,
      first_seen: e.rows.reduce((m, r) => (r.first_seen < m ? r.first_seen : m), top.first_seen),
      last_seen: e.rows.reduce((m, r) => (r.last_seen > m ? r.last_seen : m), top.last_seen),
    });
  }
  if (!out.length) return out;

  const byQueue = await awareQuery(
    `SELECT call_id, cola, count(*)::int AS n
     FROM cdr_custom
     WHERE fecha >= $1 AND context = 'aware-cola-inbound' AND call_id = ANY($2::text[])
       AND cola = ANY($3::text[])
     GROUP BY 1, 2`,
    [since, out.map((e) => e.cdr_code), Object.keys(QUEUE_BY_CENTRAL_COLA)]
  );
  for (const e of out) {
    const best = byQueue
      .filter((r) => r.call_id === e.cdr_code)
      .map((r) => ({ queue: QUEUE_BY_CENTRAL_COLA[r.cola], n: r.n }))
      .filter((r) => DID_LINES.some((l) => l.queue === r.queue && l.proyecto_id === e.proyecto_id))
      .sort((a, b) => b.n - a.n)[0];
    if (best) e.queue = best.queue;
  }
  return out;
}

const SYSTEM_REQ = { headers: { 'user-agent': 'prisma-sistema (detección de DID)' }, socket: null, user: null };

/**
 * Detecta, guarda y aplica los DID. Corre como máximo una vez por hora (se
 * llama desde el sync del espejo). `backfill(fromId)` re-lee cdr_custom desde
 * ese id para los DID nuevos.
 */
export async function refreshDidRegistry({ backfill, force = false } = {}) {
  if (!force && Date.now() - lastRunAt < EVERY_MS) return { skipped: true };
  lastRunAt = Date.now();

  const detected = await detectDids();
  const saved = await db('aware_did_registry').select('*');
  const known = new Set([...saved.map((r) => r.cdr_code), ...seedDidRegistry().map((r) => r.cdr_code)]);
  const savedByCode = new Map(saved.map((r) => [r.cdr_code, r]));
  const before = applyDidRegistry(saved);

  const now = new Date();
  for (const e of detected) {
    const prev = savedByCode.get(e.cdr_code);
    await db('aware_did_registry')
      .insert({ ...e, queue: e.queue ?? prev?.queue ?? null, detected_at: now, updated_at: now })
      .onConflict('cdr_code')
      .merge(['did', 'proyecto_id', 'queue', 'calls_14d', 'first_seen', 'last_seen', 'updated_at']);
  }
  // Los que dejaron de verse en la ventana quedan guardados (para leer el
  // histórico) pero con 0 llamadas recientes: ya no compiten por "vigente".
  const seen = detected.map((e) => e.cdr_code);
  await db('aware_did_registry')
    .modify((q) => (seen.length ? q.whereNotIn('cdr_code', seen) : q))
    .update({ calls_14d: 0, updated_at: now });

  const after = applyDidRegistry(await db('aware_did_registry').select('*'));

  const nuevos = detected.filter((e) => !known.has(e.cdr_code));
  for (const e of nuevos) {
    const cola = e.queue != null ? COLA_BY_QUEUE[e.queue] : 'línea aún sin transferencias';
    console.log(`[aware.dids] DID nuevo ${e.did} → ${CAMPANA[e.proyecto_id]} (${cola})`);
    await logAudit(SYSTEM_REQ, {
      tipo: 'cambio',
      accion: 'did_detectado',
      entidad: 'did',
      entidadId: e.did,
      detalle: `Prisma detectó un DID nuevo: ${e.did} → ${CAMPANA[e.proyecto_id]}, ${cola} (${e.calls_14d} llamadas desde el ${e.first_seen})`,
      email: null,
    });
    if (backfill) {
      try {
        const [row] = await awareQuery(
          `SELECT min(id)::int AS id FROM cdr_custom WHERE call_id = $1 AND fecha >= $2`,
          [e.cdr_code, e.first_seen]
        );
        if (row?.id) await backfill(row.id - 1);
      } catch (err) {
        console.error(`[aware.dids] no se pudo recuperar el histórico de ${e.did}:`, err.message);
      }
    }
  }
  for (const [queue, did] of Object.entries(after)) {
    if (before[queue] && before[queue] !== did) {
      console.log(`[aware.dids] la línea ${COLA_BY_QUEUE[queue]} ahora entra principalmente por ${did} (antes ${before[queue]})`);
      await logAudit(SYSTEM_REQ, {
        tipo: 'cambio',
        accion: 'did_vigente',
        entidad: 'did',
        entidadId: did,
        detalle: `La línea ${COLA_BY_QUEUE[queue]} ahora entra principalmente por ${did}`,
        cambios: { did: { antes: before[queue], despues: did } },
        email: null,
      });
    }
  }
  return { detected: detected.length, nuevos: nuevos.map((e) => e.did), vigentes: after };
}
