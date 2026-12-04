/**
 * Logs auditables de SOFIA (Hogar/TyT) — pedido del usuario 2026-12-04: Claro
 * exige (1) registro del consentimiento tácito del tratamiento de datos y
 * (2) log de cada interacción de SOFIA. Aware no los entrega como registro
 * propio; Prisma los arma desde v_voicebot_result (ver sofia.logs.js).
 * Una fila por llamada en cada tabla; el call_id es el mismo de Aware/Retell.
 * @param {import('knex').Knex} knex
 */
export async function up(knex) {
  await knex.schema.createTable('sofia_consent_log', (t) => {
    t.string('call_id', 128).primary().comment('ID único de la llamada (Aware/Retell)');
    t.string('evento', 48).notNullable().defaultTo('aviso_tratamiento_datos');
    t.string('nombre_ia', 64).notNullable();
    t.integer('proyecto_id').notNullable().index();
    t.string('telefono_origen', 32).nullable().index();
    t.dateTime('fecha_hora_aviso', { precision: 3 }).notNullable().index().comment('hora Colombia (UTC-5)');
    t.text('texto_aviso').nullable().comment('primera intervención de SOFIA, tal cual la transcripción');
    t.boolean('aviso_menciona_datos').notNullable().defaultTo(false);
    t.string('accion_cliente', 32).notNullable().index().comment('permanecio | colgo_durante_aviso | sin_respuesta');
    t.string('regla_accion', 255).notNullable();
    t.dateTime('fin_llamada', { precision: 3 }).nullable();
    t.string('hangup_reason', 64).nullable();
    t.timestamp('registrado_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('sofia_interaction_log', (t) => {
    t.string('call_id', 128).primary().comment('ID único de la llamada = ID de la interacción');
    t.string('nombre_ia', 64).notNullable();
    t.string('agente', 64).notNullable();
    t.integer('proyecto_id').notNullable().index();
    t.dateTime('inicio', { precision: 3 }).notNullable().index().comment('hora Colombia (UTC-5)');
    t.dateTime('fin', { precision: 3 }).nullable();
    t.integer('duracion_s').nullable();
    t.json('eventos').notNullable().comment('[{orden, evento, detalle}] en orden del flujo');
    t.string('resultado', 64).nullable().index();
    t.string('tipificacion', 64).nullable().index();
    t.string('nombre_capturado', 255).nullable();
    t.string('telefono_capturado', 32).nullable();
    t.string('telefono_origen', 32).nullable().index();
    t.integer('turnos_ia').notNullable().defaultTo(0);
    t.integer('turnos_cliente').notNullable().defaultTo(0);
    t.timestamp('registrado_at').notNullable().defaultTo(knex.fn.now());
  });
}

/**
 * @param {import('knex').Knex} knex
 */
export async function down(knex) {
  await knex.schema.dropTableIfExists('sofia_interaction_log');
  await knex.schema.dropTableIfExists('sofia_consent_log');
}
