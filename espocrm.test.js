import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { EspoStorage } from './espocrm.js';

function fixture(crmUrl = 'https://crm.example') {
    const kinds = ['products', 'factories', 'freights', 'history', 'containers', 'items'];
    const status = {
        version: 2, revision: 4, userId: 'user-a', accessSignature: 'editor', canCost: true,
        mapping: Object.fromEntries(kinds.map(kind => [kind, kind])),
        permissions: Object.fromEntries(kinds.map(kind => [kind, { read: true }])),
    };
    const calls = [];
    const config = { crmEnabled: true, crmUrl, crmDataset: 'sales' };
    const legacyKey = createHash('sha256').update(JSON.stringify([config.crmUrl, 'sales'])).digest('hex');
    const ctx = { credentials: { readRecord: async key => key.endsWith(legacyKey)
        ? { kind: 'grant', payload: { apiKey: 'test-key' } } : null } };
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
        assert.equal(Object.hasOwn(input, 'dataset'), false);
        calls.push(input);
        const { status: httpStatus, ...response } = await handler.run(input);
        return new Response(JSON.stringify(response), { status: httpStatus ?? 200 });
    });
    return { storage, status, calls, handler };
}

test('accepts an HTTP CRM URL for an API Key connection while rejecting unsupported URL components', async () => {
    const url = 'http://espo.local:8080/dev';
    const { storage, calls } = fixture(url);
    const input = { action: 'crmTest', apiKey: 'test-key' };
    const verified = await storage.configure({ ...input, url: url + '/api/v1/' });
    assert.equal(verified.url, url);

    for (const invalid of ['ftp://espo.local', 'http://user:password@espo.local', url + '?q=1', url + '#fragment']) {
        await assert.rejects(storage.configure({ ...input, url: invalid }), /站点地址须使用 HTTP 或 HTTPS/);
    }
    assert.deepEqual(calls, [{ action: 'status' }]);
});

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
    assert.equal(result.schemaVersion, 1);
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

test('binds personal authorization to the requested CRM connection and refreshes rotated tokens once', async () => {
    const { status } = fixture();
    const crmUrl = 'http://espo.local:8080';
    const records = new Map();
    let config = {};
    const ctx = {
        fiber: { entry: {} },
        get: () => ({ edit: async (_, update) => { config = update(config); } }),
        credentials: {
            readRecord: async key => records.get(key),
            modifyRecord: async (key, update) => { records.set(key, update(records.get(key))); },
        },
    };
    let accessToken = 'initial-access';
    let refreshes = 0;
    let challenge;
    const storage = new EspoStorage(ctx, config, async (url, init) => {
        assert.equal(init.redirect, 'error');
        if (url.endsWith('/oauth/token')) {
            assert.equal(url, crmUrl + '/oauth/token');
            assert.equal(init.body.get('client_id'), 'client-a');
            if (init.body.get('grant_type') === 'authorization_code') {
                assert.equal(init.body.get('redirect_uri'), 'http://localhost:3000/api/quote-workbench/oauth/callback');
                assert.equal(init.body.get('code'), 'approved-code');
                assert.equal(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'), challenge);
                return Response.json({ access_token: accessToken, refresh_token: 'initial-refresh', expires_in: 3600 });
            }
            assert.equal(init.body.get('refresh_token'), 'initial-refresh');
            refreshes++;
            accessToken = 'rotated-access';
            return Response.json({ access_token: accessToken, refresh_token: 'rotated-refresh', expires_in: 3600 });
        }
        assert.equal(url, crmUrl + '/api/v1/QuoteWorkbench/action/storage');
        assert.equal(init.headers.Authorization, 'Bearer ' + accessToken);
        assert.equal(init.headers['X-Api-Key'], undefined);
        assert.equal(Object.hasOwn(JSON.parse(init.body), 'dataset'), false);
        return Response.json({ value: { ...status, userName: 'Sales User' } });
    });
    const input = { url: crmUrl, clientId: 'client-a', authMode: 'oauth' };
    const authorization = await storage.beginAuthorization(input, 'http://localhost:3000');
    const authorizeUrl = new URL(authorization.url);
    assert.equal(authorizeUrl.origin, crmUrl);
    assert.equal(authorizeUrl.pathname, '/oauth/authorize');
    assert.equal(authorizeUrl.searchParams.get('state'), authorization.state);
    assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
    challenge = authorizeUrl.searchParams.get('code_challenge');
    await assert.rejects(storage.finishAuthorization({ state: 'wrong' }), /授权请求已失效/);
    assert.equal(await storage.finishAuthorization({ state: authorization.state, code: 'approved-code' }), null);
    const callback = new URL(authorizeUrl.searchParams.get('redirect_uri'));
    callback.search = new URLSearchParams({ state: authorization.state, code: 'approved-code' });
    const webPage = storage.receiveAuthorization(callback);
    assert.equal(webPage.status, 200);
    assert.doesNotMatch(await webPage.text(), /dsh:\/\/open/);
    assert.equal(storage.receiveAuthorization(callback).status, 400);
    const verified = await storage.finishAuthorization({ state: authorization.state });
    assert.equal(verified.userName, 'Sales User');
    assert.equal(storage.configured(), false);
    assert.equal(records.size, 0);
    await assert.rejects(storage.finishAuthorization({ state: authorization.state }), /授权请求已失效/);

    const save = { ...input, action: 'crmSave', oauthState: authorization.state };
    await assert.rejects(storage.configure({ ...save, url: 'https://other.example' }), /请先使用当前设置/);
    const saved = await storage.configure(save);
    assert.equal(saved.userName, 'Sales User');
    assert.equal(saved.grantId, undefined);
    assert.equal(JSON.stringify(saved).includes(accessToken), false);
    assert.equal(config.crmAuthMode, 'oauth');
    const [grant] = records.values();
    grant.payload.expires = 0;

    const restarted = new EspoStorage(ctx, config, storage.request);
    await Promise.all([restarted.withConnection(() => {}), restarted.withConnection(() => {})]);
    assert.equal(refreshes, 1);
    assert.equal([...records.values()][0].payload.refreshToken, 'rotated-refresh');
    assert.equal(restarted.state().userName, 'Sales User');
});

test('desktop authorization accepts the matching callback through its temporary loopback server', async t => {
    const launches = [];
    const storage = new EspoStorage({}, {}, fetch, () => launches.push('desktop'));
    t.after(() => storage.cancelAuthorization());
    const { url, state } = await storage.beginAuthorization({
        url: 'http://crm.local', clientId: 'client-a', desktop: true,
    }, 'dsh-app://app');
    const callback = new URL(new URL(url).searchParams.get('redirect_uri'));
    assert.equal(callback.hostname, '127.0.0.1');
    assert.equal(callback.pathname, '/api/quote-workbench/oauth/callback');
    assert.ok(callback.port);
    callback.search = new URLSearchParams({ state: 'wrong', error: 'access_denied' });
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set('state', state);
    assert.equal(storage.receiveAuthorization(callback).status, 400);
    assert.equal(await storage.finishAuthorization({ state }), null);
    const result = await fetch(callback);
    assert.equal(result.status, 200);
    assert.match(await result.text(), /href="dsh:\/\/open"/);
    assert.deepEqual(launches, []);
    await assert.rejects(storage.finishAuthorization({ state }), /授权未完成/);
    await assert.rejects(fetch(callback), /fetch failed/);
});

test('a valid desktop callback requests activation once and provides a link without OAuth parameters', async t => {
    const launches = [];
    const { status } = fixture();
    const storage = new EspoStorage({}, {}, async (url, init) => {
        if (url.endsWith('/oauth/token')) {
            assert.equal(init.body.get('code'), 'granted-code');
            return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
        }
        return Response.json({ value: { ...status, userName: 'Sales User' } });
    }, () => launches.push('desktop'));
    t.after(() => storage.cancelAuthorization());
    const { url, state } = await storage.beginAuthorization({
        url: 'http://crm.local', clientId: 'client-a', desktop: true,
    }, 'dsh-app://app');
    const callback = new URL(new URL(url).searchParams.get('redirect_uri'));
    callback.search = new URLSearchParams({ state: 'wrong', code: 'granted-code' });
    assert.equal((await fetch(callback)).status, 400);
    assert.deepEqual(launches, []);
    callback.searchParams.set('state', state);
    const page = await fetch(callback);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /href="dsh:\/\/open">打开 DeepSeek Harness/);
    assert.equal(html.includes(state), false);
    assert.equal(html.includes('granted-code'), false);
    assert.doesNotMatch(html, /window\.close/);
    assert.deepEqual(launches, ['desktop']);
    assert.equal((await storage.finishAuthorization({ state })).userName, 'Sales User');
    await assert.rejects(fetch(callback), /fetch failed/);
});
