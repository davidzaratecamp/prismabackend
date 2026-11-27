/**
 * Registro de DID (líneas de Claro) de Hogar/TyT, detectado solo desde
 * cdr_custom de Aware (ver aware.dids.js). Pedido del usuario 2026-11-27:
 * Claro va a cambiar los números de tráfico y puede que no avise; Prisma debe
 * reconocer los números nuevos y pasar a usarlos sin perder datos.
 * @param {import('knex').Knex} knex
 */
export async function up(knex) {
  await knex.schema.createTable('aware_did_registry', (t) => {
    t.string('cdr_code', 32).primary().comment('cdr_custom.call_id tal cual lo escribe la central');
    t.string('did', 16).notNullable().comment('número de 10 dígitos');
    t.integer('proyecto_id').notNullable().comment('12 Hogar / 13 TyT');
    t.integer('queue').nullable().comment('cola humana 7/9/10/11; null si aún no hay transferencias');
    t.integer('calls_14d').notNullable().defaultTo(0).comment('llamadas a SOFIA en los últimos 14 días');
    t.date('first_seen').nullable();
    t.date('last_seen').nullable();
    t.timestamp('detected_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
  });
}

/**
 * @param {import('knex').Knex} knex
 */
export async function down(knex) {
  await knex.schema.dropTableIfExists('aware_did_registry');
}
