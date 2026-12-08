import { z } from 'zod';
import schema from '@deepseek-ai/schemastery';
import { QuoteWorkbench } from './service.js';
import { EspoStorage, oauthCallbackPath } from './espocrm.js';

export const CRM_SYNC_ENABLED = false;

export const inject = CRM_SYNC_ENABLED
  ? ['storageDomain', 'connection', 'tools', 'llm', 'credentials']
  : ['storageDomain', 'connection', 'tools', 'llm'];

export const Config = schema.object({
    crmEnabled: schema.boolean().default(false).hidden().volatile(),
    crmUrl: schema.string().default('').hidden().volatile(),
    crmDataset: schema.string().default('').hidden().volatile(),
    crmAuthMode: schema.string().default('apiKey').hidden().volatile(),
    crmOAuthClientId: schema.string().default('').hidden().volatile(),
    crmOAuthGrantId: schema.string().default('').hidden().volatile(),
});

export async function apply(ctx, config, { crmSyncEnabled = CRM_SYNC_ENABLED } = {}) {
  // 仅校验存储的“形状”（顶层字段与类型），不在此处对每条业务记录做严格校验。
  // 原因：storageDomain.open 会在插件启动时用此 schema 校验已持久化的数据；若历史数据里存在
  // 不完整或旧版本的记录（例如早期导入的、字段为空的旧记录），严格校验会让
  // 整个插件无法激活（表现为面板空白）。改为启动时宽容兼容：已有数据总能加载，用户仍可在界面里
  // 查看/修复/导出。新增与导入仍由 service.js 的 validateRecord / validateDatabase 严格校验。
  const dbSchema = z.object({
    revision: z.number().int().nonnegative(),
    factories: z.array(z.record(z.string(), z.unknown())),
    freights: z.array(z.record(z.string(), z.unknown())),
    history: z.array(z.record(z.string(), z.unknown())),
    products: z.array(z.record(z.string(), z.unknown())).default([]),
    containers: z.array(z.record(z.string(), z.unknown())).default([]),
    settings: z.object({ provider: z.string().min(1), model: z.string().min(1) }).nullable().default(null),
  });
  const domain = await ctx.storageDomain.open({
    name: 'quote_workbench', version: 1, tables: {},
    global: { schema: dbSchema, initial: { revision: 0, factories: [], freights: [], history: [], products: [], containers: [], settings: null } },
  });
  ctx.effect(() => () => domain.close());
  const defaultSelection = () => {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection();
      return selection?.provider && selection?.model ? { provider: selection.provider, model: selection.model } : null;
    } catch { return null; }
  };

  let storageTail = Promise.resolve();
  const persist = update => {
    const task = storageTail.then(async () => {
      const next = update(domain.global.get());
      await domain.global.set(next);
      return next;
    });
    storageTail = task.catch(() => {});
    return task;
  };
  const storage = {
    get: () => domain.global.get(),
    set: value => persist(() => value),
    setContainers: (containers, revision) => persist(current => ({ ...current, containers, revision })),
  };
  const crm = crmSyncEnabled ? new EspoStorage(ctx, config) : null;
  if (crm) ctx.effect(() => () => crm.cancelAuthorization());
  const service = new QuoteWorkbench(storage, ctx.llm, defaultSelection, crm);

  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  if (crm) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: oauthCallbackPath, methods: ['GET'],
      fetch: request => crm.receiveAuthorization(new URL(request.url)),
    }));
  }
  // Exact route on the shared, authenticated /api channel used by the Web GUI.
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/quote-workbench', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        const text = await request.text();
        if (text.length > 10_000_000) return json({ error: '备份超过 10 MB' }, 413);
        let input;
        try { input = JSON.parse(text); }
        catch { return json({ error: '请求内容不是有效 JSON' }, 400); }
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]);
        if (['crmOAuthStart', 'crmOAuthFinish', 'crmTest', 'crmSave'].includes(input?.action)) {
          if (!crm) return json({ error: 'EspoCRM 同步功能已关闭。' }, 403);
          const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
          const fetchSite = request.headers.get('Sec-Fetch-Site');
          if (contentType !== 'application/json' || (fetchSite && fetchSite !== 'same-origin')) {
            return json({ error: '请从当前报价工作台发起连接。' }, 403);
          }
          const origin = request.headers.get('Origin') || new URL(request.url).origin;
          return json({ value: await service.enqueueWrite(() => {
            if (input.action === 'crmOAuthStart') return crm.beginAuthorization(input, origin);
            if (input.action === 'crmOAuthFinish') return crm.finishAuthorization(input, signal);
            return crm.configure(input, signal);
          }) });
        }
        if (input?.action === 'crmState') {
          if (!crm) return json({ value: { enabled: false, scope: 'local' } });
          if (input.probe && crm.configured()) {
            try { await crm.withConnection(async () => null, signal); } catch { /* 状态包含脱敏后的连接错误。 */ }
          }
          return json({ value: crm.state() });
        }
        if (input?.action === 'localBackup') {
          if (crm?.configured()) {
            await crm.withConnection(async (_call, status) => {
              if (!status.canManageBackups) throw Error('当前 CRM 身份无权读取切换前的本机备份。');
            }, signal);
          }
          return json({ value: service.localBackup() });
        }
        if (input?.action === 'crmDisconnect') {
          if (!crm) return json({ error: 'EspoCRM 同步功能已关闭。' }, 403);
          return json({ value: await service.enqueueWrite(async () => {
            if (input.confirm !== true || !input.data) throw Error('请提供已核对的回滚备份并确认。');
            await crm.withConnection(async (_call, status) => {
              if (!status.canManageBackups) throw Error('当前 CRM 身份无权执行回滚。');
              if (!status.frozen || input.data.revision !== status.revision) throw Error('请先冻结 CRM 写入，再导出当前版本的备份并核对。');
            }, signal);
            const previous = storage.get();
            await service.restoreLocal(input.data);
            try {
              return await crm.disconnect(input);
            } catch (error) {
              await storage.set(previous);
              throw error;
            }
          }) });
        }
        return json({ value: await service.execute(input, signal) });
      } catch (error) {
        return json({ error: error?.message || '操作失败', conflict: error?.conflict, operationId: error?.operationId },
          error?.status >= 400 && error?.status <= 599 ? error.status : 400);
      }
    },
  }));
  const baseActions = ['schema','list','export','parse','settings','models','saveSettings','credit','average','calculate','quotation','containerCalculate','containerSave','containerDelete','containerQuotation','add','update','delete','import'];
  const crmOnlyActions = ['restore','importPreflight','backupBatches','backupRollback','backupFreeze','operationStatus'];
  const crmToolProperties = crm ? {
    recordVersion: { type: 'integer', description: '打开 CRM 记录时读取的版本，用于覆盖、删除或恢复。' },
    operationId: { type: 'string', description: 'CRM 写入的稳定幂等 ID，重试同一个动作须保留。operationStatus 也使用此 ID。' },
    batchId: { type: 'string', description: 'importPreflight 返回的批次，供 import 或 backupRollback 使用。' },
    frozen: { type: 'boolean', description: 'backupFreeze 使用，true 冻结，false 解冻。' },
    confirm: { type: 'boolean', description: '核对全量替换范围后明确确认发布或回滚。' },
  } : {};
  ctx.effect(() => ctx.tools.register({
    name: 'quote_workbench',
    description: crm
      ? '管理报价工作台的工厂报价、货代报价、核算记录和产品目录；containerCalculate/containerSave/containerDelete/containerQuotation 用于同柜分摊、保存、删除和导出报价。还可用大模型解析报价文本、计算利润、查询信保费率。schema 返回字段定义；list/export 返回全部记录及 revision；settings 返回当前解析模型；models 列出 Harness 可用模型。parse 使用设置中选择的模型。quotation 根据单个或 items 多个核算数据生成可编辑 Excel 报价单（多个产品合并为一张英文 Quotation，并逐个生成内部 Costing 页），返回文件名与 base64 内容。saveSettings 修改解析模型，provider 和 model 都省略表示跟随 Harness 默认模型。CRM 的全量替换先运行 importPreflight，确认批次后再执行 import。写入前先读取记录，使用 revision 和 recordVersion，未知提交使用 operationStatus 查询 operationId。产品目录的货物危险性从工厂报价按 CAS 汇集，手工目录值优先；工厂报价输入已有 CAS 时会自动代入目录中的货物危险性。'
      : '管理报价工作台的工厂报价、货代报价、核算记录和产品目录；containerCalculate/containerSave/containerDelete/containerQuotation 用于同柜分摊、保存、删除和导出报价。还可用大模型解析报价文本、计算利润、查询信保费率。schema 返回字段定义；list/export 返回全部记录及 revision；settings 返回当前解析模型；models 列出 Harness 可用模型。parse 使用设置中选择的模型。quotation 根据单个或 items 多个核算数据生成可编辑 Excel 报价单（多个产品合并为一张英文 Quotation，并逐个生成内部 Costing 页），返回文件名与 base64 内容。saveSettings 修改解析模型，provider 和 model 都省略表示跟随 Harness 默认模型。import 替换全部记录。写入前先读取记录，取得 revision。产品目录的货物危险性从工厂报价按 CAS 汇集，手工目录值优先；工厂报价输入已有 CAS 时会自动代入目录中的货物危险性。',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: crm ? [...baseActions, ...crmOnlyActions] : baseActions },
        kind: crm
          ? { type: 'string', enum: ['factories','freights','history','products','containers'], description: 'add/delete 的记录类型；update 支持 factories、freights、products 和 history。' }
          : { type: 'string', enum: ['factories','freights','history','products'], description: 'add/delete 的记录类型；update 支持 factories、products 和 history。' },
        revision: { type: 'integer', description: '写入业务记录、同柜方案或解析设置时必填，使用最新 list 返回的 revision。' },
        ...crmToolProperties,
        id: { type: 'string', description: 'update/delete/containerDelete 的记录 id；containerSave 提供 id 时更新原方案。' },
        record: { type: 'object', additionalProperties: true, description: 'add/update 的记录；字段见 schema。products 传 name 和 cas，可选 hazard（货物危险性）、tax、rebate；product update 保留 id。history update 传 mode 和 values，服务端重算结果并保留原记录 id 和日期。工厂 update 保留 id 和 createdAt。货代报价传 agent、origin、destination、transportMode、valid、sea、local；整柜再传 containerType，拼箱/空运再传 quantity 和 quantityUnit；拼箱可选传 bulky（是/否），bulky 为「是」时须传 volume（CBM）。history 传 mode 和 values，结果由服务计算；customerTerm 为对客条款，旧 term 不作为对客条款。' },
        override: { type: 'boolean', description: 'products add 时，若该 CAS 已由报价或核算派生，可传 true 保存手工目录覆盖。' },
        data: { type: 'object', additionalProperties: true, description: 'import 的完整备份，包含 factories、freights、history、products、containers 数组；旧备份缺少 products 或 containers 时默认为空；旧货代报价的 route/basis 仍可导入；替换现有记录。' },
        mode: { type: 'string', enum: ['rmb','usd','own'], description: 'calculate 的核算模式。' },
        values: { type: 'object', additionalProperties: true, description: 'calculate 的数值，字段见 schema；RMB 需 seaMax 和 rebate，自有工厂倒推需 receive、seaMax、tax 和 rebate。' },
        items: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'quotation 的多产品数组，每项可传 historyId 直接使用历史快照，或传 mode、values 和 factoryId 或 factory；同一客户才能合并。' },
        container: { type: 'object', additionalProperties: true, description: '同柜方案。传 basis（auto/net/gross/volume/manual）、customer、customerTerm、place、etd、origin、destination、containerType、sea、seaMax、local，以及 items。每项含 mode、values（qty 为销售净重）、可选 factory、gross（kg）、volume（CBM）、share（百分数）、directSea、directLocal、directNote、actualCost（自有工厂 USD/kg）。' },
        includeCosting: { type: 'boolean', description: 'quotation 或 containerQuotation 是否包含内部成本数据；默认 true，false 时只生成客户 Quotation。' },
        factoryId: { type: 'string', description: 'quotation 可选关联的已保存工厂报价 id，用于展示工厂、规格包装和交期。' },
        raw: { type: 'string', description: 'parse 的报价文本或从 Excel 复制的制表符表格。' },
        provider: { type: 'string', description: 'saveSettings 的模型提供方 id，与 model 一起省略表示跟随 Harness 默认模型。' },
        model: { type: 'string', description: 'saveSettings 的模型 id。' },
        country: { type: 'string', description: 'credit 的 ISO 三字母国家代码，如 USA。' },
        months: { type: 'number', description: 'credit 的账期月数，每月按30天。' },
        payment: { type: 'string', enum: ['L/C','D/P','D/A 或 O/A'] },
        rows: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'average 的货代记录，需同起运地、同目的地、同运输方式、同柜型或同询价数量（抛货含体积），并在有效期内。' },
        today: { type: 'string', description: 'average 比较日期 YYYY-MM-DD，默认今天。' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => {
      if (args.action === 'saveSettings') {
        const settings = args.provider && args.model ? { provider: args.provider, model: args.model } : null;
        return service.execute({ action: 'saveSettings', revision: args.revision, settings }, exec.signal);
      }
      return service.execute(args, exec.signal).then(value => {
        if (args.action === 'backupBatches') return { batches: value };
        if (args.action === 'operationStatus') return { found: value != null, ...value };
        return value;
      }).catch(error => {
        if (error?.conflict || error?.operationId) {
          return { error: error.message, conflict: error.conflict, operationId: error.operationId };
        }
        throw error;
      });
    },
  }));
}
