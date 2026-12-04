import assert from 'node:assert/strict';
import test from 'node:test';
import { EspoStorage } from './espocrm.js';

function fixture() {
    const kinds = ['products', 'factories', 'freights', 'history', 'containers', 'items'];
    const status = {
        version: 1, revision: 4, userId: 'user-a', accessSignature: 'editor', canCost: true,
        mapping: Object.fromEntries(kinds.map(kind => [kind, kind])),
        permissions: Object.fromEntries(kinds.map(kind => [kind, { read: true }])),
    };
    const calls = [];
    const config = { crmEnabled: true, crmUrl: 'https://crm.example', crmDataset: 'sales' };
    const ctx = { credentials: { readRecord: async () => ({ kind: 'grant', payload: { apiKey: 'test-key' } }) } };
    const handler = { run(input) {
        if (input.action === 'status') return { value: status };
        if (input.action === 'list') return { value: { rows: [], nextOffset: null, revision: status.revision } };
        throw Error('Unexpected action');
    } };
    const storage = new EspoStorage(ctx, config, async (url, init) => {
        assert.equal(url, config.crmUrl + '/api/v1/QuoteWorkbench/action/storage');
        assert.equal(init.headers['X-Api-Key'], 'test-key');
        assert.equal(init.redirect, 'error');
        const input = JSON.parse(init.body);
        calls.push(input);
        const { status: httpStatus, ...response } = await handler.run(input);
        return new Response(JSON.stringify(response), { status: httpStatus ?? 200 });
    });
    return { storage, status, calls, handler };
}

test('reads all pages and drops cached cost data when access changes', async () => {
    const { storage, status, handler } = fixture();
    const original = handler.run;
    handler.run = input => {
        if (input.action === 'list' && input.kind === 'history') {
            return { value: { rows: [{ id: 'h' + input.offset }], nextOffset: input.offset === 0 ? 1 : null, revision: 4 } };
        }
        return original(input);
    };
    const result = await storage.snapshot();
    assert.deepEqual(result.history.map(row => row.id), ['h0', 'h1']);
    assert.equal(result.connection.stale, false);
    assert.equal(JSON.stringify(result).includes('test-key'), false);

    handler.run = () => { throw Error('offline'); };
    const offline = await storage.snapshot();
    assert.deepEqual(offline.history, result.history);
    assert.equal(offline.connection.stale, true);

    status.accessSignature = 'reader';
    handler.run = input => {
        if (input.action === 'status') return original(input);
        throw Error('offline during read');
    };
    await assert.rejects(storage.snapshot(), /无法连接/);
    handler.run = () => ({ status: 401, error: 'Invalid test-key' });
    await assert.rejects(storage.snapshot(), error => error.status === 401 && !error.message.includes('test-key'));
    assert.equal(storage.state().scope, null);
    assert.equal(storage.state().canCost, false);
});

test('checks an ambiguous commit using the same operation ID before reporting success', async () => {
    const { storage, status, calls, handler } = fixture();
    const original = handler.run;
    const outcome = { id: 'new-row', revision: 5, recordVersion: 1 };
    handler.run = input => {
        if (input.action === 'write') {
            assert.equal(input.operationId, 'op-stable');
            status.revision = 5;
            throw Error('connection lost after commit');
        }
        if (input.action === 'operation') {
            assert.equal(input.operationId, 'op-stable');
            return { value: outcome };
        }
        return original(input);
    };
    const response = await storage.execute({
        action: 'add', kind: 'products', revision: 4, operationId: 'op-stable',
        record: { name: 'DMSO', cas: '67-68-5' },
    });
    assert.deepEqual(response.saved, outcome);
    assert.equal(response.revision, 5);
    assert.equal(calls.filter(input => input.action === 'write').length, 1);
});
