'use strict';

/**
 * Refresh tokens are now stored as SHA-256 instead of bcrypt (bcrypt only read
 * the first 72 bytes, the same for every token of a user, so tokens could not
 * be told apart and revocation did not work).
 *
 * Existing bcrypt rows can never match again: revoke them so they no longer
 * show as active sessions (everyone logs in once), and delete the rows that
 * have already expired. No schema change.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const { Op } = Sequelize;
    const now = new Date();

    await queryInterface.bulkDelete('refresh_tokens', {
      expires_at: { [Op.lt]: now }
    });

    // bcrypt hashes start with "$2"; SHA-256 hex never does
    await queryInterface.bulkUpdate(
      'refresh_tokens',
      { is_revoked: true, revoked_at: now },
      { is_revoked: false, token_hash: { [Op.like]: '$2%' } }
    );
  },

  async down() {
    // Revoked bcrypt tokens cannot be restored, and would not match anyway
  }
};
