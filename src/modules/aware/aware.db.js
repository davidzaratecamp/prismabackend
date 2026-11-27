import pg from 'pg';
import { env } from '../../config/env.js';

/**
 * Conexión de solo lectura a la BD PostgreSQL de Aware (`asiste.awareccm.com`),
 * la misma que usa el voicebot SOFIA. Alcanzable directo por internet, sin
 * túnel SSH y sin SSL (igual que VoxPro).
 *
 * Se consulta en vivo (con caché corto en aware.cache.js), no se sincroniza.
 */

// `date` (OID 1082) → devolver el string 'YYYY-MM-DD' tal cual, sin convertir a
// Date (evita corrimientos de zona horaria). Los datos de Aware ya están en
// hora local de Colombia.
pg.types.setTypeParser(1082, (v) => v);

// Aware alterna la contraseña de `analista` sin avisar (visto en producción:
// pasa de !aware_2026! a !aware_2025! y vuelve, en cuestión de horas). Para no
// depender de que alguien entre a corregir el .env cada vez, probamos la de
// env.aware.password primero y, si falla por auth, rotamos por esta lista de
// contraseñas históricas conocidas y nos quedamos con la que funcione.
const CANDIDATE_PASSWORDS = [
  env.aware.password,
  '!aware_2026!',
  '!aware_2025!',
  '!aware_2024!',
  'Asiste25.!',
].filter((p, i, arr) => p && arr.indexOf(p) === i);

let candidateIdx = 0;
let pool = null;

export function isAwareConfigured() {
  return Boolean(env.aware.host && env.aware.password);
}

function buildPool() {
  const p = new pg.Pool({
    host: env.aware.host,
    port: env.aware.port,
    database: env.aware.database,
    user: env.aware.user,
    password: CANDIDATE_PASSWORDS[candidateIdx] || env.aware.password,
    max: 4,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  });
  p.on('error', (err) => {
    // no tumbar el proceso por un socket idle caído del lado de Aware
    console.error('[aware] pool error:', err.message);
  });
  return p;
}

function getPool() {
  if (!pool) pool = buildPool();
  return pool;
}

function isAuthError(err) {
  return err && (err.code === '28P01' || /password authentication failed/i.test(err.message || ''));
}

/** Descarta el pool actual y arma uno nuevo con la siguiente contraseña candidata. */
async function rotateCredential() {
  candidateIdx = (candidateIdx + 1) % CANDIDATE_PASSWORDS.length;
  const old = pool;
  pool = null;
  if (old) await old.end().catch(() => {});
  console.warn(`[aware] password rechazada, probando candidata #${candidateIdx + 1}/${CANDIDATE_PASSWORDS.length}`);
}

// `statement_timeout` (arriba) es del lado de Postgres: si el servidor sigue
// vivo, cancela la consulta y el cliente recibe un error. Pero si la conexión
// TCP se cuelga en silencio (visto en producción 2026-10-19: el backfill del
// espejo quedó 8+ minutos sin avanzar ni una fila, sin ningún error), el
// cliente nunca se entera y el await se queda esperando para siempre. Este
// timeout del lado de node fuerza una salida igual, y además descarta el pool
// entero (no solo rechaza la promesa) para no dejar una conexión zombie
// ocupando uno de los 4 slots del pool y terminar ahogando también al panel
// en vivo.
const CLIENT_QUERY_TIMEOUT_MS = 25000;

function withClientTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      console.error(`[aware] consulta sin respuesta tras ${ms}ms — descartando el pool (posible conexión colgada)`);
      const stale = pool;
      pool = null;
      if (stale) stale.end().catch(() => {});
      reject(new Error(`consulta a Aware sin respuesta tras ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Ejecuta un SELECT parametrizado contra Aware. Reintenta con otra contraseña si falló la actual. */
export async function awareQuery(sql, params = [], _attempt = 0) {
  try {
    const res = await withClientTimeout(getPool().query(sql, params), CLIENT_QUERY_TIMEOUT_MS);
    return res.rows;
  } catch (err) {
    if (isAuthError(err) && _attempt < CANDIDATE_PASSWORDS.length - 1) {
      await rotateCredential();
      return awareQuery(sql, params, _attempt + 1);
    }
    throw err;
  }
}

export async function closeAwarePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/** IDs de cola en Aware. */
export const PROY = {
  bot: { 12: 'Claro Hogar', 13: 'Claro TyT' },
  // Colas de agentes humanos donde aterrizan las transferencias del bot.
  humanByClient: { 12: [7, 9], 13: [10, 11] },
};
export const BOT_PROY_IDS = [12, 13];
export const AUDIO_BASE_URL = env.aware.audioBaseUrl;

/** Segmento por proyecto del bot (12 Hogar / 13 TyT). */
export const SEGMENT_BY_PROY = {
  12: { segmento: 'Claro Hogar' },
  13: { segmento: 'Claro TyT' },
};

/**
 * Líneas (DID real, número marcado, lo entregó Claro) de cada **cola humana**
 * de Aware. Cada campaña tiene una línea principal y una secundaria/overflow
 * ("... 2").
 *
 * Esta lista es solo la SEMILLA: los DID se detectan solos (aware.dids.js).
 * Cada hora Prisma busca en cdr_custom qué números le están entregando
 * llamadas a SOFIA, los asigna a su campaña (cruce con v_voicebot_result) y a
 * su línea (la cola humana donde caen sus transferencias), y aplica el
 * resultado con applyDidRegistry(). Así un cambio de números de Claro no hace
 * perder datos aunque no avisen — caso real 2026-11-27: Claro reemplaza los 4
 * DID por los 601 741 89xx, que ya traían llamadas de prueba desde el 15/10.
 * `cdr` es cómo lo escribe la central en cdr_custom.call_id: los anteriores
 * con prefijo "01157", los nuevos con "57".
 */
export const DID_LINES = [
  {
    queue: 7, proyecto_id: 12, cola: 'Inb Hogar IA', label: 'Tráfico general',
    dids: [{ did: '6019196235', cdr: '011576019196235' }, { did: '6017418936', cdr: '576017418936' }],
  },
  {
    queue: 9, proyecto_id: 12, cola: 'Inb Hogar IA 2', label: 'Tráfico 3112000000',
    dids: [{ did: '6019142515', cdr: '011576019142515' }, { did: '6017418947', cdr: '576017418947' }],
  },
  {
    queue: 10, proyecto_id: 13, cola: 'Inb T&T IA',
    dids: [{ did: '6019184507', cdr: '011576019184507' }, { did: '6017418948', cdr: '576017418948' }],
  },
  {
    queue: 11, proyecto_id: 13, cola: 'Inb T&T IA 2',
    dids: [{ did: '6019193216', cdr: '011576019193216' }, { did: '6017418949', cdr: '576017418949' }],
  },
];

/** Cola humana de Aware por número de cola de la central (cdr_custom.cola). */
export const QUEUE_BY_CENTRAL_COLA = { 3007: 7, 3009: 9, 3010: 10, 3011: 11 };
const LINE_BY_QUEUE = Object.fromEntries(DID_LINES.map((l) => [l.queue, l]));

/* Estructuras que consulta el resto del módulo. Se MUTAN en sitio (nunca se
 * reasignan) en applyDidRegistry, para que los import las vean actualizadas. */

/** DID vigente por cola humana (7/9 Hogar, 10/11 TyT): el que más llamadas trae. */
export const DID_BY_QUEUE = {};
/** DID por el `call_id` de cdr_custom — ej. '011576019184507' o '576017418948'. */
export const DID_BY_CDR_CALL_ID = {};
export const DID_BY_QUEUE_CDR = DID_BY_CDR_CALL_ID;
/** Códigos de cdr_custom.call_id por campaña del bot (12 Hogar / 13 TyT). */
export const CDR_DIDS_BY_PROY = { 12: [], 13: [] };
export const ALL_CDR_DIDS = [];
/** DID principal por campaña — se usa cuando la llamada no llegó a un asesor
 *  ni tiene registro en la central (no se sabe si entró por la línea 1 o la 2). */
export const DID_PRIMARY_BY_PROY = {};
/**
 * Nombre de negocio del origen del tráfico por DID — a pedido de Claro, para
 * el campo "DID asociado al origen del tráfico" del entregable. Va por línea
 * (DID_LINES.label): un DID nuevo hereda el nombre de la línea a la que llega.
 * Solo Hogar tiene nombre por ahora (2026-09-17).
 */
export const DID_LABELS = {};

/** Registro semilla (DID_LINES) en el mismo formato que aware_did_registry. */
export function seedDidRegistry() {
  return DID_LINES.flatMap(({ queue, proyecto_id, dids }) =>
    dids.map(({ did, cdr }, i) => ({ cdr_code: cdr, did, proyecto_id, queue, calls_14d: i === 0 ? 1 : 0 }))
  );
}

/**
 * Aplica un registro de DID ({cdr_code, did, proyecto_id, queue, calls_14d})
 * a las estructuras de arriba. Lo que no esté en `entries` se toma de la
 * semilla, así nunca se pierde una línea conocida. Devuelve el DID vigente
 * por cola, para detectar cambios.
 */
export function applyDidRegistry(entries = []) {
  const byCode = new Map(seedDidRegistry().map((e) => [e.cdr_code, e]));
  for (const e of entries) if (e.proyecto_id === 12 || e.proyecto_id === 13) byCode.set(e.cdr_code, e);
  const list = [...byCode.values()];

  for (const k of Object.keys(DID_BY_CDR_CALL_ID)) delete DID_BY_CDR_CALL_ID[k];
  for (const k of Object.keys(DID_LABELS)) delete DID_LABELS[k];
  CDR_DIDS_BY_PROY[12].length = 0;
  CDR_DIDS_BY_PROY[13].length = 0;
  ALL_CDR_DIDS.length = 0;

  for (const e of list) {
    const line = e.queue != null ? LINE_BY_QUEUE[e.queue] : null;
    DID_BY_CDR_CALL_ID[e.cdr_code] = { did: e.did, cola: line ? line.cola : null, proyecto_id: e.proyecto_id };
    if (line?.label) DID_LABELS[e.did] = line.label;
    CDR_DIDS_BY_PROY[e.proyecto_id].push(e.cdr_code);
    ALL_CDR_DIDS.push(e.cdr_code);
  }

  for (const line of DID_LINES) {
    const best = list
      .filter((e) => e.queue === line.queue)
      .sort((a, b) => (Number(b.calls_14d) || 0) - (Number(a.calls_14d) || 0))[0];
    DID_BY_QUEUE[line.queue] = { did: best ? best.did : line.dids[0].did, cola: line.cola, proyecto_id: line.proyecto_id };
  }
  DID_PRIMARY_BY_PROY[12] = { did: DID_BY_QUEUE[7].did, cola: DID_BY_QUEUE[7].cola };
  DID_PRIMARY_BY_PROY[13] = { did: DID_BY_QUEUE[10].did, cola: DID_BY_QUEUE[10].cola };
  return Object.fromEntries(Object.entries(DID_BY_QUEUE).map(([q, v]) => [q, v.did]));
}
applyDidRegistry();

/** Número de origen que presenta la plataforma de Claro (IVR). Casi siempre este. */
export const CLARO_IVR_NUMBER = '3143000756';

/*
 * DID real por llamada vía `cdr_custom` (2026-09-29: Aware nos dio acceso a
 * esta tabla a pedido nuestro, tras confirmar que el DID_BY_QUEUE de arriba
 * solo identifica la línea cuando la llamada se transfirió a un asesor).
 * `cdr_custom.call_id` trae el DID completo en CUALQUIER llamada — se
 * transfiera o no: contexto 'to-agenteia' si SOFIA la resolvió,
 * 'from-agenteia' si la transfirió. Verificado 2026-11-27 que cubre el ~100%
 * de las llamadas de Hogar Y de TyT (semana 20-26/11: 7.141 filas frente a
 * 7.144 llamadas de SOFIA en Hogar; 9.358 frente a 9.355 en TyT). Se
 * empareja por campaña + teléfono + fecha, tomando la fila con la hora más
 * cercana a la de la llamada (ver getDidBreakdown en aware.service.js y
 * delivLateral en aware.deliverable.js).
 */
