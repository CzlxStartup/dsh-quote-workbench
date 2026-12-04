import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const kinds = ['products', 'factories', 'freights', 'history', 'containers'];
const adapterVersion = 2;
const backupVersion = 1;
const timeout = 15_000;
const authorizationLifetime = 10 * 60_000;
const oauthScopes = ['QwProduct', 'QwFactoryQuote', 'QwFreightQuote', 'QwCalculation', 'QwContainerPlan', 'QwContainerItem'];
export const oauthCallbackPath = '/api/quote-workbench/oauth/callback';
const desktopOAuthCallback = 'http://127.0.0.1' + oauthCallbackPath;
const harnessOpenUrl = 'dsh://open';

function activateHarness() {
    const launchers = {
        darwin: ['/usr/bin/open', harnessOpenUrl],
        win32: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
            `Start-Process -FilePath '${harnessOpenUrl}' -ErrorAction Stop`],
        linux: ['gio', 'open', harnessOpenUrl],
    };
    const launcher = launchers[process.platform];
    if (!launcher) return;

    const [file, ...args] = launcher;
    const env = { ...process.env };
    // 桌面 Host 以 Node 模式运行；通过系统协议启动的桌面客户端需要正常的 Electron 环境。
    delete env.ELECTRON_RUN_AS_NODE;
    try { execFile(file, args, { env, timeout: 5000, windowsHide: true }, () => {}); }
    catch { /* 系统无法唤起客户端时，回调页仍可手动打开。 */ }
}

function callbackPage(accepted, desktop) {
    const nonce = randomUUID();
    const message = accepted ? '请返回报价工作台查看授权结果。' : '授权请求已失效，请回到报价工作台重新发起授权。';
    const returnLink = accepted && desktop ? `<p><a href="${harnessOpenUrl}">打开 DeepSeek Harness</a></p>` : '';
    return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>EspoCRM 授权</title><p>${message}</p>${returnLink}
<script nonce="${nonce}">history.replaceState(null, '', location.pathname);${accepted && !desktop ? 'window.close();' : ''}</script></html>`, {
        status: accepted ? 200 : 400,
        headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
        },
    });
}

function scopeKey(...parts) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function siteUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw Error('请填写完整的 EspoCRM 站点地址。');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw Error('EspoCRM 站点地址须使用 HTTP 或 HTTPS，且不能包含身份信息、查询参数或片段。');
    }
    return url.href.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
}

function readConfig(config, key) {
    const value = config[key];
    return typeof value?.get === 'function' ? value.get() : value;
}

function connectionConfig(input) {
    return { enabled: true, url: siteUrl(input.url) };
}

function oauthClientId(input) {
    return typeof input.clientId === 'string' ? input.clientId.trim() : '';
}

function configState(config) {
    const { grantId, ...state } = config;
    return state;
}

export class CrmError extends Error {
    constructor(message, status, conflict, operationId) {
        super(message);
        this.status = status;
        this.conflict = conflict;
        this.operationId = operationId;
    }
}

export class EspoStorage {
    constructor(ctx, config, request = fetch, openDesktop = activateHarness) {
        this.ctx = ctx;
        this.config = config;
        this.request = request;
        this.openDesktop = openDesktop;
        this.cached = null;
        this.connection = null;
        this.failure = null;
        this.reading = null;
        this.pendingAuth = null;
        this.refreshing = new Map();
    }

    parameters() {
        return this.saved ?? {
            enabled: Boolean(readConfig(this.config, 'crmEnabled')),
            url: readConfig(this.config, 'crmUrl') || '',
            authMode: readConfig(this.config, 'crmAuthMode') || 'apiKey',
            clientId: readConfig(this.config, 'crmOAuthClientId') || '',
            grantId: readConfig(this.config, 'crmOAuthGrantId') || '',
        };
    }

    configured() {
        return this.parameters().enabled;
    }

    credentialKey(config) {
        return 'quote-workbench/espo/' + (config.authMode === 'oauth'
            ? 'oauth/' + config.grantId
            : scopeKey(config.url));
    }

    async credential(config) {
        const prefix = 'quote-workbench/espo/';
        let record = await this.ctx.credentials.readRecord(this.credentialKey(config));
        if (!record && config.authMode === 'apiKey') {
            // 兼容旧版按站点和数据集保存的 API Key。
            const legacy = config.url === readConfig(this.config, 'crmUrl') ? readConfig(this.config, 'crmDataset') : null;
            record = await this.ctx.credentials.readRecord(prefix + scopeKey(config.url, legacy || 'default'));
        }
        return record?.kind === 'grant' ? record.payload : null;
    }

    state() {
        const config = this.parameters();
        return {
            ...configState(config),
            scope: this.connection?.scope ?? (config.enabled ? null : 'local'),
            instance: config.enabled ? scopeKey(config.url) : 'local',
            lastSuccess: this.cached?.lastSuccess ?? null,
            frozen: this.connection?.frozen ?? false,
            revision: this.connection?.revision,
            stale: Boolean(this.failure && this.cached),
            error: this.failure,
            canManageBackups: this.connection?.canManageBackups ?? false,
            canCost: this.connection?.canCost ?? !config.enabled,
            permissions: this.connection?.permissions,
            mapping: this.connection?.mapping,
            userName: this.connection?.userName,
        };
    }

    async configure(input, signal) {
        if (input.authMode === 'oauth') return this.saveAuthorization(input, signal);
        const config = { ...connectionConfig(input), authMode: 'apiKey', clientId: '', grantId: '' };
        const apiKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : (await this.credential(config))?.apiKey;
        if (!apiKey) throw Error('请填写 CRM API Key。');
        const credential = { apiKey };
        const state = await this.call(config, credential, { action: 'status' }, signal);
        this.validateStatus(state);
        if (input.action === 'crmTest') return this.verified(config, state);
        return this.saveConnection(config, credential, state);
    }

    verified(config, state) {
        const { mapping, permissions, canManageBackups, canCost, userId, userName } = state;
        return { ...configState(config), mapping, permissions, canManageBackups, canCost, userId, userName };
    }

    async beginAuthorization(input, origin) {
        const clientId = oauthClientId(input);
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(clientId)) throw Error('请填写有效的 EspoCRM OAuth 客户端 ID。');
        const config = { ...connectionConfig(input), authMode: 'oauth', clientId, grantId: randomUUID() };
        const desktop = input.desktop === true;
        const callback = desktop ? new URL(desktopOAuthCallback) : new URL(oauthCallbackPath, origin);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname);
        if (callback.protocol !== 'https:' && !(callback.protocol === 'http:' && loopback)) {
            throw Error('请通过 HTTPS 或本机地址打开 DSH，以接收 EspoCRM 授权。');
        }
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        const expires = Date.now() + authorizationLifetime;
        this.cancelAuthorization();
        const pending = { config, state, verifier, expires, desktop };
        this.pendingAuth = pending;
        pending.timer = setTimeout(() => this.cancelAuthorization(state), authorizationLifetime);
        pending.timer.unref();
        if (desktop) {
            try {
                callback.port = await this.listenForAuthorization(pending);
            } catch (error) {
                this.cancelAuthorization(state);
                throw error;
            }
        }
        pending.redirectUri = callback.href;

        const authorize = new URL(config.url + '/oauth/authorize');
        authorize.search = new URLSearchParams({
            response_type: 'code', client_id: clientId, redirect_uri: pending.redirectUri,
            scope: oauthScopes.join(' '), state, code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        });
        return { url: authorize.href, state };
    }

    async listenForAuthorization(pending) {
        const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (request, response) => {
            const host = `127.0.0.1:${server.address()?.port}`;
            if (request.method !== 'GET' || request.headers.host !== host || !request.url?.startsWith('/')) {
                response.writeHead(404, { connection: 'close' }).end();
                return;
            }
            let url;
            try { url = new URL(request.url, 'http://' + host); } catch {}
            if (url?.host !== host || url.pathname !== oauthCallbackPath) {
                response.writeHead(404, { connection: 'close' }).end();
                return;
            }
            const page = this.receiveAuthorization(url, pending);
            const { code, error } = pending.callback ?? {};
            const shouldOpenDesktop = page.ok && !error && code && code.length <= 8192;
            response.writeHead(page.status, { ...Object.fromEntries(page.headers), connection: 'close' });
            response.end(await page.text(), () => {
                if (shouldOpenDesktop) this.openDesktop();
            });
        });
        pending.server = server;
        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', resolve);
            });
            if (this.pendingAuth !== pending) {
                server.close();
                throw Error('授权请求已失效，请重新发起授权。');
            }
            server.unref();
            return String(server.address().port);
        } catch {
            throw Error('无法开启本机 EspoCRM 授权回调，请重新发起授权。');
        }
    }

    cancelAuthorization(state) {
        const pending = this.pendingAuth;
        if (!pending || (state !== undefined && pending.state !== state)) return;
        this.pendingAuth = null;
        clearTimeout(pending.timer);
        pending.server?.close();
    }

    receiveAuthorization(url, desktopAttempt) {
        const pending = this.pendingAuth;
        const accepted = pending?.verifier && pending.expires > Date.now() && !pending.callback &&
            pending.state === url.searchParams.get('state') &&
            (pending.desktop ? pending === desktopAttempt : !desktopAttempt);
        if (accepted) {
            pending.callback = { code: url.searchParams.get('code'), error: url.searchParams.get('error') };
            pending.server?.close();
        }
        return callbackPage(accepted, Boolean(desktopAttempt));
    }

    async finishAuthorization(input, signal) {
        const pending = this.pendingAuth;
        if (!pending?.verifier || pending.expires <= Date.now() || pending.state !== input.state) {
            throw new CrmError('授权请求已失效，请重新发起授权。', 400);
        }
        if (!pending.callback) return null;
        const { code, error } = pending.callback;
        const verifier = pending.verifier;
        delete pending.verifier;
        delete pending.callback;
        try {
            if (error || !code || code.length > 8192) {
                throw new CrmError('EspoCRM 授权未完成，请重新发起授权。', 400);
            }
            const credential = await this.token(pending.config, {
                grant_type: 'authorization_code', code,
                redirect_uri: pending.redirectUri, code_verifier: verifier,
            }, signal);
            const state = await this.call(pending.config, credential, { action: 'status' }, signal);
            this.validateStatus(state);
            if (this.pendingAuth !== pending || pending.expires <= Date.now()) {
                throw new CrmError('授权请求已失效，请重新发起授权。', 400);
            }
            pending.credential = credential;
            pending.userId = state.userId;
            return this.verified(pending.config, state);
        } catch (error) {
            this.cancelAuthorization(pending.state);
            throw error;
        }
    }

    async saveAuthorization(input, signal) {
        const pending = this.pendingAuth;
        const selected = connectionConfig(input);
        if (input.action !== 'crmSave' || !pending?.credential || pending.state !== input.oauthState ||
            pending.expires <= Date.now() || selected.url !== pending.config.url ||
            oauthClientId(input) !== pending.config.clientId) {
            throw new CrmError('请先使用当前设置完成 EspoCRM 授权。', 400);
        }
        const state = await this.call(pending.config, pending.credential, { action: 'status' }, signal);
        this.validateStatus(state);
        if (state.userId !== pending.userId) throw new CrmError('EspoCRM 授权身份已改变，请重新授权。', 412);
        const result = await this.saveConnection(pending.config, pending.credential, state);
        this.cancelAuthorization(pending.state);
        return result;
    }

    async saveConnection(config, credential, state) {
        const editor = this.ctx.get('configEditor');
        const entry = this.ctx.fiber?.entry;
        if (!editor || !entry) throw Error('当前 DSH Host 未提供配置编辑服务。');
        const previous = this.parameters();
        await this.ctx.credentials.modifyRecord(this.credentialKey(config), () => ({ kind: 'grant', payload: credential }));
        await editor.edit(entry, current => {
            const { crmDataset, ...settings } = current;
            return {
                ...settings, crmEnabled: true, crmUrl: config.url,
                crmAuthMode: config.authMode, crmOAuthClientId: config.clientId, crmOAuthGrantId: config.grantId,
            };
        });
        this.saved = config;
        this.cached = null;
        this.failure = null;
        this.reading = null;
        this.setConnection(config, state);
        if (previous.authMode === 'oauth' && previous.grantId && previous.grantId !== config.grantId) {
            await this.forgetCredential(previous);
        }
        return this.state();
    }

    async disconnect(input) {
        if (!input.confirm) throw Error('请先导出并核对切换后的 CRM 记录，再确认切回本地。');
        const editor = this.ctx.get('configEditor');
        const entry = this.ctx.fiber?.entry;
        if (!editor || !entry) throw Error('当前 DSH Host 未提供配置编辑服务。');
        const config = this.parameters();
        await editor.edit(entry, current => ({ ...current, crmEnabled: false, crmOAuthGrantId: '' }));
        this.saved = { ...config, enabled: false, grantId: '' };
        this.cached = this.connection = this.failure = this.reading = null;
        this.cancelAuthorization();
        if (config.authMode === 'oauth') await this.forgetCredential(config);
        return this.state();
    }

    async forgetCredential(config) {
        // 连接切换后等旧刷新退出，再清理原凭据。
        try { await this.refreshing.get(config.grantId); } catch {}
        try { await this.ctx.credentials.deleteRecord(this.credentialKey(config)); } catch {}
    }

    async token(config, grant, signal) {
        let response;
        try {
            response = await this.request(config.url + '/oauth/token', {
                method: 'POST', redirect: 'error',
                body: new URLSearchParams({ ...grant, client_id: config.clientId }),
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
            });
        } catch {
            if (signal?.aborted) throw signal.reason;
            throw new CrmError('无法连接 EspoCRM 授权服务。', 0);
        }
        let data;
        try { data = await response.json(); } catch {}
        if (response.status >= 500 || response.status === 429) {
            throw new CrmError('EspoCRM 授权服务暂不可用。', response.status);
        }
        if (!response.ok || typeof data?.access_token !== 'string' || !data.access_token ||
            typeof data.refresh_token !== 'string' || !data.refresh_token ||
            !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
            throw new CrmError('EspoCRM 授权失败或已失效，请检查 OAuth 客户端设置并重新授权。', 401);
        }
        return { accessToken: data.access_token, refreshToken: data.refresh_token, expires: Date.now() + data.expires_in * 1000 };
    }

    oauthCredential(config) {
        let task = this.refreshing.get(config.grantId);
        if (!task) {
            task = (async () => {
                const credential = await this.credential(config);
                if (!credential?.refreshToken) throw new CrmError('请重新授权 EspoCRM 账号。', 401);
                if (credential.expires > Date.now() + 30_000) return credential;
                const refreshed = await this.token(config, { grant_type: 'refresh_token', refresh_token: credential.refreshToken });
                await this.ctx.credentials.modifyRecord(this.credentialKey(config), () => ({ kind: 'grant', payload: refreshed }));
                return refreshed;
            })().finally(() => this.refreshing.delete(config.grantId));
            this.refreshing.set(config.grantId, task);
        }
        return task;
    }

    validateStatus(state) {
        if (state?.version !== adapterVersion || !state.userId || !Number.isSafeInteger(state.revision) ||
            ![...kinds, 'items'].every(kind => typeof state.mapping?.[kind] === 'string' && state.permissions?.[kind])) {
            throw new CrmError('CRM 的报价工作台扩展版本或实体映射不匹配。', 412);
        }
    }

    setConnection(config, status) {
        const scope = scopeKey(config.url, status.userId);
        if (this.connection?.scope !== scope || this.connection.accessSignature !== status.accessSignature) this.cached = null;
        this.connection = { ...status, scope };
    }

    async call(config, credential, input, signal) {
        const oauth = config.authMode === 'oauth';
        const secret = oauth ? credential.accessToken : credential.apiKey;
        const authorization = oauth ? { Authorization: 'Bearer ' + secret } : { 'X-Api-Key': secret };
        let response;
        try {
            response = await this.request(siteUrl(config.url) + '/api/v1/QuoteWorkbench/action/storage', {
                method: 'POST',
                redirect: 'error',
                headers: { 'Content-Type': 'application/json', ...authorization },
                body: JSON.stringify(input),
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
            });
        } catch {
            if (signal?.aborted) throw signal.reason;
            throw new CrmError('无法连接 EspoCRM，或请求已超时。', 0);
        }
        let data;
        try { data = await response.json(); } catch {}
        if (!response.ok) {
            const messages = {
                401: oauth ? 'EspoCRM 授权已失效，请重新授权账号。' : 'EspoCRM API Key 无效或已失效。',
                403: '当前 CRM 身份无权执行此操作。',
                404: '找不到 CRM 报价工作台扩展，请检查地址和部署版本。',
                413: '请求体超过 CRM 上传上限。',
                429: 'CRM 请求过于频繁，请稍后重试。',
            };
            const details = response.status !== 401 && response.status < 500 && typeof data?.error === 'string' ? data.error : null;
            throw new CrmError(details?.split(secret).join('[已隐藏]') || messages[response.status] || 'EspoCRM 未能处理请求。',
                response.status, data?.conflict);
        }
        if (!data || !Object.hasOwn(data, 'value')) throw new CrmError('CRM 返回了无效的扩展响应。', 412);
        return data.value;
    }

    async withConnection(fn, signal) {
        const config = this.parameters();
        if (!config.enabled) throw Error('请先连接 EspoCRM。');
        const selection = JSON.stringify(config);
        const isCurrent = () => selection === JSON.stringify(this.parameters());
        try {
            const credential = config.authMode === 'oauth' ? await this.oauthCredential(config) : await this.credential(config);
            if (!credential?.apiKey && !credential?.accessToken) throw new CrmError('请重新配置 CRM API Key。', 401);
            const call = (input, requestSignal = signal) => {
                if (!isCurrent()) throw new CrmError('CRM 连接配置已改变，请刷新。', 412);
                return this.call(config, credential, input, requestSignal);
            };
            const status = await call({ action: 'status' });
            this.validateStatus(status);
            if (!isCurrent()) throw new CrmError('CRM 连接配置已改变，请刷新。', 412);
            this.setConnection(config, status);
            this.failure = null;
            return await fn(call, status);
        } catch (error) {
            if (!isCurrent()) throw error;
            if (error?.status === 401 || error?.status === 403 || error?.status === 412) {
                this.cached = null;
                this.connection = null;
            }
            if (!signal?.aborted) this.failure = error.message;
            throw error;
        }
    }

    snapshot(signal, { offline = true } = {}) {
        if (!this.reading) {
            const task = this.readAll().finally(() => {
                if (this.reading === task) this.reading = null;
            });
            this.reading = task;
        }
        return this.reading.catch(error => {
            if (signal?.aborted) throw signal.reason;
            if (offline && this.cached && (error.status === 0 || error.status >= 500 || error.status === 429)) {
                return { ...this.cached.data, connection: this.state() };
            }
            throw error;
        });
    }

    async readAll() {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await this.withConnection(async (call, status) => {
                    const scope = this.connection.scope;
                    const revision = status.revision;
                    const records = await Promise.all(kinds.map(async kind => {
                        const rows = [];
                        let offset = 0;
                        while (offset !== null) {
                            const page = await call({ action: 'list', kind, offset, revision });
                            rows.push(...page.rows);
                            offset = page.nextOffset;
                        }
                        return [kind, rows];
                    }));
                    if (scope !== this.connection?.scope || status.accessSignature !== this.connection?.accessSignature) {
                        throw new CrmError('CRM 身份或权限已改变，请刷新。', 409);
                    }
                    if (this.cached?.data.revision > revision) return { ...this.cached.data, connection: this.state() };
                    const data = { schemaVersion: backupVersion, revision, ...Object.fromEntries(records) };
                    this.cached = { data, lastSuccess: new Date().toISOString() };
                    return { ...data, connection: this.state() };
                });
            } catch (error) {
                if (error.status !== 409 || attempt === 2) throw error;
            }
        }
    }

    async write(payload, signal) {
        const operationId = payload.operationId || randomUUID();
        return this.withConnection(async call => {
            const request = { ...payload, operationId };
            try {
                return await call(request);
            } catch (error) {
                if (signal?.aborted || error.status === 0 || error.status >= 500) {
                    try {
                        const outcome = await call({ action: 'operation', operationId }, AbortSignal.timeout(timeout));
                        if (outcome) return outcome;
                    } catch {}
                    throw new CrmError('CRM 提交结果尚未确认。请保留草稿，查询操作状态或使用同一操作 ID 重试。', 503, null, operationId);
                }
                throw error;
            }
        }, signal);
    }

    async execute(input, signal) {
        const { action } = input;
        if (action === 'list') return this.snapshot(signal);
        if (action === 'export') {
            const { connection, ...data } = await this.snapshot(signal, { offline: false });
            return data;
        }
        if (action === 'importPreflight') {
            return this.withConnection(call => call({ action: 'preflight', data: input.data }), signal);
        }
        if (action === 'operationStatus') {
            return this.withConnection(call => call({ action: 'operation', operationId: input.operationId }), signal);
        }
        if (action === 'backupFreeze') {
            await this.write({ action: 'freeze', frozen: input.frozen, confirm: input.confirm, operationId: input.operationId }, signal);
            return this.withConnection(async () => this.state(), signal);
        }
        if (action === 'backupBatches') {
            return this.withConnection(call => call({ action: 'batches' }), signal);
        }
        if (action === 'import' || action === 'backupRollback') {
            if (input.confirm !== true || !input.batchId) throw Error('请先预检，再提供批次 ID 和确认。');
            const outcome = await this.write({ action: action === 'import' ? 'publish' : 'rollback', confirm: true, batchId: input.batchId,
                revision: input.revision, operationId: input.operationId }, signal);
            return this.afterWrite(signal, outcome);
        }
        const kind = action === 'containerSave' || action === 'containerDelete' ? 'containers' : input.kind;
        if (!kinds.includes(kind)) throw Error('请选择有效记录类型。');
        const operation = ({
            add: 'create', update: 'edit', delete: 'delete', restore: 'restore',
            containerSave: input.id ? 'edit' : 'create', containerDelete: 'delete',
        })[action];
        const record = action === 'containerSave' ? { container: input.container } : input.record;
        const outcome = await this.write({
            action: 'write', kind, operation, id: input.id, revision: input.revision,
            recordVersion: input.recordVersion, baseRecord: input.baseRecord, record,
            operationId: input.operationId, override: input.override,
        }, signal);
        return this.afterWrite(signal, outcome);
    }

    async afterWrite(signal, outcome) {
        this.reading = null;
        try {
            return { ...await this.snapshot(signal, { offline: false }), saved: outcome };
        } catch {
            return { ...(this.cached?.data ?? {}), revision: outcome?.revision, saved: outcome, connection: this.state() };
        }
    }
}

export const crmActions = new Set([
    'list', 'export', 'add', 'update', 'delete', 'restore', 'importPreflight', 'import',
    'backupBatches', 'backupRollback', 'backupFreeze', 'operationStatus', 'containerSave', 'containerDelete',
]);
