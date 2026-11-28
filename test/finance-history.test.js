'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateBalance, buildHistory } = require('../finance-history');

test('validateBalance: מינוס, פסיקים, תאריך ברירת מחדל ועתידי', () => {
    assert.deepEqual(validateBalance({ amount: '-1,250.5' }, '2026-11-28').value, { date: '2026-11-28', amount: -1250.5 });
    assert.equal(validateBalance({ amount: 100, date: '2026-12-01' }, '2026-11-28').ok, false);
    assert.equal(validateBalance({ amount: 'abc' }, '2026-11-28').ok, false);
    assert.equal(validateBalance({ amount: '' }, '2026-11-28').ok, false);
    assert.equal(validateBalance({ amount: 0, date: '2026-02-30' }, '2026-11-28').ok, false);
    assert.equal(validateBalance({ amount: 0 }, '2026-11-28').ok, true);
});

test('buildHistory: שחזור הלוואות לאחור ושילוב עו"ש אחרון בחודש', () => {
    const loans = [{ total_payments: 5, paid_payments: 2, principal: 500, monthly_payment: 100 }];
    const rows = buildHistory(loans, [
        { date: '2026-10-05', amount: 1000 }, { date: '2026-10-20', amount: 800 }, { date: '2026-11-10', amount: -50 }
    ], '2026-11');
    assert.deepEqual(rows.map(r => r.month), ['2026-11', '2026-10', '2026-09']);
    assert.equal(rows[0].loansDebt, 300);      // נותרו 3 תשלומים
    assert.equal(rows[0].loansPayment, 100);
    assert.equal(rows[1].loansDebt, 400);
    assert.equal(rows[2].loansDebt, 500);      // לפני תשלום ראשון: כל הסכום
    assert.equal(rows[2].loansPayment, 0);
    assert.equal(rows[1].balance, 800);        // ההזנה האחרונה בחודש
    assert.equal(rows[1].net, 400);
    assert.equal(rows[0].net, -350);
    assert.equal(rows[2].balance, null);
    assert.equal(rows[2].net, null);
});

test('buildHistory: הלוואה שנסגרה, בלי נתונים בכלל, והגבלה ל-36 חודשים', () => {
    const done = [{ total_payments: 2, paid_payments: 2, principal: 200, monthly_payment: null }];
    const rows = buildHistory(done, [], '2026-11');
    assert.equal(rows[0].loansDebt, 0);
    assert.equal(rows[0].activeLoans, 0);
    assert.equal(rows[1].loansDebt, 100);
    assert.equal(buildHistory([], [], '2026-11').length, 1);
    assert.equal(buildHistory([], [{ date: '2001-01-01', amount: 1 }], '2026-11').length, 36);
});
