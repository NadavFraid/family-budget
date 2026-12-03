const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const path = require('path');
const fs = require('fs');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const { createMessageHandler } = require('./whatsapp-message-handler');
const { validateNewExpense, validateExpenseUpdate, parseExpenseListQuery } = require('./expense-input');
const {
    addExpense, deleteLastExpense, deleteExpense, getExpenses, getMonthlyStats,
    getBudgets, setBudget, getCategoryRemaining,
    addRecurringExpense, getRecurringExpenses, deleteRecurringExpense, processDueRecurringExpenses,
    addTripExpense, deleteLastTripExpense, getTripExpenses, deleteTripExpense, setTripBudget, getTripSummary,
    getAvailableMonths, getMonthSummary, currentMonthStr, todayStr, snapshotTo, dataDir, updateExpense
} = require('./db');
const { validateLoan } = require('./loan-input');
const { buildLoanForecast } = require('./loan-schedule');
const { validateBalance, buildHistory } = require('./finance-history');
const { setBalance, getBalances, deleteBalance } = require('./db');
const { getLoans, addLoan, updateLoan, adjustLoanPayment, deleteLoan } = require('./db');
const { createDailyBackup, listBackups } = require('./backup');
const cardImport = require('./card-import');
const { validateImportItems, validateMapping } = require('./import-input');
const importDb = require('./db');

function removeSingletonLocks(dir) {
    if (!fs.existsSync(dir)) return;
    try {
        const files = fs.readdirSync(dir);
        for (const file of files) {
            const fullPath = path.join(dir, file);
            try {
                const stat = fs.lstatSync(fullPath);
                if (stat.isDirectory()) {
                    removeSingletonLocks(fullPath);
                } else if (file.startsWith('Singleton')) {
                    fs.unlinkSync(fullPath);
                }
            } catch (err) {
                try { fs.unlinkSync(fullPath); } catch (e) {}
            }
        }
    } catch (e) {}
}

removeSingletonLocks(path.join(__dirname, '.wwebjs_auth'));

const crypto = require('crypto');

// פרטי ההזדהות נקראים ממשתני סביבה בלבד (לא נשמרים בקוד).
const AUTH_USER = process.env.AUTH_USER || 'family';
const AUTH_PASS = process.env.AUTH_PASS || '';
// מפתח סודי לנתיב /api/quick-add (נשלח בכותרת x-api-key)
const QUICK_ADD_KEY = process.env.QUICK_ADD_KEY || '';
const TZ_NAME = process.env.TZ_NAME || 'Asia/Jerusalem';

if (!AUTH_PASS) {
    console.error('❌ חסר משתנה סביבה AUTH_PASS. הגדר סיסמה לאתר לפני הפעלת השרת.');
    process.exit(1);
}
if (!QUICK_ADD_KEY) {
    console.warn('⚠️ QUICK_ADD_KEY לא מוגדר - הנתיב /api/quick-add חסום עד שיוגדר מפתח.');
}

function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

let TARGET_GROUP_ID = '';

const HOME_BUDGET_GROUPS = ['120363429815455473@g.us', 'תקציב משפחתי'];
const TRIP_BUDGET_GROUPS = ['120363411073949210@g.us', 'תקציב טיול'];

function cleanString(str) {
    return (str || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase();
}

const STORE_CATEGORY_MAP = [
    { category: 'סופר', keywords: ['שופרסל', 'אושר עד', 'רמי לוי', 'יוחננוף', 'טיב טעם', 'ויקטורי', 'מחסני השוק', 'קרפור', 'חצי חינם', 'ampm', 'am:pm', 'מגה', 'osher ad', 'shufersal', 'victory', 'carrefour', 'super'] },
    { category: 'דלק', keywords: ['פז', 'סונול', 'דלק', 'דור אלון', 'מנטה', 'אלונית', 'yellow', 'paz', 'sonol', 'delek', 'ten', 'תן'] },
    { category: 'פארם', keywords: ['סופר פארם', 'סופר-פארם', 'סופרפארם', 'be', 'בי', 'super-pharm', 'super pharm', 'pharm'] },
    { category: 'מסעדות', keywords: ['מקדונלדס', 'ארומה', 'גולדה', 'פיצה', 'בורגר', 'mcdonalds', 'aroma', 'golda', 'cafe', 'קפה'] },
    { category: 'תחבורה', keywords: ['רכבת', 'אגד', 'דן', 'מטרופולין', 'פנגו', 'pango', 'gett', 'גט', 'cibus'] }
];

function autoDetectCategory(text, defaultCategory = 'אשראי') {
    if (!text) return defaultCategory;
    const lower = text.toLowerCase();
    for (const item of STORE_CATEGORY_MAP) {
        for (const kw of item.keywords) {
            if (lower.includes(kw.toLowerCase())) {
                return item.category;
            }
        }
    }
    return defaultCategory;
}

function autoDetectTripCategory(text) {
    const lower = (text || '').toLowerCase();
    if (lower.includes('טיסה') || lower.includes('טיסות') || lower.includes('flight')) return 'טיסות';
    if (lower.includes('מלון') || lower.includes('מלונות') || lower.includes('דירה') || lower.includes('hotel') || lower.includes('airbnb')) return 'מלונות';
    if (lower.includes('מסעדה') || lower.includes('מסעדות') || lower.includes('אוכל') || lower.includes('קפה') || lower.includes('food')) return 'מסעדות ואוכל';
    if (lower.includes('רכב') || lower.includes('דלק') || lower.includes('מונית') || lower.includes('תחבורה') || lower.includes('car') || lower.includes('taxi')) return 'תחבורה ורכב';
    if (lower.includes('קניות') || lower.includes('שופינג') || lower.includes('אטרקציה') || lower.includes('מוזיאון')) return 'אטרקציות וקניות';
    return 'שונות';
}

const BACKUP_EMAIL = process.env.BACKUP_EMAIL || 'nadav.fraid@gmail.com';
const SMTP_USER = process.env.SMTP_USER || 'nadav.fraid@gmail.com';
const SMTP_PASS = process.env.SMTP_PASS || '';
const BACKUP_DIR = path.join(dataDir, 'backups');
const BACKUP_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP, 10) || 14);

let lastBackupResult = null; // { ok, time, name, emailed, error } של הגיבוי האחרון (לתצוגה באתר)

async function emailBackup(backupPath, dateStr) {
    if (!SMTP_USER || !SMTP_PASS) return { sent: false, reason: 'SMTP_USER/SMTP_PASS לא מוגדרים' };
    const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: SMTP_USER, pass: SMTP_PASS } });
    await transporter.sendMail({
        from: `"Budget Backup" <${SMTP_USER}>`,
        to: BACKUP_EMAIL,
        subject: `📊 גיבוי תקציב משפחתי יומי - ${dateStr}`,
        text: `מצורף קובץ בסיס הנתונים budget.db מעודכן להיום (${dateStr}).`,
        attachments: [{ filename: `backup-budget-${dateStr}.db`, path: backupPath }]
    });
    return { sent: true };
}

// גיבוי יומי: עותק עקבי בשרת (נשמרים BACKUP_KEEP האחרונים) + שליחה למייל אם הוגדר.
// כשל במייל לא מבטל את הגיבוי המקומי, ולהפך.
async function runBackup() {
    const dateStr = todayStr();
    const result = { ok: false, time: new Date().toISOString(), name: null, emailed: false, error: null };
    try {
        const backup = await createDailyBackup({ backupDir: BACKUP_DIR, dateStr, snapshot: snapshotTo, keep: BACKUP_KEEP });
        result.ok = true;
        result.name = backup.name;
        console.log(`📦 גיבוי נשמר: ${backup.name} (${backup.size} bytes)`);
        try {
            const mail = await emailBackup(backup.path, dateStr);
            result.emailed = mail.sent;
            if (mail.sent) console.log('✅ הגיבוי נשלח למייל');
            else console.log(`ℹ️ הגיבוי לא נשלח למייל: ${mail.reason}`);
        } catch (mailErr) {
            result.error = `שליחת המייל נכשלה: ${mailErr.message}`;
            console.error('❌ ' + result.error);
        }
    } catch (err) {
        result.error = err.message;
        console.error('❌ שגיאה ביצירת גיבוי:', err.message);
    }
    lastBackupResult = result;
    return result;
}

cron.schedule('0 1 * * *', () => runBackup(), { timezone: TZ_NAME });

cron.schedule('0 8 * * *', async () => {
    try {
        const executed = await processDueRecurringExpenses();
        for (const item of executed) {
            if (client && client.info && TARGET_GROUP_ID) {
                const catStats = await getCategoryRemaining(item.category);
                let msgText = `🔄 **תשלום קבוע הופעל אוטומטית:**\n• תשלום: ${item.title}\n• סכום: ₪${item.amount}\n• קטגוריה: ${item.category}`;
                if (catStats.limit > 0) {
                    msgText += `\n\n📊 מצב תקציב (${item.category}):\n• מסגרת: ₪${catStats.limit}\n• נותר בסעיף: ₪${catStats.remaining}`;
                }
                await client.sendMessage(TARGET_GROUP_ID, msgText);
            }
        }
    } catch (err) {
        console.error('שגיאה בעיבוד הוראות קבע:', err);
    }
}, { timezone: TZ_NAME });

const app = express();

app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    next();
});

const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '4mb' }));

app.post('/api/quick-add', async (req, res) => {
    if (!QUICK_ADD_KEY) {
        return res.status(503).json({ error: 'quick-add מושבת: לא הוגדר QUICK_ADD_KEY בשרת' });
    }
    if (!safeEqual(req.headers['x-api-key'] || '', QUICK_ADD_KEY)) {
        return res.status(401).json({ error: 'מפתח לא תקין' });
    }
    try {
        let { amount, category, description, sender } = req.body;
        let parsedAmount = 0;
        const fullText = `${amount || ''} ${description || ''}`.replace(/,/g, '');
        const matches = fullText.match(/(\d+(?:\.\d+)?)/g);

        if (matches && matches.length > 0) parsedAmount = parseFloat(matches[0]);
        if (!parsedAmount || isNaN(parsedAmount) || parsedAmount === 0) {
            return res.status(400).json({ error: 'לא זוהה סכום נומרי בהתראה', received: fullText });
        }

        let finalCategory = category || 'אשראי';
        if (finalCategory === 'אשראי') finalCategory = autoDetectCategory(fullText, 'אשראי');

        await addExpense(sender || 'Google Wallet', finalCategory, parsedAmount, description || fullText, fullText);
        res.json({ success: true, amount: parsedAmount, category: finalCategory });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Home-screen icon requests may be made outside the authenticated browser
// session, so expose only these non-sensitive static assets before Basic Auth.
const publicIconAssets = [
    '/favicon.ico',
    '/favicon-48.png',
    '/icon.svg',
    '/icon-192.png',
    '/icon-512.png',
    '/apple-touch-icon.png',
    '/apple-touch-icon-precomposed.png',
    '/manifest.json'
];

app.get(publicIconAssets, (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.sendFile(path.join(__dirname, 'public', req.path.slice(1)));
});

app.use((req, res, next) => {
    const b64auth = (req.headers.authorization || '').split(' ')[1] || '';
    const decoded = Buffer.from(b64auth, 'base64').toString();
    const sep = decoded.indexOf(':');
    const login = sep >= 0 ? decoded.slice(0, sep) : '';
    const password = sep >= 0 ? decoded.slice(sep + 1) : '';

    if (login && password && safeEqual(login, AUTH_USER) && safeEqual(password, AUTH_PASS)) return next();
    res.set('WWW-Authenticate', 'Basic realm="Family Budget"');
    res.status(401).send('נדרשת הזדהות לצפייה בתקציב המשפחתי');
});

app.use(express.static(path.join(__dirname, 'public')));

// הרצת גיבוי ידנית (שמירה בשרת + מייל אם הוגדר)
app.get('/api/test-backup', async (req, res) => {
    res.json(await runBackup());
});

// מצב הגיבויים להצגה באתר
app.get('/api/backup/status', (req, res) => {
    const backups = listBackups(BACKUP_DIR);
    res.json({
        count: backups.length,
        latest: backups[0] || null,
        emailConfigured: Boolean(SMTP_USER && SMTP_PASS),
        lastRun: lastBackupResult
    });
});

// הורדת גיבוי טרי למחשב/לטלפון: עותק עקבי של המסד כרגע, שנמחק מהשרת אחרי ההורדה
app.get('/api/backup/download', async (req, res) => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'budget-dl-'));
    const tmpFile = path.join(tmpDir, 'budget.db');
    const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });
    try {
        await snapshotTo(tmpFile);
        res.download(tmpFile, `budget-${todayStr()}.db`, () => cleanup());
    } catch (err) {
        cleanup();
        res.status(500).json({ error: err.message });
    }
});

// בלי פרמטרים: 100 ההוצאות האחרונות. ?category=...[&month=YYYY-MM]: הוצאות הקטגוריה (ברירת מחדל: החודש הנוכחי)
app.get('/api/expenses', async (req, res) => {
    const filter = parseExpenseListQuery(req.query, currentMonthStr());
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    try {
        res.json(await getExpenses(filter.value));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// התאריך של היום לפי אזור הזמן של המשפחה (לטופס הוספת הוצאה, כדי לא להסתמך על שעון המכשיר)
app.get('/api/today', (req, res) => res.json({ today: todayStr() }));

// הוספת הוצאה ידנית מהאתר (עם תאריך אופציונלי; ברירת מחדל: היום)
app.post('/api/expenses', async (req, res) => {
    const result = validateNewExpense(req.body, todayStr());
    if (!result.ok) return res.status(400).json({ error: result.error });
    try {
        const { amount, category, description, date } = result.value;
        const id = await addExpense('האתר', category, amount, description, '', date);
        res.status(201).json({ success: true, id, amount, category, description, date });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/expenses/:id', async (req, res) => {
    try {
        await deleteExpense(req.params.id);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/stats', async (req, res) => { try { res.json(await getMonthlyStats()); } catch (err) { res.status(500).json({ error: err.message }); } });
app.get('/api/monthly-summary/months', async (req, res) => {
    try { res.json(await getAvailableMonths()); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/monthly-summary', async (req, res) => {
    try {
        const month = req.query.month || currentMonthStr();
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'פורמט חודש לא תקין (YYYY-MM)' });
        res.json(await getMonthSummary(month));
    } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/budgets', async (req, res) => {
    try {
        const budgets = await getBudgets();
        const stats = await getMonthlyStats();
        const combined = budgets.map(b => {
            const stat = stats.find(s => s.category === b.category);
            const spent = stat ? stat.total : 0;
            return { id: b.id, category: b.category, monthly_limit: b.monthly_limit, spent: spent, remaining: b.monthly_limit - spent };
        });
        res.json(combined);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/budgets', async (req, res) => {
    try {
        const { category, monthly_limit } = req.body;
        if (!category || monthly_limit === undefined) return res.status(400).json({ error: 'חסרים נתונים' });
        await setBudget(category, parseFloat(monthly_limit));
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/recurring', async (req, res) => {
    try { res.json(await getRecurringExpenses()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/recurring', async (req, res) => {
    try {
        const { title, category, amount, day_of_month, description } = req.body;
        if (!title || !category || !amount || !day_of_month) return res.status(400).json({ error: 'חסרים נתונים' });
        await addRecurringExpense(title, category, parseFloat(amount), parseInt(day_of_month), description || '');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/recurring/:id', async (req, res) => {
    try {
        await deleteRecurringExpense(req.params.id);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

/* נתיבי API לטיול */
app.get('/api/trip/expenses', async (req, res) => {
    try { res.json(await getTripExpenses()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/trip/expenses', async (req, res) => {
    try {
        const { category, amount, description } = req.body;
        if (!category || !amount) return res.status(400).json({ error: 'חסרים נתונים' });
        await addTripExpense(category, parseFloat(amount), description || '');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/trip/expenses/:id', async (req, res) => {
    try {
        await deleteTripExpense(req.params.id);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// איפוס הטיול. לפני המחיקה נשמר עותק של מסד הנתונים (trip-before-reset-*.db בתיקיית הגיבויים)
app.post('/api/trip/reset', async (req, res) => {
    if (!req.body || req.body.confirm !== true) return res.status(400).json({ error: 'נדרש אישור' });
    try {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const backupFile = `trip-before-reset-${todayStr()}-${Date.now()}.db`;
        await snapshotTo(path.join(BACKUP_DIR, backupFile));
        const { resetTrip } = require('./db');
        const { deleted } = await resetTrip({ resetBudget: req.body.resetBudget === true });
        res.json({ success: true, deleted, backupFile });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/trip/summary', async (req, res) => {
    try { res.json(await getTripSummary()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/trip/budget', async (req, res) => {
    try {
        const { limit } = req.body;
        if (limit === undefined) return res.status(400).json({ error: 'חסרים נתונים' });
        await setTripBudget(parseFloat(limit));
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// עריכת הוצאה: סכום, קטגוריה, תאריך ותיאור. (גוף עם קטגוריה בלבד עדיין נתמך, להתאמה לאחור)
app.put("/api/expenses/:id", async (req, res) => {
    if (!/^\d+$/.test(String(req.params.id))) return res.status(400).json({ error: "מזהה הוצאה לא תקין" });
    const id = Number(req.params.id);
    const body = req.body || {};
    try {
        if (body.amount === undefined && body.date === undefined && body.description === undefined) {
            const category = typeof body.category === 'string' ? body.category.trim() : '';
            if (!category) return res.status(400).json({ error: "קטגוריה ריקה" });
            const result = await require("./db").updateExpenseCategory(id, category);
            if (!result.changes) return res.status(404).json({ error: "ההוצאה לא נמצאה" });
            return res.json({ success: true });
        }
        const input = validateExpenseUpdate(body, todayStr());
        if (!input.ok) return res.status(400).json({ error: input.error });
        const result = await updateExpense(id, input.value);
        if (!result.changes) return res.status(404).json({ error: "ההוצאה לא נמצאה" });
        res.json({ success: true, ...input.value, id });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ---- ייבוא קובצי אשראי ----
const uploadParser = express.raw({ type: 'application/octet-stream', limit: '8mb' });

function importDescription(row) {
    return row.installment ? `${row.merchant} (תשלום ${row.installment.n}/${row.installment.of})` : row.merchant;
}

app.post('/api/import/preview', uploadParser, async (req, res) => {
    try {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'לא התקבל קובץ' });
        let fileName = '';
        try { fileName = decodeURIComponent(req.get('x-filename') || '').slice(0, 200); } catch (e) { /* שם קובץ לא חיוני */ }
        const sheets = cardImport.readTabularFile(req.body, fileName);
        let parsed;
        const manual = req.get('x-mapping');
        if (manual) {
            let mapping;
            try { mapping = validateMapping(JSON.parse(manual)); } catch (e) { mapping = null; }
            if (!mapping) return res.status(400).json({ error: 'מיפוי העמודות לא תקין' });
            const headerRow = Math.max(0, parseInt(req.get('x-header-row') || '0', 10) || 0);
            const first = sheets.find(s => s.rows.length) || { rows: [] };
            await importDb.saveImportMapping(cardImport.headerSignature(first.rows[headerRow]), mapping);
            parsed = cardImport.parseWithManualMapping(sheets, headerRow, mapping);
        } else {
            parsed = cardImport.parseCardFile(sheets, await importDb.getImportMappings());
        }
        if (!parsed.ok) return res.json(parsed);
        if (parsed.rows.length === 0) return res.status(400).json({ error: 'לא נמצאו עסקאות בקובץ' });

        const rows = cardImport.assignKeys(parsed.rows);
        const known = await importDb.getExistingExternalIds(rows.map(r => r.key));
        const learned = await importDb.getMerchantCategories();
        const out = [];
        for (const row of rows) {
            const already = known.has(row.key);
            const matches = already ? [] : await importDb.findManualMatches(row.date, row.amount);
            const detected = learned[row.merchant] || autoDetectCategory(row.merchant, null);
            out.push({
                key: row.key, date: parsed.chargeDate || row.date, purchaseDate: row.date, merchant: row.merchant, amount: row.amount,
                originalAmount: row.originalAmount, installment: row.installment, fileCategory: row.fileCategory,
                description: importDescription(row),
                category: detected || 'אשראי',
                categoryKnown: Boolean(detected),
                status: already ? 'imported' : (matches.length ? 'maybe-duplicate' : 'new'),
                matches: matches.map(m => ({ id: m.id, date: m.date, description: m.description, category: m.category }))
            });
        }
        res.json({ ok: true, issuer: parsed.issuer, chargeDate: parsed.chargeDate || null, skipped: parsed.skipped, rows: out });
    } catch (err) {
        console.error('import preview failed:', err.message);
        res.status(400).json({ error: err.message || 'לא הצלחתי לקרוא את הקובץ' });
    }
});

app.post('/api/import/commit', async (req, res) => {
    const { items, error } = validateImportItems(req.body);
    if (error) return res.status(400).json({ error });
    try {
        res.json(await importDb.importCardExpenses(items));
    } catch (err) {
        console.error('import commit failed:', err.message);
        res.status(500).json({ error: 'הייבוא נכשל, לא נשמר דבר' });
    }
});

// ---- מצב עו"ש והיסטוריה ----
app.get('/api/balance', async (req, res) => {
    try {
        const balances = await getBalances();
        res.json({ latest: balances[0] || null, recent: balances.slice(0, 10) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/balance', async (req, res) => {
    const input = validateBalance(req.body, todayStr());
    if (!input.ok) return res.status(400).json({ error: input.error });
    try {
        await setBalance(input.value.date, input.value.amount);
        res.json(input.value);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/balance/:date', async (req, res) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.date)) return res.status(400).json({ error: 'תאריך לא תקין' });
    try {
        if (!(await deleteBalance(req.params.date))) return res.status(404).json({ error: 'לא נמצא' });
        res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/finance/history', async (req, res) => {
    try {
        res.json(buildHistory(await getLoans(), await getBalances(), currentMonthStr()));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---- הלוואות ----
const loanId = req => (/^\d+$/.test(String(req.params.id)) ? Number(req.params.id) : null);

app.get('/api/loans', async (req, res) => {
    try { res.json(await getLoans()); } catch (err) { res.status(500).json({ error: err.message }); }
});

// צפי החזר: ?start=0 (ברירת מחדל, התשלום הבא החודש) או ?start=1 (התשלום הבא בחודש הבא)
app.get('/api/loans/forecast', async (req, res) => {
    const start = req.query.start === undefined ? '0' : String(req.query.start);
    if (start !== '0' && start !== '1') return res.status(400).json({ error: 'start חייב להיות 0 או 1' });
    try {
        res.json(buildLoanForecast(await getLoans(), { currentMonth: currentMonthStr(), startOffset: Number(start) }));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/loans', async (req, res) => {
    const input = validateLoan(req.body);
    if (!input.ok) return res.status(400).json({ error: input.error });
    try {
        const id = await addLoan(input.value);
        res.status(201).json({ id, ...input.value });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/loans/:id', async (req, res) => {
    const id = loanId(req);
    if (id === null) return res.status(400).json({ error: 'מזהה הלוואה לא תקין' });
    const input = validateLoan(req.body);
    if (!input.ok) return res.status(400).json({ error: input.error });
    try {
        if (!(await updateLoan(id, input.value))) return res.status(404).json({ error: 'ההלוואה לא נמצאה' });
        res.json({ id, ...input.value });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// סימון תשלום אחד כשולם (delta: 1) או ביטול סימון (delta: -1)
app.post('/api/loans/:id/payment', async (req, res) => {
    const id = loanId(req);
    if (id === null) return res.status(400).json({ error: 'מזהה הלוואה לא תקין' });
    const delta = req.body && Number(req.body.delta);
    if (delta !== 1 && delta !== -1) return res.status(400).json({ error: 'delta חייב להיות 1 או -1' });
    try {
        const result = await adjustLoanPayment(id, delta);
        if (!result.loan) return res.status(404).json({ error: 'ההלוואה לא נמצאה' });
        if (!result.changed) return res.status(409).json({ error: delta === 1 ? 'כל התשלומים כבר סומנו כשולמו' : 'אין תשלום לבטל' , loan: result.loan });
        res.json(result.loan);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/loans/:id', async (req, res) => {
    const id = loanId(req);
    if (id === null) return res.status(400).json({ error: 'מזהה הלוואה לא תקין' });
    try {
        if (!(await deleteLoan(id))) return res.status(404).json({ error: 'ההלוואה לא נמצאה' });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/budgets/:id", async (req, res) => {
    try {
        const { deleteBudget } = require("./db");
        await deleteBudget(req.params.id);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


app.listen(PORT, () => {
    console.log(`🌐 Dashboard זמין בכתובת: http://localhost:${PORT}`);
});

const chromePath = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';
const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        executablePath: chromePath,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-accelerated-2d-canvas', '--no-first-run', '--no-zygote', '--disable-process-singleton']
    }
});

client.on('qr', (qr) => {
    console.log('סרוק את קוד ה-QR בטלפון:');
    qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
    console.log('🟢 הבוט מחובר בהצלחה ל-WhatsApp!');
});

const handleBudgetMessage = createMessageHandler({
    client,
    homeBudgetGroups: HOME_BUDGET_GROUPS,
    tripBudgetGroups: TRIP_BUDGET_GROUPS,
    cleanString,
    autoDetectCategory,
    autoDetectTripCategory,
    addExpense,
    deleteLastExpense,
    getCategoryRemaining,
    addTripExpense,
    deleteLastTripExpense,
    getTripSummary,
    onHomeGroupDetected: chatId => { TARGET_GROUP_ID = chatId; }
});

// "message" covers messages received from other family members. "message_create"
// also covers messages sent from the WhatsApp account connected to the bot.
// The shared handler deduplicates the incoming messages emitted by both events.
client.on('message', msg => handleBudgetMessage(msg, 'message'));
client.on('message_create', msg => handleBudgetMessage(msg, 'message_create'));

client.on('message_ack', (msg, ack) => {
    const messageId = msg?.id?._serialized || msg?.id?.id || 'ללא מזהה';
    console.log(`📬 אישור מסירה ${ack} להודעה ${messageId}`);
});

client.on('auth_failure', message => {
    console.error('❌ אימות WhatsApp נכשל:', message);
});

client.on('disconnected', reason => {
    console.error('🔴 חיבור WhatsApp נותק:', reason);
});

client.on('change_state', state => {
    console.log(`🔄 מצב חיבור WhatsApp: ${state}`);
});

client.initialize();
