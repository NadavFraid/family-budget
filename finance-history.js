'use strict';

// מצב עו"ש והיסטוריה חודשית משולבת עם ההלוואות.
//
// היסטוריית ההלוואות משוחזרת מהמצב הנוכחי (לא נשמרת בכל חודש): אם שולמו עד עכשיו N תשלומים,
// לפני חודש שולמו N-1, לפני חודשיים N-2 וכן הלאה, וההלוואה לא קיימת בחודשים שלפני התשלום הראשון.
// ההנחה היא תשלום אחד בכל חודש, כמו בצפי ההחזר.

const { isValidDateStr } = require('./expense-date-parser');
const { addMonths } = require('./loan-schedule');

const MAX_HISTORY_MONTHS = 36;
const MAX_BALANCE = 1000000000;
const MIN_DATE = '2000-01-01';

function validateBalance(body, today) {
    const input = body && typeof body === 'object' ? body : {};
    const text = typeof input.amount === 'string' ? input.amount.replace(/[,\s₪]/g, '') : input.amount;
    const amount = typeof text === 'number' ? text : (text === '' || text === undefined || text === null ? NaN : Number(text));
    if (!Number.isFinite(amount) || Math.abs(amount) > MAX_BALANCE) return { ok: false, error: 'יש להזין סכום תקין (אפשר גם מינוס)' };
    const date = input.date === undefined || input.date === '' ? today : input.date;
    if (typeof date !== 'string' || !isValidDateStr(date) || date < MIN_DATE) return { ok: false, error: 'תאריך לא תקין' };
    if (date > today) return { ok: false, error: 'אי אפשר להזין מצב חשבון לתאריך עתידי' };
    return { ok: true, value: { date, amount: Math.round(amount * 100) / 100 } };
}

/**
 * @param {Array} loans שורות הלוואה (total_payments, paid_payments, principal, monthly_payment)
 * @param {Array<{date:string, amount:number}>} balances
 * @returns {Array} חודשים מהחדש לישן
 */
function buildHistory(loans, balances, currentMonth) {
    const lastBalance = new Map();
    [...(balances || [])].sort((a, b) => (a.date < b.date ? -1 : 1)).forEach(b => {
        lastBalance.set(b.date.slice(0, 7), b);
    });

    let first = currentMonth;
    for (const l of loans || []) first = first < addMonths(currentMonth, -l.paid_payments) ? first : addMonths(currentMonth, -l.paid_payments);
    for (const month of lastBalance.keys()) if (month < first) first = month;
    const earliestAllowed = addMonths(currentMonth, -(MAX_HISTORY_MONTHS - 1));
    if (first < earliestAllowed) first = earliestAllowed;

    const rows = [];
    for (let month = first, offset = 0; month <= currentMonth; month = addMonths(month, 1)) {
        offset = monthsBetween(month, currentMonth);
        let debtAgorot = 0;
        let paymentAgorot = 0;
        let activeLoans = 0;
        for (const l of loans || []) {
            const paidAt = l.paid_payments - offset;
            if (paidAt < 0) continue;
            const payment = Math.round((l.monthly_payment || l.principal / l.total_payments) * 100);
            const left = Math.max(0, l.total_payments - paidAt);
            if (left > 0) { debtAgorot += left * payment; activeLoans += 1; }
            if (paidAt >= 1 && paidAt <= l.total_payments) paymentAgorot += payment;
        }
        const bal = lastBalance.get(month) || null;
        const debt = debtAgorot / 100;
        rows.push({
            month,
            balance: bal ? bal.amount : null,
            balanceDate: bal ? bal.date : null,
            loansDebt: debt,
            loansPayment: paymentAgorot / 100,
            activeLoans,
            net: bal ? Math.round((bal.amount - debt) * 100) / 100 : null
        });
    }
    return rows.reverse();
}

function monthsBetween(from, to) {
    const [fy, fm] = from.split('-').map(Number);
    const [ty, tm] = to.split('-').map(Number);
    return (ty * 12 + tm) - (fy * 12 + fm);
}

module.exports = { validateBalance, buildHistory, MAX_HISTORY_MONTHS };
