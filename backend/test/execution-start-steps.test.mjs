import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startSteps, filledIn } from '../server/execution/start-steps.mjs';

const VENDORPAY = JSON.parse(readFileSync(new URL('./fixtures/start-steps-vendorpay.json', import.meta.url), 'utf8'));
const changed = change => { const steps = structuredClone(VENDORPAY); change(steps, steps.application, steps.tests); return steps; };

test('valid steps are accepted in one fixed form, whatever order they came in', () => {
    const steps = startSteps(VENDORPAY), other = changed((_, a) => { a.environment = Object.fromEntries(Object.entries(a.environment).reverse()); });
    assert.equal(JSON.stringify(startSteps(other)), JSON.stringify(steps));
    assert.deepEqual(startSteps(steps), steps);
});

test('a run\'s own values are filled in', () => {
    assert.deepEqual(filledIn({ A: '{{commit_short}}', B: 'x {{app_url}}/y {{commit}}', C: 'plain' }, { commit_short: 'abc1234', app_url: 'http://localhost:3000', commit: 'abc' }),
        { A: 'abc1234', B: 'x http://localhost:3000/y abc', C: 'plain' });
});

test('anything unknown, missing or unsafe refuses the steps and says where', () => {
    const cases = [
        [null, /the whole/], [[], /the whole/], [changed(s => { s.format = 'x'; }), /format/], [changed(s => { s.extra = 1; }), /"extra" is not known/], [changed(s => { delete s.tests; }), /"tests" is missing/],
        [changed((_, a) => { a.node = '22'; }), /application\.node/], [changed((_, a) => { a.node = 18; }), /application\.node/], [changed((_, a) => { a.image = 'evil/image'; }), /"image" is not known/],
        [changed((_, a) => { a.database = 'mysql:8'; }), /application\.database/], [changed((_, a) => { a.database = 'constructor'; }), /application\.database/], [changed((_, a) => { a.database = null; }), /needs a database/],
        [changed((_, a) => { a.install = []; }), /application\.install/], [changed((_, a) => { a.install = ['npm ci\nrm -rf /']; }), /application\.install/], [changed((_, a) => { a.prepare = Array(11).fill('x'); }), /application\.prepare/],
        [changed((_, a) => { a.start = ' '; }), /application\.start/], [changed((_, a) => { a.start = 'node {{commit}}.js'; }), /application\.start.*\$NAME/], [changed((_, a) => { a.prepare = ['psql {{database_url}}']; }), /application\.prepare.*\$NAME/], [changed((_, a) => { a.port = 80; }), /application\.port/], [changed((_, a) => { a.healthPath = 'http://other/'; }), /application\.healthPath/],
        [changed((_, a) => { a.versionPath = '/v?x=1'; }), /application\.versionPath/], [changed((_, a) => { a.environment.PATH = '/x'; }), /"PATH" cannot be set/], [changed((_, a) => { a.environment.NODE_OPTIONS = '--require x'; }), /"NODE_OPTIONS" cannot be set/],
        [changed((_, a) => { a.environment.X = '{{github_token}}'; }), /github_token.*not known/], [changed((_, _a, t) => { t.environment.QIVVERA_TESTS = '[]'; }), /"QIVVERA_TESTS" cannot be set/],
        [changed((_, _a, t) => { t.environment.A = 'a\nb'; }), /one line/], [changed((_, _a, t) => { t.install = 'npm ci'; }), /tests\.install/],
    ];
    for (const [steps, reason] of cases) assert.throws(() => startSteps(steps), error => error.code === 'START_STEPS_INVALID' && reason.test(error.message), String(reason));
});
