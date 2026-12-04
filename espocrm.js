import { createHash, randomUUID } from 'node:crypto';

const kinds = ['products', 'factories', 'freights', 'history', 'containers'];
const adapterVersion = 1;
const timeout = 15_000;

function scopeKey(...parts) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function siteUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw Error('请填写完整的 EspoCRM HTTPS 站点地址。');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw Error('EspoCRM 站点必须使用 HTTPS，地址中不能包含身份信息或查询参数。');
    }
    return url.href.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
}

function readConfig(config, key) {
    const value = config[key];
    return typeof value?.get === 'function' ? value.get() : value;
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
    constructor(ctx, config, request = fetch) {
        this.ctx = ctx;
        this.config = config;
        this.request = request;
        this.cached = null;
        this.connection = null;
        this.failure = null;
        this.reading = null;
    }

    parameters() {
        return this.saved ?? {
            enabled: Boolean(readConfig(this.config, 'crmEnabled')),
            url: readConfig(this.config, 'crmUrl') || '',
            dataset: readConfig(this.config, 'crmDataset') || 'default',
        };
    }

    configured() {
        return this.parameters().enabled;
    }

    async credential({ url, dataset }) {
        const record = await this.ctx.credentials.readRecord('quote-workbench/espo/' + scopeKey(url, dataset));
        return record?.kind === 'grant' ? record.payload?.apiKey : null;
    }

    state() {
        const config = this.parameters();
        return {
            ...config,
            scope: this.connection?.scope ?? (config.enabled ? null : 'local'),
            instance: config.enabled ? scopeKey(config.url, config.dataset) : 'local',
            lastSuccess: this.cached?.lastSuccess ?? null,
            frozen: this.connection?.frozen ?? false,
            revision: this.connection?.revision,
            stale: Boolean(this.failure && this.cached),
            error: this.failure,
            canManageBackups: this.connection?.canManageBackups ?? false,
            canCost: this.connection?.canCost ?? !config.enabled,
            permissions: this.connection?.permissions,
            mapping: this.connection?.mapping,
        };
    }

    async configure(input, signal) {
        const url = siteUrl(input.url);
        const dataset = typeof input.dataset === 'string' ? input.dataset.trim() : '';
        if (!/^[a-zA-Z0-9_-]{1,48}$/.test(dataset)) throw Error('数据集须为 1–48 位字母、数字、短横线或下划线。');
        const config = { enabled: true, url, dataset };
        const apiKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : await this.credential(config);
        if (!apiKey) throw Error('请填写 CRM API Key。');
        const state = await this.call(config, apiKey, { action: 'status' }, signal);
        this.validateStatus(state);
        if (input.action === 'crmTest') {
            return { ...config, mapping: state.mapping, permissions: state.permissions, canManageBackups: state.canManageBackups, canCost: state.canCost };
        }
        const editor = this.ctx.get('configEditor');
        const entry = this.ctx.fiber?.entry;
        if (!editor || !entry) throw Error('当前 DSH Host 未提供配置编辑服务。');
        await this.ctx.credentials.modifyRecord('quote-workbench/espo/' + scopeKey(url, dataset), () => ({ kind: 'grant', payload: { apiKey } }));
        await editor.edit(entry, current => ({ ...current, crmEnabled: true, crmUrl: url, crmDataset: dataset }));
        this.saved = config;
        this.cached = null;
        this.failure = null;
        this.reading = null;
        this.setConnection(config, state);
        return this.state();
    }

    async disconnect(input) {
        if (!input.confirm) throw Error('请先导出并核对切换后的 CRM 记录，再确认切回本地。');
        const editor = this.ctx.get('configEditor');
        const entry = this.ctx.fiber?.entry;
        if (!editor || !entry) throw Error('当前 DSH Host 未提供配置编辑服务。');
        await editor.edit(entry, current => ({ ...current, crmEnabled: false }));
        this.saved = { ...this.parameters(), enabled: false };
        this.cached = this.connection = this.failure = this.reading = null;
        return this.state();
    }

    validateStatus(state) {
        if (state?.version !== adapterVersion || !state.userId || !Number.isSafeInteger(state.revision) ||
            ![...kinds, 'items'].every(kind => typeof state.mapping?.[kind] === 'string' && state.permissions?.[kind])) {
            throw new CrmError('CRM 的报价工作台扩展版本或实体映射不匹配。', 412);
        }
    }

    setConnection(config, status) {
        const scope = scopeKey(config.url, config.dataset, status.userId);
        if (this.connection?.scope !== scope || this.connection.accessSignature !== status.accessSignature) this.cached = null;
        this.connection = { ...status, scope };
    }

    async call(config, apiKey, input, signal) {
        let response;
        try {
            response = await this.request(siteUrl(config.url) + '/api/v1/QuoteWorkbench/action/storage', {
                method: 'POST',
                redirect: 'error',
                headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
                body: JSON.stringify({ ...input, dataset: config.dataset }),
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
                401: 'EspoCRM API Key 无效或已失效。',
                403: '当前 CRM 身份无权执行此操作。',
                404: '找不到 CRM 报价工作台扩展，请检查地址和部署版本。',
                413: '请求体超过 CRM 上传上限。',
                429: 'CRM 请求过于频繁，请稍后重试。',
            };
            const details = response.status < 500 && typeof data?.error === 'string' ? data.error : null;
            throw new CrmError(details?.split(apiKey).join('[已隐藏]') || messages[response.status] || 'EspoCRM 未能处理请求。',
                response.status, data?.conflict);
        }
        if (!data || !Object.hasOwn(data, 'value')) throw new CrmError('CRM 返回了无效的扩展响应。', 412);
        return data.value;
    }

    async withConnection(fn, signal) {
        const config = this.parameters();
        if (!config.enabled) throw Error('请先连接 EspoCRM。');
        try {
            const apiKey = await this.credential(config);
            if (!apiKey) throw new CrmError('请重新配置 CRM API Key。', 401);
            const call = (input, requestSignal = signal) => this.call(config, apiKey, input, requestSignal);
            const status = await call({ action: 'status' });
            this.validateStatus(status);
            if (scopeKey(config.url, config.dataset) !== this.state().instance) throw new CrmError('CRM 连接配置已改变，请刷新。', 412);
            this.setConnection(config, status);
            this.failure = null;
            return await fn(call, status);
        } catch (error) {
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
                    const data = { schemaVersion: adapterVersion, revision, ...Object.fromEntries(records) };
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
