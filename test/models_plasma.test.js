// 2.5.12: Plasma 1.0 between Liquid and Solid.
const assert = require('assert');
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
const c = require('../src/config');
assert.strictEqual(c.normalizeModel('plasma'), 'deiza-plasma');
assert.strictEqual(c.normalizeModel('/plasma'.slice(1)), 'deiza-plasma');
assert.strictEqual(c.normalizeModel('plasma-1.0'), 'deiza-plasma-1.0');
assert.strictEqual(c.normalizeModel('deiza-plasma'), 'deiza-plasma');
assert.strictEqual(c.MODEL_INFO['deiza-plasma'].name, 'Deiza Plasma 1.0');
assert.strictEqual(c.contextLimit('deiza-plasma'), 1048576);
assert.ok(c.NATIVE_MODELS.includes('deiza-plasma'));
const ui = require('../src/ui');
assert.ok(ui.modelBadge('deiza-plasma').includes('PLASMA 1.0'));
const sel = ui.renderModelSelector('deiza-plasma');
assert.ok(sel.includes('Deiza Plasma 1.0') && sel.includes('/model plasma') && sel.includes('[ACTIVO]'));
console.log('models_plasma ok');
