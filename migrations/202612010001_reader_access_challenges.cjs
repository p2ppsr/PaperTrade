exports.up = async function up (db) {
  await db.schema.createTable('reader_access_challenges', table => {
    table.string('nonce', 64).primary()
    table.dateTime('expiresAt', { precision: 3 }).notNullable().index()
  })
}

exports.down = async function down (db) {
  await db.schema.dropTable('reader_access_challenges')
}
