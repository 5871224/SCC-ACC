const assert = require('node:assert/strict');
const { insertShoplineAccountDetailRows } = require('../src/shopline_account_detail_import');

async function check() {
  const request = {
    input() { return this; },
    async query(sql) {
      if (sql.includes('COLUMNPROPERTY')) return { recordset: [{ isIdentity: true }] };
      const where = sql.split('WHERE')[1].split('BEGIN')[0];
      assert.deepEqual(where.match(/@\w+/g), ['@accountSubject', '@entryDate', '@debitAmount', '@creditAmount']);
      return { rowsAffected: [0] };
    },
  };
  assert.equal(await insertShoplineAccountDetailRows({ request: () => request },
    [{ transactionTime: '2020-01-01 12:00:00', amount: 100.50, orderNumber: 'TEST-001' }]), 0);
}
check();
